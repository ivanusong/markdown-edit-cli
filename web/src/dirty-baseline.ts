import {
  joinFrontmatterCanonical,
  splitFrontmatter,
  type FrontmatterParts,
} from './frontmatter.ts';

/** Minimal structural-equality contract satisfied by ProseMirror's Node. */
export interface ComparableDoc {
  eq(other: this): boolean;
}

export interface SaveBaseline<TDoc extends ComparableDoc = ComparableDoc> {
  content: string;
  doc: TDoc | null;
  fmState: FrontmatterParts | null;
}

// Check the editor before serializing: untouched Markdown may serialize differently.
export function captureChanges<T extends { content: string }>(
  editor: { isUnchanged(saved: string): boolean; captureSaveBaseline(): T },
  saved: string,
  version: string,
  manual: boolean,
): T | null {
  const creating = manual && version === 'missing';
  if (!creating && editor.isUnchanged(saved)) return null;
  const baseline = editor.captureSaveBaseline();
  return !creating && baseline.content === saved ? null : baseline;
}

function frontmatterMetaEqual(a: FrontmatterParts, b: FrontmatterParts): boolean {
  return (
    a.hasFrontmatter === b.hasFrontmatter &&
    a.frontmatter === b.frontmatter &&
    a.separator === b.separator &&
    a.closingDelimiter === b.closingDelimiter &&
    a.bom === b.bom &&
    a.lineEnding === b.lineEnding
  );
}

/**
 * Tracks the clean (last-saved) baseline for a dual-mode Markdown editor.
 *
 * Markdown parse → serialize is not lossless (list markers, table padding,
 * trailing newlines, escapes), so comparing serialized WYSIWYG output against
 * raw disk bytes falsely reports dirty after editing and reverting. Comparing
 * the ProseMirror doc against the clean doc snapshot avoids both false dirty
 * states and full-document serialization on every debounced dirty check.
 */
export class MarkdownDirtyTracker<TDoc extends ComparableDoc> {
  private savedRawContent: string;
  private cleanDoc: TDoc | null = null;
  private cleanFmState: FrontmatterParts | null = null;

  constructor(initialContent: string) {
    this.savedRawContent = initialContent;
  }

  /** Record the clean baseline for the current WYSIWYG document (after mount or external reload). */
  setWysiwygBaseline(rawContent: string, doc: TDoc, fmState: FrontmatterParts): void {
    this.savedRawContent = rawContent;
    this.cleanDoc = doc;
    this.cleanFmState = { ...fmState };
  }

  /** Record external content applied while in source mode (WYSIWYG doc is not updated yet). */
  setSourceBaseline(rawContent: string): void {
    this.savedRawContent = rawContent;
    this.cleanDoc = null;
    this.cleanFmState = null;
  }

  /** Commit a baseline that was captured right before an async save request started. */
  commitSaved(baseline: SaveBaseline<TDoc>): void {
    this.savedRawContent = baseline.content;
    if (baseline.doc && baseline.fmState) {
      this.cleanDoc = baseline.doc;
      this.cleanFmState = { ...baseline.fmState };
    } else {
      this.cleanDoc = null;
      this.cleanFmState = null;
    }
  }

  /**
   * Update the saved raw content when a save completes without a captured snapshot
   * (e.g. recreating a deleted untouched file, or external disk content matching current text).
   */
  markSavedRaw(rawContent: string, currentWysiwyg?: { doc: TDoc; fmState: FrontmatterParts }): void {
    this.savedRawContent = rawContent;
    if (currentWysiwyg) {
      this.cleanDoc = currentWysiwyg.doc;
      this.cleanFmState = { ...currentWysiwyg.fmState };
    }
  }

  /** Check whether source mode content matches the last saved raw content. */
  isSourceUnchanged(currentContent: string): boolean {
    return currentContent === this.savedRawContent;
  }

  /** Check whether the WYSIWYG editor matches the last saved state. */
  isWysiwygUnchanged(
    currentDoc: TDoc | null,
    currentFmState: FrontmatterParts,
    savedContent: string,
    getSerializedContent: () => string,
  ): boolean {
    if (
      savedContent === this.savedRawContent &&
      this.cleanDoc !== null &&
      this.cleanFmState !== null &&
      currentDoc !== null
    ) {
      return frontmatterMetaEqual(currentFmState, this.cleanFmState) && currentDoc.eq(this.cleanDoc);
    }
    return getSerializedContent() === savedContent;
  }

  /**
   * Decide what canonical LF text to load into CodeMirror when switching WYSIWYG → source.
   * When the document has no net changes, preserve the raw disk text instead of Milkdown's
   * normalized serialization so merely viewing source does not reformat the file.
   */
  getSourceTextForSwitch(
    currentDoc: TDoc | null,
    currentFmState: FrontmatterParts,
    getBodyMarkdown: () => string,
  ): string {
    if (
      this.cleanDoc !== null &&
      this.cleanFmState !== null &&
      currentDoc !== null &&
      frontmatterMetaEqual(currentFmState, this.cleanFmState) &&
      currentDoc.eq(this.cleanDoc)
    ) {
      const savedParts = splitFrontmatter(this.savedRawContent);
      return joinFrontmatterCanonical(savedParts, savedParts.body);
    }
    return joinFrontmatterCanonical(currentFmState, getBodyMarkdown());
  }

  /**
   * Update the WYSIWYG baseline after switching source → WYSIWYG.
   * If source had unsaved edits (even formatting-only edits that parse to the same doc),
   * clear cleanDoc so dirty detection falls back to text comparison until the next save.
   */
  onSwitchToWysiwyg(sourceWasUnchanged: boolean, doc: TDoc | null, fmState: FrontmatterParts): void {
    if (sourceWasUnchanged && doc !== null) {
      this.cleanDoc = doc;
      this.cleanFmState = { ...fmState };
    } else {
      this.cleanDoc = null;
      this.cleanFmState = null;
    }
  }
}
