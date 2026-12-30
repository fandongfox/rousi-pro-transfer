# -*- coding: utf-8 -*-
"""Rousi Pro 转种工具 · 本地服务（Python 3 标准库，零第三方依赖）

职责：
  1. 托管静态页面 index.html / logo_clean.png / rousi-bridge.user.js
  2. 代理访问本机/局域网 qBittorrent WebUI API（登录拿 SID、拉种子、加种子）
  3. 提供浏览器桥命令队列（下发 / 轮询 / 回传 / 心跳）

仅监听 127.0.0.1，不上报任何账号信息。
"""
from __future__ import annotations

import http.cookies
import json
import os
import re
import socket
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

# PyInstaller onefile 打包后 __file__ 指向临时解压目录 _MEIPASS：
#   APP_DIR = 可写数据目录（config.json / port.txt / bridge_results.json）
#   RES_DIR = 只读静态资源目录（index.html / logo_clean.png / rousi-bridge.user.js）
FROZEN = getattr(sys, "frozen", False)
APP_DIR = os.path.dirname(sys.executable) if FROZEN else os.path.dirname(os.path.abspath(__file__))
RES_DIR = getattr(sys, "_MEIPASS", APP_DIR) if FROZEN else APP_DIR
CONFIG_PATH = os.path.join(APP_DIR, "config.json")
PORT_FILE = os.path.join(APP_DIR, "port.txt")
RESULT_FILE = os.path.join(APP_DIR, "bridge_results.json")

# 桥命令队列与结果（内存态，进程重启即清空）
CMD_QUEUE: list[dict] = []
CMD_LOCK = threading.Lock()
BRIDGE_RESULTS: dict[str, dict] = {}
BRIDGE_VERSION = ""  # 由桥心跳上报，用于识别用户是否装了最新版桥
BRIDGE_VER_HITS: dict = {}  # 版本字符串 -> 最近心跳时间戳 float（多标签页按版本聚合，取最高活跃版）
BRIDGE_CTX: dict = {}  # 桥心跳上报的当前浏览器页上下文（详情页/内核就绪）
RESULT_LOCK = threading.Lock()
LAST_HEARTBEAT = 0.0
LAST_ONLINE_QBS: list[str] = []  # 最近一次成功连通并拉到种子的 qB 名称

# 应用版本（转发台/整包发布版本，与桥最低版本解耦：仅桥逻辑变更才需用户重装桥）
APP_VERSION = "1.4.0"
BRIDGE_MIN_VER = "1.4.0"  # autoGrab 命令要求的桥最低版本
DEFAULT_GITHUB_REPO = "fandongfox/rousi-pro-transfer"
DEFAULT_GITHUB_BRANCH = "main"
UPDATE_CACHE_TTL = 600.0  # GitHub 检测结果缓存 10 分钟
_UPDATE_CACHE: dict = {"ts": 0.0, "data": None, "key": ""}

DEFAULT_CONFIG = {
    "qbs": [
        {
            "id": "qb-home",
            "name": "家nas-qb",
            "baseUrl": "http://192.168.31.5:8081",
            "username": "",
            "password": "",
        },
        {
            "id": "qb-box",
            "name": "盒子qb",
            "baseUrl": "http://69.169.105.244:8080",
            "username": "",
            "password": "",
        },
    ],
    "rousi": {
        "site": "rousi.pro",
        "publishUrl": "https://rousi.pro/upload",
        "targetQb": "",
    },
    "proxy": {
        "enabled": False,
        "url": "http://127.0.0.1:7897",
        "bypassLocal": True,
    },
    "github": {
        "repo": "",  # 形如 fandongfox/rousi-pro-transfer，留空则不启用更新检查
        "branch": DEFAULT_GITHUB_BRANCH,
    },
}

DEFAULT_PROXY = {"enabled": False, "url": "http://127.0.0.1:7897", "bypassLocal": True}
DEFAULT_GITHUB = {"repo": "", "branch": DEFAULT_GITHUB_BRANCH}

# 允许自动更新的静态文件（白名单，绝不执行远端代码，仅覆盖这些固定文件）
# 启动.bat 为 GBK 编码，不纳入自动覆盖，避免 GitHub 上的 UTF-8 版本覆盖后乱码
UPDATE_FILES = ["index.html", "rousi-bridge.user.js", "logo_clean.png", "server.py"]


# ---------------------------------------------------------------------------
# 配置读写
# ---------------------------------------------------------------------------
def load_config() -> dict:
    if not os.path.exists(CONFIG_PATH):
        save_config(DEFAULT_CONFIG)
        return json.loads(json.dumps(DEFAULT_CONFIG, ensure_ascii=False))
    try:
        with open(CONFIG_PATH, "r", encoding="utf-8") as f:
            data = json.load(f)
        if not isinstance(data, dict):
            raise ValueError("config.json 顶层不是对象")
        data.setdefault("qbs", [])
        data.setdefault("rousi", {})
        data.setdefault("proxy", dict(DEFAULT_PROXY))
        data.setdefault("github", dict(DEFAULT_GITHUB))
        for q in data.get("qbs") or []:
            if isinstance(q, dict) and q.get("baseUrl"):
                q["baseUrl"] = normalize_base_url(q.get("baseUrl"))
        return data
    except Exception as exc:  # noqa: BLE001
        print("[配置] 读取 config.json 失败，使用默认模板：", exc)
        return json.loads(json.dumps(DEFAULT_CONFIG, ensure_ascii=False))


def save_config(data: dict) -> None:
    with open(CONFIG_PATH, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False, indent=2)


