# -*- coding: utf-8 -*-
"""Builders of a synthetic, encrypted WeCom-like data directory for the tests.

Everything here is made up: the key, the account number, the names, the messages.
The layout follows the on-disk format that wwdb_decrypt.Codec decrypts, so the real
decryption code runs in the tests without any real client data.
"""
import os
import sqlite3
import struct

from Crypto.Cipher import AES

import wwdb_decrypt as wd

KEY = bytes(range(16))
OTHER_KEY = bytes(range(16, 32))
ACCOUNT_ID = "1000000001"
PEER_ID = 2000000002
ROOM_ID = "R:9000000001"
PAGE1_HEADER = bytes.fromhex("1000020200402020")
PAGE_SIZE = 4096

MESSAGE_COLUMNS = (
    "message_id INTEGER PRIMARY KEY, server_id INTEGER, sequence INTEGER, sender_id INTEGER, "
    "conversation_id TEXT, content_type INTEGER, send_time INTEGER, flag INTEGER, content BLOB, extra_content BLOB"
)
_MESSAGE_INSERT = (
    "INSERT INTO %s(message_id, server_id, sequence, sender_id, conversation_id, "
    "content_type, send_time, flag, content) VALUES (?, ?, ?, ?, ?, 0, ?, 0, ?)"
)


def page1_plaintext():
    """Page 1 of an empty SQLite database: a header that passes the checks, then an empty table leaf."""
    header = wd.HDR + PAGE1_HEADER
    for value in (
        1,        # file change counter
        1,        # pages in the file
        0,        # first freelist page
        0,        # freelist pages
        1,        # schema cookie
        4,        # schema format
        0,        # default cache size
        0,        # largest root b-tree page
        1,        # text encoding: UTF-8
        0,        # user version
        0,        # incremental vacuum
        0,        # application id
    ):
        header += struct.pack(">I", value)
    header += bytes(20)  # reserved
    header += struct.pack(">I", 1)  # version-valid-for
    header += struct.pack(">I", 3045000)  # SQLite version number
    header += bytes([13, 0, 0, 0, 0, 0, 0, 0])  # offset 100: a table leaf with no cells
    return header + bytes(PAGE_SIZE - len(header))


def encrypt_page(codec, pgno, plaintext):
    """The inverse of Codec.dec_page."""
    cipher = AES.new(codec.page_key(pgno), AES.MODE_CBC, wd.page_iv(pgno))
    if pgno != 1:
        return cipher.encrypt(plaintext)
    # On disk, page 1 is: [0:8] X | [8:16] first 8 bytes of the ciphertext | [16:24] clear header bytes | rest.
    ct = cipher.encrypt(plaintext[16:])
    return codec.x() + ct[:8] + plaintext[16:24] + ct[8:]


def fake_page1(key=KEY):
    """A 4096-byte page 1 as discover_account_targets expects it, for the given key."""
    return encrypt_page(wd.Codec(raw_key=key), 1, page1_plaintext())


def text_content(text):
    """content of a text message: {1: {1: 0, 2: "<text>"}}."""
    raw = text.encode("utf-8")

    def varint(n):
        out = b""
        while True:
            byte = n & 0x7F
            n >>= 7
            out += bytes([byte | (0x80 if n else 0)])
            if not n:
                return out

    item = b"\x08\x00\x12" + varint(len(raw)) + raw
    return b"\x0a" + varint(len(item)) + item


