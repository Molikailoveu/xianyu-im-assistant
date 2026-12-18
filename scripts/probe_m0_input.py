"""M0 第三次探针：提取会话/消息的 React 数据，并安全验证输入框激活发送按钮。

只向输入框填入一行测试文本再清空，不点击发送、不按 Enter。

用法：python scripts/probe_m0_input.py --name "<会话昵称关键词>"
"""
from __future__ import annotations

import argparse
import json
import pathlib
import sys
import time

ROOT = pathlib.Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "worker"))

from cdp import Chrome  # noqa: E402

PROFILE_DIR = ROOT / ".secrets" / "chrome-profile"
OUT_DIR = ROOT / "data" / "probe"
IM_URL = "https://www.goofish.com/im"

SESSIONS_JS = r"""
(() => {
  const items = Array.from(document.querySelectorAll('[class*="conversation-item--"]'));
  function findSession(el) {
    const key = Object.keys(el).find(k => k.startsWith('__reactFiber$'));
    let f = key ? el[key] : null;
    let depth = 0;
    while (f && depth < 25) {
      const p = f.memoizedProps;
      if (p && p.sessionInfo) {
        let si = p.sessionInfo;
        if (typeof si === 'string') {
          try { si = JSON.parse(si); } catch (e) { return {raw: si.slice(0, 500)}; }
        }
        return {
          sessionId: si.sessionId,
          sessionType: si.sessionType,
          unread: si.unread,
          userInfo: si.userInfo,
          ownerInfo: si.ownerInfo,
          isNoDisturb: si.isNoDisturb,
          isAtTop: si.isAtTop,
          targetUrl: si.targetUrlSessionInfo && si.targetUrlSessionInfo.targetUrl,
        };
      }
      f = f.return;
      depth++;
    }
    return null;
  }
  return items.map((el, i) => ({
    index: i,
    text: (el.innerText || '').trim().slice(0, 100),
    session: findSession(el),
  }));
})()
"""

MESSAGES_JS = r"""
(() => {
  const rows = Array.from(document.querySelectorAll('[class*="message-row--"]'));
  const output = rows.slice(-2).map(el => {
    const out = {text: (el.innerText || '').slice(0, 200), cls: el.className, chain: []};
    const key = Object.keys(el).find(k => k.startsWith('__reactFiber$'));
    let f = key ? el[key] : null;
    let depth = 0;
    while (f && depth < 20) {
      const p = f.memoizedProps;
      if (p && typeof p === 'object') {
        const data = {};
        for (const k of Object.keys(p)) {
          const v = p[k];
          if (v && typeof v === 'object') {
            try { data[k] = JSON.stringify(v).slice(0, 3000); } catch (e) { data[k] = '[obj]'; }
          } else if (typeof v !== 'function') {
            data[k] = v;
          }
        }
        if (Object.keys(data).length) {
          out.chain.push({tag: f.tag, type: f.type && (f.type.name || f.type.displayName), props: data});
        }
      }
      f = f.return;
      depth++;
    }
    return out;
  });
  return JSON.stringify(output, (k, v) => (typeof v === 'bigint' ? v.toString() : v));
})()
"""

SET_TEXT_JS = r"""
(text) => {
  const ta = document.querySelector('textarea');
  if (!ta) return {ok: false, reason: 'no textarea'};
  const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set;
  setter.call(ta, text);
  ta.dispatchEvent(new Event('input', {bubbles: true}));
  return {ok: true, before: ta.value};
}
"""

GET_INPUT_JS = r"""
(() => {
  const ta = document.querySelector('textarea');
  const sendBtn = Array.from(document.querySelectorAll('button'))
    .find(b => (b.innerText || '').replace(/\s/g, '') === '发送');
  return {
    value: ta ? ta.value : null,
    btnDisabled: sendBtn ? sendBtn.disabled : null,
    btnClass: sendBtn ? sendBtn.className : null,
    btnHtml: sendBtn ? sendBtn.outerHTML.slice(0, 400) : null,
  };
})()
"""


def write_json(path: pathlib.Path, data: object) -> None:
    path.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--name", required=True, help="要打开的会话昵称关键词（包含匹配）")
    args = parser.parse_args()

    OUT_DIR.mkdir(parents=True, exist_ok=True)
    chrome = Chrome(PROFILE_DIR, initial_url=IM_URL)
    chrome.start()
    page = None
    try:
        if not chrome.find_target("goofish"):
            chrome.open_target(IM_URL)
        page = chrome.attach("goofish")
        page.send("Runtime.enable")
        time.sleep(3)

        sessions = page.evaluate(SESSIONS_JS, timeout=30)
        write_json(OUT_DIR / "sessions.json", sessions)
        print("会话数据:", [(s["text"].split("\n")[0], (s.get("session") or {}).get("sessionId")) for s in sessions])

        clicked = page.evaluate(
            "(() => { const items = Array.from(document.querySelectorAll('[class*=\"conversation-item--\"]'));"
            f" const el = items.find(i => (i.innerText || '').includes({json.dumps(args.name)}));"
            " if (!el) return false; el.click(); return true; })()",
            timeout=30,
        )
        print("点击会话:", clicked)
        time.sleep(3)

        raw_messages = page.evaluate(MESSAGES_JS, timeout=30)
        messages = json.loads(raw_messages) if isinstance(raw_messages, str) else raw_messages
        write_json(OUT_DIR / "messages-react.json", messages)
        print("消息行数:", len(messages))

        before = page.evaluate(GET_INPUT_JS, timeout=15)
        typed = page.evaluate(
            "(() => { const ta = document.querySelector('textarea'); if (!ta) return false;"
            " const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set;"
            " setter.call(ta, '测试草稿（不发送）'); ta.dispatchEvent(new Event('input', {bubbles: true})); return true; })()",
            timeout=15,
        )
        time.sleep(1)
        after = page.evaluate(GET_INPUT_JS, timeout=15)
        page.screenshot(OUT_DIR / "input-typed.png")
        cleared = page.evaluate(
            "(() => { const ta = document.querySelector('textarea'); if (!ta) return false;"
            " const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set;"
            " setter.call(ta, ''); ta.dispatchEvent(new Event('input', {bubbles: true})); return true; })()",
            timeout=15,
        )
        final = page.evaluate(GET_INPUT_JS, timeout=15)
        result = {"before": before, "typed": typed, "afterType": after, "cleared": cleared, "final": final}
        write_json(OUT_DIR / "input-probe.json", result)
        print(json.dumps(result, ensure_ascii=False))
    finally:
        if page:
            page.close()
        chrome.stop()
    return 0


if __name__ == "__main__":
    sys.exit(main())
