export interface FrontmatterParts {
  hasFrontmatter: boolean;
  /** Raw YAML content between opening `---` and closing `---` (without delimiter lines). */
  frontmatter: string;
  /** Markdown body after the closing `---` and its trailing blank lines. */
  body: string;
  /** Exact separator between closing `---` and body (e.g. `\n\n` or `\n`), preserved losslessly. */
  separator: string;
  /** Detected line ending (`\n` or `\r\n`). */
  lineEnding: string;
}

const FRONTMATTER_RE = /^\uFEFF?---[ \t]*(\r?\n)([\s\S]*?)\r?\n---[ \t]*(\r?\n[ \t]*\r?\n|\r?\n|$)/;
const EMPTY_FRONTMATTER_RE = /^\uFEFF?---[ \t]*(\r?\n)---[ \t]*(\r?\n[ \t]*\r?\n|\r?\n|$)/;

export function splitFrontmatter(raw: string): FrontmatterParts {
  const emptyMatch = EMPTY_FRONTMATTER_RE.exec(raw);
  if (emptyMatch) {
    const lineEnding = emptyMatch[1] ?? '\n';
    const separator = emptyMatch[2] ?? '';
    return {
      hasFrontmatter: true,
      frontmatter: '',
      body: raw.slice(emptyMatch[0].length),
      separator,
      lineEnding,
    };
  }

  const match = FRONTMATTER_RE.exec(raw);
  if (match) {
    const lineEnding = match[1] ?? '\n';
    const frontmatter = match[2] ?? '';
    const separator = match[3] ?? '';
    return {
      hasFrontmatter: true,
      frontmatter,
      body: raw.slice(match[0].length),
      separator,
      lineEnding,
    };
  }

  return {
    hasFrontmatter: false,
    frontmatter: '',
    body: raw,
    separator: '\n\n',
    lineEnding: '\n',
  };
}

export function joinFrontmatter(parts: FrontmatterParts, nextBody: string): string {
  if (!parts.hasFrontmatter) {
    return nextBody;
  }

  const eol = parts.lineEnding || '\n';
  const sep = parts.separator || (nextBody.length > 0 ? `${eol}${eol}` : eol);
  if (parts.frontmatter.length === 0) {
    return `---${eol}---${sep}${nextBody}`;
  }
  return `---${eol}${parts.frontmatter}${eol}---${sep}${nextBody}`;
}
