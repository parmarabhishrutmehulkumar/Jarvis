"""Windows storage discovery. A discovered mount is never a permission grant."""

from __future__ import annotations

import ctypes
import hashlib
import os
import shutil
import struct
from pathlib import Path
from ctypes import wintypes


KNOWN_FOLDERS = {
    "desktop": ("Desktop", "{B4BFCC3A-DB2C-424C-B029-7FE99A87C641}"),
    "documents": ("Documents", "{FDD39AD0-238F-46AF-ADB4-6C85480369C7}"),
    "downloads": ("Downloads", "{374DE290-123F-4565-9164-39C4925E467B}"),
    "pictures": ("Pictures", "{33E28130-4E1E-4676-835A-98395C3BC3BB}"),
    "music": ("Music", "{4BD8D571-6D19-48D3-BE97-422220080E43}"),
    "videos": ("Videos", "{18989B1D-99B5-455B-841C-AB7C74E4DDFC}"),
}


def known_folders() -> dict[str, Path]:
    found = {}
    for key, (name, identifier) in KNOWN_FOLDERS.items():
        path = Path.home() / name
        if os.name == "nt":
            guid = (ctypes.c_byte * 16)()
            value = ctypes.c_wchar_p()
            ole = ctypes.windll.ole32
            if ole.CLSIDFromString(identifier, ctypes.byref(guid)) == 0:
                # DONT_VERIFY: ask for the configured path without creating or accessing it.
                result = ctypes.windll.shell32.SHGetKnownFolderPath(
                    ctypes.byref(guid), 0x4000, None, ctypes.byref(value))
                try:
                    if result == 0 and value.value:
                        path = Path(value.value)
                finally:
                    if value:
                        ole.CoTaskMemFree(value)
        found[key] = path
    return found


def volume_id(path: Path) -> str | None:
    if os.name != "nt":
        return None
    kernel = ctypes.windll.kernel32
    mount = ctypes.create_unicode_buffer(32768)
    identifier = ctypes.create_unicode_buffer(64)
    if (kernel.GetVolumePathNameW(str(path), mount, len(mount))
            and kernel.GetVolumeNameForVolumeMountPointW(mount, identifier, len(identifier))):
        return identifier.value
    return None


def volume_key(identifier: str | None) -> str | None:
    return "volume_" + hashlib.sha256(identifier.casefold().encode()).hexdigest()[:20] if identifier else None


def _volume_mounts(kernel) -> set[str]:
    first = kernel.FindFirstVolumeW
    first.argtypes = (wintypes.LPWSTR, wintypes.DWORD)
    first.restype = wintypes.HANDLE
    kernel.FindNextVolumeW.argtypes = (wintypes.HANDLE, wintypes.LPWSTR, wintypes.DWORD)
    kernel.FindVolumeClose.argtypes = (wintypes.HANDLE,)
    name = ctypes.create_unicode_buffer(64)
    handle = first(name, len(name))
    if handle in (None, ctypes.c_void_p(-1).value):
        return set()
    mounts = set()
    try:
        while True:
            paths = ctypes.create_unicode_buffer(32768)
            returned = wintypes.DWORD()
            if kernel.GetVolumePathNamesForVolumeNameW(name, paths, len(paths), ctypes.byref(returned)):
                mounts.update(path for path in paths[:returned.value].split("\0") if path)
            if not kernel.FindNextVolumeW(handle, name, len(name)):
                return mounts
    finally:
        kernel.FindVolumeClose(handle)


class _DiskExtent(ctypes.Structure):
    _fields_ = [("disk", wintypes.DWORD), ("offset", ctypes.c_longlong), ("length", ctypes.c_longlong)]


class _VolumeExtents(ctypes.Structure):
    _fields_ = [("count", wintypes.DWORD), ("extents", _DiskExtent * 1)]


def _device_details(identifier: str | None) -> dict:
    result = {"physicalDisks": None, "bus": None, "external": None}
    if not identifier:
        return result
    try:
        import win32file
        handle = win32file.CreateFile(identifier.rstrip("\\"), 0, 7, None, 3, 0, None)
    except (ImportError, OSError):
        return result
    try:
        try:
            data = win32file.DeviceIoControl(handle, 0x00560000, None, 4096)
            count = struct.unpack_from("<I", data)[0]
            offset, extent_size = _VolumeExtents.extents.offset, ctypes.sizeof(_DiskExtent)
            if offset + count * extent_size <= len(data):
                result["physicalDisks"] = sorted({struct.unpack_from("<I", data, offset + index * extent_size)[0]
                                                  for index in range(count)})
        except (OSError, struct.error):
            pass
        try:
            data = win32file.DeviceIoControl(handle, 0x002D1400, bytes(12), 4096)
            bus = struct.unpack_from("<I", data, 28)[0]
            result["bus"] = {4: "ieee1394", 7: "usb", 11: "sata", 12: "sd", 13: "mmc", 17: "nvme"}.get(bus)
            if result["bus"]:
                result["external"] = bus in {4, 7, 12, 13}
        except (OSError, struct.error):
            pass
    finally:
        handle.Close()
    return result


def local_storage(roots: dict[str, Path]) -> list[dict]:
    if os.name != "nt":
        return []
    kernel = ctypes.windll.kernel32
    mask = kernel.GetLogicalDrives()
    mounts = {f"{chr(65 + index)}:\\" for index in range(26) if mask & (1 << index)}
    mounts.update(_volume_mounts(kernel))
    result = []
    root_ids = {key: volume_id(root) for key, root in roots.items()}
    for path in sorted(mounts):
        code = kernel.GetDriveTypeW(path)
        if code not in {2, 3, 5, 6}:
            continue
        label = ctypes.create_unicode_buffer(261)
        filesystem = ctypes.create_unicode_buffer(261)
        serial = ctypes.c_ulong()
        available = bool(kernel.GetVolumeInformationW(path, label, len(label), ctypes.byref(serial),
                                                      None, None, filesystem, len(filesystem)))
        id_value = volume_id(Path(path)) if available else None
        scopes = [key for key, root in roots.items()
                  if root.is_relative_to(Path(path))
                  or (id_value and root_ids[key] == id_value)]
        try:
            space = shutil.disk_usage(path) if available else None
        except OSError:
            space = None
        result.append({"mount": path, "driveType": {2: "removable", 3: "fixed", 5: "optical", 6: "ram"}[code],
                       "available": available, "label": label.value, "filesystem": filesystem.value,
                       "volumeKey": volume_key(id_value), "volumeId": id_value, "serial": serial.value if available else None,
                       "capacityBytes": space.total if space else None, "availableBytes": space.free if space else None,
                       "authorizedScopes": scopes, **_device_details(id_value)})
    return result
