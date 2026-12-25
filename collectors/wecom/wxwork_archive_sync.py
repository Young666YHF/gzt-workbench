#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
wxwork_archive_sync.py —— 企业微信 PC 版聊天记录定时增量同步与结构化归档引擎。

核心流程（单次运行即完成全链路，适合由 Windows 计划任务每 15 分钟静默调用）：
  1. 归档目录第一次建立时收紧到当前用户独占，按安全标识符（wxwork_acl.py）。
  2. 单实例文件锁（archive/sync.lock）防重叠执行。
  3. 检测同会话 WXWork.exe 是否运行，并读它的文件版本。
  4. 自动从注册表 HKCU\\Software\\Tencent\\WXWork\\DataLocationPath 定位数据根目录，枚举全部账号目录。
  5. 自动识别当前已登录账号及 16 字节派生密钥：
     - 进程 PID+create_time 未变、密钥指纹 X 未变、且无其他账号目录活跃写入时，直接复用本地 keyfile（零内存读取）。
     - 发生重启、换号、多开或密钥轮换（X 变化）时，自动只读扫描 WXWork.exe 内存并刷新 keyfile。
       先按已知版本的 Codec 结构找，找不到再按通用结构兜底；每个候选都要用库文件第 1 页的指纹和文件头核对。
  6. 仅同步 4 个核心库（message.db / session.db / user.db / file.db）：
     - mtime+size 无变化直接跳过（~5ms）；
     - 仅 WAL 增长时复用已解密基准库 + 仅解密 WAL 帧覆盖（~0.2s）；
     - 发生 checkpoint 时仅差分重解密变更页，异常自动回退全量重解并重试。
  7. 写入统一结构化 SQLite 归档库（archive/wxwork_chat_archive.db）：
     - 多账号隔离（account_id），首次全量回填全部历史，后续按 message_id 游标增量入库；
     - 自动同步用户、会话（自动补齐单聊 S: 对方姓名）、群成员、语音转文字补录及近期撤回状态更新；
     - 内置触发器自动维护 CJK 规范化 FTS5 全文搜索索引（messages_fts）。
  8. 每次运行结束写一份 archive/collector-status.json（collector_status.py），告诉读取它的程序这一次的结果：
       ok              采到了
       waiting_client  企业微信没有运行
       no_account      找不到账号数据
       key_not_found   企业微信在运行，但没找到密钥（原因句里带客户端版本）
       error           出错了，详情在 archive/sync.log

写在哪里，都在归档目录 archive/ 之下，只有当前用户能读：
  wxwork_chat_archive.db     归档库
  keys/<账号>.rawkey         每个账号的 16 字节密钥（十六进制一行）
  snapshots/<账号>/raw       4 个库的加密副本
  snapshots/<账号>/base      解密过的基准明文库
  snapshots/<账号>/dec       解密后的明文，归档库从这里读
  state.json、sync.log、sync.lock、collector-status.json

严格边界：
  - 对 WXWork.exe 仅只读内存，不写内存、不注入、不挂起；对企业微信数据目录里的原文件只读打开。
  - 日志与 stdout 绝不输出密钥明文、聊天正文、联系人姓名或群名。
"""
import argparse
import datetime
import hashlib
import json
import logging
from logging.handlers import RotatingFileHandler
import msvcrt
import os
import shutil
import sqlite3
import struct
import sys
import time

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, SCRIPT_DIR)

from collector_status import read_status, write_status  # noqa: E402
from wwdb_decrypt import Codec, HDR, read_db_pages, wal_frames  # noqa: E402
from wxwork_acl import restrict_path_acl  # noqa: E402
from wxwork_memkey import (  # noqa: E402
    compute_x_for_raw_key,
    discover_account_targets,
    get_wxwork_data_root,
    list_wxwork_processes,
    save_keyfile,
    scan_active_accounts,
)
from wxwork_pb import decode_message, make_fts_text  # noqa: E402
from wxwork_version import read_file_version  # noqa: E402

# 归档目录在本目录下的 archive/；解密后的明文（snapshots/）默认也放在它里面，不放到别处。
DEFAULT_ARCHIVE_DIR = os.path.join(SCRIPT_DIR, "archive")
DEFAULT_SNAPSHOT_DIR = os.path.join(DEFAULT_ARCHIVE_DIR, "snapshots")
SYNC_DBS = ("message.db", "session.db", "user.db", "file.db")

CHANNEL = "wecom"
STATES = ("ok", "waiting_client", "no_account", "key_not_found", "error")


def build_reason(state, client_version=""):
    """每个状态写给用户看的那一句中文。ok 没有原因；key_not_found 带上客户端版本（读不到就不带）。"""
    if state == "ok":
        return ""
    if state == "waiting_client":
        return "企业微信没有运行，登录后会在 15 分钟内自动接上"
    if state == "no_account":
        return "找不到企业微信的账号数据，请先在企业微信里登录"
    if state == "key_not_found":
        if client_version:
            return "企业微信 %s 暂不支持，没有找到密钥" % client_version
        return "企业微信 暂不支持，没有找到密钥"
    if state == "error":
        return "采集出错，详细信息在本目录的 sync.log 里"
    raise ValueError("unknown collector state: %r" % (state,))


def snapshot_dir_for(args):
    """快照目录：命令行给了就用它，否则在归档目录下面，明文不离开受限的归档目录。"""
    archive_dir = os.path.abspath(args.archive_dir)
    return os.path.abspath(args.snapshot_dir or os.path.join(archive_dir, "snapshots"))


# ---------- 日志与权限 ----------

def setup_logger(log_path, console=False):
    os.makedirs(os.path.dirname(os.path.abspath(log_path)), exist_ok=True)
    logger = logging.getLogger("wxwork_sync")
    logger.setLevel(logging.INFO)
    logger.handlers.clear()
    fmt = logging.Formatter("%(asctime)s [%(levelname)s] %(message)s", datefmt="%Y-%m-%d %H:%M:%S")
    fh = RotatingFileHandler(log_path, maxBytes=5 * 1024 * 1024, backupCount=3, encoding="utf-8")
    fh.setFormatter(fmt)
    logger.addHandler(fh)
    if console:
        sh = logging.StreamHandler(sys.stdout)
        sh.setFormatter(fmt)
        logger.addHandler(sh)
    return logger


def _ensure_restricted_dir(path):
    """目录不存在就建，并在建的同时收紧到当前用户独占。已经在的不动。"""
    if not os.path.isdir(path):
        os.makedirs(path, exist_ok=True)
        restrict_path_acl(path)


def _logger_or_none(log_path, console=False):
    """日志建不起来时返回 None：写不了日志不能挡住写状态文件。"""
    try:
        return setup_logger(log_path, console=console)
    except Exception:
        return None


def _previous_client_version(archive_dir):
    """上一次状态文件里的客户端版本；没有就当空。"""
    previous = read_status(archive_dir)
    version = previous.get("clientVersion") if isinstance(previous, dict) else None
    return version if isinstance(version, str) else ""


class SingleInstanceLock:
    def __init__(self, lock_path):
        self.lock_path = lock_path
        self.fh = None

    def acquire(self):
        os.makedirs(os.path.dirname(os.path.abspath(self.lock_path)), exist_ok=True)
        self.fh = open(self.lock_path, "a+b")
        try:
            self.fh.seek(0)
            msvcrt.locking(self.fh.fileno(), msvcrt.LK_NBLCK, 1)
            return True
        except OSError:
            self.fh.close()
            self.fh = None
            return False

    def release(self):
        if self.fh:
            try:
                self.fh.seek(0)
                msvcrt.locking(self.fh.fileno(), msvcrt.LK_UNLCK, 1)
            except OSError:
                pass
            self.fh.close()
            self.fh = None


# ---------- 归档库 Schema 初始化 ----------

SCHEMA_SQL = """
PRAGMA journal_mode=WAL;
PRAGMA synchronous=NORMAL;
PRAGMA temp_store=MEMORY;

