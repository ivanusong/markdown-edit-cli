import { isChinese, text } from './i18n.ts';
import {
  defaultKeymap,
  history,
  historyKeymap,
  indentWithTab,
  redo,
  redoDepth,
  undo,
  undoDepth,
} from '@codemirror/commands';
import { markdown, markdownLanguage } from '@codemirror/lang-markdown';
import { yamlFrontmatter } from '@codemirror/lang-yaml';
import {
  HighlightStyle,
  foldGutter,
  foldKeymap,
  syntaxHighlighting,
  type LanguageDescription,
} from '@codemirror/language';
import { Compartment, EditorState, Transaction, type Extension } from '@codemirror/state';
import {
  EditorView,
  drawSelection,
  highlightActiveLine,
  highlightActiveLineGutter,
  keymap,
  lineNumbers,
  placeholder,
} from '@codemirror/view';
import { tags } from '@lezer/highlight';

export interface SourceSelectionSnapshot {
  anchor: number;
  head: number;
  scrollTop: number;
}

// Use CSS variables so light/dark theme switches apply immediately without recreating the editor.
const sourceHighlightStyle = HighlightStyle.define([
  {
    tag: [
      tags.heading,
      tags.heading1,
      tags.heading2,
      tags.heading3,
      tags.heading4,
      tags.heading5,
      tags.heading6,
    ],
    color: 'var(--cm-md-heading)',
    fontWeight: '700',
  },
  {
    tag: tags.list,
    color: 'var(--cm-md-list)',
  },
  {
    tag: tags.quote,
    color: 'var(--cm-md-quote)',
    fontStyle: 'italic',
  },
  {
    tag: tags.strong,
    color: 'var(--cm-md-strong)',
    fontWeight: '700',
  },
  {
    tag: tags.emphasis,
    color: 'var(--cm-md-emphasis)',
    fontStyle: 'italic',
  },
  {
    tag: tags.strikethrough,
    color: 'var(--cm-md-strike)',
    textDecoration: 'line-through',
  },
  {
    tag: tags.monospace,
    color: 'var(--cm-md-code)',
    fontFamily: 'var(--font-mono)',
  },
  {
    tag: tags.link,
    color: 'var(--cm-md-link)',
  },
  {
    tag: tags.url,
    color: 'var(--cm-md-url)',
    textDecoration: 'underline',
  },
  {
    tag: [tags.comment, tags.meta],
    color: 'var(--cm-md-meta)',
  },
  {
    tag: [
      tags.processingInstruction,
      tags.punctuation,
      tags.atom,
      tags.contentSeparator,
    ],
    color: 'var(--cm-md-marker)',
  },
  // YAML frontmatter tokens (eemeli/yaml dialect via @codemirror/lang-yaml)
  {
    tag: [tags.definition(tags.propertyName), tags.propertyName],
    color: 'var(--cm-yaml-key)',
  },
  {
    tag: [tags.string, tags.special(tags.string)],
    color: 'var(--cm-yaml-string)',
  },
  {
    tag: [tags.number, tags.integer, tags.float],
    color: 'var(--cm-yaml-number)',
  },
  {
    tag: tags.bool,
    color: 'var(--cm-yaml-bool)',
    fontWeight: '600',
  },
  {
    tag: tags.null,
    color: 'var(--cm-yaml-null)',
    fontStyle: 'italic',
  },
  {
    tag: [tags.keyword, tags.typeName],
    color: 'var(--cm-yaml-keyword)',
  },
  {
    tag: tags.lineComment,
    color: 'var(--cm-yaml-comment)',
    fontStyle: 'italic',
  },
  {
    tag: tags.labelName,
    color: 'var(--cm-yaml-anchor)',
  },
  {
    tag: [tags.separator, tags.squareBracket, tags.brace],
    color: 'var(--cm-md-marker)',
  },
  { tag: [tags.modifier, tags.namespace, tags.tagName], color: 'var(--cm-yaml-keyword)' },
  { tag: [tags.character, tags.attributeValue], color: 'var(--cm-yaml-string)' },
  { tag: [tags.regexp, tags.escape], color: 'var(--cm-yaml-anchor)' },
  { tag: tags.attributeName, color: 'var(--cm-yaml-key)' },
  { tag: [tags.function(tags.variableName), tags.macroName], color: 'var(--cm-md-heading)' },
  { tag: tags.operator, color: 'var(--cm-md-marker)' },
  { tag: tags.invalid, color: 'var(--status-error)' },
]);

