import { afterAll, expect, test } from 'bun:test';
import { Editor, editorViewCtx, keymapCtx, schemaCtx } from '@milkdown/kit/core';
import { commonmark } from '@milkdown/kit/preset/commonmark';
import type { EditorView } from '@milkdown/kit/prose/view';
import { EditorState, TextSelection } from '@milkdown/kit/prose/state';
import { configureHeadingBackspace } from '../src/heading-backspace.ts';

const editor = await Editor.make().enableView(false).use(commonmark).config(configureHeadingBackspace).create();
afterAll(async () => { await editor.destroy(); });
const schema = editor.ctx.get(schemaCtx);
const backspace = editor.ctx.get(keymapCtx).build().Backspace;
const heading = schema.node('heading', { level: 3 }, schema.text('标题'));

function press(previous?: string, offset = 0) {
  const blocks = previous === undefined ? [] : [schema.node('paragraph', null, previous ? schema.text(previous) : null)];
  const doc = schema.node('doc', null, [...blocks, heading]);
  const pos = doc.content.size - heading.nodeSize + 1 + offset;
  let state = EditorState.create({ doc, selection: TextSelection.create(doc, pos) });
  editor.ctx.inject(editorViewCtx, { state } as EditorView);
  const handled = backspace(state, tr => { state = state.apply(tr); });
  return { doc: state.doc, handled };
}

test('Backspace removes an empty paragraph and preserves H3', () => {
  const { doc } = press('');
  expect(doc.childCount).toBe(1);
  expect(doc.firstChild?.eq(heading)).toBe(true);
});

test('Backspace joins the heading into preceding text', () => {
  expect(press('正文').doc.toString()).toBe('doc(paragraph("正文标题"))');
});

test('Backspace at document start keeps H3', () => {
  expect(press().doc.firstChild?.eq(heading)).toBe(true);
});

test('Backspace inside heading text falls through to normal editing', () => {
  expect(press('正文', 1).handled).toBe(false);
});
