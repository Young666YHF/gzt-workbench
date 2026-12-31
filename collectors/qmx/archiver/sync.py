#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
sync.py —— 量子密信纯本地数据库只读增量归档（计划任务入口）。

工作流程：
1. 获取单实例锁（<archive_dir>/sync.lock）并将归档目录与快照目录收紧为当前用户独占 ACL。
2. 只读扫描量子密信本地数据目录（默认 %APPDATA%\\zdxlz-app），发现当前登录账号的
   RongCloud/<appkey>/<userId>/storage.db（含 -wal）与 im/<userId>/im_v2.db（或旧版 im.db）。
3. 若源库大小和修改时间均未变化（且未指定 --force），直接刷新状态文件与心跳后返回。
4. 将源库复制到受限快照目录后离线解密（遇写入竞态自动重试最多 3 次），只读提取联系人
   （姓名、部门、岗位，不读手机号）、群名与新增/撤回消息，幂等写入 zdxlz_chat_archive.db。
5. 原子写出 collector-status.json 并更新归档库 health/run_log。

红线：不改客户端文件、不启动或关闭客户端、不注入进程、不读进程内存、不联网、日志不含正文人名或账号。
"""
import argparse
import json
import logging
import os
import sys
import time
from logging.handlers import RotatingFileHandler

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
COLLECTOR_DIR = os.path.dirname(SCRIPT_DIR)
if SCRIPT_DIR not in sys.path:
    sys.path.insert(0, SCRIPT_DIR)

import archive_db  # noqa: E402
import collector_status  # noqa: E402
import qmx_decrypt  # noqa: E402
from archive_db import (  # noqa: E402
    DB_FILE_NAME,
    DEFAULT_ARCHIVE_DIR,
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
BATCH_SIZE = 2000
SNAPSHOT_RETRIES = 3
SNAPSHOT_RETRY_DELAY = 0.3


def setup_logger(log_path):
    """归档目录下 logs/sync.log，轮转 5 MB x 3。"""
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


def _resolve_rel(base_dir, value):
    raw = str(value or "").strip()
    if not raw:
        return ""
    if os.path.isabs(raw):
        return os.path.normpath(raw)
    return os.path.normpath(os.path.join(base_dir, raw))


def load_optional_config(config_path):
    """读取可选的旧版/自定义 config.json（只取 archiveDir、dataRoot、clientExe，不读任何凭据字段）。"""
    out = {"archive_dir": "", "data_root": "", "client_exe": ""}
    if not config_path:
        return out
    abs_path = os.path.abspath(config_path)
    if not os.path.isfile(abs_path):
        return out
    with open(abs_path, "r", encoding="utf-8") as f:
        raw = json.load(f)
    if not isinstance(raw, dict):
        raise ValueError("config is not a JSON object")
    base = os.path.dirname(abs_path)
    if raw.get("archiveDir"):
        out["archive_dir"] = _resolve_rel(base, raw.get("archiveDir"))
    if raw.get("dataRoot"):
        out["data_root"] = _resolve_rel(base, raw.get("dataRoot"))
    if raw.get("clientExe"):
        out["client_exe"] = _resolve_rel(base, raw.get("clientExe"))
    return out


def _snapshot_and_decrypt(fn_decrypt, src_db, snap_dir, raw_name, dec_name, *args):
    """带重试的只读快照与离线解密（客户端正在写 WAL/页时最多重试 3 次）。"""
    last_err = None
    for attempt in range(SNAPSHOT_RETRIES):
        try:
            snap_db, snap_wal = qmx_decrypt.snapshot_db_files(src_db, snap_dir, raw_name)
            dec_path = os.path.join(snap_dir, dec_name)
            info = fn_decrypt(snap_db, dec_path, *args, src_wal=snap_wal)
            return dec_path, info
        except qmx_decrypt.TornReadError as e:
            last_err = e
            if attempt + 1 < SNAPSHOT_RETRIES:
                time.sleep(SNAPSHOT_RETRY_DELAY)
        except OSError as e:
            last_err = e
            if attempt + 1 < SNAPSHOT_RETRIES:
                time.sleep(SNAPSHOT_RETRY_DELAY)
    raise last_err


def _sync_im_metadata(con, im_dec_db, my_user_id, client_version):
    meta = qmx_decrypt.extract_im_metadata(im_dec_db, my_user_id=my_user_id)
    with con:
        upsert_me(con, my_user_id, name=meta["my_name"], org_name=meta["my_org_name"], app_version=client_version)
        for p in meta["people"]:
            upsert_person(
                con,
                p["user_id"],
                name=p["name"],
                dept_name=p["dept_name"],
                dept_short=p["dept_short"],
                position=p["position"],
                source="local_db",
            )
        for g in meta["groups"]:
            upsert_conversation(
                con,
                g["group_id"],
                conversation_type=3,
                name=g["name"],
                name_source="local_db" if g["name"] else "",
                member_count=g["member_count"],
            )
    return {"people": len(meta["people"]), "groups": len(meta["groups"])}


def _sync_storage_messages(con, storage_dec_db, my_user_id, cursor_state, force=False):
    scon = qmx_decrypt.open_sqlite_ro(storage_dec_db)
    stats = {"inserted": 0, "updated": 0, "skipped": 0, "recalled_updated": 0, "convs_seen": 0, "max_rct_id": 0}
    try:
        tables = {r[0] for r in scon.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()}
        if "RCT_MESSAGE" not in tables:
            raise qmx_decrypt.UnsupportedFormatError("RCT_MESSAGE table is missing")

        # 1) 同步会话基础信息（会话类型与末条消息时间）
        if "RCT_CONVERSATION" in tables:
            conv_rows = scon.execute("SELECT target_id, category_id, conversation_title, last_time FROM RCT_CONVERSATION").fetchall()
            if conv_rows:
                with con:
                    for c in conv_rows:
                        lt = int(c["last_time"] or 0)
                        lt_sec = lt // 1000 if lt > 10**12 else lt
                        title = str(c["conversation_title"] or "").strip()
                        upsert_conversation(
                            con,
                            c["target_id"],
                            conversation_type=int(c["category_id"] or 0),
                            name=title,
                            name_source="local_db" if title else "",
                            msg_time=lt_sec,
                        )
                stats["convs_seen"] = len(conv_rows)

        # 2) 计算增量起点；若换了账号或源库重建导致最大行号倒退，从头幂等扫一遍
        row_max = scon.execute("SELECT COALESCE(MAX(id), 0) AS mx FROM RCT_MESSAGE").fetchone()
        max_rct_id = int(row_max["mx"] or 0)
        stats["max_rct_id"] = max_rct_id

        prev_uid = str(cursor_state.get("user_id") or "")
        last_rct_id = int(cursor_state.get("last_rct_id") or 0)
        known_recalled = set(cursor_state.get("recalled_ids") or [])
        if force or (prev_uid and prev_uid != my_user_id) or max_rct_id < last_rct_id:
            last_rct_id = 0
            known_recalled = set()

        msg_cols = {r[1] for r in scon.execute("PRAGMA table_info(RCT_MESSAGE)").fetchall()}
        select_cols = [
            "id", "target_id", "category_id", "message_direction", "receive_time", "send_time",
            "clazz_name", "content", "sender_id", "extra_column5",
        ]
        if "extra_column6" in msg_cols:
            select_cols.append("extra_column6")
        if "mention_me" in msg_cols:
            select_cols.append("mention_me")
        else:
            select_cols.append("0 AS mention_me")
        col_sql = ", ".join(select_cols)

        # 3) 分批导入 id > last_rct_id 的新消息
        cur_id = last_rct_id
        while True:
            rows = scon.execute(
                f"SELECT {col_sql} FROM RCT_MESSAGE WHERE id > ? ORDER BY id ASC LIMIT ?",
                (cur_id, BATCH_SIZE),
            ).fetchall()
            if not rows:
                break
            with con:
                for row in rows:
                    cur_id = int(row["id"])
                    if str(row["clazz_name"] or "") in ("RC:RcNtf", "RC:RcCmd"):
                        known_recalled.add(cur_id)
                    rec = qmx_decrypt.map_rct_message(row, my_user_id=my_user_id)
                    if not rec:
                        stats["skipped"] += 1
                        continue
                    outcome = upsert_message(con, rec, my_user_id=my_user_id)
                    stats[outcome] += 1
            if len(rows) < BATCH_SIZE:
                break

        # 4) 回查已有游标之前被原地改成撤回（RC:RcNtf / RC:RcCmd）的行
        if last_rct_id > 0:
            rc_rows = scon.execute(
                f"SELECT {col_sql} FROM RCT_MESSAGE WHERE id <= ? AND clazz_name IN ('RC:RcNtf', 'RC:RcCmd')",
                (last_rct_id,),
            ).fetchall()
            new_recalls = [r for r in rc_rows if int(r["id"]) not in known_recalled]
            if new_recalls:
                with con:
                    for row in new_recalls:
                        rid = int(row["id"])
                        known_recalled.add(rid)
                        rec = qmx_decrypt.map_rct_message(row, my_user_id=my_user_id)
                        if not rec:
                            continue
                        outcome = upsert_message(con, rec, my_user_id=my_user_id)
                        if outcome == "updated":
                            stats["recalled_updated"] += 1
                            stats["updated"] += 1
                        elif outcome == "inserted":
                            stats["inserted"] += 1

        new_cursor = {
            "user_id": my_user_id,
            "last_rct_id": max(cur_id, last_rct_id),
            "recalled_ids": sorted(known_recalled),
        }
        return stats, new_cursor
    finally:
        scon.close()


def _write_status_safe(archive_dir, state, reason_key="", client_version=""):
    reason = "" if state == "ok" else collector_status.reason_for(reason_key or state, client_version=client_version)
    return collector_status.write_status(archive_dir, state, reason=reason, client_version=client_version)


def run_sync(
    config_path="",
    data_root="",
    archive_dir="",
    client_exe="",
    force=False,
    verbose=False,
    logger=None,
):
    """跑一轮量子密信纯本地数据库同步，返回结构化摘要（不含正文、人名或账号）。"""
    try:
        cfg = load_optional_config(config_path)
    except Exception as e:
        fallback_dir = os.path.abspath(archive_dir or DEFAULT_ARCHIVE_DIR)
        try:
            _write_status_safe(fallback_dir, "error", "error_config")
        except Exception:
            pass
        logging.getLogger(LOG_NAME).error("config could not be read (%s)", type(e).__name__)
        return {"status": "config_error", "state": "error"}

    eff_archive = os.path.abspath(archive_dir or cfg["archive_dir"] or DEFAULT_ARCHIVE_DIR)
    eff_data_root = os.path.abspath(data_root or cfg["data_root"] or qmx_decrypt.default_data_root()) if (data_root or cfg["data_root"] or qmx_decrypt.default_data_root()) else ""
    eff_client_exe = client_exe or cfg["client_exe"] or ""

    if logger is None:
        logger = setup_logger(os.path.join(eff_archive, "sync.log"))

    lock_path = os.path.join(eff_archive, "sync.lock")
    lock = SingleInstanceLock(lock_path)
    if not lock.acquire():
        logger.info("another sync instance is running, skipped")
        return {"status": "locked_skip"}

    started_at = now_iso()
    t0 = time.time()
    client_version = qmx_decrypt.detect_client_version(eff_data_root, client_exe=eff_client_exe)

    try:
        os.makedirs(eff_archive, exist_ok=True)
        snap_root = os.path.join(eff_archive, "snapshots")
        os.makedirs(snap_root, exist_ok=True)
        # 归档目录与快照目录均收到当前用户独占；ACL 失败即中止，绝不在宽权限下写明文副本
        archive_db.restrict_dir_acl(eff_archive)
        archive_db.restrict_dir_acl(snap_root)

        accounts = qmx_decrypt.discover_accounts(eff_data_root)
        if not accounts:
            _write_status_safe(eff_archive, "no_account", "no_account", client_version=client_version)
            logger.info("no local account database found")
            return {"status": "no_account", "state": "no_account", "clientVersion": client_version}

        account = accounts[0]
        uid = account["user_id"]
        appkey = account["appkey"]
        db_path = os.path.join(eff_archive, DB_FILE_NAME)
        con = open_db_rw(db_path)

        try:
            stamps = qmx_decrypt.account_source_stamps(account)
            prev_stamps = get_sync_state(con, "local_db_stamp", {}) or {}
            cursor_state = get_sync_state(con, "local_db_cursor", {}) or {}

            storage_changed = (
                force
                or prev_stamps.get("user_id") != uid
                or prev_stamps.get("appkey") != appkey
                or prev_stamps.get("storage_db") != stamps["storage_db"]
                or prev_stamps.get("storage_wal") != stamps["storage_wal"]
            )
            im_changed = bool(account.get("im_db")) and (
                force
                or prev_stamps.get("user_id") != uid
                or prev_stamps.get("im_db") != stamps["im_db"]
                or prev_stamps.get("im_wal") != stamps["im_wal"]
            )

            snap_dir = os.path.join(snap_root, "current")
            os.makedirs(snap_dir, exist_ok=True)
            archive_db.restrict_dir_acl(snap_dir)

            meta_stats = {"people": 0, "groups": 0}
            msg_stats = {"inserted": 0, "updated": 0, "skipped": 0, "recalled_updated": 0, "convs_seen": 0, "max_rct_id": int(cursor_state.get("last_rct_id") or 0)}

            if im_changed:
                im_dec, _im_info = _snapshot_and_decrypt(
                    qmx_decrypt.decrypt_im_db,
                    account["im_db"],
                    snap_dir,
                    "im_raw.db",
                    "im_dec.db",
                    uid,
                )
                meta_stats = _sync_im_metadata(con, im_dec, uid, client_version)
            else:
                with con:
                    upsert_me(con, uid, app_version=client_version)

            if storage_changed:
                st_dec, _st_info = _snapshot_and_decrypt(
                    qmx_decrypt.decrypt_rongcloud_db,
                    account["storage_db"],
                    snap_dir,
                    "storage_raw.db",
                    "storage_dec.db",
                    appkey,
                    uid,
                )
                msg_stats, new_cursor = _sync_storage_messages(con, st_dec, uid, cursor_state, force=force)
                with con:
                    set_sync_state(con, "local_db_cursor", new_cursor)
                    if msg_stats["inserted"] or msg_stats["updated"] or im_changed:
                        refresh_conversation_counts(con)
            elif im_changed:
                with con:
                    refresh_conversation_counts(con)

            elapsed = round(time.time() - t0, 3)
            with con:
                set_sync_state(con, "local_db_stamp", stamps)
                log_run(
                    con,
                    "sync",
                    started_at,
                    status="ok",
                    inserted=msg_stats["inserted"],
                    updated=msg_stats["updated"],
                    skipped=msg_stats["skipped"],
                    detail={
                        "mode": "local_db",
                        "storage_changed": storage_changed,
                        "im_changed": im_changed,
                        "people": meta_stats["people"],
                        "groups": meta_stats["groups"],
                        "recalled_updated": msg_stats["recalled_updated"],
                        "elapsed_sec": elapsed,
                    },
                )
                hb = now_iso()
                # 更新 tap 与 sync 两项健康心跳，保持工作台系统页读 tapHeartbeat 兼容
                update_health(
                    con,
                    "tap",
                    "ok",
                    heartbeat_at=hb,
                    detail={"mode": "local_db", "clientVersion": client_version},
                )
                update_health(
                    con,
                    "sync",
                    "ok",
                    heartbeat_at=hb,
                    detail={"elapsed_sec": elapsed, "inserted": msg_stats["inserted"], "updated": msg_stats["updated"]},
                )

            _write_status_safe(eff_archive, "ok", "ok", client_version=client_version)
            logger.info(
                "local_db sync ok: changed=(msg:%s,im:%s) ins=%d upd=%d skip=%d recall=%d people=%d groups=%d elapsed=%.3fs",
                storage_changed, im_changed,
                msg_stats["inserted"], msg_stats["updated"], msg_stats["skipped"],
                msg_stats["recalled_updated"], meta_stats["people"], meta_stats["groups"], elapsed,
            )
            return {
                "status": "ok",
                "state": "ok",
                "clientVersion": client_version,
                "elapsed_sec": elapsed,
                "storage_changed": storage_changed,
                "im_changed": im_changed,
                "messages": msg_stats,
                "meta": meta_stats,
            }
        except qmx_decrypt.UnsupportedFormatError as e:
            _write_status_safe(eff_archive, "unsupported_version", "unsupported_version", client_version=client_version)
            with con:
                log_run(con, "sync", started_at, status="unsupported_version", detail={"reason": str(e)})
                update_health(con, "sync", "unsupported_version", detail={"clientVersion": client_version})
            logger.error("unsupported local database format (%s: %s)", type(e).__name__, str(e))
            return {"status": "unsupported_version", "state": "unsupported_version", "clientVersion": client_version}
        except Exception as e:
            _write_status_safe(eff_archive, "error", "error", client_version=client_version)
            with con:
                log_run(con, "sync", started_at, status="error", detail={"err": type(e).__name__})
                update_health(con, "sync", "error", detail={"err": type(e).__name__})
            logger.error("local_db sync failed (%s)", type(e).__name__)
            return {"status": "error", "state": "error", "clientVersion": client_version}
        finally:
            con.close()
    except Exception as e:
        try:
            _write_status_safe(eff_archive, "error", "error", client_version=client_version)
        except Exception:
            pass
        logger.error("sync aborted (%s)", type(e).__name__)
        return {"status": "error", "state": "error", "clientVersion": client_version}
    finally:
        lock.release()


def _print(text):
    if sys.stdout is not None:
        sys.stdout.write(text + "\n")


def main(argv=None):
    ap = argparse.ArgumentParser(description="量子密信纯本地数据库只读增量归档")
    ap.add_argument("--config", default="", help="可选的旧版/自定义配置文件路径")
    ap.add_argument("--data-root", default="", help="量子密信本地数据根目录（默认 %APPDATA%\\zdxlz-app）")
    ap.add_argument("--archive-dir", default="", help="归档输出目录（默认 collectors/qmx/archive）")
    ap.add_argument("--client-exe", default="", help="可选的客户端可执行文件路径（仅用于读取版本号）")
    ap.add_argument("--force", action="store_true", help="忽略文件修改时间缓存，强制重新解密同步")
    ap.add_argument("--no-backfill", action="store_true", help="兼容参数（本地数据库同步无需联网回填）")
    ap.add_argument("--force-meta", action="store_true", help="兼容参数（等同于 --force）")
    ap.add_argument("--verbose", action="store_true", help="打印本轮同步统计摘要")
    args = ap.parse_args(argv)

    res = run_sync(
        config_path=args.config,
        data_root=args.data_root,
        archive_dir=args.archive_dir,
        client_exe=args.client_exe,
        force=(args.force or args.force_meta),
        verbose=args.verbose,
    )
    if args.verbose:
        _print(json.dumps(res, ensure_ascii=False, indent=2))
    return 0 if res.get("status") in ("ok", "locked_skip") else 1


if __name__ == "__main__":
    sys.exit(main())
