#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
wxwork_memkey.py —— 方案 A：从运行中的 WXWork.exe 进程内存中只读提取 16 字节 wxSQLite3 派生密钥 K。

支持两种用法：
  1. 单目标 CLI：给定 --db <message.db> --out <keyfile>，提取该库的派生密钥
  2. 多账号自动发现 CLI/库函数（--scan-active）：读取注册表 DataLocationPath（默认回退 Documents\\WXWork），
     收集全部账号目录的 8 字节页头指纹 X，单趟只读扫描同会话 WXWork.exe 内存，自动识别当前已登录的
     所有账号及其 16 字节派生密钥（无需写死账号 ID）。

原理（基于 WXWork.exe 5.0.13.6005 f_007a39f0 / f_007a2f80 / f_007a3840 静态反编译结构布局）：
  Codec 堆对象（大小 0x104c）：
    +0x00: int32 m_isEncrypted  (== 1)
    +0x04: int32 m_hasReadKey   (== 1)
    +0x08: uint8 m_readKey[16]  (16 字节派生密钥 K)
    +0x18: int32 m_hasWriteKey  (== 1)
    +0x1C: uint8 m_writeKey[16] (与 m_readKey 完全相同的 16 字节派生密钥 K)
    +0x2C: ptr32 m_aes          (指向 0x134 字节 Rijndael 对象)
    +0x30: ptr32 m_bt           (指向 Btree，*(u32*)(*(u32*)(m_bt+4)+0x24) == 4096)

严格边界：
  - 仅使用 PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_VM_READ 只读读取同会话 WXWork.exe；不注入、不写内存、不挂起线程。
  - 绝不在标准输出/错误输出中打印密钥明文，仅打印长度与 sha256 前 8 位；密钥仅写入当前用户 ACL 保护的本地 keyfile。
