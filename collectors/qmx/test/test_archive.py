# -*- coding: utf-8 -*-
"""End-to-end tests for archive_db.py and local-DB sync.py.

Every folder is created under data/tmp/test/qmx/ (or GZT_QMX_TEST_TMP) and never deleted.
System ACL calls and real user databases are replaced by stand-ins.
"""
import json
import os
import re
import sqlite3
import sys
import unittest
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
QMX_DIR = os.path.dirname(HERE)
ARCHIVER_DIR = os.path.join(QMX_DIR, "archiver")
sys.path.insert(0, ARCHIVER_DIR)
sys.path.insert(0, HERE)

import archive_db  # noqa: E402
import collector_status  # noqa: E402
import sync as qmx_sync  # noqa: E402
from test_decrypt import (  # noqa: E402
    build_rongcloud_wal,
    encrypt_rongcloud_bytes,
    encrypt_sqlcipher4_bytes,
    make_sqlcipher4_compatible_sqlite,
)

REPO_DIR = os.path.dirname(os.path.dirname(QMX_DIR))
BASE_DIR = os.path.realpath(os.environ.get("GZT_QMX_TEST_TMP") or os.path.join(REPO_DIR, "data", "tmp", "test", "qmx"))
FILE_DIR = os.path.join(BASE_DIR, "test_archive")
_used = {}

BASE = 1767000000000
SID = "S-1-5-21-111111111-222222222-3333333333-1001"
APPKEY = "fixture_appkey"
MY_UID = "10001"
PEER_UID = "10002"
GROUP_ID = "grp_200"


def put_aside(root, folder):
    for current, _dirs, files in os.walk(folder):
        for name in files:
            source = os.path.join(current, name)
            target = os.path.join(root + "-left", os.path.relpath(source, root))
            os.makedirs(os.path.dirname(target), exist_ok=True)
            os.replace(source, target)


def tmp(name):
    slug = re.sub(r"[^A-Za-z0-9._-]+", "-", name) or "fixture"
    count = _used.get(slug, 0) + 1
    _used[slug] = count
    folder = os.path.join(FILE_DIR, slug if count == 1 else "%s-%d" % (slug, count))
    put_aside(folder, folder)
    os.makedirs(folder, exist_ok=True)
    return os.path.realpath(folder)


