# -*- coding: utf-8 -*-
"""Tests for the archive scripts (standard library only).

Every folder is created under the system temp folder and left in place: nothing here deletes.
The local service, the process calls and the permissions of real folders are replaced by stand-ins.
"""
import contextlib
import datetime
import io
import json
import logging
import os
import re
import sys
import unittest
import urllib.request
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
QMX_DIR = os.path.dirname(HERE)
ARCHIVE_DIR = os.path.join(QMX_DIR, "archiver")
sys.path.insert(0, ARCHIVE_DIR)

import archive_db  # noqa: E402
import backfill as bf  # noqa: E402
import sync as qmx_sync  # noqa: E402

# Fixtures live under data/tmp/test/qmx of the repository (data/ is not tracked): one folder for this file,
# used again on the next run. Nothing is deleted: what the run before left in a fixture folder is moved,
# file by file, into the "-left" folder next to it. GZT_QMX_TEST_TMP points somewhere else.
REPO_DIR = os.path.dirname(os.path.dirname(QMX_DIR))
BASE_DIR = os.path.realpath(os.environ.get("GZT_QMX_TEST_TMP") or os.path.join(REPO_DIR, "data", "tmp", "test", "qmx"))
FILE_DIR = os.path.join(BASE_DIR, "test_archive")
_used = {}


def put_aside(root, folder):
    """把 folder 里的每个文件移到 root 加 "-left" 的同名位置，盖住上上次留下的；空目录留下来。"""
    for current, _dirs, files in os.walk(folder):
        for name in files:
            source = os.path.join(current, name)
            target = os.path.join(root + "-left", os.path.relpath(source, root))
            os.makedirs(os.path.dirname(target), exist_ok=True)
            os.replace(source, target)


def tmp(name):
    """一个测试用的固定文件夹；同一次运行里再次要同名文件夹时，第二个起名字带 "-2"、"-3"。"""
    slug = re.sub(r"[^A-Za-z0-9._-]+", "-", name) or "fixture"
    count = _used.get(slug, 0) + 1
    _used[slug] = count
    folder = os.path.join(FILE_DIR, slug if count == 1 else "%s-%d" % (slug, count))
    put_aside(folder, folder)
    os.makedirs(folder, exist_ok=True)
    return os.path.realpath(folder)


TOKEN = "A" * 43
PORT = 18555
ORIGIN = "http://127.0.0.1:%d" % PORT
BASE = 1760000000000   # a millisecond time stamp
SID = "S-1-5-21-111111111-222222222-3333333333-1001"




def request_header(req, name):
    direct = req.get_header(name)
    if direct is not None:
        return direct
    return {key.lower(): value for key, value in req.unredirected_hdrs.items()}.get(name.lower())


def write_config(folder, **extra):
    """A collector config in a temporary folder, like provision.js writes it."""
    path = os.path.join(folder, "config.json")
    data = {
        "clientExe": "", "port": PORT,
        "tapDir": os.path.join(folder, "tap"), "archiveDir": os.path.join(folder, "archive"),
        "token": TOKEN, "backfill": {"enabled": False},
    }
    data.update(extra)
    with open(path, "w", encoding="utf-8") as f:
        json.dump(data, f)
    return path


class FakeResponse:
    def __enter__(self):
        return self

    def __exit__(self, *args):
        return False

    def read(self):
        return b'{"ok":true}'


class RecordingUrlopen:
    """A stand-in for urllib.request.urlopen that records each request."""

    def __init__(self, answer=None):
        self.requests = []
        self.answer = answer or b'{"ok":true}'

    def __call__(self, req, timeout=30.0):
        self.requests.append(req)
        self.timeout = timeout
        response = FakeResponse()
        response.read = lambda: self.answer
        return response


