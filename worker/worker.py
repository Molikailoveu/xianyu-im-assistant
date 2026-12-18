"""闲鱼网页版 IM 本地 Worker。

职责：持有本机 Chrome（CDP），提供只监听 127.0.0.1 的 HTTP 接口给 DSH 插件调用：
- 会话列表、会话消息读取（结构化）
- 发送文本并校验发送结果
- 登录状态、前置登录窗口

不持有业务状态、不生成文案、不存储模型密钥。
"""
from __future__ import annotations

import argparse
import hmac
import json
import logging
import os
import pathlib
import re
import secrets
import sys
import threading
import time
import traceback
from datetime import datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, unquote, urlparse

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))

from cdp import Chrome, CdpError  # noqa: E402

IM_URL = "https://www.goofish.com/im"
VERSION = "0.1.0"

log = logging.getLogger("xianyu-worker")


class ImError(RuntimeError):
    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code
        self.message = message


# ---------------------------------------------------------------- JS snippets

JS_PAGE_STATE = r"""
(() => {
  const body = document.body ? document.body.innerText : '';
  const loginModal = body.includes('手机扫码安全登录') ||
    (body.includes('短信登录') && body.includes('密码登录'));
  const list = !!document.querySelector('#conv-list-scrollable');
  const itemCount = document.querySelectorAll('[class*="conversation-item--"]').length;
  return JSON.stringify({
    href: location.href,
    loginModal,
    list,
    itemCount,
    loggedIn: !loginModal && (list || itemCount > 0),
  });
})()
"""

JS_CHATS = r"""
(() => {
  const items = Array.from(document.querySelectorAll('[class*="conversation-item--"]'));
  function sessionInfo(el) {
    const key = Object.keys(el).find(k => k.startsWith('__reactFiber$'));
    let f = key ? el[key] : null;
    for (let d = 0; f && d < 25; d++, f = f.return) {
      const p = f.memoizedProps;
      if (p && p.sessionInfo) {
        let si = p.sessionInfo;
        if (typeof si === 'string') { try { si = JSON.parse(si); } catch (e) { return null; } }
        return si;
      }
    }
    return null;
  }
  return JSON.stringify(items.map(el => {
    const si = sessionInfo(el) || {};
    const nameEl = Array.from(el.querySelectorAll('div')).find(x => {
      const s = x.getAttribute('style') || '';
      return s.includes('font-weight: 500') && s.includes('font-size: 14px');
    });
    const hasName = !!(nameEl && (nameEl.innerText || '').trim() && getComputedStyle(nameEl).display !== 'none');
    let summary = si.summary;
    if (typeof summary === 'string') {
      try { summary = JSON.parse(summary); } catch { summary = null; }
    }
    const latestMessage = summary && summary.latestMessage ? summary.latestMessage : null;
    return {
      text: el.innerText || '',
      sessionId: si.sessionId ? String(si.sessionId) : '',
      sessionType: si.sessionType,
      unread: si.unread || 0,
      loading: !hasName,
      lastMessageId: latestMessage && latestMessage.messageId ? String(latestMessage.messageId) : '',
      lastMessageAt: latestMessage && latestMessage.timeStamp ? Number(latestMessage.timeStamp) : null,
    };
  }));
})()
"""

JS_OPEN_CHAT = r"""
(() => {
  const sid = %s;
  function sessionInfo(el) {
    const key = Object.keys(el).find(k => k.startsWith('__reactFiber$'));
    let f = key ? el[key] : null;
    for (let d = 0; f && d < 25; d++, f = f.return) {
      const p = f.memoizedProps;
      if (p && p.sessionInfo) {
        let si = p.sessionInfo;
        if (typeof si === 'string') { try { si = JSON.parse(si); } catch (e) { return null; } }
        return si;
      }
    }
    return null;
  }
  const ta = document.querySelector('textarea');
  if (ta && ta.value && ta.value.trim()) return JSON.stringify({ok: false, code: 'input_busy'});
  const items = Array.from(document.querySelectorAll('[class*="conversation-item--"]'));
  const el = items.find(i => { const si = sessionInfo(i); return si && String(si.sessionId) === sid; });
  if (!el) return JSON.stringify({ok: false, code: 'not_visible', count: items.length});
  el.click();
  const lines = (el.innerText || '').split('\n').map(s => s.trim()).filter(Boolean);
  let name = lines[0] || '';
  if (/^\d+$/.test(name) && lines.length > 1) name = lines[1];
  return JSON.stringify({ok: true, name});
})()
"""

