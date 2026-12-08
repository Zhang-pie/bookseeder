# -*- coding: utf-8 -*-
"""
============================================================
聆音club拆书籍大包工具 · 本地抓取服务（Python 版，零依赖）

作用与 server.js 完全一致：
  1. 把应用本身用 http://127.0.0.1:8787 提供出来（避免 file:// 的限制）
  2. /api/proxy?url=... 代抓豆瓣页面，绕开浏览器 CORS
  3. /api/img?url=...   代取豆瓣图片（防盗链）
  4. POST /api/lsky     代浏览器上传到兰空图床（Lsky Pro v1）

只监听 127.0.0.1；代理仅放行豆瓣域名；图床请求限定公网地址。
只需要系统里有 Python 3.7+，不装任何第三方包。
============================================================
"""

import json
import mimetypes
import os
import re
import socket
import sys
import threading
import time
import webbrowser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.error import HTTPError, URLError
from urllib.parse import parse_qs, unquote, urlparse
from urllib.request import Request, urlopen

ROOT = os.path.dirname(os.path.abspath(__file__))
HOST = "127.0.0.1"
BASE_PORT = int(os.environ.get("PORT") or 8787)

MIME = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".svg": "image/svg+xml",
    ".ico": "image/x-icon",
    ".json": "application/json; charset=utf-8",
    ".woff2": "font/woff2",
}

# 只放开豆瓣相关域名，避免这个本地端口变成公开代理
DOUBAN_HOST = re.compile(r"(^|\.)(douban\.com|doubanio\.com)$", re.I)

UA = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
      "(KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36")

MAX_UP = 20 * 1024 * 1024
# PDF 截图是 PNG 的 data URL，几 MB 很正常；96KB 只够封面地址，这里放宽到 32MB
JSON_BODY_LIMIT = 32 * 1024 * 1024


def log(*args):
    try:
        print(*args)
        sys.stdout.flush()
    except Exception:
        pass


def http_get(url, headers, timeout):
    """发一个 GET，返回 (status, content_type, bytes)。不跟随异常之外的怪响应。"""
    req = Request(url, headers=headers, method="GET")
    try:
        with urlopen(req, timeout=timeout) as r:
            return r.status, r.headers.get("Content-Type", ""), r.read()
    except HTTPError as e:
        return e.code, e.headers.get("Content-Type", "") if e.headers else "", e.read()


# ---------------------------------------------------------------- 图床工具

def is_private_host(host):
    h = str(host or "").lower().strip("[]")
    if not h:
        return True
    if h in ("localhost", "0.0.0.0", "::1") or h.endswith(".localhost") or h.endswith(".local"):
        return True
    m = re.match(r"^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$", h)
    if not m:
        return False
    a, b = int(m.group(1)), int(m.group(2))
    if a in (0, 10, 127):
        return True
    if a == 169 and b == 254:
        return True
    if a == 172 and 16 <= b <= 31:
        return True
    if a == 192 and b == 168:
        return True
    return False


def lsky_endpoint(api):
    """允许填站点根地址或 .../api/v1/upload，统一成 v1 上传端点。"""
    s = re.sub(r"\s+", "", str(api or "").strip())
    if not s:
        raise ValueError("图床地址为空")
    if not re.match(r"^https?://", s, re.I):
        s = "https://" + s.lstrip("/")
    u = urlparse(s)
    if not u.netloc:
        raise ValueError("图床地址不合法")
    path = re.sub(r"/+$", "", u.path)
    path = re.sub(r"/api(/v\d+)?(/.*)?$", "", path, flags=re.I)
    return "%s://%s%s/api/v1/upload" % (u.scheme or "https", u.netloc, path)


def pick_hosted_url(obj):
    if not isinstance(obj, dict):
        return ""
    d = obj.get("data") if isinstance(obj.get("data"), dict) else obj
    links = d.get("links") if isinstance(d.get("links"), dict) else {}

    # 先看结构化字段：它们本身就是完整地址，原样用。
    # 不能拿正则按空白切——兰空会把原文件名原样拼进地址，名字里有空格时
    # https://img.x.cn/i/2026/11/30/高等凝聚态物理 Advanced ...-p26.png
    # 会被截成 ".../高等凝聚态物理"，图片就成了 404。
    direct = [links.get("url"), d.get("url")]
    if d.get("domain") and d.get("path"):
        direct.append(str(d["domain"]).rstrip("/") + str(d["path"]))
    for c in direct:
        s = str(c or "").strip()
        if re.match(r"^https?://", s, re.I):
            return s.replace(" ", "%20")

    # 只剩 bbcode / markdown / html 这种包了壳的，才需要从里面抽
    for c in (links.get("bbcode"), links.get("markdown"), links.get("html")):
        m = re.search(r"https?://[^\s\"'\]\[<>)]+", str(c or ""), re.I)
        if m:
            return m.group(0).replace(" ", "%20")
    return ""