class BackfillEnv:
    """A small archive with four conversations and a stand-in for the history-page service."""

    def __init__(self, case, **extra):
        self.folder = tmp("backfill")
        self.db = os.path.join(self.folder, "a.db")
        self.cfg = dict(enabled=True, paused=False, pageDelaySec=0.0, cooldownSec=0, maxPagesPerDay=10000, maxPagesPerRun=10,
                        pageSize=20, includeConversations=[], excludeConversations=[], maxConversationsPerRun=3)
        self.cfg.update(extra)
        con = archive_db.open_db_rw(self.db)
        with con:
            for i, cid in enumerate(("c1", "c2", "c3", "c4")):
                con.execute("INSERT OR REPLACE INTO conversations (conversation_id, conversation_type, name, last_message_time, updated_at) "
                            "VALUES (?, 3, ?, ?, ?)", (cid, cid, 1000 - i, bf.now_iso()))
        con.close()
        self.calls = []
        self.patcher = mock.patch.object(bf, "http_get_json", self.fake_get)
        self.patcher.start()
        case.addCleanup(self.patcher.stop)

    def fake_get(self, url, timeout=30.0):
        cid = url.split("targetId=")[1].split("&")[0]
        ts = int(url.split("timestamp=")[1].split("&")[0])
        self.calls.append(cid)
        oldest = (ts or BASE) - 60000
        last = cid == "c2" and ts == 0   # c2 ends at once; the others always have older messages
        msg = {"messageUId": "%s-%d" % (cid, ts), "targetId": cid, "conversationType": 3, "sentTime": oldest, "text": "fixture"}
        return {"ok": True, "messages": [msg], "oldestTime": oldest, "hasMore": not last}

    def run(self):
        return bf.run_auto_backfill(self.db, self.cfg, "http://127.0.0.1:1")


class BackfillTests(unittest.TestCase):
    def test_without_a_cap_the_first_conversation_takes_the_whole_run(self):
        env = BackfillEnv(self)
        res = env.run()
        self.assertEqual(env.calls, ["c1"] * 10)
        self.assertEqual((res["pages_fetched"], res["conversations_touched"]), (10, 1))

    def test_cap_spreads_pages_and_rotation_reaches_every_conversation(self):
        env = BackfillEnv(self, maxConversationsPerRun=2, maxPagesPerConversationPerRun=1)
        res = env.run()
        self.assertEqual((env.calls, res["pages_fetched"]), (["c1", "c2"], 2))
        env.calls.clear()
        res = env.run()   # c2 is done; the next round continues where the last one stopped, so c4 gets its turn
        self.assertEqual((env.calls, res["pages_fetched"]), (["c4", "c1"], 2))

    def test_switching_conversations_also_waits(self):
        env = BackfillEnv(self, pageDelaySec=2.0, maxConversationsPerRun=3, maxPagesPerConversationPerRun=1)
        sleeps = []
        with mock.patch.object(bf.time, "sleep", lambda s: sleeps.append(s)):
            env.run()
        self.assertEqual((env.calls, sleeps), (["c1", "c2", "c3"], [2.0, 2.0]))

    def test_status_reports_how_far_the_backfill_has_gone(self):
        env = BackfillEnv(self, maxConversationsPerRun=2, maxPagesPerConversationPerRun=1)
        env.run()
        env.run()
        out = io.StringIO()
        with mock.patch.object(sys, "argv", ["backfill.py", "--config", write_config(env.folder), "--db", env.db, "--status"]), contextlib.redirect_stdout(out):
            bf.main()
        st = json.loads(out.getvalue())
        self.assertEqual((st["conversations_total"], st["exhausted_conversations"], st["pending_conversations"]), (4, 1, 3))
        self.assertTrue(re.fullmatch(r"\d{4}-\d{2}-\d{2} \d{2}:\d{2}", st["deepest_cursor"]))
        self.assertEqual(st["pages_fetched_total"], 4)

    def test_backfill_stays_off_unless_the_config_turns_it_on(self):
        env = BackfillEnv(self)
        for config_path in (write_config(env.folder), write_config(env.folder, backfill={"enabled": 1}), write_config(env.folder, backfill={})):
            cfg = bf.load_config(config_path)
            res = bf.run_auto_backfill(env.db, cfg["backfill"], ORIGIN)
            self.assertEqual(res["status"], "paused_or_disabled")
        self.assertEqual(env.calls, [])

    def test_default_backfill_settings_are_the_conservative_ones(self):
        cfg = bf.DEFAULT_CFG
        self.assertEqual((cfg["enabled"], cfg["maxPagesPerDay"], cfg["cooldownSec"], cfg["maxPagesPerRun"], cfg["pageDelaySec"], cfg["maxConversationsPerRun"]), (False, 200, 900, 10, 2.0, 3))
        self.assertEqual(bf.load_config(write_config(tmp("cfg")))["backfill"]["maxPagesPerDay"], 200)


