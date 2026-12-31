# -*- coding: utf-8 -*-
"""Unit tests for qmx_decrypt.py and collector_status.py.

Uses synthetic encrypted SQLite databases (RongCloud page-XOR + WAL and SQLCipher 4)
created in data/tmp/test/qmx/ (never touches any real user database or client).
"""
import datetime
import hashlib
import hmac
import json
import os
import re
import sqlite3
import struct
import sys
import unittest

from Crypto.Cipher import AES

HERE = os.path.dirname(os.path.abspath(__file__))
QMX_DIR = os.path.dirname(HERE)
ARCHIVER_DIR = os.path.join(QMX_DIR, "archiver")
sys.path.insert(0, ARCHIVER_DIR)

import collector_status  # noqa: E402
import qmx_decrypt  # noqa: E402

REPO_DIR = os.path.dirname(os.path.dirname(QMX_DIR))
BASE_DIR = os.path.realpath(os.environ.get("GZT_QMX_TEST_TMP") or os.path.join(REPO_DIR, "data", "tmp", "test", "qmx"))
FILE_DIR = os.path.join(BASE_DIR, "test_decrypt")
_used = {}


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


def encrypt_rongcloud_bytes(plain_bytes, appkey, user_id):
    """Encrypt a plaintext SQLite file with RongCloud's 32-byte per-page XOR."""
    key = qmx_decrypt.rongcloud_xor_key(appkey, user_id)
    out = bytearray(plain_bytes)
    for off in range(0, len(out), qmx_decrypt.PAGE_SIZE):
        chunk = bytes(out[off:off + qmx_decrypt.PAGE_SIZE])
        out[off:off + len(chunk)] = qmx_decrypt._xor_page(chunk, key, len(chunk))
    return bytes(out)


def build_rongcloud_wal(frames, page_size=qmx_decrypt.PAGE_SIZE, salt1=0x11223344, salt2=0x55667788, appkey=None, user_id=None):
    """
    Build a valid little-endian SQLite WAL file.
    frames: list of (pgno, db_size_after_commit_or_0, plain_page_bytes)
    If appkey/user_id are set, payloads are XOR-encrypted before checksum calculation (matching RongCloud VFS).
    """
    key = qmx_decrypt.rongcloud_xor_key(appkey, user_id) if (appkey and user_id) else None
    hdr = bytearray(struct.pack(">IIIIIIII", qmx_decrypt.WAL_MAGIC_LE, 3007000, page_size, 1, salt1, salt2, 0, 0))
    s0, s1 = qmx_decrypt._wal_checksum(hdr, 0, 24, 0, 0, True)
    struct.pack_into(">II", hdr, 24, s0, s1)
    out = bytearray(hdr)
    for pgno, db_size, plain_page in frames:
        assert len(plain_page) == page_size
        payload = qmx_decrypt._xor_page(plain_page, key, page_size) if key else plain_page
        fh = bytearray(struct.pack(">IIIIII", pgno, db_size, salt1, salt2, 0, 0))
        s0, s1 = qmx_decrypt._wal_checksum(fh, 0, 8, s0, s1, True)
        s0, s1 = qmx_decrypt._wal_checksum(payload, 0, page_size, s0, s1, True)
        struct.pack_into(">II", fh, 16, s0, s1)
        out.extend(fh)
        out.extend(payload)
    return bytes(out)


def encrypt_sqlcipher4_bytes(plain_bytes, password, salt=b"\x10\x21\x32\x43\x54\x65\x76\x87\x98\xa9\xba\xcb\xdc\xed\xfe\x0f"):
    """Encrypt a plaintext 4096-byte-page SQLite DB (created with reserve_bytes >= 80) into SQLCipher 4 format."""
    page_size = qmx_decrypt.PAGE_SIZE
    reserve = qmx_decrypt.SQLCIPHER4_RESERVE
    assert len(plain_bytes) % page_size == 0
    key, hmac_key = qmx_decrypt._sqlcipher4_keys(password, salt)
    out = bytearray()
    num_pages = len(plain_bytes) // page_size
    for idx in range(num_pages):
        pgno = idx + 1
        page = plain_bytes[idx * page_size:(idx + 1) * page_size]
        start = 16 if pgno == 1 else 0
        enc_end = page_size - reserve
        iv = hashlib.sha256(salt + struct.pack("<I", pgno)).digest()[:16]
        ct = AES.new(key, AES.MODE_CBC, iv).encrypt(page[start:enc_end])
        mac = hmac.new(hmac_key, ct + iv + struct.pack("<I", pgno), hashlib.sha512).digest()
        if pgno == 1:
            out.extend(salt + ct + iv + mac)
        else:
            out.extend(ct + iv + mac)
    return bytes(out)


