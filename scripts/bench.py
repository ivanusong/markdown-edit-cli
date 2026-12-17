"""Run python3 scripts/bench.py path/to/release/mde on Linux or macOS."""

import json
import os
import select
import subprocess
import sys
from http.client import HTTPConnection
from pathlib import Path
from statistics import median
from tempfile import TemporaryDirectory
from time import perf_counter_ns

binary = Path(sys.argv[1]).resolve(strict=True)
content = "# Notes\n\n- item\n" * 4096  # 64 KiB


def measure(document, env):
    start = perf_counter_ns()
    with subprocess.Popen(
        [binary, "--no-open", "--no-rex", document], env=env, stdout=subprocess.PIPE
    ) as process:
        try:
            if not select.select([process.stdout], [], [], 5)[0]:
                raise TimeoutError("No URL from mde")
            url = process.stdout.readline().decode().split()[-1]
            connection = HTTPConnection(url.removeprefix("http://"), timeout=5)
            try:
                connection.request("GET", "/api/file")
                response = connection.getresponse()
                body = response.read()
                elapsed = perf_counter_ns() - start
            finally:
                connection.close()
            if response.status != 200 or json.loads(body)["content"] != content:
                raise ValueError("Unexpected document response")
            return elapsed / 1_000_000
        finally:
            process.terminate()


with TemporaryDirectory() as directory:
    path = Path(directory) / "notes.md"
    path.write_text(content)
    env = dict(os.environ, XDG_CONFIG_HOME=directory, RUST_LOG="warn")
    samples = [measure(path, env) for _ in range(105)][5:]
    print(f"{binary.stat().st_size:,} bytes · {len(content):,} bytes of Markdown")
    print(f"100 starts after 5 warmups · median {median(samples):.2f} ms · "
          f"p95 {sorted(samples)[94]:.2f} ms")