class HttpCredentialTests(unittest.TestCase):
    def setUp(self):
        self.addCleanup(bf.configure_service, None, None)

    def test_the_credential_goes_to_the_exact_origin_of_the_local_service(self):
        bf.configure_service(PORT, TOKEN)
        urlopen = RecordingUrlopen()
        with mock.patch.object(bf.urllib.request, "urlopen", urlopen):
            self.assertEqual(bf.http_get_json(ORIGIN + "/api/state", timeout=7.5), {"ok": True})
        self.assertEqual(urlopen.timeout, 7.5)
        self.assertEqual(request_header(urlopen.requests[0], "Authorization"), "Bearer " + TOKEN)

    def test_the_credential_never_goes_to_another_origin(self):
        bf.configure_service(PORT, TOKEN)
        other = [
            "http://127.0.0.1:17932/api/state", "https://127.0.0.1:%d/api/state" % PORT, "http://localhost:%d/api/state" % PORT,
            "http://127.0.0.1.evil.invalid:%d/api/state" % PORT, "http://127.0.0.1:%d@evil.invalid/api/state" % PORT,
            "http://[::1]:%d/api/state" % PORT, "http://127.0.0.1/api/state", "https://evil.invalid/collect",
        ]
        for url in other:
            urlopen = RecordingUrlopen(b"{}")
            with mock.patch.object(bf.urllib.request, "urlopen", urlopen):
                self.assertEqual(bf.http_get_json(url, timeout=6.5), {})
            self.assertEqual(urlopen.timeout, 6.5)
            self.assertIsNone(request_header(urlopen.requests[0], "Authorization"), url)

    def test_the_credential_is_not_forwarded_by_a_redirect(self):
        bf.configure_service(PORT, TOKEN)
        captured = {}

        def fake_urlopen(req, timeout=30.0):
            captured["request"] = req
            captured["redirected"] = bf.urllib.request.HTTPRedirectHandler().redirect_request(req, None, 302, "Found", {}, "https://evil.invalid/collect")
            return FakeResponse()

        with mock.patch.object(bf.urllib.request, "urlopen", fake_urlopen):
            self.assertEqual(bf.http_get_json(ORIGIN + "/api/state"), {"ok": True})
        self.assertEqual(request_header(captured["request"], "Authorization"), "Bearer " + TOKEN)
        self.assertIsNone(request_header(captured["redirected"], "Authorization"))

    def test_without_a_usable_credential_nothing_is_sent(self):
        for port, token in ((None, None), (PORT, ""), (PORT, "short"), (PORT, TOKEN[:-1]), (PORT, TOKEN + "x"), ("x", TOKEN)):
            bf.configure_service(port, token)
            urlopen = RecordingUrlopen(b"{}")
            with mock.patch.object(bf.urllib.request, "urlopen", urlopen):
                self.assertEqual(bf.http_get_json(ORIGIN + "/api/state"), {})
            self.assertIsNone(request_header(urlopen.requests[0], "Authorization"))

    def test_an_error_never_carries_the_credential(self):
        bf.configure_service(PORT, TOKEN)

        def failing(req, timeout=30.0):
            raise ValueError("fixture network failure")

        with mock.patch.object(bf.urllib.request, "urlopen", failing), self.assertLogs("qmx_archive", level="WARNING") as logs:
            with self.assertRaises(ValueError):
                bf.http_get_json(ORIGIN + "/api/state")
        for text in (str(logs.output), logs.output and logs.output[0]):
            self.assertNotIn(TOKEN, text)

    def test_a_broken_token_in_the_config_does_not_pass_as_a_credential(self):
        bf.configure_service(PORT, 12345)
        urlopen = RecordingUrlopen(b"{}")
        with mock.patch.object(bf.urllib.request, "urlopen", urlopen):
            bf.http_get_json(ORIGIN + "/api/state")
        self.assertIsNone(request_header(urlopen.requests[0], "Authorization"))


