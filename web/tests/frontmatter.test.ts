import { describe, expect, test } from 'bun:test';
import {
  addFrontmatterField,
  applyDocumentFormat,
  changeFrontmatterFieldType,
  countFrontmatterLines,
  deleteFrontmatterField,
  joinFrontmatter,
  joinFrontmatterCanonical,
  parseFrontmatterModel,
  renameFrontmatterFieldKey,
  setFrontmatterFieldValue,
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


describe('delimiters and separators', () => {
  test('supports ... closing delimiter and restores it verbatim', () => {
    const original = '---\ntitle: 文档\ntags: [a, b]\n...\n\n# 正文\n';
    const parts = splitFrontmatter(original);

    expect(parts.hasFrontmatter).toBe(true);
    expect(parts.closingDelimiter).toBe('...');
    expect(parts.frontmatter).toBe('title: 文档\ntags: [a, b]');
    expect(parts.separator).toBe('\n\n');
    expect(parts.body).toBe('# 正文\n');
    expect(joinFrontmatter(parts, parts.body)).toBe(original);
    expect(joinFrontmatterCanonical(parts, '# 改过\n')).toBe(
      '---\ntitle: 文档\ntags: [a, b]\n...\n\n# 改过\n',
    );
  });

  test('preserves any number of blank lines after the closing delimiter', () => {
    const original = '---\na: 1\n---\n\n\n\nbody\n';
    const parts = splitFrontmatter(original);

    expect(parts.separator).toBe('\n\n\n\n');
    expect(parts.body).toBe('body\n');
    expect(joinFrontmatter(parts, parts.body)).toBe(original);

    const spaces = splitFrontmatter('---\na: 1\n---\n  \n\nbody\n');
    expect(spaces.separator).toBe('\n  \n\n');
    expect(joinFrontmatter(spaces, spaces.body)).toBe('---\na: 1\n---\n  \n\nbody\n');
  });

  test('does not swallow two --- thematic breaks around prose or headings', () => {
    const heading = '---\n# 标题\n---\n\n正文\n';
    const prose = '---\n普通段落\n---\n\n正文\n';
    const commentOnly = '---\n# just a comment\n---\nbody\n';

    for (const raw of [heading, prose, commentOnly]) {
      const parts = splitFrontmatter(raw);
      expect(parts.hasFrontmatter).toBe(false);
      expect(parts.body).toBe(raw);
      expect(joinFrontmatter(parts, '# 新正文\n')).toBe('# 新正文\n');
    }
  });

  test('still recognizes half-broken YAML as frontmatter for raw editing', () => {
    const original = '---\nkey: [unclosed\n---\n\nbody\n';
    const parts = splitFrontmatter(original);

    expect(parts.hasFrontmatter).toBe(true);
    expect(parts.frontmatter).toBe('key: [unclosed');
    expect(parts.body).toBe('body\n');
    expect(joinFrontmatter(parts, parts.body)).toBe(original);
    expect(parseFrontmatterModel(parts.frontmatter).valid).toBe(false);
  });
});

describe('countFrontmatterLines', () => {
  test('returns 0 without frontmatter', () => {
    expect(countFrontmatterLines(splitFrontmatter('# body\n'))).toBe(0);
  });

  test('counts delimiters, content lines, and trailing blank separator lines', () => {
    expect(countFrontmatterLines(splitFrontmatter('---\n---\n\nbody'))).toBe(3);
    expect(countFrontmatterLines(splitFrontmatter('---\na: 1\n---\n\nbody'))).toBe(4);
    expect(countFrontmatterLines(splitFrontmatter('---\na: 1\n---\n\n\nbody'))).toBe(5);
    expect(countFrontmatterLines(splitFrontmatter('---\na: |\n  x\n  y\n...\n\nbody'))).toBe(6);
  });
});

describe('frontmatter AST model and edits', () => {
  const sample = [
    '# header',
    'title: "Design notes" # inline',
    'tags: [design, notes]',
    'date: 2024-05-20',
    'flag: true',
    'empty:',
    'quotedDate: "2024-05-20"',
    'nested:',
    '  a: 1',
    'objects:',
    '  - id: 1',
    '    name: one',
    '  - id: 2',
    'multiline: |',
    '  first line',
    '  second line',
    '',
  ].join('\n');

  test('parses primitive, tag, date, bool, empty, and complex fields', () => {
    const model = parseFrontmatterModel(sample);
    expect(model.valid).toBe(true);
    expect(model.isMap).toBe(true);
    expect(model.error).toBeNull();
    expect(model.fields.map((field) => [field.key, field.type])).toEqual([
      ['title', 'text'],
      ['tags', 'tags'],
      ['date', 'date'],
      ['flag', 'bool'],
      ['empty', 'text'],
      ['quotedDate', 'text'],
      ['nested', 'complex'],
      ['objects', 'complex'],
      ['multiline', 'complex'],
    ]);
    expect(model.fields[0]!.value).toBe('Design notes');
    expect(model.fields[1]!.value).toEqual(['design', 'notes']);
    expect(model.fields[2]!.value).toBe('2024-05-20');
    expect(model.fields[3]!.value).toBe(true);
    expect(model.fields[4]!.value).toBe('');
    expect(model.fields[5]!.value).toBe('2024-05-20');
    expect(model.fields[6]!.complexKind).toBe('map');
    expect(model.fields[6]!.summary).toContain('"a":1');
    expect(model.fields[7]!.complexKind).toBe('seq');
    expect(model.fields[8]!.complexKind).toBe('multiline');
    expect(model.fields[8]!.summary).toBe('first line second line');
  });

  test('distinguishes invalid YAML, non-map YAML, and empty frontmatter', () => {
    const invalid = parseFrontmatterModel('key: [unclosed');
    expect(invalid.valid).toBe(false);
    expect(invalid.isMap).toBe(false);
    expect(invalid.error).toBeTruthy();
    expect(invalid.fields).toEqual([]);

    const sequence = parseFrontmatterModel('- a\n- b\n');
    expect(sequence.valid).toBe(true);
    expect(sequence.isMap).toBe(false);
    expect(sequence.fields).toEqual([]);

    const empty = parseFrontmatterModel('   \n');
    expect(empty.valid).toBe(true);
    expect(empty.isMap).toBe(true);
    expect(empty.fields).toEqual([]);
  });

  test('updates one value while preserving comments, order, untouched fields, and array styles', () => {
    const raw = [
      '# header comment',
      'title: "Hello" # inline',
      'tags: [a, b] # flow comment',
      'list:',
      '  - one',
      '  - two',
      'flag: false',
      '# before date',
      'date: 2024-01-02',
      '',
    ].join('\n');

    const titled = setFrontmatterFieldValue(raw, 0, 'World');
    expect(titled).toContain('# header comment\n');
    expect(titled).toContain('title: "World" # inline\n');
    expect(titled).toContain('tags: [a, b] # flow comment\n');
    expect(titled).toContain('list:\n  - one\n  - two\n');
    expect(titled).toContain('flag: false\n');
    expect(titled).toContain('# before date\ndate: 2024-01-02\n');
    expect(titled.indexOf('title:')).toBeLessThan(titled.indexOf('tags:'));
    expect(titled.indexOf('tags:')).toBeLessThan(titled.indexOf('list:'));

    const flowTags = setFrontmatterFieldValue(raw, 1, ['a', 'c', 'd']);
    expect(flowTags).toContain('tags: [a, c, d] # flow comment\n');
    expect(flowTags).toContain('title: "Hello" # inline\n');
    expect(flowTags).toContain('list:\n  - one\n  - two\n');

    const blockTags = setFrontmatterFieldValue(raw, 2, ['one', 'three']);
    expect(blockTags).toContain('list:\n  - one\n  - three\n');
    expect(blockTags).toContain('tags: [a, b] # flow comment\n');

    const flagged = setFrontmatterFieldValue(raw, 3, true);
    expect(flagged).toContain('flag: true\n');
    expect(flagged).toContain('date: 2024-01-02\n');

    const dated = setFrontmatterFieldValue(raw, 4, '2024-12-31');
    expect(dated).toContain('# before date\ndate: 2024-12-31\n');
    expect(parseFrontmatterModel(dated).fields[4]!.type).toBe('date');

    expect(setFrontmatterFieldValue(raw, 0, 'Hello')).toBe(raw);
  });

  test('renames a key while preserving its value, comments, and order', () => {
    const raw = '# head\ntitle: "Hello" # inline\ntags: [a, b]\n';
    const renamed = renameFrontmatterFieldKey(raw, 0, 'name');

    expect(renamed).toBe('# head\nname: "Hello" # inline\ntags: [a, b]\n');
    expect(parseFrontmatterModel(renamed).fields.map((field) => field.key)).toEqual([
      'name',
      'tags',
    ]);
    expect(renameFrontmatterFieldKey(raw, 0, 'title')).toBe(raw);
  });

  test('changes field types without destroying complex values', () => {
    const raw = [
      'title: Hello',
      'tags: [a, b]',
      'date: 2024-01-02',
      'flag: false',
      'nested:',
      '  a: 1',
      '',
    ].join('\n');

    const asTags = changeFrontmatterFieldType(raw, 0, 'tags');
    expect(parseFrontmatterModel(asTags).fields[0]).toMatchObject({
      type: 'tags',
      value: ['Hello'],
    });
    expect(asTags).toContain('title: [Hello]\n');

    const asBool = changeFrontmatterFieldType(raw, 0, 'bool');
    expect(parseFrontmatterModel(asBool).fields[0]).toMatchObject({ type: 'bool', value: true });

    const asDate = changeFrontmatterFieldType(raw, 0, 'date');
    expect(parseFrontmatterModel(asDate).fields[0]!.type).toBe('date');
    expect(String(parseFrontmatterModel(asDate).fields[0]!.value)).toMatch(/^\d{4}-\d{2}-\d{2}$/);

    const tagsToText = changeFrontmatterFieldType(raw, 1, 'text');
    expect(parseFrontmatterModel(tagsToText).fields[1]).toMatchObject({
      type: 'text',
      value: 'a, b',
    });

    const dateToText = changeFrontmatterFieldType(raw, 2, 'text');
    expect(parseFrontmatterModel(dateToText).fields[2]).toMatchObject({
      type: 'text',
      value: '2024-01-02',
    });
    expect(dateToText).toContain('date: "2024-01-02"\n');

    const boolToText = changeFrontmatterFieldType(raw, 3, 'text');
    expect(parseFrontmatterModel(boolToText).fields[3]).toMatchObject({
      type: 'text',
      value: 'false',
    });

    expect(changeFrontmatterFieldType(raw, 4, 'text')).toBe(raw);
    expect(changeFrontmatterFieldType(raw, 0, 'text')).toBe(raw);
    expect(changeFrontmatterFieldType(raw, 99, 'bool')).toBe(raw);
  });

  test('adds and deletes fields while preserving comments and byte-level undo snapshots', () => {
    const raw = '# header\ntitle: Hello\ntags: [a, b]\n# last field\nflag: true\n';

    const added = addFrontmatterField(raw, 'draft', false);
    expect(added).toContain('# header\n');
    expect(added).toContain('tags: [a, b]\n');
    expect(added).toContain('# last field\nflag: true\n');
    expect(added.indexOf('flag:')).toBeLessThan(added.indexOf('draft:'));
    expect(parseFrontmatterModel(added).fields.map((field) => field.key)).toEqual([
      'title',
      'tags',
      'flag',
      'draft',
    ]);

    const addedTags = addFrontmatterField(raw, 'extra', ['x', 'y']);
    expect(addedTags).toContain('extra: [x, y]\n');
    expect(addFrontmatterField(raw, 'title', 'dup')).toBe(raw);
    expect(addFrontmatterField('', 'title', 'Hello')).toBe('title: Hello');
    expect(addFrontmatterField('key: [unclosed', 'a', '1')).toBe('key: [unclosed');

    const deleted = deleteFrontmatterField(raw, 1);
    expect(deleted).toContain('# header\n');
    expect(deleted).toContain('# last field\nflag: true\n');
    expect(deleted).not.toContain('tags:');
    expect(parseFrontmatterModel(deleted).fields.map((field) => field.key)).toEqual([
      'title',
      'flag',
    ]);
    expect(deleteFrontmatterField(raw, 99)).toBe(raw);
    expect(deleteFrontmatterField(raw, 0)).toContain('tags: [a, b]\n');
    expect(deleteFrontmatterField('a: 1', 0)).toBe('');

    // Panel undo restores the exact pre-delete raw snapshot.
    const originalDoc = `---\n${raw}---\n\n# Body\n`;
    const parts = splitFrontmatter(originalDoc);
    const beforeDelete = parts.frontmatter;
    const afterDelete = { ...parts, frontmatter: deleteFrontmatterField(beforeDelete, 1) };
    expect(joinFrontmatter(afterDelete, parts.body)).not.toBe(originalDoc);
    const restored = { ...parts, frontmatter: beforeDelete };
    expect(joinFrontmatter(restored, parts.body)).toBe(originalDoc);
  });

  test('invalid and non-map frontmatter edits degrade safely without changing raw text', () => {
    const broken = 'key: [unclosed\nother: value';
    const sequence = '- a\n- b';

    for (const raw of [broken, sequence]) {
      expect(setFrontmatterFieldValue(raw, 0, 'x')).toBe(raw);
      expect(renameFrontmatterFieldKey(raw, 0, 'x')).toBe(raw);
      expect(changeFrontmatterFieldType(raw, 0, 'bool')).toBe(raw);
      expect(addFrontmatterField(raw, 'x', 'y')).toBe(raw);
      expect(deleteFrontmatterField(raw, 0)).toBe(raw);
    }
  });
});
