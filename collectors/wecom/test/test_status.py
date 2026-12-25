# -*- coding: utf-8 -*-
"""Tests for collector_status.py: the status file another program reads."""
import datetime
import json
import os
import re
import unittest
from unittest import mock

import wecom_test_helpers as H

H.add_collector_dir()

import collector_status as cs  # noqa: E402

VERSION = "5.0.16.6016"
KEYS = ["schema", "channel", "state", "reason", "clientVersion", "at"]


def digits(text):
    return re.findall(r"\d+", text)


class StatusRoundTripTests(unittest.TestCase):
    def setUp(self):
        self.archive = H.temp_dir("status")
        self.path = os.path.join(self.archive, "collector-status.json")

    def test_round_trip(self):
        now = datetime.datetime(2026, 12, 24, 15, 4, 5, 123456).astimezone()
        cs.write_status(self.archive, "wecom", "key_not_found", "企业微信 暂不支持", VERSION, now=now)
        got = cs.read_status(self.archive)
        self.assertEqual(got, {
            "schema": 1,
            "channel": "wecom",
            "state": "key_not_found",
            "reason": "企业微信 暂不支持",
            "clientVersion": VERSION,
            "at": now.replace(microsecond=0).isoformat(),
        })

    def test_file_is_one_json_object_with_fixed_keys(self):
        cs.write_status(self.archive, "wecom", "waiting_client", "企业微信没有运行", VERSION)
        raw = open(self.path, "rb").read()
        self.assertFalse(raw.startswith(b"\xef\xbb\xbf"), "file must not start with a BOM")
        text = raw.decode("utf-8")
        obj = json.loads(text)
        self.assertEqual(list(obj.keys()), KEYS)
        self.assertEqual(text, json.dumps(obj, ensure_ascii=False))
        self.assertIn("企业微信没有运行".encode("utf-8"), raw, "Chinese must be stored as UTF-8, not escaped")
        self.assertNotIn(b"\\u", raw)

    def test_directory_is_created_when_missing(self):
        archive = os.path.join(self.archive, "not", "there", "yet")
        cs.write_status(archive, "wecom", "ok", "", "")
        self.assertEqual(cs.read_status(archive)["state"], "ok")

    def test_at_carries_utc_offset_and_no_fraction(self):
        cs.write_status(self.archive, "wecom", "ok", "", VERSION)
        at = cs.read_status(self.archive)["at"]
        self.assertRegex(at, r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:[+-]\d{2}:\d{2}|Z)$")
        parsed = datetime.datetime.fromisoformat(at)
        self.assertIsNotNone(parsed.utcoffset(), "at must carry a UTC offset")
        self.assertEqual(parsed.microsecond, 0)

    def test_naive_now_is_taken_as_local_time(self):
        naive = datetime.datetime(2026, 12, 24, 15, 4, 5)
        cs.write_status(self.archive, "wecom", "ok", "", VERSION, now=naive)
        parsed = datetime.datetime.fromisoformat(cs.read_status(self.archive)["at"])
        self.assertEqual(parsed.replace(tzinfo=None), naive)
        self.assertEqual(parsed.utcoffset(), naive.astimezone().utcoffset())

    def test_two_writes_in_a_row_leave_a_complete_file(self):
        cs.write_status(self.archive, "wecom", "waiting_client", "first", "")
        cs.write_status(self.archive, "wecom", "ok", "", VERSION)
        got = cs.read_status(self.archive)
        self.assertEqual((got["state"], got["reason"], got["clientVersion"]), ("ok", "", VERSION))
        self.assertEqual(os.listdir(self.archive), ["collector-status.json"], "no temporary file may be left behind")

    def test_failed_replace_keeps_the_previous_file_intact(self):
        cs.write_status(self.archive, "wecom", "ok", "", VERSION)
        before = open(self.path, "rb").read()
        with mock.patch.object(cs.os, "replace", side_effect=OSError("disk full")):
            with self.assertRaises(OSError):
                cs.write_status(self.archive, "wecom", "error", "later", VERSION)
        self.assertEqual(open(self.path, "rb").read(), before)
        self.assertEqual(cs.read_status(self.archive)["state"], "ok")

    def test_bad_arguments_are_rejected_before_anything_is_written(self):
        for state, reason, version in (
            ("", "", ""), ("ok", None, ""), ("ok", "", None), ("Not A State", "", ""),
            ("ok", "", "not a version"), ("ok", "", "1.2.3.4 "), ("ok", "something happened", ""),
            ("error", None, ""), ("", "x", ""),
        ):
            with self.subTest(state=state, reason=reason, version=version):
                with self.assertRaises(ValueError):
                    cs.write_status(self.archive, "wecom", state, reason, version)
        self.assertEqual(os.listdir(self.archive), [])