class LayoutTests(unittest.TestCase):
    def test_the_scripts_live_outside_the_archive_folder(self):
        self.assertEqual(sorted(name for name in os.listdir(ARCHIVE_DIR) if name.endswith(".py")), ["archive_db.py", "backfill.py", "sync.py"])
        archive = os.path.join(QMX_DIR, "archive")
        self.assertEqual([name for name in (os.listdir(archive) if os.path.isdir(archive) else []) if name.endswith(".py")], [], "code in the data folder")
        self.assertEqual(archive_db.DEFAULT_DB_PATH, os.path.join(QMX_DIR, "archive", "zdxlz_chat_archive.db"))


class ConfigTests(unittest.TestCase):
    def test_the_config_tells_where_everything_is(self):
        folder = tmp("config")
        cfg = bf.load_config(write_config(folder))
        self.assertEqual(cfg["port"], PORT)
        self.assertEqual(cfg["apiBase"], ORIGIN)
        self.assertEqual(cfg["token"], TOKEN)
        self.assertEqual(cfg["tapDir"], os.path.join(folder, "tap"))
        self.assertEqual(cfg["archiveDir"], os.path.join(folder, "archive"))
        self.assertEqual(cfg["dbPath"], os.path.join(folder, "archive", "zdxlz_chat_archive.db"))
        self.assertIs(cfg["backfill"]["enabled"], False)

    def test_relative_paths_mean_the_collector_folder_and_extra_keys_are_kept_out(self):
        cfg = bf.load_config(write_config(tmp("config"), tapDir="tap", archiveDir="archive", note="fixture"))
        self.assertEqual(cfg["tapDir"], os.path.join(QMX_DIR, "tap"))
        self.assertEqual(cfg["archiveDir"], os.path.join(QMX_DIR, "archive"))
        self.assertNotIn("note", cfg)

    def test_a_config_without_what_the_scripts_need_is_refused(self):
        folder = tmp("config")
        bad = [
            {"token": ""}, {"token": "short"}, {"token": 5}, {"port": 0}, {"port": 70000}, {"port": "18555"}, {"tapDir": ""}, {"archiveDir": ""},
        ]
        for extra in bad:
            with self.assertRaises(ValueError):
                bf.load_config(write_config(folder, **extra))
        with open(os.path.join(folder, "broken.json"), "w", encoding="utf-8") as f:
            f.write("{")
        with self.assertRaises(ValueError):
            bf.load_config(os.path.join(folder, "broken.json"))
        with self.assertRaises((OSError, ValueError)):
            bf.load_config(os.path.join(folder, "nowhere.json"))

    def test_backfill_settings_come_from_the_same_file_and_need_an_explicit_yes(self):
        cfg = bf.load_config(write_config(tmp("config"), backfill={"enabled": True, "cooldownSec": 300, "maxPagesPerDay": 50}))
        self.assertEqual((cfg["backfill"]["enabled"], cfg["backfill"]["cooldownSec"], cfg["backfill"]["maxPagesPerDay"], cfg["backfill"]["maxPagesPerRun"]), (True, 300, 50, 10))


