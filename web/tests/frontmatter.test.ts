import { describe, expect, test } from 'bun:test';
import {
  applyDocumentFormat,
  joinFrontmatter,
  joinFrontmatterCanonical,
  splitFrontmatter,
  withDocumentFormat,
} from '../src/frontmatter.ts';

describe('BOM/CRLF preservation', () => {
  test('no frontmatter keeps BOM and CRLF through visual editing', () => {
    const original = '\uFEFF# 标题\r\n\r\n第一行\r\n';
    const parts = splitFrontmatter(original);

    expect(parts.hasFrontmatter).toBe(false);
    expect(parts.bom).toBe(true);
    expect(parts.lineEnding).toBe('\r\n');
    expect(parts.body).toBe('# 标题\n\n第一行\n');

    // Milkdown serializes with LF; join restores the original format.
    expect(joinFrontmatter(parts, '# 标题\n\n第一行\n')).toBe(original);
    expect(joinFrontmatter(parts, '# 改过\n')).toBe('\uFEFF# 改过\r\n');
  });

  test('frontmatter keeps BOM and CRLF in both frontmatter and body', () => {
    const original =
      '\uFEFF---\r\ntitle: 测试\r\ntags: [a, b]\r\n---\r\n\r\n# 正文\r\n\r\n段落\r\n';
    const parts = splitFrontmatter(original);

    expect(parts.hasFrontmatter).toBe(true);
    expect(parts.bom).toBe(true);
    expect(parts.lineEnding).toBe('\r\n');
    expect(parts.frontmatter).toBe('title: 测试\ntags: [a, b]');
    expect(parts.separator).toBe('\n\n');
    expect(parts.body).toBe('# 正文\n\n段落\n');

    expect(joinFrontmatter(parts, '# 正文\n\n段落\n')).toBe(original);
    expect(joinFrontmatter(parts, '# 新正文\n')).toBe(
      '\uFEFF---\r\ntitle: 测试\r\ntags: [a, b]\r\n---\r\n\r\n# 新正文\r\n',
    );
  });

  test('empty frontmatter keeps BOM and CRLF', () => {
    const original = '\uFEFF---\r\n---\r\n\r\nbody\r\n';
    const parts = splitFrontmatter(original);

    expect(parts.hasFrontmatter).toBe(true);
    expect(parts.frontmatter).toBe('');
    expect(joinFrontmatter(parts, 'body\n')).toBe(original);
  });

  test('source/visual mode switching preserves original format', () => {
    const original = '\uFEFF---\r\ntitle: 文档\r\n---\r\n\r\n# 正文\r\n';
    const parts = splitFrontmatter(original);
    const visualMarkdown = '# 正文\n';

    // WYSIWYG -> source uses canonical LF/no BOM text for CodeMirror.
    const sourceValue = joinFrontmatterCanonical(parts, visualMarkdown);
    expect(sourceValue).toBe('---\ntitle: 文档\n---\n\n# 正文\n');

    // CodeMirror normalizes to LF, so re-parsed text must reuse the saved format.
    const sourceParts = withDocumentFormat(splitFrontmatter(sourceValue), parts);
    expect(sourceParts.bom).toBe(true);
    expect(sourceParts.lineEnding).toBe('\r\n');

    // source -> WYSIWYG serialization still emits the original BOM/CRLF.
    expect(joinFrontmatter(sourceParts, '# 正文\n')).toBe(original);
  });

  test('source mode edits are serialized with the original format', () => {
    const original = '\uFEFF---\r\ntitle: 文档\r\n---\r\n\r\n旧正文\r\n';
    const parts = splitFrontmatter(original);
    const sourceValue = joinFrontmatterCanonical(parts, parts.body);
    const editedSource = sourceValue.replace('旧正文', '新正文');

    expect(applyDocumentFormat(editedSource, parts)).toBe(
      '\uFEFF---\r\ntitle: 文档\r\n---\r\n\r\n新正文\r\n',
    );
  });

  test('external load in source mode replaces content and adopts its format', () => {
    // Editor currently holds an LF doc; external file arrives with BOM + CRLF.
    const loaded = splitFrontmatter('\uFEFF# 外部\r\n\r\n内容\r\n');
    const sourceValue = joinFrontmatterCanonical(loaded, loaded.body);

    expect(sourceValue).toBe('# 外部\n\n内容\n');

    // External content does not dirty the editor; later source edits keep BOM/CRLF.
    const editedSource = '# 外部\n\n改过\n';
    const reparsed = withDocumentFormat(splitFrontmatter(editedSource), loaded);
    expect(applyDocumentFormat(editedSource, reparsed)).toBe('\uFEFF# 外部\r\n\r\n改过\r\n');
  });

  test('external load in visual mode preserves format and frontmatter', () => {
    const loaded = splitFrontmatter('\uFEFF---\r\na: 1\r\n---\r\n\r\nbody\r\n');

    expect(joinFrontmatter(loaded, '# changed\n')).toBe(
      '\uFEFF---\r\na: 1\r\n---\r\n\r\n# changed\r\n',
    );
  });

  test('LF without BOM stays unchanged', () => {
    const original = '---\ntitle: plain\n---\n\nbody\n';
    const parts = splitFrontmatter(original);

    expect(parts.bom).toBe(false);
    expect(parts.lineEnding).toBe('\n');
    expect(joinFrontmatter(parts, 'body\n')).toBe(original);
  });
});