JS_CHAT_SCROLL = r"""
(() => {
  const holder = document.querySelector('.rc-virtual-list-holder');
  if (!holder) return JSON.stringify({ok: false});
  holder.scrollTop = %s;
  holder.dispatchEvent(new Event('scroll', {bubbles: true}));
  return JSON.stringify({
    ok: true,
    scrollTop: holder.scrollTop,
    scrollHeight: holder.scrollHeight,
    clientHeight: holder.clientHeight,
  });
})()
"""

JS_CHAT_LOADED = r"""
(() => {
  const bar = document.querySelector('[class*="message-topbar--"]');
  const barText = bar ? bar.innerText : '';
  const list = !!document.querySelector('[class*="message-list-reverse--"]');
  const rows = document.querySelectorAll('[class*="message-row--"]').length;
  return JSON.stringify({barText, list, rows});
})()
"""

JS_CURRENT_SESSION = r"""
(() => {
  const elements = Array.from(document.querySelectorAll('[class*="message-row--"]'));
  const container = document.querySelector('[class*="message-list-reverse--"]');
  if (container) elements.push(container);
  for (const el of elements) {
    const key = Object.keys(el).find(k => k.startsWith('__reactFiber$'));
    let f = key ? el[key] : null;
    for (let d = 0; f && d < 35; d++, f = f.return) {
      const p = f.memoizedProps;
      if (p && p.sessionInfo) {
        let si = p.sessionInfo;
        if (typeof si === 'string') {
          try { si = JSON.parse(si); } catch (e) { continue; }
        }
        if (si && si.sessionId) return String(si.sessionId);
      }
    }
  }
  return '';
})()
"""

JS_MESSAGES = r"""
(() => {
  const rows = Array.from(document.querySelectorAll('[class*="message-row--"]'));
  const out = [];
  for (const el of rows) {
    const fiberKey = Object.keys(el).find(k => k.startsWith('__reactFiber$'));
    let f = fiberKey ? el[fiberKey] : null;
    let found = null;
    for (let d = 0; f && d < 30 && !found; d++, f = f.return) {
      const p = f.memoizedProps;
      if (p && p.message) {
        let m = p.message;
        if (typeof m === 'string') { try { m = JSON.parse(m); } catch (e) { continue; } }
        if (m && typeof m === 'object') found = {m, isMyMsg: !!p.isMyMsg};
      }
    }
    if (!found) continue;
    const m = found.m;
    const content = m.content || {};
    const custom = content.custom || {};
    let text = '';
    let kind = 'other';
    if (content.contentType === 1 || custom.type === 1) {
      kind = 'text';
      text = (content.text && typeof content.text.text === 'string' && content.text.text) ||
        custom.summary || '';
      if (custom.data) {
        try {
          const bin = atob(custom.data);
          const bytes = Uint8Array.from(bin, c => c.charCodeAt(0));
          const decoded = JSON.parse(new TextDecoder().decode(bytes));
          if (decoded && decoded.text && typeof decoded.text.text === 'string') {
            text = decoded.text.text;
          }
        } catch (e) {}
      }
    } else {
      text = custom.summary || '';
    }
    const ext = m.extension || {};
    let itemId = null;
    try {
      if (ext.reminderUrl) itemId = new URL(ext.reminderUrl).searchParams.get('itemId');
    } catch (e) {}
    out.push({
      id: String(m.messageId || ''),
      time: Number(m.timeStamp != null ? m.timeStamp : (m.createAt || 0)),
      cid: String(m.cid || ''),
      text: String(text || ''),
      kind,
      isMyMsg: found.isMyMsg,
      itemId,
      sender: (m.sender && m.sender.uid) || ext.senderUserId || null,
    });
  }
  const seen = {};
  const dedup = [];
  for (const x of out) {
    if (!x.id || seen[x.id]) continue;
    seen[x.id] = true;
    dedup.push(x);
  }
  dedup.sort((a, b) => (a.time || 0) - (b.time || 0));
  return JSON.stringify(dedup);
})()
"""

