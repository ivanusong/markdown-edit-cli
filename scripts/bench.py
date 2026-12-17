# /// script
# requires-python = ">=3.10"
# dependencies = ["playwright==1.66.0"]
# ///
"""Measure CLI launch through the first confirmed edit in a new Chromium tab."""

import os
import select
import subprocess
import sys
from pathlib import Path
from statistics import median
from tempfile import TemporaryDirectory
from time import perf_counter

from playwright.sync_api import sync_playwright

binary = Path(sys.argv[1]).resolve(strict=True)
block = "## Notes\n\n" + "A paragraph with **bold** text and `code`. " * 5
content = (block.ljust(254, ".") + "\n\n") * 256  # 64 KiB


def measure(document, context=None):
    document.write_text(content)
    env = dict(os.environ, XDG_CONFIG_HOME=str(document.parent))
    start = perf_counter()
    with subprocess.Popen(
        [binary, "--no-open", "--host", "127.0.0.1", document], env=env, stdout=subprocess.PIPE
    ) as process:
        cold_browser = None
        try:
            if not select.select([process.stdout], [], [], 5)[0]:
                raise TimeoutError("No URL from wedit")
            url = process.stdout.readline().decode().split()[-1]
            if context is None:
                cold_browser = pw.chromium.launch()
                context = cold_browser.new_context()
            page = context.new_page()
            page.goto(url, wait_until="commit")
            page.wait_for_function("""() => {
                const el = document.querySelector('.ProseMirror[contenteditable=true]');
                if (!el?.offsetWidth || !el.textContent.startsWith('Notes')) return false;
                el.focus();
                getSelection().collapse(el.firstElementChild, 0);
                return document.activeElement === el;
            }""", timeout=10000)
            page.keyboard.press("x")
            if not page.evaluate("""() =>
                document.querySelector('.ProseMirror').textContent.startsWith('xNotes')
            """):
                raise RuntimeError("First keystroke missing")
            elapsed = (perf_counter() - start) * 1000
            page.close()
            return elapsed, url
        finally:
            process.terminate()
            if cold_browser:
                cold_browser.close()


with TemporaryDirectory() as directory, sync_playwright() as pw:
    path = Path(directory) / "notes.md"
    cold = [measure(path)[0] for _ in range(20)]
    print(f"Browser launch included: median {median(cold):.0f} ms (n={len(cold)})", flush=True)
    browser = pw.chromium.launch()
    print(f"Chromium {browser.version}, {len(content)} bytes")
    first, repeat = [], []
    for _ in range(20):
        context = browser.new_context()
        a, url = measure(path, context)
        b, next_url = measure(path, context)
        context.close()
        if url != next_url:
            raise RuntimeError("Origin changed between visits")
        first.append(a)
        repeat.append(b)
    browser.close()
    for label, values in [("Fresh cache", first), ("Reopen", repeat)]:
        print(f"{label}: median {median(values):.0f} ms (n={len(values)})")