def create_fake_qmx_data_root(folder, messages, im_users=None, im_groups=None, include_im=True):
    """Build an encrypted %APPDATA%/zdxlz-app fixture tree with RongCloud storage.db and SQLCipher 4 im_v2.db."""
    data_root = os.path.join(folder, "zdxlz-app")
    rc_dir = os.path.join(data_root, "RongCloud", APPKEY, MY_UID)
    im_dir = os.path.join(data_root, "im", MY_UID)
    os.makedirs(rc_dir, exist_ok=True)
    os.makedirs(im_dir, exist_ok=True)

    with open(os.path.join(data_root, "config.json"), "w", encoding="utf-8") as f:
        json.dump({"__LZ_SDK_": {"user": {"user": {"userId": MY_UID}}}}, f)

    plain_storage = os.path.join(folder, "plain_storage.db")
    con = sqlite3.connect(plain_storage)
    con.execute("PRAGMA page_size = 4096")
    con.executescript(
        """
        CREATE TABLE RCT_CONVERSATION (
            target_id TEXT,
            category_id INTEGER,
            conversation_title TEXT,
            last_time INTEGER
        );
        CREATE TABLE RCT_MESSAGE (
            id INTEGER PRIMARY KEY,
            target_id TEXT,
            category_id INTEGER,
            message_direction INTEGER,
            receive_time INTEGER,
            send_time INTEGER,
            clazz_name TEXT,
            content TEXT,
            sender_id TEXT,
            extra_column5 TEXT,
            extra_column6 TEXT,
            mention_me INTEGER
        );
        """
    )
    con.execute("INSERT INTO RCT_CONVERSATION VALUES (?, 1, '', ?)", (PEER_UID, BASE + 1000))
    con.execute("INSERT INTO RCT_CONVERSATION VALUES (?, 3, '', ?)", (GROUP_ID, BASE + 2000))
    for m in messages:
        con.execute(
            "INSERT INTO RCT_MESSAGE VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (
                m["id"], m["target_id"], m["category_id"], m.get("direction", 1),
                m["send_time"], m["send_time"], m["clazz_name"],
                json.dumps(m["content"], ensure_ascii=False),
                m["sender_id"], m["uid"], m.get("ec6", ""), m.get("mention_me", 0),
            ),
        )
    con.commit()
    con.close()
    with open(plain_storage, "rb") as f:
        plain_bytes = f.read()
    storage_db = os.path.join(rc_dir, "storage.db")
    with open(storage_db, "wb") as f:
        f.write(encrypt_rongcloud_bytes(plain_bytes, APPKEY, MY_UID))

    if include_im:
        users = im_users or [
            (MY_UID, "Fixture Me", "Org/Core", "Core", "Fixture Org", "Dev", "fixture-phone-01"),
            (PEER_UID, "Fixture Alice", "Org/Net", "Net", "Fixture Org", "Ops", "fixture-phone-02"),
        ]
        groups = im_groups or [(GROUP_ID, "Fixture Team Group", "", 8)]
        im_sql = [
            "CREATE TABLE user_base (id TEXT PRIMARY KEY, name TEXT, nickname TEXT, remark_name TEXT, full_department_name TEXT, department_name TEXT, org_name TEXT, position TEXT, phone TEXT);",
            "CREATE TABLE groupTable (group_id TEXT PRIMARY KEY, group_name TEXT, group_remark TEXT, current_member INTEGER);",
        ]
        for u in users:
            im_sql.append(
                "INSERT INTO user_base VALUES ('%s', '%s', '', '', '%s', '%s', '%s', '%s', '%s');" % u
            )
        for g in groups:
            im_sql.append(
                "INSERT INTO groupTable VALUES ('%s', '%s', '%s', %d);" % g
            )
        im_plain = make_sqlcipher4_compatible_sqlite(folder, "im_plain", "\n".join(im_sql))
        import qmx_decrypt
        im_enc = encrypt_sqlcipher4_bytes(im_plain, qmx_decrypt.derive_im_v2_password(MY_UID))
        with open(os.path.join(im_dir, "im_v2.db"), "wb") as f:
            f.write(im_enc)

    return data_root, plain_storage, storage_db


class LayoutTests(unittest.TestCase):
    def test_scripts_live_outside_archive_folder(self):
        self.assertEqual(
            sorted(name for name in os.listdir(ARCHIVER_DIR) if name.endswith(".py")),
            ["archive_db.py", "collector_status.py", "qmx_decrypt.py", "sync.py"],
        )
        archive = os.path.join(QMX_DIR, "archive")
        self.assertEqual([name for name in (os.listdir(archive) if os.path.isdir(archive) else []) if name.endswith(".py")], [])
        self.assertEqual(archive_db.DEFAULT_DB_PATH, os.path.join(QMX_DIR, "archive", "zdxlz_chat_archive.db"))