JS_SEND_BUTTON_STATE = r"""
(() => {
  const ta = document.querySelector('textarea');
  const btn = Array.from(document.querySelectorAll('button'))
    .find(b => (b.innerText || '').replace(/\s/g, '') === '发送');
  return JSON.stringify({
    hasTextarea: !!ta,
    value: ta ? ta.value : null,
    hasButton: !!btn,
    disabled: btn ? !!btn.disabled : null,
  });
})()
"""


def js_set_input(text: str) -> str:
    return (
        "(() => { const ta = document.querySelector('textarea'); if (!ta) return false;"
        " const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set;"
        f" setter.call(ta, {json.dumps(text, ensure_ascii=False)});"
        " ta.dispatchEvent(new Event('input', {bubbles: true})); return true; })()"
    )


def js_clear_input() -> str:
    return (
        "(() => { const ta = document.querySelector('textarea'); if (!ta) return false;"
        " const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set;"
        " setter.call(ta, ''); ta.dispatchEvent(new Event('input', {bubbles: true})); return true; })()"
    )


def js_click_send() -> str:
    return (
        "(() => {"
        " const ta = document.querySelector('textarea');"
        " if (!ta || !ta.value.trim()) return 'empty';"
        " const btn = Array.from(document.querySelectorAll('button'))"
        "   .find(b => (b.innerText || '').replace(/\\s/g, '') === '发送');"
        " if (!btn) return 'no_button';"
        " if (btn.disabled) return 'disabled';"
        " btn.click();"
        " return 'clicked';"
        "})()"
    )


def topbar_display_name(bar_text: str) -> str:
    """从会话顶部栏提取昵称；顶部栏文本形如 “昵称\\n(掩码)\\n闲鱼号”。"""
    lines = [line.strip() for line in str(bar_text or "").splitlines() if line.strip()]
    if not lines:
        return ""
    name = lines[0]
    name = re.sub(r"\s*闲鱼号\s*$", "", name)
    # 某些布局下昵称与掩码在同一行：昵称(张***三)
    name = re.sub(r"\s*[（(][^()（）]*\*[^()（）]*[)）]\s*$", "", name)
    return name.strip()


# ---------------------------------------------------------------- IM adapter