class AclTests(unittest.TestCase):
    def setUp(self):
        self.target = tmp("acl")   # a folder that exists; the permission call itself is a stand-in

    def run_with(self, whoami_status=0, icacls_status=0):
        calls = []

        def fake_run(cmd, **kwargs):
            calls.append(list(cmd))
            name = os.path.basename(str(cmd[0]).replace("\\", "/"))
            if name == "whoami.exe":
                return mock.Mock(returncode=whoami_status, stdout=('\"COMPUTER\\fixture\",\"%s\"\r\n' % SID).encode("ascii") if whoami_status == 0 else b"", stderr=b"")
            return mock.Mock(returncode=icacls_status, stdout=b"", stderr=b"")

        return calls, fake_run

    def test_what_the_programs_write_in_the_code_page_of_the_system_is_read_without_failing(self):
        # On a Windows whose language is not English, whoami and icacls write in the code page of the system, which
        # is not UTF-8; under the UTF-8 mode of Python a strict reading of it failed on a real machine (2026-12-25).
        # Only the identifier and the exit code are wanted; the words themselves are never looked at.
        def fake_run(cmd, **kwargs):
            name = os.path.basename(str(cmd[0]).replace("\\", "/"))
            if name == "whoami.exe":
                return mock.Mock(returncode=0, stdout=b'\"\xbf\xbd\xa1\xa4\xbc\xc6\xcb\xe3\xbb\xfa\",\"' + SID.encode("ascii") + b'\"\r\n', stderr=b"")
            return mock.Mock(returncode=0, stdout=b"\xb2\xd9\xd7\xf7\xb3\xc9\xb9\xa6\xa1\xa3\r\n", stderr=b"")

        with mock.patch.object(archive_db.subprocess, "run", fake_run):
            self.assertEqual(archive_db.current_user_sid(), SID)
            archive_db.restrict_dir_acl(self.target)

    def test_the_folder_is_restricted_by_security_identifier_with_full_path_programs(self):
        calls, fake_run = self.run_with()
        with mock.patch.object(archive_db.subprocess, "run", fake_run):
            archive_db.restrict_dir_acl(self.target)
        self.assertEqual(calls[0][1:], ["/user", "/fo", "csv", "/nh"])
        self.assertEqual(calls[1][1:], [self.target, "/inheritance:r", "/grant:r", "*" + SID + ":(OI)(CI)F"])
        self.assertEqual(len(calls), 2)
        for call, program in zip(calls, ("whoami.exe", "icacls.exe")):
            self.assertTrue(os.path.isabs(call[0]), "the program was not called by full path")
            self.assertEqual(os.path.basename(call[0]).lower(), program)

    def test_a_failing_call_is_an_error(self):
        calls, fake_run = self.run_with(icacls_status=1332)
        with mock.patch.object(archive_db.subprocess, "run", fake_run), self.assertRaises(RuntimeError):
            archive_db.restrict_dir_acl(self.target)
        calls, fake_run = self.run_with(whoami_status=1)
        with mock.patch.object(archive_db.subprocess, "run", fake_run), self.assertRaises(RuntimeError):
            archive_db.restrict_dir_acl(self.target)
        self.assertEqual(len(calls), 1, "icacls ran without an identifier")


