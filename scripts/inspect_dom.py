"""分析探针保存的 HTML：按文本定位元素，打印祖先链与结构摘要。

用法：python scripts/inspect_dom.py data/probe/im-home.html "消息" "尚未选择任何联系人"
"""
from __future__ import annotations

import pathlib
import sys

from lxml import html as LH


def attrs(el) -> str:
    parts = [f"{k}={v!r}" for k, v in el.attrib.items() if k in ("class", "id", "role", "data-id", "data-key", "href", "src")]
    return " ".join(parts)


def short_text(el, limit: int = 80) -> str:
    text = " ".join((el.text_content() or "").split())
    return text[:limit]


def print_ancestors(el, max_depth: int = 9) -> None:
    chain = []
    node = el
    while node is not None and node.tag != "html":
        chain.append(node)
        node = node.getparent()
    for depth, node in enumerate(reversed(chain[-max_depth:])):
        print("  " * depth + f"<{node.tag} {attrs(node)}> text={short_text(node, 60)!r}")


def dump(el, depth: int = 0, max_depth: int = 4) -> None:
    print("  " * depth + f"<{el.tag} {attrs(el)}> text={short_text(el, 50)!r}")
    if depth >= max_depth:
        return
    for child in el:
        if isinstance(child.tag, str):
            dump(child, depth + 1, max_depth)


def main() -> int:
    if len(sys.argv) < 2:
        print(__doc__)
        return 2
    path = pathlib.Path(sys.argv[1])
    needles = sys.argv[2:]
    tree = LH.fromstring(path.read_text(encoding="utf-8"))
    if needles and needles[0] == "--dump":
        nodes = tree.xpath(needles[1])
        max_depth = int(needles[2]) if len(needles) > 2 else 4
        print(f"dump {needles[1]}: {len(nodes)} node(s)")
        for node in nodes[:1]:
            dump(node, max_depth=max_depth)
        return 0
    for needle in needles:
        print(f"\n=== {needle} ===")
        matches = tree.xpath(f'//*[contains(normalize-space(string(.)), "{needle}") and not(.//*[contains(normalize-space(string(.)), "{needle}")])]')
        print(f"leaf matches: {len(matches)}")
        for el in matches[:3]:
            print(f"\n-- leaf <{el.tag} {attrs(el)}> text={short_text(el)!r}")
            print_ancestors(el)
    return 0


if __name__ == "__main__":
    sys.exit(main())