class GoofishIM:
    def __init__(self, profile_dir: pathlib.Path, chrome_path: str | None = None) -> None:
        self.profile_dir = profile_dir
        self.chrome_path = chrome_path
        self.chrome: Chrome | None = None
        self.page = None
        self.active_session: str | None = None
        self.lock = threading.RLock()
        self.cached_state: dict | None = None

    # ---- page management
    def _drop_page(self) -> None:
        if self.page is not None:
            try:
                self.page.close()
            except Exception:  # noqa: BLE001
                pass
        self.page = None

    def _ensure_page(self, allow_launch: bool = False):
        if self.page is not None:
            try:
                self.page.evaluate("1")
                return self.page
            except Exception:  # noqa: BLE001
                log.warning("页面连接失效，尝试重连")
                self._drop_page()
        if self.chrome is None and not allow_launch:
            raise ImError("browser_unavailable", "Chrome 尚未启动；请在面板点“启动 Worker”或“打开闲鱼窗口”")
        # 先尝试附着到仍在运行的 Chrome；只有明确要求时才启动新 Chrome
        if self.chrome is not None:
            try:
                target = self.chrome.find_target("goofish")
            except Exception:  # noqa: BLE001
                target = None
            if target:
                try:
                    page = self.chrome.attach("goofish")
                    page.send("Runtime.enable")
                    page.send("Page.enable")
                    self.page = page
                    log.info("已重新连接闲鱼 IM 页面")
                    return page
                except Exception as exc:  # noqa: BLE001
                    log.warning("重连现有页面失败: %s", exc)
        if not allow_launch:
            raise ImError(
                "browser_unavailable",
                "Chrome 窗口已关闭或页面不可用；请在面板点“打开闲鱼窗口”恢复",
            )
        if self.chrome is None:
            self.chrome = Chrome(self.profile_dir, chrome_path=self.chrome_path, initial_url=IM_URL)
        try:
            self.chrome.start()
            if not self.chrome.find_target("goofish"):
                self.chrome.open_target(IM_URL)
            self.page = self.chrome.attach("goofish")
            self.page.send("Runtime.enable")
            self.page.send("Page.enable")
            log.info("已连接闲鱼 IM 页面")
            return self.page
        except Exception as exc:  # noqa: BLE001
            log.error("连接 Chrome/IM 页面失败: %s", exc)
            self._drop_page()
            raise ImError("browser_unavailable", f"连接 Chrome 失败：{exc}") from exc

    def _evaluate(self, expression: str, timeout: float = 20):
        page = self._ensure_page()
        try:
            return page.evaluate(expression, timeout=timeout)
        except Exception as exc:  # noqa: BLE001
            log.warning("页面求值失败，将重连: %s", exc)
            self._drop_page()
            raise ImError("page_error", f"页面操作失败：{exc}") from exc

    # ---- basic state
    def page_state(self) -> dict:
        data = json.loads(self._evaluate(JS_PAGE_STATE, timeout=15))
        self.cached_state = data
        return data

    def health(self) -> dict:
        if self.lock.acquire(blocking=False):
            try:
                state = self.page_state()
                return {
                    "ok": True,
                    "browser": True,
                    "loggedIn": bool(state.get("loggedIn")),
                    "url": state.get("href"),
                    "itemCount": state.get("itemCount"),
                    "version": VERSION,
                }
            except ImError as exc:
                return {
                    "ok": True,
                    "browser": False,
                    "loggedIn": bool((self.cached_state or {}).get("loggedIn")),
                    "error": exc.message,
                    "version": VERSION,
                }
            finally:
                self.lock.release()
        # 有会话/发送操作占用锁：不要阻塞健康检查，返回最近一次已知状态
        browser = False
        try:
            browser = bool(self.chrome and self.chrome.find_target("goofish"))
        except Exception:  # noqa: BLE001
            browser = False
        return {
            "ok": True,
            "browser": browser,
            "loggedIn": bool((self.cached_state or {}).get("loggedIn")),
            "url": (self.cached_state or {}).get("href"),
            "version": VERSION,
            "busy": True,
        }

    # ---- chats
    def chats(self) -> list[dict]:
        with self.lock:
            state = self.page_state()
            if not state.get("loggedIn"):
                return []
            raw = json.loads(self._evaluate(JS_CHATS, timeout=20))
            chats: list[dict] = []
            for index, item in enumerate(raw):
                if item.get("sessionType") != 1 or not item.get("sessionId"):
                    continue
                lines = [line.strip() for line in (item.get("text") or "").splitlines() if line.strip()]
                if lines and lines[0].isdigit() and len(lines) > 1:
                    lines = lines[1:]
                if item.get("loading"):
                    # 列表名称/头像还在骨架屏加载中，不能把预览当成昵称去覆盖已有名称
                    name = ""
                    preview = lines[0] if lines else ""
                    time_text = lines[-1] if len(lines) > 1 else ""
                else:
                    name = lines[0] if lines else ""
                    time_text = lines[-1] if len(lines) > 1 else ""
                    preview = lines[-2] if len(lines) > 2 else ""
                chats.append({
                    "sessionId": str(item.get("sessionId")),
                    "name": name,
                    "preview": preview,
                    "timeText": time_text,
                    "unread": int(item.get("unread") or 0),
                    "order": index,
                    "lastMessageId": str(item.get("lastMessageId") or ""),
                    "lastMessageAt": item.get("lastMessageAt"),
                })
            return chats

    # ---- open chat
    def _try_open_chat(self, target: str) -> dict | None:
        result = json.loads(self._evaluate(JS_OPEN_CHAT % json.dumps(target), timeout=20))
        if result.get("ok"):
            return result
        if result.get("code") == "input_busy":
            raise ImError("input_busy", "当前输入框有未发送文字，先处理它再切换会话")
        return None

    def _scroll_chats(self, top: int) -> dict:
        return json.loads(self._evaluate(JS_CHAT_SCROLL % int(max(0, top)), timeout=10))

    def open_chat(self, session_id: str) -> dict:
        target = str(session_id)
        scrolled = False
        result: dict | None = None
        try:
            result = self._try_open_chat(target)
            if result is None:
                # 虚拟列表只渲染当前窗口；从顶部开始按页滚动查找历史会话
                scrolled = True
                metrics = self._scroll_chats(0)
                if not metrics.get("ok"):
                    raise ImError("not_visible", "找不到会话列表（页面结构可能已变化）")
                time.sleep(0.45)
                result = self._try_open_chat(target)
                if result is None:
                    client_height = int(metrics.get("clientHeight") or 0)
                    max_scroll = max(0, int(metrics.get("scrollHeight") or 0) - client_height)
                    step = max(180, int(client_height * 0.75))
                    positions = list(range(0, max_scroll + 1, step))
                    if not positions or positions[-1] != max_scroll:
                        positions.append(max_scroll)
                    for pos in positions[1:]:
                        self._scroll_chats(pos)
                        time.sleep(0.45)
                        result = self._try_open_chat(target)
                        if result is not None:
                            break
            if result is None:
                raise ImError("not_visible", "目标会话不在当前会话列表中，请确认闲鱼窗口的会话是否还在")
            self.active_session = target
            name = result.get("name") or ""
            display_name = ""
            verified = False
            verify_deadline = time.time() + 8
            while time.time() < verify_deadline:
                try:
                    current_sid = str(self._evaluate(JS_CURRENT_SESSION, timeout=10) or "")
                    loaded = json.loads(self._evaluate(JS_CHAT_LOADED, timeout=10))
                except ImError:
                    break
                display_name = topbar_display_name(loaded.get("barText") or "") or display_name
                if current_sid == target:
                    verified = True
                    break
                # 空会话没有消息行；仅在列表已就绪且顶部昵称匹配时放行
                if loaded.get("list") and int(loaded.get("rows") or 0) == 0:
                    expected = name or display_name
                    if expected and display_name and (expected == display_name or expected in (loaded.get("barText") or "")):
                        verified = True
                        break
                time.sleep(0.25)
            if not verified:
                raise ImError("open_failed", "无法确认当前会话已切换到目标会话，请稍后重试")
            return {"sessionId": target, "name": name or display_name, "displayName": display_name}
        finally:
            if scrolled:
                try:
                    self._scroll_chats(0)
                    time.sleep(0.2)
                except ImError:
                    pass

    # ---- messages
    def _read_messages(self, limit: int = 30) -> list[dict]:
        raw = json.loads(self._evaluate(JS_MESSAGES, timeout=30))
        messages = raw if isinstance(raw, list) else []
        if limit and limit > 0:
            messages = messages[-limit:]
        return messages

    def messages(self, session_id: str, limit: int = 20) -> dict:
        with self.lock:
            opened = self.open_chat(session_id)
            time.sleep(0.5)
            messages = self._read_messages(limit)
            return {
                "sessionId": str(session_id),
                "name": opened.get("name") or "",
                "displayName": opened.get("displayName") or "",
                "messages": messages,
                "lastMessageId": messages[-1]["id"] if messages else "",
            }

    # ---- send
    def send(self, session_id: str, text: str, expected_last_message_id: str) -> dict:
        text = (text or "").strip()
        if not text:
            raise ImError("empty_text", "回复内容为空")
        if len(text) > 1000:
            raise ImError("too_long", "回复内容超过 1000 字")
        with self.lock:
            opened = self.open_chat(session_id)
            time.sleep(0.5)
            messages = self._read_messages(30)
            if not messages:
                raise ImError("stale", "会话没有可验证的消息")
            current_sid = str(self._evaluate(JS_CURRENT_SESSION, timeout=10) or "")
            if current_sid != str(session_id):
                raise ImError("open_failed", "当前会话已切换，取消发送")
            last = messages[-1]
            if last.get("isMyMsg"):
                raise ImError("stale", "最后一条是账号主已发出的消息，草稿已过期")
            if expected_last_message_id and last.get("id") != expected_last_message_id:
                raise ImError("stale", "会话已经出现新消息，请重新生成草稿")
            state = json.loads(self._evaluate(JS_SEND_BUTTON_STATE, timeout=15))
            if not state.get("hasTextarea"):
                raise ImError("no_input", "当前会话没有可用的输入框")
            if state.get("value"):
                raise ImError("input_busy", "输入框里有未发送文字，未执行发送")
            if not state.get("hasButton"):
                raise ImError("no_button", "找不到发送按钮")

            before_ids = {m["id"] for m in messages}
            if not self._evaluate(js_set_input(text), timeout=15):
                raise ImError("no_input", "写入输入框失败")
            deadline = time.time() + 3
            while time.time() < deadline:
                state = json.loads(self._evaluate(JS_SEND_BUTTON_STATE, timeout=15))
                if state.get("hasButton") and state.get("disabled") is False:
                    break
                time.sleep(0.2)
            if state.get("disabled") is not False:
                self._evaluate(js_clear_input(), timeout=15)
                raise ImError("send_unavailable", "输入文字后发送按钮仍不可用")
            current_sid = str(self._evaluate(JS_CURRENT_SESSION, timeout=10) or "")
            if current_sid != str(session_id):
                self._evaluate(js_clear_input(), timeout=15)
                raise ImError("open_failed", "发送前会话已切换，已取消发送")

            click_result = self._evaluate(js_click_send(), timeout=15)
            if click_result != "clicked":
                self._evaluate(js_clear_input(), timeout=15)
                raise ImError("send_unavailable", f"点击发送按钮失败：{click_result}")

            deadline = time.time() + 12
            sent = None
            while time.time() < deadline:
                time.sleep(0.6)
                current = self._read_messages(30)
                for message in current:
                    if message["id"] in before_ids:
                        continue
                    if message.get("isMyMsg") and message.get("text", "").strip() == text:
                        sent = message
                        break
                if sent:
                    break
            if not sent:
                # 不确定是否已发出：清空输入框，交给主程序标记为失败，不自动重试
                try:
                    self._evaluate(js_clear_input(), timeout=15)
                except ImError:
                    pass
                raise ImError("unverified", "点击发送后未能确认对方/页面收到新消息，请人工检查闲鱼窗口")
            log.info("已发送消息 %s 到会话 %s", sent.get("id"), session_id)
            return {
                "message": sent,
                "sessionId": str(session_id),
                "name": opened.get("displayName") or opened.get("name") or "",
            }

    # ---- navigation
    def open_login(self) -> dict:
        with self.lock:
            self._drop_page()
            page = self._ensure_page(allow_launch=True)
            try:
                href = str(page.evaluate("location.href", timeout=10) or "")
            except Exception:  # noqa: BLE001
                href = ""
            try:
                page.send("Page.bringToFront")
                if "/im" not in href:
                    page.send("Page.navigate", {"url": IM_URL})
            except Exception:  # noqa: BLE001
                pass
            return {"ok": True}

    def close(self) -> None:
        with self.lock:
            self._drop_page()
            if self.chrome is not None:
                try:
                    self.chrome.stop()
                except Exception:  # noqa: BLE001
                    pass
                self.chrome = None


