# -*- coding: utf-8 -*-
"""Tests for wxwork_archive_sync.py.

Covers the three "nothing collected" situations (told apart in the status file and in the log),
the status written at the end of every run, where the directories are restricted, and one
complete offline run on synthetic data.

No WeCom process is opened: the process list, the key search, the version reader and the two
ACL programs are stand-ins, and anything that could reach a real process fails the test.
The data directory is synthetic (fake_wecom_data.py).
"""
import hashlib
import msvcrt
import os
import re
import subprocess
import unittest
from unittest import mock

import wecom_test_helpers as H

H.add_collector_dir()

import collector_status as cs  # noqa: E402
import fake_wecom_data as F  # noqa: E402
import wxwork_acl  # noqa: E402
import wxwork_archive_sync as sync  # noqa: E402
import wxwork_memkey as mk  # noqa: E402

VERSION = "5.0.16.6016"
NOTEPAD = os.path.join(os.environ.get("SystemRoot", r"C:\Windows"), "System32", "notepad.exe")
NO_SCAN = ({}, {"targets": 1, "scanned_mb": 0.0, "elapsed": 0.0})
STATE_LINE = re.compile(r"state=(\w+) client=(\S*)")
FOUR_MODULES = ("wxwork_archive_sync.py", "wxwork_memkey.py", "wwdb_decrypt.py", "wxwork_pb.py")


def forbidden(*args, **kwargs):
    raise AssertionError("a test must not touch a real process")


def is_inside(path, directory):
    try:
        return os.path.normcase(os.path.commonpath([path, directory])) == os.path.normcase(directory)
    except ValueError:  # different drives
        return False


class KeyFileFails(H.FakeRun):
    """icacls succeeds for everything except key files."""

    def __call__(self, args, *more, **kwargs):
        done = super().__call__(args, *more, **kwargs)
        if os.path.basename(args[0]).lower() == "icacls.exe" and args[1].endswith(".rawkey"):
            return subprocess.CompletedProcess(args, 5, stdout=b"", stderr=b"")
        return done