const chinesePhrases: Record<string, string> = {
  'Fold line': '折叠',
  'Unfold line': '展开',
  'folded code': '已折叠代码',
  unfold: '展开',
  'Folded lines': '已折叠行',
  'Unfolded lines': '已展开行',
  to: '至',
};

const sourceEditorTheme = EditorView.theme({
  '&': {
    height: '100%',
    backgroundColor: 'transparent',
    color: 'var(--text-primary)',
    fontFamily: 'var(--font-mono)',
    fontSize: '13.5px',
  },
  '&.cm-focused': {
    outline: 'none',
  },
  '.cm-scroller': {
    fontFamily: 'var(--font-mono)',
    lineHeight: '1.65',
    overflow: 'auto',
  },
  '.cm-content': {
    padding: '16px 20px 72px 12px',
    caretColor: 'var(--text-primary)',
  },
  '.cm-gutters': {
    backgroundColor: 'var(--source-gutter-bg)',
    color: 'var(--text-muted)',
    borderRight: '1px solid var(--border-subtle)',
    fontFamily: 'var(--font-mono)',
    fontSize: '12px',
    userSelect: 'none',
  },
  '.cm-gutterElement': {
    padding: '0 10px 0 12px',
    minWidth: '38px',
  },
  '.cm-activeLine': {
    backgroundColor: 'var(--source-active-line)',
  },
  '.cm-activeLineGutter': {
    backgroundColor: 'var(--source-active-line)',
    color: 'var(--text-secondary)',
  },
  '.cm-cursor, .cm-dropCursor': {
    borderLeftColor: 'var(--text-primary)',
  },
  '&.cm-focused .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection':
    {
      backgroundColor: 'var(--source-selection-bg)',
    },
  '.cm-placeholder': {
    color: 'var(--text-muted)',
  },
});

function detectLineEnding(value: string): string {
  return value.match(/\r\n?|\n/)?.[0] ?? '\n';
}

export interface HistoryState {
  canUndo: boolean;
  canRedo: boolean;
}

export interface SourceEditorOptions {
  parent: HTMLElement;
  initialValue: string;
  lineWrapping: boolean;
  /** undefined keeps the original Markdown mode; null selects plain text. */
  language?: LanguageDescription | null;
  /** Called on user edits only; no document text is built, callers read getValue() when needed. */
  onUserChange: () => void;
  /** Called whenever undo/redo availability changes. */
  onHistoryChange?: (state: HistoryState) => void;
}

export class SourceEditorController {
  private readonly view: EditorView;
  private readonly wrapCompartment = new Compartment();
  private readonly languageCompartment = new Compartment();
  private readonly historyCompartment = new Compartment();
  private readonly onUserChange: () => void;
  private readonly onHistoryChange?: (state: HistoryState) => void;
  private lastHistoryState: HistoryState = { canUndo: false, canRedo: false };
  private suppressChange = false;
  private lineEnding: string;
  private languageRequestId = 0;
  private destroyed = false;

