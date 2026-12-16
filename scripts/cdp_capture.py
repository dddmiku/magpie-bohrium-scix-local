"""抓包脚本：通过 CDP 记录 WebView2 / Edge 页面的网络请求（含请求体、响应体），写入 out/。

用法：
    python scripts/cdp_capture.py <port> <seconds> [url_filter_regex] [--all-targets]

只用标准库实现最小 WebSocket 客户端，免装依赖。输出为 out/cdp-<时间>.jsonl。
令牌类字段（Authorization / Cookie / brmToken）写盘前做脱敏。
"""
import base64
import json
import os
import re
import socket
import struct
import sys
import threading
import time
import urllib.request

SECRET_HEADERS = {"authorization", "cookie", "set-cookie", "x-scix-credential", "brmtoken"}
_SENSITIVE_JSON_FIELD = re.compile(
    r'("(?:password|token|brmToken|access_token|temp_code|tempCode|code|phone|mobile|email|cookie)"\s*:\s*")([^"]{4,})(")',
    re.IGNORECASE,
)


def redact(value):
    """把长令牌及常见敏感字段脱敏，避免抓包文件泄露凭据。"""
    if not isinstance(value, str):
        return value
    s = re.sub(r"(eyJ[A-Za-z0-9_\-]{6})[A-Za-z0-9_\-\.]{20,}([A-Za-z0-9_\-]{4})", r"\1…\2", value)
    s = _SENSITIVE_JSON_FIELD.sub(lambda m: f"{m.group(1)}<redacted:{len(m.group(2))}>{m.group(3)}", s)
    return s


def redact_headers(headers):
    out = {}
    for k, v in (headers or {}).items():
        if k.lower() in SECRET_HEADERS or "token" in k.lower():
            if isinstance(v, str):
                redacted = redact(v)
                out[k] = redacted if redacted != v else f"<redacted len={len(v)}>"
            else:
                out[k] = "<redacted>"
        else:
            out[k] = v
    return out


class MiniWS:
    """最小 WebSocket 客户端（仅 text 帧，客户端掩码）。"""

    def __init__(self, url):
        m = re.match(r"ws://([^/:]+):(\d+)(/.*)", url)
        if not m:
            raise ValueError(f"无效的 CDP WebSocket 地址: {url}")
        host, port, path = m.group(1), int(m.group(2)), m.group(3)
        self.sock = socket.create_connection((host, port), timeout=10)
        self.sock.settimeout(None)
        key = base64.b64encode(os.urandom(16)).decode()
        req = (
            f"GET {path} HTTP/1.1\r\nHost: {host}:{port}\r\nUpgrade: websocket\r\n"
            f"Connection: Upgrade\r\nSec-WebSocket-Key: {key}\r\nSec-WebSocket-Version: 13\r\n\r\n"
        )
        self.sock.sendall(req.encode())
        buf = b""
        while b"\r\n\r\n" not in buf:
            buf += self.sock.recv(4096)
        self.rest = buf.split(b"\r\n\r\n", 1)[1]
        self.lock = threading.Lock()

    def _recv_exact(self, n):
        while len(self.rest) < n:
            chunk = self.sock.recv(65536)
            if not chunk:
                raise EOFError
            self.rest += chunk
        out, self.rest = self.rest[:n], self.rest[n:]
        return out

    def send(self, text):
        data = text.encode()
        header = bytearray([0x81])
        n = len(data)
        if n < 126:
            header.append(0x80 | n)
        elif n < 65536:
            header.append(0x80 | 126)
            header += struct.pack(">H", n)
        else:
            header.append(0x80 | 127)
            header += struct.pack(">Q", n)
        mask = os.urandom(4)
        masked = bytes(b ^ mask[i % 4] for i, b in enumerate(data))
        with self.lock:
            self.sock.sendall(bytes(header) + mask + masked)

    def recv(self):
        msg = b""
        while True:
            b1, b2 = self._recv_exact(2)
            n = b2 & 0x7F
            if n == 126:
                n = struct.unpack(">H", self._recv_exact(2))[0]
            elif n == 127:
                n = struct.unpack(">Q", self._recv_exact(8))[0]
            payload = self._recv_exact(n)
            op = b1 & 0x0F
            if op == 8:
                raise EOFError
            if op in (1, 2, 0):
                msg += payload
                if b1 & 0x80:
                    return msg.decode("utf-8", "replace")


