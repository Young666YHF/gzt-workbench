# -*- coding: utf-8 -*-
"""Tests for wxwork_acl.py: restricting a path to the current user, by security identifier."""
import os
import subprocess
import unittest
from unittest import mock

import wecom_test_helpers as H

H.add_collector_dir()

import wxwork_acl as acl  # noqa: E402

# A made-up security identifier and paths: nothing here belongs to a real account or machine.
SID = H.FAKE_SID
WHOAMI_CSV = H.FAKE_WHOAMI_CSV
FakeRun = H.FakeRun
FAKE_SYSTEM_ROOT = os.environ.get("SystemDrive", "C:") + os.sep + "NotARealSystemRoot"
REAL_WINDOWS_DIR = "C:" + os.sep + "Windows"
DIR_GRANT = "*" + SID + ":(OI)(CI)F"
FILE_GRANT = "*" + SID + ":F"
ICACLS_SWITCHES = ["/inheritance:r", "/grant:r"]


class StandInTests(unittest.TestCase):
    def setUp(self):
        acl.clear_cached_sid()
        # Real paths on disk: the form of the grant depends on whether the path is a directory.
        self.archive = H.temp_dir("acl")
        self.key_file = os.path.join(self.archive, "example.rawkey")
        with open(self.key_file, "w", encoding="ascii") as f:
            f.write("00\n")

    def start(self, whoami=(0, WHOAMI_CSV), icacls=(0, "")):
        run = FakeRun({"whoami.exe": whoami, "icacls.exe": icacls})
        patchers = [
            mock.patch.object(acl.subprocess, "run", run),
            mock.patch.dict(os.environ, {"SystemRoot": FAKE_SYSTEM_ROOT}),
        ]
        for p in patchers:
            p.start()
            self.addCleanup(p.stop)
        return run

    def test_identifier_is_taken_from_the_csv(self):
        run = self.start()
        self.assertEqual(acl.get_current_sid(), SID)
        self.assertEqual(run.arguments("whoami.exe"), [["/user", "/fo", "csv", "/nh"]])

    def test_directory_gets_the_inheritable_grant(self):
        run = self.start()
        acl.restrict_path_acl(self.archive)
        self.assertEqual(run.arguments("icacls.exe"), [[self.archive] + ICACLS_SWITCHES + [DIR_GRANT, "/Q"]])

    def test_the_directory_grant_names_the_identifier_and_is_inheritable(self):
        self.start()
        acl.restrict_path_acl(self.archive)
        self.assertEqual(DIR_GRANT, "*" + SID + ":(OI)(CI)F")

    def test_file_gets_full_control_without_inheritance_flags(self):
        # With (OI)(CI) on a file icacls exits 0 and leaves an empty access list (see RealCallTests).
        run = self.start()
        acl.restrict_path_acl(self.key_file)
        self.assertEqual(run.arguments("icacls.exe"), [[self.key_file] + ICACLS_SWITCHES + [FILE_GRANT, "/Q"]])

    def test_missing_path_is_treated_as_a_file(self):
        run = self.start()
        acl.restrict_path_acl(os.path.join(self.archive, "no-such.rawkey"))
        self.assertEqual(run.arguments("icacls.exe")[0][-2:], [FILE_GRANT, "/Q"])

    def test_whoami_runs_first_and_icacls_second(self):
        run = self.start()
        acl.restrict_path_acl(self.archive)
        self.assertEqual(run.programs(), ["whoami.exe", "icacls.exe"])

    def test_program_paths_are_absolute_and_under_the_system_root(self):
        run = self.start()
        acl.restrict_path_acl(self.archive)
        for argv, _ in run.calls:
            self.assertTrue(os.path.isabs(argv[0]), "program must be called by its full path")
            self.assertEqual(argv[0], os.path.join(FAKE_SYSTEM_ROOT, "System32", os.path.basename(argv[0])))

    def test_without_system_root_the_windows_directory_is_assumed(self):
        run = self.start()
        with mock.patch.dict(os.environ):
            os.environ.pop("SystemRoot", None)
            acl.restrict_path_acl(self.archive)
        self.assertEqual(os.path.dirname(run.calls[0][0][0]), os.path.join(REAL_WINDOWS_DIR, "System32"))

    def test_no_shell_no_window_no_visible_output(self):
        run = self.start()
        acl.restrict_path_acl(self.archive)
        for argv, kwargs in run.calls:
            self.assertFalse(kwargs.get("shell"), "programs must be started without a shell")
            self.assertTrue(kwargs.get("capture_output"), "output must be captured, not shown")
            self.assertTrue(kwargs.get("creationflags", 0) & 0x08000000, "no console window may flash")
            self.assertFalse(kwargs.get("check"), "the exit code is examined by the caller")

    def test_nonzero_whoami_exit_raises_and_icacls_never_runs(self):
        run = self.start(whoami=(5, ""))
        with self.assertRaises(RuntimeError) as cm:
            acl.restrict_path_acl(self.archive)
        self.assertIn("whoami", str(cm.exception))
        self.assertIn("5", str(cm.exception))
        self.assertEqual(run.programs(), ["whoami.exe"])

    def test_nonzero_icacls_exit_raises_with_the_exit_code(self):
        self.start(icacls=(1332, "a mapping failure"))
        with self.assertRaises(RuntimeError) as cm:
            acl.restrict_path_acl(self.archive)
        self.assertIn("icacls", str(cm.exception))
        self.assertIn("1332", str(cm.exception))
        self.assertIn("a mapping failure", str(cm.exception))

    def test_unusable_identifier_raises_before_icacls_runs(self):
        for text in ("", '"PC-EXAMPLE\\example-user","not-a-sid"', "garbage", '"PC-EXAMPLE\\example-user",""'):
            with self.subTest(text=text):
                acl.clear_cached_sid()
                run = self.start(whoami=(0, text))
                with self.assertRaises(RuntimeError):
                    acl.restrict_path_acl(self.archive)
                self.assertEqual(run.programs(), ["whoami.exe"])

    def test_program_that_cannot_start_raises(self):
        def missing(args, *more, **kwargs):
            raise FileNotFoundError(2, "The system cannot find the file specified.", args[0])

        patcher = mock.patch.object(acl.subprocess, "run", missing)
        patcher.start()
        self.addCleanup(patcher.stop)
        with self.assertRaises(RuntimeError):
            acl.restrict_path_acl(self.archive)

    def test_identifier_is_looked_up_once_per_process(self):
        run = self.start()
        acl.restrict_path_acl(self.archive)
        acl.restrict_path_acl(os.path.join(self.archive, "keys"))
        acl.restrict_path_acl(os.path.join(self.archive, "a.rawkey"))
        self.assertEqual(run.programs(), ["whoami.exe", "icacls.exe", "icacls.exe", "icacls.exe"])

    def test_given_identifier_skips_the_lookup(self):
        run = self.start()
        acl.restrict_path_acl(self.archive, sid=SID)
        self.assertEqual(run.programs(), ["icacls.exe"])


