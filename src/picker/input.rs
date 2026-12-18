use crossterm::event::{KeyCode, KeyEvent, KeyEventKind, KeyModifiers};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Action {
    Open,
    Parent,
    Quit,
    FilterChanged,
    Redraw,
}

pub(super) fn handle(
    key: KeyEvent,
    index: &mut usize,
    len: usize,
    cols: usize,
    query: &mut String,
    editing: &mut bool,
) -> Action {
    if key.kind == KeyEventKind::Release {
        return Action::Redraw;
    }

    let ctrl = key.modifiers.contains(KeyModifiers::CONTROL);
    let alt = key.modifiers.contains(KeyModifiers::ALT);

    if ctrl && matches!(key.code, KeyCode::Char('c') | KeyCode::Char('C')) {
        return Action::Quit;
    }

    if ctrl || alt {
        return Action::Redraw;
    }
    use KeyCode::*;
    let last = len.saturating_sub(1);
    match key.code {
        Char(c) if *editing => {
            query.push(c);
            return Action::FilterChanged;
        }
        Backspace if *editing => {
            query.pop();
            return Action::FilterChanged;
        }
        Esc if *editing => *editing = false,
        Esc if !query.is_empty() => {
            query.clear();
            return Action::FilterChanged;
        }
        Esc | Char('q') => return Action::Quit,
        Enter | Char('o') => return Action::Open,
        Backspace | Char('-') => return Action::Parent,
        Char('/') => *editing = true,
        Home | Char('g') => *index = 0,
        End | Char('G') => *index = last,
        Left | Char('h') if *index % cols > 0 => *index -= 1,
        Right | Char('l') if *index % cols + 1 < cols && *index < last => *index += 1,
        Up | Char('k') if *index >= cols => *index -= cols,
        Down | Char('j') if *index / cols < last / cols => *index = (*index + cols).min(last),
        _ => (),
    }
    Action::Redraw
}

#[cfg(test)]
mod tests {
    use super::*;
    use KeyCode::*;

    #[derive(Default)]
    struct Grid {
        index: usize,
        query: String,
        editing: bool,
    }

    impl Grid {
        fn press(&mut self, code: KeyCode) -> Action {
            handle(
                KeyEvent::new(code, KeyModifiers::NONE),
                &mut self.index,
                5,
                3,
                &mut self.query,
                &mut self.editing,
            )
        }
    }

    #[test]
    fn grid_edges_and_short_last_row() {
        let mut grid = Grid::default();
        for (key, expected) in [
            (Left, 0),
            (Right, 1),
            (Char('l'), 2),
            (Right, 2),
            (Down, 4),
            (Char('j'), 4),
            (Char('h'), 3),
            (Left, 3),
            (Char('k'), 0),
            (End, 4),
            (Home, 0),
            (Char('G'), 4),
            (Char('g'), 0),
        ] {
            grid.press(key);
            assert_eq!(grid.index, expected);
        }
    }

    #[test]
    fn open_parent_quit() {
        let mut grid = Grid::default();
        for (key, action) in [
            (Char('o'), Action::Open),
            (Enter, Action::Open),
            (Char('-'), Action::Parent),
            (Backspace, Action::Parent),
            (Char('q'), Action::Quit),
        ] {
            assert_eq!(grid.press(key), action);
        }
    }

    #[test]
    fn filter_editing_and_esc_chain() {
        let mut grid = Grid::default();
        grid.press(Char('/'));
        for c in "ohjklq".chars() {
            assert_eq!(grid.press(Char(c)), Action::FilterChanged);
        }
        grid.press(Backspace);
        grid.press(Down);
        assert_eq!(grid.index, 3);
        assert_eq!(grid.press(Enter), Action::Open);
        grid.press(Esc);
        assert!(!grid.editing);
        assert_eq!(grid.query, "ohjkl");
        assert_eq!(grid.press(Esc), Action::FilterChanged);
        assert!(grid.query.is_empty());
        assert_eq!(grid.press(Esc), Action::Quit);
    }

    #[test]
    fn release_is_ignored() {
        let mut key = KeyEvent::new(Char('q'), KeyModifiers::NONE);
        key.kind = KeyEventKind::Release;
        assert_eq!(
            handle(key, &mut 0, 0, 1, &mut String::new(), &mut false),
            Action::Redraw
        );
    }
}
