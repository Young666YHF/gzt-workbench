#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
collector_status.py —— 采集器与读取它的程序之间的唯一接口：归档目录里的 collector-status.json。

文件只有这一种形状（一行 JSON，UTF-8 不带 BOM）：
  {"schema": 1, "channel": "wecom", "state": "<state>", "reason": "<给用户看的一句中文，或空>",
   "clientVersion": "<点分版本号，或空>", "at": "<带时区的本地时间，精确到秒>"}

  state          本工具会写的取值：ok、waiting_client、no_account、key_not_found、error
  reason         state 为 ok 时是空串；其余是一句话，里面没有正文、人名、账号
  clientVersion  企业微信客户端的文件版本，读不到时是空串
  at             例：2026-12-24T15:04:05+08:00

写入是原子的：先写同目录下的临时文件，再改名覆盖。读到的人要么看到上一份完整的，要么看到这一份完整的。
读的一方用 read_status()：文件不存在、是空的、不是合法 JSON，都得到 None。
"""
import datetime
import json
import os
import re

STATUS_FILENAME = "collector-status.json"
SCHEMA = 1
KEYS = ("schema", "channel", "state", "reason", "clientVersion", "at")

_STATE_RE = re.compile(r"^[a-z][a-z0-9_]*$")
_VERSION_RE = re.compile(r"^\d+(?:\.\d+)*$")


def status_path(archive_dir):
    return os.path.join(archive_dir, STATUS_FILENAME)


def local_timestamp(now=None):
    """本地时间，带 UTC 偏移，精确到秒。传入的 now 没有时区时按本地时间理解。"""
    stamp = datetime.datetime.now() if now is None else now.astimezone()
    stamp = stamp.astimezone().replace(microsecond=0)
    if stamp.utcoffset() is None:
        stamp = stamp.replace(tzinfo=datetime.timezone.utc)
    return stamp.isoformat()


def build_record(channel, state, reason, client_version, now=None):
    if not isinstance(channel, str) or not channel:
        raise ValueError("channel must be a non-empty string")
    if not isinstance(state, str) or not _STATE_RE.match(state):
        raise ValueError("state must be a lowercase identifier, got %r" % (state,))
    if not isinstance(reason, str):
        raise ValueError("reason must be a string")
    if not isinstance(client_version, str) or (client_version and not _VERSION_RE.match(client_version)):
        raise ValueError("clientVersion must be a dotted version or an empty string, got %r" % (client_version,))
    if state == "ok" and reason:
        raise ValueError("state ok takes an empty reason")
    return {
        "schema": SCHEMA,
        "channel": channel,
        "state": state,
        "reason": reason,
        "clientVersion": client_version,
        "at": local_timestamp(now),
    }


def write_status(archive_dir, channel, state, reason, client_version, now=None):
    """把一次运行的结果写进 <archive_dir>/collector-status.json，目录不存在就建。返回写入的字典。"""
    record = build_record(channel, state, reason, client_version, now)
    text = json.dumps(record, ensure_ascii=False)
    os.makedirs(archive_dir, exist_ok=True)
    path = status_path(archive_dir)
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8", newline="\n") as f:
        f.write(text)
        f.flush()
        os.fsync(f.fileno())
    os.replace(tmp, path)
    return record


def read_status(archive_dir):
    """返回文件里的字典；文件不存在、是空的、不是合法 JSON 时返回 None。"""
    try:
        with open(status_path(archive_dir), encoding="utf-8") as f:
            text = f.read()
        record = json.loads(text)
    except (OSError, ValueError):
        return None
    return record if isinstance(record, dict) else None