class ReadStatusFailureTests(unittest.TestCase):
    def setUp(self):
        self.archive = H.temp_dir("status-bad")
        self.path = os.path.join(self.archive, "collector-status.json")

    def test_missing_file_gives_none(self):
        self.assertIsNone(cs.read_status(self.archive))

    def test_empty_file_gives_none(self):
        open(self.path, "wb").close()
        self.assertIsNone(cs.read_status(self.archive))

    def test_half_written_file_gives_none(self):
        cs.write_status(self.archive, "wecom", "ok", "", VERSION)
        raw = open(self.path, "rb").read()
        for cut in (len(raw) // 2, len(raw) - 1):
            with self.subTest(cut=cut):
                open(self.path, "wb").write(raw[:cut])
                self.assertIsNone(cs.read_status(self.archive))

    def test_not_json_gives_none(self):
        for text in ("garbage", "\x00\x00\x00\x00", "[1, 2, 3]", '"a string"'):
            with self.subTest(text=text):
                open(self.path, "wb").write(text.encode("utf-8"))
                self.assertIsNone(cs.read_status(self.archive))


class ReasonSentenceTests(unittest.TestCase):
    """The sentences the tool writes for each state it can report."""

    def reasons(self, version):
        import wxwork_archive_sync as sync
        return {state: sync.build_reason(state, version) for state in sync.STATES}

    def test_every_state_has_a_sentence_and_ok_has_none(self):
        reasons = self.reasons(VERSION)
        self.assertEqual(
            sorted(reasons),
            sorted(["ok", "waiting_client", "no_account", "key_not_found", "error"]),
        )
        self.assertEqual(reasons["ok"], "")
        for state, sentence in reasons.items():
            self.assertTrue(sentence == sentence.strip(), msg=state)

    def test_sentences_are_the_agreed_ones(self):
        reasons = self.reasons(VERSION)
        self.assertEqual(reasons["waiting_client"], "企业微信没有运行，登录后会在 15 分钟内自动接上")
        self.assertEqual(reasons["no_account"], "找不到企业微信的账号数据，请先在企业微信里登录")
        self.assertEqual(reasons["key_not_found"], "企业微信 %s 暂不支持，没有找到密钥" % VERSION)
        self.assertEqual(reasons["error"], "采集出错，详细信息在本目录的 sync.log 里")

    # The only number that is not a version is the schedule in the waiting sentence.
    INTERVAL = "15"

    def test_sentences_hold_no_digits_beyond_the_version(self):
        for version in (VERSION, "", "1.2"):
            with self.subTest(version=version):
                for state, sentence in self.reasons(version).items():
                    if state == "key_not_found":
                        self.assertEqual(digits(sentence), digits(version), msg=state)
                    else:
                        # only the schedule in the waiting sentence, nothing else
                        self.assertEqual(digits(sentence), [self.INTERVAL] if state == "waiting_client" else [], msg=state)

    def test_empty_version_leaves_no_double_space(self):
        reasons = self.reasons("")
        self.assertNotIn("  ", reasons["key_not_found"])
        self.assertTrue(reasons["key_not_found"].startswith("企业微信 暂不支持"))

    def test_sentences_are_chinese_and_name_nobody(self):
        for state, sentence in self.reasons(VERSION).items():
            if state != "ok":
                self.assertRegex(sentence, r"[\u4e00-\u9fff]", msg=state)
                for forbidden in ("\\", "/", "@", "WXWork", "wxwork"):
                    self.assertNotIn(forbidden, sentence, msg="%s holds %s" % (state, forbidden))


if __name__ == "__main__":
    unittest.main()