def read_acl(path):
    """The access entries of a path as (sid, rights, inherited) tuples, read through PowerShell."""
    script = (
        "$a = (Get-Acl -LiteralPath $env:GZT_ACL_PATH).Access; "
        "foreach ($e in $a) { $i = $e.IdentityReference.Value; "
        "try { $i = ([System.Security.Principal.NTAccount]$e.IdentityReference)"
        ".Translate([System.Security.Principal.SecurityIdentifier]).Value } catch { }; "
        "Write-Output ($i + '|' + $e.FileSystemRights + '|' + $e.IsInherited) }"
    )
    exe = os.path.join(acl.system_dir(), "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
    env = dict(os.environ, GZT_ACL_PATH=path)
    done = subprocess.run([exe, "-NoProfile", "-Command", script], capture_output=True, env=env, creationflags=0x08000000)
    tuples = []
    for line in done.stdout.decode("ascii", "replace").splitlines():
        sid, rights, inherited = line.strip().split("|")
        tuples.append((sid, rights, inherited == "True"))
    return tuples


def assert_only_current_user(case, entries, sid, inherited):
    """Compares without echoing an entry: a message must never carry a real identifier."""
    case.assertEqual(len(entries), 1, "exactly one access entry is expected")
    only = entries[0]
    case.assertTrue(only[0] == sid, "the one access entry must belong to the current user")
    case.assertEqual(only[1], "FullControl")
    case.assertTrue(only[2] == inherited, "inherited flag must be %s" % inherited)


class RealCallTests(unittest.TestCase):
    """One real call on a directory created for the test. Nothing is printed about the account."""

    def test_real_call_on_a_new_directory(self):
        acl.clear_cached_sid()
        sid = acl.get_current_sid()
        target = os.path.join(H.temp_dir("acl-real"), "archive")
        os.mkdir(target)
        self.assertTrue(any(inherited for _, _, inherited in read_acl(target)), "the new directory should start inherited")

        acl.restrict_path_acl(target)  # must not raise

        assert_only_current_user(self, read_acl(target), sid, inherited=False)

    def test_real_call_on_a_file_and_inheritance_into_new_children(self):
        sid = acl.get_current_sid()
        target = os.path.join(H.temp_dir("acl-real"), "archive")
        os.mkdir(target)
        acl.restrict_path_acl(target)
        child = os.path.join(target, "snapshots")
        os.mkdir(child)
        assert_only_current_user(self, read_acl(child), sid, inherited=True)
        key = os.path.join(target, "example.rawkey")
        with open(key, "w", encoding="ascii") as f:
            f.write("00\n")
        acl.restrict_path_acl(key)  # must not raise
        assert_only_current_user(self, read_acl(key), sid, inherited=False)
        with open(key, "r", encoding="ascii") as f:
            self.assertEqual(f.read(), "00\n", "the key file must stay readable by its owner")


if __name__ == "__main__":
    unittest.main()
