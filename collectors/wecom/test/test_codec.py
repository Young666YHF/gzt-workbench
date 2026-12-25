# -*- coding: utf-8 -*-
"""Tests for the key check and the page-1 decryption (wwdb_decrypt.py, wxwork_memkey.py).

The key search itself is not exercised here: no process is opened. What is proved is
that a candidate key is accepted only when it reproduces page 1 of the database,
which is the check every candidate has to pass.
"""
import hashlib
import os
import sqlite3
import struct
import unittest

import wecom_test_helpers as H

H.add_collector_dir()

import fake_wecom_data as F  # noqa: E402
import wwdb_decrypt as wd  # noqa: E402
import wxwork_memkey as mk  # noqa: E402

CODEC = wd.Codec(raw_key=F.KEY)
X = CODEC.x()


class EncryptedPageTests(unittest.TestCase):
    def test_page1_header_bytes_are_the_expected_ones(self):
        page = F.fake_page1()
        self.assertEqual(len(page), 4096)
        self.assertEqual(page[:8], X)
        self.assertEqual(page[16:24], bytes.fromhex("1000020200402020"))
        self.assertNotEqual(page[:16], wd.HDR)

    def test_encrypted_page1_decrypts_back(self):
        plain = F.page1_plaintext()
        self.assertEqual(CODEC.dec_page(1, F.encrypt_page(CODEC, 1, plain)), plain)

    def test_other_pages_decrypt_back(self):
        plain = bytes(range(256)) * 16
        for pgno in (2, 3, 257, 65536):
            with self.subTest(pgno=pgno):
                self.assertEqual(CODEC.dec_page(pgno, F.encrypt_page(CODEC, pgno, plain)), plain)

    def test_each_page_uses_its_own_key(self):
        plain = bytes(range(256)) * 16
        self.assertNotEqual(F.encrypt_page(CODEC, 2, plain), F.encrypt_page(CODEC, 3, plain))

    def test_two_keys_give_different_pages_and_fingerprints(self):
        other = wd.Codec(raw_key=F.OTHER_KEY)
        self.assertNotEqual(other.x(), X)
        self.assertNotEqual(F.fake_page1(F.KEY)[8:], F.fake_page1(F.OTHER_KEY)[8:])

    def test_a_page1_made_for_another_key_does_not_decrypt(self):
        with self.assertRaises(ValueError):
            CODEC.dec_page(1, F.fake_page1(F.OTHER_KEY))


class VerifyRawKeyTests(unittest.TestCase):
    def test_right_key_passes(self):
        self.assertTrue(mk.verify_raw_key_full(F.KEY, X, F.fake_page1()))

    def test_wrong_keys_fail(self):
        page = F.fake_page1()
        wrong_keys = (
            F.OTHER_KEY,
            F.KEY[:15] + b"\xff",
            F.KEY[1:] + b"\x00",
            bytes(16),
            b"\xff" * 16,
            F.KEY[:8] + b"\x00" * 8,
        )
        for wrong in wrong_keys:
            with self.subTest(key=wrong.hex()):
                self.assertFalse(mk.verify_raw_key_full(wrong, X, page))

    def test_key_of_the_wrong_length_fails(self):
        for wrong in (b"", F.KEY[:16] + b"\x00", F.KEY[:8]):
            with self.subTest(length=len(wrong)):
                self.assertFalse(mk.verify_raw_key_full(wrong, X, F.fake_page1()))

    def test_right_key_with_a_wrong_fingerprint_fails(self):
        self.assertFalse(mk.verify_raw_key_full(F.KEY, bytes(8), F.fake_page1()))
        self.assertFalse(mk.verify_raw_key_full(F.KEY, F.OTHER_KEY[:8], F.fake_page1()))

    def test_fingerprint_follows_the_key(self):
        self.assertEqual(mk.compute_x_for_raw_key(F.KEY), X)
        self.assertEqual(mk.compute_x_for_raw_key(F.OTHER_KEY), wd.Codec(raw_key=F.OTHER_KEY).x())


class ReferenceVectorTests(unittest.TestCase):
    """Values produced by the unchanged code for a fixed key. They pin the cipher and its constants."""

    def test_fingerprint(self):
        self.assertEqual(wd.Codec(raw_key=F.KEY).x().hex(), "96834b727c250f1e")
        self.assertEqual(wd.Codec(raw_key=F.OTHER_KEY).x().hex(), "0bc5da79dad15976")

    def test_page_ivectors(self):
        self.assertEqual(wd.page_iv(1).hex(), "20d7420f9c37a35dca6fe92a1c6999a9")
        self.assertEqual(wd.page_iv(2).hex(), "b2547aac5270eef583e1d267a725d988")

    def test_encrypted_pages(self):
        codec = wd.Codec(raw_key=F.KEY)
        page1 = F.encrypt_page(codec, 1, F.page1_plaintext())
        self.assertEqual(hashlib.sha256(page1).hexdigest(), "afae4a587a3bcb007ad271eca541eae58a5381780523a36931fc912f474da7a6")
        page2 = F.encrypt_page(codec, 2, bytes(range(256)) * 16)
        self.assertEqual(hashlib.sha256(page2).hexdigest(), "e4a54240f400d3f38aa2c3dcb220e05d826615edc02872afd48bb2b46494aa76")