def create_plain_sqlite(db_path, sql_script, reserve_bytes=0):
    con = sqlite3.connect(db_path)
    try:
        con.execute("PRAGMA page_size = 4096")
        if reserve_bytes:
            # SQLite needs the reserve byte at offset 20 set in header before tables or vacuum;
            # simplest way for a small synthetic DB is to ensure pages have >= 80 zero trailing bytes.
            pass
        con.executescript(sql_script)
        con.commit()
    finally:
        con.close()
    with open(db_path, "rb") as f:
        data = bytearray(f.read())
    if reserve_bytes:
        # Verify the last 80 bytes of each page in our tiny fixture DB are unused (all zeroes or safe)
        # SQLite stores cell content from the end of usable page space; for fresh tables we rewrite header byte 20
        # only if created with reserve space, so instead we use sqlite3's file-control or small table test helper.
        pass
    return bytes(data)


def make_sqlcipher4_compatible_sqlite(folder, name, sql_script):
    """Build a valid SQLite DB whose usable page size leaves 80 zero reserve bytes on every page."""
    # Start from a single-page empty DB with header byte 20 = 80 (reserve space), then let SQLite populate it.
    seed_path = os.path.join(folder, name + ".seed.db")
    con = sqlite3.connect(seed_path)
    try:
        con.execute("PRAGMA page_size = 4096")
        con.execute("CREATE TABLE _init (x INT)")
        con.execute("DROP TABLE _init")
        con.commit()
    finally:
        con.close()
    with open(seed_path, "rb") as f:
        raw = bytearray(f.read())
    # Page 1 has only the 100-byte header and empty btree page header; set reserve byte (offset 20) to 80
    # and cell content area start (offset 105..106) to 4096 - 80 = 4016.
    raw[20] = qmx_decrypt.SQLCIPHER4_RESERVE
    struct.pack_into(">H", raw, 105, qmx_decrypt.PAGE_SIZE - qmx_decrypt.SQLCIPHER4_RESERVE)
    with open(seed_path, "wb") as f:
        f.write(raw)
    con = sqlite3.connect(seed_path)
    try:
        con.executescript(sql_script)
        con.commit()
    finally:
        con.close()
    with open(seed_path, "rb") as f:
        return f.read()


