#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
wwdb_decrypt.py —— 离线解密企业微信本地库（wxSQLite3 AES-128-CBC 非legacy 模式 + 自定义页1布局）的只读工具。

用法：
  python -X utf8 wwdb_decrypt.py copy    --src <目录或db文件> --dst <WS/snapshots/...>     # 只读复制 db(+wal,+shm)
  python -X utf8 wwdb_decrypt.py dec     --db <副本.db> (--key <口令> | --raw-key <32位hex>) --out <解密后.db> [--wal]
  python -X utf8 wwdb_decrypt.py dec-dir --src <副本目录> (--key <口令> | --raw-key <32位hex>) --out <输出目录> [--wal] [--verify]
  python -X utf8 wwdb_decrypt.py schema  --db <解密后.db>                                  # 只导出 schema 与行数
  python -X utf8 wwdb_decrypt.py x       (--key <口令> | --raw-key <32位hex>)              # 打印对应的 X（页1前8字节）

算法（WXWork.exe 5.0.13.6005 静态分析 + 实测校验）：
  K   = wxSQLite3 AES-128 KDF(口令)                       0x7a3070（或直接提供 16 字节派生密钥 --raw-key）
  Kp  = MD5(K ‖ pgno_le32 ‖ "sAlT")                       0x7a2e50
  IVp = MD5(LE32(z1)‖LE32(z2)‖LE32(z3)‖LE32(z4))          0x7a2cd0   z = pgno+1；之后每轮 z = z*40692 mod 2147483399
  页N(≥2)：整页 AES-128-CBC(Kp, IVp) 解密
  页1   ：明文 = "SQLite format 3\\0" ‖ CBC解密(落盘[8:16] ‖ 落盘[24:4096])
口令以 UTF-8 字节进入 KDF（截 32 字节，用 PDF 填充串补齐）；--raw-key 跳过 KDF 直接作为 16 字节 K。
--key / --raw-key 均支持 keyfile:<路径> 从文件读一行（不落命令行历史）。

