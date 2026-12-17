import {
  Scalar,
  isMap,
  isScalar,
  isSeq,
  parseDocument,
  type Pair,
  type YAMLMap,
  type YAMLSeq,
} from 'yaml';

export type LineEnding = '\n' | '\r\n';
export type ClosingDelimiter = '---' | '...';

export interface DocumentFormat {
  /** Whether the source document started with a UTF-8 BOM (\uFEFF). */
  bom: boolean;
  lineEnding: LineEnding;
}

export interface FrontmatterParts extends DocumentFormat {
  hasFrontmatter: boolean;
  /** Raw YAML content between opening `---` and closing delimiter (normalized to LF). */
  frontmatter: string;
  /** Markdown body after the closing delimiter and its trailing blank lines (normalized to LF). */
  body: string;
  /** Exact separator between closing delimiter and body, normalized to LF. */
  separator: string;
  /** Delimiter used to close the frontmatter block; restored verbatim when joining. */
  closingDelimiter: ClosingDelimiter;
}

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function normalizeToLf(text: string): string {
  return text.replace(/\r\n?/g, '\n');
}

export function detectLineEnding(raw: string): LineEnding {
  const text = raw.startsWith('\uFEFF') ? raw.slice(1) : raw;
  const index = text.indexOf('\n');
  return index > 0 && text[index - 1] === '\r' ? '\r\n' : '\n';
}

/** Convert LF-normalized text back to the document's original BOM/EOL format. */
export function applyDocumentFormat(text: string, format: DocumentFormat): string {
  const lf = normalizeToLf(text);
  const body = format.lineEnding === '\r\n' ? lf.replace(/\n/g, '\r\n') : lf;
  return format.bom ? `\uFEFF${body}` : body;
}

/**
 * Guard against swallowing two `---` thematic breaks with prose in between.
 * A real block is either a valid YAML mapping, an explicitly empty block, or
 * broken YAML that at least looks like key/value frontmatter (so it can be
 * repaired in the raw YAML editor).
 */
function looksLikeFrontmatterContent(content: string): boolean {
  if (content.trim() === '') return true;

  const doc = parseDocument(content);
  if (doc.errors.length === 0 && isMap(doc.contents)) return true;

  const meaningfulLines = content
    .split('\n')
    .filter((line) => line.trim() !== '' && !/^\s*#/.test(line));
  if (meaningfulLines.length === 0) return false;

  return meaningfulLines.some((line) =>
    /^\s*(?:-\s+)?(?:"(?:[^"\\]|\\.)*"|'(?:[^']|'')*'|[^\s#][^:\n]*?)\s*:(?:\s|$)/.test(
      line,
    ),
  );
}

export function splitFrontmatter(raw: string): FrontmatterParts {
  const bom = raw.startsWith('\uFEFF');
  const lineEnding = detectLineEnding(raw);
  const text = normalizeToLf(bom ? raw.slice(1) : raw);

  const noFrontmatter = (): FrontmatterParts => ({
    hasFrontmatter: false,
    bom,
    frontmatter: '',
    body: text,
    separator: '\n\n',
    lineEnding,
    closingDelimiter: '---',
  });

  const openingNl = text.indexOf('\n');
  if (openingNl === -1) return noFrontmatter();
  const openingLine = text.slice(0, openingNl);
  if (!/^---[ \t]*$/.test(openingLine)) return noFrontmatter();

  let pos = openingNl + 1;
  const contentStart = pos;

  while (pos <= text.length) {
    const nl = text.indexOf('\n', pos);
    const lineEnd = nl === -1 ? text.length : nl;
    const line = text.slice(pos, lineEnd);
    const closing = /^(---|\.\.\.)[ \t]*$/.exec(line);

    if (closing) {
      const closingDelimiter: ClosingDelimiter = closing[1] === '...' ? '...' : '---';
      const contentEnd = pos > contentStart ? pos - 1 : contentStart;
      const content = text.slice(contentStart, contentEnd);
      if (!looksLikeFrontmatterContent(content)) return noFrontmatter();

      let bodyStart = lineEnd;
      if (nl !== -1) {
        bodyStart = nl + 1;
        // Keep all whitespace-only lines after the closing delimiter as the separator.
        while (bodyStart < text.length) {
          const nextNl = text.indexOf('\n', bodyStart);
          const nextEnd = nextNl === -1 ? text.length : nextNl;
          const nextLine = text.slice(bodyStart, nextEnd);
          if (/^[ \t]*$/.test(nextLine)) {
            if (nextNl === -1) {
              bodyStart = text.length;
              break;
            }
            bodyStart = nextNl + 1;
          } else {
            break;
          }
        }
      }

      return {
        hasFrontmatter: true,
        bom,
        frontmatter: content,
        body: text.slice(bodyStart),
        separator: text.slice(lineEnd, bodyStart),
        lineEnding,
        closingDelimiter,
      };
    }

    if (nl === -1) break;
    pos = nl + 1;
  }

  return noFrontmatter();
}