  constructor(options: SourceEditorOptions) {
    this.onUserChange = options.onUserChange;
    this.onHistoryChange = options.onHistoryChange;
    this.lineEnding = detectLineEnding(options.initialValue);
    const useMarkdown = options.language === undefined;

    const state = EditorState.create({
      // CodeMirror stores lines internally without terminators; getValue() restores
      // the source file's line ending.
      doc: options.initialValue,
      extensions: [
        EditorView.contentAttributes.of({ 'aria-label': useMarkdown ? text.sourceTitle : text.fileSource }),
        EditorState.phrases.of(isChinese ? chinesePhrases : {}),
        EditorState.allowMultipleSelections.of(true),
        drawSelection(),
        lineNumbers(),
        foldGutter(),
        highlightActiveLine(),
        highlightActiveLineGutter(),
        this.historyCompartment.of(history()),
        keymap.of([indentWithTab, ...defaultKeymap, ...historyKeymap, ...foldKeymap]),
        this.languageCompartment.of(useMarkdown
          ? yamlFrontmatter({ content: markdown({ base: markdownLanguage }) })
          : []),
        syntaxHighlighting(sourceHighlightStyle),
        useMarkdown ? placeholder(text.sourcePlaceholder) : [],
        this.wrapCompartment.of(options.lineWrapping ? EditorView.lineWrapping : []),
        sourceEditorTheme,
        EditorView.updateListener.of((update) => {
          this.notifyHistoryChange();
          if (!update.docChanged || this.suppressChange) return;
          this.onUserChange();
        }),
      ],
    });

    this.view = new EditorView({
      state,
      parent: options.parent,
    });

    if (options.language) {
      void this.setLanguage(options.language);
    }
  }

  async setLanguage(language: LanguageDescription | null): Promise<void> {
    const requestId = ++this.languageRequestId;
    let extension: Extension = [];
    if (language) {
      try {
        extension = await language.load();
      } catch (error) {
        console.warn('Could not load language', language.name, error);
      }
    }
    if (this.destroyed || requestId !== this.languageRequestId) return;
    this.view.dispatch({ effects: this.languageCompartment.reconfigure(extension) });
  }

  getValue(): string {
    return this.view.state.doc.sliceString(0, undefined, this.lineEnding);
  }

  setValue(text: string): void {
    if (text === this.getValue()) return;
    this.lineEnding = detectLineEnding(text);
    this.suppressChange = true;
    try {
      // Reset history when replacing the whole document (mode switch or external reload)
      // so old source-mode entries cannot revert changes made elsewhere.
      this.view.dispatch({
        changes: { from: 0, to: this.view.state.doc.length, insert: text },
        annotations: Transaction.addToHistory.of(false),
        effects: this.historyCompartment.reconfigure([]),
      });
      this.view.dispatch({
        effects: this.historyCompartment.reconfigure(history()),
      });
    } finally {
      this.suppressChange = false;
    }
    this.notifyHistoryChange();
  }

  getHistoryState(): HistoryState {
    return {
      canUndo: undoDepth(this.view.state) > 0,
      canRedo: redoDepth(this.view.state) > 0,
    };
  }

  undo(): boolean {
    return undo(this.view);
  }

  redo(): boolean {
    return redo(this.view);
  }

  private notifyHistoryChange(): void {
    const next = this.getHistoryState();
    if (
      next.canUndo === this.lastHistoryState.canUndo &&
      next.canRedo === this.lastHistoryState.canRedo
    ) {
      return;
    }
    this.lastHistoryState = next;
    this.onHistoryChange?.(next);
  }

  setLineWrapping(enabled: boolean): void {
    this.view.dispatch({
      effects: this.wrapCompartment.reconfigure(enabled ? EditorView.lineWrapping : []),
    });
  }

  hasFocus(): boolean {
    return this.view.hasFocus;
  }

  getSelectionSnapshot(): SourceSelectionSnapshot {
    const selection = this.view.state.selection.main;
    return {
      anchor: selection.anchor,
      head: selection.head,
      scrollTop: this.view.scrollDOM.scrollTop,
    };
  }

  restoreSelectionSnapshot(snapshot: SourceSelectionSnapshot): void {
    const max = this.view.state.doc.length;
    this.view.dispatch({
      selection: {
        anchor: Math.min(snapshot.anchor, max),
        head: Math.min(snapshot.head, max),
      },
      scrollIntoView: false,
    });
    this.view.scrollDOM.scrollTop = snapshot.scrollTop;
  }

  focus(): void {
    this.view.requestMeasure();
    this.view.focus();
  }

  scrollToLine(line: number): void {
    const clamped = Math.max(1, Math.min(line, this.view.state.doc.lines));
    const lineInfo = this.view.state.doc.line(clamped);
    this.view.dispatch({
      effects: EditorView.scrollIntoView(lineInfo.from, { y: 'center' }),
    });
  }

  destroy(): void {
    this.destroyed = true;
    this.view.destroy();
  }
}
