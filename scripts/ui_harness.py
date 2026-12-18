"""UI harness：用 mock 数据在独立 Chrome 中渲染插件面板并截图。

只用于前端布局/交互冒烟测试；不会连接真实 Worker、模型或闲鱼账号。
"""
from __future__ import annotations

import base64
import json
import pathlib
import shutil
import sys
import threading
import time
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer

ROOT = pathlib.Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "worker"))

from cdp import CdpError, Chrome  # noqa: E402

OUT = ROOT / ".tmp" / "ui-harness"
PROFILE = ROOT / ".tmp" / "ui-harness-profile"


class QuietHandler(SimpleHTTPRequestHandler):
    def log_message(self, format, *args):  # noqa: A002
        pass


def wait_for(page, expression: str, timeout: float = 30):
    deadline = time.time() + timeout
    last_error = None
    while time.time() < deadline:
        try:
            value = page.evaluate(expression)
            if value:
                return value
        except CdpError as exc:
            last_error = exc
        time.sleep(0.25)
    raise TimeoutError(f"等待超时：{expression}（last={last_error}）")


def click_text(page, selector: str, text: str, exact: bool = True) -> None:
    expression = """
      (() => {
        const selector = %s;
        const text = %s;
        const exact = %s;
        const target = Array.from(document.querySelectorAll(selector)).find(el => {
          const value = (el.innerText || '').trim();
          return exact ? value === text : value.includes(text);
        });
        if (!target) return false;
        target.click();
        return true;
      })()
    """ % (json.dumps(selector), json.dumps(text), "true" if exact else "false")
    if not page.evaluate(expression):
        raise RuntimeError(f"找不到可点击元素：{selector} -> {text}")


def snapshot(page, chrome, name: str):
    """截图；CDP 偶发超时时换一条页面连接重试。"""
    OUT.mkdir(parents=True, exist_ok=True)
    for attempt in range(2):
        try:
            data = page.send("Page.captureScreenshot", {"format": "png"}, timeout=15)["data"]
            (OUT / name).write_bytes(base64.b64decode(data))
            return page
        except Exception:  # noqa: BLE001
            if attempt == 1:
                raise
            try:
                page.close()
            except Exception:  # noqa: BLE001
                pass
            time.sleep(0.5)
            page = chrome.attach("ui-harness")
            page.send("Page.enable")
    return page