class SyncHarness(unittest.TestCase):
    def setUp(self):
        self.root = H.temp_dir("sync")
        self.archive = os.path.join(self.root, "archive")
        self.data_root = os.path.join(self.root, "wecom-data")
        os.makedirs(self.data_root)
        self.image = os.path.join(self.root, "WXWork.exe")
        self.processes = []
        self.version = VERSION
        self.version_calls = []
        self.scan_result = NO_SCAN
        self.scan_calls = []
        self.tool = H.acl_tool()
        self.status_writes = []
        # A test must never write outside the directory it created for itself: this also stops a
        # mutated module that sends the archive or the snapshots to the collector's real directories.
        unguarded_run_sync = sync.run_sync

        def guarded_run_sync(args):
            for path in (os.path.abspath(args.archive_dir), sync.snapshot_dir_for(args)):
                if not is_inside(path, self.root):
                    raise AssertionError("a test must not write outside its own directory")
            return unguarded_run_sync(args)

        self.patch(sync, "run_sync", guarded_run_sync)
        self.patch(sync, "list_wxwork_processes", lambda same_session_only=True: list(self.processes))
        self.patch(sync, "scan_active_accounts", self.scan)
        self.patch(sync, "read_file_version", self.read_version)
        self.patch(sync, "get_wxwork_data_root", lambda: None)
        self.patch(sync, "write_status", self.write_status)
        self.patch(wxwork_acl.subprocess, "run", lambda *a, **k: self.tool(*a, **k))
        for name in ("list_wxwork_processes", "scan_active_accounts", "enum_private_rw_regions", "read_memory"):
            self.patch(mk, name, forbidden)
        self.patch(mk.kernel32, "OpenProcess", forbidden)

    def patch(self, obj, name, value):
        patcher = mock.patch.object(obj, name, value)
        patcher.start()
        self.addCleanup(patcher.stop)

    def scan(self, **kwargs):
        self.scan_calls.append(kwargs)
        return self.scan_result

    def read_version(self, path):
        self.version_calls.append(path)
        return self.version if self.processes and path == self.processes[0]["image"] else ""

    def write_status(self, archive_dir, *args):
        self.status_writes.append((archive_dir, args))
        return cs.write_status(archive_dir, *args)

    def add_process(self, image=None):
        self.processes.append({"pid": 4242 + len(self.processes), "working_set": 1, "create_time": 7, "image": image or self.image})

    def add_account(self, with_databases=True):
        return F.write_fake_account(self.data_root, with_databases=with_databases)

    def key_found(self):
        account_dir = os.path.join(self.data_root, F.ACCOUNT_ID)
        x_hex = F.wd.Codec(raw_key=F.KEY).x().hex()
        hit = {
            "account_id": F.ACCOUNT_ID,
            "account_dir": account_dir,
            "data_dir": os.path.join(account_dir, "Data"),
            "message_db": os.path.join(account_dir, "Data", "message.db"),
            "x_hex": x_hex,
            "raw_key": F.KEY,
            "key_sha256_8": hashlib.sha256(F.KEY).hexdigest()[:8],
            "pid": self.processes[0]["pid"],
            "strategy": "test-stand-in",
            "region": 0,
        }
        self.scan_result = ({F.ACCOUNT_ID: hit}, {"targets": 1, "scanned_mb": 0.0, "elapsed": 0.0})
        return hit

    def run_sync(self, archive=None, snapshot_dir=None, data_root="default"):
        args = sync.argparse.Namespace(
            archive_dir=archive or self.archive,
            snapshot_dir=snapshot_dir,
            data_root=self.data_root if data_root == "default" else data_root,
            rescan_keys=False, force=False, verbose=False,
        )
        return sync.run_sync(args)

    def status(self):
        return cs.read_status(self.archive)

    def log(self):
        with open(os.path.join(self.archive, "sync.log"), "r", encoding="utf-8") as f:
            return f.read()

    def restricted_paths(self):
        return [argv[0] for argv in self.tool.arguments("icacls.exe")]


