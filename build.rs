use std::env;
use std::fs;
use std::path::Path;
use std::process::Command;

fn main() {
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
