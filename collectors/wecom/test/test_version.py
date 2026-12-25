# -*- coding: utf-8 -*-
"""Tests for wxwork_version.py: reading an executable's file version through version.dll."""
import os
import subprocess
import unittest
from unittest import mock

import wecom_test_helpers as H

H.add_collector_dir()

import wxwork_version as wv  # noqa: E402

NOTEPAD = os.path.join(os.environ.get("SystemRoot", r"C:\Windows"), "System32", "notepad.exe")


class ReadFileVersionTests(unittest.TestCase):
    def test_notepad_version_is_four_dot_separated_numbers(self):
        version = wv.read_file_version(NOTEPAD)
        self.assertRegex(version, r"^\d+\.\d+\.\d+\.\d+$")

    def test_it_is_the_version_windows_itself_reports(self):
        script = (
            "$v = [System.Diagnostics.FileVersionInfo]::GetVersionInfo($env:GZT_VERSION_PATH); "
            "Write-Output ($v.FileMajorPart.ToString() + '.' + $v.FileMinorPart + '.' + $v.FileBuildPart + '.' + $v.FilePrivatePart)"
        )
        exe = os.path.join(os.environ.get("SystemRoot", r"C:\Windows"), "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
        done = subprocess.run(
            [exe, "-NoProfile", "-Command", script], capture_output=True,
            env=dict(os.environ, GZT_VERSION_PATH=NOTEPAD), creationflags=0x08000000,
        )
        expected = done.stdout.decode("ascii", "replace").strip()
        self.assertRegex(expected, r"^\d+\.\d+\.\d+\.\d+$", "the reference reading itself must work")
        self.assertEqual(wv.read_file_version(NOTEPAD), expected)

    def test_missing_path_gives_empty(self):
        missing = os.path.join(H.temp_dir("version"), "no-such.exe")
        self.assertEqual(wv.read_file_version(missing), "")

    def test_empty_and_odd_paths_give_empty(self):
        for path in ("", None, os.path.join(H.temp_dir("version"), "x.exe"), "no-such-file.exe"):
            with self.subTest(path=path):
                self.assertEqual(wv.read_file_version(path), "")

    def test_directory_gives_empty(self):
        self.assertEqual(wv.read_file_version(H.temp_dir("version")), "")

    def test_file_without_a_version_resource_gives_empty(self):
        plain = os.path.join(H.temp_dir("version"), "plain.txt")
        with open(plain, "wb") as f:
            f.write(b"not an executable\n")
        self.assertEqual(wv.read_file_version(plain), "")

    def test_truncated_executable_gives_empty(self):
        with open(NOTEPAD, "rb") as f:
            head = f.read(4096)
        broken = os.path.join(H.temp_dir("version"), "broken.exe")
        with open(broken, "wb") as f:
            f.write(head)
        self.assertEqual(wv.read_file_version(broken), "")

    def test_no_other_program_is_started(self):
        def forbidden(*args, **kwargs):
            raise AssertionError("reading a version must not start another program")

        with mock.patch.object(subprocess, "run", forbidden), mock.patch.object(subprocess, "Popen", forbidden):
            self.assertRegex(wv.read_file_version(NOTEPAD), r"^\d+\.\d+\.\d+\.\d+$")


if __name__ == "__main__":
    unittest.main()
