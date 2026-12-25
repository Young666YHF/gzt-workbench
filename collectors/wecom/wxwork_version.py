#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
wxwork_version.py —— 读一个可执行文件的文件版本，用来知道企业微信客户端是哪一版。

read_file_version(path) 通过 ctypes 调 version.dll（GetFileVersionInfoSizeW、GetFileVersionInfoW、
VerQueryValueW 取根块），返回 "主版本.次版本.内部版本.修订"，例：5.0.16.6016。
文件不存在、不是可执行文件、没有版本资源、读不出来，一律返回空串；不为此起 PowerShell。
"""
import ctypes
import os

_SIGNATURE = 0xFEEF04BD


class VS_FIXEDFILEINFO(ctypes.Structure):
    _fields_ = [
        ("dwSignature", ctypes.c_uint32),
        ("dwStrucVersion", ctypes.c_uint32),
        ("dwFileVersionMS", ctypes.c_uint32),
        ("dwFileVersionLS", ctypes.c_uint32),
        ("dwProductVersionMS", ctypes.c_uint32),
        ("dwProductVersionLS", ctypes.c_uint32),
        ("dwFileFlagsMask", ctypes.c_uint32),
        ("dwFileFlags", ctypes.c_uint32),
        ("dwFileOS", ctypes.c_uint32),
        ("dwFileType", ctypes.c_uint32),
        ("dwFileSubtype", ctypes.c_uint32),
        ("dwFileDateMS", ctypes.c_uint32),
        ("dwFileDateLS", ctypes.c_uint32),
    ]


def _load_version_dll():
    version = ctypes.WinDLL("version")
    version.GetFileVersionInfoSizeW.argtypes = [ctypes.c_wchar_p, ctypes.POINTER(ctypes.c_uint32)]
    version.GetFileVersionInfoSizeW.restype = ctypes.c_uint32
    version.GetFileVersionInfoW.argtypes = [ctypes.c_wchar_p, ctypes.c_uint32, ctypes.c_uint32, ctypes.c_void_p]
    version.GetFileVersionInfoW.restype = ctypes.c_int
    version.VerQueryValueW.argtypes = [ctypes.c_void_p, ctypes.c_wchar_p, ctypes.POINTER(ctypes.c_void_p), ctypes.POINTER(ctypes.c_uint32)]
    version.VerQueryValueW.restype = ctypes.c_int
    return version


_version = _load_version_dll()


def read_file_version(path):
    """可执行文件的文件版本（四个数字，点分）；读不到返回空串。"""
    # 读版本只是为了让原因句里有个版本号，任何失败都不该让一次采集停下来。
    # pylint: disable=broad-except
    try:
        if not path or not os.path.isfile(path):
            return ""
        size = _version.GetFileVersionInfoSizeW(path, None)
        if not size:
            return ""
        data = ctypes.create_string_buffer(size)
        if not _version.GetFileVersionInfoW(path, 0, size, data):
            return ""
        pointer = ctypes.c_void_p()
        length = ctypes.c_uint32()
        if not _version.VerQueryValueW(ctypes.addressof(data), "\\", ctypes.byref(pointer), ctypes.byref(length)):
            return ""
        if not pointer.value or length.value < ctypes.sizeof(VS_FIXEDFILEINFO):
            return ""
        info = ctypes.cast(pointer, ctypes.POINTER(VS_FIXEDFILEINFO)).contents
        if info.dwSignature != _SIGNATURE:
            return ""
        return "%d.%d.%d.%d" % (
            info.dwFileVersionMS >> 16,
            info.dwFileVersionMS & 0xFFFF,
            info.dwFileVersionLS >> 16,
            info.dwFileVersionLS & 0xFFFF,
        )
    except Exception:
        return ""