/**
 * Serialize parts + body as LF-only text without BOM. Source editors normalize line
 * endings anyway; keep their value canonical so CRLF/BOM survive mode switches via parts.
 */
export function joinFrontmatterCanonical(parts: FrontmatterParts, nextBody: string): string {
  const body = normalizeToLf(nextBody);

  if (!parts.hasFrontmatter) {
    return body;
  }

  const frontmatter = normalizeToLf(parts.frontmatter);
  const sep = normalizeToLf(parts.separator || (body.length > 0 ? '\n\n' : ''));
  const closing = parts.closingDelimiter === '...' ? '...' : '---';
  if (frontmatter.length === 0) {
    return `---\n${closing}${sep}${body}`;
  }
  return `---\n${frontmatter}\n${closing}${sep}${body}`;
}

export function joinFrontmatter(parts: FrontmatterParts, nextBody: string): string {
  return applyDocumentFormat(joinFrontmatterCanonical(parts, nextBody), parts);
}

/** Reapply a previously captured document format after re-parsing edited source text. */
export function withDocumentFormat(
  parts: FrontmatterParts,
  format: DocumentFormat,
): FrontmatterParts {
  return {
    ...parts,
    bom: format.bom,
    lineEnding: format.lineEnding,
  };
}

/**
 * Number of lines occupied in the full document by the frontmatter block,
 * its delimiters, and the trailing blank-line separator before the body.
 * Used to translate full-document cursor lines into WYSIWYG body lines.
 */
export function countFrontmatterLines(parts: FrontmatterParts): number {
  if (!parts.hasFrontmatter) return 0;
  const fmLines = parts.frontmatter.length === 0 ? 0 : parts.frontmatter.split('\n').length;
  const sepNewlines = (parts.separator.match(/\n/g) ?? []).length;
  return 2 + fmLines + Math.max(0, sepNewlines - 1);
}

// ---------------------------------------------------------------------------
// Frontmatter model + AST editing API (pure functions over raw YAML strings)
// ---------------------------------------------------------------------------

export type FrontmatterFieldType = 'text' | 'tags' | 'date' | 'bool' | 'complex';
export type FrontmatterFieldValue = string | string[] | boolean;
export type FrontmatterComplexKind = 'map' | 'seq' | 'multiline' | 'other';
export type EditableFrontmatterKind = Exclude<FrontmatterFieldType, 'complex'>;

export interface FrontmatterFieldModel {
  key: string;
  type: FrontmatterFieldType;
  /** Primitive value for text/date/tags/bool; `null` for complex fields. */
  value: string | string[] | boolean | null;
  /** Single-line preview, mainly for complex values. */
  summary: string;
  complexKind?: FrontmatterComplexKind;
}

export interface FrontmatterModel {
  /** Whether the YAML parsed without syntax errors. */
  valid: boolean;
  /** Whether the top level is a YAML mapping (empty/comment-only counts as an empty map). */
  isMap: boolean;
  /** First YAML parse error, when invalid. */
  error: string | null;
  fields: FrontmatterFieldModel[];
}

export interface FrontmatterSetOptions {
  /** Explicit visual field kind, used to keep text/date quoting stable while typing. */
  kind?: EditableFrontmatterKind;
}

type ParsedDoc = ReturnType<typeof parseDocument>;
type CommentCarrier = {
  comment?: string | null;
  commentBefore?: string | null;
  spaceBefore?: boolean;
};

function compactPreview(node: unknown): string {
  let text = '';
  try {
    const js =
      node && typeof node === 'object' && 'toJSON' in node
        ? (node as { toJSON: () => unknown }).toJSON()
        : node;
    text = typeof js === 'string' ? js : JSON.stringify(js);
  } catch {
    text = String(node ?? '');
  }
  if (!text) text = String(node ?? '');
  text = text.replace(/\s+/g, ' ').trim();
  return text.length > 80 ? `${text.slice(0, 77)}…` : text;
}

