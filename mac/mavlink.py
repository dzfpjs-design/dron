#!/usr/bin/env python3
"""Minimal MAVLink v2 decoder for documented X500-compatible telemetry.

CRC extras are from the public MAVLink common dialect (not a Huace private
document). CHCNAV states the X500 is built on the universal MAVLink
protocol; message set and ports still have to be confirmed on the aircraft
or with Huace support. Unknown messages are ignored.
"""
from __future__ import annotations

import struct
from typing import Iterator

# CRC_EXTRA from MAVLink common.xml
CRC_EXTRA = {
    0: 50,      # HEARTBEAT
    24: 24,     # GPS_RAW_INT
    30: 39,     # ATTITUDE
    33: 104,    # GLOBAL_POSITION_INT
    147: 154,   # BATTERY_STATUS
    253: 83,    # STATUSTEXT
    285: 137,   # GIMBAL_DEVICE_ATTITUDE_STATUS (common.xml)
}

X25 = 0xFFFF


def crc_accumulate(data: bytes, crc: int = X25) -> int:
    for b in data:
        tmp = b ^ (crc & 0xFF)
        tmp ^= (tmp << 4) & 0xFF
        crc = ((crc >> 8) ^ (tmp << 8) ^ (tmp << 3) ^ (tmp >> 4)) & 0xFFFF
    return crc


def decode_messages(buf: bytearray) -> Iterator[dict]:
    """Consume complete MAVLink v1/v2 frames from a mutable buffer."""
    while True:
        if len(buf) < 8:
            return
        # Hunt for STX
        idx = -1
        for i, b in enumerate(buf):
            if b in (0xFD, 0xFE):
                idx = i
                break
        if idx < 0:
            buf.clear()
            return
        if idx:
            del buf[:idx]
        if buf[0] == 0xFD:
            if len(buf) < 12:
                return
            plen = buf[1]
            incompat = buf[2]
            sig = 13 if (incompat & 0x01) else 0
            frame_len = 10 + plen + 2 + sig
            if len(buf) < frame_len:
                return
            frame = bytes(buf[:frame_len])
            del buf[:frame_len]
            msgid = frame[7] | (frame[8] << 8) | (frame[9] << 16)
            payload = frame[10 : 10 + plen]
            rx_crc = struct.unpack_from("<H", frame, 10 + plen)[0]
            crc = crc_accumulate(frame[1:10 + plen])
            extra = CRC_EXTRA.get(msgid)
            if extra is not None:
                crc = crc_accumulate(bytes([extra]), crc)
            if extra is not None and crc != rx_crc:
                continue
            msg = _parse(msgid, payload)
            if msg:
                msg["sysid"] = frame[5]
                msg["compid"] = frame[6]
                msg["msgid"] = msgid
                yield msg
        else:
            # MAVLink v1
            if len(buf) < 8:
                return
            plen = buf[1]
            frame_len = 6 + plen + 2
            if len(buf) < frame_len:
                return
            frame = bytes(buf[:frame_len])
            del buf[:frame_len]
            msgid = frame[5]
            payload = frame[6 : 6 + plen]
            rx_crc = struct.unpack_from("<H", frame, 6 + plen)[0]
            crc = crc_accumulate(frame[1:6 + plen])
            extra = CRC_EXTRA.get(msgid)
            if extra is not None:
                crc = crc_accumulate(bytes([extra]), crc)
            if extra is not None and crc != rx_crc:
                continue
            msg = _parse(msgid, payload)
            if msg:
                msg["sysid"] = frame[3]
                msg["compid"] = frame[4]
                msg["msgid"] = msgid
                yield msg


def _u24(payload: bytes, off: int) -> int:
    return payload[off] | (payload[off + 1] << 8) | (payload[off + 2] << 16)


def _parse(msgid: int, payload: bytes) -> dict | None:
    try:
        if msgid == 0 and len(payload) >= 9:
            typ, autopilot, base_mode, custom, system_status = struct.unpack_from("<IBBBB", payload, 4)
            return {"type": "heartbeat", "mav_type": typ, "autopilot": autopilot, "system_status": system_status}
        if msgid == 24 and len(payload) >= 30:
            # time_usec u64, fix_type u8, lat i32, lon i32, alt i32 (mm), ...
            time_usec, = struct.unpack_from("<Q", payload, 0)
            # After time_usec: fix might be at different offsets; classic GPS_RAW_INT:
            # 0 time_usec, 8 lat, 12 lon, 16 alt, 20 eph, 22 epv, 24 vel, 26 cog, 28 fix_type, 29 satellites
            lat, lon, alt = struct.unpack_from("<iii", payload, 8)
            fix, sats = payload[28], payload[29] if len(payload) > 29 else 0
            return {
                "type": "gps",
                "gps_unix_usec_raw": int(time_usec),
                "latitude_deg": lat / 1e7,
                "longitude_deg": lon / 1e7,
                "alt_msl_m": alt / 1000.0,
                "fix_type": int(fix),
                "satellites": int(sats),
            }
        if msgid == 33 and len(payload) >= 28:
            # time_boot_ms, lat, lon, alt (mm AMSL), relative_alt, vx, vy, vz, hdg
            time_boot_ms, lat, lon, alt, rel, vx, vy, vz, hdg = struct.unpack_from("<IiiiihhhH", payload, 0)
            return {
                "type": "gps",
                "gps_unix_usec_raw": int(time_boot_ms) * 1000,
                "latitude_deg": lat / 1e7,
                "longitude_deg": lon / 1e7,
                "alt_msl_m": alt / 1000.0,
                "course_over_ground_deg": (hdg / 100.0) if hdg != 65535 else float("nan"),
                "source": "GLOBAL_POSITION_INT",
            }
        if msgid == 30 and len(payload) >= 28:
            time_boot_ms, roll, pitch, yaw, _, _, _ = struct.unpack_from("<Iffffff", payload, 0)
            def deg(r):
                return r * 180.0 / 3.141592653589793
            return {
                "type": "body",
                "fc_boot_ms": int(time_boot_ms),
                "roll_deg": deg(roll),
                "pitch_deg": deg(pitch),
                "yaw_deg": deg(yaw),
            }
        if msgid == 285 and len(payload) >= 4 + 16:
            # time_boot_ms, q[4]
            time_boot_ms, = struct.unpack_from("<I", payload, 0)
            qw, qx, qy, qz = struct.unpack_from("<ffff", payload, 4)
            return {
                "type": "gimbal",
                "gimbal_boot_ms": int(time_boot_ms),
                "qw": qw, "qx": qx, "qy": qy, "qz": qz,
                "note": "quaternion stored; optical axis still uses the app's estimated-nadir convention, not raw Euler.",
            }
    except struct.error:
        return None
    return None