def get_port() -> int:
    try:
        with open(PORT_FILE, "r", encoding="utf-8") as f:
            return int(f.read().strip())
    except Exception:  # noqa: BLE001
        return 8899


def bridge_installed() -> bool:
    return os.path.exists(os.path.join(RES_DIR, "rousi-bridge.user.js"))


def bridge_online() -> bool:
    # 放宽到 40 秒：浏览器把标签页切到后台时 setInterval 会被节流，避免误报离线
    return (time.time() - LAST_HEARTBEAT) <= 40.0


def _ver_tuple(v: str) -> tuple[int, ...]:
    """把 '1.1.9' / '1.2.0' 拆成整数元组用于语义版本比较。

    非法片段按 0 处理；长度不等时右侧补 0 对齐比较（调用方用 zip_longest 语义）。
    """
    parts = []
    for seg in str(v or "").strip().split("."):
        seg = seg.strip()
        parts.append(int(seg) if seg.isdigit() else 0)
    return tuple(parts)


def _ver_cmp_key(v: str) -> tuple[int, ...]:
    """把版本归一到固定 3 段，便于直接比较大小（右侧补 0，非法片段按 0）。"""
    t = _ver_tuple(v)
    return (t + (0, 0, 0))[: max(3, len(t))]


def active_bridge_version() -> str:
    """返回最近 40 秒内有心跳的桥中语义版本最高者；无活跃心跳返回 ''。

    避免未刷新的旧标签页（如 1.1.2）每 3 秒把已升级的 1.2.0 降级覆盖。
    """
    now = time.time()
    active = [v for v, ts in BRIDGE_VER_HITS.items() if v and (now - float(ts)) <= 40.0]
    if not active:
        return ""
    return max(active, key=_ver_cmp_key)


def normalize_base_url(raw: str) -> str:
    """规范化 qB 地址：去首尾空白/末尾斜杠，缺少协议时自动补 http://"""
    u = str(raw or "").strip().rstrip("/")
    if not u:
        return ""
    low = u.lower()
    if not (low.startswith("http://") or low.startswith("https://")):
        u = "http://" + u.lstrip("/")
    return u


def get_proxy() -> dict:
    """返回规范化的代理配置：{enabled, url, bypassLocal}。"""
    cfg = load_config()
    p = cfg.get("proxy") or {}
    return {
        "enabled": bool(p.get("enabled", False)),
        "url": str(p.get("url") or DEFAULT_PROXY["url"]).strip(),
        "bypassLocal": bool(p.get("bypassLocal", True)),
    }


def is_local_or_lan(url: str) -> bool:
    """127.0.0.1 / localhost / ::1 / 局域网私有 IP 始终直连，不走代理。"""
    try:
        host = (urllib.parse.urlparse(url).hostname or "").lower()
    except Exception:  # noqa: BLE001
        return True
    if host in ("127.0.0.1", "localhost", "::1", "0.0.0.0"):
        return True
    parts = host.split(".")
    if len(parts) == 4 and all(p.isdigit() for p in parts):
        a, b = int(parts[0]), int(parts[1])
        # 10.x / 192.168.x / 172.16~31.x / 127.x
        if a == 10 or (a == 192 and b == 168) or (a == 172 and 16 <= b <= 31) or a == 127:
            return True
    return False


def open_url(req: urllib.request.Request, timeout: float):
    """按代理配置构造 opener：本地/局域网强制直连，其余按开关决定。"""
    p = get_proxy()
    if is_local_or_lan(req.full_url):
        handlers = [urllib.request.ProxyHandler({})]
    elif p["enabled"] and p["url"]:
        handlers = [urllib.request.ProxyHandler({"http": p["url"], "https": p["url"]})]
    else:
        # 关闭时显式空代理，避免继承系统代理环境变量把局域网 qB 劫走
        handlers = [urllib.request.ProxyHandler({})]
    opener = urllib.request.build_opener(*handlers)
    return opener.open(req, timeout=timeout)


# ---------------------------------------------------------------------------
# GitHub 版本检查与一键更新（源码模式；走 /api/proxy 代理配置）
# ---------------------------------------------------------------------------
def get_github() -> dict:
    cfg = load_config()
    g = cfg.get("github") or {}
    return {
        "repo": str(g.get("repo") or "").strip().strip("/"),
        "branch": str(g.get("branch") or DEFAULT_GITHUB_BRANCH).strip() or DEFAULT_GITHUB_BRANCH,
    }


def _gh_get(url: str, timeout: float = 12.0) -> tuple[int, bytes, str]:
    """请求 GitHub API / raw，返回 (status, body_bytes, error)。走 open_url 的代理配置。"""
    req = urllib.request.Request(url, headers={
        "User-Agent": "RousiProTransfer/%s" % APP_VERSION,
        "Accept": "application/vnd.github+json",
        "Cache-Control": "no-cache",
    }, method="GET")
    try:
        with open_url(req, timeout=timeout) as resp:
            return resp.status, resp.read(), ""
    except urllib.error.HTTPError as exc:
        return exc.code, b"", "HTTP %s" % exc.code
    except Exception as exc:  # noqa: BLE001
        return 0, b"", str(exc)


def _parse_remote_version(raw: str) -> str:
    """从 'v1.5.0' / '1.5.0' / 纯文本里提取语义版本，提取不到返回 ''。"""
    m = re.search(r"v?(\d+\.\d+\.\d+)", str(raw or ""))
    return m.group(1) if m else ""