CREATE TABLE IF NOT EXISTS accounts (
    account_id TEXT PRIMARY KEY,
    data_dir TEXT NOT NULL,
    key_sha256_8 TEXT NOT NULL,
    db_x_hex TEXT NOT NULL,
    last_message_id INTEGER NOT NULL DEFAULT 0,
    last_small_message_id INTEGER NOT NULL DEFAULT 0,
    last_sync_at TEXT NOT NULL,
    total_messages INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS users (
    account_id TEXT NOT NULL,
    user_id INTEGER NOT NULL,
    name TEXT NOT NULL DEFAULT '',
    real_name TEXT NOT NULL DEFAULT '',
    english_name TEXT NOT NULL DEFAULT '',
    account TEXT NOT NULL DEFAULT '',
    position TEXT NOT NULL DEFAULT '',
    corp_id INTEGER NOT NULL DEFAULT 0,
    external_corp_name TEXT NOT NULL DEFAULT '',
    updated_at TEXT NOT NULL,
    PRIMARY KEY (account_id, user_id)
);

CREATE TABLE IF NOT EXISTS conversations (
    account_id TEXT NOT NULL,
    conversation_id TEXT NOT NULL,
    con_numeric_id INTEGER NOT NULL DEFAULT 0,
    conv_type TEXT NOT NULL DEFAULT '',
    name TEXT NOT NULL DEFAULT '',
    remark TEXT NOT NULL DEFAULT '',
    create_time INTEGER NOT NULL DEFAULT 0,
    last_message_time INTEGER NOT NULL DEFAULT 0,
    member_count INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (account_id, conversation_id)
);

CREATE TABLE IF NOT EXISTS conversation_members (
    account_id TEXT NOT NULL,
    conversation_id TEXT NOT NULL,
    user_id INTEGER NOT NULL,
    nick_name TEXT NOT NULL DEFAULT '',
    is_admin INTEGER NOT NULL DEFAULT 0,
    join_time INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (account_id, conversation_id, user_id)
);

CREATE TABLE IF NOT EXISTS messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    account_id TEXT NOT NULL,
    source_table TEXT NOT NULL DEFAULT 'message_table',
    message_id INTEGER NOT NULL,
    server_id INTEGER NOT NULL DEFAULT 0,
    sequence INTEGER NOT NULL DEFAULT 0,
    conversation_id TEXT NOT NULL,
    conversation_name TEXT NOT NULL DEFAULT '',
    sender_id INTEGER NOT NULL DEFAULT 0,
    sender_name TEXT NOT NULL DEFAULT '',
    send_time INTEGER NOT NULL DEFAULT 0,
    send_time_iso TEXT NOT NULL DEFAULT '',
    content_type INTEGER NOT NULL DEFAULT 0,
    msg_type TEXT NOT NULL DEFAULT '',
    flag INTEGER NOT NULL DEFAULT 0,
    is_revoked INTEGER NOT NULL DEFAULT 0,
    text TEXT NOT NULL DEFAULT '',
    quote_json TEXT NOT NULL DEFAULT '',
    mentions_json TEXT NOT NULL DEFAULT '',
    media_json TEXT NOT NULL DEFAULT '',
    local_path TEXT NOT NULL DEFAULT '',
    voice_text TEXT NOT NULL DEFAULT '',
    ocr_text TEXT NOT NULL DEFAULT '',
    fts_text TEXT NOT NULL DEFAULT '',
    synced_at TEXT NOT NULL,
    UNIQUE(account_id, source_table, message_id)
);

CREATE INDEX IF NOT EXISTS idx_messages_acct_time ON messages(account_id, send_time DESC);
CREATE INDEX IF NOT EXISTS idx_messages_acct_conv_time ON messages(account_id, conversation_id, send_time DESC);
CREATE INDEX IF NOT EXISTS idx_messages_acct_sender ON messages(account_id, sender_id, send_time DESC);
CREATE INDEX IF NOT EXISTS idx_messages_acct_type ON messages(account_id, msg_type, send_time DESC);
CREATE INDEX IF NOT EXISTS idx_messages_acct_msgid ON messages(account_id, source_table, message_id DESC);

CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
    fts_text,
    content='messages',
    content_rowid='id',
    tokenize='unicode61'
);

CREATE TRIGGER IF NOT EXISTS messages_ai AFTER INSERT ON messages BEGIN
    INSERT INTO messages_fts(rowid, fts_text) VALUES (new.id, new.fts_text);
END;

CREATE TRIGGER IF NOT EXISTS messages_ad AFTER DELETE ON messages BEGIN
    INSERT INTO messages_fts(messages_fts, rowid, fts_text) VALUES ('delete', old.id, old.fts_text);
END;

CREATE TRIGGER IF NOT EXISTS messages_au AFTER UPDATE OF fts_text ON messages BEGIN
    INSERT INTO messages_fts(messages_fts, rowid, fts_text) VALUES ('delete', old.id, old.fts_text);
    INSERT INTO messages_fts(rowid, fts_text) VALUES (new.id, new.fts_text);
END;
"""


def open_archive_db(db_path):
    os.makedirs(os.path.dirname(os.path.abspath(db_path)), exist_ok=True)
    con = sqlite3.connect(db_path, timeout=30.0)
    con.executescript(SCHEMA_SQL)
    return con


# ---------- 增量解密（基准页缓存 + WAL 快速覆盖 + 异常自动全量回退） ----------

def _file_sig(path):
    try:
        st = os.stat(path)
        return [st.st_size, st.st_mtime_ns]
    except OSError:
        return [0, 0]


def _sample_hash(path):
    """取文件首/中/尾各 64KB 计算短指纹，防止 mtime 未刷新但内容已变。"""
    try:
        sz = os.path.getsize(path)
        h = hashlib.sha256()
        h.update(struct.pack("<Q", sz))
        with open(path, "rb") as f:
            chunk = 65536
            h.update(f.read(chunk))
            if sz > chunk * 2:
                f.seek(sz // 2)
                h.update(f.read(chunk))
            if sz > chunk:
                f.seek(max(0, sz - chunk))
                h.update(f.read(chunk))
        return h.hexdigest()[:16]
    except OSError:
        return ""


def _read_x(path):
    try:
        with open(path, "rb") as f:
            hdr = f.read(24)
        return hdr[:8].hex() if len(hdr) == 24 and hdr[:16] != HDR else ""
    except OSError:
        return ""


def _apply_wal_to_base_copy(base_dec_path, wal_copy_path, out_dec_path, codec, ps):
    """复制基准解密文件并仅对 WAL 已提交帧做随机偏移覆盖，避免重解整库。"""
    frames, commit_db_size = wal_frames(wal_copy_path, ps)
    shutil.copy2(base_dec_path, out_dec_path)
    base_pages = os.path.getsize(base_dec_path) // ps
    maxp = commit_db_size if commit_db_size > 0 else max([base_pages] + [pg for pg, _ in frames])
    with open(out_dec_path, "r+b") as f:
        if maxp < base_pages:
            f.truncate(maxp * ps)
        elif maxp > base_pages:
            f.seek(maxp * ps - 1)
            f.write(b"\x00")
        for pgno, data in frames:
            if 1 <= pgno <= maxp:
                dec = codec.dec_page(pgno, data)
                f.seek((pgno - 1) * ps)
                f.write(dec)
        # 更新页 1 头部（页数 + legacy journal + 递增 change counter）
        f.seek(0)
        h = bytearray(f.read(100))
        struct.pack_into(">I", h, 28, maxp)
        h[18] = 1
        h[19] = 1
        struct.pack_into(">I", h, 24, (struct.unpack(">I", h[24:28])[0] + 1) & 0xFFFFFFFF)
        f.seek(0)
        f.write(h)
    return len(frames), maxp


def _full_or_diff_decrypt_base(src_db_path, raw_copy_path, base_dec_path, codec):
    """复制活库并与上次加密副本按 4KB 页比对，仅解密变更页，更新基准明文库。"""
    prev_raw = None
    prev_base = None
    if os.path.isfile(raw_copy_path) and os.path.isfile(base_dec_path):
        try:
            prev_raw = open(raw_copy_path, "rb").read()
            prev_base = bytearray(open(base_dec_path, "rb").read())
        except OSError:
            prev_raw = None
            prev_base = None

    tmp_raw = raw_copy_path + ".tmp"
    shutil.copy2(src_db_path, tmp_raw)
    new_raw = open(tmp_raw, "rb").read()
    ps = struct.unpack(">H", new_raw[16:18])[0]
    ps = 65536 if ps == 1 else ps
    n = len(new_raw) // ps
    if new_raw[:8] != codec.x():
        os.replace(tmp_raw, raw_copy_path)
        raise ValueError(f"key X mismatch for {os.path.basename(src_db_path)}")

    reused = 0
    decrypted = 0
    can_diff = (
        prev_raw is not None
        and prev_base is not None
        and len(prev_base) >= (len(prev_raw) // ps) * ps
        and len(prev_raw) >= ps
    )
    prev_n = (len(prev_raw) // ps) if can_diff else 0
    out = bytearray(n * ps)
    for i in range(n):
        off = i * ps
        end = off + ps
        if can_diff and i < prev_n and new_raw[off:end] == prev_raw[off:end]:
            out[off:end] = prev_base[off:end]
            reused += 1
        else:
            out[off:end] = codec.dec_page(i + 1, new_raw[off:end])
            decrypted += 1

    tmp_base = base_dec_path + ".tmp"
    with open(tmp_base, "wb") as f:
        f.write(out)
    os.replace(tmp_base, base_dec_path)
    os.replace(tmp_raw, raw_copy_path)
    return ps, n, reused, decrypted


def sync_decrypted_db(data_dir, db_name, snap_acct_dir, codec, prev_fp, logger):
    """
    确保 snap_acct_dir/dec/<db_name> 为最新解密副本。
    返回 (changed: bool, dec_path: str, new_fp: dict)。
    """
    src_db = os.path.join(data_dir, db_name)
    src_wal = src_db + "-wal"
    if not os.path.isfile(src_db):
        return False, "", prev_fp or {}

    raw_dir = os.path.join(snap_acct_dir, "raw")
    base_dir = os.path.join(snap_acct_dir, "base")
    dec_dir = os.path.join(snap_acct_dir, "dec")
    for d in (raw_dir, base_dir, dec_dir):
        os.makedirs(d, exist_ok=True)

    raw_copy = os.path.join(raw_dir, db_name)
    wal_copy = raw_copy + "-wal"
    base_dec = os.path.join(base_dir, db_name)
    out_dec = os.path.join(dec_dir, db_name)

    db_sig = _file_sig(src_db)
    wal_sig = _file_sig(src_wal)
    cur_x = _read_x(src_db)
    if not cur_x:
        # 明文库直接复制
        if prev_fp and prev_fp.get("db_sig") == db_sig and os.path.isfile(out_dec):
            return False, out_dec, prev_fp
        shutil.copy2(src_db, out_dec)
        return True, out_dec, {"db_sig": db_sig, "wal_sig": wal_sig, "plain": True}

    # 无变化快速跳过
    if (
        prev_fp
        and prev_fp.get("x_hex") == cur_x
        and prev_fp.get("db_sig") == db_sig
        and prev_fp.get("wal_sig") == wal_sig
        and os.path.isfile(out_dec)
    ):
        return False, out_dec, prev_fp

    last_err = None
    for attempt in range(2):
        try:
            db_hash = _sample_hash(src_db)
            base_valid = (
                attempt == 0
                and prev_fp
                and prev_fp.get("x_hex") == cur_x
                and prev_fp.get("db_sig") == db_sig
                and prev_fp.get("db_hash") == db_hash
                and os.path.isfile(base_dec)
            )
            if base_valid:
                ps = prev_fp.get("page_size", 4096)
                mode = "wal-only"
            else:
                if attempt > 0 and os.path.isfile(base_dec):
                    # 重试时放弃旧缓存强制全量重解
                    prev_fp = {}
                ps, n, reused, decrypted = _full_or_diff_decrypt_base(src_db, raw_copy, base_dec, codec)
                mode = f"diff(reused={reused},dec={decrypted})"

            if os.path.isfile(src_wal) and os.path.getsize(src_wal) >= 32:
                shutil.copy2(src_wal, wal_copy)
            else:
                # 若原库已 checkpoint 清空 WAL，避免误套用旧 wal_copy
                if os.path.isfile(wal_copy):
                    open(wal_copy, "wb").close()

            tmp_dec = out_dec + ".tmp"
            wal_cnt, maxp = _apply_wal_to_base_copy(base_dec, wal_copy, tmp_dec, codec, ps)

            # 轻量可读校验（确保没有撞上企微正在 checkpoint 的撕裂页）
            con = sqlite3.connect("file:%s?mode=ro&immutable=1" % os.path.abspath(tmp_dec).replace("\\", "/"), uri=True)
            try:
                con.execute("select count(*) from sqlite_master").fetchone()
            finally:
                con.close()

            os.replace(tmp_dec, out_dec)
            new_fp = {
                "x_hex": cur_x,
                "db_sig": _file_sig(src_db),
                "wal_sig": _file_sig(src_wal),
                "db_hash": db_hash,
                "page_size": ps,
            }
            logger.info("  db=%s mode=%s wal_frames=%d pages=%d", db_name, mode, wal_cnt, maxp)
            return True, out_dec, new_fp
        except Exception as e:
            last_err = e
            logger.warning("  db=%s attempt=%d failed (%s), retrying...", db_name, attempt + 1, e)
            time.sleep(0.5)
    raise RuntimeError(f"failed to decrypt {db_name}: {last_err}")


# ---------- 账号检测与密钥轮换管理 ----------

def _load_raw_key_file(path):
    try:
        hx = open(path, encoding="ascii").read().strip()
        rk = bytes.fromhex(hx)
        return rk if len(rk) == 16 else None
    except Exception:
        return None


def resolve_active_accounts(data_root, archive_dir, state, force_rescan, logger, procs=None, targets=None):
    """
    自动确定当前已登录的账号及其有效 16 字节派生密钥。
    返回 (active_list, proc_sig)，其中 active_list 元素为 {account_id, account_dir, data_dir, x_hex, raw_key, key_sha256_8, pid}。
    procs、targets 是调用方已经取到的进程列表和账号目录，不传就自己取；传了可以保证一次运行里只看一次进程列表。
    """
    procs = list_wxwork_processes(same_session_only=True) if procs is None else procs
    if not procs:
        return [], []
    proc_sig = [[p["pid"], p["create_time"]] for p in procs]
    all_targets = discover_account_targets(data_root) if targets is None else targets
    if not all_targets:
        return [], proc_sig
    targets_by_acct = {info["account_id"]: info for info in all_targets.values()}

    keys_dir = os.path.join(archive_dir, "keys")
    _ensure_restricted_dir(keys_dir)

    # 判断缓存是否可复用（免扫描进程内存）
    cached_proc_sig = state.get("proc_sig") or []
    cached_active = state.get("active_accounts") or {}
    need_scan = force_rescan or (cached_proc_sig != proc_sig) or (not cached_active)

    # 额外检测：是否有不在缓存里的账号目录在最近有活跃写入（应对同 PID 内热切账号）
    if not need_scan:
        last_scan_ts = float(state.get("last_key_scan_ts", 0))
        for acct_id, info in targets_by_acct.items():
            if acct_id not in cached_active:
                mdb = info["message_db"]
                wal = mdb + "-wal"
                mt = max(
                    os.path.getmtime(mdb),
                    os.path.getmtime(wal) if os.path.isfile(wal) and os.path.getsize(wal) > 0 else 0,
                )
                if mt > last_scan_ts:
                    logger.info("detected activity in uncached account=%s, triggering key rescan", acct_id)
                    need_scan = True
                    break

    # 检查缓存账号的 X 与 keyfile 是否依然有效（应对密钥轮换）
    active_list = []
    if not need_scan:
        for acct_id, meta in cached_active.items():
            info = targets_by_acct.get(acct_id)
            if not info:
                need_scan = True
                break
            kf = os.path.join(keys_dir, f"{acct_id}.rawkey")
            rk = _load_raw_key_file(kf)
            if not rk or compute_x_for_raw_key(rk).hex() != info["x_hex"]:
                logger.info("key rotation or missing keyfile for account=%s (X=%s), rescanning", acct_id, info["x_hex"])
                need_scan = True
                break
            active_list.append({
                "account_id": acct_id,
                "account_dir": info["account_dir"],
                "data_dir": info["data_dir"],
                "x_hex": info["x_hex"],
                "raw_key": rk,
                "key_sha256_8": hashlib.sha256(rk).hexdigest()[:8],
                "pid": meta.get("pid", 0),
            })

    if need_scan:
        hits, st = scan_active_accounts(data_root=data_root, targets_by_x=all_targets, fallback_scan=True)
        logger.info(
            "memkey scan: procs=%d targets=%d scanned_MB=%.1f elapsed=%.2fs active_hits=%d",
            len(procs), st["targets"], st["scanned_mb"], st["elapsed"], len(hits),
        )
        active_list = []
        new_cached = {}
        for acct_id, h in sorted(hits.items()):
            kf = os.path.join(keys_dir, f"{acct_id}.rawkey")
            save_keyfile(kf, h["raw_key"])
            active_list.append({
                "account_id": acct_id,
                "account_dir": h["account_dir"],
                "data_dir": h["data_dir"],
                "x_hex": h["x_hex"],
                "raw_key": h["raw_key"],
                "key_sha256_8": h["key_sha256_8"],
                "pid": h["pid"],
            })
            new_cached[acct_id] = {
                "pid": h["pid"],
                "x_hex": h["x_hex"],
                "key_sha256_8": h["key_sha256_8"],
            }
        state["proc_sig"] = proc_sig
        state["active_accounts"] = new_cached
        state["last_key_scan_ts"] = time.time()

    return active_list, proc_sig


# ---------- 归档库同步：users / conversations / messages ----------

def _ro_sqlite(path):
    return sqlite3.connect("file:%s?mode=ro&immutable=1" % os.path.abspath(path).replace("\\", "/"), uri=True)


def _conv_type_from_id(cid):
    if cid.startswith("R:"):
        return "room"
    if cid.startswith("S:"):
        return "single"
    if cid.startswith(("Y:", "AP")):
        return "app"
    if cid.startswith("MA"):
        return "mail"
    if cid.startswith("M:"):
        return "meeting"
    return "other"


def _format_ts_iso(ts):
    if not ts or ts <= 0:
        return ""
    try:
        return datetime.datetime.fromtimestamp(ts).strftime("%Y-%m-%d %H:%M:%S")
    except (OSError, OverflowError, ValueError):
        return ""


def sync_users_to_archive(arc_con, acct_id, user_dec_path, now_iso):
    if not user_dec_path or not os.path.isfile(user_dec_path):
        return 0
    src = _ro_sqlite(user_dec_path)
    try:
        rows = src.execute(
            "select id, coalesce(name,''), coalesce(real_name,''), coalesce(english_name,''), "
            "coalesce(account,''), coalesce(position,''), coalesce(corp_id,0), coalesce(external_corp_name,'') "
            "from user_table"
        ).fetchall()
    finally:
        src.close()
    arc_con.executemany(
        "INSERT INTO users(account_id,user_id,name,real_name,english_name,account,position,corp_id,external_corp_name,updated_at) "
        "VALUES(?,?,?,?,?,?,?,?,?,?) "
        "ON CONFLICT(account_id,user_id) DO UPDATE SET "
        "name=excluded.name, real_name=excluded.real_name, english_name=excluded.english_name, "
        "account=excluded.account, position=excluded.position, corp_id=excluded.corp_id, "
        "external_corp_name=excluded.external_corp_name, updated_at=excluded.updated_at",
        [(acct_id, r[0], r[1], r[2], r[3], r[4], r[5], r[6], r[7], now_iso) for r in rows],
    )
    return len(rows)


def sync_conversations_to_archive(arc_con, acct_id, sess_dec_path, user_map, now_iso):
    if not sess_dec_path or not os.path.isfile(sess_dec_path):
        return 0
    src = _ro_sqlite(sess_dec_path)
    try:
        conv_rows = src.execute(
            "select id, coalesce(con_numeric_id,0), coalesce(name,''), coalesce(roomname_remark,''), "
            "coalesce(create_time,0), coalesce(last_message_time,0) from conversation_table"
        ).fetchall()
        mem_rows = src.execute(
            "select conversation_id, user_id, coalesce(nick_name,''), coalesce(is_admin,0), coalesce(join_time,0) "
            "from conversation_user_table"
        ).fetchall()
    finally:
        src.close()

    # 统计群成员数并建立单聊对端查表
    mem_cnt = {}
    conv_peers = {}
    self_uid = int(acct_id) if acct_id.isdigit() else 0
    for cid, uid, nick, _, _ in mem_rows:
        mem_cnt[cid] = mem_cnt.get(cid, 0) + 1
        if uid != self_uid and cid not in conv_peers:
            conv_peers[cid] = (uid, nick)

    out_convs = []
    for cid, cnid, name, remark, ctime, ltime in conv_rows:
        ctype = _conv_type_from_id(cid)
        resolved_name = name
        if not resolved_name and ctype == "single":
            # S:<uid1>_<uid2> 格式优先解析对方 ID
            parts = cid[2:].split("_")
            peer_uid = 0
            for p in parts:
                if p.isdigit() and int(p) != self_uid:
                    peer_uid = int(p)
                    break
            if not peer_uid and cid in conv_peers:
                peer_uid = conv_peers[cid][0]
            if peer_uid and peer_uid in user_map:
                resolved_name = user_map[peer_uid]
            elif cid in conv_peers and conv_peers[cid][1]:
                resolved_name = conv_peers[cid][1]
        out_convs.append((
            acct_id, cid, cnid, ctype, resolved_name, remark, ctime, ltime, mem_cnt.get(cid, 0), now_iso,
        ))

    arc_con.executemany(
        "INSERT INTO conversations(account_id,conversation_id,con_numeric_id,conv_type,name,remark,create_time,last_message_time,member_count,updated_at) "
        "VALUES(?,?,?,?,?,?,?,?,?,?) "
        "ON CONFLICT(account_id,conversation_id) DO UPDATE SET "
        "con_numeric_id=excluded.con_numeric_id, conv_type=excluded.conv_type, name=excluded.name, "
        "remark=excluded.remark, create_time=excluded.create_time, last_message_time=excluded.last_message_time, "
        "member_count=excluded.member_count, updated_at=excluded.updated_at",
        out_convs,
    )
    arc_con.executemany(
        "INSERT INTO conversation_members(account_id,conversation_id,user_id,nick_name,is_admin,join_time) "
        "VALUES(?,?,?,?,?,?) "
        "ON CONFLICT(account_id,conversation_id,user_id) DO UPDATE SET "
        "nick_name=excluded.nick_name, is_admin=excluded.is_admin, join_time=excluded.join_time",
        [(acct_id, r[0], r[1], r[2], r[3], r[4]) for r in mem_rows],
    )
    return len(out_convs)


def _load_lookup_maps(arc_con, acct_id):
    user_map = {}
    for uid, name, real_name, eng, acct in arc_con.execute(
        "select user_id, name, real_name, english_name, account from users where account_id=?", (acct_id,)
    ):
        disp = name or real_name or eng or acct
        if disp:
            user_map[uid] = disp

    conv_map = {}
    for cid, name, remark in arc_con.execute(
        "select conversation_id, name, remark from conversations where account_id=?", (acct_id,)
    ):
        conv_map[cid] = remark or name

    nick_map = {}
    for cid, uid, nick in arc_con.execute(
        "select conversation_id, user_id, nick_name from conversation_members where account_id=? and nick_name != ''",
        (acct_id,),
    ):
        nick_map[(cid, uid)] = nick
    return user_map, conv_map, nick_map


def _load_file_hints(file_dec_path, min_msg_id):
    hints = {}
    if not file_dec_path or not os.path.isfile(file_dec_path):
        return hints
    con = _ro_sqlite(file_dec_path)
    try:
        q = (
            "select message_id, coalesce(name,''), coalesce(size,0), coalesce(md5,'') "
            "from file_table4 where message_id > ?"
        )
        for mid, name, size, md5 in con.execute(q, (min_msg_id,)):
            if mid not in hints:
                hints[mid] = {"name": name, "size": size, "md5": md5}
    except sqlite3.OperationalError:
        pass
    finally:
        con.close()
    return hints


def sync_messages_to_archive(arc_con, acct_info, msg_dec_path, file_dec_path, now_iso, logger):
    acct_id = acct_info["account_id"]
    acct_dir = acct_info["account_dir"]
    user_map, conv_map, nick_map = _load_lookup_maps(arc_con, acct_id)
    self_uid = int(acct_id) if acct_id.isdigit() else 0

    row = arc_con.execute(
        "select last_message_id, last_small_message_id from accounts where account_id=?", (acct_id,)
    ).fetchone()
    last_main_id = row[0] if row else 0
    last_small_id = row[1] if row else 0

    src = _ro_sqlite(msg_dec_path)
    try:
        # 1. 加载语音转文字映射
        voice_map = {}
        try:
            for mid, txt in src.execute("select message_id, coalesce(text,'') from msg_voice2text where text != ''"):
                voice_map[mid] = txt
        except sqlite3.OperationalError:
            pass

        # 2. 加载 file.db 附件线索（仅针对增量区间）
        file_hints = _load_file_hints(file_dec_path, min(last_main_id, last_small_id))

        inserted_total = 0
        new_cursors = {"message_table": last_main_id, "message_small_table": last_small_id}

        for tbl, cursor in (("message_table", last_main_id), ("message_small_table", last_small_id)):
            cur = src.execute(
                f"select message_id, server_id, sequence, sender_id, conversation_id, content_type, "
                f"send_time, flag, content, extra_content from {tbl} "
                f"where message_id > ? order by message_id asc",
                (cursor,),
            )
            batch = []
            max_id = cursor
            while True:
                rows = cur.fetchmany(5000)
                if not rows:
                    break
                for mid, svrid, seq, sid, cid, ct, stime, flag, content, extra in rows:
                    if mid > max_id:
                        max_id = mid
                    # 实测 msg_voice2text.message_id 存的是 message_table.server_id
                    vtext = (voice_map.get(svrid) or voice_map.get(mid, "")) if tbl == "message_table" else ""
                    fhint = file_hints.get(mid) if tbl == "message_table" else None
                    dec = decode_message(
                        content_type=ct,
                        content=content,
                        extra_content=extra,
                        send_time=stime,
                        account_dir=acct_dir,
                        voice_text=vtext,
                        file_hint=fhint,
                    )
                    cname = conv_map.get(cid, "")
                    if not cname and cid.startswith("S:"):
                        for p in cid[2:].split("_"):
                            if p.isdigit() and int(p) != self_uid and int(p) in user_map:
                                cname = user_map[int(p)]
                                break
                    sname = user_map.get(sid) or nick_map.get((cid, sid), "")
                    media_names = " ".join(
                        m.get("name", "") or m.get("title", "") for m in dec["media"] if m.get("name") or m.get("title")
                    )
                    q_text = dec["quote"].get("text", "") if dec["quote"] else ""
                    fts = make_fts_text(dec["text"], vtext, dec["ocr_text"], q_text, media_names, sname, cname)

                    batch.append((
                        acct_id,
                        tbl,
                        mid,
                        svrid,
                        seq,
                        cid,
                        cname,
                        sid,
                        sname,
                        stime,
                        _format_ts_iso(stime),
                        ct,
                        dec["msg_type"],
                        flag,
                        dec["is_revoked"],
                        dec["text"],
                        json.dumps(dec["quote"], ensure_ascii=False) if dec["quote"] else "",
                        json.dumps(dec["mentions"], ensure_ascii=False) if dec["mentions"] else "",
                        json.dumps(dec["media"], ensure_ascii=False) if dec["media"] else "",
                        dec["local_path"],
                        vtext,
                        dec["ocr_text"],
                        fts,
                        now_iso,
                    ))
                if batch:
                    arc_con.executemany(
                        "INSERT OR REPLACE INTO messages("
                        "account_id,source_table,message_id,server_id,sequence,conversation_id,conversation_name,"
                        "sender_id,sender_name,send_time,send_time_iso,content_type,msg_type,flag,is_revoked,"
                        "text,quote_json,mentions_json,media_json,local_path,voice_text,ocr_text,fts_text,synced_at"
                        ") VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                        batch,
                    )
                    arc_con.commit()
                    inserted_total += len(batch)
                    if inserted_total % 50000 < len(batch) and inserted_total >= 50000:
                        logger.info("  backfill progress account=%s inserted=%d", acct_id, inserted_total)
                    batch.clear()
            new_cursors[tbl] = max_id

        # 3. 增量补录：已入库语音消息的新增转文字结果 + 近期被撤回消息的状态更新
        updated_cnt = 0
        if last_main_id > 0:
            if voice_map:
                pending_v = arc_con.execute(
                    "select id, message_id, server_id, sender_name, conversation_name from messages "
                    "where account_id=? and source_table='message_table' and msg_type='voice' and voice_text=''",
                    (acct_id,),
                ).fetchall()
                v_updates = []
                for rid, mid, svrid, sname, cname in pending_v:
                    vt = voice_map.get(svrid) or voice_map.get(mid)
                    if vt:
                        fts = make_fts_text(vt, sname, cname)
                        v_updates.append((vt, vt, fts, now_iso, rid))
                if v_updates:
                    arc_con.executemany(
                        "UPDATE messages SET text=?, voice_text=?, fts_text=?, synced_at=? WHERE id=?",
                        v_updates,
                    )
                    updated_cnt += len(v_updates)

            # 检查最近 500 条是否有刚被撤回的消息（content_type 变成 1011）
            rev_ids = [
                r[0]
                for r in src.execute(
                    "select message_id from (select message_id, content_type from message_table order by message_id desc limit 500) "
                    "where content_type = 1011"
                ).fetchall()
            ]
            if rev_ids:
                placeholders = ",".join("?" for _ in rev_ids)
                cur_u = arc_con.execute(
                    f"UPDATE messages SET content_type=1011, msg_type='revoked', is_revoked=1, text='[已撤回消息]', synced_at=? "
                    f"WHERE account_id=? and source_table='message_table' and is_revoked=0 and message_id in ({placeholders})",
                    [now_iso, acct_id] + rev_ids,
                )
                updated_cnt += cur_u.rowcount

        total_msgs = arc_con.execute(
            "select count(*) from messages where account_id=?", (acct_id,)
        ).fetchone()[0]
        arc_con.execute(
            "INSERT INTO accounts(account_id,data_dir,key_sha256_8,db_x_hex,last_message_id,last_small_message_id,last_sync_at,total_messages) "
            "VALUES(?,?,?,?,?,?,?,?) "
            "ON CONFLICT(account_id) DO UPDATE SET "
            "data_dir=excluded.data_dir, key_sha256_8=excluded.key_sha256_8, db_x_hex=excluded.db_x_hex, "
            "last_message_id=excluded.last_message_id, last_small_message_id=excluded.last_small_message_id, "
            "last_sync_at=excluded.last_sync_at, total_messages=excluded.total_messages",
            (
                acct_id,
                acct_info["data_dir"],
                acct_info["key_sha256_8"],
                acct_info["x_hex"],
                new_cursors["message_table"],
                new_cursors["message_small_table"],
                now_iso,
                total_msgs,
            ),
        )
        arc_con.commit()
        return inserted_total, updated_cnt, total_msgs
    finally:
        src.close()


# ---------- 主入口 ----------

def load_state(path):
    if os.path.isfile(path):
        try:
            return json.load(open(path, encoding="utf-8"))
        except Exception:
            return {}
    return {}


def save_state(path, state):
    os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(state, f, ensure_ascii=False, indent=2)
    os.replace(tmp, path)


def run_sync(args):
    """跑一次，返回退出码。结束时写一份状态文件；被别的实例挡住而没跑的那一次不写。"""
    archive_dir = os.path.abspath(args.archive_dir)
    snap_dir = snapshot_dir_for(args)
    state_path = os.path.join(archive_dir, "state.json")
    first_init = not os.path.isdir(archive_dir)
    os.makedirs(archive_dir, exist_ok=True)

    logger = None
    lock = None
    outcome = None  # (state, reason)；None 表示这一次不写状态文件
    client_version = ""
    t0 = time.time()
    try:
        state = load_state(state_path)
        if first_init or not state.get("archive_acl_ok"):
            # 要赶在这个目录里写下任何东西之前：解密后的明文就放在这里
            restrict_path_acl(archive_dir)
            state["archive_acl_ok"] = True
            save_state(state_path, state)

        logger = setup_logger(os.path.join(archive_dir, "sync.log"), console=args.verbose)
        lock = SingleInstanceLock(os.path.join(archive_dir, "sync.lock"))
        if not lock.acquire():
            # 正在跑的那一个会写状态文件，这里不抢
            logger.info("another sync instance is already running, skipping")
            return 0

        procs = list_wxwork_processes(same_session_only=True)
        if procs:
            client_version = read_file_version(procs[0].get("image") or "")
        else:
            client_version = _previous_client_version(archive_dir)
        shown_version = client_version or "unknown"

        # 没采到分三种，各记各的一行，各写各的状态
        if not procs:
            logger.info(
                "WXWork is not running in this session, waiting for the client (state=waiting_client client=%s elapsed=%.2fs)",
                shown_version, time.time() - t0,
            )
            outcome = ("waiting_client", build_reason("waiting_client", client_version))
            return 0

        data_root = args.data_root or get_wxwork_data_root()
        targets = discover_account_targets(data_root)
        if not targets:
            logger.info(
                "no WeCom account data found%s (state=no_account client=%s elapsed=%.2fs)",
                "" if data_root else ", the data directory cannot be found", shown_version, time.time() - t0,
            )
            outcome = ("no_account", build_reason("no_account", client_version))
            return 0

        active_accounts, _ = resolve_active_accounts(
            data_root, archive_dir, state, args.rescan_keys, logger, procs=procs, targets=targets
        )
        if not active_accounts:
            save_state(state_path, state)
            logger.info(
                "WXWork is running but no account key was found (state=key_not_found client=%s elapsed=%.2fs)",
                shown_version, time.time() - t0,
            )
            outcome = ("key_not_found", build_reason("key_not_found", client_version))
            return 0

        if state.get("snapshot_dir_restricted") != snap_dir:
            os.makedirs(snap_dir, exist_ok=True)
            restrict_path_acl(snap_dir)
            state["snapshot_dir_restricted"] = snap_dir

        arc_db_path = os.path.join(archive_dir, "wxwork_chat_archive.db")
        arc_con = open_archive_db(arc_db_path)
        now_iso = datetime.datetime.now().strftime("%Y-%m-%d %H:%M:%S")
        db_fps = state.setdefault("db_fps", {})

        try:
            for acct in active_accounts:
                acct_id = acct["account_id"]
                acct_t0 = time.time()
                codec = Codec(raw_key=acct["raw_key"])
                snap_acct_dir = os.path.join(snap_dir, acct_id)
                acct_fps = db_fps.setdefault(acct_id, {})

                changed_map = {}
                dec_paths = {}
                for db_name in SYNC_DBS:
                    chg, dec_p, new_fp = sync_decrypted_db(
                        acct["data_dir"], db_name, snap_acct_dir, codec, acct_fps.get(db_name), logger
                    )
                    changed_map[db_name] = chg
                    dec_paths[db_name] = dec_p
                    acct_fps[db_name] = new_fp

                # 若归档库里还没有这个账号的记录（首次建库），强制执行全量导入
                existing_acct = arc_con.execute(
                    "select total_messages from accounts where account_id=?", (acct_id,)
                ).fetchone()
                first_import = existing_acct is None

                if not first_import and not args.force and not any(changed_map.values()):
                    logger.info("account=%s no DB changes detected, fast skip (%.2fs)", acct_id, time.time() - acct_t0)
                    continue

                n_users = 0
                if first_import or args.force or changed_map.get("user.db"):
                    n_users = sync_users_to_archive(arc_con, acct_id, dec_paths.get("user.db"), now_iso)
                    arc_con.commit()

                n_convs = 0
                if first_import or args.force or changed_map.get("session.db") or changed_map.get("user.db"):
                    user_map, _, _ = _load_lookup_maps(arc_con, acct_id)
                    n_convs = sync_conversations_to_archive(arc_con, acct_id, dec_paths.get("session.db"), user_map, now_iso)
                    arc_con.commit()

                inserted, updated, total_msgs = 0, 0, existing_acct[0] if existing_acct else 0
                if first_import or args.force or changed_map.get("message.db") or changed_map.get("file.db"):
                    inserted, updated, total_msgs = sync_messages_to_archive(
                        arc_con, acct, dec_paths.get("message.db"), dec_paths.get("file.db"), now_iso, logger
                    )

                logger.info(
                    "SYNC OK account=%s key_sha=%s users=%d convs=%d +msgs=%d ~upd=%d total=%d elapsed=%.2fs",
                    acct_id, acct["key_sha256_8"], n_users, n_convs, inserted, updated, total_msgs, time.time() - acct_t0,
                )
        finally:
            arc_con.close()

        state["last_run_at"] = now_iso
        state["last_elapsed_sec"] = round(time.time() - t0, 3)
        save_state(state_path, state)
        logger.info(
            "collector: state=ok client=%s accounts=%d elapsed=%.2fs",
            shown_version, len(active_accounts), time.time() - t0,
        )
        outcome = ("ok", "")
        return 0
    except Exception as e:
        if logger is None:
            logger = _logger_or_none(os.path.join(archive_dir, "sync.log"), console=args.verbose)
        if logger is not None:
            logger.exception("SYNC FAILED: %s", e)
        outcome = ("error", build_reason("error", client_version))
        return 1
    finally:
        if lock is not None:
            lock.release()
        if outcome is not None:
            try:
                write_status(archive_dir, CHANNEL, outcome[0], outcome[1], client_version)
            except Exception as e:
                if logger is not None:
                    logger.error("cannot write collector-status.json: %s", e)


def build_arg_parser():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--archive-dir", default=DEFAULT_ARCHIVE_DIR, help="归档目录（默认本目录下的 archive）")
    ap.add_argument("--snapshot-dir", default=None, help="解密快照目录（默认归档目录下的 snapshots）")
    ap.add_argument("--data-root", help="企微数据根目录（默认自动读取注册表 DataLocationPath）")
    ap.add_argument("--rescan-keys", action="store_true", help="强制重新只读扫描 WXWork.exe 进程内存刷新密钥")
    ap.add_argument("--force", action="store_true", help="即使源 DB 指纹未变也强制跑一遍增量同步/语音转文字补录")
    ap.add_argument("--verbose", action="store_true", help="同时将脱敏运行日志输出到控制台")
    return ap


def main():
    return run_sync(build_arg_parser().parse_args())


if __name__ == "__main__":
    if sys.stdout:
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    sys.exit(main())
