#!/usr/bin/env python3
"""Temporary RTSP OPTIONS responder for LAN discovery verification. Not a real aircraft."""
from __future__ import annotations

import socket
import sys
import threading

HOST = sys.argv[1] if len(sys.argv) > 1 else "192.168.0.101"
PORT = int(sys.argv[2] if len(sys.argv) > 2 else "15554")


def handle(conn: socket.socket) -> None:
    try:
        conn.settimeout(1.0)
        data = b""
        try:
            data = conn.recv(4096)
        except OSError:
            data = b""
        cseq = b"1"
        for line in data.split(b"\r\n"):
            if line.lower().startswith(b"cseq:"):
                cseq = line.split(b":", 1)[1].strip() or b"1"
                break
        body = (
            b"RTSP/1.0 200 OK\r\n"
            b"CSeq: " + cseq + b"\r\n"
            b"Public: OPTIONS, DESCRIBE\r\n"
            b"Server: dvp-lan-verify-stub\r\n"
            b"\r\n"
        )
        conn.sendall(body)
    finally:
        try:
            conn.close()
        except OSError:
            pass


def main() -> None:
    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    sock.bind((HOST, PORT))
    sock.listen(32)
    sock.settimeout(1.0)
    print(f"stub listening on {HOST}:{PORT}", flush=True)
    try:
        while True:
            try:
                conn, _addr = sock.accept()
            except socket.timeout:
                continue
            threading.Thread(target=handle, args=(conn,), daemon=True).start()
    except KeyboardInterrupt:
        pass
    finally:
        sock.close()


if __name__ == "__main__":
    main()
