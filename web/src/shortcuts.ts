import { isChinese, text } from './i18n.ts';
import type { EditorMode } from './editor.ts';

export function shortcutRows(mode: EditorMode, mac: boolean) {
  const mod = mac ? '⌘' : 'Ctrl+';
  const alt = mac ? '⌥' : 'Alt+';
  const shift = mac ? '⇧' : 'Shift+';
  const modAlt = mac ? '⌥⌘' : 'Ctrl+Alt+';
  const modShift = mac ? '⇧⌘' : 'Ctrl+Shift+';
  const rows = [
    [text.dirty, mod + 'S'],
    [text.undo, mod + 'Z'],
    [text.redo, mac ? '⇧⌘Z' : 'Ctrl+Y'],
    ...mode === 'wysiwyg' ? [
      [isChinese ? '加粗' : 'Bold', mod + 'B'],
      [isChinese ? '斜体' : 'Italic', mod + 'I'],
      [isChinese ? '行内代码' : 'Inline code', mod + 'E'],
      [isChinese ? '代码块' : 'Code block', modAlt + 'C'],
      [isChinese ? '正文' : 'Paragraph', modAlt + '0'],
      [isChinese ? '标题' : 'Heading', modAlt + '1–6'],
      [isChinese ? '打开链接' : 'Open link', mod + (isChinese ? '点击' : 'Click')],
    ] : [
      [isChinese ? '移动行' : 'Move line', alt + '↑ / ↓'],
      [isChinese ? '复制行' : 'Copy line', shift + alt + '↑ / ↓'],
      [isChinese ? '删除行' : 'Delete line', modShift + 'K'],
      [isChinese ? '切换注释（视语言而定）' : 'Comment (if supported)', mod + '/'],
      [isChinese ? '多行光标' : 'Add cursor', modAlt + '↑ / ↓'],
      [isChinese ? '增减缩进' : 'Indent / outdent', 'Tab / ' + shift + 'Tab'],
    ],
  ];
  return rows.map(([label, keys]) => `<div>${label}<kbd>${keys}</kbd></div>`).join('');
}