class CDP:
    def __init__(self, ws_url):
        self.ws = MiniWS(ws_url)
        self.next_id = 0
        self.pending = {}
        self.events = []
        self.cv = threading.Condition()
        threading.Thread(target=self._loop, daemon=True).start()

    def _loop(self):
        try:
            while True:
                msg = json.loads(self.ws.recv())
                with self.cv:
                    if "id" in msg:
                        self.pending[msg["id"]] = msg
                    else:
                        self.events.append(msg)
                    self.cv.notify_all()
        except Exception:
            pass

    def call(self, method, params=None, timeout=15, session=None):
        with self.cv:
            self.next_id += 1
            i = self.next_id
        payload = {"id": i, "method": method, "params": params or {}}
        if session:
            payload["sessionId"] = session
        self.ws.send(json.dumps(payload))
        end = time.time() + timeout
        with self.cv:
            while i not in self.pending:
                left = end - time.time()
                if left <= 0:
                    raise TimeoutError(method)
                self.cv.wait(left)
            return self.pending.pop(i)

    def drain(self):
        with self.cv:
            ev, self.events = self.events, []
        return ev


def main():
    port, seconds = int(sys.argv[1]), float(sys.argv[2])
    filt = re.compile(sys.argv[3]) if len(sys.argv) > 3 and not sys.argv[3].startswith("--") else None
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    with opener.open(f"http://127.0.0.1:{port}/json", timeout=10) as resp:
        targets = json.load(resp)
    pages = [t for t in targets if t.get("type") == "page"]
    if "--all-targets" not in sys.argv:
        pages = pages[:1]
    os.makedirs("out", exist_ok=True)
    out_path = os.path.join("out", time.strftime("cdp-%Y%m%d-%H%M%S.jsonl"))
    with open(out_path, "w", encoding="utf-8") as out:
        clients = []
        for p in pages:
            c = CDP(p["webSocketDebuggerUrl"])
            c.call("Network.enable", {"maxPostDataSize": 2_000_000})
            clients.append((p, c))
        print("capturing", [p["url"] for p, _ in clients], "->", out_path, flush=True)
        reqs = {}
        end = time.time() + seconds
        while time.time() < end:
            time.sleep(0.3)
            for p, c in clients:
                for ev in c.drain():
                    m, prm = ev.get("method"), ev.get("params", {})
                    if m == "Network.requestWillBeSent":
                        r = prm["request"]
                        if filt and not filt.search(r["url"]):
                            continue
                        reqs[prm["requestId"]] = {
                            "t": time.time(), "url": r["url"], "method": r["method"],
                            "reqHeaders": redact_headers(r.get("headers")),
                            "postData": redact(r.get("postData")), "type": prm.get("type"),
                        }
                    elif m == "Network.responseReceived" and prm["requestId"] in reqs:
                        rs = prm["response"]
                        reqs[prm["requestId"]].update(status=rs["status"], resHeaders=redact_headers(rs.get("headers")), mime=rs.get("mimeType"))
                    elif m == "Network.loadingFinished" and prm["requestId"] in reqs:
                        rec = reqs.pop(prm["requestId"])
                        try:
                            body = c.call("Network.getResponseBody", {"requestId": prm["requestId"]}, timeout=5)
                            res = body.get("result", {})
                            txt = res.get("body", "")
                            if res.get("base64Encoded"):
                                txt = "<base64 %d bytes>" % len(txt)
                            rec["body"] = redact(txt[:20000])
                        except Exception as e:
                            rec["body"] = f"<unavailable {e}>"
                        out.write(json.dumps(rec, ensure_ascii=False) + "\n")
                        out.flush()
                        print(rec.get("status"), rec["method"], rec["url"][:160], flush=True)
                    elif m == "Network.loadingFailed" and prm["requestId"] in reqs:
                        rec = reqs.pop(prm["requestId"])
                        rec["failed"] = prm.get("errorText")
                        out.write(json.dumps(rec, ensure_ascii=False) + "\n")
                        out.flush()
    print("done", out_path)


if __name__ == "__main__":
    main()