class AclTests(unittest.TestCase):
    def setUp(self):
        self.target = tmp("acl")

    def run_with(self, whoami_status=0, icacls_status=0):
        calls = []

        def fake_run(cmd, **kwargs):
            calls.append(list(cmd))
            name = os.path.basename(str(cmd[0]).replace("\\", "/"))
            if name == "whoami.exe":
                return mock.Mock(returncode=whoami_status, stdout=('"COMPUTER\\fixture","%s"\r\n' % SID).encode("ascii") if whoami_status == 0 else b"", stderr=b"")
            return mock.Mock(returncode=icacls_status, stdout=b"", stderr=b"")

        return calls, fake_run

    def test_non_utf8_system_codepage_output_does_not_fail(self):
        def fake_run(cmd, **kwargs):
            name = os.path.basename(str(cmd[0]).replace("\\", "/"))
            if name == "whoami.exe":
                return mock.Mock(returncode=0, stdout=b'"\xbf\xbd\xa1\xa4\xbc\xc6\xcb\xe3\xbb\xfa","' + SID.encode("ascii") + b'"\r\n', stderr=b"")
            return mock.Mock(returncode=0, stdout=b"\xb2\xd9\xd7\xf7\xb3\xc9\xb9\xa6\xa1\xa3\r\n", stderr=b"")

        with mock.patch.object(archive_db.subprocess, "run", fake_run):
            self.assertEqual(archive_db.current_user_sid(), SID)
            archive_db.restrict_dir_acl(self.target)

    def test_folder_is_restricted_by_sid_with_full_path_programs(self):
        calls, fake_run = self.run_with()
        with mock.patch.object(archive_db.subprocess, "run", fake_run):
            archive_db.restrict_dir_acl(self.target)
        self.assertEqual(calls[0][1:], ["/user", "/fo", "csv", "/nh"])
        self.assertEqual(calls[1][1:], [self.target, "/inheritance:r", "/grant:r", "*" + SID + ":(OI)(CI)F"])
        for call, program in zip(calls, ("whoami.exe", "icacls.exe")):
            self.assertTrue(os.path.isabs(call[0]))
            self.assertEqual(os.path.basename(call[0]).lower(), program)

    def test_failing_acl_call_raises(self):
        calls, fake_run = self.run_with(icacls_status=1332)
        with mock.patch.object(archive_db.subprocess, "run", fake_run), self.assertRaises(RuntimeError):
            archive_db.restrict_dir_acl(self.target)
        calls, fake_run = self.run_with(whoami_status=1)
        with mock.patch.object(archive_db.subprocess, "run", fake_run), self.assertRaises(RuntimeError):
            archive_db.restrict_dir_acl(self.target)
        self.assertEqual(len(calls), 1)


class ArchiveDbTests(unittest.TestCase):
    def test_own_upgrade_and_sensitive_extra_keys_dropped(self):
        db = os.path.join(tmp("own"), "a.db")
        con = archive_db.open_db_rw(db)
        with con:
            archive_db.upsert_message(
                con,
                {"message_uid": "own_1", "conversation_id": "c9", "conversation_type": 1, "sender_id": "me", "text": "same words", "sent_time_ms": BASE, "is_self": True, "source_channel": "own"},
                my_user_id=MY_UID,
            )
            outcome = archive_db.upsert_message(
                con,
                {"message_uid": "R1", "conversation_id": "c9", "conversation_type": 1, "sender_id": MY_UID, "text": "same words", "sent_time_ms": BASE + 1000, "source_channel": "local_db", "extra": {"fileName": "f.pdf", "phone": "138", "token": "x"}},
                my_user_id=MY_UID,
            )
        self.assertEqual(outcome, "updated")
        rows = [dict(r) for r in con.execute("SELECT message_uid, is_self, source_channel, extra_json FROM messages").fetchall()]
        con.close()
        self.assertEqual(rows, [{"message_uid": "R1", "is_self": 1, "source_channel": "local_db", "extra_json": '{"fileName": "f.pdf"}'}])