class NothingCollectedTests(SyncHarness):
    def test_no_process_gives_waiting_client(self):
        self.assertEqual(self.run_sync(), 0)
        self.assertEqual(self.status(), {
            "schema": 1, "channel": "wecom", "state": "waiting_client",
            "reason": "企业微信没有运行，登录后会在 15 分钟内自动接上", "clientVersion": "", "at": self.status()["at"],
        })
        self.assertFalse(os.path.exists(os.path.join(self.archive, "keys")), "no keys directory is needed")

    def test_no_process_never_reads_a_version_nor_scans(self):
        self.add_account()
        self.run_sync()
        self.assertEqual((self.version_calls, self.scan_calls), ([], []))

    def test_no_process_keeps_the_version_of_the_previous_status(self):
        self.add_process()
        self.add_account(with_databases=False)
        self.run_sync()
        self.assertEqual(self.status()["clientVersion"], VERSION)
        self.processes = []
        self.run_sync()
        status = self.status()
        self.assertEqual((status["state"], status["clientVersion"]), ("waiting_client", VERSION))

    def test_root_without_account_directories_gives_no_account(self):
        self.add_process()
        self.assertEqual(self.run_sync(), 0)
        status = self.status()
        self.assertEqual((status["state"], status["clientVersion"]), ("no_account", VERSION))
        self.assertEqual(status["reason"], "找不到企业微信的账号数据，请先在企业微信里登录")

    def test_root_without_an_encrypted_message_db_gives_no_account(self):
        account_dir = os.path.join(self.data_root, F.ACCOUNT_ID, "Data")
        os.makedirs(account_dir)
        self.add_process()
        self.run_sync()
        self.assertEqual(self.status()["state"], "no_account")

    def test_data_root_that_cannot_be_found_gives_no_account(self):
        self.add_process()
        self.run_sync(data_root=None)
        status = self.status()
        self.assertEqual((status["state"], status["reason"]), ("no_account", "找不到企业微信的账号数据，请先在企业微信里登录"))

    def test_account_without_key_gives_key_not_found_with_the_version(self):
        self.add_process()
        self.add_account(with_databases=False)
        self.assertEqual(self.run_sync(), 0)
        status = self.status()
        self.assertEqual(status["state"], "key_not_found")
        self.assertEqual(status["reason"], "企业微信 %s 暂不支持，没有找到密钥" % VERSION)
        self.assertEqual(status["clientVersion"], VERSION)
        self.assertFalse(os.path.exists(os.path.join(self.archive, "wxwork_chat_archive.db")), "no archive database without a key")

    def test_version_comes_from_the_image_of_the_first_process(self):
        self.add_process(image=NOTEPAD)
        self.add_process(image=self.image)
        self.version = "9.9.9.9"
        self.run_sync()
        self.assertEqual(self.version_calls, [NOTEPAD])
        self.assertEqual(self.status()["clientVersion"], "9.9.9.9")

    def test_unreadable_version_gives_key_not_found_without_one(self):
        self.add_process()
        self.add_account(with_databases=False)
        self.version = ""
        self.run_sync()
        status = self.status()
        self.assertEqual((status["state"], status["clientVersion"]), ("key_not_found", ""))
        self.assertEqual(status["reason"], "企业微信 暂不支持，没有找到密钥")

    def test_key_search_runs_both_strategies_on_every_account(self):
        self.add_process()
        self.add_account(with_databases=False)
        self.run_sync()
        self.assertEqual(len(self.scan_calls), 1)
        call = self.scan_calls[0]
        self.assertTrue(call["fallback_scan"], "the generic fallback must stay on")
        self.assertEqual([x.hex() for x in call["targets_by_x"]], [F.wd.Codec(raw_key=F.KEY).x().hex()])
        self.assertEqual(call["data_root"], self.data_root)

    def test_log_holds_three_different_lines(self):
        self.run_sync()
        self.add_process()
        self.run_sync()
        self.add_account(with_databases=False)
        self.run_sync()
        lines = [line for line in self.log().splitlines() if "state=" in line]
        self.assertEqual(len(lines), 3, "one outcome line per run")
        self.assertEqual(len(set(lines)), 3, "the three lines must differ")
        self.assertEqual([STATE_LINE.search(line).groups() for line in lines], [
            ("waiting_client", "unknown"),
            ("no_account", VERSION),
            ("key_not_found", VERSION),
        ])
        for old in ("not running or no logged-in account matched", "data root not found, skipping"):
            self.assertNotIn(old, self.log())

    def test_exactly_one_status_is_written_per_run(self):
        self.run_sync()
        self.add_process()
        self.run_sync()
        self.assertEqual(len(self.status_writes), 2)
        self.assertEqual([args[0] for _, args in self.status_writes], ["wecom", "wecom"])
        self.assertEqual([args[1] for _, args in self.status_writes], ["waiting_client", "no_account"])
        for archive_dir, _ in self.status_writes:
            self.assertEqual(os.path.normcase(archive_dir), os.path.normcase(self.archive))


