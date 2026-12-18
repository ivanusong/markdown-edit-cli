use super::Item;
use crossterm::{
    cursor::{Hide, MoveToColumn, MoveUp, Show},
    queue,
    style::{Print, Stylize},
    terminal::{self, Clear, ClearType},
};
use std::io::{self, Write};
use unicode_segmentation::UnicodeSegmentation;
use unicode_width::UnicodeWidthStr;

fn fit(text: &str, width: usize) -> String {
    if text.width() <= width {
        return text.into();
    }
    if width == 0 {
        return String::new();
    }
    let mut left = (width - 1) / 2;
    let mut start = 0;
    for part in text.graphemes(true) {
        if part.width() > left {
            break;
        }
        start += part.len();
        left -= part.width();
    }
    let mut right = width - 1 - text[..start].width();
    let mut end = text.len();
    for part in text.graphemes(true).rev() {
        if part.width() > right {
            break;
        }
        end -= part.len();
        right -= part.width();
    }
    format!("{}…{}", &text[..start], &text[end..])
}

pub(super) struct Screen {
    out: io::BufWriter<io::Stderr>,
}

impl Screen {
    pub fn new() -> io::Result<Self> {
        terminal::enable_raw_mode()?;
        Ok(Self {
            out: io::BufWriter::new(io::stderr()),
        })
    }

    // Park at the top between frames so terminal reflow doesn't leave stale rows.
    fn rewind(&mut self) -> io::Result<()> {
        queue!(self.out, MoveToColumn(0), Clear(ClearType::FromCursorDown))
    }

    pub fn draw(
        &mut self,
        path: &str,
        items: &[&Item],
        index: usize,
        top: &mut usize,
        query: &str,
        editing: bool,
    ) -> io::Result<usize> {
        let (w, h) = terminal::size()?;
        let width = usize::from(w.saturating_sub(1)).max(1);
        let cols = (width / 18).max(1);
        let cell = width / cols;
        let rows = usize::from((h / 2).saturating_sub(3))
            .max(1)
            .min(items.len().div_ceil(cols).max(1));
        let row = index / cols;
        *top = (*top)
            .min(items.len().div_ceil(cols).saturating_sub(rows))
            .clamp((row + 1).saturating_sub(rows), row);
        let first = *top * cols;
        let count = format!(" {}/{}", (index + 1).min(items.len()), items.len());
        self.rewind()?;
        let out = &mut self.out;
        queue!(
            out,
            Hide,
            Print(fit(path, width.saturating_sub(count.len())).cyan()),
            Print(fit(&count, width))
        )?;
        if items.is_empty() {
            queue!(out, Print("\r\n"), Print(fit("No matches", width)))?;
        }
        for (i, item) in items.iter().enumerate().skip(first).take(rows * cols) {
            if i % cols == 0 {
                queue!(out, Print("\r\n"))?;
            }
            let name = fit(&item.label, cell.saturating_sub(2));
            let padding = cell.saturating_sub(name.width() + 2);
            if i == index {
                queue!(out, Print(format!("> {name}").reverse()))?;
            } else if item.is_dir {
                queue!(out, Print("  "), Print(name.cyan()))?;
            } else {
                queue!(out, Print("  "), Print(name))?;
            }
            if i % cols + 1 < cols {
                queue!(out, Print(" ".repeat(padding)))?;
            }
        }
        let selected = items.get(index).map_or("", |item| &item.label);
        let status = if editing || !query.is_empty() {
            format!("/ {query}{}", if editing { "▏" } else { "  " })
                + if editing { "" } else { selected }
        } else {
            selected.to_owned()
        };
        let help = if editing {
            "↑↓←→ Move   Enter Open   Esc Navigate"
        } else if width >= 66 {
            "hjkl/←↓↑→ Move   o/Enter Open   -/Backspace Up   / Filter   q Quit"
        } else {
            "hjkl/←↓↑→  o Open  - Up  / Filter  q Quit"
        };
        queue!(
            out,
            Print("\r\n"),
            Print(fit(&status, width)),
            Print("\r\n"),
            Print(fit(help, width).dark_grey())
        )?;
        queue!(out, MoveUp(rows as u16 + 2), MoveToColumn(0))?;
        out.flush()?;
        Ok(cols)
    }
}

impl Drop for Screen {
    fn drop(&mut self) {
        let _ = self.rewind();
        let _ = queue!(self.out, Show);
        let _ = self.out.flush();
        let _ = terminal::disable_raw_mode();
    }
}

#[test]
fn fits_wide_names_without_splitting_graphemes() {
    assert_eq!(fit("项目配置文件.toml", 10), "项目….toml");
    assert_eq!(fit("abc", 1), "…");
}