class LocalDbSyncTests(unittest.TestCase):
    def setUp(self):
        patcher = mock.patch.object(archive_db, "restrict_dir_acl", lambda path: None)
        patcher.start()
        self.addCleanup(patcher.stop)

    def _query(self, archive_dir, sql, args=()):
        con = archive_db.open_db_ro(os.path.join(archive_dir, archive_db.DB_FILE_NAME))
        try:
            return [dict(r) for r in con.execute(sql, args).fetchall()]
        finally:
            con.close()

    def test_full_sync_fast_skip_wal_incremental_and_recall_update(self):
        folder = tmp("sync_e2e")
        archive_dir = os.path.join(folder, "archive")
        initial_msgs = [
            {"id": 1, "target_id": PEER_UID, "category_id": 1, "direction": 1, "send_time": BASE + 1000, "clazz_name": "LZ:TextMsg", "content": {"contentText": "第一条消息"}, "sender_id": PEER_UID, "uid": "M1"},
            {"id": 2, "target_id": GROUP_ID, "category_id": 3, "direction": 0, "send_time": BASE + 2000, "clazz_name": "LZ:TextMsg", "content": {"contentText": "我发的消息"}, "sender_id": MY_UID, "uid": "M2"},
            {"id": 3, "target_id": GROUP_ID, "category_id": 3, "direction": 1, "send_time": BASE + 3000, "clazz_name": "LZ:CardNotifyMsg", "content": {"messageType": "onlineFile", "fileId": "doc9", "fileName": "周报", "ext": ".docx"}, "sender_id": PEER_UID, "uid": "M3"},
        ]
        data_root, plain_storage, storage_db = create_fake_qmx_data_root(folder, initial_msgs)

        # 1) First run: full sync
        with mock.patch.object(qmx_sync.qmx_decrypt, "detect_client_version", lambda *a, **kw: "3.18.1.1"):
            r1 = qmx_sync.run_sync(data_root=data_root, archive_dir=archive_dir)
        self.assertEqual(r1["status"], "ok")
        self.assertEqual(r1["messages"]["inserted"], 3)
        self.assertEqual(r1["meta"], {"people": 2, "groups": 1})
        st = collector_status.read_status(archive_dir)
        self.assertEqual((st["state"], st["reason"], st["clientVersion"]), ("ok", "", "3.18.1.1"))

        # Verify archive DB content + Chinese FTS5 + health.tap + private chat auto-named from people
        msgs = self._query(archive_dir, "SELECT message_uid, is_self, msg_type, text FROM messages ORDER BY message_uid")
        self.assertEqual(
            msgs,
            [
                {"message_uid": "M1", "is_self": 0, "msg_type": "text", "text": "第一条消息"},
                {"message_uid": "M2", "is_self": 1, "msg_type": "text", "text": "我发的消息"},
                {"message_uid": "M3", "is_self": 0, "msg_type": "doc", "text": "[在线文档] 周报.docx"},
            ],
        )
        convs = {r["conversation_id"]: r["name"] for r in self._query(archive_dir, "SELECT conversation_id, name FROM conversations")}
        self.assertEqual(convs[PEER_UID], "Fixture Alice")
        self.assertEqual(convs[GROUP_ID], "Fixture Team Group")
        fts_hits = self._query(archive_dir, "SELECT rowid FROM messages_fts WHERE messages_fts MATCH ?", (archive_db.build_fts_query("周报"),))
        self.assertEqual(len(fts_hits), 1)
        health = {r["component"]: r["status"] for r in self._query(archive_dir, "SELECT component, status FROM health")}
        self.assertEqual((health["tap"], health["sync"]), ("ok", "ok"))

        # 2) Second run with unchanged mtimes -> fast skip
        r2 = qmx_sync.run_sync(data_root=data_root, archive_dir=archive_dir)
        self.assertEqual((r2["status"], r2["storage_changed"], r2["im_changed"], r2["messages"]["inserted"]), ("ok", False, False, 0))

        # 3) Incremental update via WAL: append M4 AND recall M1 in place!
        con = sqlite3.connect(plain_storage)
        con.execute("UPDATE RCT_MESSAGE SET clazz_name = 'RC:RcNtf', content = '{}' WHERE id = 1")
        con.execute(
            "INSERT INTO RCT_MESSAGE VALUES (4, ?, 3, 1, ?, ?, 'LZ:TextMsg', ?, ?, 'M4', '', 1)",
            (GROUP_ID, BASE + 4000, BASE + 4000, json.dumps({"contentText": "@Fixture Me 新消息"}, ensure_ascii=False), PEER_UID),
        )
        con.commit()
        con.close()
        with open(plain_storage, "rb") as f:
            updated_bytes = f.read()
        num_pages = len(updated_bytes) // 4096
        frames = [
            (i + 1, num_pages if i == num_pages - 1 else 0, updated_bytes[i * 4096:(i + 1) * 4096])
            for i in range(num_pages)
        ]
        with open(storage_db + "-wal", "wb") as f:
            f.write(build_rongcloud_wal(frames, appkey=APPKEY, user_id=MY_UID))

        r3 = qmx_sync.run_sync(data_root=data_root, archive_dir=archive_dir)
        self.assertEqual(r3["status"], "ok")
        self.assertEqual(r3["storage_changed"], True)
        self.assertEqual(r3["im_changed"], False)
        self.assertEqual(r3["messages"]["inserted"], 1)
        self.assertEqual(r3["messages"]["recalled_updated"], 1)
        m1 = self._query(archive_dir, "SELECT object_name, msg_type, text FROM messages WHERE message_uid = 'M1'")[0]
        self.assertEqual(m1, {"object_name": "RC:RcNtf", "msg_type": "revoked", "text": ""})
        m4 = self._query(archive_dir, "SELECT at_me, text FROM messages WHERE message_uid = 'M4'")[0]
        self.assertEqual(m4, {"at_me": 1, "text": "@Fixture Me 新消息"})

    def test_no_account_writes_status(self):
        folder = tmp("no_account")
        archive_dir = os.path.join(folder, "archive")
        empty_data = os.path.join(folder, "empty_zdxlz")
        os.makedirs(empty_data, exist_ok=True)
        res = qmx_sync.run_sync(data_root=empty_data, archive_dir=archive_dir)
        self.assertEqual(res["status"], "no_account")
        st = collector_status.read_status(archive_dir)
        self.assertEqual(st["state"], "no_account")
        self.assertTrue(st["reason"])

    def test_unsupported_version_writes_status_with_version(self):
        folder = tmp("unsupported")
        archive_dir = os.path.join(folder, "archive")
        data_root = os.path.join(folder, "zdxlz-app")
        rc_dir = os.path.join(data_root, "RongCloud", APPKEY, MY_UID)
        os.makedirs(rc_dir, exist_ok=True)
        with open(os.path.join(rc_dir, "storage.db"), "wb") as f:
            f.write(b"\x99" * 4096)

        with mock.patch.object(qmx_sync.qmx_decrypt, "detect_client_version", lambda *a, **kw: "4.0.0.0"):
            res = qmx_sync.run_sync(data_root=data_root, archive_dir=archive_dir)
        self.assertEqual(res["status"], "unsupported_version")
        st = collector_status.read_status(archive_dir)
        self.assertEqual((st["state"], st["clientVersion"]), ("unsupported_version", "4.0.0.0"))
        self.assertIn("4.0.0.0", st["reason"])

    def test_optional_config_compat_and_acl_failure_abort(self):
        folder = tmp("cfg_acl")
        data_root, _, _ = create_fake_qmx_data_root(folder, [])
        cfg_path = os.path.join(folder, "config.json")
        with open(cfg_path, "w", encoding="utf-8") as f:
            json.dump({"archiveDir": "out_arch", "dataRoot": data_root, "token": "ignored", "port": 17931}, f)

        # ACL failure aborts before writing archive DB
        with mock.patch.object(archive_db, "restrict_dir_acl", side_effect=RuntimeError("acl denied")):
            res = qmx_sync.run_sync(config_path=cfg_path)
        self.assertEqual(res["status"], "error")
        self.assertFalse(os.path.isfile(os.path.join(folder, "out_arch", archive_db.DB_FILE_NAME)))

        # Normal run with --config works
        res_ok = qmx_sync.run_sync(config_path=cfg_path)
        self.assertEqual(res_ok["status"], "ok")
        self.assertTrue(os.path.isfile(os.path.join(folder, "out_arch", archive_db.DB_FILE_NAME)))


if __name__ == "__main__":
    unittest.main()