def safe_upload_name(name, fallback="lyclub.png"):
    """图床文件名去掉空格和 URL 里有歧义的字符。

    带空格的原始文件名会原样变成图片地址的一部分，[img] 标签和很多前端都会在空格处断开，
    所以统一换成 "-"，中文保留（兰空支持）。
    """
    s = re.sub(r"[\x00-\x1f\x7f]+", "", str(name or "").strip())
    s = re.sub(r'[\\/:*?"<>|#%&+,;=\s]+', "-", s)
    s = re.sub(r"-{2,}", "-", s).strip("-.")
    return s[:120] or fallback



def fetch_image_bytes(target):
    t = str(target or "").strip()
    u = urlparse(t)
    if u.scheme not in ("http", "https"):
        raise ValueError("图片地址必须是 http/https")
    if is_private_host(u.hostname):
        raise ValueError("不允许抓取本机或内网地址")
    status, ctype, buf = http_get(
        t,
        {"User-Agent": UA, "Referer": "https://book.douban.com/",
         "Accept": "image/*,*/*;q=0.8", "Accept-Encoding": "identity"},
        25,
    )
    if status != 200:
        raise ValueError("取图失败（HTTP %d）" % status)
    ct = (ctype or "").lower()
    if ct and not ct.startswith("image/"):
        raise ValueError("目标返回的不是图片（%s）" % ct)
    if not buf:
        raise ValueError("图片内容为空")
    if len(buf) > MAX_UP:
        raise ValueError("图片超过 20 MB")
    sub = re.sub(r"[^a-z0-9]", "", (ct.split("/")[1] if "/" in ct else "jpg").split(";")[0]) or "jpg"
    if sub == "jpeg":
        sub = "jpg"
    return buf, ct or "image/jpeg", "cover." + sub


def post_multipart(endpoint, token, filename, content, mime):
    boundary = "----lyclub" + str(int(time.time() * 1000))
    filename = safe_upload_name(filename, "lyclub.png")
    body = b"".join([
        ("--%s\r\n" % boundary).encode(),
        ('Content-Disposition: form-data; name="file"; filename="%s"\r\n' % filename).encode("utf-8"),
        ("Content-Type: %s\r\n\r\n" % mime).encode(),
        content,
        ("\r\n--%s--\r\n" % boundary).encode(),
    ])
    req = Request(endpoint, data=body, method="POST", headers={
        "Authorization": "Bearer " + token,
        "Accept": "application/json",
        "Content-Type": "multipart/form-data; boundary=" + boundary,
        "User-Agent": UA,
    })
    try:
        with urlopen(req, timeout=60) as r:
            return r.status, r.read()
    except HTTPError as e:
        return e.code, e.read()


# ---------------------------------------------------------------- 请求处理

