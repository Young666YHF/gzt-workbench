#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
wxwork_acl.py —— 把一个目录或文件收紧到当前用户独占，按安全标识符，不按用户名。

restrict_path_acl(path) 是整个工具里唯一改权限的地方，别的代码都调它：
  1. whoami.exe /user /fo csv /nh
     取当前用户的安全标识符（S-1-5-...），每个进程只取一次
  2. icacls.exe <path> /inheritance:r /grant:r <授权> /Q
     去掉继承来的权限，只留这个标识符的完全控制
       目录：<授权> 是 *<SID>:(OI)(CI)F，以后建在里面的子对象继承这一条
       文件：<授权> 是 *<SID>:F

文件不带 (OI)(CI)：实测在 Windows 11 上，对文件用 *<SID>:(OI)(CI)F 时 icacls 退出码是 0，
结果却是空的权限列表，文件连本人也读不了（test_acl.py 里有真实调用钉着这一点）。

两个程序都按 SystemRoot 下的完整路径启动，参数以列表传入，不经过 shell，不弹窗口。
退出码不是 0、取不到标识符、程序起不来，都抛 RuntimeError，由调用的一方当作出错处理，不静默放过。
"""
import csv
import io
import os
import re
import subprocess

CREATE_NO_WINDOW = 0x08000000
_SID_RE = re.compile(r"^S-1-\d+(?:-\d+)+$")
_cached_sid = None


def system_dir():
    return os.environ.get("SystemRoot", r"C:\Windows")


def whoami_path():
    return os.path.join(system_dir(), "System32", "whoami.exe")


def icacls_path():
    return os.path.join(system_dir(), "System32", "icacls.exe")


def clear_cached_sid():
    global _cached_sid
    _cached_sid = None


def run_tool(exe_path, args):
    """启动一个系统程序，等它结束，返回 CompletedProcess。"""
    return subprocess.run(
        [exe_path] + list(args),
        capture_output=True, check=False, creationflags=CREATE_NO_WINDOW,
    )


def _text(data):
    if isinstance(data, bytes):
        return data.decode("mbcs", "replace")
    return data or ""


def _check(done, exe_path):
    if done.returncode != 0:
        detail = (_text(done.stderr).strip() or _text(done.stdout).strip())[-300:]
        raise RuntimeError("%s exited with code %d: %s" % (os.path.basename(exe_path), done.returncode, detail))


def parse_sid_from_csv(text):
    """从 whoami /user /fo csv /nh 的输出里取安全标识符；取不到返回 None。"""
    for row in csv.reader(io.StringIO(text)):
        for field in row:
            field = field.strip()
            if _SID_RE.match(field):
                return field
    return None


def get_current_sid(run=None):
    """当前用户的安全标识符。whoami 失败时抛 RuntimeError。"""
    global _cached_sid
    if _cached_sid is None:
        run = run or run_tool
        exe = whoami_path()
        try:
            done = run(exe, ["/user", "/fo", "csv", "/nh"])
        except OSError as e:
            raise RuntimeError("cannot start %s: %s" % (exe, e)) from e
        _check(done, exe)
        sid = parse_sid_from_csv(_text(done.stdout))
        if not sid:
            raise RuntimeError("whoami did not report a security identifier")
        _cached_sid = sid
    return _cached_sid


def grant_argument(path, sid):
    """icacls 的授权参数：目录带继承标志，文件不带。"""
    if os.path.isdir(path):
        return "*%s:(OI)(CI)F" % sid
    return "*%s:F" % sid


def restrict_path_acl(path, run=None, sid=None):
    """把 path（目录或文件）收紧到当前用户独占。成功返回所用标识符，失败抛 RuntimeError。"""
    run = run or run_tool
    if sid is None:
        sid = get_current_sid(run)
    path = os.path.abspath(path)
    exe = icacls_path()
    args = [path, "/inheritance:r", "/grant:r", grant_argument(path, sid), "/Q"]
    try:
        done = run(exe, args)
    except OSError as e:
        raise RuntimeError("cannot start %s: %s" % (exe, e)) from e
    _check(done, exe)
    return sid