# ---------------------------------------------------------------- HTTP server


def make_handler(worker: "WorkerApp"):
    class Handler(BaseHTTPRequestHandler):
        server_version = "XianyuWorker/" + VERSION

        def log_message(self, fmt, *args):  # noqa: A003
            log.debug("%s - %s", self.address_string(), fmt % args)

        def _send_json(self, status: int, data: object) -> None:
            body = json.dumps(data, ensure_ascii=False).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(body)

        def _authorized(self) -> bool:
            token = self.headers.get("X-Worker-Token") or ""
            return hmac.compare_digest(token, worker.token)

        def _read_json(self) -> dict:
            try:
                length = int(self.headers.get("Content-Length") or 0)
            except ValueError:
                length = 0
            if length <= 0:
                return {}
            if length > 1024 * 1024:
                raise ImError("too_large", "请求体过大")
            raw = self.rfile.read(length)
            try:
                data = json.loads(raw.decode("utf-8") or "{}")
            except Exception as exc:  # noqa: BLE001
                raise ImError("bad_json", f"请求体不是 JSON：{exc}") from exc
            return data if isinstance(data, dict) else {}

        def do_GET(self):  # noqa: N802
            self._handle("GET")

        def do_POST(self):  # noqa: N802
            self._handle("POST")

        def _handle(self, method: str) -> None:
            if not self._authorized():
                self._send_json(401, {"ok": False, "code": "unauthorized", "error": "令牌无效"})
                return
            url = urlparse(self.path)
            path = unquote(url.path)
            query = parse_qs(url.query)
            try:
                if method == "GET" and path == "/health":
                    self._send_json(200, worker.im.health())
                    return
                if method == "GET" and path == "/chats":
                    self._send_json(200, {"ok": True, "chats": worker.im.chats()})
                    return
                if method == "GET" and path.startswith("/chats/") and path.endswith("/messages"):
                    session_id = path[len("/chats/"):-len("/messages")]
                    limit = int((query.get("limit") or ["20"])[0])
                    limit = max(1, min(limit, 50))
                    self._send_json(200, {"ok": True, **worker.im.messages(session_id, limit)})
                    return
                if method == "POST" and path == "/send":
                    data = self._read_json()
                    result = worker.im.send(
                        str(data.get("sessionId") or ""),
                        str(data.get("text") or ""),
                        str(data.get("expectedLastMessageId") or ""),
                    )
                    self._send_json(200, {"ok": True, **result})
                    return
                if method == "POST" and path == "/login/open":
                    self._send_json(200, worker.im.open_login())
                    return
                if method == "POST" and path == "/shutdown":
                    self._send_json(200, {"ok": True})
                    worker.request_shutdown()
                    return
                self._send_json(404, {"ok": False, "code": "not_found", "error": "接口不存在"})
            except ImError as exc:
                self._send_json(200, {"ok": False, "code": exc.code, "error": exc.message})
            except Exception as exc:  # noqa: BLE001
                log.error("请求 %s %s 失败: %s\n%s", method, path, exc, traceback.format_exc())
                self._send_json(200, {"ok": False, "code": "internal", "error": str(exc)})

    return Handler