def main() -> int:
    handler = partial(QuietHandler, directory=str(ROOT))
    server = ThreadingHTTPServer(("127.0.0.1", 0), handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    url = f"http://127.0.0.1:{server.server_port}/tests/ui-harness.html"
    shutil.rmtree(PROFILE, ignore_errors=True)
    OUT.mkdir(parents=True, exist_ok=True)
    chrome = Chrome(PROFILE, initial_url=url)
    page = None
    summary: dict = {"url": url}
    try:
        chrome.start()
        page = chrome.attach("ui-harness")
        page.send("Page.enable")
        wait_for(page, "!!window.__harnessReady && !!document.getElementById('sidebar-slot')", 40)
        wait_for(page, "!!document.querySelector('button[title=\"闲鱼私信助手\"]')", 40)

        if not page.evaluate("(() => { const b = document.querySelector('button[title=\"闲鱼私信助手\"]'); if (!b) return false; b.click(); return true; })()"):
            raise RuntimeError("找不到侧边栏按钮")
        wait_for(page, "!!document.querySelector('.xy-panel')", 20)
        wait_for(page, "document.querySelectorAll('.xy-chat-item').length >= 4", 20)
        page.evaluate("(() => { const shell = document.querySelector('.fake-shell'); if (shell) shell.style.display = 'none'; document.body.style.background = '#e9edf2'; })()")
        time.sleep(0.7)
        page = snapshot(page, chrome, "01-chat.png")
        summary["chat"] = page.evaluate("""
          ({
            header: document.querySelector('.xy-header')?.innerText || '',
            buttons: Array.from(document.querySelectorAll('.xy-header-actions button')).map(b => b.innerText.trim()),
            tabs: Array.from(document.querySelectorAll('.xy-tab')).map(b => b.innerText.trim()),
            chatCount: document.querySelectorAll('.xy-chat-item').length,
            hasOldLabels: document.body.innerText.includes('打开登录窗口') || document.body.innerText.includes('暂停自动检查'),
            hasShowWindow: document.body.innerText.includes('显示闲鱼窗口'),
            hasAvatar: !!document.querySelector('.xy-avatar'),
            hasAutoSwitch: !!document.querySelector('.xy-switch'),
            selected: document.querySelector('.xy-chat-item.selected')?.innerText.replace(/\\n/g, ' | ') || '',
          })
        """)

        click_text(page, ".xy-tab", "商品资料")
        wait_for(page, "!!document.querySelector('.xy-item-grid')", 15)
        wait_for(page, "document.querySelectorAll('.xy-item-card').length >= 2", 15)
        time.sleep(0.4)
        page = snapshot(page, chrome, "02-items.png")
        summary["items"] = page.evaluate("""
          ({
            banner: document.querySelector('.xy-banner')?.innerText || '',
            gridCount: document.querySelectorAll('.xy-item-card').length,
            labels: Array.from(document.querySelectorAll('.xy-section-title')).map(el => el.innerText.trim()),
            buttons: Array.from(document.querySelectorAll('.xy-page button')).map(b => b.innerText.trim()),
            textHasListingNote: document.body.innerText.includes('不会同步或上架到闲鱼'),
          })
        """)

        click_text(page, ".xy-page button", "新增商品资料")
        wait_for(page, "document.querySelectorAll('.xy-page .xy-section').length >= 3", 15)
        time.sleep(0.4)
        page = snapshot(page, chrome, "03-item-form.png")
        summary["itemForm"] = page.evaluate("""
          ({
            sections: Array.from(document.querySelectorAll('.xy-page .xy-section-title')).map(el => el.innerText.trim()),
            fieldCount: document.querySelectorAll('.xy-page .xy-field').length,
            buttons: Array.from(document.querySelectorAll('.xy-page button')).map(b => b.innerText.trim()),
            banner: document.querySelector('.xy-banner')?.innerText || '',
          })
        """)

        click_text(page, ".xy-page button", "取消")
        wait_for(page, "!!document.querySelector('.xy-item-grid')", 15)
        click_text(page, ".xy-tab", "设置")
        wait_for(page, "Array.from(document.querySelectorAll('.xy-section-title')).some(el => el.innerText.trim() === '模型')", 20)
        time.sleep(0.5)
        page = snapshot(page, chrome, "04-settings.png")
        summary["settings"] = page.evaluate("""
          ({
            sections: Array.from(document.querySelectorAll('.xy-section-title')).map(el => el.innerText.trim()),
            hasDefaultInfoLabel: document.body.innerText.includes('默认商品资料'),
            hasChromeNote: document.body.innerText.includes('关闭窗口不会退出闲鱼登录'),
            hasOldDefaultLabel: document.body.innerText.includes('默认商品\\n') || document.body.innerText.includes('默认商品 '),
          })
        """)

        click_text(page, ".xy-tab", "对话")
        wait_for(page, "document.querySelectorAll('.xy-chat-item').length >= 4", 15)
        wait_for(page, "!!document.querySelector('.xy-draft textarea')", 15)
        summary["selectedBeforeSend"] = page.evaluate("document.querySelector('.xy-chat-item.selected .xy-chat-name')?.innerText || ''")
        click_text(page, ".xy-draft-actions button", "确认并发送")
        wait_for(page, "window.__harness.state.chats.find(chat => chat.sessionId === 's1').draft.status === 'sent'", 15)
        wait_for(page, "Array.from(document.querySelectorAll('.xy-chip')).some(el => el.innerText.trim() === '已发送')", 15)
        time.sleep(0.5)
        page = snapshot(page, chrome, "05-chat-sent.png")
        summary["afterSend"] = page.evaluate("""
          ({
            messageCount: document.querySelectorAll('.xy-msg').length,
            hasSentChip: Array.from(document.querySelectorAll('.xy-chip')).some(el => el.innerText.trim() === '已发送'),
            hasSendButton: Array.from(document.querySelectorAll('.xy-draft-actions button')).some(el => el.innerText.trim() === '确认并发送'),
            draftVisible: (() => { const d = document.querySelector('.xy-draft'); return d ? getComputedStyle(d).display !== 'none' : false; })(),
            lastMessage: Array.from(document.querySelectorAll('.xy-msg')).slice(-1)[0]?.innerText.replace(/\\n/g, ' | ') || '',
          })
        """)

        click_text(page, ".xy-chat-item", "新买家", exact=False)
        wait_for(page, "document.querySelector('.xy-thread-name')?.innerText.trim() === '新买家'", 15)
        wait_for(page, "Array.from(document.querySelectorAll('.xy-draft-actions button')).some(el => el.innerText.trim() === '生成草稿')", 15)
        click_text(page, ".xy-draft-actions button", "生成草稿")
        wait_for(page, "window.__harness.state.chats.find(chat => chat.sessionId === 's4').draft?.status === 'pending_review'", 15)
        wait_for(page, "Array.from(document.querySelectorAll('.xy-draft-actions button')).some(el => el.innerText.trim() === '确认并发送')", 15)
        time.sleep(0.5)
        page = snapshot(page, chrome, "06-chat-generated.png")
        summary["afterGenerate"] = page.evaluate("""
          ({
            selected: document.querySelector('.xy-thread-name')?.innerText.trim() || '',
            hasSendButton: Array.from(document.querySelectorAll('.xy-draft-actions button')).some(el => el.innerText.trim() === '确认并发送'),
            draftText: document.querySelector('.xy-draft textarea')?.value || '',
          })
        """)

        click_text(page, ".xy-switch", "自动检查", exact=False)
        wait_for(page, "window.__harness.state.paused === true", 15)
        wait_for(page, "document.querySelector('.xy-switch')?.innerText.includes('已暂停')", 15)
        summary["paused"] = page.evaluate("({paused: window.__harness.state.paused, label: document.querySelector('.xy-switch')?.innerText.trim() || '', hasPausedCallout: Array.from(document.querySelectorAll('.xy-callout')).some(el => el.innerText.includes('自动检查已暂停'))})")
        click_text(page, ".xy-switch", "已暂停", exact=False)
        wait_for(page, "window.__harness.state.paused === false", 15)

        click_text(page, ".xy-chat-item", "已忽略会话", exact=False)
        wait_for(page, "document.querySelector('.xy-thread-name')?.innerText.trim() === '已忽略会话'", 15)
        wait_for(page, "!!document.querySelector('.xy-draft-resolved')", 15)
        wait_for(page, "document.querySelectorAll('.xy-msg').length >= 1", 15)
        wait_for(page, "(() => { const d = document.querySelector('.xy-draft'); return !!d && getComputedStyle(d).display === 'none'; })()", 15)
        time.sleep(0.4)
        page = snapshot(page, chrome, "07-chat-ignored.png")
        summary["ignoredDraft"] = page.evaluate("""
          ({
            draftVisible: (() => { const d = document.querySelector('.xy-draft'); return d ? getComputedStyle(d).display !== 'none' : false; })(),
            resolvedText: document.querySelector('.xy-draft-resolved')?.innerText.replace(/\\n/g, ' | ') || '',
            hasDraftText: document.body.innerText.includes('这条草稿已经忽略，不应再显示。'),
            messagesLoaded: document.querySelectorAll('.xy-msg').length,
            messageError: Array.from(document.querySelectorAll('.xy-callout.warn')).some(el => el.innerText.includes('消息刷新失败')),
          })
        """)

        wait_for(page, "!document.body.innerText.includes('正在加载')", 5)
        summary["errors"] = page.evaluate("window.__harnessErrors")
        summary["browserErrors"] = []
        summary["screenshots"] = sorted(p.name for p in OUT.glob("*.png"))
        print(json.dumps(summary, ensure_ascii=False, indent=2))
        return 0 if not summary["errors"] and not summary["browserErrors"] else 1
    finally:
        if page is not None:
            page.close()
        try:
            chrome.stop()
        except Exception:  # noqa: BLE001
            pass
        server.shutdown()
        server.server_close()
        shutil.rmtree(PROFILE, ignore_errors=True)


if __name__ == "__main__":
    raise SystemExit(main())
