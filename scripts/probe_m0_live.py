"""M0 第二次探针：在已登录的 IM 页面上打开一个会话，采集消息 DOM 与网络活动。

不会输入或发送任何消息。

用法：
    python scripts/probe_m0_live.py --name "<会话昵称关键词>"
"""
from __future__ import annotations

import argparse
import json
import pathlib
import sys
import time
from datetime import datetime

ROOT = pathlib.Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "worker"))

from cdp import Chrome  # noqa: E402

PROFILE_DIR = ROOT / ".secrets" / "chrome-profile"
OUT_DIR = ROOT / "data" / "probe"
IM_URL = "https://www.goofish.com/im"

REACT_INSPECT_JS = r"""
(() => {
  const items = Array.from(document.querySelectorAll('[class*="conversation-item--"]'));
  return items.slice(0, 3).map(el => {
    const out = {
      text: (el.innerText || '').slice(0, 120),
      reactKeys: Object.keys(el).filter(k => k.startsWith('__react')),
    };
    const fiberKey = Object.keys(el).find(k => k.startsWith('__reactFiber$'));
    if (!fiberKey) return out;
    const chain = [];
    let f = el[fiberKey];
    let depth = 0;
    while (f && depth < 14) {
      const props = {};
      const p = f.memoizedProps;
      if (p && typeof p === 'object') {
        for (const k of Object.keys(p)) {
          const v = p[k];
          if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
            props[k] = String(v).slice(0, 200);
          } else if (v === null) {
            props[k] = null;
          } else if (Array.isArray(v)) {
            props[k] = '[array:' + v.length + ']';
          } else if (typeof v === 'object') {
            try { props[k] = JSON.stringify(v).slice(0, 600); } catch (e) { props[k] = '[object]'; }
          }
        }
      }
      chain.push({
        tag: f.tag,
        type: f.type && (f.type.name || f.type.displayName || String(f.type).slice(0, 60)),
        props,
      });
      f = f.return;
      depth++;
    }
    out.chain = chain;
    return out;
  });
})()
"""

CHAT_STATE_JS = r"""
(() => {
  const main = document.querySelector('main');
  const inputs = Array.from(document.querySelectorAll('textarea, [contenteditable="true"]'));
  return {
    href: location.href,
    mainText: main ? main.innerText.slice(0, 3000) : '',
    mainHtml: main ? main.innerHTML.slice(0, 60000) : '',
    inputCount: inputs.length,
    inputHtml: inputs.map(el => el.outerHTML.slice(0, 1000)),
    buttons: Array.from(document.querySelectorAll('button')).map(b => ({
      text: (b.innerText || '').slice(0, 40),
      cls: b.className,
      html: b.outerHTML.slice(0, 300),
    })),
  };
})()
"""


def now() -> str:
    return datetime.now().strftime("%Y-%m-%d %H:%M:%S")


def write_json(path: pathlib.Path, data: object) -> None:
    path.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--name", default="", help="要打开的会话名（包含匹配）")
    parser.add_argument("--index", type=int, default=0)
    args = parser.parse_args()

    OUT_DIR.mkdir(parents=True, exist_ok=True)
    chrome = Chrome(PROFILE_DIR, initial_url=IM_URL)
    chrome.start()
    page = None
    try:
        if not chrome.find_target("goofish"):
            chrome.open_target(IM_URL)
        page = chrome.attach("goofish")
        page.send("Network.enable")
        page.send("Runtime.enable")
        page.send("Page.enable")

        # 重新加载以捕获 WebSocket/接口初始化流量
        page.send("Page.reload", {"ignoreCache": False})
        time.sleep(5)
        page.pump(2)
        page.evaluate("document.readyState")

        item_count = page.evaluate(
            "Array.from(document.querySelectorAll('[class*=\"conversation-item--\"]')).length"
        )
        print(f"[{now()}] 会话项数量: {item_count}")
        if not item_count:
            print("未找到会话列表，可能未登录。请先运行 probe_m0.py 并扫码。")
            return 2

        react_info = page.evaluate(REACT_INSPECT_JS, timeout=30)
        write_json(OUT_DIR / "react-inspect.json", react_info)
        print(f"[{now()}] React 检查已保存")

        clicked = page.evaluate(
            """
            (() => {
              const name = %s;
              const idx = %d;
              const items = Array.from(document.querySelectorAll('[class*="conversation-item--"]'));
              let el = name ? items.find(i => (i.innerText || '').includes(name)) : items[idx];
              if (!el) return {ok: false, count: items.length};
              el.click();
              return {ok: true, text: (el.innerText || '').slice(0, 100)};
            })()
            """
            % (json.dumps(args.name), args.index),
            timeout=30,
        )
        print(f"[{now()}] 点击会话: {clicked}")
        time.sleep(4)
        page.pump(3)
        chat_state = page.evaluate(CHAT_STATE_JS, timeout=30)
        write_json(OUT_DIR / "chat-state.json", chat_state)
        try:
            page.screenshot(OUT_DIR / "chat-open.png")
        except Exception as exc:  # noqa: BLE001
            print("截图失败:", exc)

        events = page.drain_events()
        interesting = []
        bodies = {}
        for ev in events:
            method = ev.get("method", "")
            params = ev.get("params", {})
            if method in ("Network.requestWillBeSent", "Network.responseReceived",
                          "Network.webSocketCreated", "Network.webSocketFrameSent",
                          "Network.webSocketFrameReceived", "Network.webSocketWillSendHandshakeRequest"):
                item = {"method": method}
                if method == "Network.requestWillBeSent":
                    req = params.get("request", {})
                    item.update({
                        "url": req.get("url"),
                        "postData": (req.get("postData") or "")[:2000],
                        "requestId": params.get("requestId"),
                    })
                elif method == "Network.responseReceived":
                    resp = params.get("response", {})
                    item.update({
                        "url": resp.get("url"),
                        "status": resp.get("status"),
                        "mimeType": resp.get("mimeType"),
                        "requestId": params.get("requestId"),
                    })
                elif method.startswith("Network.webSocket"):
                    item.update({
                        "url": params.get("url"),
                        "response": params.get("response"),
                        "payloadData": (params.get("response", {}).get("payloadData") or "")[:5000],
                        "requestId": params.get("requestId"),
                    })
                interesting.append(item)
        for ev in events:
            if ev.get("method") != "Network.responseReceived":
                continue
            params = ev.get("params", {})
            resp = params.get("response", {})
            url = resp.get("url", "")
            mime = resp.get("mimeType", "")
            if ("json" in mime or "mtop" in url or "idle" in url or "im" in url) and len(bodies) < 60:
                try:
                    body = page.send("Network.getResponseBody", {"requestId": params.get("requestId")}, timeout=10)
                    bodies[params.get("requestId")] = {
                        "url": url,
                        "content": (body.get("body") or "")[:20000],
                        "base64": body.get("base64Encoded", False),
                    }
                except Exception as exc:  # noqa: BLE001
                    bodies[params.get("requestId")] = {"url": url, "error": str(exc)}
        write_json(OUT_DIR / "network-events.json", interesting)
        write_json(OUT_DIR / "network-bodies.json", bodies)
        print(f"[{now()}] 网络事件 {len(interesting)} 条，响应体 {len(bodies)} 条；会话正文 {len(chat_state.get('mainText',''))} 字")
    finally:
        if page:
            page.close()
        chrome.stop()
    return 0


if __name__ == "__main__":
    sys.exit(main())