def _gh_fetch_file(repo: str, ref: str, filename: str) -> tuple[bytes, str]:
    """取仓库某文件原始字节：优先 api.github.com Contents（国内更稳），回退 raw。

    公开仓库匿名可读；返回 (bytes, error)，失败 bytes 为空。
    """
    import base64 as _b64
    url = "https://api.github.com/repos/%s/contents/%s?ref=%s" % (
        repo, urllib.parse.quote(filename), urllib.parse.quote(ref))
    st, body, err = _gh_get(url, timeout=15.0)
    if st == 200:
        try:
            obj = json.loads(body.decode("utf-8", errors="replace"))
            if obj.get("encoding") == "base64" and obj.get("content"):
                return _b64.b64decode("".join(obj["content"].split())), ""
        except Exception as exc:  # noqa: BLE001
            err = str(exc)
    # 回退 raw
    raw_url = "https://raw.githubusercontent.com/%s/%s/%s" % (
        repo, urllib.parse.quote(ref), urllib.parse.quote(filename))
    st2, body2, err2 = _gh_get(raw_url, timeout=15.0)
    if st2 == 200 and body2:
        return body2, ""
    return b"", (err or "") + " / " + (err2 or ("HTTP %s" % st2))


def check_github_update(force: bool = False) -> dict:
    """检查 GitHub 最新发布版本。任何网络异常都静默降级，绝不影响转发主流程。"""
    g = get_github()
    repo = g["repo"]
    base = {
        "enabled": bool(repo and "/" in repo),
        "repo": repo,
        "branch": g["branch"],
        "current": APP_VERSION,
        "latest": "",
        "hasUpdate": False,
        "releaseUrl": "",
        "notes": "",
        "publishedAt": "",
        "method": "",
        "error": "",
        "checkedAt": time.time(),
    }
    if not base["enabled"]:
        base["error"] = "未配置 GitHub 仓库（设置 → GitHub 更新 填写 owner/repo）"
        return base
    cache_key = "%s@%s" % (repo, g["branch"])
    if not force and _UPDATE_CACHE.get("key") == cache_key and (time.time() - _UPDATE_CACHE.get("ts", 0)) < UPDATE_CACHE_TTL:
        cached = dict(_UPDATE_CACHE.get("data") or {})
        cached["fromCache"] = True
        return cached

    latest = ""
    release_url = ""
    notes = ""
    published = ""
    method = ""
    error = ""

    # 方式一：Release API（带更新说明）
    st, body, err = _gh_get("https://api.github.com/repos/%s/releases/latest" % repo)
    if st == 200:
        try:
            rel = json.loads(body.decode("utf-8", errors="replace"))
            latest = _parse_remote_version(rel.get("tag_name") or rel.get("name") or "")
            release_url = str(rel.get("html_url") or "")
            notes = str(rel.get("body") or "")[:1500]
            published = str(rel.get("published_at") or "")
            method = "release"
        except Exception as exc:  # noqa: BLE001
            error = "解析 Release 失败：%s" % exc
    else:
        error = "Release API：%s" % (err or ("HTTP %s" % st))

    # 方式二：回退 VERSION 文件（无 Release 或 API 失败时）
    if not latest:
        ver_blob, err2 = _gh_fetch_file(repo, g["branch"], "VERSION")
        if ver_blob:
            latest = _parse_remote_version(ver_blob.decode("utf-8", errors="replace"))
            if latest:
                method = "version"
                release_url = "https://github.com/%s" % repo
                error = ""
        if not latest:
            error = (error + "；" if error else "") + ("VERSION 文件：%s" % (err2 or "未取到"))

    base.update({
        "latest": latest,
        "hasUpdate": bool(latest and _ver_cmp_key(latest) > _ver_cmp_key(APP_VERSION)),
        "releaseUrl": release_url,
        "notes": notes,
        "publishedAt": published,
        "method": method,
        "error": "" if latest else error,
        "fromCache": False,
    })
    _UPDATE_CACHE.update({"ts": time.time(), "data": dict(base), "key": cache_key})
    return base


def _validate_update_file(name: str, blob: bytes) -> str:
    """校验下载的文件合法，返回空串表示通过，否则返回中文错误。"""
    if not blob or len(blob) < 20:
        return "文件为空或过小"
    low = blob[:200].lower()
    if b"404: not found" in low or b"<title>404" in low:
        return "GitHub 返回 404（文件不存在或分支不对）"
    if name == "index.html":
        if b"<html" not in low or b"rousi" not in low:
            return "index.html 内容异常"
    elif name == "rousi-bridge.user.js":
        if b"==userscript==" not in low or b"BRIDGE_VER" not in blob:
            return "桥脚本内容异常"
    elif name == "server.py":
        if b"def main(" not in blob or b"APP_VERSION" not in blob:
            return "server.py 内容异常"
    elif name == "logo_clean.png":
        if not blob.startswith(b"\x89PNG"):
            return "logo 不是有效 PNG"
    elif name == "启动.bat":
        if b"server.py" not in blob:
            return "启动.bat 内容异常"
    return ""