边界：只处理副本；不改原文件；--wal 时按 SQLite WAL salt + 累积校验和只读合并已提交帧。
不输出任何密钥明文或数据行内容；schema 子命令只打印 integrity_check、DDL、列名和行数。
"""
import argparse
import hashlib
import os
import shutil
import sqlite3
import struct
import sys

from Crypto.Cipher import AES

PAD = bytes.fromhex("28bf4e5e4e758a4164004e56fffa01082e2e00b6d0683e802f0ca9fe6453697a")
M31, MUL = 0x7FFFFF07, 0x9EF4
HDR = b"SQLite format 3\0"


def md5(b):
    return hashlib.md5(b).digest()


def kdf(key):
    k = key[:32]
    a = bytearray(k + PAD[:32 - len(k)])
    h = md5(PAD)
    for _ in range(50):
        h = md5(h)
    bb = bytearray(a)
    for r in range(20):
        rk = bytes((r ^ h[j]) & 0xFF for j in range(16))
        s = list(range(256))
        j = 0
        for i in range(256):
            j = (j + s[i] + rk[i & 15]) & 0xFF
            s[i], s[j] = s[j], s[i]
        i = j = 0
        for n in range(32):
            i = (i + 1) & 0xFF
            j = (j + s[i]) & 0xFF
            s[i], s[j] = s[j], s[i]
            bb[n] ^= s[(s[i] + s[j]) & 0xFF]
    out = md5(bytes(a) + bytes(bb))
    for _ in range(50):
        out = md5(out)
    return out


_iv_cache = {}


def page_iv(pgno):
    if pgno not in _iv_cache:
        z = pgno + 1
        seed = b""
        for _ in range(4):
            z = (z * MUL) % M31
            seed += struct.pack("<I", z)
        _iv_cache[pgno] = md5(seed)
    return _iv_cache[pgno]


class Codec:
    def __init__(self, passphrase=None, raw_key=None):
        if raw_key is not None:
            rk = bytes.fromhex(raw_key) if isinstance(raw_key, str) else bytes(raw_key)
            if len(rk) != 16:
                raise ValueError("raw_key must be exactly 16 bytes (32 hex chars)")
            self.K = rk
        elif passphrase is not None:
            self.K = kdf(passphrase if isinstance(passphrase, bytes) else passphrase.encode("utf-8"))
        else:
            raise ValueError("either passphrase or raw_key is required")

    def page_key(self, pgno):
        return md5(self.K + struct.pack("<I", pgno) + b"sAlT")

    def x(self):
        K1 = self.page_key(1)
        return AES.new(K1, AES.MODE_ECB).encrypt(bytes(a ^ b for a, b in zip(page_iv(1), HDR)))[:8]

    def dec_page(self, pgno, data):
        if pgno == 1:
            # 落盘页1：[0:8]=A路密文(魔数块)前8字节，[8:16]=B路密文首块的前8字节，[16:24]=明文 SQLite 头 16..23，[24:]=B路其余密文
            # 解密只需 B 路：把 [8:16] 接回 [24:] 之后，再以 CBC(IV1) 解出明文 16..4096；前 16 字节恢复为固定魔数。
            body = AES.new(self.page_key(1), AES.MODE_CBC, page_iv(1)).decrypt(bytes(data[8:16]) + bytes(data[24:]))
            if body[:8] != bytes(data[16:24]):
                raise ValueError("page 1 decrypted header fragment mismatch")
            return HDR + body
        return AES.new(self.page_key(pgno), AES.MODE_CBC, page_iv(pgno)).decrypt(bytes(data))


def read_db_pages(path):
    raw = open(path, "rb").read()
    ps = struct.unpack(">H", raw[16:18])[0]
    ps = 65536 if ps == 1 else ps
    return raw, ps, len(raw) // ps


def _wal_checksum(data, s0, s1, big_endian):
    fmt = ">II" if big_endian else "<II"
    for off in range(0, len(data), 8):
        x0, x1 = struct.unpack_from(fmt, data, off)
        s0 = (s0 + x0 + s1) & 0xFFFFFFFF
        s1 = (s1 + x1 + s0) & 0xFFFFFFFF
    return s0, s1


def wal_frames(wal_path, page_size):
    """只读解析 WAL，校验 salt 与累积校验和，返回 ([(pgno, data)], last_commit_db_size)。"""
    if not os.path.exists(wal_path):
        return [], 0
    w = open(wal_path, "rb").read()
    if len(w) < 32 or w[:4] not in (b"\x37\x7f\x06\x82", b"\x37\x7f\x06\x83"):
        return [], 0
    big_endian = w[:4] == b"\x37\x7f\x06\x83"
    hdr_s0, hdr_s1 = _wal_checksum(w[:24], 0, 0, big_endian)
    exp_s0, exp_s1 = struct.unpack(">II", w[24:32])
    if (hdr_s0, hdr_s1) != (exp_s0, exp_s1):
        return [], 0
    salt = w[16:24]
    fsz = 24 + page_size
    n = (len(w) - 32) // fsz
    frames = []
    last_commit = 0
    last_db_size = 0
    s0, s1 = hdr_s0, hdr_s1
    for i in range(n):
        off = 32 + i * fsz
        fhdr = w[off:off + 24]
        pgno, db_size = struct.unpack(">II", fhdr[:8])
        if fhdr[8:16] != salt:
            break
        page_data = w[off + 24:off + 24 + page_size]
        f_s0, f_s1 = struct.unpack(">II", fhdr[16:24])
        s0, s1 = _wal_checksum(fhdr[:8], s0, s1, big_endian)
        s0, s1 = _wal_checksum(page_data, s0, s1, big_endian)
        if (s0, s1) != (f_s0, f_s1):
            break
        frames.append((pgno, page_data))
        if db_size:
            last_commit = len(frames)
            last_db_size = db_size
    return frames[:last_commit], last_db_size


def cmd_copy(a):
    if os.path.isdir(a.src):
        names = [a.db] if a.db else [f for f in os.listdir(a.src) if f.endswith(".db") and not f.endswith(("-wal", "-shm"))]
        pairs = [(os.path.join(a.src, n), n) for n in names for n in (n, n + "-wal", n + "-shm")]
    else:
        pairs = [(a.src, os.path.basename(a.src)), (a.src + "-wal", os.path.basename(a.src) + "-wal"), (a.src + "-shm", os.path.basename(a.src) + "-shm")]
    os.makedirs(a.dst, exist_ok=True)
    for s, n in pairs:
        if os.path.exists(s):
            shutil.copy2(s, os.path.join(a.dst, n))
            print("copied %s (%d bytes)" % (n, os.path.getsize(s)))


def _make_codec(a):
    if getattr(a, "raw_key", None):
        return Codec(raw_key=a.raw_key)
    return Codec(passphrase=a.key)


def cmd_dec(a):
    raw, ps, n = read_db_pages(a.db)
    codec = _make_codec(a)
    X = raw[:8]
    if codec.x() != X:
        print("KEY MISMATCH: file X=%s but key gives X=%s" % (X.hex(), codec.x().hex()))
        return 2
    print("key OK: X=%s pages=%d page_size=%d" % (X.hex(), n, ps))
    pages = {i + 1: bytearray(codec.dec_page(i + 1, raw[i * ps:(i + 1) * ps])) for i in range(n)}
    maxp = n
    if a.wal:
        frames, commit_db_size = wal_frames(a.db + "-wal", ps)
        applied = 0
        for pgno, data in frames:
            if 1 <= pgno <= 0x7FFFFFFF:
                pages[pgno] = bytearray(codec.dec_page(pgno, data))
                applied += 1
        if commit_db_size > 0:
            maxp = commit_db_size
            for pg in [k for k in pages if k > maxp]:
                del pages[pg]
        elif pages:
            maxp = max(pages)
        print("wal frames applied: %d (db_size pages=%d)" % (applied, maxp))
        h = pages[1]
        struct.pack_into(">I", h, 28, maxp)
        # 已把 WAL 合并入单文件，切换为 legacy journal 模式以便纯只读打开时不生成 -shm/-wal
        h[18] = 1
        h[19] = 1
        struct.pack_into(">I", h, 24, (struct.unpack(">I", h[24:28])[0] + 1) & 0xFFFFFFFF)
    out = bytearray()
    for i in range(1, maxp + 1):
        out += pages.get(i) or b"\0" * ps
    # structure checks（页1头部与根页必须有效；页2+允许 overflow/freelist 非 B-tree 页）
    h = pages[1]
    fmt, enc, ver = struct.unpack(">I", h[44:48])[0], struct.unpack(">I", h[56:60])[0], struct.unpack(">I", h[96:100])[0]
    ok_hdr = fmt in (1, 2, 3, 4) and enc in (1, 2, 3) and 3000000 < ver < 4000000 and h[100] in (2, 5, 10, 13)
    btree_types = {}
    non_btree = 0
    bad_btree = 0
    for i in range(1, maxp + 1):
        p = pages.get(i)
        if not p:
            bad_btree += 1
            continue
        off = 100 if i == 1 else 0
        t = p[off]
        if t in (2, 5, 10, 13):
            btree_types[t] = btree_types.get(t, 0) + 1
            ncell = struct.unpack(">H", p[off + 3:off + 5])[0]
            for j in range(ncell):
                c = struct.unpack(">H", p[off + 8 + 2 * j:off + 10 + 2 * j])[0]
                if not (0 < c < ps) or (t in (2, 5) and c < off + 12) or (t in (10, 13) and c < off + 8):
                    bad_btree += 1
                    break
        else:
            non_btree += 1
    print("header: schema_format=%d text_encoding=%d sqlite_version=%d -> %s" % (fmt, enc, ver, "OK" if ok_hdr else "BAD"))
    print("btree pages: %s ; non-btree(overflow/freelist): %d ; bad btree: %d / %d" % (btree_types, non_btree, bad_btree, maxp))
    os.makedirs(os.path.dirname(os.path.abspath(a.out)), exist_ok=True)
    with open(a.out, "wb") as f:
        f.write(out)
    print("wrote %s (%d bytes)" % (a.out, len(out)))
    return 0 if ok_hdr else 3


def _check_integrity(con):
    """返回 (ok: bool, summary: str)。遇到企微自定义虚拟表分词器（如 fts5word）时，逐张实体表做 integrity_check。"""
    try:
        res = con.execute("pragma integrity_check").fetchone()[0]
        return res == "ok", res
    except sqlite3.OperationalError as e:
        msg = str(e)
        if "no such tokenizer" not in msg and "no such module" not in msg:
            return False, "error: %s" % msg
        rows = con.execute("select name, sql from sqlite_master where type='table'").fetchall()
        checked = 0
        skipped_vtab = 0
        bad = []
        for name, sql in rows:
            if sql and sql.lstrip().upper().startswith("CREATE VIRTUAL TABLE"):
                skipped_vtab += 1
                continue
            r = con.execute('pragma integrity_check("%s")' % name.replace('"', '""')).fetchone()[0]
            checked += 1
            if r != "ok":
                bad.append("%s:%s" % (name, r))
        if bad:
            return False, "per-table FAIL (%s)" % "; ".join(bad[:3])
        return True, "ok (per-table %d ok, %d vtab skipped: %s)" % (checked, skipped_vtab, msg)


def cmd_dec_dir(a):
    codec = _make_codec(a)
    expected_x = codec.x()
    os.makedirs(a.out, exist_ok=True)
    ok_cnt = skip_cnt = fail_cnt = 0
    for fn in sorted(os.listdir(a.src)):
        if not fn.endswith(".db") or fn.endswith(("-wal", "-shm")):
            continue
        src = os.path.join(a.src, fn)
        if not os.path.isfile(src):
            continue
        sz = os.path.getsize(src)
        with open(src, "rb") as f:
            hdr = f.read(24)
        if sz < 4096 or hdr[:16] == HDR:
            print("[SKIP] %-24s size=%10dB  plain=%s" % (fn, sz, hdr[:16] == HDR))
            skip_cnt += 1
            continue
        if hdr[:8] != expected_x:
            print("[SKIP] %-24s X=%s != expected %s" % (fn, hdr[:8].hex(), expected_x.hex()))
            skip_cnt += 1
            continue
        dst = os.path.join(a.out, fn)
        raw, ps, n = read_db_pages(src)
        pages = {i + 1: bytearray(codec.dec_page(i + 1, raw[i * ps:(i + 1) * ps])) for i in range(n)}
        maxp = n
        applied = 0
        if a.wal:
            frames, commit_db_size = wal_frames(src + "-wal", ps)
            for pgno, data in frames:
                if 1 <= pgno <= 0x7FFFFFFF:
                    pages[pgno] = bytearray(codec.dec_page(pgno, data))
                    applied += 1
            if commit_db_size > 0:
                maxp = commit_db_size
                for pg in [k for k in pages if k > maxp]:
                    del pages[pg]
            elif pages:
                maxp = max(pages)
            h = pages[1]
            struct.pack_into(">I", h, 28, maxp)
            h[18] = 1
            h[19] = 1
            struct.pack_into(">I", h, 24, (struct.unpack(">I", h[24:28])[0] + 1) & 0xFFFFFFFF)
        out_buf = bytearray()
        for i in range(1, maxp + 1):
            out_buf += pages.get(i) or b"\0" * ps
        with open(dst, "wb") as f:
            f.write(out_buf)
        ic = "-"
        ok_ic = True
        ntbl = 0
        nrows = 0
        if a.verify:
            con = sqlite3.connect("file:%s?mode=ro&immutable=1" % os.path.abspath(dst).replace("\\", "/"), uri=True)
            try:
                ok_ic, ic = _check_integrity(con)
                tbls = con.execute("select name, sql from sqlite_master where type='table'").fetchall()
                ntbl = len(tbls)
                for t, sql in tbls:
                    if sql and sql.lstrip().upper().startswith("CREATE VIRTUAL TABLE"):
                        continue
                    try:
                        nrows += con.execute('select count(*) from "%s"' % t.replace('"', '""')).fetchone()[0]
                    except sqlite3.OperationalError:
                        pass
            finally:
                con.close()
        status = "OK" if ok_ic else "FAIL"
        print("[%s] %-24s size=%10dB  wal=%4d  tables=%2d  rows=%8d  integrity=%s" % (
            status, fn, len(out_buf), applied, ntbl, nrows, ic))
        if status == "OK":
            ok_cnt += 1
        else:
            fail_cnt += 1
    print("SUMMARY: ok=%d skip=%d fail=%d" % (ok_cnt, skip_cnt, fail_cnt))
    return 0 if fail_cnt == 0 else 4


def cmd_schema(a):
    con = sqlite3.connect("file:%s?mode=ro&immutable=1" % os.path.abspath(a.db).replace("\\", "/"), uri=True)
    try:
        _, ic = _check_integrity(con)
        print("integrity_check:", ic)
        for t, name, tbl, sql in con.execute("select type,name,tbl_name,sql from sqlite_master order by rowid"):
            print("[%s] %s" % (t, name))
            if sql:
                print("    " + " ".join(sql.split())[:1200])
        for name, sql in con.execute("select name, sql from sqlite_master where type='table'").fetchall():
            if sql and sql.lstrip().upper().startswith("CREATE VIRTUAL TABLE"):
                print("rows[%s]=<virtual table>" % name)
                continue
            try:
                cnt = con.execute('select count(*) from "%s"' % name.replace('"', '""')).fetchone()[0]
                print("rows[%s]=%d" % (name, cnt))
            except sqlite3.OperationalError as e:
                print("rows[%s]=<err: %s>" % (name, e))
    finally:
        con.close()


def cmd_x(a):
    c = _make_codec(a)
    print("X=%s" % c.x().hex())


def _load_keyfile(val):
    if val and val.startswith("keyfile:"):
        return open(val[len("keyfile:"):], encoding="utf-8").read().strip()
    return val


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sp = ap.add_subparsers(dest="cmd", required=True)
    p = sp.add_parser("copy"); p.add_argument("--src", required=True); p.add_argument("--dst", required=True); p.add_argument("--db"); p.set_defaults(fn=cmd_copy)
    p = sp.add_parser("dec"); p.add_argument("--db", required=True)
    kg = p.add_mutually_exclusive_group(required=True)
    kg.add_argument("--key", help="口令字符串（或 keyfile:<路径> 从文件读一行）")
    kg.add_argument("--raw-key", help="16字节派生密钥 32位hex（或 keyfile:<路径> 从文件读一行）")
    p.add_argument("--out", required=True); p.add_argument("--wal", action="store_true"); p.set_defaults(fn=cmd_dec)
    p = sp.add_parser("dec-dir"); p.add_argument("--src", required=True); p.add_argument("--out", required=True)
    kgd = p.add_mutually_exclusive_group(required=True)
    kgd.add_argument("--key", help="口令字符串（或 keyfile:<路径>）")
    kgd.add_argument("--raw-key", help="16字节派生密钥 32位hex（或 keyfile:<路径>）")
    p.add_argument("--wal", action="store_true"); p.add_argument("--verify", action="store_true"); p.set_defaults(fn=cmd_dec_dir)
    p = sp.add_parser("schema"); p.add_argument("--db", required=True); p.set_defaults(fn=cmd_schema)
    p = sp.add_parser("x")
    kg2 = p.add_mutually_exclusive_group(required=True)
    kg2.add_argument("--key", help="口令字符串（或 keyfile:<路径>）")
    kg2.add_argument("--raw-key", help="16字节派生密钥 32位hex（或 keyfile:<路径>）")
    p.set_defaults(fn=cmd_x)
    a = ap.parse_args()
    if getattr(a, "key", None):
        a.key = _load_keyfile(a.key)
    if getattr(a, "raw_key", None):
        a.raw_key = _load_keyfile(a.raw_key)
    sys.exit(a.fn(a) or 0)


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    main()
