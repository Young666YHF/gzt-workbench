#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
wxwork_pb.py —— 企业微信 PC 5.x message_table.content / extra_content 纯 Python Protobuf 解码器与本地 Cache 映射器。

零外部依赖（纯标准库）。支持：
  - 文本/富文本（content_type 0 / 2）：正文、表情标签、@提及（mentions_json）
  - 图片（14 / 101）、文件/大文件（15 / 20）、语音（16 + msg_voice2text）、视频（22）、表情包（29）
  - 图文混排（123）、合并转发聊天记录（4）
  - 链接/微文档/小程序/应用卡片（13 / 31 / 35 / 38 / 561 / 565 / 573）、会议（503）
  - 撤回（1011）、系统/群事件（1002 / 1023 / 1027 / 1052 / 1073）及未知类型通用可读文本兜底
  - 引用回复（extra_content[1002]）与客户端图片 OCR 文本（extra_content[1042]）
  - 本地 Cache 路径映射（<account_dir>/Cache/{Image,File,Voice,Video}/<YYYY-MM>/...）
  - CJK 单字切分 FTS 规范化（make_fts_text），使 SQLite FTS5 unicode61 原生支持 1/2/3+ 字中文精确子串检索
"""
import datetime
import json
import os
import re

# ---------- Protobuf 线格式基础解析 ----------

def pb_parse(buf):
    """解析 protobuf 字节流为 [(field_no, wire_type, value)]；非法则返回 None。"""
    if not isinstance(buf, (bytes, bytearray, memoryview)) or not buf:
        return None
    b = bytes(buf)
    i, n = 0, len(b)
    out = []
    while i < n:
        tag = 0
        shift = 0
        while True:
            if i >= n or shift > 63:
                return None
            c = b[i]
            i += 1
            tag |= (c & 0x7F) << shift
            shift += 7
            if not (c & 0x80):
                break
        fno = tag >> 3
        wt = tag & 7
        if fno == 0:
            return None
        if wt == 0:
            v = 0
            shift = 0
            while True:
                if i >= n or shift > 70:
                    return None
                c = b[i]
                i += 1
                v |= (c & 0x7F) << shift
                shift += 7
                if not (c & 0x80):
                    break
            out.append((fno, 0, v))
        elif wt == 1:
            if i + 8 > n:
                return None
            out.append((fno, 1, b[i:i + 8]))
            i += 8
        elif wt == 5:
            if i + 4 > n:
                return None
            out.append((fno, 5, b[i:i + 4]))
            i += 4
        elif wt == 2:
            ln = 0
            shift = 0
            while True:
                if i >= n or shift > 63:
                    return None
                c = b[i]
                i += 1
                ln |= (c & 0x7F) << shift
                shift += 7
                if not (c & 0x80):
                    break
            if i + ln > n:
                return None
            out.append((fno, 2, b[i:i + ln]))
            i += ln
        else:
            return None
    return out


def _get_first(items, fno, wt=None):
    for f, w, v in items:
        if f == fno and (wt is None or w == wt):
            return v
    return None


def _get_all(items, fno, wt=None):
    return [v for f, w, v in items if f == fno and (wt is None or w == wt)]


def _to_utf8(val):
    if not isinstance(val, (bytes, bytearray)) or not val:
        return ""
    try:
        return val.decode("utf-8")
    except UnicodeDecodeError:
        return ""


def _is_readable_text(s):
    if not s:
        return False
    bad = sum(1 for c in s if ord(c) < 32 and c not in "\r\n\t")
    return bad == 0


def _clean_text(s):
    if not s:
        return ""
    return s.replace("\x00", "").strip()


# ---------- CJK FTS5 分词规范化 ----------

_CJK_RE = re.compile(r"([\u3400-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af])")


def make_fts_text(*parts):
    """将中文字符两侧插空格，保留英文/数字完整词，使 SQLite FTS5 unicode61 支持任意长度中文检索。"""
    joined = " ".join(p for p in parts if p)
    if not joined:
        return ""
    spaced = _CJK_RE.sub(r" \1 ", joined)
    return " ".join(spaced.split())


def build_fts_query(query):
    """将用户输入关键词转为 FTS5 MATCH 表达式（空格分词，每词内部精确短语匹配）。"""
    tokens = [t.strip() for t in query.strip().split() if t.strip()]
    if not tokens:
        return ""
    clauses = []
    for tok in tokens:
        norm = make_fts_text(tok).replace('"', '""')
        if norm:
            clauses.append(f'"{norm}"')
    return " AND ".join(clauses)


# ---------- 本地 Cache 路径映射 ----------

def _ym_candidates(send_time):
    if not send_time or send_time <= 0:
        return []
    dt = datetime.datetime.fromtimestamp(send_time)
    yms = [dt.strftime("%Y-%m")]
    # 跨月边界（文件下载时间可能晚于消息发送时间，顺带查后一个月）
    next_m = (dt.replace(day=28) + datetime.timedelta(days=5)).strftime("%Y-%m")
    if next_m != yms[0]:
        yms.append(next_m)
    return yms


def resolve_cache_path(account_dir, kind, send_time, filename="", md5="", explicit_path=""):
    """尝试把附件元数据映射到本机 <account_dir>/Cache/{Image,File,Voice,Video}/... 已存在的实体文件。"""
    if explicit_path and os.path.isfile(explicit_path):
        return os.path.normpath(explicit_path)
    if not account_dir:
        return ""
    sub_map = {"image": "Image", "file": "File", "voice": "Voice", "video": "Video"}
    sub = sub_map.get(kind)
    if not sub:
        return ""
    cache_sub = os.path.join(account_dir, "Cache", sub)
    if not os.path.isdir(cache_sub):
        return ""

    # 清理潜在路径分隔符防止异常拼接
    safe_name = os.path.basename(filename) if filename else ""
    ext = os.path.splitext(safe_name)[1] if safe_name else ""
    yms = _ym_candidates(send_time)

    for ym in yms:
        base = os.path.join(cache_sub, ym)
        if not os.path.isdir(base):
            continue
        if safe_name:
            cand = os.path.join(base, safe_name)
            if os.path.isfile(cand):
                return os.path.normpath(cand)
        if md5 and len(md5) == 32:
            if safe_name:
                cand = os.path.join(base, md5, safe_name)
                if os.path.isfile(cand):
                    return os.path.normpath(cand)
            for e in ([ext] if ext else []) + [".jpg", ".png", ".jpeg", ".gif", ".mp4", ".silk", ".amr", ""]:
                cand = os.path.join(base, md5 + e)
                if os.path.isfile(cand):
                    return os.path.normpath(cand)
    return ""


# ---------- 各类型消息解码 ----------

def _decode_text_items(buf):
    """解码 content_type=0/2（及子项 101）的文本与 @提及。返回 (text, mentions_list)。"""
    items = pb_parse(buf)
    if not items:
        s = _to_utf8(buf)
        return (_clean_text(s) if _is_readable_text(s) else ""), []
    chunks = []
    mentions = []
    for raw_item in _get_all(items, 1, 2):
        sub = pb_parse(raw_item)
        if not sub:
            s = _to_utf8(raw_item)
            if _is_readable_text(s):
                chunks.append(s)
            continue
        st = _get_first(sub, 1, 0)
        payload = _get_first(sub, 2, 2)
        if payload is None:
            continue
        if st == 0:
            # ct=2: field2 可能是直接 UTF-8 串，或 ct=0 风格子消息 {1: str}
            s = _to_utf8(payload)
            if s and _is_readable_text(s):
                # 极少数情况下 ct=0 内部 {1: str} 的首字节 \x0a 也恰好合法 UTF-8，优先检查是不是 {1: str} 嵌套
                inner = pb_parse(payload)
                if inner and len(inner) == 1 and inner[0][0] == 1 and inner[0][1] == 2:
                    s2 = _to_utf8(inner[0][2])
                    if s2 and _is_readable_text(s2):
                        chunks.append(s2)
                        continue
                chunks.append(s)
            else:
                inner = pb_parse(payload)
                if inner:
                    s2 = _to_utf8(_get_first(inner, 1, 2))
                    if s2 and _is_readable_text(s2):
                        chunks.append(s2)
        elif st == 3:
            # 表情/贴纸文字标签
            inner = pb_parse(payload)
            s = _to_utf8(_get_first(inner, 1, 2)) if inner else _to_utf8(payload)
            if s and _is_readable_text(s):
                chunks.append(s)
        elif st == 5:
            # @提及：{1: uid, 2: "@name"}
            inner = pb_parse(payload)
            if inner:
                uid = _get_first(inner, 1, 0) or 0
                name = _to_utf8(_get_first(inner, 2, 2))
                if name and _is_readable_text(name):
                    chunks.append(name)
                    mentions.append({"user_id": uid, "name": name.lstrip("@")})
        elif st == 10:
            # 特殊链接/@所有人/标签
            inner = pb_parse(payload)
            if inner:
                s = _to_utf8(_get_first(inner, 2, 2)) or _to_utf8(_get_first(inner, 1, 2))
                if s and _is_readable_text(s):
                    chunks.append(s)
        else:
            # 其他未知子项：提取可读文本
            inner = pb_parse(payload)
            s = _to_utf8(_get_first(inner, 1, 2)) if inner else _to_utf8(payload)
            if s and _is_readable_text(s):
                chunks.append(s)
    return _clean_text("".join(chunks)), mentions


def _decode_media_item(buf, kind, send_time, account_dir):
    """解码图片(14)/文件(15,20)/语音(16)的通用文件 protobuf。"""
    items = pb_parse(buf) or []
    file_id = _to_utf8(_get_first(items, 1, 2))
    name = _to_utf8(_get_first(items, 2, 2))
    url = _to_utf8(_get_first(items, 3, 2))
    size = _get_first(items, 4, 0) or 0
    width = _get_first(items, 5, 0) or 0
    height = _get_first(items, 6, 0) or 0
    duration = _get_first(items, 7, 0) or 0
    md5 = _to_utf8(_get_first(items, 10, 2)) or _to_utf8(_get_first(items, 8, 2))
    local_path = resolve_cache_path(account_dir, kind, send_time, filename=name, md5=md5)
    meta = {"kind": kind}
    if name:
        meta["name"] = name
    if size:
        meta["size"] = size
    if width and height:
        meta["width"] = width
        meta["height"] = height
    if duration:
        meta["duration"] = duration
    if md5:
        meta["md5"] = md5
    if url:
        meta["url"] = url
    if file_id and len(file_id) <= 512:
        meta["file_id"] = file_id
    if local_path:
        meta["local_path"] = local_path
    return meta


def _decode_video_item(buf, send_time, account_dir):
    items = pb_parse(buf) or []
    p1 = _to_utf8(_get_first(items, 1, 2))
    p203 = _to_utf8(_get_first(items, 203, 2))
    file_id = _to_utf8(_get_first(items, 2, 2))
    size = _get_first(items, 3, 0) or 0
    duration = _get_first(items, 4, 0) or 0
    width = _get_first(items, 5, 0) or 0
    height = _get_first(items, 6, 0) or 0
    thumb_url = _to_utf8(_get_first(items, 7, 2))
    md5 = _to_utf8(_get_first(items, 9, 2))
    explicit = p1 if (p1 and os.path.isfile(p1)) else (p203 if (p203 and os.path.isfile(p203)) else "")
    fname = os.path.basename(p1 or p203) if (p1 or p203) else ""
    local_path = resolve_cache_path(account_dir, "video", send_time, filename=fname, md5=md5, explicit_path=explicit)
    meta = {"kind": "video"}
    if fname:
        meta["name"] = fname
    if size:
        meta["size"] = size
    if duration:
        meta["duration"] = duration
    if width and height:
        meta["width"] = width
        meta["height"] = height
    if md5:
        meta["md5"] = md5
    if thumb_url:
        meta["thumb_url"] = thumb_url
    if file_id and len(file_id) <= 512:
        meta["file_id"] = file_id
    if local_path:
        meta["local_path"] = local_path
    return meta


def _extract_generic_strings(buf, depth=0, out=None, max_items=12):
    """对未知或系统类 protobuf 递归提取可读 UTF-8 文本与 URL（过滤掉纯长 ASCII ID / hex32）。"""
    if out is None:
        out = []
    if depth > 4 or len(out) >= max_items:
        return out
    items = pb_parse(buf)
    if not items:
        return out
    for _, wt, val in items:
        if len(out) >= max_items:
            break
        if wt == 2 and val:
            s = _to_utf8(val)
            if s and _is_readable_text(s):
                st = s.strip()
                if not st:
                    continue
                if st.startswith(("http://", "https://")):
                    if st not in out:
                        out.append(st)
                    continue
                # 优先保留含中文或带空格的自然文本；跳过纯长 ID/MD5
                has_cjk = any("\u4e00" <= c <= "\u9fff" for c in st)
                if has_cjk or (" " in st and len(st) <= 300):
                    if st not in out:
                        out.append(st)
                    continue
            # 否则尝试继续递归子 protobuf
            if len(val) >= 4:
                _extract_generic_strings(val, depth + 1, out, max_items)
    return out


def _decode_forward_entry(entry_buf, send_time, account_dir):
    """解码 ct=123(混排) / ct=4(合并转发) / extra[1002](引用) 里的单条子项。"""
    sub = pb_parse(entry_buf) or []
    sender_id = _get_first(sub, 1, 0) or _get_first(sub, 10, 0) or 0
    ts = _get_first(sub, 2, 0) or send_time
    sub_ct = _get_first(sub, 5, 0)
    sender_name = _to_utf8(_get_first(sub, 11, 2)) or _to_utf8(_get_first(sub, 6, 2))
    text_parts = []
    mentions = []
    media = []

    b101 = _get_first(sub, 101, 2)
    b103 = _get_first(sub, 103, 2)
    if b101:
        t, m = _decode_text_items(b101)
        if t:
            text_parts.append(t)
        mentions.extend(m)
    if b103:
        kind = "image" if sub_ct == 14 else ("voice" if sub_ct == 16 else "file")
        meta = _decode_media_item(b103, kind, ts, account_dir)
        media.append(meta)
        label = {"image": "图片", "voice": "语音", "file": "文件"}.get(kind, "附件")
        text_parts.append(f"[{label}: {meta.get('name', '')}]" if meta.get("name") else f"[{label}]")
    if not text_parts:
        # 其他子字段（如 102/104/105 卡片/视频/链接）
        for fno, wt, val in sub:
            if fno >= 100 and wt == 2 and val:
                gs = _extract_generic_strings(val, max_items=4)
                if gs:
                    text_parts.extend(gs)
                    break
    return {
        "sender_id": sender_id,
        "sender_name": sender_name,
        "send_time": ts,
        "content_type": sub_ct if sub_ct is not None else -1,
        "text": " ".join(text_parts).strip(),
        "mentions": mentions,
        "media": media,
    }


def _decode_extra_content(extra_buf, send_time, account_dir):
    """从 extra_content 中提取引用消息(1002)与图片 OCR(1042)。"""
    quote = None
    ocr_texts = []
    if not isinstance(extra_buf, (bytes, bytearray)) or not extra_buf:
        return quote, ""
    items = pb_parse(extra_buf)
    if not items:
        return quote, ""
    # 1002: 引用/回复原消息
    b1002 = _get_first(items, 1002, 2)
    if b1002:
        q_items = pb_parse(b1002) or []
        q_entry = _get_first(q_items, 1, 2)
        if q_entry:
            entry = _decode_forward_entry(q_entry, send_time, account_dir)
            quote = {
                "sender_id": entry["sender_id"],
                "sender_name": entry["sender_name"],
                "send_time": entry["send_time"],
                "content_type": entry["content_type"],
                "text": entry["text"],
            }
            if entry["media"]:
                quote["media"] = entry["media"]
    # 1042: 客户端内置图片 OCR 文本
    for b1042 in _get_all(items, 1042, 2):
        o_items = pb_parse(b1042) or []
        t = _clean_text(_to_utf8(_get_first(o_items, 2, 2)))
        if t and _is_readable_text(t):
            ocr_texts.append(t)
    return quote, "\n".join(ocr_texts)


def decode_message(content_type, content, extra_content=None, send_time=0, account_dir="", voice_text="", file_hint=None):
    """
    统一解码单条消息，返回 dict：
      msg_type, is_revoked, text, quote (dict|None), mentions (list), media (list), local_path, ocr_text
    """
    ct = int(content_type or 0)
    is_revoked = 0
    msg_type = "other"
    text = ""
    mentions = []
    media = []

    quote, ocr_text = _decode_extra_content(extra_content, send_time, account_dir)

    if isinstance(content, str):
        raw = content.encode("utf-8", "ignore")
    elif isinstance(content, (bytes, bytearray, memoryview)):
        raw = bytes(content)
    else:
        raw = b""

    if ct in (0, 2):
        msg_type = "text"
        text, mentions = _decode_text_items(raw)

    elif ct == 14:
        msg_type = "image"
        meta = _decode_media_item(raw, "image", send_time, account_dir)
        if ocr_text:
            meta["ocr_text"] = ocr_text
        media.append(meta)
        text = f"[图片: {meta['name']}]" if meta.get("name") else "[图片]"

    elif ct in (15, 20):
        msg_type = "file"
        meta = _decode_media_item(raw, "file", send_time, account_dir)
        media.append(meta)
        text = f"[文件: {meta['name']}]" if meta.get("name") else "[文件]"

    elif ct == 16:
        msg_type = "voice"
        meta = _decode_media_item(raw, "voice", send_time, account_dir)
        media.append(meta)
        dur = f" {meta['duration']}s" if meta.get("duration") else ""
        text = voice_text.strip() if voice_text and voice_text.strip() else f"[语音{dur}]"

    elif ct == 22:
        msg_type = "video"
        meta = _decode_video_item(raw, send_time, account_dir)
        media.append(meta)
        dur = f" {meta['duration']}s" if meta.get("duration") else ""
        text = f"[视频{dur}]"

    elif ct == 29:
        msg_type = "emoji"
        items = pb_parse(raw) or []
        desc = _clean_text(_to_utf8(_get_first(items, 9, 2)))
        url = _to_utf8(_get_first(items, 1, 2))
        md5 = _to_utf8(_get_first(items, 6, 2))
        meta = {"kind": "emoji"}
        if desc:
            meta["desc"] = desc
        if md5:
            meta["md5"] = md5
        if url:
            meta["url"] = url
        media.append(meta)
        text = f"[表情: {desc}]" if desc else "[表情]"

    elif ct == 101:
        msg_type = "image"
        items = pb_parse(raw) or []
        url = _to_utf8(_get_first(items, 3, 2))
        md5 = _to_utf8(_get_first(items, 10, 2)) or _to_utf8(_get_first(items, 8, 2))
        size = _get_first(items, 4, 0) or 0
        lp = resolve_cache_path(account_dir, "image", send_time, md5=md5)
        meta = {"kind": "image", "size": size, "md5": md5, "url": url}
        if lp:
            meta["local_path"] = lp
        media.append({k: v for k, v in meta.items() if v})
        text = "[图片]"

    elif ct == 123:
        msg_type = "mixed"
        items = pb_parse(raw) or []
        parts = []
        for raw_entry in _get_all(items, 1, 2):
            e = _decode_forward_entry(raw_entry, send_time, account_dir)
            if e["text"]:
                parts.append(e["text"])
            mentions.extend(e["mentions"])
            media.extend(e["media"])
        text = "\n".join(parts).strip()

    elif ct == 4:
        msg_type = "forward"
        items = pb_parse(raw) or []
        title = _clean_text(_to_utf8(_get_first(items, 2, 2)))
        lines = [f"[合并转发: {title}]" if title else "[合并转发]"]
        for raw_entry in _get_all(items, 1, 2)[:50]:
            e = _decode_forward_entry(raw_entry, send_time, account_dir)
            who = e["sender_name"] or (str(e["sender_id"]) if e["sender_id"] else "")
            if e["text"]:
                lines.append(f"{who}: {e['text']}" if who else e["text"])
            media.extend(e["media"])
        text = "\n".join(lines).strip()

    elif ct == 13:
        msg_type = "link"
        items = pb_parse(raw) or []
        url = _to_utf8(_get_first(items, 1, 2))
        title = _clean_text(_to_utf8(_get_first(items, 3, 2)))
        desc = _clean_text(_to_utf8(_get_first(items, 4, 2)))
        if url:
            media.append({"kind": "link", "title": title, "desc": desc, "url": url})
        parts = [p for p in (title, desc, url) if p]
        text = " | ".join(parts)

    elif ct in (31, 35):
        msg_type = "card"
        items = pb_parse(raw) or []
        sub = pb_parse(_get_first(items, 1, 2)) or items
        title = _clean_text(_to_utf8(_get_first(sub, 1, 2)))
        desc = _clean_text(_to_utf8(_get_first(sub, 6, 2)) or _to_utf8(_get_first(sub, 2, 2)))
        url = _to_utf8(_get_first(sub, 3, 2)) or _to_utf8(_get_first(sub, 2, 2))
        if not url.startswith(("http://", "https://")):
            url = _to_utf8(_get_first(sub, 5, 2))
        if desc == url:
            desc = ""
        if url.startswith(("http://", "https://")):
            media.append({"kind": "card", "title": title, "desc": desc, "url": url})
        text = " | ".join(p for p in (title, desc, url if url.startswith("http") else "") if p)

    elif ct == 38:
        msg_type = "link"
        items = pb_parse(raw) or []
        title = _clean_text(_to_utf8(_get_first(items, 1, 2)))
        desc = _clean_text(_to_utf8(_get_first(items, 2, 2)))
        url = _to_utf8(_get_first(items, 3, 2))
        src = _clean_text(_to_utf8(_get_first(items, 4, 2)))
        if url:
            media.append({"kind": "link", "title": title, "desc": desc, "url": url, "source": src})
        text = " | ".join(p for p in (title, desc, url) if p)

    elif ct in (561, 573):
        msg_type = "card"
        items = pb_parse(raw) or []
        title = _clean_text(_to_utf8(_get_first(items, 1, 2)))
        jraw = _to_utf8(_get_first(items, 2, 2))
        url = _to_utf8(_get_first(items, 4, 2))
        card_desc = ""
        if jraw.startswith("{"):
            try:
                jd = json.loads(jraw)
                for k in ("title", "desc", "description", "summary", "content", "sub_title"):
                    v = jd.get(k)
                    if isinstance(v, str) and v.strip() and v.strip() != title:
                        card_desc = v.strip()
                        break
            except Exception:
                pass
        if url or title:
            meta = {"kind": "card"}
            if title:
                meta["title"] = title
            if card_desc:
                meta["desc"] = card_desc
            if url:
                meta["url"] = url
            media.append(meta)
        text = " | ".join(p for p in (title, card_desc, url) if p)

    elif ct == 565:
        msg_type = "card"
        items = pb_parse(raw) or []
        title = _clean_text(_to_utf8(_get_first(items, 4, 2)))
        sub_t = _clean_text(_to_utf8(_get_first(items, 5, 2)))
        app_n = _clean_text(_to_utf8(_get_first(items, 6, 2)))
        url = _to_utf8(_get_first(items, 7, 2))
        if url or title:
            media.append({k: v for k, v in {"kind": "card", "title": title, "desc": sub_t, "app": app_n, "url": url}.items() if v})
        text = " | ".join(p for p in (app_n, title, sub_t, url) if p)

    elif ct == 503:
        msg_type = "meeting"
        gs = _extract_generic_strings(raw, max_items=6)
        text = "[会议] " + " | ".join(gs) if gs else "[会议消息]"

    elif ct == 1011:
        msg_type = "revoked"
        is_revoked = 1
        text = "[已撤回消息]"

    elif ct >= 1000:
        msg_type = "system"
        gs = _extract_generic_strings(raw, max_items=6)
        text = " | ".join(gs) if gs else f"[系统消息 type={ct}]"

    else:
        gs = _extract_generic_strings(raw, max_items=8)
        text = " | ".join(gs) if gs else (f"[未解析消息 type={ct}]" if raw else "")

    # 如果 file.db 提供了额外元数据/路径线索，补齐主附件信息
    if file_hint:
        fname = file_hint.get("name") or ""
        fmd5 = file_hint.get("md5") or ""
        fsize = file_hint.get("size") or 0
        fkind = msg_type if msg_type in ("image", "file", "voice", "video") else "file"
        if not media:
            lp = resolve_cache_path(account_dir, fkind, send_time, filename=fname, md5=fmd5)
            m = {"kind": fkind, "name": fname, "size": fsize, "md5": fmd5}
            if lp:
                m["local_path"] = lp
            media.append({k: v for k, v in m.items() if v})
        else:
            m0 = media[0]
            if fname and not m0.get("name"):
                m0["name"] = fname
            if fmd5 and not m0.get("md5"):
                m0["md5"] = fmd5
            if not m0.get("local_path"):
                lp = resolve_cache_path(account_dir, m0.get("kind", fkind), send_time, filename=m0.get("name", ""), md5=m0.get("md5", ""))
                if lp:
                    m0["local_path"] = lp

    primary_local_path = ""
    for m in media:
        if m.get("local_path"):
            primary_local_path = m["local_path"]
            break

    return {
        "msg_type": msg_type,
        "is_revoked": is_revoked,
        "text": text,
        "quote": quote,
        "mentions": mentions,
        "media": media,
        "local_path": primary_local_path,
        "ocr_text": ocr_text,
    }
