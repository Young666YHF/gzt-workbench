# -*- coding: utf-8 -*-
"""Shared helpers for the unit tests of the WeCom collector.

Every test writes into a fresh directory and nothing is deleted afterwards:
set GZT_WECOM_TEST_TMP to choose where those directories go (the system temp
directory when it is not set).
"""
import os
import subprocess
import sys
import tempfile

COLLECTOR_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))

# A made-up security identifier and the CSV line whoami would print for it.
FAKE_SID = "S-1-5-21-111111111-222222222-3333333333-1002"
FAKE_WHOAMI_CSV = '"PC-EXAMPLE\\example-user","%s"\r\n' % FAKE_SID


class FakeRun:
    """Stands in for subprocess.run.

    `answers` maps a program's file name to (exit code, output text); every call is recorded
    as (argument list, keyword arguments) so a test can inspect how a program was started.
    """

    def __init__(self, answers):
        self.answers = answers
        self.calls = []

    def __call__(self, args, *more, **kwargs):
        if isinstance(args, (str, bytes)) or more:
            raise AssertionError("a program must be started from one argument list")
        self.calls.append((list(args), kwargs))
        code, text = self.answers[os.path.basename(args[0]).lower()]
        return subprocess.CompletedProcess(args, code, stdout=text.encode("mbcs"), stderr=b"")

    def programs(self):
        return [os.path.basename(argv[0]) for argv, _ in self.calls]

    def arguments(self, name):
        return [argv[1:] for argv, _ in self.calls if os.path.basename(argv[0]).lower() == name]


def acl_tool(icacls_code=0):
    """A FakeRun answering whoami and icacls: whoami succeeds, icacls exits with `icacls_code`."""
    return FakeRun({"whoami.exe": (0, FAKE_WHOAMI_CSV), "icacls.exe": (icacls_code, "")})


def add_collector_dir():
    if COLLECTOR_DIR not in sys.path:
        sys.path.insert(0, COLLECTOR_DIR)


def temp_root():
    root = os.environ.get("GZT_WECOM_TEST_TMP")
    if root:
        os.makedirs(root, exist_ok=True)
        return root
    return tempfile.gettempdir()


def temp_dir(label):
    """Create one directory for a test and return its path."""
    return tempfile.mkdtemp(prefix="gzt-wecom-%s-" % label, dir=temp_root())