def apply_github_update() -> dict:
    """从 GitHub 拉取并覆盖白名单文件（先全部下载校验通过再落盘），必要时重启本地服务。"""
    g = get_github()
    repo = g["repo"]
    if not (repo and "/" in repo):
        return {"ok": False, "error": "未配置 GitHub 仓库", "restart": False}
    # 优先用 Release tag 对应的文件，保证与 tag 版本一致；否则用分支
    ref = g["branch"]
    st, body, _ = _gh_get("https://api.github.com/repos/%s/releases/latest" % repo)
    if st == 200:
        try:
            rel = json.loads(body.decode("utf-8", errors="replace"))
            tag = str(rel.get("tag_name") or "").strip()
            if tag:
                ref = tag
        except Exception:  # noqa: BLE001
            pass

    downloaded: dict[str, bytes] = {}
    for name in UPDATE_FILES:
        blob, err = _gh_fetch_file(repo, ref, name)
        if not blob:
            return {"ok": False, "error": "拉取 %s 失败：%s" % (name, err or "网络错误"), "restart": False}
        bad = _validate_update_file(name, blob)
        if bad:
            return {"ok": False, "error": "%s 校验失败：%s（已中止，未改动任何本地文件）" % (name, bad), "restart": False}
        downloaded[name] = blob

    # 全部校验通过后，先备份再覆盖
    stamp = time.strftime("%Y%m%d_%H%M%S")
    backup_dir = os.path.join(APP_DIR, "backup_" + stamp)
    try:
        os.makedirs(backup_dir, exist_ok=True)
        for name in UPDATE_FILES:
            src = os.path.join(RES_DIR if name != "port.txt" else APP_DIR, name)
            if os.path.isfile(src):
                with open(src, "rb") as f:
                    old = f.read()
                with open(os.path.join(backup_dir, name), "wb") as f:
                    f.write(old)
    except Exception:  # noqa: BLE001
        pass  # 备份失败不阻断更新

    restart = False
    for name, blob in downloaded.items():
        target = os.path.join(RES_DIR if name != "port.txt" else APP_DIR, name)
        tmp = target + ".new"
        try:
            with open(tmp, "wb") as f:
                f.write(blob)
                f.flush()
                os.fsync(f.fileno())
            os.replace(tmp, target)
            if name == "server.py":
                restart = True
        except Exception as exc:  # noqa: BLE001
            try:
                if os.path.exists(tmp):
                    os.remove(tmp)
            except Exception:  # noqa: BLE001
                pass
            return {"ok": False, "error": "写入 %s 失败：%s" % (name, exc), "restart": False}

    _UPDATE_CACHE.update({"ts": 0.0, "data": None, "key": ""})  # 清空缓存，重启后重新检测
    new_ver = latest_version_from(downloaded) or _parse_remote_version(
        downloaded.get("server.py", b"").decode("utf-8", errors="replace"))
    if restart:
        threading.Timer(0.6, _restart_self).start()
    return {
        "ok": True,
        "restart": restart,
        "version": new_ver,
        "backup": os.path.basename(backup_dir),
        "bridgeUpdated": b"BRIDGE_VER" in downloaded.get("rousi-bridge.user.js", b""),
    }


def latest_version_from(files: dict[str, bytes]) -> str:
    s = files.get("rousi-bridge.user.js", b"").decode("utf-8", errors="replace")
    m = re.search(r"@version\s+(\d+\.\d+\.\d+)", s)
    return m.group(1) if m else ""


def _restart_self() -> None:
    """拉起独立监视进程：等旧进程释放端口后重启新版本，最后自身退出。"""
    port = get_port()
    script = os.path.abspath(__file__)
    cmd_repr = repr([sys.executable] if FROZEN else [sys.executable, script])
    cwd_repr = repr(APP_DIR)
    watcher = (
        "import time,subprocess,socket,sys;"
        "p=%d;t=time.time()\n"
        "while time.time()-t<12:\n"
        "    s=socket.socket();s.settimeout(0.3)\n"
        "    rc=s.connect_ex(('127.0.0.1',p));s.close()\n"
        "    if rc!=0: break\n"
        "    time.sleep(0.2)\n"
        "time.sleep(0.3)\n"
        "subprocess.Popen(%s, cwd=%s, close_fds=True)\n"
    ) % (port, cmd_repr, cwd_repr)
    flags = getattr(subprocess, "DETACHED_PROCESS", 0) | getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0)
    try:
        subprocess.Popen([sys.executable, "-c", watcher], creationflags=flags, close_fds=True)
    except Exception as exc:  # noqa: BLE001
        print("[更新] 拉起重启监视进程失败：", exc)
        return
    os._exit(0)


# ---------------------------------------------------------------------------
# qBittorrent WebUI 代理
# ---------------------------------------------------------------------------
def qb_request(
    base_url: str,
    path: str,
    form: dict[str, str] | None = None,
    sid: str | None = None,
    timeout: float = 8.0,
) -> tuple[int, str, str]:
    """返回 (http_status, body, sid_cookie)。异常时 status=0，body 为中文错误。"""
    url = normalize_base_url(base_url) + path
    data = urllib.parse.urlencode(form or {}).encode("utf-8") if form is not None else None
    headers = {"User-Agent": "RousiProTransfer/1.0"}
    if sid:
        headers["Cookie"] = "SID=" + sid
    if data is not None:
        headers["Content-Type"] = "application/x-www-form-urlencoded"
    req = urllib.request.Request(url, data=data, headers=headers, method="POST" if data is not None else "GET")
    try:
        with open_url(req, timeout=timeout) as resp:
            raw = resp.read().decode("utf-8", errors="replace")
            cookie_hdr = resp.headers.get("Set-Cookie", "")
            jar = http.cookies.SimpleCookie()
            try:
                jar.load(cookie_hdr)
            except http.cookies.CookieError:
                pass
            new_sid = jar["SID"].value if "SID" in jar else sid
            return resp.status, raw, new_sid or ""
    except urllib.error.HTTPError as exc:
        if exc.code in (401, 403):
            return exc.code, "用户名或密码错误（未授权）", ""
        return exc.code, "qB 返回错误 HTTP %s" % exc.code, ""
    except urllib.error.URLError as exc:
        reason = getattr(exc, "reason", exc)
        return 0, "连接失败：%s（请检查地址、端口与网络）" % reason, ""
    except TimeoutError:
        return 0, "连接超时（%.0f 秒），请检查 qB 是否在线" % timeout, ""
    except Exception as exc:  # noqa: BLE001
        return 0, "请求失败：%s" % exc, ""


