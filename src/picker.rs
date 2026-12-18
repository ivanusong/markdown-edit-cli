mod input;
mod view;

use crossterm::event::{self, Event};
use fuzzy_matcher::{skim::SkimMatcherV2, FuzzyMatcher};
use input::Action;

use std::fs;
use std::path::{Path, PathBuf};

#[derive(Debug)]
struct Item {
    label: String,
    path: PathBuf,
    is_dir: bool,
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
        let name = entry
            .file_name()
            .to_string_lossy()
            .replace(char::is_control, "�");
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
    let mut current = fs::canonicalize(dir).map_err(|err| err.to_string())?;
    let matcher = SkimMatcherV2::default();
    let mut screen = view::Screen::new().map_err(|err| err.to_string())?;
    let mut previous = None;
    'browse: loop {
        let items = list(&current)?;
        let mut index = cursor_index(&items, previous.take().as_deref());
        let mut visible: Vec<_> = items.iter().collect();
        let mut query = String::new();
        let mut editing = false;
        let mut top = 0;
        let path = current.to_string_lossy().replace(char::is_control, "�");
        loop {
            let cols = screen
                .draw(&path, &visible, index, &mut top, &query, editing)
                .map_err(|err| err.to_string())?;
            let Event::Key(key) = event::read().map_err(|err| err.to_string())? else {
                continue;
            };
            match input::handle(
                key,
                &mut index,
                visible.len(),
                cols,
                &mut query,
                &mut editing,
            ) {
                Action::Quit => return Ok(None),
                Action::Redraw => (),
                Action::FilterChanged => {
                    visible.clear();
                    visible.extend(items.iter().filter(|item| {
                        query.is_empty() || matcher.fuzzy_match(&item.label, &query).is_some()
                    }));
                    index = 0;
                    top = 0;
                }
                Action::Open => {
                    let Some(item) = visible.get(index) else {
                        continue;
                    };
                    if !item.is_dir {
                        return Ok(Some(item.path.clone()));
                    }
                    previous = Some(current);
                    current = item.path.clone();
                    continue 'browse;
                }
                Action::Parent => {
                    if let Some(parent) = current.parent() {
                        previous = Some(current.clone());
                        current = parent.to_owned();
                        continue 'browse;
                    }
                }
            }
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