class OkRunTests(SyncHarness):
    def test_a_run_that_imports_rows_ends_ok(self):
        self.add_process()
        self.add_account()
        self.key_found()
        self.assertEqual(self.run_sync(), 0)
        status = self.status()
        self.assertEqual((status["state"], status["reason"], status["clientVersion"]), ("ok", "", VERSION))
        with sync.sqlite3.connect(os.path.join(self.archive, "wxwork_chat_archive.db")) as con:
            rows = con.execute("select source_table, message_id, text from messages order by id").fetchall()
            self.assertEqual(rows, [
                ("message_table", 1, "first synthetic message"),
                ("message_table", 2, "second synthetic message"),
                ("message_table", 3, "third synthetic message"),
                ("message_small_table", 9001, "small synthetic message"),
            ])
            self.assertEqual(con.execute("select count(*) from users").fetchone()[0], 2)
            self.assertEqual(con.execute("select count(*) from conversations").fetchone()[0], 2)

    def test_where_the_files_go(self):
        self.add_process()
        self.add_account()
        self.key_found()
        self.run_sync()
        snapshots = os.path.join(self.archive, "snapshots")
        for name in sync.SYNC_DBS:
            self.assertTrue(os.path.isfile(os.path.join(snapshots, F.ACCOUNT_ID, "dec", name)), name)
        key_file = os.path.join(self.archive, "keys", F.ACCOUNT_ID + ".rawkey")
        with open(key_file, "r", encoding="ascii") as f:
            self.assertEqual(f.read(), F.KEY.hex() + "\n")

    def test_archive_directory_keys_directory_snapshot_directory_and_key_file_are_restricted(self):
        self.add_process()
        self.add_account()
        self.key_found()
        self.run_sync()
        grants = {os.path.normcase(argv[0]): argv[3] for argv in self.tool.arguments("icacls.exe")}
        self.assertEqual(sorted(grants), sorted(os.path.normcase(p) for p in (
            self.archive,
            os.path.join(self.archive, "keys"),
            os.path.join(self.archive, "snapshots"),
            os.path.join(self.archive, "keys", F.ACCOUNT_ID + ".rawkey"),
        )))
        sid = H.FAKE_SID
        self.assertEqual(grants[os.path.normcase(self.archive)], "*%s:(OI)(CI)F" % sid)
        self.assertEqual(grants[os.path.normcase(os.path.join(self.archive, "keys", F.ACCOUNT_ID + ".rawkey"))], "*%s:F" % sid)

    def test_second_run_is_ok_without_scanning_or_restricting_again(self):
        self.add_process()
        self.add_account()
        self.key_found()
        self.run_sync()
        self.tool = H.acl_tool()
        self.patch(sync, "scan_active_accounts", forbidden)
        self.assertEqual(self.run_sync(), 0)
        status = self.status()
        self.assertEqual((status["state"], status["clientVersion"]), ("ok", VERSION))
        self.assertEqual(self.tool.calls, [])

    def test_snapshot_directory_defaults_to_the_archive_directory(self):
        custom = os.path.join(self.root, "elsewhere", "archive")
        self.add_process()
        self.add_account()
        self.key_found()
        self.run_sync(archive=custom, snapshot_dir=None)
        self.assertTrue(os.path.isdir(os.path.join(custom, "snapshots", F.ACCOUNT_ID)))
        self.assertTrue(os.path.isfile(os.path.join(custom, "collector-status.json")))

    def test_status_and_log_hold_no_key_no_text_no_names(self):
        self.add_process()
        self.add_account()
        self.key_found()
        self.run_sync()
        with open(os.path.join(self.archive, "collector-status.json"), "rb") as f:
            status_raw = f.read()
        log = self.log()
        # The status file is read by another program: nothing but the agreed fields may be in it.
        for secret in (F.KEY.hex(), "synthetic message", "example user", "synthetic self", "synthetic room",
                       "example member", "example_account", F.ACCOUNT_ID):
            self.assertNotIn(secret.encode("utf-8"), status_raw)
        # sync.log names the account on purpose (existing behaviour) but never the key, text or names.
        for secret in (F.KEY.hex(), "synthetic message", "example user", "synthetic self", "synthetic room",
                       "example member", "example_account"):
            self.assertNotIn(secret, log, "sync.log must not hold %r" % secret)

    def test_log_names_the_state_and_the_client_version(self):
        self.add_process()
        self.add_account()
        self.key_found()
        self.run_sync()
        lines = [line for line in self.log().splitlines() if "state=" in line]
        self.assertEqual(STATE_LINE.search(lines[-1]).groups(), ("ok", VERSION))
        self.assertIn("SYNC OK", self.log())


