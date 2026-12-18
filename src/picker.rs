use std::fmt;
use std::fs;
use std::path::{Path, PathBuf};

use inquire::{InquireError, Select};

const HELP_MESSAGE: &str = "Type to filter, Up/Down move, Enter open, Esc cancel";
const PAGE_SIZE: usize = 10;

#[derive(Debug)]
struct Item {
    label: String,
    path: PathBuf,
    is_dir: bool,
}

impl fmt::Display for Item {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.label)
    }
}

// Keep the listing order stable while filtering, so directories stay first.
fn by_index(options: &mut [(usize, i64)]) {
    options.sort_unstable_by_key(|(index, _)| *index);
}

fn list(dir: &Path) -> Result<Vec<Item>, String> {
    let mut items = Vec::new();
    let entries =
        fs::read_dir(dir).map_err(|err| format!("failed to read {}: {err}", dir.display()))?;
    for entry in entries {
        let entry = entry.map_err(|err| format!("failed to read {}: {err}", dir.display()))?;
        let path = entry.path();
        // Opening a FIFO as an editor target would block startup.
        let Ok(kind) = entry.file_type().and_then(|kind| {
            if kind.is_symlink() {
                path.metadata().map(|meta| meta.file_type())
            } else {
                Ok(kind)
            }
        }) else {
            continue;
        };
        if !kind.is_dir() && !kind.is_file() {
            continue;
        }
        let is_dir = kind.is_dir();
        let name = entry.file_name().to_string_lossy().into_owned();
        let label = if is_dir { format!("{name}/") } else { name };
        items.push(Item {
            label,
            path,
            is_dir,
        });
    }
    items.sort_by_cached_key(|item| (!item.is_dir, item.label.to_lowercase(), item.label.clone()));

    if let Some(parent) = dir.parent() {
        items.insert(
            0,
            Item {
                label: "../".into(),
                path: parent.to_path_buf(),
                is_dir: true,
            },
        );
    }
    Ok(items)
}

fn cursor_index(items: &[Item], previous: Option<&Path>) -> usize {
    previous
        .and_then(|path| items.iter().position(|item| item.path == path))
        .unwrap_or(0)
}

pub fn pick(dir: &Path) -> Result<Option<PathBuf>, String> {
    let mut current =
        fs::canonicalize(dir).map_err(|err| format!("failed to open {}: {err}", dir.display()))?;
    if !current.is_dir() {
        return Err(format!("not a directory: {}", dir.display()));
    }

    let mut restore = None;
    loop {
        let items = list(&current)?;
        if items.is_empty() {
            return Err(format!("directory is empty: {}", current.display()));
        }
        let start = cursor_index(&items, restore.take().as_deref());
        let prompt = current.display().to_string();
        let answer = Select::new(&prompt, items)
            .with_help_message(HELP_MESSAGE)
            .with_page_size(PAGE_SIZE)
            .with_starting_cursor(start)
            .with_sorter(&by_index)
            .prompt();

        match answer {
            Ok(item) if item.is_dir => {
                restore = (current.parent() == Some(item.path.as_path())).then(|| current.clone());
                current = item.path;
            }
            Ok(item) => return Ok(Some(item.path)),
            Err(InquireError::OperationCanceled | InquireError::OperationInterrupted) => {
                return Ok(None)
            }
            Err(err) => return Err(format!("picker failed: {err}")),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lists_directories_first_with_hidden_entries_and_parent() {
        let tmp = tempfile::tempdir().unwrap();
        fs::create_dir(tmp.path().join("zeta")).unwrap();
        fs::create_dir(tmp.path().join(".hidden")).unwrap();
        fs::write(tmp.path().join("alpha.txt"), "").unwrap();
        fs::write(tmp.path().join(".env"), "").unwrap();
        fs::write(tmp.path().join("Beta.txt"), "").unwrap();

        let items = list(tmp.path()).unwrap();
        let labels: Vec<_> = items.iter().map(|item| item.label.as_str()).collect();
        assert_eq!(
            labels,
            ["../", ".hidden/", "zeta/", ".env", "alpha.txt", "Beta.txt"]
        );
        assert_eq!(items[1].path, tmp.path().join(".hidden"));
    }

    #[test]
    fn cursor_restores_previous_directory() {
        let tmp = tempfile::tempdir().unwrap();
        let child = tmp.path().join("child");
        fs::create_dir(&child).unwrap();
        let items = list(tmp.path()).unwrap();

        assert_eq!(cursor_index(&items, Some(&child)), 1);
        assert_eq!(cursor_index(&items, Some(Path::new("/missing"))), 0);
        assert_eq!(cursor_index(&items, None), 0);
    }

    #[test]
    fn reports_missing_directory() {
        let tmp = tempfile::tempdir().unwrap();
        assert!(list(&tmp.path().join("missing")).is_err());
    }
}