function isBlockScalar(node: Scalar): boolean {
  return node.type === Scalar.BLOCK_LITERAL || node.type === Scalar.BLOCK_FOLDED;
}

function isPlainDateScalar(node: unknown): node is Scalar<string> {
  return (
    isScalar(node) &&
    node.type === Scalar.PLAIN &&
    typeof node.value === 'string' &&
    ISO_DATE_RE.test(node.value)
  );
}

function fieldModelFromPair(pair: Pair): FrontmatterFieldModel {
  const keyNode = pair.key;
  if (!isScalar(keyNode)) {
    return {
      key: compactPreview(keyNode),
      type: 'complex',
      value: null,
      summary: compactPreview(keyNode),
      complexKind: 'other',
    };
  }
  const key = keyNode.value == null ? '' : String(keyNode.value);
  const node = pair.value;

  if (node == null) {
    return { key, type: 'text', value: '', summary: '' };
  }

  if (isScalar(node)) {
    const raw = node.value;
    if (typeof raw === 'boolean') {
      return { key, type: 'bool', value: raw, summary: String(raw) };
    }
    if (raw == null) {
      return { key, type: 'text', value: '', summary: '' };
    }
    if (typeof raw === 'string') {
      if (raw.includes('\n') || isBlockScalar(node)) {
        const text = raw.replace(/\s+/g, ' ').trim();
        return {
          key,
          type: 'complex',
          value: null,
          summary: text.length > 80 ? `${text.slice(0, 77)}…` : text,
          complexKind: 'multiline',
        };
      }
      if (isPlainDateScalar(node)) {
        return { key, type: 'date', value: raw, summary: raw };
      }
      return { key, type: 'text', value: raw, summary: raw };
    }
    const text = String(raw);
    return { key, type: 'text', value: text, summary: text };
  }

  if (isSeq(node)) {
    const items = node.items;
    const isScalarTags = items.every((item) => {
      if (!isScalar(item)) return false;
      const value = item.value;
      if (typeof value === 'string' && (value.includes('\n') || isBlockScalar(item))) {
        return false;
      }
      return (
        value == null ||
        typeof value === 'string' ||
        typeof value === 'number' ||
        typeof value === 'boolean'
      );
    });
    if (isScalarTags) {
      const tags = items.map((item) => {
        const value = (item as Scalar).value;
        return value == null ? '' : String(value);
      });
      return { key, type: 'tags', value: tags, summary: tags.join(', ') };
    }
    return {
      key,
      type: 'complex',
      value: null,
      summary: compactPreview(node),
      complexKind: 'seq',
    };
  }

  if (isMap(node)) {
    return {
      key,
      type: 'complex',
      value: null,
      summary: compactPreview(node),
      complexKind: 'map',
    };
  }

  return {
    key,
    type: 'complex',
    value: null,
    summary: compactPreview(node),
    complexKind: 'other',
  };
}

export function parseFrontmatterModel(rawYaml: string): FrontmatterModel {
  const doc = parseDocument(rawYaml);
  if (doc.errors.length > 0) {
    const firstLine = doc.errors[0]?.message.split('\n')[0] ?? 'Invalid YAML';
    return { valid: false, isMap: false, error: firstLine, fields: [] };
  }

  if (doc.contents === null) {
    // Empty / whitespace / comment-only frontmatter behaves as an empty map.
    return { valid: true, isMap: true, error: null, fields: [] };
  }

  if (!isMap(doc.contents)) {
    return { valid: true, isMap: false, error: null, fields: [] };
  }

  return {
    valid: true,
    isMap: true,
    error: null,
    fields: doc.contents.items.map((pair) => fieldModelFromPair(pair)),
  };
}

function copyNodeComments(from: unknown, to: unknown): void {
  if (!from || !to) return;
  const src = from as CommentCarrier;
  const dst = to as CommentCarrier;
  if (src.commentBefore !== undefined && src.commentBefore !== null) {
    dst.commentBefore = src.commentBefore;
  }
  if (src.comment !== undefined && src.comment !== null) {
    dst.comment = src.comment;
  }
  if (src.spaceBefore !== undefined) {
    dst.spaceBefore = src.spaceBefore;
  }
}