class ErrorRunTests(SyncHarness):
    def test_an_exception_gives_error_and_the_failed_line(self):
        self.add_process()
        self.add_account()
        self.key_found()

        def broken(*args, **kwargs):
            raise RuntimeError("synthetic failure")

        self.patch(sync, "sync_decrypted_db", broken)
        self.assertEqual(self.run_sync(), 1)
        status = self.status()
        self.assertEqual((status["state"], status["clientVersion"]), ("error", VERSION))
        self.assertEqual(status["reason"], "采集出错，详细信息在本目录的 sync.log 里")
        log = self.log()
        self.assertIn("SYNC FAILED: synthetic failure", log)
        self.assertIn("Traceback", log)

    def test_acl_failure_is_reported_not_swallowed(self):
        self.tool = H.acl_tool(icacls_code=5)
        self.assertEqual(self.run_sync(), 1)
        status = self.status()
        self.assertEqual(status["state"], "error")
        self.assertEqual(status["reason"], "采集出错，详细信息在本目录的 sync.log 里")
        self.assertIn("SYNC FAILED", self.log())
        self.assertIn("icacls.exe exited with code 5", self.log())

    def test_directory_is_restricted_again_after_a_failed_attempt(self):
        self.tool = H.acl_tool(icacls_code=5)
        self.run_sync()
        self.assertEqual(self.status()["state"], "error")
        self.tool = H.acl_tool()
        self.run_sync()
        self.assertEqual(self.status()["state"], "waiting_client")
        self.assertEqual(self.restricted_paths(), [self.archive])

    def test_key_file_that_cannot_be_restricted_gives_error(self):
        self.add_process()
        self.add_account()
        self.key_found()
        self.tool = KeyFileFails(H.acl_tool().answers)
        self.assertEqual(self.run_sync(), 1)
        self.assertEqual(self.status()["state"], "error")
        self.assertIn("SYNC FAILED", self.log())
        self.assertIn("icacls.exe exited with code 5", self.log())


class LayoutTests(SyncHarness):
    def test_defaults_are_under_the_collector_directory(self):
        self.assertEqual(sync.DEFAULT_ARCHIVE_DIR, os.path.join(H.COLLECTOR_DIR, "archive"))
        self.assertEqual(sync.DEFAULT_SNAPSHOT_DIR, os.path.join(H.COLLECTOR_DIR, "archive", "snapshots"))

    def test_command_line_defaults(self):
        args = sync.build_arg_parser().parse_args([])
        self.assertEqual(args.archive_dir, sync.DEFAULT_ARCHIVE_DIR)
        self.assertIsNone(args.snapshot_dir)
        self.assertEqual(sync.snapshot_dir_for(args), os.path.join(sync.DEFAULT_ARCHIVE_DIR, "snapshots"))
        custom = sync.build_arg_parser().parse_args(["--archive-dir", os.path.join("x", "a"), "--snapshot-dir", os.path.join("y", "s")])
        self.assertEqual(sync.snapshot_dir_for(custom), os.path.abspath(os.path.join("y", "s")))

    def test_module_text_names_no_drive_path(self):
        for name in FOUR_MODULES:
            with self.subTest(module=name):
                with open(os.path.join(H.COLLECTOR_DIR, name), "r", encoding="utf-8") as f:
                    source = f.read()
                self.assertIsNone(re.search(r"[A-Za-z]:[\\/][A-Za-z]", source), "a drive path is named in " + name)


class LockTests(SyncHarness):
    def test_a_run_skipped_because_another_one_runs_writes_no_status(self):
        os.makedirs(self.archive)
        with open(os.path.join(self.archive, "sync.lock"), "a+b") as handle:
            msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 1)
            self.assertEqual(self.run_sync(), 0)
        self.assertIsNone(self.status())
        self.assertEqual(self.status_writes, [])
        self.assertIn("another sync instance is already running", self.log())


if __name__ == "__main__":
    unittest.main()
