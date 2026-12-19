---
name: wedit
description: Give the user a temporary browser link to edit one local or remote UTF-8 file when you need their input or they ask to edit it themselves. Useful for filling in private configuration, revising a draft, or choosing entries in a long list.
---

# wedit

Offer a link when editing in context saves the user a round trip through chat. For example, prepare a config with placeholders for values only they know, let them revise release notes in the Markdown editor, or have them trim a list of files before a batch operation. Make routine edits yourself when the instructions are already clear.

## Hand off a file

Run on the machine that holds the file. Pass an explicit path because a directory opens an interactive terminal picker. Saving a new file creates missing parent directories.

```bash
wedit draft.md -d --no-open --json
```

Detached mode prints one `ready` event with the server PID. Send the full `url`, including the `#...` fragment, and say what needs editing. With local port forwarding, use `local_url`. Anyone with the link can read and write the file. For private configuration, use Tailscale or restrict access to localhost with a forwarded port.

```bash
wedit .env -d --host 127.0.0.1 --no-open --json
```

The detached server waits 600 seconds for the first connection by default. Set `--timeout <seconds>` to change this. Once connected, the user can keep editing until they close the last tab.

## Continue after editing

If the next step depends on the edit, omit `-d` and keep the process running while you send the link from `ready`.

```bash
wedit targets.txt --no-open --json
```

A `saved` event can be an autosave (enabled by default for Markdown). Ask the user to save and close when finished. The `done` event reports whether changes were saved and why the session ended. A timeout or disconnect does not confirm completion. In detached mode, ask the user to tell you when finished.

Avoid writing to the same file during the handoff. Before continuing, check the resulting file on disk without echoing private values into chat.

## Public links

When the user requests public access, explain that the relay can read the file. For Markdown, link holders can also access media in the document directory and its subdirectories, plus attachments uploaded during the session.

```bash
wedit draft.md -d --share --no-open --json
```

With `[[relays]]`, the first configured relay to complete the handshake wins. Without configured relays, `--share` uses the official relay (one-hour limit). Use `--relay https://edit.example.com` to select a single relay. If custom relays fail, ask before retrying through the official relay.

If needed, install with `brew install ivanusong/tap/wedit` or `mise use -g github:ivanusong/web-editor-cli`.
