"""M0 探针：验证闲鱼网页版 IM 的登录与页面可读性。

用法（需要本机 Chrome 在沙箱外运行）：
    python scripts/probe_m0.py [--wait 900]

行为：
1. 复用/启动项目内 profile 的本机 Chrome，打开 https://www.goofish.com/im；
2. 等待用户在浏览器窗口扫码登录（或创建 data/probe/capture 信号文件强制采集）；
3. 把截图、HTML、文本和元素统计保存到 data/probe/，不发送任何消息。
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

from cdp import Chrome, CdpError  # noqa: E402

PROFILE_DIR = ROOT / ".secrets" / "chrome-profile"
OUT_DIR = ROOT / "data" / "probe"
IM_URL = "https://www.goofish.com/im"


def now() -> str:
    return datetime.now().strftime("%Y-%m-%d %H:%M:%S")


def write_json(path: pathlib.Path, data: object) -> None:
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
    tmp.replace(path)


PAGE_INFO_JS = r"""
(() => {
  const body = document.body ? document.body.innerText : "";
  return {
    href: location.href,
    title: document.title,
    ready: document.readyState,
    inputs: document.querySelectorAll("textarea, [contenteditable='true']").length,
    buttons: document.querySelectorAll("button").length,
    links: document.querySelectorAll("a").length,
    body: body.slice(0, 400),
  };
})()
"""


def page_info(page) -> dict:
    try:
        info = page.evaluate(PAGE_INFO_JS, timeout=15)
        return info if isinstance(info, dict) else {"href": "", "body": str(info)[:400]}
    except Exception as exc:  # noqa: BLE001
        return {"href": "", "title": "", "error": str(exc)}


def capture(page, name: str) -> dict:
    """保存本地采集文件；data/ 不进 git。"""
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    info = {"ts": now(), **page_info(page)}
    try:
        page.screenshot(OUT_DIR / f"{name}.png")
    except Exception as exc:  # noqa: BLE001
        info["screenshot_error"] = str(exc)
    try:
        html = page.evaluate("document.documentElement.outerHTML", timeout=30)
        (OUT_DIR / f"{name}.html").write_text(html or "", encoding="utf-8")
        info["html_chars"] = len(html or "")
    except Exception as exc:  # noqa: BLE001
        info["html_error"] = str(exc)
    try:
        body = page.evaluate("document.body ? document.body.innerText : ''", timeout=30)
        (OUT_DIR / f"{name}.txt").write_text(body or "", encoding="utf-8")
        info["text_chars"] = len(body or "")
    except Exception as exc:  # noqa: BLE001
        info["text_error"] = str(exc)
    return info


def looks_logged_in(info: dict) -> bool:
    href = (info.get("href") or "").lower()
    if "login" in href or "passport" in href:
        return False
    if "/im" not in href:
        return False
    return int(info.get("inputs") or 0) > 0


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--wait", type=int, default=900, help="等待扫码登录的秒数")
    args = parser.parse_args()

    OUT_DIR.mkdir(parents=True, exist_ok=True)
    chrome = Chrome(PROFILE_DIR, initial_url=IM_URL)
    try:
        chrome.start()
        if chrome.external and not chrome.find_target("goofish"):
            chrome.open_target(IM_URL)
        target = None
        page = None
        started = time.time()
        write_json(OUT_DIR / "context.json", {
            "profileDir": str(PROFILE_DIR),
            "chromeExternal": chrome.external,
            "startedAt": now(),
            "waitSeconds": args.wait,
        })
        print(f"[{now()}] Chrome 已打开 {IM_URL}，请扫码登录（最多等待 {args.wait}s）。")
        print(f"登录后会自动采集；也可创建 {OUT_DIR / 'capture'} 强制采集当前状态。")

        last_live = 0.0
        logged_in = False
        while time.time() - started < args.wait:
            try:
                current = chrome.find_target("goofish") or chrome.find_target("passport") or chrome.find_target()
                if current and current.get("id") != target:
                    if page:
                        page.close()
                    page = chrome.attach(current.get("url"), timeout=10)
                    target = current.get("id")
                if page is None:
                    time.sleep(3)
                    continue
                info = page_info(page)
            except (CdpError, TimeoutError, OSError) as exc:
                write_json(OUT_DIR / "progress.json", {"ts": now(), "error": str(exc)})
                time.sleep(3)
                continue

            write_json(OUT_DIR / "progress.json", {
                "ts": now(),
                "elapsed": int(time.time() - started),
                **info,
            })
            if time.time() - last_live >= 15:
                last_live = time.time()
                try:
                    page.screenshot(OUT_DIR / "live.png")
                except Exception:  # noqa: BLE001
                    pass
            force = (OUT_DIR / "capture").exists()
            if looks_logged_in(info) or force:
                time.sleep(4)
                detail = capture(page, "im-home")
                detail["loginDetectedBy"] = "force" if force else "contenteditable"
                write_json(OUT_DIR / "result.json", {"ok": True, **detail})
                print(f"[{now()}] 已采集 IM 页面: {detail.get('href')} text={detail.get('text_chars')}")
                logged_in = True
                break
            time.sleep(3)

        if not logged_in:
            write_json(OUT_DIR / "result.json", {"ok": False, "reason": "timeout_or_closed"})
            print(f"[{now()}] 未检测到登录（超时或窗口关闭），可重新运行。")
        if page:
            page.close()
    except Exception as exc:  # noqa: BLE001
        print(f"探针失败: {exc}")
        return 1
    finally:
        chrome.stop()
    return 0


if __name__ == "__main__":
    sys.exit(main())
