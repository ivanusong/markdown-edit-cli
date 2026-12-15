use std::env;
use std::fs;
use std::path::Path;
use std::process::Command;

fn main() {
    emit_version();

    println!("cargo:rerun-if-changed=web/dist");
    println!("cargo:rerun-if-env-changed=MDE_SKIP_WEB_BUILD");

    let dist_dir = Path::new("web/dist");
    let index_html = dist_dir.join("index.html");

    if index_html.exists() {
        return;
    }

    if env::var("MDE_SKIP_WEB_BUILD").as_deref() == Ok("1") {
        // include_dir! requires the target directory to exist at compile time.
        let _ = fs::create_dir_all(dist_dir);
        return;
    }

    let web_dir = Path::new("web");
    if !web_dir.join("node_modules").exists() {
        let status = Command::new("bun")
            .args(["install", "--frozen-lockfile"])
            .current_dir(web_dir)
            .status()
            .expect("failed to execute `bun install --frozen-lockfile` in web/");
        if !status.success() {
            panic!("`bun install --frozen-lockfile` failed with status: {status}");
        }
    }

    let status = Command::new("bun")
        .args(["run", "build"])
        .current_dir(web_dir)
        .status()
        .expect("failed to execute `bun run build` in web/");
    if !status.success() {
        panic!("`bun run build` failed with status: {status}");
    }
}

/// 注入二进制版本号，唯一事实源是 git tag，仓库里的 `Cargo.toml` version 只是占位值。
///
/// 优先级：
/// 1. `MDE_VERSION` —— CI 在 tag 构建时注入（release.yml），避免回写 Cargo.toml。
/// 2. `git describe --tags` —— 本地 `cargo build` / `build.sh` 用，带 `-dirty` 后缀。
/// 3. `CARGO_PKG_VERSION` —— 没有 git 的环境（源码 tarball），此时只有占位值 0.0.0-dev。
fn emit_version() {
    println!("cargo:rerun-if-env-changed=MDE_VERSION");
    // 切分支/切到 tag 时让版本号跟着变；worktree 里 .git 是文件，没有 HEAD 可跟踪。
    if Path::new(".git/HEAD").exists() {
        println!("cargo:rerun-if-changed=.git/HEAD");
    }

    let version = env::var("MDE_VERSION")
        .ok()
        .filter(|v| !v.trim().is_empty())
        .or_else(git_describe)
        .unwrap_or_else(|| env::var("CARGO_PKG_VERSION").expect("CARGO_PKG_VERSION is set"));

    println!("cargo:rustc-env=MDE_VERSION={version}");
}

fn git_describe() -> Option<String> {
    let output = Command::new("git")
        .args(["describe", "--tags", "--always", "--dirty"])
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }

    let raw = String::from_utf8(output.stdout).ok()?;
    let version = raw.trim().trim_start_matches('v');
    if version.is_empty() {
        None
    } else {
        Some(version.to_string())
    }
}
