"""极简 Chrome DevTools Protocol 客户端。

依赖：Python 3.10+、websockets（本机已安装）。不依赖 Playwright。
Chrome 以 --remote-debugging-port=0 启动，端口与浏览器路径从
<user-data-dir>/DevToolsActivePort 读取；复用同一 profile 的已启动实例。
"""
from __future__ import annotations

import base64
import json
import pathlib
import subprocess
import time
import urllib.parse
import urllib.request
from typing import Any

from websockets.sync.client import connect

CHROME_CANDIDATES = [
    r"C:\Program Files\Google\Chrome\Application\chrome.exe",
    r"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe",
    r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
    r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
]


class CdpError(RuntimeError):
    pass


def find_chrome() -> str:
    for candidate in CHROME_CANDIDATES:
        if pathlib.Path(candidate).exists():
            return candidate
    raise CdpError("未找到 Chrome 或 Edge，可在配置中指定浏览器路径")


def _http_json(port: int, path: str, method: str = "GET", timeout: float = 5) -> Any:
    req = urllib.request.Request(f"http://127.0.0.1:{port}{path}", method=method)
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return json.loads(resp.read().decode("utf-8"))


class Page:
    """一个 Chrome page target 的 CDP 连接。"""

    def __init__(self, ws_url: str, timeout: float = 30, store_events: bool = False) -> None:
        self.ws_url = ws_url
        self.ws = connect(ws_url, max_size=None, open_timeout=timeout)
        self._next_id = 0
        self.store_events = store_events
        self.events: list[dict] = []

    def send(self, method: str, params: dict | None = None, timeout: float = 30) -> dict:
        self._next_id += 1
        req_id = self._next_id
        self.ws.send(json.dumps({"id": req_id, "method": method, "params": params or {}}))
        deadline = time.time() + timeout
        while True:
            remaining = deadline - time.time()
            if remaining <= 0:
                raise TimeoutError(f"CDP {method} 超时")
            raw = self.ws.recv(timeout=remaining)
            msg = json.loads(raw)
            if msg.get("id") != req_id:
                if "id" not in msg and self.store_events:
                    self.events.append(msg)
                continue
            if "error" in msg:
                raise CdpError(f"{method}: {msg['error']}")
            return msg.get("result", {})

    def pump(self, seconds: float = 1.0) -> None:
        """接收已到达的事件，避免后续 send 时事件积压。"""
        deadline = time.time() + seconds
        while True:
            remaining = deadline - time.time()
            if remaining <= 0:
                break
            try:
                raw = self.ws.recv(timeout=remaining)
            except TimeoutError:
                break
            msg = json.loads(raw)
            if "id" not in msg and self.store_events:
                self.events.append(msg)

    def drain_events(self) -> list[dict]:
        events, self.events = self.events, []
        return events

    def evaluate(self, expression: str, await_promise: bool = False, timeout: float = 30) -> Any:
        result = self.send(
            "Runtime.evaluate",
            {"expression": expression, "returnByValue": True, "awaitPromise": await_promise},
            timeout=timeout,
        )
        if result.get("exceptionDetails"):
            raise CdpError(f"JS 异常: {result['exceptionDetails']}")
        return result.get("result", {}).get("value")

    def screenshot(self, path: pathlib.Path) -> None:
        data = self.send("Page.captureScreenshot", {"format": "png"})["data"]
        path.write_bytes(base64.b64decode(data))

    def close(self) -> None:
        try:
            self.ws.close()
        except Exception:  # noqa: BLE001
            pass


class Chrome:
    """启动或复用一个带远程调试端口的 Chrome 实例。"""

    def __init__(
        self,
        profile_dir: pathlib.Path,
        chrome_path: str | None = None,
        initial_url: str = "about:blank",
    ) -> None:
        self.profile_dir = pathlib.Path(profile_dir)
        self.chrome_path = chrome_path or find_chrome()
        self.initial_url = initial_url
        self.port: int | None = None
        self.external = False
        self.proc: subprocess.Popen | None = None

    def _existing_port(self) -> int | None:
        port_file = self.profile_dir / "DevToolsActivePort"
        if not port_file.exists():
            return None
        try:
            port = int(port_file.read_text(encoding="utf-8").splitlines()[0])
            _http_json(port, "/json/version", timeout=2)
            return port
        except Exception:  # noqa: BLE001
            return None

    def start(self, timeout: float = 40) -> None:
        self.profile_dir.mkdir(parents=True, exist_ok=True)
        existing = self._existing_port()
        if existing:
            self.port = existing
            self.external = True
            return
        port_file = self.profile_dir / "DevToolsActivePort"
        if port_file.exists():
            port_file.unlink()
        args = [
            self.chrome_path,
            "--remote-debugging-port=0",
            "--remote-allow-origins=*",
            f"--user-data-dir={self.profile_dir}",
            "--no-first-run",
            "--no-default-browser-check",
            "--window-size=1500,950",
            "--start-maximized",
            self.initial_url,
        ]
        self.proc = subprocess.Popen(
            args,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            close_fds=True,
        )
        deadline = time.time() + timeout
        while time.time() < deadline:
            if self.proc.poll() is not None:
                raise CdpError(
                    f"Chrome 启动后退出（code {self.proc.returncode}），"
                    "可能是同一 profile 已被另一个实例占用或沙箱限制了浏览器运行"
                )
            if port_file.exists():
                lines = port_file.read_text(encoding="utf-8").splitlines()
                if len(lines) >= 2:
                    try:
                        port = int(lines[0])
                        _http_json(port, "/json/version", timeout=2)
                        self.port = port
                        return
                    except Exception:  # noqa: BLE001
                        pass
            time.sleep(0.25)
        raise TimeoutError("等待 Chrome DevTools 端口超时")

    def targets(self) -> list[dict]:
        if not self.port:
            raise CdpError("Chrome 尚未启动")
        return _http_json(self.port, "/json/list")

    def pages(self) -> list[dict]:
        return [t for t in self.targets() if t.get("type") == "page"]

    def find_target(self, contains: str | None = None) -> dict | None:
        pages = self.pages()
        if contains:
            for target in pages:
                haystack = f"{target.get('url', '')} {target.get('title', '')}"
                if contains in haystack:
                    return target
        return pages[0] if pages else None

    def open_target(self, url: str) -> dict:
        if not self.port:
            raise CdpError("Chrome 尚未启动")
        encoded = urllib.parse.quote(url, safe="")
        return _http_json(self.port, f"/json/new?{encoded}", method="PUT")

    def attach(self, contains: str | None = None, timeout: float = 30, store_events: bool = False) -> Page:
        deadline = time.time() + timeout
        while time.time() < deadline:
            target = self.find_target(contains)
            if target and target.get("webSocketDebuggerUrl"):
                return Page(target["webSocketDebuggerUrl"], store_events=store_events)
            time.sleep(0.5)
        raise TimeoutError("等待页面 target 超时")

    def stop(self) -> None:
        if self.external:
            return
        if self.proc and self.proc.poll() is None:
            try:
                self.proc.terminate()
                self.proc.wait(timeout=5)
            except Exception:  # noqa: BLE001
                try:
                    self.proc.kill()
                except Exception:  # noqa: BLE001
                    pass