class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = "lyclub-bookpack/2"

    # 安静一点：不要每个请求都刷一行日志
    def log_message(self, fmt, *args):
        pass

    # ---------- 基础响应

    def _cors(self):
        self.send_header("Access-Control-Allow-Origin", "*")

    def send_json(self, code, obj):
        body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self._cors()
        self.end_headers()
        self.wfile.write(body)

    def send_bytes(self, code, body, ctype, cache="no-cache", extra=None):
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", cache)
        self._cors()
        for k, v in (extra or {}).items():
            self.send_header(k, v)
        self.end_headers()
        self.wfile.write(body)

    # ---------- 路由

    def do_OPTIONS(self):
        self.send_response(204)
        self._cors()
        self.send_header("Access-Control-Allow-Methods", "GET,POST,OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type")
        self.send_header("Access-Control-Max-Age", "600")
        self.send_header("Content-Length", "0")
        self.end_headers()

    def do_GET(self):
        u = urlparse(self.path)
        qs = parse_qs(u.query)
        path = unquote(u.path or "/")

        if path == "/api/health":
            try:
                st = os.path.getmtime(os.path.join(ROOT, "app.js"))
                build_text = time.strftime("%m-%d %H:%M", time.localtime(st))
            except Exception:
                st, build_text = 0, ""
            self.send_json(200, {"ok": True, "app": "lyclub-bookpack", "version": 3,
                                 "build": int(st), "buildText": build_text, "mode": "py"})
            return
        if path == "/api/proxy":
            self.handle_proxy(qs.get("url", [""])[0])
            return
        if path == "/api/img":
            self.handle_image(qs.get("url", [""])[0])
            return
        if path == "/api/lsky":
            self.send_json(405, {"ok": False, "error": "只接受 POST"})
            return
        self.serve_static(path)

    def do_POST(self):
        u = urlparse(self.path)
        if u.path == "/api/lsky":
            self.handle_lsky()
            return
        self.send_json(404, {"ok": False, "error": "接口不存在"})

    # ---------- 静态文件

    def serve_static(self, path):
        rel = path.lstrip("/") or "index.html"
        target = os.path.realpath(os.path.join(ROOT, rel))
        if not target.startswith(os.path.realpath(ROOT)):
            self.send_bytes(403, b"forbidden", "text/plain; charset=utf-8")
            return
        if os.path.isdir(target):
            target = os.path.join(target, "index.html")
        try:
            with open(target, "rb") as f:
                buf = f.read()
        except OSError:
            self.send_bytes(404, "404 not found".encode("utf-8"), "text/plain; charset=utf-8")
            return
        ext = os.path.splitext(target)[1].lower()
        ctype = MIME.get(ext) or mimetypes.guess_type(target)[0] or "application/octet-stream"
        cache = "no-store, must-revalidate" if ext in (".html", ".htm", ".js", ".mjs", ".css") else "no-cache"
        self.send_bytes(200, buf, ctype, cache=cache)

    # ---------- 豆瓣页面代理

    def handle_proxy(self, target):
        u = urlparse(target or "")
        if u.scheme not in ("http", "https") or not DOUBAN_HOST.search(u.hostname or ""):
            self.send_json(403, {"ok": False, "error": "只允许代理豆瓣域名"})
            return
        headers = {
            "User-Agent": UA,
            "Accept": "text/html,application/json,application/xhtml+xml,*/*;q=0.8",
            "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.6",
            "Accept-Encoding": "identity",
            "Referer": "https://book.douban.com/",
        }
        last = None
        for attempt in range(2):
            try:
                status, ctype, buf = http_get(target, headers, 30)
                text = buf.decode("utf-8", "replace")
                self.send_bytes(200, text.encode("utf-8"), "text/plain; charset=utf-8",
                                extra={"X-Upstream-Status": str(status)})
                return
            except (URLError, socket.timeout, OSError) as e:
                last = e
                if attempt == 0:
                    time.sleep(0.6)
        msg = getattr(last, "reason", None) or str(last)
        self.send_json(502, {"ok": False, "error": "抓取失败：%s" % msg})

    # ---------- 图片代理

    def handle_image(self, target):
        u = urlparse(target or "")
        if u.scheme not in ("http", "https") or not DOUBAN_HOST.search(u.hostname or ""):
            self.send_bytes(403, b"forbidden", "text/plain; charset=utf-8")
            return
        try:
            status, ctype, buf = http_get(
                target,
                {"User-Agent": UA, "Referer": "https://book.douban.com/",
                 "Accept": "image/*,*/*;q=0.8", "Accept-Encoding": "identity"},
                20,
            )
        except (URLError, socket.timeout, OSError):
            self.send_bytes(502, b"proxy error", "text/plain; charset=utf-8")
            return
        if status != 200:
            self.send_bytes(502, b"proxy error", "text/plain; charset=utf-8")
            return
        self.send_bytes(200, buf, ctype or "image/jpeg", cache="public, max-age=86400")

    # ---------- 兰空图床转存

    def handle_lsky(self):
        try:
            length = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            length = 0
        if length <= 0 or length > JSON_BODY_LIMIT:
            self.send_json(400, {"ok": False, "error": "请求体不是合法 JSON（或过大）"})
            return
        try:
            body = json.loads(self.rfile.read(length).decode("utf-8"))
        except Exception:
            self.send_json(400, {"ok": False, "error": "请求体不是合法 JSON（或过大）"})
            return
        if not isinstance(body, dict):
            self.send_json(400, {"ok": False, "error": "请求体不是合法 JSON"})
            return

        token = str(body.get("token") or "").strip()
        if not token:
            self.send_json(400, {"ok": False, "error": "缺少 API 令牌"})
            return
        try:
            endpoint = lsky_endpoint(body.get("api"))
        except ValueError as e:
            self.send_json(400, {"ok": False, "error": str(e)})
            return

        try:
            if body.get("data"):
                m = re.match(r"^data:([^;,]*)?(;base64)?,([\s\S]*)$", str(body["data"]))
                if not m:
                    raise ValueError("data 不是合法的 data URL")
                import base64
                raw = m.group(3)
                buf = base64.b64decode(raw) if m.group(2) else raw.encode("utf-8")
                if not buf:
                    raise ValueError("测试图内容为空")
                img = (buf, m.group(1) or "image/png",
                       str(body.get("filename") or "lyclub-test.png"))
            else:
                img = fetch_image_bytes(body.get("url"))
        except ValueError as e:
            self.send_json(502, {"ok": False, "error": str(e)})
            return

        try:
            status, raw = post_multipart(endpoint, token, img[2], img[0], img[1])
        except (URLError, socket.timeout, OSError) as e:
            self.send_json(502, {"ok": False, "error": "上传失败：" + (getattr(e, "reason", None) and str(e.reason) or str(e))})
            return

        text = raw.decode("utf-8", "replace")
        try:
            j = json.loads(text) if text.strip() else None
        except Exception:
            j = None

        if status != 200:
            extra = ""
            if isinstance(j, dict):
                extra = "：" + str(j.get("message") or j.get("error") or "")
            self.send_json(502, {"ok": False, "error": "图床返回 HTTP %d%s" % (status, extra)})
            return
        if isinstance(j, dict) and (j.get("status") is False or j.get("success") is False):
            self.send_json(502, {"ok": False, "error": j.get("message") or "图床拒绝了这次上传"})
            return
        url = pick_hosted_url(j)
        if not url:
            self.send_json(502, {
                "ok": False,
                "error": "图床没有返回图片地址，请确认是兰空 v1 接口、令牌有上传权限（返回：%s）" % text[:160],
            })
            return
        self.send_json(200, {"ok": True, "url": url, "endpoint": endpoint, "raw": j})


