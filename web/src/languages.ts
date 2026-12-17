import { LanguageDescription } from '@codemirror/language';
import { languages } from '@codemirror/language-data';

export { languages };

export function isMarkdown(filename: string): boolean {
  return /\.(md|markdown|mkd|mkdn|mdown|mdwn|mdtxt|mdtext|markdn)$/i.test(filename);
}

export function detectLanguage(filename: string): LanguageDescription | null {
  // Keep JSX in MDX out of the Markdown serializer.
  const name = isMarkdown(filename) ? 'file.md' : filename
    .replace(/\.mdx$/i, '.md')
    .replace(/\.jsonc$/i, '.json')
    .replace(/\.fish$/i, '.sh');
  return LanguageDescription.matchFilename(languages, name)
    ?? LanguageDescription.matchFilename(languages, name.toLowerCase());
}