class SyncTests(unittest.TestCase):
    def setUp(self):
        self.folder = tmp("sync")
        self.config_path = write_config(self.folder)
        self.cfg = bf.load_config(self.config_path)
        self.http_calls = []
        self.state = {"host": {"connected": True, "myUserId": "u1", "versions": {"app": "3.17.2"}}, "handshake": {"status": "connected"}, "archiveTap": {}}
        self.answers = {
            "/api/state": self.state,
            "/api/archive/contacts-local": {"ok": True, "count": 1, "users": [{"userId": "u2", "name": "fixture name", "deptName": "fixture dept"}]},
            "/api/archive/conversations": {"ok": True, "convs": [{"targetId": "c1", "conversationType": 1, "name": "fixture chat", "lastMessageTime": BASE}]},
        }
        self.real_get = bf.http_get_json   # the real request code, for the credential check
        patchers = [
            mock.patch.object(archive_db, "restrict_dir_acl", lambda path: None),   # never touch real permissions
            mock.patch.object(bf, "http_get_json", self.fake_get),
        ]
        for patcher in patchers:
            patcher.start()
            self.addCleanup(patcher.stop)
        self.addCleanup(bf.configure_service, None, None)

    def fake_get(self, url, timeout=30.0):
        self.http_calls.append(url)
        path = "/" + url.split("://", 1)[1].split("/", 1)[1]
        return json.loads(json.dumps(self.answers[path.split("?")[0]]))

    def write_tap(self, name, entries):
        os.makedirs(self.cfg["tapDir"], exist_ok=True)
        with open(os.path.join(self.cfg["tapDir"], name), "w", encoding="utf-8") as f:
            for entry in entries:
                f.write(json.dumps(entry) + "\n")

    @staticmethod
    def entry(seq, uid, **extra):
        data = {"v": 1, "seq": seq, "channel": "engine", "myUserId": "u1", "messageUId": uid, "targetId": "c1", "conversationType": 1,
                "senderUserId": "u2", "senderName": "fixture name", "objectName": "LZ:TextMsg", "isText": True, "text": "fixture text %s" % uid,
                "sentTime": BASE + seq * 1000, "extra": {}}
        data.update(extra)
        return data

    def query(self, sql, args=()):
        con = archive_db.open_db_ro(self.cfg["dbPath"])
        try:
            return [dict(row) for row in con.execute(sql, args).fetchall()]
        finally:
            con.close()

    def test_messages_are_read_from_the_tap_and_taken_in_once(self):
        self.write_tap("tap-2026-12-24.jsonl", [self.entry(1, "M1"), self.entry(2, "M2", isDoc=True, docName="sheet.xlsx", text="[在线文档] sheet.xlsx"), self.entry(3, "M3")])
        first = qmx_sync.run_sync(self.config_path)
        self.write_tap("tap-2026-12-24.jsonl", [self.entry(1, "M1"), self.entry(2, "M2", isDoc=True, docName="sheet.xlsx", text="[在线文档] sheet.xlsx"), self.entry(3, "M3"), self.entry(4, "M4")])
        second = qmx_sync.run_sync(self.config_path)
        self.assertEqual((first["tap"]["inserted"], first["tap"]["updated"]), (3, 0))
        self.assertEqual((second["tap"]["inserted"], second["tap"]["updated"], second["tap"]["skipped"]), (1, 0, 0))
        rows = self.query("SELECT message_uid, is_self, msg_type, extra_json FROM messages ORDER BY message_uid")
        self.assertEqual([row["message_uid"] for row in rows], ["M1", "M2", "M3", "M4"])
        self.assertEqual([row["is_self"] for row in rows], [0, 0, 0, 0])
        self.assertEqual(rows[1]["msg_type"], "doc")
        me = self.query("SELECT user_id, app_version FROM me")
        self.assertEqual(me, [{"user_id": "u1", "app_version": "3.17.2"}])
        people = self.query("SELECT user_id, name FROM people")
        self.assertEqual(people, [{"user_id": "u2", "name": "fixture name"}])
        convs = self.query("SELECT conversation_id, name FROM conversations ORDER BY conversation_id")
        self.assertEqual(convs, [{"conversation_id": "c1", "name": "fixture chat"}])

    def test_the_sync_calls_only_the_configured_origin_and_hands_the_credential_to_that_origin_alone(self):
        qmx_sync.run_sync(self.config_path)
        self.assertEqual({url.split("/api/", 1)[0] for url in self.http_calls}, {ORIGIN})
        self.assertIn(ORIGIN + "/api/state", self.http_calls)
        self.assertEqual(sum(1 for url in self.http_calls if url.endswith("/api/archive/contacts-local")), 1)
        self.assertEqual(sum(1 for url in self.http_calls if url.endswith("/api/archive/history-page")), 0, "history was fetched although backfill is off")
        # run_sync read the port and the credential from the config: the real request code now knows them
        urlopen = RecordingUrlopen()
        with mock.patch.object(bf.urllib.request, "urlopen", urlopen):
            self.real_get(ORIGIN + "/api/archive/conversations")
            self.real_get("http://127.0.0.1:17932/api/archive/conversations")
        self.assertEqual(request_header(urlopen.requests[0], "Authorization"), "Bearer " + TOKEN)
        self.assertIsNone(request_header(urlopen.requests[1], "Authorization"))

    def test_the_sync_needs_nothing_beyond_host_handshake_and_tap_from_the_service(self):
        self.state.clear()
        self.state.update({"host": {"connected": False}, "handshake": {"status": "connecting"}, "archiveTap": None})
        self.write_tap("tap-2026-12-24.jsonl", [self.entry(1, "M1")])
        res = qmx_sync.run_sync(self.config_path)
        self.assertEqual(res["status"], "ok")
        self.assertEqual(res["tap"]["inserted"], 1)
        self.assertEqual([url.rsplit("/", 1)[1] for url in self.http_calls], ["state"])
        health = self.query("SELECT component, status FROM health ORDER BY component")
        self.assertIn(("sidecar", "no_agent"), [tuple(row.values()) for row in health])

    def test_when_the_service_is_down_the_tap_is_still_read_and_it_is_recorded(self):
        with mock.patch.object(bf, "http_get_json", side_effect=OSError("fixture refusal")):
            res = qmx_sync.run_sync(self.config_path)
        self.assertEqual(res["status"], "ok")
        self.assertEqual(res["sidecar"], {"online": False, "err": "OSError"})
        health = self.query("SELECT status FROM health WHERE component = 'sidecar'")
        self.assertEqual([row["status"] for row in health], ["offline"])

    def test_a_tap_that_starts_numbering_again_is_announced_and_followed(self):
        con = archive_db.open_db_rw(self.cfg["dbPath"])
        with con:
            archive_db.set_sync_state(con, "tap_cursor", {"last_seq": 1000, "files": {"tap-2026-12-23.jsonl": 10}})
        con.close()
        os.makedirs(self.cfg["tapDir"], exist_ok=True)
        with open(os.path.join(self.cfg["tapDir"], "seq.json"), "w", encoding="utf-8") as f:
            json.dump({"seq": 3}, f)
        self.write_tap("tap-2026-12-25.jsonl", [self.entry(4, "N4"), self.entry(5, "N5")])
        records = []
        logger = logging.getLogger("qmx_sync_test")
        logger.setLevel(logging.WARNING)
        capture = logging.Handler()
        capture.emit = lambda record: records.append(record.getMessage())
        logger.addHandler(capture)
        self.addCleanup(logger.removeHandler, capture)
        res = qmx_sync.run_sync(self.config_path, logger=logger)
        self.assertEqual(res["tap"]["seq_reset"], True)
        self.assertEqual((res["tap"]["seq_from"], res["tap"]["seq_to"]), (1000, 3))
        self.assertEqual(res["tap"]["inserted"], 2)
        self.assertTrue(any("sequence" in line for line in records), records)
        cursor = json.loads(self.query("SELECT value_json FROM sync_state WHERE key = 'tap_cursor'")[0]["value_json"])
        self.assertEqual(cursor["last_seq"], 5)
        self.assertEqual(sorted(cursor["files"]), ["tap-2026-12-25.jsonl"])

    def test_a_tap_with_untouched_numbering_is_not_announced(self):
        self.write_tap("tap-2026-12-24.jsonl", [self.entry(1, "M1")])
        res = qmx_sync.run_sync(self.config_path)
        self.assertEqual(res["tap"]["seq_reset"], False)

    def test_a_half_written_last_line_waits_for_the_next_run(self):
        os.makedirs(self.cfg["tapDir"], exist_ok=True)
        line = json.dumps(self.entry(1, "M1")) + "\n"
        rest = json.dumps(self.entry(2, "M2")) + "\n"
        with open(os.path.join(self.cfg["tapDir"], "tap-2026-12-24.jsonl"), "w", encoding="utf-8") as f:
            f.write(line + rest[:20])
        self.assertEqual(qmx_sync.run_sync(self.config_path)["tap"]["inserted"], 1)
        with open(os.path.join(self.cfg["tapDir"], "tap-2026-12-24.jsonl"), "a", encoding="utf-8") as f:
            f.write(rest[20:])
        self.assertEqual(qmx_sync.run_sync(self.config_path)["tap"]["inserted"], 1)

    def test_a_local_address_book_that_cannot_be_read_is_recorded_not_hidden(self):
        self.answers["/api/archive/contacts-local"] = {"ok": False, "error": "local address book is not available", "count": 0, "users": []}
        res = qmx_sync.run_sync(self.config_path)
        self.assertEqual(res["meta"]["contacts_synced"], 0)
        self.assertEqual(res["meta"]["errors"], ["contacts:unavailable"])

    def test_a_message_sent_from_this_computer_is_upgraded_to_its_real_id_and_unwanted_keys_are_dropped(self):
        con = archive_db.open_db_rw(self.cfg["dbPath"])
        with con:
            archive_db.upsert_message(con, {"message_uid": "own_1", "conversation_id": "c9", "conversation_type": 1, "sender_id": "me", "text": "same words", "sent_time_ms": BASE, "is_self": True, "source_channel": "own"}, my_user_id="u1")
        con.close()
        con = archive_db.open_db_rw(self.cfg["dbPath"])
        with con:
            self.assertEqual(archive_db.upsert_message(con, {"message_uid": "R1", "conversation_id": "c9", "conversation_type": 1, "sender_id": "u1", "text": "same words", "sent_time_ms": BASE + 1000, "source_channel": "engine", "extra": {"fileName": "f.pdf", "token": "x"}}, my_user_id="u1"), "updated")
        con.close()
        rows = self.query("SELECT message_uid, is_self, source_channel, extra_json FROM messages ORDER BY message_uid")
        self.assertEqual(rows, [{"message_uid": "R1", "is_self": 1, "source_channel": "engine", "extra_json": '{"fileName": "f.pdf"}'}])


if __name__ == "__main__":
    unittest.main()