class RongCloudDecryptTests(unittest.TestCase):
    def test_xor_roundtrip_and_wal_replay(self):
        folder = tmp("rc_xor")
        plain_db = os.path.join(folder, "plain.db")
        con = sqlite3.connect(plain_db)
        con.execute("PRAGMA page_size = 4096")
        con.execute("CREATE TABLE RCT_MESSAGE (id INTEGER PRIMARY KEY, text TEXT)")
        con.execute("INSERT INTO RCT_MESSAGE VALUES (1, 'hello before wal')")
        con.commit()
        con.close()
        with open(plain_db, "rb") as f:
            base_bytes = bytearray(f.read())
        # Simulate WAL mode header bytes (02 02)
        base_bytes[18] = 2
        base_bytes[19] = 2

        # Produce an updated version of the DB (with a second row) to extract modified pages for the WAL
        updated_db = os.path.join(folder, "updated.db")
        with open(updated_db, "wb") as f:
            f.write(base_bytes)
        con = sqlite3.connect(updated_db)
        con.execute("PRAGMA journal_mode = DELETE")
        con.execute("INSERT INTO RCT_MESSAGE VALUES (2, 'hello from wal')")
        con.commit()
        con.close()
        with open(updated_db, "rb") as f:
            updated_bytes = f.read()

        appkey = "appkey_fixture"
        uid = "100001"
        enc_db = os.path.join(folder, "storage.db")
        with open(enc_db, "wb") as f:
            f.write(encrypt_rongcloud_bytes(base_bytes, appkey, uid))

        # Put every updated page as a committed WAL transaction, plus one uncommitted trailing frame
        num_pages = len(updated_bytes) // qmx_decrypt.PAGE_SIZE
        wal_frames = []
        for idx in range(num_pages):
            pgno = idx + 1
            page = updated_bytes[idx * qmx_decrypt.PAGE_SIZE:(idx + 1) * qmx_decrypt.PAGE_SIZE]
            db_size = num_pages if idx == num_pages - 1 else 0
            wal_frames.append((pgno, db_size, page))
        # Uncommitted garbage frame should be ignored
        wal_frames.append((1, 0, b"\xFF" * qmx_decrypt.PAGE_SIZE))

        enc_wal = enc_db + "-wal"
        with open(enc_wal, "wb") as f:
            f.write(build_rongcloud_wal(wal_frames, appkey=appkey, user_id=uid))

        out_db = os.path.join(folder, "dec.db")
        info = qmx_decrypt.decrypt_rongcloud_db(enc_db, out_db, appkey, uid, src_wal=enc_wal)
        self.assertEqual(info["wal_frames"], num_pages)
        with open(out_db, "rb") as f:
            hdr = f.read(32)
        self.assertEqual(hdr[:16], qmx_decrypt.SQLITE_MAGIC)
        self.assertEqual((hdr[18], hdr[19]), (1, 1))

        rcon = qmx_decrypt.open_sqlite_ro(out_db)
        try:
            rows = [tuple(r) for r in rcon.execute("SELECT id, text FROM RCT_MESSAGE ORDER BY id").fetchall()]
        finally:
            rcon.close()
        self.assertEqual(rows, [(1, "hello before wal"), (2, "hello from wal")])

    def test_wrong_key_raises_unsupported_format_and_torn_size_raises_torn_read(self):
        folder = tmp("rc_errors")
        plain_db = os.path.join(folder, "plain.db")
        con = sqlite3.connect(plain_db)
        con.execute("PRAGMA page_size = 4096")
        con.execute("CREATE TABLE t (a INT)")
        con.commit()
        con.close()
        with open(plain_db, "rb") as f:
            plain_bytes = f.read()

        enc_db = os.path.join(folder, "storage.db")
        with open(enc_db, "wb") as f:
            f.write(encrypt_rongcloud_bytes(plain_bytes, "keyA", "userA"))
        with self.assertRaises(qmx_decrypt.UnsupportedFormatError):
            qmx_decrypt.decrypt_rongcloud_db(enc_db, os.path.join(folder, "out.db"), "keyB", "userA")

        torn_db = os.path.join(folder, "torn.db")
        with open(torn_db, "wb") as f:
            f.write(encrypt_rongcloud_bytes(plain_bytes, "keyA", "userA")[:-13])
        with self.assertRaises(qmx_decrypt.TornReadError):
            qmx_decrypt.decrypt_rongcloud_db(torn_db, os.path.join(folder, "out2.db"), "keyA", "userA")


