---
name: wedit
description: Give the user a temporary browser link to edit a local or remote file (such as `.env`, config files, or Markdown) directly on disk, so secrets or long edits never have to go through chat.
---

# wedit

`wedit` starts a temporary web editor for a single UTF-8 file and exits automatically when the user closes the last browser tab.

## Usage for Agents

To share an editing link and immediately regain control of the shell, run

```bash
wedit .env -d --no-open --json
```

With `-d` / `--detach`, stdout contains just one `ready` event with the server PID. Startup failures return a non-zero exit code.

Detached links expire if no editor connects within 600 seconds. Use `--timeout <SECONDS>` to change the wait or `--timeout 0` to disable it. Foreground sessions wait indefinitely by default. The first editor connection cancels the timer.

- On startup (`ready`):
  ```json
  {"event":"ready","pid":12345,"file":"/abs/path/.env","url":"http://100.64.0.1:4101/#k9xm2pq4ab","local_url":"http://127.0.0.1:4101/#k9xm2pq4ab","network_url":"http://100.64.0.1:4101/#k9xm2pq4ab"}
  ```
  Send `url` to the user (it prefers Tailscale/LAN when available, otherwise `local_url`). Keep the complete link, including the `#...` suffix.

To track saves and completion, omit `-d` and keep reading the JSONL stream after `ready`.

```bash
wedit .env --no-open --json
```

- On save (`saved`). Saving an unchanged existing document or retrying an already applied change emits no additional event.
  ```json
  {"event":"saved","file":"/abs/path/.env","version":"0123456789abcdef","bytes":128,"mtime_ms":1700000000000,"manual":true}
  ```

- On exit (`done`):
  ```json
  {"event":"done","file":"/abs/path/.env","saved":true,"reason":"saved"}
  ```
  `reason` is `"saved"` (user saved and exited via the top-right close button), `"closed"` (user closed the tab or exited without saving), `"timeout"` (no editor connected before the deadline), `"disconnected"` (relay recovery failed), or `"signal"` (terminated by `SIGINT`/`SIGTERM`, e.g. `kill <pid>` to gracefully stop the session).

## Temporary public links

When the user requests public sharing through a trusted configured relay, run `wedit notes.md -d --share --no-open --json`. Return the full `ready.url` including the fragment. With `[[relays]]`, even a slow primary can cause another listed relay to win. A one-off `--relay https://edit.example.com` enables sharing through that address alone. If sharing fails, ask before retrying via the official relay. The relay can see file contents.

## Useful Flags

- `-p, --port <PORT>`: listen on a specific port (`0` for OS-assigned free port; default scans `4101-4199`).
- `--host 127.0.0.1`: restrict access to localhost only (disables automatic Tailscale/LAN binding).
- `WEDIT_CONFIG=/path/to/config.toml`: override the default config file path.

## Notes

- Target file does not need to exist beforehand; saving in the browser creates it (and its parent directory).
- If `wedit` is not installed, it can be installed via `brew install ivanusong/tap/wedit` or `mise use -g github:ivanusong/web-editor-cli`.
