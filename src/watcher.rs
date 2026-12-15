use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use notify::{Config, Event, EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use tokio::sync::{broadcast, mpsc, RwLock};
use tracing::{debug, info, warn};

use crate::server::{read_file_with_mtime, FileChangedEvent};

pub fn spawn_watcher(
    file_path: PathBuf,
    last_saved_content: Arc<RwLock<String>>,
    events_tx: broadcast::Sender<FileChangedEvent>,
) -> notify::Result<RecommendedWatcher> {
    let parent_dir = file_path
        .parent()
        .map(Path::to_path_buf)
        .unwrap_or_else(|| PathBuf::from("."));
    let target_name: OsString = file_path
        .file_name()
        .map(|n| n.to_os_string())
        .unwrap_or_default();

    let (tx, mut rx) = mpsc::channel::<()>(16);

    let mut watcher = RecommendedWatcher::new(
        move |res: notify::Result<Event>| match res {
            Ok(event) => {
                if matches!(event.kind, EventKind::Access(_)) {
                    return;
                }
                let matches_target = event
                    .paths
                    .iter()
                    .any(|p| p.file_name() == Some(target_name.as_os_str()));
                if matches_target {
                    let _ = tx.try_send(());
                }
            }
            Err(err) => {
                warn!(error = %err, "file watcher error");
            }
        },
        Config::default(),
    )?;

    watcher.watch(&parent_dir, RecursiveMode::NonRecursive)?;
    info!(
        dir = %parent_dir.display(),
        file = %file_path.display(),
        "started file watcher"
    );

    tokio::spawn(async move {
        const DEBOUNCE: Duration = Duration::from_millis(150);

        while rx.recv().await.is_some() {
            loop {
                match tokio::time::timeout(DEBOUNCE, rx.recv()).await {
                    Ok(Some(())) => continue,
                    Ok(None) => return,
                    Err(_) => break,
                }
            }

            let mut last_saved = last_saved_content.write().await;
            match read_file_with_mtime(&file_path).await {
                Ok(Some((content, mtime_ms))) => {
                    if content != *last_saved {
                        let bytes = content.len();
                        *last_saved = content.clone();
                        drop(last_saved);

                        let receivers = events_tx
                            .send(FileChangedEvent {
                                kind: "file_changed",
                                content,
                                mtime_ms,
                            })
                            .unwrap_or(0);
                        info!(
                            path = %file_path.display(),
                            bytes,
                            mtime_ms,
                            receivers,
                            "broadcast external file change"
                        );
                    } else {
                        debug!(path = %file_path.display(), "ignored self-triggered or unchanged file event");
                    }
                }
                Ok(None) => {
                    debug!(path = %file_path.display(), "watched file does not exist during debounce check");
                }
                Err(err) => {
                    warn!(path = %file_path.display(), error = %err, "failed to read watched file");
                }
            }
        }
    });

    Ok(watcher)
}