class SqlCipher4ImTests(unittest.TestCase):
    def test_derive_im_v2_password_shape_and_determinism(self):
        pw1 = qmx_decrypt.derive_im_v2_password("900001")
        pw2 = qmx_decrypt.derive_im_v2_password("900001")
        self.assertEqual(pw1, pw2)
        self.assertEqual(len(pw1), 16)
        self.assertEqual(sum(1 for c in pw1 if c in qmx_decrypt.IM_CHARSETS["uppercase"]), 4)
        self.assertEqual(sum(1 for c in pw1 if c in qmx_decrypt.IM_CHARSETS["lowercase"]), 4)
        self.assertEqual(sum(1 for c in pw1 if c in qmx_decrypt.IM_CHARSETS["numbers"]), 4)
        self.assertEqual(sum(1 for c in pw1 if c in qmx_decrypt.IM_CHARSETS["special"]), 4)
        self.assertNotEqual(pw1, qmx_decrypt.derive_im_v2_password("900002"))

    def test_sqlcipher4_decrypt_and_extract_metadata_never_reads_phone(self):
        folder = tmp("im_v2")
        uid = "900001"
        sql = """
            CREATE TABLE user_base (
                id TEXT PRIMARY KEY,
                name TEXT,
                nickname TEXT,
                remark_name TEXT,
                full_department_name TEXT,
                department_name TEXT,
                org_name TEXT,
                position TEXT,
                phone TEXT
            );
            INSERT INTO user_base VALUES ('900001', 'Fixture Me', '', '', 'Org/Dept', 'Dept', 'Fixture Org', 'Engineer', 'fixture-phone-01');
            INSERT INTO user_base VALUES ('900002', 'Fixture Peer', 'PeerNick', '', 'Org/Ops', 'Ops', 'Fixture Org', 'Lead', 'fixture-phone-02');
            CREATE TABLE groupTable (
                group_id TEXT PRIMARY KEY,
                group_name TEXT,
                group_remark TEXT,
                current_member INTEGER
            );
            INSERT INTO groupTable VALUES ('g100', 'Fixture Group', '', 12);
        """
        plain_bytes = make_sqlcipher4_compatible_sqlite(folder, "im", sql)
        pw = qmx_decrypt.derive_im_v2_password(uid)
        enc_bytes = encrypt_sqlcipher4_bytes(plain_bytes, pw)
        enc_path = os.path.join(folder, "im_v2.db")
        with open(enc_path, "wb") as f:
            f.write(enc_bytes)

        dec_path = os.path.join(folder, "im_dec.db")
        info = qmx_decrypt.decrypt_im_db(enc_path, dec_path, uid)
        self.assertGreaterEqual(info["pages"], 1)

        meta = qmx_decrypt.extract_im_metadata(dec_path, my_user_id=uid)
        self.assertEqual(meta["my_name"], "Fixture Me")
        self.assertEqual(meta["my_org_name"], "Fixture Org")
        self.assertEqual(len(meta["people"]), 2)
        for person in meta["people"]:
            self.assertNotIn("phone", person)
            self.assertNotIn("fixture-phone-01", json.dumps(person))
            self.assertNotIn("fixture-phone-02", json.dumps(person))
        self.assertEqual(meta["groups"], [{"group_id": "g100", "name": "Fixture Group", "member_count": 12}])

        # Legacy password fallback also works
        legacy_path = os.path.join(folder, "im_legacy.db")
        with open(legacy_path, "wb") as f:
            f.write(encrypt_sqlcipher4_bytes(plain_bytes, qmx_decrypt.IM_LEGACY_PASSWORD))
        dec_legacy = os.path.join(folder, "im_legacy_dec.db")
        qmx_decrypt.decrypt_im_db(legacy_path, dec_legacy, "other_user")
        self.assertEqual(len(qmx_decrypt.extract_im_metadata(dec_legacy)["people"]), 2)

        # Wrong password raises UnsupportedFormatError (page 1 HMAC failure)
        bad_path = os.path.join(folder, "im_bad.db")
        with open(bad_path, "wb") as f:
            f.write(encrypt_sqlcipher4_bytes(plain_bytes, "WrongPass1234!@#"))
        with self.assertRaises(qmx_decrypt.UnsupportedFormatError):
            qmx_decrypt.decrypt_im_db(bad_path, os.path.join(folder, "im_bad_dec.db"), uid)


