# -*- coding: utf-8 -*-
"""Static capability and safety audit for collectors/qmx.

Fails if any source file gains sending, network, injection, process-memory,
credential-vault, or phone-number reading capabilities, or imports outside
the strict allow-list.
"""
import ast
import os
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
QMX_DIR = os.path.dirname(HERE)
ARCHIVER_DIR = os.path.join(QMX_DIR, "archiver")

EXPECTED_ARCHIVER = ["archive_db.py", "collector_status.py", "qmx_decrypt.py", "sync.py"]

FORBIDDEN_ALL = [
    "sendTextMessage",
    "sendDocumentMessage",
    "forwardMessage",
    "/api/send",
    "/api/doc",
    "token:get",
    "searchContactList",
    "onMessageStatus",
    "read-tracking",
    "aiReply",
    "Input.insertText",
    "Network.enable",
    "clipboard",
    "--remote-debugging",
    "ReadProcessMemory",
    "OpenProcess",
    "VirtualQueryEx",
    "vault.json",
    "safeStorage",
    "CryptUnprotectData",
    "Start-Process",
    "urllib",
    "http.client",
    "requests",
    "socket",
]

ALLOWED_IMPORTS = {
    "archive_db.py": {"datetime", "json", "msvcrt", "os", "re", "sqlite3", "subprocess"},
    "collector_status.py": {"datetime", "json", "os", "re"},
    "qmx_decrypt.py": {"ctypes", "hashlib", "hmac", "json", "os", "shutil", "sqlite3", "struct", "Crypto"},
    "sync.py": {"argparse", "json", "logging", "os", "sys", "time", "archive_db", "collector_status", "qmx_decrypt"},
}


class ForbiddenCapabilityTests(unittest.TestCase):
    def test_layout_has_no_legacy_cdp(self):
        self.assertFalse(os.path.exists(os.path.join(QMX_DIR, "collector")), "legacy collector/ directory still exists")
        self.assertFalse(os.path.exists(os.path.join(QMX_DIR, "package.json")), "collectors/qmx should not carry package.json")
        self.assertFalse(os.path.exists(os.path.join(ARCHIVER_DIR, "backfill.py")), "legacy backfill.py still exists")
        actual = sorted(f for f in os.listdir(ARCHIVER_DIR) if f.endswith(".py"))
        self.assertEqual(actual, EXPECTED_ARCHIVER)

    def test_no_forbidden_strings_in_sources(self):
        targets = [os.path.join(ARCHIVER_DIR, f) for f in EXPECTED_ARCHIVER]
        targets += [os.path.join(QMX_DIR, "register-task.ps1"), os.path.join(QMX_DIR, "launcher.ps1")]
        hits = []
        for path in targets:
            with open(path, "r", encoding="utf-8") as f:
                for lineno, line in enumerate(f, 1):
                    for needle in FORBIDDEN_ALL:
                        if needle in line:
                            hits.append((os.path.basename(path), lineno, needle))
        self.assertEqual(hits, [], "forbidden strings found: %r" % (hits,))

    def test_no_phone_in_decrypt_or_sync(self):
        for fname in ("qmx_decrypt.py", "sync.py", "collector_status.py"):
            with open(os.path.join(ARCHIVER_DIR, fname), "r", encoding="utf-8") as f:
                text = f.read()
            self.assertNotIn("phone", text.lower(), "%s mentions phone" % fname)

    def test_imports_match_allowlist(self):
        for fname, allowed in ALLOWED_IMPORTS.items():
            path = os.path.join(ARCHIVER_DIR, fname)
            with open(path, "r", encoding="utf-8") as f:
                source = f.read()
            tree = ast.parse(source, filename=fname)
            imported = set()
            for node in ast.walk(tree):
                if isinstance(node, ast.Import):
                    for alias in node.names:
                        imported.add(alias.name.split(".")[0])
                elif isinstance(node, ast.ImportFrom):
                    if node.module:
                        imported.add(node.module.split(".")[0])
                elif isinstance(node, ast.Call):
                    if isinstance(node.func, ast.Name) and node.func.id in ("__import__", "eval", "exec"):
                        self.fail("%s calls %s()" % (fname, node.func.id))
            extra = imported - allowed
            self.assertEqual(extra, set(), "%s imports outside allow-list: %r" % (fname, extra))


if __name__ == "__main__":
    unittest.main()