def qb_login(base_url: str, username: str, password: str) -> tuple[str, str]:
    """登录 qB，返回 (sid, error)。"""
    base_url = normalize_base_url(base_url)
    if not base_url:
        return "", "未填写 qB 地址"
    status, body, sid = qb_request(
        base_url,
        "/api/v2/auth/login",
        {"username": username, "password": password},
    )
    if status == 200 and sid:
        # qB 登录成功时 body 为 "Ok."
        if "FAILED" in body.upper():
            return "", "用户名或密码错误"
        return sid, ""
    if status == 200 and not sid:
        return "", "登录响应缺少 SID Cookie，请确认是 qBittorrent WebUI 地址"
    return "", body or "登录失败"


def qb_export_torrent(qb: dict, info_hash: str) -> tuple[bytes, str]:
    """从 qB 导出指定 hash 的 .torrent 原始字节。失败返回 (b"", 中文错误)。"""
    info_hash = str(info_hash or "").strip().lower()
    if not re.fullmatch(r"[0-9a-f]{40}", info_hash):
        return b"", "种子 hash 格式无效"
    sid, err = qb_login(qb.get("baseUrl", ""), qb.get("username", ""), qb.get("password", ""))
    if err:
        return b"", err
    url = normalize_base_url(qb.get("baseUrl", "")) + "/api/v2/torrents/export?hash=" + info_hash
    req = urllib.request.Request(
        url,
        headers={"User-Agent": "RousiProTransfer/1.0", "Cookie": "SID=" + sid},
        method="GET",
    )
    try:
        with open_url(req, timeout=12) as resp:
            raw = resp.read()
            if resp.status != 200:
                return b"", "qB 导出种子失败 HTTP %s" % resp.status
            # .torrent 是 bencode 字典，必以 b'd' 开头；HTML 错误页不会
            if not raw or not raw.startswith(b"d"):
                return b"", "qB 返回的不是有效 .torrent 文件（可能种子已不在该 qB 中）"
            return raw, ""
    except urllib.error.HTTPError as exc:
        return b"", "qB 导出种子失败 HTTP %s" % exc.code
    except Exception as exc:  # noqa: BLE001
        return b"", "导出种子请求失败：%s" % exc


def infer_site(t: dict) -> str:
    """从 tracker / 标签 / 评论推断源站，推断不到返回空串。"""
    haystack = " ".join(
        str(t.get(k, "") or "")
        for k in ("tracker", "tags", "comment", "name")
    ).lower()
    rules = [
        ("m-team", "M-Team"), ("mteam", "M-Team"),
        ("hhclub", "HHClub"),
        ("ubits", "UBits"),
        ("pterclub", "猫站 PeterClub"), ("pter", "猫站 PeterClub"),
        ("zmp", "织梦 ZMPT"), ("zmpt", "织梦 ZMPT"),
        ("qingwa", "青蛙 QingWa"), ("青蛙", "青蛙 QingWa"),
        ("jiayuan", "家园"), ("家园", "家园"),
        ("renren", "人人"), ("人人", "人人"),
    ]
    for key, label in rules:
        if key in haystack:
            return label
    return ""


def infer_detail_url(t: dict) -> str:
    """从 qB 的 comment / url 字段提取源站详情页链接（很多 PT 站下载种子时写入详情页 URL）。"""
    import re
    for k in ("comment", "url"):
        val = str(t.get(k, "") or "").strip()
        # 字段可能是一整段文字，从中找出第一个 http(s) 详情页链接
        for m in re.findall(r"https?://[^\s\"'<>]+", val):
            if re.search(r"details?\.php|torrents?/|/detail|/torrent/|topic|view", m, re.I):
                return m.rstrip(".,;)")
        if val.startswith(("http://", "https://")):
            return val
    return ""


def map_qb_status(state: str) -> tuple[str, str]:
    """qB state -> (前端展示状态, statusType)。"""
    mapping = {
        "uploading": ("做种中", "seeding"),
        "pausedUP": ("暂停", "paused"),
        "queuedUP": ("做种中", "seeding"),
        "stalledUP": ("做种中", "seeding"),
        "checkingUP": ("做种中", "seeding"),
        "forcedUP": ("做种中", "seeding"),
        "downloading": ("下载中", "done"),
        "pausedDL": ("暂停", "paused"),
        "queuedDL": ("下载中", "done"),
        "stalledDL": ("下载中", "done"),
        "checkingDL": ("下载中", "done"),
        "metaDL": ("下载中", "done"),
        "error": ("错误", "paused"),
        "missingFiles": ("文件缺失", "paused"),
        "stoppedUP": ("已完成", "done"),
    }
    return mapping.get(state, ("已完成", "done"))


def format_size(num_bytes: int) -> str:
    size = float(num_bytes or 0)
    for unit in ("B", "KB", "MB", "GB", "TB"):
        if size < 1024 or unit == "TB":
            return "%.2f %s" % (size, unit)
        size /= 1024
    return "%.2f TB" % size