class WorkerApp:
    def __init__(self, data_dir: pathlib.Path, profile_dir: pathlib.Path,
                 chrome_path: str | None = None) -> None:
        self.data_dir = data_dir
        self.profile_dir = profile_dir
        self.token = secrets.token_urlsafe(24)
        self.im = GoofishIM(profile_dir, chrome_path=chrome_path)
        self.server: ThreadingHTTPServer | None = None
        self.runtime_file = data_dir / "runtime.json"

    def request_shutdown(self) -> None:
        def _shutdown() -> None:
            time.sleep(0.2)
            if self.server is not None:
                self.server.shutdown()
        threading.Thread(target=_shutdown, daemon=True).start()

    def write_runtime(self, port: int) -> None:
        payload = {
            "url": f"http://127.0.0.1:{port}",
            "port": port,
            "token": self.token,
            "pid": os.getpid(),
            "version": VERSION,
            "startedAt": datetime.now().isoformat(timespec="seconds"),
        }
        tmp = self.runtime_file.with_suffix(".json.tmp")
        tmp.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
        tmp.replace(self.runtime_file)

    def remove_runtime(self) -> None:
        try:
            if self.runtime_file.exists():
                current = json.loads(self.runtime_file.read_text(encoding="utf-8"))
                if current.get("pid") == os.getpid():
                    self.runtime_file.unlink()
        except Exception:  # noqa: BLE001
            pass

    def serve(self) -> int:
        self.data_dir.mkdir(parents=True, exist_ok=True)
        self.profile_dir.parent.mkdir(parents=True, exist_ok=True)
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), make_handler(self))
        self.server.daemon_threads = True
        port = self.server.server_address[1]
        self.write_runtime(port)
        log.info("Worker 已启动: http://127.0.0.1:%s pid=%s", port, os.getpid())
        try:
            # 预先启动 Chrome 并打开 IM；失败也保持服务在线，便于面板显示错误
            try:
                with self.im.lock:
                    self.im._ensure_page(allow_launch=True)
            except Exception as exc:  # noqa: BLE001
                log.error("启动时打开 Chrome 失败: %s", exc)
            self.server.serve_forever()
        finally:
            self.server.server_close()
            self.im.close()
            self.remove_runtime()
            log.info("Worker 已退出")
        return 0


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--data-dir", default=str(pathlib.Path(__file__).resolve().parent.parent / "data"))
    parser.add_argument("--profile-dir", default=str(pathlib.Path(__file__).resolve().parent.parent / ".secrets" / "chrome-profile"))
    parser.add_argument("--chrome-path", default="")
    parser.add_argument("--log-level", default="INFO")
    args = parser.parse_args()

    data_dir = pathlib.Path(args.data_dir).resolve()
    profile_dir = pathlib.Path(args.profile_dir).resolve()
    data_dir.mkdir(parents=True, exist_ok=True)
    logging.basicConfig(
        level=getattr(logging, str(args.log_level).upper(), logging.INFO),
        format="%(asctime)s %(levelname)s %(message)s",
        handlers=[
            logging.FileHandler(data_dir / "worker.log", encoding="utf-8"),
            logging.StreamHandler(sys.stdout),
        ],
    )
    worker = WorkerApp(data_dir, profile_dir, chrome_path=args.chrome_path or None)
    return worker.serve()


if __name__ == "__main__":
    sys.exit(main())
