#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
qmx_decrypt.py —— 量子密信本地数据库纯只读发现、快照解密与消息映射。

工作方式：
1. 只读扫描量子密信本地数据目录（默认 %APPDATA%\\zdxlz-app），不修改客户端任何文件，
   不启动/关闭/注入客户端进程，不读进程内存，不联网，不读凭据保险库。
2. 将消息库（RongCloud/<appkey>/<userId>/storage.db 及 -wal）与通讯录/群名库
   （im/<userId>/im_v2.db 或旧版 im.db）复制到归档目录的只读快照区（由调用方收紧 ACL）后离线解密：
   - storage.db：每页 32 字节 XOR，密钥由 appkey 与 userId 派生；WAL 帧头明文、帧载荷同规则 XOR。
   - im_v2.db：标准 SQLCipher 4（PBKDF2-HMAC-SHA512 + AES-256-CBC + HMAC-SHA512），
     16 位口令由 userId 与固定盐派生；每页校验 HMAC，校验不通过即拒绝。
3. 从解密后的只读副本提取联系人（仅姓名、部门、岗位，不读手机号）、群名与消息记录。
"""
import ctypes
import hashlib
import hmac
import json
import os
import shutil
import sqlite3
import struct

from Crypto.Cipher import AES

SQLITE_MAGIC = b"SQLite format 3\x00"
PAGE_SIZE = 4096
SQLCIPHER4_KDF_ITER = 256000
SQLCIPHER4_HMAC_ITER = 2
SQLCIPHER4_RESERVE = 80  # 16-byte IV + 64-byte HMAC-SHA512
WAL_HEADER_SIZE = 32
WAL_FRAME_HEADER_SIZE = 24
WAL_MAGIC_LE = 0x377F0682
WAL_MAGIC_BE = 0x377F0683

IM_V2_SALT = "quantum_im_v2"
IM_LEGACY_PASSWORD = "zdxlzim2022"
IM_CHARSETS = {
    "uppercase": "ABCDEFGHIJKLMNOPQRSTUVWXYZ",
    "lowercase": "abcdefghijklmnopqrstuvwxyz",
    "numbers": "0123456789",
    "special": "@#$%&*",
}
IM_CHARSET_ORDER = ("uppercase", "lowercase", "numbers", "special")

_VERSION_SIG = 0xFEEF04BD


class DecryptError(Exception):
    """本地数据库解密失败的基类。"""


class UnsupportedFormatError(DecryptError):
    """数据库文件头或密钥派生与已知版本不符（客户端可能已升级更改存储格式）。"""


class TornReadError(DecryptError):
    """复制到半截写入的页或 WAL 校验不通过，可重试快照。"""


class _VS_FIXEDFILEINFO(ctypes.Structure):
    _fields_ = [
        ("dwSignature", ctypes.c_uint32),
        ("dwStrucVersion", ctypes.c_uint32),
        ("dwFileVersionMS", ctypes.c_uint32),
        ("dwFileVersionLS", ctypes.c_uint32),
        ("dwProductVersionMS", ctypes.c_uint32),
        ("dwProductVersionLS", ctypes.c_uint32),
        ("dwFileFlagsMask", ctypes.c_uint32),
        ("dwFileFlags", ctypes.c_uint32),
        ("dwFileOS", ctypes.c_uint32),
        ("dwFileType", ctypes.c_uint32),
        ("dwFileSubtype", ctypes.c_uint32),
        ("dwFileDateMS", ctypes.c_uint32),
        ("dwFileDateLS", ctypes.c_uint32),
    ]


def _load_version_dll():
    try:
        dll = ctypes.WinDLL("version")
        dll.GetFileVersionInfoSizeW.argtypes = [ctypes.c_wchar_p, ctypes.POINTER(ctypes.c_uint32)]
        dll.GetFileVersionInfoSizeW.restype = ctypes.c_uint32
        dll.GetFileVersionInfoW.argtypes = [ctypes.c_wchar_p, ctypes.c_uint32, ctypes.c_uint32, ctypes.c_void_p]
        dll.GetFileVersionInfoW.restype = ctypes.c_int
        dll.VerQueryValueW.argtypes = [ctypes.c_void_p, ctypes.c_wchar_p, ctypes.POINTER(ctypes.c_void_p), ctypes.POINTER(ctypes.c_uint32)]
        dll.VerQueryValueW.restype = ctypes.c_int
        return dll
    except Exception:
        return None


_VERSION_DLL = _load_version_dll()


def read_file_version(exe_path):
    """读取 Windows 可执行文件的四段文件版本；读不到返回空串。"""
    try:
        if not _VERSION_DLL or not exe_path or not os.path.isfile(exe_path):
            return ""
        size = _VERSION_DLL.GetFileVersionInfoSizeW(exe_path, None)
        if not size:
            return ""
        buf = ctypes.create_string_buffer(size)
        if not _VERSION_DLL.GetFileVersionInfoW(exe_path, 0, size, buf):
            return ""
        ptr = ctypes.c_void_p()
        length = ctypes.c_uint32()
        if not _VERSION_DLL.VerQueryValueW(ctypes.addressof(buf), "\\", ctypes.byref(ptr), ctypes.byref(length)):
            return ""
        if not ptr.value or length.value < ctypes.sizeof(_VS_FIXEDFILEINFO):
            return ""
        info = ctypes.cast(ptr, ctypes.POINTER(_VS_FIXEDFILEINFO)).contents
        if info.dwSignature != _VERSION_SIG:
            return ""
        return "%d.%d.%d.%d" % (
            info.dwFileVersionMS >> 16,
            info.dwFileVersionMS & 0xFFFF,
            info.dwFileVersionLS >> 16,
            info.dwFileVersionLS & 0xFFFF,
        )
    except Exception:
        return ""


def default_data_root():
    """默认本地数据根目录：%APPDATA%\\zdxlz-app。"""
    appdata = os.environ.get("APPDATA") or ""
    return os.path.join(appdata, "zdxlz-app") if appdata else ""


def _parse_maybe_json(value):
    if isinstance(value, dict):
        return value
    if isinstance(value, str):
        try:
            parsed = json.loads(value)
            return parsed if isinstance(parsed, dict) else None
        except ValueError:
            return None
    return None


def _id_from_user_record(rec):
    obj = _parse_maybe_json(rec)
    if not obj:
        return ""
    nested = obj.get("user") if isinstance(obj.get("user"), dict) else None
    raw = obj.get("userId")
    if raw is None:
        raw = obj.get("id")
    if raw is None and nested:
        raw = nested.get("userId") if nested.get("userId") is not None else nested.get("id")
    if raw is None:
        return ""
    val = str(raw).strip()
    return "" if val in ("", "undefined", "null", "None") else val


def read_client_config(data_root):
    """只读查看客户端根目录下的 config.json，提取当前登录 user_id 与安装路径（不读凭据）。"""
    out = {"user_id": "", "client_exe": ""}
    if not data_root:
        return out
    cfg_path = os.path.join(data_root, "config.json")
    if not os.path.isfile(cfg_path):
        return out
    try:
        with open(cfg_path, "r", encoding="utf-8", errors="replace") as f:
            raw = json.load(f)
    except (OSError, ValueError):
        return out
    if not isinstance(raw, dict):
        return out
    sdk = raw.get("__LZ_SDK_")
    if isinstance(sdk, dict):
        user_box = sdk.get("user")
        if isinstance(user_box, dict):
            out["user_id"] = _id_from_user_record(user_box.get("user")) or _id_from_user_record(user_box)
    install_info = raw.get("installInfo")
    if isinstance(install_info, dict):
        exe = install_info.get("path")
        if isinstance(exe, str) and exe.strip():
            out["client_exe"] = exe.strip()
    return out


def detect_client_version(data_root, client_exe=""):
    """尽量读取量子密信客户端版本号（优先传入路径，其次 config.json 的 installInfo.path）。"""
    for candidate in (client_exe, read_client_config(data_root).get("client_exe", "")):
        if candidate and os.path.isfile(candidate):
            ver = read_file_version(candidate)
            if ver:
                return ver
    return ""


def _file_mtime(path):
    try:
        return os.path.getmtime(path)
    except OSError:
        return 0.0


def _file_stamp(path):
    """返回文件状态指纹 (size, mtime_ns)；不存在返回 None。"""
    try:
        st = os.stat(path)
        return [int(st.st_size), int(st.st_mtime_ns)]
    except OSError:
        return None


def discover_accounts(data_root):
    """
    在 data_root/RongCloud/<appkey>/<userId>/ 下发现可用的账号本地库。
    返回按活跃度排序的列表，每项包含 appkey, user_id, storage_db, storage_wal, im_db, im_wal, latest_mtime。
    """
    if not data_root or not os.path.isdir(data_root):
        return []
    rc_dir = os.path.join(data_root, "RongCloud")
    if not os.path.isdir(rc_dir):
        return []

    cfg = read_client_config(data_root)
    active_uid = cfg.get("user_id", "")

    found = []
    try:
        app_entries = sorted(os.listdir(rc_dir))
    except OSError:
        return []

    for appkey in app_entries:
        if appkey.lower() == "rclogs":
            continue
        app_path = os.path.join(rc_dir, appkey)
        if not os.path.isdir(app_path):
            continue
        try:
            uid_entries = sorted(os.listdir(app_path))
        except OSError:
            continue
        for uid in uid_entries:
            uid_path = os.path.join(app_path, uid)
            if not os.path.isdir(uid_path):
                continue
            storage_db = os.path.join(uid_path, "storage.db")
            if not os.path.isfile(storage_db):
                continue
            storage_wal = storage_db + "-wal"
            im_v2 = os.path.join(data_root, "im", uid, "im_v2.db")
            im_v1 = os.path.join(data_root, "im", uid, "im.db")
            im_db = im_v2 if os.path.isfile(im_v2) else (im_v1 if os.path.isfile(im_v1) else "")
            im_wal = (im_db + "-wal") if im_db else ""
            latest = max(_file_mtime(storage_db), _file_mtime(storage_wal))
            found.append({
                "appkey": appkey,
                "user_id": uid,
                "storage_db": storage_db,
                "storage_wal": storage_wal if os.path.isfile(storage_wal) else "",
                "im_db": im_db,
                "im_wal": im_wal if (im_wal and os.path.isfile(im_wal)) else "",
                "is_active": bool(active_uid and uid == active_uid),
                "latest_mtime": latest,
            })

    found.sort(key=lambda item: (1 if item["is_active"] else 0, item["latest_mtime"]), reverse=True)
    return found


def account_source_stamps(account):
    """返回源库及 WAL 的大小与修改时间，用于判断本轮是否需要重新快照解密。"""
    return {
        "user_id": account["user_id"],
        "appkey": account["appkey"],
        "storage_db": _file_stamp(account["storage_db"]),
        "storage_wal": _file_stamp(account["storage_db"] + "-wal"),
        "im_db": _file_stamp(account["im_db"]) if account.get("im_db") else None,
        "im_wal": _file_stamp(account["im_db"] + "-wal") if account.get("im_db") else None,
    }


def snapshot_db_files(src_db, snap_dir, base_name):
    """将源数据库及可选 -wal 只读复制到快照目录（不写源目录）。返回 (snap_db, snap_wal_or_empty)。"""
    os.makedirs(snap_dir, exist_ok=True)
    dst_db = os.path.join(snap_dir, base_name)
    dst_wal = dst_db + "-wal"
    tmp_db = dst_db + ".tmp"
    shutil.copyfile(src_db, tmp_db)
    os.replace(tmp_db, dst_db)

    src_wal = src_db + "-wal"
    if os.path.isfile(src_wal):
        tmp_wal = dst_wal + ".tmp"
        shutil.copyfile(src_wal, tmp_wal)
        os.replace(tmp_wal, dst_wal)
        return dst_db, dst_wal
    if os.path.isfile(dst_wal):
        # 覆盖清零旧 WAL 快照，不删除文件
        with open(dst_wal, "wb") as f:
            f.write(b"")
    return dst_db, ""


# ---------------------------------------------------------------- RongCloud storage.db XOR + WAL

def rongcloud_xor_key(appkey, user_id):
    """计算 RongCloud storage.db 的 32 字节页级 XOR 密钥。"""
    digest_ascii = hashlib.md5((str(appkey) + str(user_id)).encode("utf-8")).hexdigest().encode("ascii")
    return bytes(b ^ 0xCE for b in digest_ascii)


def _xor_page(page_bytes, key32, page_size=PAGE_SIZE):
    """对单页（page_size 字节）做 32 字节循环 XOR。"""
    if len(page_bytes) == page_size and page_size % 32 == 0:
        k_int = int.from_bytes(key32 * (page_size // 32), "little")
        return (int.from_bytes(page_bytes, "little") ^ k_int).to_bytes(page_size, "little")
    out = bytearray(len(page_bytes))
    for i, b in enumerate(page_bytes):
        out[i] = b ^ key32[i & 31]
    return bytes(out)


def _wal_checksum(data, start, length, s0, s1, little_endian):
    """SQLite WAL 标准 64 位累加校验和（每次读两个 32 位整数字）。"""
    fmt = "<II" if little_endian else ">II"
    end = start + length
    for off in range(start, end, 8):
        x0, x1 = struct.unpack_from(fmt, data, off)
        s0 = (s0 + x0 + s1) & 0xFFFFFFFF
        s1 = (s1 + x1 + s0) & 0xFFFFFFFF
    return s0, s1


def _parse_committed_wal_frames(wal_bytes, expected_page_size):
    """
    校验并解析 WAL 文件中所有已提交事务的帧。
    返回 (committed_frames, final_db_pages)：
      committed_frames = [(pgno, payload_offset), ...]
      final_db_pages = 提交记录的数据库总页数（无已提交帧时为 0）
    """
    if not wal_bytes or len(wal_bytes) < WAL_HEADER_SIZE:
        return [], 0
    magic, _fmt_ver, page_size, _ckpt_seq, salt1, salt2, hdr_c0, hdr_c1 = struct.unpack_from(">IIIIIIII", wal_bytes, 0)
    if magic == WAL_MAGIC_LE:
        little_endian = True
    elif magic == WAL_MAGIC_BE:
        little_endian = False
    else:
        return [], 0
    if page_size != expected_page_size:
        return [], 0
    s0, s1 = _wal_checksum(wal_bytes, 0, 24, 0, 0, little_endian)
    if s0 != hdr_c0 or s1 != hdr_c1:
        raise TornReadError("WAL header checksum mismatch")

    frame_size = WAL_FRAME_HEADER_SIZE + page_size
    pending = []
    committed = []
    final_pages = 0
    off = WAL_HEADER_SIZE
    total = len(wal_bytes)
    while off + frame_size <= total:
        pgno, db_size, fs1, fs2, fc0, fc1 = struct.unpack_from(">IIIIII", wal_bytes, off)
        if pgno == 0 or fs1 != salt1 or fs2 != salt2:
            break
        s0, s1 = _wal_checksum(wal_bytes, off, 8, s0, s1, little_endian)
        s0, s1 = _wal_checksum(wal_bytes, off + WAL_FRAME_HEADER_SIZE, page_size, s0, s1, little_endian)
        if s0 != fc0 or s1 != fc1:
            break
        pending.append((pgno, off + WAL_FRAME_HEADER_SIZE))
        if db_size > 0:
            committed.extend(pending)
            pending.clear()
            final_pages = db_size
        off += frame_size
    return committed, final_pages


def decrypt_rongcloud_db(src_db, out_db, appkey, user_id, src_wal=""):
    """
    离线解密 RongCloud storage.db（并回放已提交的 storage.db-wal 帧）到 out_db。
    返回 {"pages": int, "wal_frames": int}。
    """
    with open(src_db, "rb") as f:
        raw = bytearray(f.read())
    if len(raw) < 100:
        raise UnsupportedFormatError("storage.db is smaller than a SQLite header")

    key = rongcloud_xor_key(appkey, user_id)
    is_plain = raw[:16] == SQLITE_MAGIC
    if not is_plain:
        head_dec = _xor_page(bytes(raw[:32]), key, 32)
        if head_dec[:16] != SQLITE_MAGIC:
            raise UnsupportedFormatError("storage.db header does not match SQLite after XOR")
        page_size = struct.unpack_from(">H", head_dec, 16)[0]
        if page_size == 1:
            page_size = 65536
        if page_size < 512 or (page_size & (page_size - 1)) != 0:
            raise UnsupportedFormatError("storage.db has invalid page size")
        if len(raw) % page_size != 0:
            raise TornReadError("storage.db length is not a multiple of page size")
        if page_size % 32 == 0:
            k_int = int.from_bytes(key * (page_size // 32), "little")
            mv = memoryview(raw)
            for off in range(0, len(raw), page_size):
                chunk = mv[off:off + page_size]
                chunk[:] = (int.from_bytes(chunk, "little") ^ k_int).to_bytes(page_size, "little")
        else:
            for i in range(len(raw)):
                raw[i] ^= key[i & 31]
    else:
        page_size = struct.unpack_from(">H", raw, 16)[0]
        if page_size == 1:
            page_size = 65536

    wal_frames = 0
    if src_wal and os.path.isfile(src_wal) and os.path.getsize(src_wal) >= WAL_HEADER_SIZE:
        with open(src_wal, "rb") as wf:
            wal_bytes = wf.read()
        frames, final_pages = _parse_committed_wal_frames(wal_bytes, page_size)
        if frames:
            if final_pages > 0:
                target_len = final_pages * page_size
                if target_len > len(raw):
                    raw.extend(b"\x00" * (target_len - len(raw)))
                elif target_len < len(raw):
                    del raw[target_len:]
            for pgno, pay_off in frames:
                dst_off = (pgno - 1) * page_size
                if dst_off + page_size > len(raw):
                    raw.extend(b"\x00" * (dst_off + page_size - len(raw)))
                payload = wal_bytes[pay_off:pay_off + page_size]
                raw[dst_off:dst_off + page_size] = payload if is_plain else _xor_page(payload, key, page_size)
                wal_frames += 1

    # 切为 rollback 日志版本标记（01 01），避免只读打开时去寻 -shm/-wal
    if raw[18] == 2:
        raw[18] = 1
    if raw[19] == 2:
        raw[19] = 1

    os.makedirs(os.path.dirname(os.path.abspath(out_db)), exist_ok=True)
    tmp_out = out_db + ".tmp"
    with open(tmp_out, "wb") as f:
        f.write(raw)
        f.flush()
        os.fsync(f.fileno())
    os.replace(tmp_out, out_db)
    return {"pages": len(raw) // page_size, "wal_frames": wal_frames}


# ---------------------------------------------------------------- SQLCipher 4 im_v2.db

def derive_im_v2_password(user_id):
    """派生 im_v2.db 的 16 位 SQLCipher 口令（与客户端 DBManager.getDBPassword 一致）。"""
    uid = str(user_id or "").strip()
    if not uid:
        raise ValueError("user_id is required")
    digest = hashlib.sha256((uid + IM_V2_SALT).encode("utf-8")).hexdigest()
    seed = int(digest[:8], 16)
    result = [""] * 16
    used = set()
    for group_idx, key_name in enumerate(IM_CHARSET_ORDER):
        charset = IM_CHARSETS[key_name]
        for i in range(4):
            pos = (seed + group_idx * 4 + i) % 16
            while pos in used:
                pos = (pos + 1) % 16
            used.add(pos)
            val = int(digest[group_idx * 4 + i], 16)
            result[pos] = charset[val % len(charset)]
    return "".join(result)


def _sqlcipher4_keys(password, salt):
    key = hashlib.pbkdf2_hmac("sha512", password.encode("utf-8"), salt, SQLCIPHER4_KDF_ITER, 32)
    hmac_salt = bytes(b ^ 0x3A for b in salt)
    hmac_key = hashlib.pbkdf2_hmac("sha512", key, hmac_salt, SQLCIPHER4_HMAC_ITER, 32)
    return key, hmac_key


def _decrypt_sqlcipher4_page(page, pgno, key, hmac_key):
    """校验并解密单个 SQLCipher 4 4096 字节页。"""
    start = 16 if pgno == 1 else 0
    enc_end = PAGE_SIZE - SQLCIPHER4_RESERVE
    iv = page[enc_end:enc_end + 16]
    stored_mac = page[enc_end + 16:PAGE_SIZE]
    calc_mac = hmac.new(hmac_key, page[start:enc_end + 16] + struct.pack("<I", pgno), hashlib.sha512).digest()
    if not hmac.compare_digest(calc_mac, stored_mac):
        raise TornReadError("SQLCipher page %d HMAC mismatch" % pgno)
    dec = AES.new(key, AES.MODE_CBC, iv).decrypt(page[start:enc_end])
    if pgno == 1:
        return SQLITE_MAGIC + dec + (b"\x00" * SQLCIPHER4_RESERVE)
    return dec + (b"\x00" * SQLCIPHER4_RESERVE)


def decrypt_sqlcipher4_db(src_db, out_db, password, src_wal=""):
    """离线解密标准 SQLCipher 4 数据库（含可选 WAL 回放）到 out_db。"""
    with open(src_db, "rb") as f:
        raw = f.read()
    if len(raw) < PAGE_SIZE or len(raw) % PAGE_SIZE != 0:
        raise TornReadError("im database size is not a multiple of 4096 bytes")

    if raw[:16] == SQLITE_MAGIC:
        out = bytearray(raw)
        num_pages = len(raw) // PAGE_SIZE
        wal_frames = 0
        if src_wal and os.path.isfile(src_wal) and os.path.getsize(src_wal) >= WAL_HEADER_SIZE:
            with open(src_wal, "rb") as wf:
                wal_bytes = wf.read()
            frames, final_pages = _parse_committed_wal_frames(wal_bytes, PAGE_SIZE)
            if frames:
                if final_pages > 0:
                    target_len = final_pages * PAGE_SIZE
                    if target_len > len(out):
                        out.extend(b"\x00" * (target_len - len(out)))
                    elif target_len < len(out):
                        del out[target_len:]
                for pgno, pay_off in frames:
                    dst_off = (pgno - 1) * PAGE_SIZE
                    out[dst_off:dst_off + PAGE_SIZE] = wal_bytes[pay_off:pay_off + PAGE_SIZE]
                    wal_frames += 1
    else:
        salt = raw[:16]
        key, hmac_key = _sqlcipher4_keys(password, salt)
        num_pages = len(raw) // PAGE_SIZE
        out = bytearray(num_pages * PAGE_SIZE)
        for idx in range(num_pages):
            pgno = idx + 1
            page = raw[idx * PAGE_SIZE:(idx + 1) * PAGE_SIZE]
            try:
                plain_page = _decrypt_sqlcipher4_page(page, pgno, key, hmac_key)
            except TornReadError:
                if pgno == 1:
                    raise UnsupportedFormatError("im database page 1 HMAC failed")
                raise
            out[idx * PAGE_SIZE:(idx + 1) * PAGE_SIZE] = plain_page

        wal_frames = 0
        if src_wal and os.path.isfile(src_wal) and os.path.getsize(src_wal) >= WAL_HEADER_SIZE:
            with open(src_wal, "rb") as wf:
                wal_bytes = wf.read()
            frames, final_pages = _parse_committed_wal_frames(wal_bytes, PAGE_SIZE)
            if frames:
                if final_pages > 0:
                    target_len = final_pages * PAGE_SIZE
                    if target_len > len(out):
                        out.extend(b"\x00" * (target_len - len(out)))
                    elif target_len < len(out):
                        del out[target_len:]
                for pgno, pay_off in frames:
                    payload = wal_bytes[pay_off:pay_off + PAGE_SIZE]
                    plain_page = _decrypt_sqlcipher4_page(payload, pgno, key, hmac_key)
                    dst_off = (pgno - 1) * PAGE_SIZE
                    if dst_off + PAGE_SIZE > len(out):
                        out.extend(b"\x00" * (dst_off + PAGE_SIZE - len(out)))
                    out[dst_off:dst_off + PAGE_SIZE] = plain_page
                    wal_frames += 1

    if out[18] == 2:
        out[18] = 1
    if out[19] == 2:
        out[19] = 1

    os.makedirs(os.path.dirname(os.path.abspath(out_db)), exist_ok=True)
    tmp_out = out_db + ".tmp"
    with open(tmp_out, "wb") as f:
        f.write(out)
        f.flush()
        os.fsync(f.fileno())
    os.replace(tmp_out, out_db)
    return {"pages": len(out) // PAGE_SIZE, "wal_frames": wal_frames}


def decrypt_im_db(src_db, out_db, user_id, src_wal=""):
    """先用 v2 派生口令解密，若第 1 页 HMAC 不符则再试旧版固定口令。"""
    try:
        return decrypt_sqlcipher4_db(src_db, out_db, derive_im_v2_password(user_id), src_wal=src_wal)
    except UnsupportedFormatError:
        return decrypt_sqlcipher4_db(src_db, out_db, IM_LEGACY_PASSWORD, src_wal=src_wal)


# ---------------------------------------------------------------- 读取元数据与映射消息

def open_sqlite_ro(db_path):
    uri = "file:%s?mode=ro" % os.path.abspath(db_path).replace("\\", "/")
    con = sqlite3.connect(uri, uri=True, timeout=15.0)
    con.row_factory = sqlite3.Row
    con.execute("PRAGMA query_only=ON")
    con.execute("PRAGMA temp_store=MEMORY")
    return con


def extract_im_metadata(im_dec_db, my_user_id=""):
    """
    从解密后的 im_v2.db 只读提取联系人（不含手机号）和群信息。
    返回 {"people": [...], "groups": [...], "my_name": str, "my_org_name": str}。
    """
    people = []
    groups = []
    my_name = ""
    my_org_name = ""
    con = open_sqlite_ro(im_dec_db)
    try:
        tables = {r[0] for r in con.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()}
        if "user_base" in tables:
            cols = {r[1] for r in con.execute("PRAGMA table_info(user_base)").fetchall()}
            want = [c for c in ("id", "name", "nickname", "remark_name", "full_department_name", "department_name", "org_name", "position") if c in cols]
            if "id" in want:
                sql = "SELECT " + ", ".join(want) + " FROM user_base"
                for row in con.execute(sql):
                    uid = str(row["id"] or "").strip()
                    if not uid:
                        continue
                    r_name = str(row["name"] or "").strip() if "name" in cols else ""
                    r_nick = str(row["nickname"] or "").strip() if "nickname" in cols else ""
                    r_remark = str(row["remark_name"] or "").strip() if "remark_name" in cols else ""
                    full_dept = str(row["full_department_name"] or "").strip() if "full_department_name" in cols else ""
                    short_dept = str(row["department_name"] or "").strip() if "department_name" in cols else ""
                    org_name = str(row["org_name"] or "").strip() if "org_name" in cols else ""
                    position = str(row["position"] or "").strip() if "position" in cols else ""
                    display = r_name or r_nick or r_remark or uid
                    dept = full_dept or short_dept or org_name
                    people.append({
                        "user_id": uid,
                        "name": display,
                        "dept_name": dept,
                        "dept_short": short_dept,
                        "position": position,
                    })
                    if my_user_id and uid == my_user_id:
                        my_name = display
                        my_org_name = org_name

        group_table = "groupTable" if "groupTable" in tables else ("group_table" if "group_table" in tables else "")
        if group_table:
            cols = {r[1] for r in con.execute(f"PRAGMA table_info({group_table})").fetchall()}
            want = [c for c in ("group_id", "group_name", "group_remark", "current_member") if c in cols]
            if "group_id" in want:
                sql = "SELECT " + ", ".join(want) + " FROM " + group_table
                for row in con.execute(sql):
                    gid = str(row["group_id"] or "").strip()
                    if not gid:
                        continue
                    gname = str(row["group_name"] or "").strip() if "group_name" in cols else ""
                    gremark = str(row["group_remark"] or "").strip() if "group_remark" in cols else ""
                    mc = int(row["current_member"] or 0) if "current_member" in cols else 0
                    groups.append({
                        "group_id": gid,
                        "name": gname or gremark,
                        "member_count": mc,
                    })
    finally:
        con.close()
    return {"people": people, "groups": groups, "my_name": my_name, "my_org_name": my_org_name}


def _extract_plain_text(content):
    if not isinstance(content, dict):
        return ""
    extra = content.get("extra")
    if isinstance(extra, dict):
        es = extra.get("encrypt_status")
        if es is None:
            es = extra.get("encryptStatus")
        try:
            if es is not None and int(es) in (2, 4, 5, 6):
                return ""
        except (TypeError, ValueError):
            pass
    for key in ("contentText", "text", "t", "content", "c", "msg"):
        val = content.get(key)
        if isinstance(val, str):
            stripped = val.strip()
            if stripped and stripped not in ("{}", "[]") and stripped not in ("[", "{"):
                return val
    return ""


def _extract_file_name(content, inner):
    for obj in (inner, content):
        if not isinstance(obj, dict):
            continue
        for key in ("name", "fileName", "file_name"):
            val = obj.get(key)
            if isinstance(val, str) and val.strip():
                return val.strip()
    return ""


def _extract_at_me(row_mention_me, content, inner, my_user_id):
    if row_mention_me:
        return True
    if not my_user_id or not isinstance(content, dict):
        return False
    at_list = content.get("a")
    if not isinstance(at_list, list) and isinstance(inner, dict) and isinstance(inner.get("a"), list):
        at_list = inner.get("a")
    if not isinstance(at_list, list):
        mentioned = content.get("mentionedInfo")
        at_list = (
            content.get("atUserList")
            or content.get("m")
            or (mentioned.get("userIdList") if isinstance(mentioned, dict) else None)
        )
    if not isinstance(at_list, list):
        return False
    me_str = str(my_user_id)
    for item in at_list:
        if isinstance(item, dict):
            cand = item.get("i") or item.get("userId") or item.get("id") or ""
        else:
            cand = item
        if str(cand) == me_str:
            return True
    return False


def _extract_at_all(text, content):
    if text and "@所有人" in text:
        return True
    if isinstance(content, dict):
        mentioned = content.get("mentionedInfo")
        if isinstance(mentioned, dict) and mentioned.get("type") == 1:
            return True
    return False


def _extract_reference(content, inner):
    text = ""
    quote = ""
    if isinstance(content, dict):
        text = str(content.get("contentText") or content.get("text") or "")
        for ref_key in ("referMsg", "referContent", "referenceMsg"):
            ref = content.get(ref_key)
            if isinstance(ref, str) and ref.strip():
                parsed_ref = _parse_maybe_json(ref)
                if parsed_ref:
                    rc = _parse_maybe_json(parsed_ref.get("content")) or parsed_ref
                    quote = str(rc.get("contentText") or rc.get("text") or parsed_ref.get("contentText") or parsed_ref.get("text") or "")
                else:
                    quote = ref
                if quote:
                    break
            elif isinstance(ref, dict):
                rc = _parse_maybe_json(ref.get("content")) or ref
                quote = str(rc.get("contentText") or rc.get("text") or ref.get("contentText") or ref.get("text") or "")
                if quote:
                    break
    if isinstance(inner, dict):
        if not quote:
            quote = str(inner.get("contentText") or inner.get("text") or "")
        if not text:
            text = str(inner.get("contentText") or inner.get("text") or "")
    return text, quote


def map_rct_message(row, my_user_id=""):
    """将 RongCloud RCT_MESSAGE 一行映射为 archive_db.upsert_message 接受的字典；无效行返回 None。"""
    uid = str(row["extra_column5"] or "").strip()
    conv_id = str(row["target_id"] or "").strip()
    if not uid or not conv_id:
        return None

    object_name = str(row["clazz_name"] or "").strip()
    conv_type = int(row["category_id"] or 0)
    sender_id = str(row["sender_id"] or "").strip()
    sent_time_ms = int(row["send_time"] or row["receive_time"] or 0)
    direction = row["message_direction"]
    is_self = (direction == 0) or bool(my_user_id and sender_id and sender_id == str(my_user_id))

    content = _parse_maybe_json(row["content"])
    inner = _parse_maybe_json(content.get("content")) if isinstance(content, dict) else None
    ec6 = str(row["extra_column6"] or "").strip() if "extra_column6" in row.keys() else ""

    text = ""
    quote_text = ""
    is_doc = False
    extra = {}

    if object_name in ("RC:RcNtf", "RC:RcCmd"):
        text = ""
    elif object_name in ("LZ:TextMsg", "RC:TxtMsg"):
        text = _extract_plain_text(content)
    elif object_name in ("LZ:ReferenceMsg", "RC:ReferenceMsg"):
        text, quote_text = _extract_reference(content, inner)
    elif object_name == "LZ:CardNotifyMsg":
        doc_obj = None
        if isinstance(content, dict) and content.get("messageType") == "onlineFile":
            doc_obj = content
        elif isinstance(inner, dict) and inner.get("messageType") == "onlineFile":
            doc_obj = inner
        if doc_obj:
            is_doc = True
            doc_id = str(doc_obj.get("fileId") or "").strip()
            doc_name = str(doc_obj.get("fileName") or "") + str(doc_obj.get("ext") or "")
            text = "[在线文档] " + doc_name if doc_name else "[在线文档]"
            if doc_id:
                extra["docId"] = doc_id
            if doc_name:
                extra["docName"] = doc_name
        elif isinstance(content, dict):
            text = str(content.get("title") or content.get("contentText") or content.get("text") or "")
            if not text and isinstance(inner, dict):
                text = str(inner.get("title") or inner.get("contentText") or inner.get("text") or "")
    elif object_name in ("LZ:FileMsg", "RC:FileMsg", "LZ:ImageMsg", "RC:ImgMsg", "LZ:VideoMsg", "RC:SightMsg", "LZ:VoiceMsg", "RC:VcMsg", "RC:HQVCMsg", "LZ:StickerMsg"):
        fname = _extract_file_name(content, inner)
        if fname:
            extra["fileName"] = fname
    elif object_name in ("LZ:RobotMsg", "LZ:RobotChatMsg", "LZ:SolitaireEditMsg", "LZ:SolitaireMsg", "LZ:CombineMsg", "LZ:MarkdownMsg"):
        if isinstance(content, dict):
            text = str(content.get("contentText") or content.get("text") or content.get("title") or "")
        if not text and isinstance(inner, dict):
            text = str(inner.get("contentText") or inner.get("text") or inner.get("title") or "")
        if not text and ec6:
            text = ec6
    else:
        if isinstance(content, dict):
            ct = content.get("contentText") or content.get("text")
            if isinstance(ct, str):
                text = ct

    at_me = _extract_at_me(bool(row["mention_me"]), content, inner, my_user_id)
    at_all = _extract_at_all(text, content)

    return {
        "message_uid": uid,
        "conversation_id": conv_id,
        "conversation_type": conv_type,
        "sender_id": sender_id,
        "sender_name": "",
        "sent_time_ms": sent_time_ms,
        "is_self": is_self,
        "object_name": object_name,
        "text": text,
        "quote_text": quote_text,
        "at_me": at_me,
        "at_all": at_all,
        "is_doc": is_doc,
        "source_channel": "local_db",
        "extra": extra,
    }
