#!/usr/bin/env python3
"""启动本地播放服务并打开浏览器。只需 Python 3，不需要 Node。

新版本带 OSGB 导入和实时接入 API。旧实现保存在 launch_legacy.py。
"""
from __future__ import annotations

from product_server import main

if __name__ == "__main__":
    main()