def fetch_qb_torrents(qb: dict) -> tuple[list[dict], str]:
    """登录单个 qB 并拉取种子，映射为前端结构。失败返回 ([], 中文错误)。"""
    sid, err = qb_login(qb.get("baseUrl", ""), qb.get("username", ""), qb.get("password", ""))
    if err:
        return [], err
    status, body, _ = qb_request(qb.get("baseUrl", ""), "/api/v2/torrents/info", sid=sid)
    if status != 200:
        return [], body or "获取种子列表失败"
    try:
        raw_list = json.loads(body)
    except Exception as exc:  # noqa: BLE001
        return [], "解析种子列表失败：%s" % exc
    if not isinstance(raw_list, list):
        return [], "种子列表格式异常"

    qb_name = qb.get("name", qb.get("id", "qB"))
    qb_class = {"qb-home": "qb-1", "qb-box": "qb-2"}.get(qb.get("id", ""), "qb-3")
    result: list[dict] = []
    for t in raw_list:
        name = str(t.get("name", "") or "")
        state = str(t.get("state", "") or "")
        show_status, status_type = map_qb_status(state)
        site = infer_site(t)
        located = bool(site)
        size_bytes = int(t.get("total_size", 0) or 0)
        tags = [x.strip() for x in str(t.get("tags", "") or "").split(",") if x.strip()]
        group = tags[0] if tags else (name.rsplit("-", 1)[-1] if "-" in name else "qB")
        active_ok = state in ("uploading", "pausedUP", "queuedUP", "stalledUP", "forcedUP", "stoppedUP")
        result.append({
            "id": "%s:%s" % (qb.get("id", "qb"), t.get("hash", "") or name[:16]),
            "title": name,
            "name": name,
            "group": group,
            "category": str(t.get("category", "") or "未分类"),
            "resolution": "",
            "sizeGB": round(size_bytes / (1024 ** 3), 2),
            "sizeLabel": format_size(size_bytes),
            "qb": qb_name,
            "qbId": qb.get("id", ""),
            "qbClass": qb_class,
            "site": site or "未知源站",
            "located": located,
            "status": show_status,
            "statusType": status_type,
            "transferable": bool(located and active_ok),
            "transferred": 0,
            "screenshots": 0,
            "hash": t.get("hash", ""),
            "detailUrl": infer_detail_url(t),
        })
    return result, ""


