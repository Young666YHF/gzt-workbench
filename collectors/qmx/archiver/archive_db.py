#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
归档库核心模块（表结构、WAL、中文全文检索、幂等写入、单实例锁与目录权限）。

严格约束：
- 只 INSERT / UPDATE，不 DELETE。
- 不存手机号；日志与返回值不输出聊天正文或密钥。
- 归档数据放在 archive/（DEFAULT_ARCHIVE_DIR），数据库文件名固定；那里不放代码。
"""
import datetime
import json
import msvcrt
import os
import re
import sqlite3
import subprocess

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
COLLECTOR_DIR = os.path.dirname(SCRIPT_DIR)
# The scripts live in archiver/; what a run writes lives in archive/ next to it. That folder holds no code.
DEFAULT_ARCHIVE_DIR = os.path.join(COLLECTOR_DIR, "archive")
DB_FILE_NAME = "zdxlz_chat_archive.db"
DEFAULT_DB_PATH = os.path.join(DEFAULT_ARCHIVE_DIR, DB_FILE_NAME)

# System tools are called by full path, so that nothing earlier on PATH can answer for them.
_SYSTEM32 = os.path.join(os.environ.get("SystemRoot") or os.environ.get("WINDIR") or r"C:\Windows", "System32")
_WHOAMI = os.path.join(_SYSTEM32, "whoami.exe")
_ICACLS = os.path.join(_SYSTEM32, "icacls.exe")

_CJK_RE = re.compile(r"([\u3400-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af])")

CONV_TYPE_MAP = {
    1: "private",
    3: "group",
    8: "public",
}

OBJECT_NAME_TYPE_MAP = {
    "LZ:TextMsg": "text",
    "RC:TxtMsg": "text",
    "LZ:ImageMsg": "image",
    "RC:ImgMsg": "image",
    "LZ:FileMsg": "file",
    "RC:FileMsg": "file",
    "LZ:VoiceMsg": "voice",
    "RC:VcMsg": "voice",
    "RC:HQVCMsg": "voice",
    "LZ:VideoMsg": "video",
    "RC:SightMsg": "video",
    "LZ:StickerMsg": "sticker",
    "LZ:ReferenceMsg": "reference",
    "RC:ReferenceMsg": "reference",
    "LZ:CardNotifyMsg": "card",
    "LZ:RobotMsg": "robot",
    "LZ:RobotChatMsg": "robot",
    "RC:RcCmd": "revoked",
    "RC:RcNtf": "revoked",
    "RC:SRSMsg": "system",
    "LZ:GroupSysMsg": "system",
    "LZ:GroupSysNoneMsg": "system",
    "LZ:GroupNoticeMsg": "system",
    "LZ:GroupLocalNoticeMsg": "system",
    "LZ:GroupInviteMsg": "system",
    "LZ:GroupConcernedUpdateNty": "system",
    "CT:MessageBlockMsg": "system",
    "LZ:MessageBlockMsg": "system",
    "LZ:WorkAppNotifyMsg": "system",
    "LZ:FrdApplyMsg": "system",
    "LZ:LocationMsg": "location",
    "LZ:SolitaireEditMsg": "text",
    "LZ:SolitaireMsg": "text",
    "LZ:CombineMsg": "text",
    "LZ:MarkdownMsg": "text",
}

SCHEMA_SQL = """
PRAGMA journal_mode=WAL;
PRAGMA synchronous=NORMAL;
PRAGMA temp_store=MEMORY;