class WrongPage1Tests(unittest.TestCase):
    def test_account_with_wrong_page1_header_bytes_is_not_discovered(self):
        root = H.temp_dir("codec")
        data_dir = os.path.join(root, "1000000002", "Data")
        os.makedirs(data_dir)
        page = F.fake_page1()
        page = page[:16] + bytes.fromhex("1000010100402020") + page[24:]  # a plain, non-WAL SQLite file
        with open(os.path.join(data_dir, "message.db"), "wb") as f:
            f.write(page)
        self.assertEqual(mk.discover_account_targets(root), {})
    def test_wrong_page1_header_is_rejected(self):
        for offset in range(16, 24):
            with self.subTest(offset=offset):
                page = bytearray(F.fake_page1())
                page[offset] ^= 0x01
                page = bytes(page)
                with self.assertRaises(ValueError):
                    CODEC.dec_page(1, page)
                self.assertFalse(mk.verify_raw_key_full(F.KEY, X, page))

    def test_page_whose_header_fields_are_impossible_fails_the_key_check(self):
        # dec_page only compares the first 8 header bytes; the key check also reads the fields below.
        plain = bytearray(F.page1_plaintext())
        cases = []
        for offset in (44, 56, 96):  # schema format, text encoding, SQLite version number
            tampered = bytearray(plain)
            struct.pack_into(">I", tampered, offset, 0)
            cases.append((offset, tampered))
        tampered = bytearray(plain)
        tampered[100] = 1  # page type: neither a leaf nor an interior page
        cases.append((100, tampered))
        for offset, tampered in cases:
            with self.subTest(offset=offset):
                page = F.encrypt_page(CODEC, 1, bytes(tampered))
                self.assertEqual(CODEC.dec_page(1, page), bytes(tampered), "decrypts without complaint")
                self.assertFalse(mk.verify_raw_key_full(F.KEY, X, page))

    def test_plaintext_database_is_not_an_account(self):
        root = H.temp_dir("codec")
        data_dir = os.path.join(root, F.ACCOUNT_ID, "Data")
        os.makedirs(data_dir)
        with open(os.path.join(data_dir, "message.db"), "wb") as f:
            f.write(F.page1_plaintext())
        self.assertEqual(mk.discover_account_targets(root), {})

    def test_short_database_is_not_an_account(self):
        root = H.temp_dir("codec")
        data_dir = os.path.join(root, F.ACCOUNT_ID, "Data")
        os.makedirs(data_dir)
        with open(os.path.join(data_dir, "message.db"), "wb") as f:
            f.write(F.fake_page1()[:4095])
        self.assertEqual(mk.discover_account_targets(root), {})

    def test_fake_account_directory_is_discovered(self):
        root = H.temp_dir("codec")
        F.write_fake_account(root, with_databases=False)
        targets = mk.discover_account_targets(root)
        self.assertEqual(list(targets), [X])
        self.assertEqual(targets[X]["account_id"], F.ACCOUNT_ID)
        self.assertEqual(targets[X]["x_hex"], X.hex())

    def test_databases_built_for_the_tests_decrypt_to_valid_sqlite(self):
        data_dir = F.write_fake_account(H.temp_dir("codec"))
        plain_dir = H.temp_dir("codec-plain")
        for name in ("message.db", "session.db", "user.db", "file.db"):
            with self.subTest(name=name):
                with open(os.path.join(data_dir, name), "rb") as f:
                    raw = f.read()
                self.assertEqual(raw[:8], X)
                plain = b"".join(CODEC.dec_page(i + 1, raw[i * F.PAGE_SIZE:(i + 1) * F.PAGE_SIZE])
                                 for i in range(len(raw) // F.PAGE_SIZE))
                plain_path = os.path.join(plain_dir, name)
                with open(plain_path, "wb") as f:
                    f.write(plain)
                con = sqlite3.connect("file:%s?mode=ro&immutable=1" % plain_path.replace("\\", "/"), uri=True)
                try:
                    self.assertEqual(con.execute("pragma integrity_check").fetchone()[0], "ok")
                finally:
                    con.close()


if __name__ == "__main__":
    unittest.main()