# ---------------------------------------------------------------------------
# HTTP 服务
# ---------------------------------------------------------------------------
class Handler(BaseHTTPRequestHandler):
    server_version = "RousiProTransfer/1.0"

    def log_message(self, fmt: str, *args) -> None:  # noqa: A002
        print("[%s] %s" % (self.log_date_time_string(), fmt % args))

    # ---- CORS ----
    def _cors(self) -> None:
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type, X-Requested-With")

    def do_OPTIONS(self) -> None:  # noqa: N802
        self.send_response(204)
        self._cors()
        self.end_headers()

    def _json(self, obj: dict, code: int = 200) -> None:
        body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self._cors()
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _read_json(self) -> dict:
        try:
            length = int(self.headers.get("Content-Length", "0"))
            raw = self.rfile.read(length).decode("utf-8", errors="replace") if length > 0 else "{}"
            data = json.loads(raw)
            return data if isinstance(data, dict) else {}
        except Exception:  # noqa: BLE001
            return {}

    def _serve_file(self, filename: str, content_type: str) -> None:
        # port.txt 为运行时数据（APP_DIR），其余为打包内静态资源（RES_DIR）
        base = APP_DIR if filename == "port.txt" else RES_DIR
        path = os.path.join(base, filename)
        if not os.path.isfile(path):
            self.send_error(404, "Not Found")
            return
        with open(path, "rb") as f:
            body = f.read()
        # 若用户配置了自定义 GitHub 仓库，动态改写桥脚本的自更新地址指向其仓库
        if filename == "rousi-bridge.user.js":
            gh = get_github()
            if gh["repo"]:
                raw_base = "https://raw.githubusercontent.com/%s/%s" % (gh["repo"], gh["branch"])
                text = body.decode("utf-8", errors="replace")
                text = re.sub(
                    r"(// @(?:updateURL|downloadURL)\s+)\S+",
                    lambda m: m.group(1) + raw_base + "/rousi-bridge.user.js",
                    text,
                )
                body = text.encode("utf-8")
        self.send_response(200)
        self._cors()
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    # ---- GET ----
    def do_GET(self) -> None:  # noqa: N802
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path
        if path in ("/", "/index.html"):
            self._serve_file("index.html", "text/html; charset=utf-8")
            return
        if path == "/logo_clean.png":
            self._serve_file("logo_clean.png", "image/png")
            return
        if path == "/rousi-bridge.user.js":
            self._serve_file("rousi-bridge.user.js", "application/javascript; charset=utf-8")
            return
        if path == "/port.txt":
            self._serve_file("port.txt", "text/plain; charset=utf-8")
            return

        cfg = load_config()
        configured = bool(cfg.get("qbs")) and any(
            q.get("baseUrl") and q.get("username") and q.get("password") for q in cfg["qbs"]
        )
        if path == "/api/status":
            gh = get_github()
            self._json({
                "port": self.server.server_address[1],
                "mode": "real" if configured else "demo",
                "qbConfigured": configured,
                "qbNames": [q.get("name", q.get("id", "qB")) for q in cfg.get("qbs", [])
                            if q.get("baseUrl") and q.get("username") and q.get("password")],
                "onlineQbs": list(LAST_ONLINE_QBS),
                "bridgeInstalled": bridge_installed(),
                "bridgeOnline": bridge_online(),
                "appVersion": APP_VERSION,
                "github": gh,
            })
            return
        if path == "/api/config":
            self._json(cfg)
            return
        if path == "/api/proxy":
            self._json(get_proxy())
            return
        if path == "/api/github":
            self._json(get_github())
            return
        if path == "/api/update/check":
            qs = urllib.parse.parse_qs(parsed.query)
            force = (qs.get("force", ["0"])[0] or "").lower() in ("1", "true", "yes")
            self._json(check_github_update(force=force))
            return
        if path == "/api/qb/torrents":
            all_torrents: list[dict] = []
            warnings: list[str] = []
            online_qbs: list[str] = []
            for qb in cfg["qbs"]:
                if not qb.get("baseUrl"):
                    continue
                items, err = fetch_qb_torrents(qb)
                if err:
                    warnings.append("%s：%s" % (qb.get("name", qb.get("id")), err))
                else:
                    all_torrents.extend(items)
                    online_qbs.append(qb.get("name", qb.get("id", "qB")))
            LAST_ONLINE_QBS[:] = online_qbs
            all_torrents.sort(key=lambda x: (not x["transferable"], x["qb"], x["title"]))
            self._json({"torrents": all_torrents, "warnings": warnings, "onlineQbs": online_qbs})
            return
        if path == "/api/qb/export":
            qs = urllib.parse.parse_qs(parsed.query)
            info_hash = (qs.get("hash", [""])[0] or "").strip().lower()
            qb_id = (qs.get("qbId", [""])[0] or "").strip()
            cfg = load_config()
            # 指定了 qbId 就只试那一个；没指定就依次试所有已配置的 qB
            candidates = [q for q in cfg["qbs"] if q.get("baseUrl") and (not qb_id or q.get("id") == qb_id)]
            err = "未找到对应的 qB 实例"
            for qb in candidates:
                blob, err = qb_export_torrent(qb, info_hash)
                if blob:
                    self.send_response(200)
                    self._cors()
                    self.send_header("Content-Type", "application/x-bittorrent")
                    self.send_header("Content-Disposition", 'attachment; filename="%s.torrent"' % info_hash[:16])
                    self.send_header("Content-Length", str(len(blob)))
                    self.end_headers()
                    self.wfile.write(blob)
                    return
            self._json({"ok": False, "error": err or "导出种子失败"}, 404)
            return
        if path == "/api/bridge/poll":
            ver = urllib.parse.parse_qs(parsed.query).get("ver", [""])[0]
            taken: list[dict] = []
            with CMD_LOCK:
                # 只放行满足命令最低版本要求的指令，其余保留在队列里等待新版桥取走，
                # 避免旧版桥 poll 时把 autoGrab 当成「未知命令」吞掉。
                remain: list[dict] = []
                for c in CMD_QUEUE:
                    min_ver = c.get("minVer", "")
                    if _ver_tuple(ver) >= _ver_tuple(min_ver):
                        taken.append(c)
                    else:
                        remain.append(c)
                CMD_QUEUE[:] = remain
            self._json({"commands": taken})
            return
        if path == "/api/bridge/status":
            self._json({
                "online": bridge_online(),
                "lastHeartbeat": LAST_HEARTBEAT,
                "pendingCommands": len(CMD_QUEUE),
                "bridgeVersion": active_bridge_version() or BRIDGE_VERSION,
                "pageKind": BRIDGE_CTX.get("pageKind", "other"),
                "kernelReady": bool(BRIDGE_CTX.get("kernelReady", False)),
                "detailTitle": BRIDGE_CTX.get("detailTitle", ""),
            })
            return
        if path == "/api/bridge/result":
            cmd = urllib.parse.parse_qs(parsed.query).get("cmd", [""])[0]
            with RESULT_LOCK:
                if cmd and cmd in BRIDGE_RESULTS:
                    self._json(BRIDGE_RESULTS[cmd])
                else:
                    self._json({"ok": False, "pending": True, "error": "尚无该命令的回传结果"})
            return
        self.send_error(404, "Not Found")

    # ---- POST ----
    def do_POST(self) -> None:  # noqa: N802
        global LAST_HEARTBEAT
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path
        body = self._read_json()

        if path == "/api/config":
            qbs = body.get("qbs")
            if not isinstance(qbs, list):
                self._json({"ok": False, "error": "qbs 必须是数组"}, 400)
                return
            clean_qbs = []
            for q in qbs:
                if isinstance(q, dict) and q.get("baseUrl"):
                    clean_qbs.append({
                        "id": str(q.get("id") or ("qb-%d" % (len(clean_qbs) + 1))),
                        "name": str(q.get("name") or "qB"),
                        "baseUrl": normalize_base_url(str(q.get("baseUrl") or "")),
                        "username": str(q.get("username") or ""),
                        "password": str(q.get("password") or ""),
                    })
            cfg = {
                "qbs": clean_qbs,
                "rousi": body.get("rousi") or DEFAULT_CONFIG["rousi"],
                "proxy": (body.get("proxy") if isinstance(body.get("proxy"), dict) else get_proxy()),
                "github": get_github(),  # 保存 qB 配置时不抹掉 GitHub 更新设置
            }
            save_config(cfg)
            self._json({"ok": True})
            return

        if path == "/api/proxy":
            p = {
                "enabled": bool(body.get("enabled", False)),
                "url": str(body.get("url") or DEFAULT_PROXY["url"]).strip(),
                "bypassLocal": bool(body.get("bypassLocal", True)),
            }
            cfg = load_config()
            cfg["proxy"] = p
            save_config(cfg)
            self._json({"ok": True, "proxy": p})
            return

        if path == "/api/github":
            repo = str(body.get("repo") or "").strip().strip("/")
            branch = str(body.get("branch") or DEFAULT_GITHUB_BRANCH).strip() or DEFAULT_GITHUB_BRANCH
            if repo and not re.fullmatch(r"[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+", repo):
                self._json({"ok": False, "error": "仓库格式应为 owner/repo，例如 fandongfox/rousi-pro-transfer"}, 400)
                return
            cfg = load_config()
            cfg["github"] = {"repo": repo, "branch": branch}
            save_config(cfg)
            _UPDATE_CACHE.update({"ts": 0.0, "data": None, "key": ""})
            self._json({"ok": True, "github": cfg["github"]})
            return

        if path == "/api/update/apply":
            res = apply_github_update()
            self._json(res)
            return

        if path == "/api/qb/test":
            base_url = str(body.get("baseUrl") or "").strip()
            username = str(body.get("username") or "")
            password = str(body.get("password") or "")
            sid, err = qb_login(base_url, username, password)
            if err:
                self._json({"ok": False, "version": "", "error": err})
                return
            status, ver, _ = qb_request(base_url, "/api/v2/app/version", sid=sid)
            version = ver.strip() if status == 200 else ""
            self._json({"ok": True, "version": version, "error": ""})
            return

        if path == "/api/qb/add":
            qb_id = str(body.get("qbId") or "")
            content = str(body.get("content") or "").strip()
            if not content:
                self._json({"ok": False, "error": "缺少种子链接或文件内容"})
                return
            cfg = load_config()
            target = next((q for q in cfg["qbs"] if q.get("id") == qb_id), None)
            if target is None:
                self._json({"ok": False, "error": "找不到对应 qB 实例"})
                return
            sid, err = qb_login(target.get("baseUrl", ""), target.get("username", ""), target.get("password", ""))
            if err:
                self._json({"ok": False, "error": err})
                return
            is_url = content.startswith("http://") or content.startswith("https://") or content.startswith("magnet:")
            form = {"urls": content} if is_url else {"torrents": content}
            status, resp, _ = qb_request(target.get("baseUrl", ""), "/api/v2/torrents/add", form=form, sid=sid)
            if status == 200:
                self._json({"ok": True, "error": ""})
            else:
                self._json({"ok": False, "error": resp or "加种失败"})
            return

        if path == "/api/bridge/command":
            cmd = str(body.get("cmd") or "")
            payload = body.get("payload") or {}
            if not cmd:
                self._json({"ok": False, "error": "缺少 cmd"}, 400)
                return
            with CMD_LOCK:
                CMD_QUEUE.append({
                    "cmd": cmd,
                    "payload": payload,
                    "ts": time.time(),
                    "minVer": "1.4.0" if cmd == "autoGrab" else "",
                })
            self._json({"ok": True, "queued": len(CMD_QUEUE)})
            return

        if path == "/api/bridge/result":
            cmd = str(body.get("cmd") or "")
            with RESULT_LOCK:
                BRIDGE_RESULTS[cmd] = {
                    "ok": bool(body.get("ok")),
                    "data": body.get("data"),
                    "error": body.get("error", ""),
                    "ts": time.time(),
                }
                try:
                    with open(RESULT_FILE, "w", encoding="utf-8") as f:
                        json.dump(BRIDGE_RESULTS, f, ensure_ascii=False)
                except Exception:  # noqa: BLE001
                    pass
            self._json({"ok": True})
            return

        if path == "/api/bridge/heartbeat":
            global BRIDGE_VERSION, BRIDGE_CTX
            LAST_HEARTBEAT = time.time()
            ver = str(body.get("version", "") or "").strip()
            if ver:
                BRIDGE_VER_HITS[ver] = LAST_HEARTBEAT
                BRIDGE_VERSION = active_bridge_version() or ver
            BRIDGE_CTX = {
                "pageKind": str(body.get("pageKind", "other") or "other"),
                "kernelReady": bool(body.get("kernelReady", False)),
                "detailTitle": str(body.get("detailTitle", "") or "")[:200],
            }
            self._json({"ok": True, "time": LAST_HEARTBEAT, "version": BRIDGE_VERSION})
            return

        self.send_error(404, "Not Found")


def pick_port(preferred: list[int]) -> int:
    for port in preferred:
        sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        try:
            sock.bind(("127.0.0.1", port))
            sock.close()
            return port
        except OSError:
            sock.close()
            continue
    raise RuntimeError("8899 / 8898 / 8897 端口均被占用")


def main() -> None:
    port = pick_port([8899, 8898, 8897])
    with open(PORT_FILE, "w", encoding="utf-8") as f:
        f.write(str(port))
    load_config()
    httpd = ThreadingHTTPServer(("127.0.0.1", port), Handler)
    print("=" * 56)
    print("  Rousi Pro 转种工具 · 本地服务已启动")
    print("  地址：http://127.0.0.1:%d" % port)
    print("  端口已写入 port.txt，浏览器桥将自动读取")
    print("  按 Ctrl+C 停止服务（仅监听 127.0.0.1，不上报账号）")
    print("=" * 56)
    sys.stdout.flush()
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        print("\n[服务] 已停止")
    finally:
        httpd.server_close()


if __name__ == "__main__":
    main()
