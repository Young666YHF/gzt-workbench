#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
backfill.py —— 归档库的历史回填模块；也是归档脚本读采集器配置、调用采集器本机服务的地方。

- 回填只调用只读接口 GET /api/archive/history-page，每页最多 20 条，按配置限速。
- 默认关闭：采集器配置文件里 backfill.enabled 为 true 才会跑。节奏取本文件的默认值：
  每天 200 页、每轮最多 10 页、每轮之间至少 900 秒、轮转开着。
- 本机凭据只发给本机服务这一个来源（http://127.0.0.1:<port>），不跟随重定向。
- 日志与输出不含正文、人名、手机号、凭据。
"""
import argparse
import datetime
import json
import logging
import os
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
COLLECTOR_DIR = os.path.dirname(SCRIPT_DIR)
sys.path.insert(0, SCRIPT_DIR)

from archive_db import (  # noqa: E402
    DEFAULT_DB_PATH,
    DB_FILE_NAME,
    get_sync_state,
    log_run,
    now_iso,
    open_db_rw,
    refresh_conversation_counts,
    set_sync_state,
    update_health,
    upsert_message,
)

LOG = logging.getLogger("qmx_archive")

DEFAULT_CONFIG_PATH = os.path.join(COLLECTOR_DIR, "config.json")
TOKEN_RE = re.compile(r"^[A-Za-z0-9_-]{43}$")

DEFAULT_CFG = {
    "enabled": False,            # 只有配置里明确写 true 才回填
    "paused": False,
    "pageDelaySec": 2.0,
    "cooldownSec": 900,
    "maxPagesPerDay": 200,
    "maxPagesPerRun": 10,
    "pageSize": 20,
    "includeConversations": [],
    "excludeConversations": [],
    "maxConversationsPerRun": 3,
    "maxPagesPerConversationPerRun": 0,
}


# ---------------------------------------------------------------- 配置
def load_config(config_path=DEFAULT_CONFIG_PATH):
    """
    读采集器的配置文件（provision.js 写的那一份）。
    返回 tapDir、archiveDir、dbPath、port、apiBase、token 和 backfill 设置；都校验过，不对就抛 ValueError。
    配置里的相对路径相对于采集器目录。
    """
    with open(config_path, "r", encoding="utf-8-sig") as f:
        raw = json.load(f)
    if not isinstance(raw, dict):
        raise ValueError("the config is not a JSON object")

    def path_of(key):
        value = str(raw.get(key) or "").strip()
        if not value:
            raise ValueError("the config has no %s" % key)
        if not os.path.isabs(value):
            value = os.path.join(COLLECTOR_DIR, value)
        return os.path.normpath(value)

    port = raw.get("port")
    if isinstance(port, bool) or not isinstance(port, int) or not 1 <= port <= 65535:
        raise ValueError("the config has no usable port")
    token = raw.get("token")
    if not isinstance(token, str) or not TOKEN_RE.match(token):
        raise ValueError("the config has no usable token")

    backfill = dict(DEFAULT_CFG)
    given = raw.get("backfill")
    if isinstance(given, dict):
        backfill.update(given)
    # 开关只认真正的 true：1、"true" 这些都不算
    backfill["enabled"] = bool(isinstance(given, dict) and given.get("enabled") is True)
    archive_dir = path_of("archiveDir")
    return {
        "tapDir": path_of("tapDir"),
        "archiveDir": archive_dir,
        "dbPath": os.path.join(archive_dir, DB_FILE_NAME),
        "port": port,
        "apiBase": "http://127.0.0.1:%d" % port,
        "token": token,
        "backfill": backfill,
    }


# ---------------------------------------------------------------- 本机服务
_SERVICE = {"origin": None, "token": ""}


def configure_service(port, token):
    """告诉 http_get_json 本机服务在哪里、凭据是什么。port 或 token 不可用时，请求不带凭据。"""
    try:
        valid_port = isinstance(port, int) and not isinstance(port, bool) and 1 <= port <= 65535
    except Exception:
        valid_port = False
    _SERVICE["origin"] = "http://127.0.0.1:%d" % port if valid_port else None
    _SERVICE["token"] = token if isinstance(token, str) and TOKEN_RE.match(token) else ""


def _auth_headers(url):
    """凭据只给本机服务这一个来源；别的来源、别的端口、别的协议一律不带。"""
    origin = _SERVICE["origin"]
    if not origin or not _SERVICE["token"]:
        return {}
    try:
        parts = urllib.parse.urlsplit(url)
    except Exception:
        return {}
    if parts.scheme != "http" or parts.netloc != origin.split("://", 1)[1]:
        return {}
    return {"Authorization": "Bearer " + _SERVICE["token"]}


def http_get_json(url, timeout=30.0):
    req = urllib.request.Request(url, method="GET")
    # urllib 会把普通 headers 复制到跨源重定向；unredirected header 只在首次精确来源请求发送。
    for name, value in _auth_headers(url).items():
        req.add_unredirected_header(name, value)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read().decode("utf-8", errors="replace")
    except Exception as e:
        LOG.warning("request to the local service failed (%s)", type(e).__name__)
        raise
    return json.loads(raw)


# ---------------------------------------------------------------- 回填
def _today_str():
    return datetime.datetime.now().strftime("%Y-%m-%d")


def _normalize_history_item(m):
    extra = {}
    if m.get("fileName"):
        extra["fileName"] = str(m["fileName"])
    if m.get("docName"):
        extra["docName"] = str(m["docName"])
    if m.get("docId"):
        extra["docId"] = str(m["docId"])
    if m.get("isOffLine"):
        extra["isOffLine"] = True
    return {
        "message_uid": str(m.get("messageUId") or "").strip(),
        "conversation_id": str(m.get("targetId") or "").strip(),
        "conversation_type": int(m.get("conversationType") or 0),
        "sender_id": str(m.get("senderUserId") or "").strip(),
        "sender_name": str(m.get("senderName") or "").strip(),
        "sent_time_ms": int(m.get("sentTime") or 0),
        "is_self": bool(m.get("isSelf")),
        "object_name": str(m.get("objectName") or "").strip(),
        "text": str(m.get("text") or ""),
        "quote_text": str(m.get("quoteText") or ""),
        "at_me": bool(m.get("atMe")),
        "at_all": bool(m.get("atAll")),
        "is_doc": bool(m.get("isDoc")),
        "source_channel": "backfill",
        "extra": extra,
    }


def backfill_conversation(con, conv_id, conv_type, max_pages, page_delay_sec=2.0, page_size=20, api_base="", my_user_id="", reset_cursor=False):
    cursors = get_sync_state(con, "backfill_cursors", {}) or {}
    daily = get_sync_state(con, "backfill_daily", {"date": _today_str(), "pages": 0}) or {"date": _today_str(), "pages": 0}
    if daily.get("date") != _today_str():
        daily = {"date": _today_str(), "pages": 0}

    cur = cursors.get(conv_id)
    if reset_cursor or not isinstance(cur, dict):
        cur = {
            "conversation_type": int(conv_type),
            "oldest_time": 0,
            "pages_fetched": 0,
            "messages_seen": 0,
            "exhausted": False,
            "last_run_at": "",
        }
    else:
        cur["conversation_type"] = int(conv_type or cur.get("conversation_type") or 1)

    res = {
        "conversation_id": conv_id,
        "conversation_type": cur["conversation_type"],
        "pages_fetched": 0,
        "inserted": 0,
        "updated": 0,
        "skipped": 0,
        "exhausted": bool(cur.get("exhausted")),
        "start_cursor_ms": cur.get("oldest_time", 0),
        "end_cursor_ms": cur.get("oldest_time", 0),
        "error": "",
    }
    if cur.get("exhausted"):
        return res

    page_size = min(20, max(1, int(page_size)))
    for pg in range(max_pages):
        if pg > 0 and page_delay_sec > 0:
            time.sleep(page_delay_sec)
        qs = urllib.parse.urlencode({
            "conversationType": cur["conversation_type"],
            "targetId": conv_id,
            "timestamp": cur.get("oldest_time", 0),
            "count": page_size,
        })
        url = f"{api_base.rstrip('/')}/api/archive/history-page?{qs}"
        try:
            data = http_get_json(url, timeout=35.0)
        except Exception as e:
            res["error"] = f"http_err: {type(e).__name__}"
            break

        if not data or not data.get("ok"):
            res["error"] = str((data or {}).get("error") or "page_failed")[:120]
            break

        msgs = data.get("messages") or []
        oldest = int(data.get("oldestTime") or 0)
        has_more = bool(data.get("hasMore"))

        p_ins = p_upd = p_skp = 0
        with con:
            for m in msgs:
                rec = _normalize_history_item(m)
                r = upsert_message(con, rec, my_user_id=my_user_id)
                if r == "inserted":
                    p_ins += 1
                elif r == "updated":
                    p_upd += 1
                else:
                    p_skp += 1

            prev_ts = int(cur.get("oldest_time") or 0)
            if oldest > 0 and (prev_ts == 0 or oldest < prev_ts):
                cur["oldest_time"] = oldest
            else:
                has_more = False

            cur["pages_fetched"] = int(cur.get("pages_fetched", 0)) + 1
            cur["messages_seen"] = int(cur.get("messages_seen", 0)) + len(msgs)
            cur["last_run_at"] = now_iso()
            if not has_more or len(msgs) == 0:
                cur["exhausted"] = True

            cursors[conv_id] = cur
            daily["pages"] = int(daily.get("pages", 0)) + 1
            set_sync_state(con, "backfill_cursors", cursors)
            set_sync_state(con, "backfill_daily", daily)

        res["pages_fetched"] += 1
        res["inserted"] += p_ins
        res["updated"] += p_upd
        res["skipped"] += p_skp
        res["end_cursor_ms"] = cur["oldest_time"]
        res["exhausted"] = bool(cur["exhausted"])

        if cur["exhausted"]:
            break

    return res


def run_auto_backfill(db_path=DEFAULT_DB_PATH, cfg=None, api_base=""):
    """按配置跑一轮受控的增量回填。cfg 是配置文件里 backfill 那一段（dict）。"""
    cfg = cfg if isinstance(cfg, dict) else dict(DEFAULT_CFG)
    if cfg.get("enabled") is not True or cfg.get("paused"):
        return {"status": "paused_or_disabled", "pages_fetched": 0, "inserted": 0, "updated": 0}

    started_at = now_iso()
    con = open_db_rw(db_path)
    try:
        cooldown_sec = max(0, int(cfg.get("cooldownSec", 900)))
        last_bf = get_sync_state(con, "backfill_last_run", {}) or {}
        last_ts = float(last_bf.get("ts") or 0)
        if cooldown_sec > 0 and (time.time() - last_ts) < cooldown_sec:
            return {"status": "cooldown_skip", "pages_fetched": 0, "inserted": 0, "updated": 0}

        me_row = con.execute("SELECT user_id FROM me LIMIT 1").fetchone()
        my_uid = me_row["user_id"] if me_row else ""

        daily = get_sync_state(con, "backfill_daily", {"date": _today_str(), "pages": 0}) or {"date": _today_str(), "pages": 0}
        if daily.get("date") != _today_str():
            daily = {"date": _today_str(), "pages": 0}

        daily_budget = max(0, int(cfg.get("maxPagesPerDay", 200)) - int(daily.get("pages", 0)))
        run_budget = min(daily_budget, max(0, int(cfg.get("maxPagesPerRun", 10))))
        if run_budget <= 0:
            update_health(con, "backfill", "budget_reached", detail={"daily_pages": daily.get("pages", 0)})
            con.commit()
            return {"status": "daily_budget_reached", "daily_pages": daily.get("pages", 0), "pages_fetched": 0}

        cursors = get_sync_state(con, "backfill_cursors", {}) or {}
        include_list = [str(x) for x in (cfg.get("includeConversations") or []) if x]
        exclude_set = set(str(x) for x in (cfg.get("excludeConversations") or []) if x)

        # 还没到底的会话；配置了 includeConversations 就只跑这些，否则按最近活跃排
        if include_list:
            rows = []
            for cid in include_list:
                r = con.execute("SELECT conversation_id, conversation_type FROM conversations WHERE conversation_id = ?", (cid,)).fetchone()
                if r:
                    rows.append((r["conversation_id"], r["conversation_type"]))
        else:
            rows = [
                (r["conversation_id"], r["conversation_type"])
                for r in con.execute(
                    "SELECT conversation_id, conversation_type FROM conversations WHERE conversation_type IN (1, 3) ORDER BY last_message_time DESC"
                ).fetchall()
            ]

        candidates = []
        for cid, ctype in rows:
            if cid in exclude_set:
                continue
            cstate = cursors.get(cid)
            if isinstance(cstate, dict) and cstate.get("exhausted"):
                continue
            candidates.append((cid, ctype or 1))

        max_convs = max(1, int(cfg.get("maxConversationsPerRun", 3)))
        per_conv = max(0, int(cfg.get("maxPagesPerConversationPerRun") or 0))
        # 轮转起点：每一轮从上一轮停下的位置接着选，所有没到底的会话都轮得到。不轮转的话，
        # 最近活跃的几个忙群会把页数用完，其余会话一直排不上。
        offset = int(get_sync_state(con, "backfill_offset", 0) or 0)
        if candidates:
            offset %= len(candidates)
        ordered = candidates[offset:] + candidates[:offset]
        selected = ordered[:max_convs]
        total_pages = total_ins = total_upd = total_skp = 0
        conv_results = []
        delay = float(cfg.get("pageDelaySec", 2.0))
        page_size = int(cfg.get("pageSize", 20))

        for cid, ctype in selected:
            if run_budget <= 0:
                break
            if conv_results and delay > 0:
                time.sleep(delay)   # 换会话时也隔一下，两次请求不贴在一起
            r = backfill_conversation(
                con,
                cid,
                ctype,
                max_pages=min(run_budget, per_conv) if per_conv else run_budget,
                page_delay_sec=delay,
                page_size=page_size,
                api_base=api_base,
                my_user_id=my_uid,
            )
            conv_results.append(r)
            total_pages += r["pages_fetched"]
            total_ins += r["inserted"]
            total_upd += r["updated"]
            total_skp += r["skipped"]
            run_budget -= r["pages_fetched"]
            if r.get("error"):
                break

        if total_ins or total_upd:
            with con:
                refresh_conversation_counts(con)

        summary = {
            "status": "ok" if not any(r.get("error") for r in conv_results) else "partial",
            "pages_fetched": total_pages,
            "inserted": total_ins,
            "updated": total_upd,
            "skipped": total_skp,
            "conversations_touched": len(conv_results),
            "results": conv_results,
        }
        with con:
            set_sync_state(con, "backfill_last_run", {"ts": time.time(), "iso": now_iso(), "pages_fetched": total_pages})
            set_sync_state(con, "backfill_offset", (offset + len(conv_results)) % max(1, len(candidates)))
            log_run(con, "backfill", started_at, status=summary["status"], inserted=total_ins, updated=total_upd, skipped=total_skp,
                    detail={"pages_fetched": total_pages, "conversations_touched": len(conv_results)})
            update_health(con, "backfill", summary["status"], detail={"pages_fetched": total_pages, "inserted": total_ins})
        return summary
    finally:
        con.close()


# ---------------------------------------------------------------- 命令行
def _print(text):
    # pythonw 下没有 stdout：不打印，也不报错
    if sys.stdout is not None:
        sys.stdout.write(text + "\n")


def _fail(message):
    if sys.stderr is not None:
        sys.stderr.write(message + "\n")
    LOG.error("%s", message)


def main():
    ap = argparse.ArgumentParser(description="归档库历史回填工具（默认关闭；只读接口；限速）")
    ap.add_argument("--config", default=DEFAULT_CONFIG_PATH, help="采集器的配置文件")
    ap.add_argument("--db", default="", help="归档库路径（默认取配置里 archiveDir 下那一个）")
    ap.add_argument("--conv", default="", help="指定单个会话 ID 受控回填")
    ap.add_argument("--conv-type", type=int, default=0, help="会话类型（1 私聊 / 3 群聊），省略则从库里查")
    ap.add_argument("--max-pages", type=int, default=5, help="单会话本次最多翻页数")
    ap.add_argument("--delay", type=float, default=None, help="页间隔秒数（默认读配置）")
    ap.add_argument("--reset-cursor", action="store_true", help="重置该会话游标，从最新开始翻")
    ap.add_argument("--auto", action="store_true", help="按配置里 backfill 那一段执行一轮受控增量回填")
    ap.add_argument("--status", action="store_true", help="查看回填配置与进度（脱敏）")
    args = ap.parse_args()

    try:
        cfg = load_config(args.config)
    except Exception as e:
        _fail("the collector config could not be read (%s)" % type(e).__name__)
        return 1
    configure_service(cfg["port"], cfg["token"])
    db_path = args.db or cfg["dbPath"]
    settings = cfg["backfill"]

    if args.status:
        con = open_db_rw(db_path)
        try:
            cursors = get_sync_state(con, "backfill_cursors", {}) or {}
            daily = get_sync_state(con, "backfill_daily", {}) or {}
            exhausted = sum(1 for v in cursors.values() if isinstance(v, dict) and v.get("exhausted"))
            total = int(con.execute("SELECT COUNT(*) FROM conversations WHERE conversation_type IN (1, 3)").fetchone()[0])
            depths = [int(v.get("oldest_time") or 0) for v in cursors.values() if isinstance(v, dict) and v.get("oldest_time")]
            _print(json.dumps({
                "config": settings,
                "daily": daily,
                "tracked_conversations": len(cursors),
                "exhausted_conversations": exhausted,
                "conversations_total": total,
                "pending_conversations": max(0, total - exhausted),
                "pages_fetched_total": sum(int(v.get("pages_fetched") or 0) for v in cursors.values() if isinstance(v, dict)),
                "deepest_cursor": (datetime.datetime.fromtimestamp(min(depths) / 1000).strftime("%Y-%m-%d %H:%M") if depths else ""),
            }, ensure_ascii=False, indent=2))
        finally:
            con.close()
        return 0

    if args.conv:
        started_at = now_iso()
        con = open_db_rw(db_path)
        try:
            me_row = con.execute("SELECT user_id FROM me LIMIT 1").fetchone()
            my_uid = me_row["user_id"] if me_row else ""
            ctype = args.conv_type
            if not ctype:
                row = con.execute("SELECT conversation_type FROM conversations WHERE conversation_id = ?", (args.conv,)).fetchone()
                ctype = row["conversation_type"] if row and row["conversation_type"] else 1
            delay = args.delay if args.delay is not None else float(settings.get("pageDelaySec", 2.0))
            r = backfill_conversation(con, args.conv, ctype, max_pages=args.max_pages, page_delay_sec=delay,
                                     page_size=int(settings.get("pageSize", 20)), api_base=cfg["apiBase"], my_user_id=my_uid, reset_cursor=args.reset_cursor)
            with con:
                refresh_conversation_counts(con)
                log_run(con, "backfill", started_at, status="error" if r.get("error") else "ok", inserted=r["inserted"], updated=r["updated"],
                        skipped=r["skipped"], detail={"conv": args.conv, "pages_fetched": r["pages_fetched"], "exhausted": r["exhausted"]})
                update_health(con, "backfill", "error" if r.get("error") else "ok", detail={"pages_fetched": r["pages_fetched"], "inserted": r["inserted"]})
            _print(json.dumps(r, ensure_ascii=False, indent=2))
        finally:
            con.close()
        return 0

    if args.auto:
        res = run_auto_backfill(db_path, settings, cfg["apiBase"])
        _print(json.dumps(res, ensure_ascii=False, indent=2))
        return 0

    if sys.stderr is not None:
        ap.print_help(sys.stderr)
    return 2


if __name__ == "__main__":
    sys.exit(main())
