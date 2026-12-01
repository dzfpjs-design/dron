#!/usr/bin/env python3
"""Standalone RTSP pull service for DroneVideoProjector.

Start: python3 mac/rtsp_ingest_server.py
Default: http://127.0.0.1:47401
"""
from __future__ import annotations

import os
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))

from rtsp_ingest import DEFAULT_PORT, serve_standalone


if __name__ == "__main__":
    port = int(os.environ.get("DRONE_INGEST_PORT", str(DEFAULT_PORT)))
    serve_standalone(port)
