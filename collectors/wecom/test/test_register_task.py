# -*- coding: utf-8 -*-
"""Tests for register-task.ps1: the scheduled task that runs the collector.

The script is parsed and read as text, and its harmless actions are really run: `status` on a task
name that does not exist, and `install` in the two cases where it must refuse. Nothing is
registered: both refusals happen before Register-ScheduledTask, and a unique task name is used
so that even a broken refusal could not touch the real task. No collector is ever started.
"""
import os
import re
import shutil
import subprocess
import sys
import unittest

import wecom_test_helpers as H

SCRIPT = os.path.join(H.COLLECTOR_DIR, "register-task.ps1")
POWERSHELL = os.path.join(
    os.environ.get("SystemRoot", r"C:\Windows"), "System32", "WindowsPowerShell", "v1.0", "powershell.exe"
)
NEVER_A_TASK = "GztWecomArchive-UnitTest-NoSuchTask"


def run_script(script, *arguments):
    done = subprocess.run(
        [POWERSHELL, "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", script] + list(arguments),
        capture_output=True, creationflags=0x08000000,
    )
    return done.returncode, done.stdout.decode("mbcs", "replace"), done.stderr.decode("mbcs", "replace")


class ScriptTextTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        with open(SCRIPT, "rb") as f:
            cls.raw = f.read()
        cls.text = cls.raw.decode("ascii")

    def test_is_ascii_only(self):
        self.assertTrue(all(byte < 128 for byte in self.raw), "the script must be ASCII only")

    def test_has_crlf_line_endings(self):
        self.assertIsNone(re.search(rb"(?<!\r)\n", self.raw), "every line feed must follow a carriage return")

    def test_text_holds_no_absolute_path(self):
        for pattern in (r"[A-Za-z]:[\\/]", r"\\\\", r"%USERPROFILE%", r"%APPDATA%", r"~\\"):
            with self.subTest(pattern=pattern):
                self.assertIsNone(re.search(pattern, self.text))

    def test_defaults(self):
        self.assertRegex(self.text, r'\$Action\s*=\s*"status"')
        self.assertRegex(self.text, r'\$TaskName\s*=\s*"GztWecomArchive"')
        self.assertRegex(self.text, r'\$IntervalMinutes\s*=\s*15\b')
        self.assertIn('"runtime\\python\\pythonw.exe"', self.text)

    def test_install_root_is_two_levels_above_the_script(self):
        self.assertRegex(self.text, r"Split-Path -Parent \(Split-Path -Parent \$PSScriptRoot\)")

    def test_action_runs_the_sync_script_with_pythonw(self):
        self.assertRegex(self.text, r"-Execute \$PythonW")
        self.assertRegex(self.text, r'-Argument "-X utf8 `"\$ScriptPath`""')
        self.assertIn('"wxwork_archive_sync.py"', self.text)

    def test_task_settings(self):
        for fragment in (
            "New-ScheduledTaskTrigger -AtLogOn",
            "New-ScheduledTaskTrigger -Once",
            "-RepetitionInterval",
            "-AllowStartIfOnBatteries",
            "-DontStopIfGoingOnBatteries",
            "-MultipleInstances IgnoreNew",
            "-ExecutionTimeLimit (New-TimeSpan -Minutes 10)",
            "-LogonType Interactive",
            "-RunLevel Limited",
        ):
            with self.subTest(fragment=fragment):
                self.assertIn(fragment, self.text)

    def test_description_holds_no_path(self):
        match = re.search(r'-Description "([^"]*)"', self.text)
        self.assertIsNotNone(match, "the task must have a description")
        self.assertNotRegex(match.group(1), r"[\\/:]")
        self.assertTrue(match.group(1).strip())

    def test_refuses_before_registering(self):
        refuse_python = self.text.index("pythonw.exe not found")
        refuse_script = self.text.index("sync script not found")
        register = self.text.index("Register-ScheduledTask")
        self.assertTrue(refuse_python < register and refuse_script < register)


class ScriptRunTests(unittest.TestCase):
    def assert_not_installed(self):
        code, out, err = run_script(SCRIPT, "-Action", "status", "-TaskName", NEVER_A_TASK)
        self.assertEqual(code, 0, "status must succeed")
        self.assertIn("NOT INSTALLED", out)
        return out

    def test_status_of_a_missing_task(self):
        out = self.assert_not_installed()
        self.assertIn(NEVER_A_TASK, out)

    def test_refuses_when_the_interpreter_is_missing(self):
        missing = os.path.join(H.temp_dir("register-task"), "no-such", "pythonw.exe")
        code, out, err = run_script(SCRIPT, "-Action", "install", "-TaskName", NEVER_A_TASK, "-PythonW", missing)
        self.assertNotEqual(code, 0)
        self.assertIn("pythonw.exe not found", err)
        self.assert_not_installed()

    def test_refuses_when_the_sync_script_is_missing(self):
        copy_dir = H.temp_dir("register-task")
        copy = os.path.join(copy_dir, "register-task.ps1")
        shutil.copyfile(SCRIPT, copy)
        code, out, err = run_script(copy, "-Action", "install", "-TaskName", NEVER_A_TASK, "-PythonW", sys.executable)
        self.assertNotEqual(code, 0)
        self.assertIn("sync script not found", err)
        self.assert_not_installed()

    def test_rejects_an_unknown_action(self):
        code, out, err = run_script(SCRIPT, "-Action", "destroy-everything", "-TaskName", NEVER_A_TASK)
        self.assertNotEqual(code, 0)


if __name__ == "__main__":
    unittest.main()
