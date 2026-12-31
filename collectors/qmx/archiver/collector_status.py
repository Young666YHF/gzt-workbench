#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
collector_status.py —— 量子密信采集器与工作台之间的状态文件接口：archive/collector-status.json。

文件格式（单行 JSON，UTF-8 无 BOM）：
  {"schema": 1, "channel": "qmx", "state": "<state>", "reason": "<中文原因或空>",
   "clientVersion": "<点分版本号或空>", "at": "<带时区的本地时间，精确到秒>"}

  state          取值：ok、no_account、unsupported_version、error
  reason         state 为 ok 时为空串；其余为不含正文、人名、账号的一句话
  clientVersion  量子密信客户端文件版本，读不到时为空串
  at             带本地 UTC 偏移的 ISO 8601 时间，精确到秒

原子写入（先写同目录 .tmp 再 os.replace），读端遇空/损坏/缺失返回 None。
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

_SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
_REASONS_PATH = os.path.join(os.path.dirname(_SCRIPT_DIR), "status-reasons.json")

_DEFAULT_REASONS = {
    "ok": "",
    "no_account": "找不到量子密信的本地数据，请先打开并登录量子密信",
    "unsupported_version": "量子密信 {version} 暂不支持采集，本地库格式可能已变化",
    "error": "采集出错，详细信息在本目录的 sync.log 里",
    "error_config": "采集器没有配置好，请重新运行安装脚本",
}


def status_path(archive_dir):
    return os.path.join(archive_dir, STATUS_FILENAME)


def load_reasons(path=_REASONS_PATH):
    reasons = dict(_DEFAULT_REASONS)
    try:
        with open(path, "r", encoding="utf-8") as f:
            raw = json.load(f)
        if isinstance(raw, dict):
            for k, v in raw.items():
                if isinstance(k, str) and isinstance(v, str):
                    reasons[k] = v
    except (OSError, ValueError):
        pass
    return reasons


def reason_for(key, client_version=""):
    table = load_reasons()
    template = table.get(key) or table.get("error") or ""
    ver = str(client_version or "").strip() or "?"
    return template.replace("{version}", ver)


def local_timestamp(now=None):
    stamp = datetime.datetime.now() if now is None else now.astimezone()
    stamp = stamp.astimezone().replace(microsecond=0)
    if stamp.utcoffset() is None:
        stamp = stamp.replace(tzinfo=datetime.timezone.utc)
    return stamp.isoformat()


def build_record(channel, state, reason, client_version="", now=None):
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


def write_status(archive_dir, state, reason="", client_version="", channel="qmx", now=None):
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
    try:
        with open(status_path(archive_dir), "r", encoding="utf-8") as f:
            record = json.load(f)
    except (OSError, ValueError):
        return None
    return record if isinstance(record, dict) else None