class DiscoverAndMapTests(unittest.TestCase):
    def test_discover_accounts_prefers_active_user_and_skips_rclogs(self):
        folder = tmp("discover")
        os.makedirs(os.path.join(folder, "RongCloud", "RCLogs", "999"), exist_ok=True)
        with open(os.path.join(folder, "RongCloud", "RCLogs", "999", "storage.db"), "wb") as f:
            f.write(b"x")
        for uid, has_v2 in (("u_old", False), ("u_active", True)):
            p = os.path.join(folder, "RongCloud", "app1", uid)
            os.makedirs(p, exist_ok=True)
            with open(os.path.join(p, "storage.db"), "wb") as f:
                f.write(b"x")
            imp = os.path.join(folder, "im", uid)
            os.makedirs(imp, exist_ok=True)
            with open(os.path.join(imp, "im_v2.db" if has_v2 else "im.db"), "wb") as f:
                f.write(b"x")
        with open(os.path.join(folder, "config.json"), "w", encoding="utf-8") as f:
            json.dump({"__LZ_SDK_": {"user": {"user": {"userId": "u_active"}}}}, f)

        accounts = qmx_decrypt.discover_accounts(folder)
        self.assertEqual([a["user_id"] for a in accounts], ["u_active", "u_old"])
        self.assertTrue(accounts[0]["im_db"].endswith("im_v2.db"))
        self.assertTrue(accounts[1]["im_db"].endswith("im.db"))

    def test_map_rct_message_variants(self):
        def make_row(**kw):
            base = {
                "id": 1, "target_id": "g1", "category_id": 3, "message_direction": 1,
                "receive_time": 1760000001000, "send_time": 1760000000000,
                "clazz_name": "LZ:TextMsg", "content": "{}", "sender_id": "u2",
                "extra_column5": "UID-1", "extra_column6": "", "mention_me": 0,
            }
            base.update(kw)
            return base

        # Text + @me via content.a + @all
        r = qmx_decrypt.map_rct_message(
            make_row(content=json.dumps({"contentText": "@所有人 请确认", "a": [{"i": "u1"}]})),
            my_user_id="u1",
        )
        self.assertEqual((r["text"], r["at_me"], r["at_all"], r["is_self"]), ("@所有人 请确认", True, True, False))

        # Encrypted message text must stay empty
        r_enc = qmx_decrypt.map_rct_message(
            make_row(extra_column5="UID-2", content=json.dumps({"contentText": "CIPHERTEXT", "extra": {"encrypt_status": 2}})),
            my_user_id="u1",
        )
        self.assertEqual(r_enc["text"], "")

        # Reference message
        r_ref = qmx_decrypt.map_rct_message(
            make_row(
                extra_column5="UID-3",
                clazz_name="LZ:ReferenceMsg",
                content=json.dumps({"contentText": "收到", "referMsg": {"content": json.dumps({"contentText": "原消息"})}}),
            ),
            my_user_id="u1",
        )
        self.assertEqual((r_ref["text"], r_ref["quote_text"]), ("收到", "原消息"))

        # Online doc card
        r_doc = qmx_decrypt.map_rct_message(
            make_row(
                extra_column5="UID-4",
                clazz_name="LZ:CardNotifyMsg",
                content=json.dumps({"messageType": "onlineFile", "fileId": "doc42", "fileName": "进度表", "ext": ".xlsx"}),
            ),
            my_user_id="u1",
        )
        self.assertTrue(r_doc["is_doc"])
        self.assertEqual(r_doc["text"], "[在线文档] 进度表.xlsx")
        self.assertEqual(r_doc["extra"], {"docId": "doc42", "docName": "进度表.xlsx"})

        # File message + outgoing direction -> is_self
        r_file = qmx_decrypt.map_rct_message(
            make_row(extra_column5="UID-5", message_direction=0, sender_id="u1", clazz_name="LZ:FileMsg", content=json.dumps({"name": "report.pdf"})),
            my_user_id="u1",
        )
        self.assertTrue(r_file["is_self"])
        self.assertEqual(r_file["extra"], {"fileName": "report.pdf"})

        # Recall message
        r_rc = qmx_decrypt.map_rct_message(
            make_row(extra_column5="UID-6", clazz_name="RC:RcNtf", content=json.dumps({"contentText": "should clear"})),
            my_user_id="u1",
        )
        self.assertEqual((r_rc["object_name"], r_rc["text"]), ("RC:RcNtf", ""))

    def test_read_file_version_on_system_binary_and_missing(self):
        cmd = os.path.join(os.environ.get("SystemRoot") or r"C:\Windows", "System32", "cmd.exe")
        if os.path.isfile(cmd):
            ver = qmx_decrypt.read_file_version(cmd)
            self.assertRegex(ver, r"^\d+\.\d+\.\d+\.\d+$")
        self.assertEqual(qmx_decrypt.read_file_version(os.path.join(tmp("ver"), "missing.exe")), "")


class CollectorStatusTests(unittest.TestCase):
    def test_write_and_read_status_record(self):
        folder = tmp("status")
        now = datetime.datetime(2026, 12, 31, 12, 0, 0, tzinfo=datetime.timezone(datetime.timedelta(hours=8)))
        rec = collector_status.write_status(folder, "ok", "", client_version="3.18.1.1", now=now)
        self.assertEqual(rec["channel"], "qmx")
        self.assertEqual(rec["state"], "ok")
        self.assertEqual(rec["clientVersion"], "3.18.1.1")
        self.assertEqual(collector_status.read_status(folder), rec)

        reason = collector_status.reason_for("unsupported_version", client_version="3.19.0.0")
        self.assertIn("3.19.0.0", reason)
        with self.assertRaises(ValueError):
            collector_status.build_record("qmx", "ok", "must be empty")


if __name__ == "__main__":
    unittest.main()