function serializeYamlDoc(doc: ParsedDoc, source: string): string {
  const trailingNewlines = /\n*$/.exec(source)?.[0].length ?? 0;
  let out = doc.toString({ flowCollectionPadding: false });
  out = out.replace(/\n+$/, '');
  if (trailingNewlines > 0) out += '\n'.repeat(trailingNewlines);
  return out;
}

function parseEditableMap(rawYaml: string): { doc: ParsedDoc; map: YAMLMap } | null {
  const doc = parseDocument(rawYaml);
  if (doc.errors.length > 0 || !isMap(doc.contents)) return null;
  return { doc, map: doc.contents };
}

function fieldValuesEqual(field: FrontmatterFieldModel, value: FrontmatterFieldValue): boolean {
  if (Array.isArray(value)) {
    return (
      field.type === 'tags' &&
      Array.isArray(field.value) &&
      field.value.length === value.length &&
      field.value.every((item, index) => item === String(value[index]))
    );
  }
  if (typeof value === 'boolean') {
    return field.type === 'bool' && field.value === value;
  }
  return (field.type === 'text' || field.type === 'date') && field.value === value;
}

function applyValueToPair(
  doc: ParsedDoc,
  pair: Pair,
  value: FrontmatterFieldValue,
  kind?: EditableFrontmatterKind,
): void {
  if (Array.isArray(value)) {
    const tags = value.map((item) => String(item));
    if (isSeq(pair.value)) {
      const seq = pair.value as YAMLSeq;
      // Keep the collection node itself so flow/block style and comments survive.
      seq.items = tags.map((tag) => doc.createNode(tag));
      return;
    }
    const next = doc.createNode(tags) as YAMLSeq;
    next.flow = true;
    copyNodeComments(pair.value, next);
    pair.value = next;
    return;
  }

  if (typeof value === 'boolean') {
    const next = doc.createNode(value);
    copyNodeComments(pair.value, next);
    pair.value = next;
    return;
  }

  const effectiveKind: EditableFrontmatterKind =
    kind ?? (isPlainDateScalar(pair.value) ? 'date' : 'text');

  if (value.includes('\n')) {
    const next = doc.createNode(value);
    copyNodeComments(pair.value, next);
    pair.value = next;
    return;
  }

  if (isScalar(pair.value)) {
    const node = pair.value as Scalar<string>;
    if (isBlockScalar(node)) {
      const next = doc.createNode(value) as Scalar<string>;
      if (effectiveKind === 'date') {
        next.type = Scalar.PLAIN;
      } else if (ISO_DATE_RE.test(value)) {
        next.type = Scalar.QUOTE_DOUBLE;
      }
      copyNodeComments(node, next);
      pair.value = next;
      return;
    }
    const oldType = node.type;
    node.value = value;
    node.source = undefined;
    if (effectiveKind === 'date') {
      node.type = Scalar.PLAIN;
    } else if (oldType === Scalar.QUOTE_SINGLE) {
      node.type = Scalar.QUOTE_SINGLE;
    } else if (oldType === Scalar.QUOTE_DOUBLE) {
      node.type = Scalar.QUOTE_DOUBLE;
    } else if (kind === 'text' && ISO_DATE_RE.test(value)) {
      node.type = Scalar.QUOTE_DOUBLE;
    } else {
      node.type = Scalar.PLAIN;
    }
    return;
  }

  const next = doc.createNode(value) as Scalar<string>;
  if (effectiveKind === 'date') {
    next.type = Scalar.PLAIN;
  } else if (kind === 'text' && ISO_DATE_RE.test(value)) {
    next.type = Scalar.QUOTE_DOUBLE;
  }
  copyNodeComments(pair.value, next);
  pair.value = next;
}

export function setFrontmatterFieldValue(
  rawYaml: string,
  index: number,
  value: FrontmatterFieldValue,
  options?: FrontmatterSetOptions,
): string {
  const parsed = parseEditableMap(rawYaml);
  if (!parsed) return rawYaml;
  const pair = parsed.map.items[index];
  if (!pair) return rawYaml;

  const current = fieldModelFromPair(pair);
  if (fieldValuesEqual(current, value)) return rawYaml;

  applyValueToPair(parsed.doc, pair, value, options?.kind);
  return serializeYamlDoc(parsed.doc, rawYaml);
}