# ---------------------------------------------------------------- 启动

def already_running(port):
    try:
        status, ctype, buf = http_get("http://%s:%d/api/health" % (HOST, port),
                                      {"User-Agent": UA}, 0.8)
        if status == 200:
            j = json.loads(buf.decode("utf-8", "replace"))
            return bool(j.get("app") == "lyclub-bookpack")
    except Exception:
        return False
    return False


def serve(port, tries=20):
    try:
        srv = ThreadingHTTPServer((HOST, port), Handler)
    except OSError as e:
        if tries > 0 and getattr(e, "errno", None) in (98, 10048, 10013):
            return serve(port + 1, tries - 1)
        log("启动失败：%s" % e)
        sys.exit(1)

    url = "http://%s:%d/" % (HOST, port)
    log("")
    log("  聆音club拆书籍大包工具  （Python 服务）")
    log("  ------------------------------------")
    log("  地址：%s" % url)
    log("  豆瓣抓取：已启用（/api/proxy）")
    log("  图床转存：已启用（/api/lsky · 兰空 v1）")
    log("  关闭这个窗口或按 Ctrl+C 即停止服务")
    log("")
    if "--open" in sys.argv:
        threading.Timer(0.5, lambda: webbrowser.open(url)).start()
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        log("已停止")


def main():
    if len(sys.argv) > 1 and sys.argv[1] in ("-v", "--version"):
        log("lyclub-bookpack server.py (python %s)" % sys.version.split()[0])
        return
    for p in (BASE_PORT,):
        if already_running(p):
            url = "http://%s:%d/" % (HOST, p)
            log("服务已在运行：%s" % url)
            if "--open" in sys.argv:
                webbrowser.open(url)
            return
    serve(BASE_PORT)


if __name__ == "__main__":
    # 跟随控制台自身编码（936 或 65001 都能正常显示中文），只把无法编码的字符替换掉
    try:
        sys.stdout.reconfigure(errors="replace")
        sys.stderr.reconfigure(errors="replace")
    except Exception:
        pass
    main()
