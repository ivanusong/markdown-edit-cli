export type LineEnding = '\n' | '\r\n';

export interface DocumentFormat {
  /** Whether the source document started with a UTF-8 BOM (\uFEFF). */
  bom: boolean;
  lineEnding: LineEnding;
}

export interface FrontmatterParts extends DocumentFormat {
  hasFrontmatter: boolean;
  /** Raw YAML content between opening `---` and closing `---` (normalized to LF). */
  frontmatter: string;
  /** Markdown body after the closing `---` and its trailing blank lines (normalized to LF). */
  body: string;
  /** Exact separator between closing `---` and body, normalized to LF. */
  separator: string;
}

const FRONTMATTER_RE = /^---[ \t]*\n([\s\S]*?)\n---[ \t]*(\n[ \t]*\n|\n|$)/;
const EMPTY_FRONTMATTER_RE = /^---[ \t]*\n---[ \t]*(\n[ \t]*\n|\n|$)/;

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

export function splitFrontmatter(raw: string): FrontmatterParts {
  const bom = raw.startsWith('\uFEFF');
  const lineEnding = detectLineEnding(raw);
  const text = normalizeToLf(bom ? raw.slice(1) : raw);

  const emptyMatch = EMPTY_FRONTMATTER_RE.exec(text);
  if (emptyMatch) {
    return {
      hasFrontmatter: true,
      bom,
      frontmatter: '',
      body: text.slice(emptyMatch[0].length),
      separator: emptyMatch[1] ?? '',
      lineEnding,
    };
  }

  const match = FRONTMATTER_RE.exec(text);
  if (match) {
    return {
      hasFrontmatter: true,
      bom,
      frontmatter: match[1] ?? '',
      body: text.slice(match[0].length),
      separator: match[2] ?? '',
      lineEnding,
    };
  }

  return {
    hasFrontmatter: false,
    bom,
    frontmatter: '',
    body: text,
    separator: '\n\n',
    lineEnding,
  };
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
  if (frontmatter.length === 0) {
    return `---\n---${sep}${body}`;
  }
  return `---\n${frontmatter}\n---${sep}${body}`;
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