export function renameFrontmatterFieldKey(
  rawYaml: string,
  index: number,
  nextKey: string,
): string {
  const parsed = parseEditableMap(rawYaml);
  if (!parsed) return rawYaml;
  const pair = parsed.map.items[index];
  if (!pair) return rawYaml;

  const currentKey = isScalar(pair.key)
    ? pair.key.value == null
      ? ''
      : String(pair.key.value)
    : null;
  if (currentKey === nextKey) return rawYaml;

  if (isScalar(pair.key)) {
    pair.key.value = nextKey;
    pair.key.source = undefined;
  } else {
    const next = parsed.doc.createNode(nextKey);
    copyNodeComments(pair.key, next);
    pair.key = next;
  }
  return serializeYamlDoc(parsed.doc, rawYaml);
}

function formatTodayIso(): string {
  const now = new Date();
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function valueForType(
  current: FrontmatterFieldModel,
  nextType: EditableFrontmatterKind,
): FrontmatterFieldValue {
  const value = current.value;
  switch (nextType) {
    case 'tags': {
      if (Array.isArray(value)) return value;
      if (typeof value === 'boolean') return [String(value)];
      if (typeof value === 'string') {
        return value
          .split(/[,\uFF0C]/)
          .map((item) => item.trim())
          .filter(Boolean);
      }
      return [];
    }
    case 'date': {
      if (typeof value === 'string') {
        if (current.type === 'date' || ISO_DATE_RE.test(value)) return value;
      }
      if (Array.isArray(value)) {
        const dateTag = value.find((item) => ISO_DATE_RE.test(item));
        if (dateTag) return dateTag;
      }
      return formatTodayIso();
    }
    case 'bool': {
      if (typeof value === 'boolean') return value;
      if (Array.isArray(value)) return value.length > 0;
      if (typeof value === 'string') {
        const normalized = value.trim().toLowerCase();
        if (['true', 'yes', '1', 'on'].includes(normalized)) return true;
        if (['false', 'no', '0', 'off', ''].includes(normalized)) return false;
        return true;
      }
      return false;
    }
    case 'text': {
      if (typeof value === 'string') return value;
      if (typeof value === 'boolean') return String(value);
      if (Array.isArray(value)) return value.join(', ');
      return '';
    }
  }
}

export function changeFrontmatterFieldType(
  rawYaml: string,
  index: number,
  nextType: EditableFrontmatterKind,
): string {
  if (!['text', 'tags', 'date', 'bool'].includes(nextType)) return rawYaml;
  const parsed = parseEditableMap(rawYaml);
  if (!parsed) return rawYaml;
  const pair = parsed.map.items[index];
  if (!pair) return rawYaml;

  const current = fieldModelFromPair(pair);
  // Never silently destroy nested/object/multiline data via a type conversion.
  if (current.type === 'complex' || current.type === nextType) return rawYaml;

  applyValueToPair(parsed.doc, pair, valueForType(current, nextType), nextType);
  return serializeYamlDoc(parsed.doc, rawYaml);
}

export function addFrontmatterField(
  rawYaml: string,
  key: string,
  value: FrontmatterFieldValue,
): string {
  const doc = parseDocument(rawYaml);
  if (doc.errors.length > 0) return rawYaml;

  let map: YAMLMap;
  if (doc.contents === null) {
    map = doc.createNode({}) as YAMLMap;
    (doc as unknown as { contents: YAMLMap | null }).contents = map;
  } else if (isMap(doc.contents)) {
    map = doc.contents;
  } else {
    return rawYaml;
  }

  const exists = map.items.some(
    (pair) => isScalar(pair.key) && String(pair.key.value ?? '') === key,
  );
  if (exists) return rawYaml;

  const pair = doc.createPair(key, value);
  if (isSeq(pair.value)) pair.value.flow = true;
  map.add(pair);
  return serializeYamlDoc(doc, rawYaml);
}

export function deleteFrontmatterField(rawYaml: string, index: number): string {
  const parsed = parseEditableMap(rawYaml);
  if (!parsed) return rawYaml;
  if (index < 0 || index >= parsed.map.items.length) return rawYaml;

  parsed.map.items.splice(index, 1);
  if (parsed.map.items.length === 0) {
    if (parsed.doc.comment && parsed.doc.comment.trim()) {
      const serialized = serializeYamlDoc(parsed.doc, rawYaml);
      const hashIndex = serialized.indexOf('#');
      return hashIndex >= 0 ? serialized.slice(hashIndex) : '';
    }
    return '';
  }
  return serializeYamlDoc(parsed.doc, rawYaml);
}