def encrypt_database(plaintext_path, codec, out_path):
    """Encrypt a plain SQLite file page by page and write it to out_path.

    Page 1 gets the header bytes the client uses (a WAL-mode file: write and read version 2),
    because discover_account_targets accepts nothing else.
    """
    with open(plaintext_path, "rb") as f:
        raw = bytearray(f.read())
    if len(raw) % PAGE_SIZE:
        raise ValueError("test database is not a whole number of pages")
    raw[16:24] = PAGE1_HEADER
    with open(out_path, "wb") as f:
        for index in range(len(raw) // PAGE_SIZE):
            pgno = index + 1
            f.write(encrypt_page(codec, pgno, bytes(raw[index * PAGE_SIZE:(index + 1) * PAGE_SIZE])))


def database_plans(account_id):
    """The four databases as lists of (sql, parameters): three text messages, one room, two users, one file."""
    single_chat = "S:%d_%s" % (PEER_ID, account_id)
    return {
        "message.db": [
            ("CREATE TABLE message_table(%s)" % MESSAGE_COLUMNS, ()),
            ("CREATE TABLE message_small_table(%s)" % MESSAGE_COLUMNS, ()),
            (_MESSAGE_INSERT % "message_table", (1, 700001, 1, PEER_ID, single_chat, 1700000000, text_content("first synthetic message"))),
            (_MESSAGE_INSERT % "message_table", (2, 700002, 2, int(account_id), single_chat, 1700000060, text_content("second synthetic message"))),
            (_MESSAGE_INSERT % "message_table", (3, 700003, 3, PEER_ID, ROOM_ID, 1700000120, text_content("third synthetic message"))),
            (_MESSAGE_INSERT % "message_small_table", (9001, 700009, 1, PEER_ID, ROOM_ID, 1700000300, text_content("small synthetic message"))),
        ],
        "session.db": [
            ("CREATE TABLE conversation_table(id TEXT PRIMARY KEY, con_numeric_id INTEGER, name TEXT, roomname_remark TEXT, create_time INTEGER, last_message_time INTEGER)", ()),
            ("CREATE TABLE conversation_user_table(conversation_id TEXT, user_id INTEGER, nick_name TEXT, is_admin INTEGER, join_time INTEGER)", ()),
            ("INSERT INTO conversation_table VALUES (?, 555, 'synthetic room', '', 1600000000, 1700000120)", (ROOM_ID,)),
            ("INSERT INTO conversation_table VALUES (?, 0, '', '', 1600000000, 1700000060)", (single_chat,)),
            ("INSERT INTO conversation_user_table VALUES (?, ?, 'example member', 0, 1600000000)", (ROOM_ID, PEER_ID)),
            ("INSERT INTO conversation_user_table VALUES (?, ?, '', 1, 1600000000)", (ROOM_ID, int(account_id))),
        ],
        "user.db": [
            ("CREATE TABLE user_table(id INTEGER PRIMARY KEY, name TEXT, real_name TEXT, english_name TEXT, account TEXT, position TEXT, corp_id INTEGER, external_corp_name TEXT)", ()),
            ("INSERT INTO user_table VALUES (?, 'example user', '', '', 'example_account', '', 1, '')", (PEER_ID,)),
            ("INSERT INTO user_table VALUES (?, 'synthetic self', '', '', '', '', 1, '')", (int(account_id),)),
        ],
        "file.db": [
            ("CREATE TABLE file_table4(message_id INTEGER, name TEXT, size INTEGER, md5 TEXT)", ()),
            ("INSERT INTO file_table4 VALUES (3, 'example.pdf', 1234, '00000000000000000000000000000000')", ()),
        ],
    }


def write_fake_databases(data_dir, key=KEY, account_id=ACCOUNT_ID):
    """Write the four encrypted databases into data_dir (its parent holds the plain copies while building)."""
    codec = wd.Codec(raw_key=key)
    scratch = data_dir + ".plain"
    os.makedirs(scratch, exist_ok=True)
    for name, statements in database_plans(account_id).items():
        plain = os.path.join(scratch, name)
        con = sqlite3.connect(plain)
        try:
            con.execute("PRAGMA page_size=%d" % PAGE_SIZE)
            for sql, params in statements:
                con.execute(sql, params)
            con.commit()
        finally:
            con.close()
        encrypt_database(plain, codec, os.path.join(data_dir, name))
    return data_dir


def write_fake_account(data_root, account_id=ACCOUNT_ID, key=KEY, with_databases=True):
    """Create <data_root>/<account_id>/Data. With databases: message, session, user and file.
    Without: only a message.db whose single page is a valid page 1. Nothing comes from a real client."""
    data_dir = os.path.join(data_root, account_id, "Data")
    os.makedirs(data_dir, exist_ok=True)
    if with_databases:
        return write_fake_databases(data_dir, key=key, account_id=account_id)
    with open(os.path.join(data_dir, "message.db"), "wb") as f:
        f.write(fake_page1(key))
    return data_dir