CREATE TABLE IF NOT EXISTS me (
    user_id TEXT PRIMARY KEY,
    name TEXT NOT NULL DEFAULT '',
    org_id TEXT NOT NULL DEFAULT '',
    org_name TEXT NOT NULL DEFAULT '',
    app_version TEXT NOT NULL DEFAULT '',
    electron_version TEXT NOT NULL DEFAULT '',
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS people (
    user_id TEXT PRIMARY KEY,
    name TEXT NOT NULL DEFAULT '',
    dept_name TEXT NOT NULL DEFAULT '',
    dept_short TEXT NOT NULL DEFAULT '',
    position TEXT NOT NULL DEFAULT '',
    source TEXT NOT NULL DEFAULT '',
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS conversations (
    conversation_id TEXT PRIMARY KEY,
    conversation_type INTEGER NOT NULL DEFAULT 0,
    conv_type_name TEXT NOT NULL DEFAULT '',
    name TEXT NOT NULL DEFAULT '',
    name_source TEXT NOT NULL DEFAULT '',
    member_count INTEGER NOT NULL DEFAULT 0,
    first_message_time INTEGER NOT NULL DEFAULT 0,
    last_message_time INTEGER NOT NULL DEFAULT 0,
    message_count INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    message_uid TEXT NOT NULL UNIQUE,
    conversation_id TEXT NOT NULL,
    conversation_type INTEGER NOT NULL DEFAULT 0,
    sender_id TEXT NOT NULL DEFAULT '',
    sender_name TEXT NOT NULL DEFAULT '',
    sent_time INTEGER NOT NULL DEFAULT 0,
    sent_time_ms INTEGER NOT NULL DEFAULT 0,
    sent_time_iso TEXT NOT NULL DEFAULT '',
    is_self INTEGER NOT NULL DEFAULT 0,
    object_name TEXT NOT NULL DEFAULT '',
    msg_type TEXT NOT NULL DEFAULT '',
    text TEXT NOT NULL DEFAULT '',
    at_me INTEGER NOT NULL DEFAULT 0,
    at_all INTEGER NOT NULL DEFAULT 0,
    quote_text TEXT NOT NULL DEFAULT '',
    source_channel TEXT NOT NULL DEFAULT '',
    extra_json TEXT NOT NULL DEFAULT '',
    fts_text TEXT NOT NULL DEFAULT '',
    first_seen_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_messages_sent_time ON messages(sent_time DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_messages_conv_time ON messages(conversation_id, sent_time DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_messages_sender_time ON messages(sender_id, sent_time DESC);
CREATE INDEX IF NOT EXISTS idx_messages_type_time ON messages(msg_type, sent_time DESC);
CREATE INDEX IF NOT EXISTS idx_messages_updated_at ON messages(updated_at);
CREATE INDEX IF NOT EXISTS idx_messages_conv_self_time ON messages(conversation_id, is_self, sent_time);

CREATE TABLE IF NOT EXISTS sync_state (
    key TEXT PRIMARY KEY,
    value_json TEXT NOT NULL DEFAULT '{}',
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS run_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    run_type TEXT NOT NULL,
    started_at TEXT NOT NULL,
    finished_at TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'ok',
    inserted INTEGER NOT NULL DEFAULT 0,
    updated INTEGER NOT NULL DEFAULT 0,
    skipped INTEGER NOT NULL DEFAULT 0,
    detail_json TEXT NOT NULL DEFAULT '{}'
);

CREATE TABLE IF NOT EXISTS health (
    component TEXT PRIMARY KEY,
    status TEXT NOT NULL DEFAULT '',
    last_heartbeat_at TEXT NOT NULL DEFAULT '',
    detail_json TEXT NOT NULL DEFAULT '{}',
    updated_at TEXT NOT NULL
);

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


def now_iso():
    return datetime.datetime.now().strftime("%Y-%m-%d %H:%M:%S")


def ts_to_sec_ms(raw_ts):
    """将毫秒或秒级时间戳归一化为 (sent_time_sec, sent_time_ms, sent_time_iso)。"""
    try:
        v = int(float(raw_ts or 0))
    except (TypeError, ValueError):
        return 0, 0, ""
    if v <= 0:
        return 0, 0, ""
    if 1_000_000_000_000 <= v <= 4_102_444_800_000:
        sec = v // 1000
        ms = v
    elif 1_000_000_000 <= v <= 4_102_444_800:
        sec = v
        ms = v * 1000
    else:
        return 0, 0, ""
    try:
        iso = datetime.datetime.fromtimestamp(sec).strftime("%Y-%m-%d %H:%M:%S")
    except (OSError, OverflowError, ValueError):
        iso = ""
    return sec, ms, iso


def make_fts_text(*parts):
    """CJK 单字预切分，兼容 SQLite FTS5 unicode61 任意长度中文检索。"""
    joined = " ".join(str(p) for p in parts if p)
    if not joined:
        return ""
    spaced = _CJK_RE.sub(r" \1 ", joined)
    return " ".join(spaced.split())


def build_fts_query(query):
    """用户输入关键词转 FTS5 MATCH 表达式（空格分词，每词精确短语）。"""
    tokens = [t.strip() for t in str(query or "").strip().split() if t.strip()]
    if not tokens:
        return ""
    clauses = []
    for tok in tokens:
        norm = make_fts_text(tok).replace('"', '""')
        if norm:
            clauses.append(f'"{norm}"')
    return " AND ".join(clauses)


def normalize_msg_type(object_name, is_doc=False, text=""):
    if is_doc:
        return "doc"
    on = str(object_name or "").strip()
    if on in OBJECT_NAME_TYPE_MAP:
        return OBJECT_NAME_TYPE_MAP[on]
    low = on.lower()
    if "text" in low or "txt" in low:
        return "text"
    if "image" in low or "img" in low:
        return "image"
    if "file" in low:
        return "file"
    if "voice" in low or "vc" in low:
        return "voice"
    if "video" in low or "sight" in low:
        return "video"
    if "sticker" in low or "emoji" in low:
        return "sticker"
    if "ref" in low:
        return "reference"
    if "card" in low:
        return "card"
    if "sys" in low or "nty" in low or "notice" in low or "block" in low:
        return "system"
    if "rc" == low or "recall" in low:
        return "revoked"
    if text:
        return "text"
    return "other"


def conv_type_name(conv_type):
    try:
        ct = int(conv_type)
    except (TypeError, ValueError):
        return "other"
    return CONV_TYPE_MAP.get(ct, "other")


def run_system_program(args):
    """运行系统自带的一个程序，返回它的退出码和它写出的东西。写出的东西按宽松的方式读：在非英文的 Windows 上，
    whoami 和 icacls 用系统的代码页写，在 Python 的 UTF-8 模式下严格读会在真实机器上失败（2026-12-25 实测）。
    用到的只有安全标识符和退出码，那些文字本身不看。"""
    out = subprocess.run(args, capture_output=True, check=False, creationflags=0x08000000)
    return out.returncode, (out.stdout or b"").decode("utf-8", errors="replace")


def current_user_sid():
    """当前用户的安全标识符（不是不带域的用户名）：来自 whoami 的 CSV 行。失败时抛错。"""
    code, written = run_system_program([_WHOAMI, "/user", "/fo", "csv", "/nh"])
    found = re.findall(r"S-\d+(?:-\d+)+", written)
    if code != 0 or len(found) != 1:
        raise RuntimeError("could not read the user identifier (whoami exit code %s)" % code)
    return found[0]


def restrict_dir_acl(path):
    """把目录收紧到当前用户独占：去掉继承的权限，只留本人（含之后新建的文件）。失败时抛错，不悄悄放过。"""
    if not os.path.isdir(path):
        raise FileNotFoundError("archive folder is missing: %s" % os.path.basename(path))
    sid = current_user_sid()
    code, _written = run_system_program([_ICACLS, path, "/inheritance:r", "/grant:r", "*%s:(OI)(CI)F" % sid])
    if code != 0:
        raise RuntimeError("icacls failed with exit code %s" % code)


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


def open_db_rw(db_path=DEFAULT_DB_PATH):
    os.makedirs(os.path.dirname(os.path.abspath(db_path)), exist_ok=True)
    con = sqlite3.connect(db_path, timeout=30.0)
    con.row_factory = sqlite3.Row
    con.executescript(SCHEMA_SQL)
    return con


def open_db_ro(db_path=DEFAULT_DB_PATH, timeout=15.0):
    if not os.path.isfile(db_path):
        raise FileNotFoundError(f"归档库不存在: {db_path}")
    uri = "file:%s?mode=ro" % os.path.abspath(db_path).replace("\\", "/")
    con = sqlite3.connect(uri, uri=True, timeout=timeout)
    con.row_factory = sqlite3.Row
    con.execute("PRAGMA query_only=ON")
    con.execute("PRAGMA temp_store=MEMORY")
    return con


def upsert_me(con, user_id, name="", org_id="", org_name="", app_version="", electron_version=""):
    uid = str(user_id or "").strip()
    if not uid:
        return
    now = now_iso()
    con.execute(
        """
        INSERT INTO me (user_id, name, org_id, org_name, app_version, electron_version, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(user_id) DO UPDATE SET
            name = CASE WHEN excluded.name != '' THEN excluded.name ELSE me.name END,
            org_id = CASE WHEN excluded.org_id != '' THEN excluded.org_id ELSE me.org_id END,
            org_name = CASE WHEN excluded.org_name != '' THEN excluded.org_name ELSE me.org_name END,
            app_version = CASE WHEN excluded.app_version != '' THEN excluded.app_version ELSE me.app_version END,
            electron_version = CASE WHEN excluded.electron_version != '' THEN excluded.electron_version ELSE me.electron_version END,
            updated_at = excluded.updated_at
        """,
        (uid, str(name or ""), str(org_id or ""), str(org_name or ""), str(app_version or ""), str(electron_version or ""), now),
    )


def upsert_person(con, user_id, name="", dept_name="", dept_short="", position="", source="local_contacts"):
    uid = str(user_id or "").strip()
    if not uid:
        return
    now = now_iso()
    con.execute(
        """
        INSERT INTO people (user_id, name, dept_name, dept_short, position, source, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(user_id) DO UPDATE SET
            name = CASE WHEN excluded.name != '' THEN excluded.name ELSE people.name END,
            dept_name = CASE WHEN excluded.dept_name != '' THEN excluded.dept_name ELSE people.dept_name END,
            dept_short = CASE WHEN excluded.dept_short != '' THEN excluded.dept_short ELSE people.dept_short END,
            position = CASE WHEN excluded.position != '' THEN excluded.position ELSE people.position END,
            source = CASE WHEN excluded.source != '' THEN excluded.source ELSE people.source END,
            updated_at = excluded.updated_at
        """,
        (uid, str(name or ""), str(dept_name or ""), str(dept_short or ""), str(position or ""), str(source or ""), now),
    )


def upsert_conversation(con, conversation_id, conversation_type=0, name="", name_source="", member_count=0, msg_time=0):
    cid = str(conversation_id or "").strip()
    if not cid:
        return
    try:
        ctype = int(conversation_type or 0)
    except (TypeError, ValueError):
        ctype = 0
    tname = conv_type_name(ctype) if ctype else ""
    try:
        mc = int(member_count or 0)
    except (TypeError, ValueError):
        mc = 0
    try:
        mt = int(msg_time or 0)
    except (TypeError, ValueError):
        mt = 0
    now = now_iso()
    con.execute(
        """
        INSERT INTO conversations (
            conversation_id, conversation_type, conv_type_name, name, name_source,
            member_count, first_message_time, last_message_time, message_count, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?)
        ON CONFLICT(conversation_id) DO UPDATE SET
            conversation_type = CASE WHEN excluded.conversation_type > 0 THEN excluded.conversation_type ELSE conversations.conversation_type END,
            conv_type_name = CASE WHEN excluded.conv_type_name != '' THEN excluded.conv_type_name ELSE conversations.conv_type_name END,
            name = CASE WHEN excluded.name != '' THEN excluded.name ELSE conversations.name END,
            name_source = CASE WHEN excluded.name != '' AND excluded.name_source != '' THEN excluded.name_source ELSE conversations.name_source END,
            member_count = CASE WHEN excluded.member_count > 0 THEN excluded.member_count ELSE conversations.member_count END,
            first_message_time = CASE
                WHEN excluded.first_message_time > 0 AND (conversations.first_message_time = 0 OR excluded.first_message_time < conversations.first_message_time)
                THEN excluded.first_message_time
                ELSE conversations.first_message_time
            END,
            last_message_time = CASE
                WHEN excluded.last_message_time > conversations.last_message_time
                THEN excluded.last_message_time
                ELSE conversations.last_message_time
            END,
            updated_at = excluded.updated_at
        """,
        (cid, ctype, tname, str(name or ""), str(name_source or ""), mc, mt, mt, now),
    )


def refresh_conversation_counts(con):
    """刷新 conversations 表的首末消息时间与消息条数，并用 people 补全私聊会话名。"""
    now = now_iso()
    con.execute(
        """
        UPDATE conversations SET
            first_message_time = COALESCE((SELECT MIN(sent_time) FROM messages m WHERE m.conversation_id = conversations.conversation_id AND m.sent_time > 0), first_message_time),
            last_message_time = COALESCE((SELECT MAX(sent_time) FROM messages m WHERE m.conversation_id = conversations.conversation_id AND m.sent_time > 0), last_message_time),
            message_count = (SELECT COUNT(*) FROM messages m WHERE m.conversation_id = conversations.conversation_id),
            updated_at = ?
        """,
        (now,),
    )
    # 私聊会话若无名且 people 表里有对应姓名，则回填
    con.execute(
        """
        UPDATE conversations SET
            name = (SELECT p.name FROM people p WHERE p.user_id = conversations.conversation_id AND p.name != ''),
            name_source = 'people',
            updated_at = ?
        WHERE conversation_type = 1
          AND name = ''
          AND EXISTS (SELECT 1 FROM people p WHERE p.user_id = conversations.conversation_id AND p.name != '')
        """,
        (now,),
    )


def _merge_extra(old_json, new_dict):
    old_d = {}
    if old_json:
        try:
            old_d = json.loads(old_json)
            if not isinstance(old_d, dict):
                old_d = {}
        except Exception:
            old_d = {}
    merged = dict(old_d)
    for k, v in (new_dict or {}).items():
        if v is None or v == "":
            continue
        merged[k] = v
    # 若新来源未截断，清除旧的 truncated 标记
    if not (new_dict or {}).get("truncated") and merged.get("truncated"):
        merged.pop("truncated", None)
    return json.dumps(merged, ensure_ascii=False, sort_keys=True) if merged else ""


def _build_fts_from_fields(text, quote_text, extra_dict):
    parts = [text, quote_text]
    if isinstance(extra_dict, dict):
        for k in ("fileName", "docName"):
            v = extra_dict.get(k)
            if v:
                parts.append(str(v))
    return make_fts_text(*parts)


def upsert_message(con, rec, my_user_id=""):
    """
    幂等写入/合并一条消息（只 INSERT / UPDATE，不 DELETE）。
    返回 'inserted' | 'updated' | 'skipped'。

    合并规则：
    1. 同 message_uid：保留更完整的 text（加密会话以应用层明文为准，完整文本覆盖截断文本）；
       at_me / at_all / is_self 取逻辑或（@我只信引擎层，不被应用层覆盖为 0）。
    2. own_ 本机发送事件与真实 message_uid：同会话、同文本、90 秒内，原地 UPDATE 升级为真实 uid。
    """
    uid = str(rec.get("message_uid") or "").strip()
    conv_id = str(rec.get("conversation_id") or "").strip()
    if not uid or not conv_id:
        return "skipped"

    try:
        conv_type = int(rec.get("conversation_type") or 0)
    except (TypeError, ValueError):
        conv_type = 0

    sender_id = str(rec.get("sender_id") or "").strip()
    sender_name = str(rec.get("sender_name") or "").strip()
    if sender_name == "me":
        sender_name = ""

    raw_ts = rec.get("sent_time_ms") or rec.get("sent_time") or 0
    sent_time, sent_time_ms, sent_time_iso = ts_to_sec_ms(raw_ts)

    is_self = 1 if rec.get("is_self") else 0
    if not is_self and my_user_id and sender_id and sender_id == str(my_user_id):
        is_self = 1
    if not is_self and uid.startswith("own_"):
        is_self = 1

    object_name = str(rec.get("object_name") or "").strip()
    text = str(rec.get("text") or "")
    quote_text = str(rec.get("quote_text") or "")
    is_doc = bool(rec.get("is_doc"))
    msg_type = str(rec.get("msg_type") or "").strip() or normalize_msg_type(object_name, is_doc=is_doc, text=text)
    at_me = 1 if rec.get("at_me") else 0
    at_all = 1 if rec.get("at_all") else 0
    source_channel = str(rec.get("source_channel") or "").strip() or "unknown"
    extra_dict = rec.get("extra") if isinstance(rec.get("extra"), dict) else {}
    # 过滤可能混入的敏感键（防御性）
    extra_dict = {k: v for k, v in extra_dict.items() if v not in (None, "", False) and k not in ("phone", "token", "apiKey")}

    upsert_conversation(con, conv_id, conv_type, msg_time=sent_time)

    # 先按 message_uid 查重
    existing = con.execute("SELECT * FROM messages WHERE message_uid = ?", (uid,)).fetchone()

    # own_ 与真实 UID 90 秒内合并逻辑（不 DELETE）
    if existing is None and text and sent_time > 0:
        if uid.startswith("own_"):
            # 若真实 UID 已在库中，直接跳过重复的 own_
            twin = con.execute(
                """
                SELECT id FROM messages
                WHERE conversation_id = ? AND is_self = 1 AND text = ?
                  AND message_uid NOT LIKE 'own_%'
                  AND ABS(sent_time - ?) <= 90
                LIMIT 1
                """,
                (conv_id, text, sent_time),
            ).fetchone()
            if twin is not None:
                return "skipped"
        elif is_self:
            # 真实 UID 到达时，若存在同会话同文本 90 秒内的 own_ 行，原地升级该行 uid
            own_row = con.execute(
                """
                SELECT * FROM messages
                WHERE conversation_id = ? AND is_self = 1 AND text = ?
                  AND message_uid LIKE 'own_%'
                  AND ABS(sent_time - ?) <= 90
                ORDER BY id DESC LIMIT 1
                """,
                (conv_id, text, sent_time),
            ).fetchone()
            if own_row is not None:
                existing = own_row

    now = now_iso()
    if existing is None:
        extra_json = json.dumps(extra_dict, ensure_ascii=False, sort_keys=True) if extra_dict else ""
        fts_text = _build_fts_from_fields(text, quote_text, extra_dict)
        con.execute(
            """
            INSERT INTO messages (
                message_uid, conversation_id, conversation_type, sender_id, sender_name,
                sent_time, sent_time_ms, sent_time_iso, is_self, object_name, msg_type,
                text, at_me, at_all, quote_text, source_channel, extra_json, fts_text,
                first_seen_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                uid, conv_id, conv_type, sender_id, sender_name,
                sent_time, sent_time_ms, sent_time_iso, is_self, object_name, msg_type,
                text, at_me, at_all, quote_text, source_channel, extra_json, fts_text,
                now, now,
            ),
        )
        return "inserted"

    # 合并更新现有行（仅当有新信息时才 UPDATE）
    old_uid = existing["message_uid"]
    new_uid = uid if (old_uid.startswith("own_") and not uid.startswith("own_")) else old_uid

    old_text = existing["text"] or ""
    old_extra_d = {}
    if existing["extra_json"]:
        try:
            old_extra_d = json.loads(existing["extra_json"])
        except Exception:
            old_extra_d = {}
    old_trunc = bool(old_extra_d.get("truncated"))
    new_trunc = bool(extra_dict.get("truncated"))

    # 选择更完整的正文
    new_text = old_text
    if text:
        if not old_text:
            new_text = text
        elif old_trunc and not new_trunc:
            new_text = text
        elif len(text) > len(old_text) and not new_trunc:
            new_text = text

    new_conv_type = existing["conversation_type"] or conv_type
    new_sender_id = existing["sender_id"] or sender_id
    new_sender_name = existing["sender_name"] or sender_name
    new_sent_time = existing["sent_time"] if existing["sent_time"] > 0 else sent_time
    new_sent_time_ms = existing["sent_time_ms"] if existing["sent_time_ms"] > 0 else sent_time_ms
    new_sent_time_iso = existing["sent_time_iso"] or sent_time_iso
    new_is_self = max(existing["is_self"], is_self)
    is_recalled = (msg_type == "revoked") or (object_name in ("RC:RcNtf", "RC:RcCmd"))
    if is_recalled:
        new_object_name = object_name or "RC:RcNtf"
        new_msg_type = "revoked"
        new_text = ""
    else:
        new_object_name = existing["object_name"] or object_name
        new_msg_type = existing["msg_type"]
        if (not new_msg_type or new_msg_type == "other") and msg_type and msg_type != "other":
            new_msg_type = msg_type
        if msg_type == "doc":
            new_msg_type = "doc"
    new_at_me = max(existing["at_me"], at_me)
    new_at_all = max(existing["at_all"], at_all)
    new_quote = existing["quote_text"] or quote_text
    new_extra_json = _merge_extra(existing["extra_json"], extra_dict)
    merged_extra_d = json.loads(new_extra_json) if new_extra_json else {}
    new_fts = _build_fts_from_fields(new_text, new_quote, merged_extra_d)
    new_source = existing["source_channel"]
    if old_uid.startswith("own_") and not uid.startswith("own_") and source_channel:
        new_source = source_channel
    elif old_trunc and not new_trunc and source_channel:
        new_source = source_channel

    changed = (
        new_uid != existing["message_uid"]
        or new_conv_type != existing["conversation_type"]
        or new_sender_id != existing["sender_id"]
        or new_sender_name != existing["sender_name"]
        or new_sent_time != existing["sent_time"]
        or new_is_self != existing["is_self"]
        or new_object_name != existing["object_name"]
        or new_msg_type != existing["msg_type"]
        or new_text != existing["text"]
        or new_at_me != existing["at_me"]
        or new_at_all != existing["at_all"]
        or new_quote != existing["quote_text"]
        or new_extra_json != existing["extra_json"]
        or new_fts != existing["fts_text"]
    )
    if not changed:
        return "skipped"

    con.execute(
        """
        UPDATE messages SET
            message_uid = ?, conversation_type = ?, sender_id = ?, sender_name = ?,
            sent_time = ?, sent_time_ms = ?, sent_time_iso = ?, is_self = ?,
            object_name = ?, msg_type = ?, text = ?, at_me = ?, at_all = ?,
            quote_text = ?, source_channel = ?, extra_json = ?, fts_text = ?,
            updated_at = ?
        WHERE id = ?
        """,
        (
            new_uid, new_conv_type, new_sender_id, new_sender_name,
            new_sent_time, new_sent_time_ms, new_sent_time_iso, new_is_self,
            new_object_name, new_msg_type, new_text, new_at_me, new_at_all,
            new_quote, new_source, new_extra_json, new_fts,
            now, existing["id"],
        ),
    )
    return "updated"


def get_sync_state(con, key, default=None):
    row = con.execute("SELECT value_json FROM sync_state WHERE key = ?", (key,)).fetchone()
    if not row:
        return default
    try:
        return json.loads(row["value_json"])
    except Exception:
        return default


def set_sync_state(con, key, value):
    now = now_iso()
    con.execute(
        """
        INSERT INTO sync_state (key, value_json, updated_at)
        VALUES (?, ?, ?)
        ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at
        """,
        (key, json.dumps(value, ensure_ascii=False), now),
    )


def log_run(con, run_type, started_at, status="ok", inserted=0, updated=0, skipped=0, detail=None):
    con.execute(
        """
        INSERT INTO run_log (run_type, started_at, finished_at, status, inserted, updated, skipped, detail_json)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        """,
        (
            run_type, started_at, now_iso(), status,
            int(inserted), int(updated), int(skipped),
            json.dumps(detail or {}, ensure_ascii=False),
        ),
    )


def update_health(con, component, status, heartbeat_at="", detail=None):
    now = now_iso()
    con.execute(
        """
        INSERT INTO health (component, status, last_heartbeat_at, detail_json, updated_at)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(component) DO UPDATE SET
            status = excluded.status,
            last_heartbeat_at = CASE WHEN excluded.last_heartbeat_at != '' THEN excluded.last_heartbeat_at ELSE health.last_heartbeat_at END,
            detail_json = excluded.detail_json,
            updated_at = excluded.updated_at
        """,
        (component, str(status), str(heartbeat_at or now), json.dumps(detail or {}, ensure_ascii=False), now),
    )
