#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
sync.py —— 归档定时同步（计划任务入口，每分钟一次）。

职责：
1. 读采集器的配置文件（--config）：转交目录、归档目录、端口、本机凭据都在那一份里。
2. 单实例文件锁（归档目录下 sync.lock）防重叠。
3. 把转交目录里的实时记录（按递增序号 + 文件偏移水位）入库；序号倒退时明说，不悄悄丢单。
4. 同步转交目录里的 me.json 与 health.json。
5. 采集器在线时（GET /api/state 里 host.connected 为真）：按周期拉取纯本地通讯录与会话名称快照入库；
   backfill.enabled 为 true 时再按限速推进一小批历史回填（默认关闭）。
6. 全程短事务、及时关闭 SQLite 连接；日志不含正文、人名、密钥。
"""
import argparse
import glob
import json
import logging
import os
import sys
import time
from logging.handlers import RotatingFileHandler

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, SCRIPT_DIR)

import archive_db  # noqa: E402  按模块引用调用，这样权限函数与请求函数都能被测试替换
import backfill  # noqa: E402
from archive_db import (  # noqa: E402
    SingleInstanceLock,
    get_sync_state,
    log_run,
    now_iso,
    open_db_rw,
    refresh_conversation_counts,
    set_sync_state,
    update_health,
    upsert_conversation,
    upsert_me,
    upsert_message,
    upsert_person,
)

LOG_NAME = "qmx_sync"
STATE_GRACE_SEC = 600   # 心跳超过这么久没有更新，就算采集器没在跑


def setup_logger(log_path, verbose=False):
    """归档目录下 logs/sync.log，轮转 5 MB × 3。同一进程里再调一次时先关掉旧句柄。"""
    logger = logging.getLogger(LOG_NAME)
    logger.setLevel(logging.INFO)
    logger.propagate = False
    for old in list(logger.handlers):
        logger.removeHandler(old)
        old.close()
    try:
        os.makedirs(os.path.dirname(os.path.abspath(log_path)), exist_ok=True)
        fh = RotatingFileHandler(log_path, maxBytes=5 * 1024 * 1024, backupCount=3, encoding="utf-8")
        fh.setFormatter(logging.Formatter("%(asctime)s [%(levelname)s] %(message)s", datefmt="%Y-%m-%d %H:%M:%S"))
        logger.addHandler(fh)
    except OSError:
        pass
    return logger


def _tap_sequence(tap_dir):
    """转交目录当前记到的序号（seq.json）；没有或读不出时返回 None。"""
    try:
        with open(os.path.join(tap_dir, "seq.json"), "r", encoding="utf-8") as f:
            value = int(json.load(f).get("seq") or 0)
        return value if value > 0 else None
    except Exception:
        return None


def ingest_tap_dir(con, tap_dir, logger=None):
    """增量消费 tap/tap-*.jsonl、tap/me.json、tap/health.json。"""
    res = {
        "files_scanned": 0,
        "lines_read": 0,
        "parse_errors": 0,
        "inserted": 0,
        "updated": 0,
        "skipped": 0,
        "last_seq": 0,
        "tap_health_status": "missing",
        "tap_health_age_sec": -1,
        "seq_reset": False,
        "seq_from": 0,
        "seq_to": 0,
    }
    if not os.path.isdir(tap_dir):
        return res

    # 1) me.json
    me_path = os.path.join(tap_dir, "me.json")
    my_uid = ""
    if os.path.isfile(me_path):
        try:
            with open(me_path, "r", encoding="utf-8") as f:
                me_data = json.load(f)
            my_uid = str(me_data.get("userId") or "")
            ver = me_data.get("versions") or {}
            if my_uid:
                with con:
                    upsert_me(con, my_uid, app_version=ver.get("app", ""), electron_version=ver.get("electron", ""))
        except Exception:
            pass
    if not my_uid:
        row = con.execute("SELECT user_id FROM me LIMIT 1").fetchone()
        if row:
            my_uid = row["user_id"]

    # 2) health.json
    hp = os.path.join(tap_dir, "health.json")
    if os.path.isfile(hp):
        try:
            with open(hp, "r", encoding="utf-8") as f:
                hd = json.load(f)
            ts_ms = int(hd.get("ts") or 0)
            age_sec = max(0, int((time.time() * 1000 - ts_ms) / 1000)) if ts_ms else -1
            status = "ok" if (age_sec >= 0 and age_sec <= STATE_GRACE_SEC and hd.get("connected")) else ("stale" if age_sec > STATE_GRACE_SEC else "disconnected")
            res["tap_health_status"] = status
            res["tap_health_age_sec"] = age_sec
            with con:
                update_health(
                    con,
                    "tap",
                    status,
                    heartbeat_at=str(hd.get("iso") or ""),
                    detail={
                        "pid": hd.get("pid"),
                        "connected": bool(hd.get("connected")),
                        "seq": hd.get("seq", 0),
                        "written": hd.get("written", 0),
                        "dropped": hd.get("dropped", 0),
                        "errors": hd.get("errors", 0),
                        "age_sec": age_sec,
                    },
                )
        except Exception:
            res["tap_health_status"] = "parse_error"

    # 3) tap-*.jsonl 增量入库
    cursor = get_sync_state(con, "tap_cursor", {"last_seq": 0, "files": {}}) or {"last_seq": 0, "files": {}}
    last_seq = int(cursor.get("last_seq") or 0)
    file_offsets = cursor.get("files") if isinstance(cursor.get("files"), dict) else {}

    # 转交目录按序号发记录，归档库记着收到的最后一个序号。两边对不上（转交目录重建过、序号从头再来）时，
    # 以前是把新记录全部当成旧的静默跳过；现在明说，并跟着新的序号走。
    tap_seq = _tap_sequence(tap_dir)
    if tap_seq is not None and tap_seq < last_seq:
        if logger:
            logger.warning("tap sequence moved backwards: the archive has %d, the tap is at %d; following the tap", last_seq, tap_seq)
        res["seq_reset"] = True
        res["seq_from"] = last_seq
        res["seq_to"] = tap_seq
        last_seq = tap_seq

    files = sorted(glob.glob(os.path.join(tap_dir, "tap-*.jsonl")))
    for fp in files:
        fname = os.path.basename(fp)
        try:
            fsize = os.path.getsize(fp)
        except OSError:
            continue
        prev_off = int(file_offsets.get(fname, 0))
        if prev_off > fsize:
            prev_off = 0  # 文件被轮转/重建，从头扫描并靠 message_uid 去重
        if prev_off == fsize:
            continue

        res["files_scanned"] += 1
        batch = []
        new_off = prev_off
        try:
            with open(fp, "rb") as f:
                f.seek(prev_off)
                while True:
                    line_bytes = f.readline()
                    if not line_bytes:
                        break
                    # 若末行尚未写完整换行，等待下次同步再读
                    if not line_bytes.endswith(b"\n"):
                        break
                    new_off = f.tell()
                    line = line_bytes.decode("utf-8", errors="replace").strip()
                    if not line:
                        continue
                    res["lines_read"] += 1
                    try:
                        entry = json.loads(line)
                    except json.JSONDecodeError:
                        res["parse_errors"] += 1
                        continue
                    seq = int(entry.get("seq") or 0)
                    if seq > 0 and seq <= last_seq:
                        res["skipped"] += 1
                        continue
                    batch.append((seq, entry))
                    if len(batch) >= 200:
                        last_seq = _flush_tap_batch(con, batch, my_uid, last_seq, res)
                        batch.clear()
            if batch:
                last_seq = _flush_tap_batch(con, batch, my_uid, last_seq, res)
                batch.clear()
        except OSError:
            continue

        file_offsets[fname] = new_off

    # 仅保留存在的 tap 文件偏移，避免 sync_state 无限增长
    existing_names = {os.path.basename(fp) for fp in files}
    file_offsets = {k: v for k, v in file_offsets.items() if k in existing_names}

    res["last_seq"] = last_seq
    with con:
        set_sync_state(con, "tap_cursor", {"last_seq": last_seq, "files": file_offsets})
        if res["inserted"] or res["updated"]:
            refresh_conversation_counts(con)

    if logger:
        logger.info(
            "tap ingest: files=%d lines=%d ins=%d upd=%d skip=%d err=%d seq=%d health=%s(%ds)%s",
            res["files_scanned"], res["lines_read"], res["inserted"], res["updated"],
            res["skipped"], res["parse_errors"], last_seq, res["tap_health_status"], res["tap_health_age_sec"],
            " sequence_reset" if res["seq_reset"] else "",
        )
    return res


def _flush_tap_batch(con, batch, my_uid, last_seq, res):
    with con:
        for seq, entry in batch:
            rec = {
                "message_uid": str(entry.get("messageUId") or "").strip(),
                "conversation_id": str(entry.get("targetId") or "").strip(),
                "conversation_type": int(entry.get("conversationType") or 0),
                "sender_id": str(entry.get("senderUserId") or "").strip(),
                "sender_name": str(entry.get("senderName") or "").strip(),
                "sent_time_ms": int(entry.get("sentTime") or 0),
                "is_self": bool(entry.get("isSelf")),
                "object_name": str(entry.get("objectName") or "").strip(),
                "text": str(entry.get("text") or ""),
                "quote_text": str(entry.get("quoteText") or ""),
                "at_me": bool(entry.get("atMe")),
                "at_all": bool(entry.get("atAll")),
                "is_doc": bool(entry.get("isDoc")),
                "source_channel": str(entry.get("channel") or "engine"),
                "extra": entry.get("extra") if isinstance(entry.get("extra"), dict) else {},
            }
            uid = str(entry.get("myUserId") or my_uid or "")
            out = upsert_message(con, rec, my_user_id=uid)
            res[out] += 1
            if seq > last_seq:
                last_seq = seq
    return last_seq


def sync_local_metadata(con, api_base, force=False, logger=None):
    """按周期拉取纯本地通讯录（不含手机号）与会话名称快照。读不到时记下原因，不当作空结果。"""
    meta_state = get_sync_state(con, "meta_sync", {}) or {}
    last_ts = float(meta_state.get("last_ts") or 0)
    if not force and (time.time() - last_ts) < 6 * 3600:
        return {"skipped": True, "reason": "within_6h_interval"}

    out = {"contacts_synced": 0, "conversations_synced": 0, "named_conversations": 0, "conv_sources": [], "errors": []}

    # 1) 纯本地通讯录
    try:
        cdata = backfill.http_get_json(f"{api_base.rstrip('/')}/api/archive/contacts-local", timeout=35.0)
        if not isinstance(cdata, dict):
            raise ValueError()
        if cdata.get("ok") is False:
            out["errors"].append("contacts:unavailable")
        users = cdata.get("users") or []
        if users:
            with con:
                for u in users:
                    upsert_person(
                        con,
                        u.get("userId"),
                        name=u.get("name", ""),
                        dept_name=u.get("deptName", ""),
                        dept_short=u.get("deptShort", ""),
                        position=u.get("position", ""),
                        source="local_contacts",
                    )
            out["contacts_synced"] = len(users)
    except Exception as e:
        out["errors"].append(f"contacts:{type(e).__name__}")

    # 2) 纯本地会话名称快照
    try:
        sdata = backfill.http_get_json(f"{api_base.rstrip('/')}/api/archive/conversations", timeout=35.0)
        if not isinstance(sdata, dict):
            raise ValueError()
        convs = sdata.get("convs") or []
        out["conv_sources"] = sdata.get("sources") or []
        if convs:
            with con:
                for c in convs:
                    lt = int(c.get("lastMessageTime") or 0)
                    lt_sec = lt // 1000 if lt > 10**12 else lt
                    nm = str(c.get("name") or "").strip()
                    upsert_conversation(
                        con,
                        c.get("targetId"),
                        conversation_type=c.get("conversationType") or 0,
                        name=nm,
                        name_source="snapshot" if nm else "",
                        member_count=c.get("memberCount") or 0,
                        msg_time=lt_sec,
                    )
                refresh_conversation_counts(con)
            out["conversations_synced"] = len(convs)
            out["named_conversations"] = int(sdata.get("namedCount") or 0)
    except Exception as e:
        out["errors"].append(f"conversations:{type(e).__name__}")

    if out["contacts_synced"] or out["conversations_synced"]:
        with con:
            set_sync_state(con, "meta_sync", {"last_ts": time.time(), "last_iso": now_iso(), **out})
    if logger:
        logger.info(
            "meta sync: contacts=%d convs=%d named=%d sources=%s errors=%s",
            out["contacts_synced"], out["conversations_synced"], out["named_conversations"],
            ",".join(out["conv_sources"]), ",".join(out["errors"]),
        )
    return out


def run_sync(config_path=backfill.DEFAULT_CONFIG_PATH, skip_backfill=False, force_meta=False, verbose=False, logger=None):
    """跑一次同步。配置读不出来时返回 config_error（归档目录未知，没处可写日志）。"""
    try:
        cfg = backfill.load_config(config_path)
    except Exception as e:
        logging.getLogger(LOG_NAME).error("the collector config could not be read (%s); nothing was synced", type(e).__name__)
        return {"status": "config_error"}

    db_path = cfg["dbPath"]
    tap_dir = cfg["tapDir"]
    api_base = cfg["apiBase"]
    backfill_cfg = cfg["backfill"]
    # 之后的每个请求都只认这个来源、只带这个凭据
    backfill.configure_service(cfg["port"], cfg["token"])
    if logger is None:
        logger = setup_logger(os.path.join(cfg["archiveDir"], "logs", "sync.log"), verbose=verbose)

    lock_path = os.path.join(os.path.dirname(os.path.abspath(db_path)), "sync.lock")
    lock = SingleInstanceLock(lock_path)
    if not lock.acquire():
        logger.info("another sync instance is running, skipped")
        return {"status": "locked_skip"}

    started_at = now_iso()
    t0 = time.time()
    try:
        # 归档目录收到本人独占；失败会抛错，这一轮不同步
        archive_db.restrict_dir_acl(os.path.dirname(os.path.abspath(db_path)))
        con = open_db_rw(db_path)
        try:
            tap_res = ingest_tap_dir(con, tap_dir, logger=logger)

            # 只读看一眼采集器在不在：/api/state 只有 host、handshake 和 archiveTap
            sidecar_online = False
            agent_connected = False
            sidecar_detail = {}
            try:
                st = backfill.http_get_json(f"{api_base.rstrip('/')}/api/state", timeout=5.0)
                sidecar_online = True
                host = st.get("host") or {}
                agent_connected = bool(host.get("connected"))
                sidecar_detail = {
                    "connected": agent_connected,
                    "handshake": (st.get("handshake") or {}).get("status", ""),
                }
                if host.get("myUserId"):
                    ver = host.get("versions") or {}
                    with con:
                        upsert_me(con, host["myUserId"], app_version=ver.get("app", ""), electron_version=ver.get("electron", ""))
            except Exception as e:
                sidecar_detail = {"online": False, "err": type(e).__name__}

            with con:
                update_health(
                    con,
                    "sidecar",
                    "ok" if agent_connected else ("no_agent" if sidecar_online else "offline"),
                    detail=sidecar_detail,
                )

            meta_res = {"skipped": True}
            if agent_connected:
                meta_res = sync_local_metadata(con, api_base, force=force_meta, logger=logger)

            with con:
                log_run(
                    con,
                    "sync",
                    started_at,
                    status="ok",
                    inserted=tap_res["inserted"],
                    updated=tap_res["updated"],
                    skipped=tap_res["skipped"],
                    detail={
                        "tap_lines": tap_res["lines_read"],
                        "tap_health": tap_res["tap_health_status"],
                        "tap_sequence_reset": tap_res["seq_reset"],
                        "agent_connected": agent_connected,
                        "contacts_synced": meta_res.get("contacts_synced", 0),
                        "conversations_synced": meta_res.get("conversations_synced", 0),
                        "elapsed_sec": round(time.time() - t0, 2),
                    },
                )
                update_health(
                    con,
                    "sync",
                    "ok",
                    detail={
                        "elapsed_sec": round(time.time() - t0, 2),
                        "agent_connected": agent_connected,
                        "tap_inserted": tap_res["inserted"],
                    },
                )
        finally:
            con.close()

        # 回填步骤独立开短连接（避免长连接占用 WAL）；默认关着，开了也按配置限速
        bf_res = {"skipped": True}
        if agent_connected and not skip_backfill:
            bf_res = backfill.run_auto_backfill(db_path=db_path, cfg=backfill_cfg, api_base=api_base)
            logger.info("auto backfill: status=%s pages=%s ins=%s upd=%s", bf_res.get("status"), bf_res.get("pages_fetched", 0),
                        bf_res.get("inserted", 0), bf_res.get("updated", 0))

        summary = {
            "status": "ok",
            "elapsed_sec": round(time.time() - t0, 2),
            "tap": tap_res,
            "sidecar": sidecar_detail,
            "meta": meta_res,
            "backfill": bf_res,
        }
        return summary
    finally:
        lock.release()


def _print(text):
    # pythonw 下没有 stdout：不打印，也不报错
    if sys.stdout is not None:
        sys.stdout.write(text + "\n")


def main():
    ap = argparse.ArgumentParser(description="归档定时同步（读采集器配置）")
    ap.add_argument("--config", default=backfill.DEFAULT_CONFIG_PATH, help="采集器的配置文件")
    ap.add_argument("--no-backfill", action="store_true", help="本次仅同步转交记录与元数据，不执行历史回填")
    ap.add_argument("--force-meta", action="store_true", help="强制刷新本地通讯录与会话名称快照")
    ap.add_argument("--verbose", action="store_true")
    args = ap.parse_args()

    try:
        res = run_sync(config_path=args.config, skip_backfill=args.no_backfill, force_meta=args.force_meta, verbose=args.verbose)
    except Exception as e:
        logging.getLogger(LOG_NAME).error("the sync stopped (%s)", type(e).__name__)
        return 1
    if args.verbose:
        _print(json.dumps(res, ensure_ascii=False, indent=2))
    return 0 if res.get("status") != "config_error" else 1


if __name__ == "__main__":
    sys.exit(main())