"""
import argparse
import ctypes
import ctypes.wintypes as wt
import hashlib
import os
import struct
import sys
import time
import winreg

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from Crypto.Cipher import AES  # noqa: E402
from wwdb_decrypt import Codec, HDR, page_iv  # noqa: E402
from wxwork_acl import restrict_path_acl  # noqa: E402

kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)

PROCESS_VM_READ = 0x0010
PROCESS_QUERY_INFORMATION = 0x0400
PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
MEM_COMMIT = 0x1000
MEM_PRIVATE = 0x20000
PAGE_READWRITE = 0x04
PAGE_WRITECOPY = 0x08
PAGE_EXECUTE_READWRITE = 0x40
PAGE_GUARD = 0x100
PAGE_NOACCESS = 0x01
RW_PROTECTS = {PAGE_READWRITE, PAGE_WRITECOPY, PAGE_EXECUTE_READWRITE}
MAX_REGION_SIZE = 256 * 1024 * 1024
TH32CS_SNAPPROCESS = 0x00000002
INVALID_HANDLE_VALUE = wt.HANDLE(-1).value


class MEMORY_BASIC_INFORMATION(ctypes.Structure):
    _fields_ = [
        ("BaseAddress", ctypes.c_uint64),
        ("AllocationBase", ctypes.c_uint64),
        ("AllocationProtect", wt.DWORD),
        ("_pad1", wt.DWORD),
        ("RegionSize", ctypes.c_uint64),
        ("State", wt.DWORD),
        ("Protect", wt.DWORD),
        ("Type", wt.DWORD),
        ("_pad2", wt.DWORD),
    ]


class PROCESSENTRY32W(ctypes.Structure):
    _fields_ = [
        ("dwSize", wt.DWORD),
        ("cntUsage", wt.DWORD),
        ("th32ProcessID", wt.DWORD),
        ("th32DefaultHeapID", ctypes.c_size_t),
        ("th32ModuleID", wt.DWORD),
        ("cntThreads", wt.DWORD),
        ("th32ParentProcessID", wt.DWORD),
        ("pcPriClassBase", wt.LONG),
        ("dwFlags", wt.DWORD),
        ("szExeFile", wt.WCHAR * 260),
    ]


class FILETIME(ctypes.Structure):
    _fields_ = [("dwLowDateTime", wt.DWORD), ("dwHighDateTime", wt.DWORD)]


class PROCESS_MEMORY_COUNTERS(ctypes.Structure):
    _fields_ = [
        ("cb", wt.DWORD),
        ("PageFaultCount", wt.DWORD),
        ("PeakWorkingSetSize", ctypes.c_size_t),
        ("WorkingSetSize", ctypes.c_size_t),
        ("QuotaPeakPagedPoolUsage", ctypes.c_size_t),
        ("QuotaPagedPoolUsage", ctypes.c_size_t),
        ("QuotaPeakNonPagedPoolUsage", ctypes.c_size_t),
        ("QuotaNonPagedPoolUsage", ctypes.c_size_t),
        ("PagefileUsage", ctypes.c_size_t),
        ("PeakPagefileUsage", ctypes.c_size_t),
    ]


psapi = ctypes.WinDLL("psapi", use_last_error=True)

kernel32.OpenProcess.argtypes = [wt.DWORD, wt.BOOL, wt.DWORD]
kernel32.OpenProcess.restype = wt.HANDLE
kernel32.CloseHandle.argtypes = [wt.HANDLE]
kernel32.CloseHandle.restype = wt.BOOL
kernel32.VirtualQueryEx.argtypes = [wt.HANDLE, ctypes.c_uint64, ctypes.POINTER(MEMORY_BASIC_INFORMATION), ctypes.c_size_t]
kernel32.VirtualQueryEx.restype = ctypes.c_size_t
kernel32.ReadProcessMemory.argtypes = [wt.HANDLE, ctypes.c_uint64, ctypes.c_void_p, ctypes.c_size_t, ctypes.POINTER(ctypes.c_size_t)]
kernel32.ReadProcessMemory.restype = wt.BOOL
kernel32.QueryFullProcessImageNameW.argtypes = [wt.HANDLE, wt.DWORD, wt.LPWSTR, ctypes.POINTER(wt.DWORD)]
kernel32.QueryFullProcessImageNameW.restype = wt.BOOL
kernel32.GetCurrentProcessId.argtypes = []
kernel32.GetCurrentProcessId.restype = wt.DWORD
kernel32.ProcessIdToSessionId.argtypes = [wt.DWORD, ctypes.POINTER(wt.DWORD)]
kernel32.ProcessIdToSessionId.restype = wt.BOOL
kernel32.CreateToolhelp32Snapshot.argtypes = [wt.DWORD, wt.DWORD]
kernel32.CreateToolhelp32Snapshot.restype = wt.HANDLE
kernel32.Process32FirstW.argtypes = [wt.HANDLE, ctypes.POINTER(PROCESSENTRY32W)]
kernel32.Process32FirstW.restype = wt.BOOL
kernel32.Process32NextW.argtypes = [wt.HANDLE, ctypes.POINTER(PROCESSENTRY32W)]
kernel32.Process32NextW.restype = wt.BOOL
kernel32.GetProcessTimes.argtypes = [wt.HANDLE, ctypes.POINTER(FILETIME), ctypes.POINTER(FILETIME), ctypes.POINTER(FILETIME), ctypes.POINTER(FILETIME)]
kernel32.GetProcessTimes.restype = wt.BOOL
psapi.GetProcessMemoryInfo.argtypes = [wt.HANDLE, ctypes.POINTER(PROCESS_MEMORY_COUNTERS), wt.DWORD]
psapi.GetProcessMemoryInfo.restype = wt.BOOL

IV1 = page_iv(1)
BLOCK0 = bytes(a ^ b for a, b in zip(IV1, HDR))


def get_process_session(pid):
    sid = wt.DWORD(0)
    if kernel32.ProcessIdToSessionId(pid, ctypes.byref(sid)):
        return sid.value
    return None


def get_process_image_path(handle):
    buf = ctypes.create_unicode_buffer(1024)
    sz = wt.DWORD(len(buf))
    if kernel32.QueryFullProcessImageNameW(handle, 0, buf, ctypes.byref(sz)):
        return buf.value
    return None


def get_process_create_time(handle):
    ct, et, kt, ut = FILETIME(), FILETIME(), FILETIME(), FILETIME()
    if kernel32.GetProcessTimes(handle, ctypes.byref(ct), ctypes.byref(et), ctypes.byref(kt), ctypes.byref(ut)):
        return (ct.dwHighDateTime << 32) | ct.dwLowDateTime
    return 0


def get_process_working_set(handle):
    pmc = PROCESS_MEMORY_COUNTERS()
    pmc.cb = ctypes.sizeof(pmc)
    if psapi.GetProcessMemoryInfo(handle, ctypes.byref(pmc), pmc.cb):
        return pmc.WorkingSetSize
    return 0


def list_wxwork_processes(same_session_only=True):
    """纯 Win32 API 枚举同会话 WXWork.exe（无 powershell 子进程，适合静默后台任务），按 WorkingSet 降序。"""
    my_sid = get_process_session(kernel32.GetCurrentProcessId()) if same_session_only else None
    snap = kernel32.CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0)
    if snap == INVALID_HANDLE_VALUE or not snap:
        return []
    procs = []
    try:
        pe = PROCESSENTRY32W()
        pe.dwSize = ctypes.sizeof(pe)
        if not kernel32.Process32FirstW(snap, ctypes.byref(pe)):
            return []
        while True:
            if pe.szExeFile.lower() == "wxwork.exe":
                pid = int(pe.th32ProcessID)
                sid = get_process_session(pid)
                if my_sid is None or sid is None or sid == my_sid:
                    h = kernel32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_VM_READ, False, pid)
                    if not h:
                        h = kernel32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, False, pid)
                    if h:
                        try:
                            img = get_process_image_path(h) or ""
                            ws = get_process_working_set(h)
                            ctime = get_process_create_time(h)
                            if img and os.path.basename(img).lower() == "wxwork.exe":
                                procs.append({
                                    "pid": pid,
                                    "working_set": ws,
                                    "create_time": ctime,
                                    "image": img,
                                })
                        finally:
                            kernel32.CloseHandle(h)
            if not kernel32.Process32NextW(snap, ctypes.byref(pe)):
                break
    finally:
        kernel32.CloseHandle(snap)
    procs.sort(key=lambda x: x["working_set"], reverse=True)
    return procs


def get_wxwork_data_root():
    """自动检测企业微信数据根目录：优先注册表 HKCU\\Software\\Tencent\\WXWork\\DataLocationPath。"""
    try:
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER, r"Software\Tencent\WXWork", 0, winreg.KEY_READ) as k:
            val, _ = winreg.QueryValueEx(k, "DataLocationPath")
            if isinstance(val, str) and val.strip() and os.path.isdir(val.strip()):
                return os.path.normpath(val.strip())
    except OSError:
        pass
    fallback = os.path.join(os.environ.get("USERPROFILE", ""), "Documents", "WXWork")
    if os.path.isdir(fallback):
        return os.path.normpath(fallback)
    return None


def discover_account_targets(data_root):
    """枚举数据根目录下所有含加密 Data/message.db 的账号目录，返回 dict[X_bytes -> info]。"""
    targets = {}
    if not data_root or not os.path.isdir(data_root):
        return targets
    for name in sorted(os.listdir(data_root)):
        if not name.isdigit():
            continue
        acct_dir = os.path.join(data_root, name)
        mdb = os.path.join(acct_dir, "Data", "message.db")
        if not os.path.isfile(mdb):
            continue
        try:
            if os.path.getsize(mdb) < 4096:
                continue
            with open(mdb, "rb") as f:
                page1 = f.read(4096)
        except OSError:
            continue
        if len(page1) < 4096 or page1[:16] == HDR:
            continue
        if page1[16:24] != bytes.fromhex("1000020200402020"):
            continue
        x_bytes = page1[:8]
        if x_bytes == b"\x00" * 8:
            continue
        targets[x_bytes] = {
            "account_id": name,
            "account_dir": acct_dir,
            "data_dir": os.path.join(acct_dir, "Data"),
            "message_db": mdb,
            "x_bytes": x_bytes,
            "x_hex": x_bytes.hex(),
            "page1": page1,
        }
    return targets


def enum_private_rw_regions(handle):
    regions = []
    addr = 0
    mbi = MEMORY_BASIC_INFORMATION()
    sz = ctypes.sizeof(mbi)
    while addr < 0x100000000:
        if kernel32.VirtualQueryEx(handle, addr, ctypes.byref(mbi), sz) == 0:
            break
        prot = mbi.Protect
        if (
            mbi.State == MEM_COMMIT
            and mbi.Type == MEM_PRIVATE
            and (prot & (PAGE_GUARD | PAGE_NOACCESS)) == 0
            and (prot & 0xFF) in RW_PROTECTS
            and 0 < mbi.RegionSize <= MAX_REGION_SIZE
        ):
            regions.append((mbi.BaseAddress, mbi.RegionSize))
        nxt = mbi.BaseAddress + mbi.RegionSize
        if nxt <= addr:
            break
        addr = nxt
    return regions


def read_memory(handle, addr, size):
    buf = ctypes.create_string_buffer(size)
    nread = ctypes.c_size_t(0)
    if kernel32.ReadProcessMemory(handle, addr, buf, size, ctypes.byref(nread)) and nread.value > 0:
        return buf.raw[:nread.value]
    return None


def compute_x_for_raw_key(raw_key):
    k1 = hashlib.md5(raw_key + b"\x01\x00\x00\x00sAlT").digest()
    return AES.new(k1, AES.MODE_ECB).encrypt(BLOCK0)[:8]


def verify_raw_key_full(raw_key, target_x, page1):
    if len(raw_key) != 16:
        return False
    if compute_x_for_raw_key(raw_key) != target_x:
        return False
    try:
        dec = Codec(raw_key=raw_key).dec_page(1, page1)
    except ValueError:
        return False
    fmt, enc, ver = struct.unpack(">I", dec[44:48])[0], struct.unpack(">I", dec[56:60])[0], struct.unpack(">I", dec[96:100])[0]
    return fmt in (1, 2, 3, 4) and enc in (1, 2, 3) and 3000000 < ver < 4000000 and dec[100] in (2, 5, 10, 13)


def _match_candidate_against_targets(cand, targets_by_x, hits, pid, strat, base):
    x = compute_x_for_raw_key(cand)
    info = targets_by_x.get(x)
    if info is None or info["account_id"] in hits:
        return False
    if verify_raw_key_full(cand, x, info["page1"]):
        hits[info["account_id"]] = {
            "account_id": info["account_id"],
            "account_dir": info["account_dir"],
            "data_dir": info["data_dir"],
            "message_db": info["message_db"],
            "x_hex": info["x_hex"],
            "raw_key": cand,
            "key_sha256_8": hashlib.sha256(cand).hexdigest()[:8],
            "pid": pid,
            "strategy": strat,
            "region": base,
        }
        return True
    return False


def _scan_buf_codec_struct(data, targets_by_x, hits, tested, pid, base, stop_at):
    """策略 1：按 5.0.13.6005 f_007a39f0 Codec 结构（[0:8]==1,1; [0x18:0x1C]==1; [8:24]==[28:44]）高速匹配。"""
    needle = b"\x01\x00\x00\x00\x01\x00\x00\x00"
    n = len(data)
    pos = 0
    while True:
        idx = data.find(needle, pos)
        if idx < 0 or idx + 0x34 > n:
            break
        pos = idx + 4
        if idx & 3:
            continue
        k_read = data[idx + 0x08:idx + 0x18]
        if k_read == b"\x00" * 16:
            continue
        has_write = data[idx + 0x18:idx + 0x1C]
        if has_write == b"\x01\x00\x00\x00" and data[idx + 0x1C:idx + 0x2C] == k_read:
            if k_read not in tested:
                tested.add(k_read)
                _match_candidate_against_targets(k_read, targets_by_x, hits, pid, "codec-struct-rw", base)
                if stop_at and len(hits) >= stop_at:
                    return
        elif has_write == b"\x00\x00\x00\x00":
            m_aes, m_bt = struct.unpack_from("<II", data, idx + 0x2C)
            if 0x10000 <= m_aes < 0xFFF00000 and 0x10000 <= m_bt < 0xFFF00000:
                if k_read not in tested:
                    tested.add(k_read)
                    _match_candidate_against_targets(k_read, targets_by_x, hits, pid, "codec-struct-ro", base)
                    if stop_at and len(hits) >= stop_at:
                        return


def _scan_buf_aes128_generic(data, targets_by_x, hits, tested, pid, base, stop_at):
    """策略 2（兜底）：匹配 SQLite3MC AES128Cipher 结构。"""
    needle = b"\x10\x00\x00\x00"
    n = len(data)
    pos = 8
    while True:
        idx = data.find(needle, pos)
        if idx < 0 or idx + 24 > n:
            break
        pos = idx + 4
        if idx & 3:
            continue
        legacy, legacy_ps = struct.unpack_from("<II", data, idx - 8)
        if legacy in (0, 1) and legacy_ps in (0, 512, 1024, 2048, 4096, 8192, 16384, 32768, 65536):
            cand = data[idx + 4:idx + 20]
            if cand != b"\x00" * 16 and len(set(cand)) >= 6 and cand not in tested:
                tested.add(cand)
                _match_candidate_against_targets(cand, targets_by_x, hits, pid, "aes128cipher-struct", base)
                if stop_at and len(hits) >= stop_at:
                    return


def scan_active_accounts(data_root=None, targets_by_x=None, pid_filter=0, fallback_scan=True, stop_on_first_per_proc=True):
    """
    单趟扫描运行中的同会话 WXWork.exe，同时匹配全部候选账号的 X 指纹。
    返回 (hits_dict_by_account_id, stats_dict)。
    注：每个已登录的 WXWork.exe 进程只持有自己登录的那 1 个账号的密钥；多开时多个进程各自命中各自账号。
    """
    t0 = time.time()
    if targets_by_x is None:
        if not data_root:
            data_root = get_wxwork_data_root()
        targets_by_x = discover_account_targets(data_root)
    procs = list_wxwork_processes(same_session_only=True)
    if pid_filter:
        procs = [p for p in procs if p["pid"] == pid_filter]

    hits = {}
    tested = set()
    total_regions = 0
    total_bytes = 0
    scanned_pids = []

    if not targets_by_x or not procs:
        return hits, {
            "procs": procs,
            "targets": len(targets_by_x),
            "scanned_pids": [],
            "scanned_regions": 0,
            "scanned_mb": 0.0,
            "unique_candidates": 0,
            "elapsed": time.time() - t0,
        }

    for p in procs:
        pid = p["pid"]
        h = kernel32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_VM_READ, False, pid)
        if not h:
            h = kernel32.OpenProcess(PROCESS_QUERY_INFORMATION | PROCESS_VM_READ, False, pid)
        if not h:
            continue
        scanned_pids.append(pid)
        before_hits = len(hits)
        stop_at = (before_hits + 1) if stop_on_first_per_proc else len(targets_by_x)
        try:
            regions = enum_private_rw_regions(h)
            bufs = []
            for base, size in regions:
                data = read_memory(h, base, size)
                if not data:
                    continue
                total_regions += 1
                total_bytes += len(data)
                _scan_buf_codec_struct(data, targets_by_x, hits, tested, pid, base, stop_at)
                if len(hits) >= stop_at:
                    break
                if fallback_scan:
                    bufs.append((base, data))
            if len(hits) == before_hits and fallback_scan:
                for base, data in bufs:
                    _scan_buf_aes128_generic(data, targets_by_x, hits, tested, pid, base, stop_at)
                    if len(hits) >= stop_at:
                        break
        finally:
            kernel32.CloseHandle(h)

    return hits, {
        "procs": procs,
        "targets": len(targets_by_x),
        "scanned_pids": scanned_pids,
        "scanned_regions": total_regions,
        "scanned_mb": round(total_bytes / 1048576.0, 2),
        "unique_candidates": len(tested),
        "elapsed": round(time.time() - t0, 3),
    }


def save_keyfile(path, raw_key):
    """把密钥（十六进制一行）写到 path，再把文件收紧到当前用户独占；收紧失败会抛 RuntimeError。"""
    os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
    with open(path, "w", encoding="ascii", newline="\n") as f:
        f.write(raw_key.hex() + "\n")
    restrict_path_acl(path)


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--db", help="单目标模式：目标加密数据库路径（仅读前 4096 字节作验证）")
    ap.add_argument("--out", help="单目标模式：输出 16 字节派生密钥的本地 keyfile 路径")
    ap.add_argument("--scan-active", action="store_true", help="多账号模式：自动发现当前已登录的所有企微账号")
    ap.add_argument("--data-root", help="多账号模式：企微数据根目录（默认自动读取注册表 DataLocationPath）")
    ap.add_argument("--out-dir", help="多账号模式：保存各账号 <account_id>.rawkey 的目录")
    ap.add_argument("--pid", type=int, default=0, help="仅扫描指定 PID")
    ap.add_argument("--fallback-scan", action="store_true", help="策略 1 未命中时启用通用 AES128Cipher 扫描")
    a = ap.parse_args()

    if a.scan_active:
        root = a.data_root or get_wxwork_data_root()
        if not root:
            print("ERROR: cannot locate WXWork data root", file=sys.stderr)
            return 2
        hits, st = scan_active_accounts(data_root=root, pid_filter=a.pid, fallback_scan=a.fallback_scan)
        print("data_root=%s targets=%d procs=%d scanned_MB=%.1f elapsed=%.2fs active_hits=%d" % (
            root, st["targets"], len(st["procs"]), st["scanned_mb"], st["elapsed"], len(hits)))
        for acct_id, h in sorted(hits.items()):
            extra = ""
            if a.out_dir:
                kf = os.path.join(a.out_dir, f"{acct_id}.rawkey")
                save_keyfile(kf, h["raw_key"])
                extra = f" saved={kf}"
            print("  [ACTIVE] account=%s pid=%d strategy=%s X=%s key_len=16 sha256[:8]=%s%s" % (
                acct_id, h["pid"], h["strategy"], h["x_hex"], h["key_sha256_8"], extra))
        return 0 if hits else 1

    if not a.db or not a.out:
        ap.error("单目标模式需要 --db 和 --out，或使用 --scan-active")

    with open(a.db, "rb") as f:
        page1 = f.read(4096)
    if len(page1) < 4096 or page1[:16] == HDR:
        print("ERROR: invalid or plaintext db", file=sys.stderr)
        return 2
    target_x = page1[:8]
    print("target db=%s  X=%s  plain_hdr_frag=%s" % (os.path.basename(a.db), target_x.hex(), page1[16:24].hex()))
    targets = {
        target_x: {
            "account_id": "target",
            "account_dir": os.path.dirname(os.path.dirname(os.path.abspath(a.db))),
            "data_dir": os.path.dirname(os.path.abspath(a.db)),
            "message_db": a.db,
            "x_bytes": target_x,
            "x_hex": target_x.hex(),
            "page1": page1,
        }
    }
    hits, st = scan_active_accounts(targets_by_x=targets, pid_filter=a.pid, fallback_scan=a.fallback_scan)
    if "target" not in hits:
        print("NOT FOUND: scanned_regions=%d scanned_MB=%.1f unique_candidates=%d elapsed=%.2fs" % (
            st["scanned_regions"], st["scanned_mb"], st["unique_candidates"], st["elapsed"]), file=sys.stderr)
        return 1
    h = hits["target"]
    save_keyfile(a.out, h["raw_key"])
    print("KEY FOUND & VERIFIED!")
    print("  pid=%d strategy=%s region=0x%x" % (h["pid"], h["strategy"], h["region"]))
    print("  key_len=16 bytes  sha256[:8]=%s  X=%s" % (h["key_sha256_8"], target_x.hex()))
    print("  scanned_regions=%d scanned_MB=%.1f unique_candidates=%d elapsed=%.2fs" % (
        st["scanned_regions"], st["scanned_mb"], st["unique_candidates"], st["elapsed"]))
    print("  saved keyfile -> %s (ACL restricted to current user)" % a.out)
    return 0


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    sys.exit(main())
