#![cfg(target_os = "linux")]

use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::process::Command;

#[test]
fn ssh_uses_terminal_openers_in_order() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    fs::write(root.join("config.toml"), "rex = 'off'").unwrap();
    for name in ["xdg-open", "open"] {
        let path = root.join(name);
        fs::write(
            &path,
            "#!/bin/sh\necho \"${0##*/} $1\" >> calls\nexit \"$STATUS\"\n",
        )
        .unwrap();
        fs::set_permissions(path, fs::Permissions::from_mode(0o755)).unwrap();
    }

    for (status, flags, expected) in [
        ("0", &[][..], &["xdg-open"][..]),
        ("1", &[][..], &["xdg-open", "open"][..]),
        ("0", &["--no-open"][..], &[][..]),
    ] {
        fs::write(root.join("calls"), "").unwrap();
        let output = Command::new(env!("CARGO_BIN_EXE_wedit"))
            .current_dir(root)
            .env("PATH", root)
            .env("WEDIT_CONFIG", root.join("config.toml"))
            .env("SSH_TTY", "/dev/pts/1")
            .env("STATUS", status)
            .env("RUST_LOG", "warn")
            .args(["--host", "127.0.0.1", "-p", "0", "--timeout", "1", "--json"])
            .args(flags)
            .arg("notes.md")
            .output()
            .unwrap();
        assert!(output.status.success(), "{output:?}");
        assert!(output.stderr.is_empty(), "{output:?}");
        let stdout = String::from_utf8(output.stdout).unwrap();
        let ready: serde_json::Value =
            serde_json::from_str(stdout.lines().next().unwrap()).unwrap();
        let url = ready["local_url"].as_str().unwrap();
        let calls = fs::read_to_string(root.join("calls")).unwrap();
        assert_eq!(
            calls,
            expected
                .iter()
                .map(|name| format!("{name} {url}\n"))
                .collect::<String>()
        );
    }
}
