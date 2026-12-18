import { describe, expect, test } from 'bun:test';
import { captureChanges, MarkdownDirtyTracker, type ComparableDoc } from '../src/dirty-baseline.ts';
import { splitFrontmatter } from '../src/frontmatter.ts';

class FakeDoc implements ComparableDoc {
  constructor(readonly value: string) {}
  eq(other: this): boolean {
    return this.value === other.value;
  }
}

describe('MarkdownDirtyTracker', () => {
  test('treats reverted WYSIWYG edits as clean even when markdown serialization is lossy', () => {
    const rawDisk = '- item one\n- item two\n';
    const fm = splitFrontmatter(rawDisk);
    const tracker = new MarkdownDirtyTracker<FakeDoc>(rawDisk);
    const initialDoc = new FakeDoc('list(item one, item two)');
    tracker.setWysiwygBaseline(rawDisk, initialDoc, fm);

    let serializedCalls = 0;
    const lossySerialize = () => {
      serializedCalls += 1;
      // Simulates remark-stringify normalizing '-' to '*' and stripping trailing newline.
      return '* item one\n* item two';
    };

    const editedDoc = new FakeDoc('list(item one!, item two)');
    expect(tracker.isWysiwygUnchanged(editedDoc, fm, rawDisk, lossySerialize)).toBe(false);

    const revertedDoc = new FakeDoc('list(item one, item two)');
    expect(tracker.isWysiwygUnchanged(revertedDoc, fm, rawDisk, lossySerialize)).toBe(true);
    expect(serializedCalls).toBe(0);
  });

  test('detects frontmatter edits and clears dirty state once frontmatter is reverted', () => {
    const rawDisk = '---\ntitle: Hello\n---\n\n- item\n';
    const fm = splitFrontmatter(rawDisk);
    const tracker = new MarkdownDirtyTracker<FakeDoc>(rawDisk);
    const doc = new FakeDoc('list(item)');
    tracker.setWysiwygBaseline(rawDisk, doc, fm);

    const editedFm = { ...fm, frontmatter: 'title: Hello!' };
    expect(tracker.isWysiwygUnchanged(doc, editedFm, rawDisk, () => 'serialized')).toBe(false);

    const revertedFm = { ...fm, frontmatter: 'title: Hello' };
    expect(tracker.isWysiwygUnchanged(doc, revertedFm, rawDisk, () => 'serialized')).toBe(true);
  });

  test('commits captured save baseline accurately even if user edits during in-flight save', () => {
    const rawDisk = '- a\n';
    const fm = splitFrontmatter(rawDisk);
    const tracker = new MarkdownDirtyTracker<FakeDoc>(rawDisk);
    const initialDoc = new FakeDoc('a');
    tracker.setWysiwygBaseline(rawDisk, initialDoc, fm);

    // User edits to 'ab' and starts saving
    const savedDoc = new FakeDoc('ab');
    const savedText = '* ab\n';
    const baseline = { content: savedText, doc: savedDoc, fmState: { ...fm } };

    // While save is in flight, user types 'c' -> 'abc'
    const inFlightDoc = new FakeDoc('abc');
    tracker.commitSaved(baseline);

    expect(tracker.isWysiwygUnchanged(inFlightDoc, fm, savedText, () => '* abc\n')).toBe(false);
    // Reverting back to 'ab' (the saved version) becomes clean again
    expect(tracker.isWysiwygUnchanged(new FakeDoc('ab'), fm, savedText, () => '* ab\n')).toBe(true);
    // Reverting back to pre-save 'a' is dirty relative to savedText
    expect(tracker.isWysiwygUnchanged(initialDoc, fm, savedText, () => '* a\n')).toBe(false);
  });

  test('preserves raw disk text on WYSIWYG -> source switch when unchanged', () => {
    const rawDisk = '---\ntitle: Demo\n---\r\n\r\n- item\r\n';
    const fm = splitFrontmatter(rawDisk);
    const tracker = new MarkdownDirtyTracker<FakeDoc>(rawDisk);
    const doc = new FakeDoc('list(item)');
    tracker.setWysiwygBaseline(rawDisk, doc, fm);

    let serialized = false;
    const sourceText = tracker.getSourceTextForSwitch(doc, fm, () => {
      serialized = true;
      return '* item';
    });
    expect(serialized).toBe(false);
    expect(sourceText).toBe('---\ntitle: Demo\n---\n\n- item\n');

    // Once edited, switching to source uses serialized markdown.
    const editedDoc = new FakeDoc('list(item edited)');
    const dirtySourceText = tracker.getSourceTextForSwitch(editedDoc, fm, () => '* item edited\n');
    expect(dirtySourceText).toBe('---\ntitle: Demo\n---\n\n* item edited\n');
  });

  test('does not lose formatting-only source edits when switching source -> WYSIWYG', () => {
    const rawDisk = '- item\n';
    const fm = splitFrontmatter(rawDisk);
    const tracker = new MarkdownDirtyTracker<FakeDoc>(rawDisk);
    const doc = new FakeDoc('list(item)');
    tracker.setWysiwygBaseline(rawDisk, doc, fm);

    // User changes '-' to '*' in source mode (formatting-only edit) and switches back to WYSIWYG.
    const sourceContent = '* item\n';
    const sourceWasUnchanged = tracker.isSourceUnchanged(sourceContent);
    expect(sourceWasUnchanged).toBe(false);

    tracker.onSwitchToWysiwyg(sourceWasUnchanged, new FakeDoc('list(item)'), fm);

    // Even though ProseMirror parses to an equivalent doc, dirty check falls back to text comparison.
    expect(tracker.isWysiwygUnchanged(new FakeDoc('list(item)'), fm, rawDisk, () => '* item\n')).toBe(false);
  });

  test('restores WYSIWYG baseline when switching from unchanged source mode back to WYSIWYG', () => {
    const rawDisk = '- item\n';
    const fm = splitFrontmatter(rawDisk);
    const tracker = new MarkdownDirtyTracker<FakeDoc>(rawDisk);
    tracker.setSourceBaseline(rawDisk);

    const sourceWasUnchanged = tracker.isSourceUnchanged(rawDisk);
    expect(sourceWasUnchanged).toBe(true);

    const doc = new FakeDoc('list(item)');
    tracker.onSwitchToWysiwyg(sourceWasUnchanged, doc, fm);

    expect(
      tracker.isWysiwygUnchanged(new FakeDoc('list(item)'), fm, rawDisk, () => '* item\n'),
    ).toBe(true);
  });
});

test('manual save skips unchanged Markdown before lossy serialization', () => {
  const editor = {
    isUnchanged: () => true,
    captureSaveBaseline: () => { throw new Error('should not serialize'); },
  };
  expect(captureChanges(editor, '- item\n', 'v1', true)).toBeNull();
});

test('only explicit saves create empty files, and edits still save against the disk baseline', () => {
  const editor = {
    isUnchanged: (saved: string) => saved === '',
    captureSaveBaseline: () => ({ content: '' }),
  };
  expect(captureChanges(editor, '', 'missing', true)).toEqual({ content: '' });
  expect(captureChanges(editor, '', 'missing', false)).toBeNull();
  expect(captureChanges(editor, 'external', 'v2', true)).toEqual({ content: '' });
  expect(captureChanges({ ...editor, isUnchanged: () => false }, '', 'v2', true)).toBeNull();
});
