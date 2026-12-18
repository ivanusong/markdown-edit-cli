import { configureHeadingBackspace } from './heading-backspace.ts';
import { installOutline } from './outline.ts';
import { installCodeBlockCopy } from './code-block-copy.ts';
import { isTouchDevice, loadWrapPreference, saveWrapPreference } from './editor-preferences.ts';
import { Crepe } from '@milkdown/crepe';
import { setCodeMirrorTheme } from '@milkdown/crepe/feature/code-mirror';
import { oneDark } from '@codemirror/theme-one-dark';
import type { ThemeMode } from './theme.ts';
import { editorViewCtx } from '@milkdown/kit/core';
import { redo, redoDepth, undo, undoDepth } from '@milkdown/kit/prose/history';
import type { Node as ProseMirrorNode } from '@milkdown/kit/prose/model';
import { MarkdownDirtyTracker, type SaveBaseline } from './dirty-baseline.ts';
import { isChinese, text } from './i18n.ts';
import { zhCrepeFeatures } from './crepe-i18n.ts';
import { upload, uploadConfig, type Uploader } from '@milkdown/plugin-upload';
import { resolveAssetUrl, uploadFile, uploadImage } from './api.ts';
import {
  applyDocumentFormat,
  countFrontmatterLines,
  joinFrontmatter,
  joinFrontmatterCanonical,
  splitFrontmatter,
  withDocumentFormat,
  type FrontmatterParts,
} from './frontmatter.ts';
import { FrontmatterPanel } from './frontmatter-panel.ts';
import type { HistoryState, SourceEditorController } from './source-editor.ts';

export type EditorMode = 'wysiwyg' | 'source';

const IMAGE_EXT_RE = /\.(png|jpe?g|gif|webp|svg|bmp|avif|ico)$/i;

function isImageFile(file: File): boolean {
  return file.type.startsWith('image/') || IMAGE_EXT_RE.test(file.name);
}

const attachmentUploader: Uploader = async (files, schema) => {
  const validFiles: File[] = [];
  for (let i = 0; i < files.length; i += 1) {
    const file = files.item(i);
    if (file) {
      validFiles.push(file);
    }
  }
  if (validFiles.length === 0) return [];

  const results = await Promise.allSettled(
    validFiles.map(async (file) => ({
      file,
      res: await uploadFile(file),
    })),
  );

  const nodes: ReturnType<typeof schema.text>[] = [];
  for (const outcome of results) {
    if (outcome.status !== 'fulfilled') {
      console.error('Failed to upload attachment:', outcome.reason);
      continue;
    }
    const { file, res } = outcome.value;
    const label = res.filename || file.name || res.url;
    let node: ReturnType<typeof schema.text> | null = null;

    const imageBlock = schema.nodes['image-block'];
    if (isImageFile(file) && imageBlock) {
      node = imageBlock.createAndFill({
        src: res.url,
        caption: '',
        ratio: 1,
      });
    } else if (isImageFile(file) && schema.nodes.image) {
      node = schema.nodes.image.createAndFill({
        src: res.url,
        alt: label,
      });
    } else if (schema.marks.link) {
      const linkMark = schema.marks.link.create({ href: res.url });
      node = schema.text(label, [linkMark]);
    } else {
      node = schema.text(`[${label}](${res.url})`);
    }

    if (node) {
      const prev = nodes[nodes.length - 1];
      if (prev && prev.isInline && node.isInline) {
        nodes.push(schema.text(' '));
      }
      nodes.push(node);
    }
  }

  return nodes;
};

export interface EditorControllerOptions {
  wysiwygHost: HTMLElement;
  frontmatterHost: HTMLElement;
  crepeRoot: HTMLElement;
  sourceHost: HTMLElement;
  sourceEditorHost: HTMLElement;
  initialContent: string;
  /** Called on user edits only; no content is serialized, callers read getContent() when needed. */
  onUserChange: () => void;
  /** Called whenever undo/redo availability changes for the active editor mode. */
  onHistoryChange?: (state: HistoryState) => void;
}

export class MarkdownEditorController {
  private crepe: Crepe;
  private sourceEditor: SourceEditorController | null = null;
  private sourceEditorPromise: Promise<SourceEditorController> | null = null;
  private sourceLineWrapping: boolean;
  private mode: EditorMode = 'wysiwyg';
  private mounted = false;
  private suppressExternal = false;
  private lastUserEditAt = 0;
  private lastHistoryState: HistoryState = { canUndo: false, canRedo: false };
  private fmState: FrontmatterParts;
  /** Serialized body cache; any doc change invalidates it, so frontmatter-only edits stay cheap. */
  private bodyMarkdownCache: string | null = null;
  private readonly initialContent: string;
  private readonly dirtyTracker: MarkdownDirtyTracker<ProseMirrorNode>;
  private readonly wysiwygHost: HTMLElement;
  private readonly sourceHost: HTMLElement;
  private readonly sourceEditorHost: HTMLElement;
  private readonly onUserChange: () => void;
  private readonly onHistoryChange?: (state: HistoryState) => void;
  private readonly frontmatterPanel: FrontmatterPanel;
  private readonly handlePointerDown: (event: PointerEvent) => void;
  private readonly handleSelectionEnd: () => void;
  private readonly handleLinkClick: (event: MouseEvent) => void;
  private readonly handleWysiwygKeyDown: (event: KeyboardEvent) => void;
  private outline?: ReturnType<typeof installOutline>;
  private readonly disposeCodeBlockCopy: () => void;

  constructor(options: EditorControllerOptions) {
    this.wysiwygHost = options.wysiwygHost;
    this.sourceHost = options.sourceHost;
    this.sourceEditorHost = options.sourceEditorHost;
    this.onUserChange = () => {
      this.lastUserEditAt = Date.now();
      options.onUserChange();
    };
    this.onHistoryChange = options.onHistoryChange;
    this.sourceLineWrapping = loadWrapPreference();
    this.initialContent = options.initialContent;
    this.dirtyTracker = new MarkdownDirtyTracker<ProseMirrorNode>(options.initialContent);

    this.fmState = splitFrontmatter(options.initialContent);
    this.frontmatterPanel = new FrontmatterPanel({
      host: options.frontmatterHost,
      parts: this.fmState,
      onChange: (rawYaml) => {
        this.fmState = { ...this.fmState, frontmatter: rawYaml };
        this.onUserChange();
      },
      onBodyFocus: () => {
        this.focusBodyStart();
      },
    });
    this.wysiwygHost.classList.toggle('has-frontmatter', this.fmState.hasFrontmatter);

    this.crepe = new Crepe({
      root: options.crepeRoot,
      defaultValue: this.fmState.body,
      featureConfigs: {
        ...(isChinese && zhCrepeFeatures),
        [Crepe.Feature.Cursor]: { virtual: !isTouchDevice() },
        [Crepe.Feature.Placeholder]: {
          text: text.placeholder,
        },
        [Crepe.Feature.ImageBlock]: {
          ...(isChinese && zhCrepeFeatures[Crepe.Feature.ImageBlock]),
          proxyDomURL: (url) => resolveAssetUrl(url),
          onUpload: (file) => uploadImage(file),
          inlineOnUpload: (file) => uploadImage(file),
          blockOnUpload: (file) => uploadImage(file),
        },
      },
    });

    this.crepe.editor
      .config(configureHeadingBackspace)
      .config((ctx) => {
        ctx.update(uploadConfig.key, (prev) => ({
          ...prev,
          uploader: attachmentUploader,
        }));
      })
      .use(upload);

    this.crepe.on((listener) => {
      // Mark edits before a mode switch or socket update can race the debounced listener.
      listener.stateUpdated((_ctx, state, prev) => {
        if (state.doc !== prev.doc) {
          this.bodyMarkdownCache = null;
          this.outline?.update();
        }
        if (this.mode === 'wysiwyg') {
          this.emitHistoryState({
            canUndo: undoDepth(state) > 0,
            canRedo: redoDepth(state) > 0,
          });
        }
        if (this.suppressExternal || this.mode !== 'wysiwyg' || state.doc === prev.doc) return;
        this.onUserChange();
      });
    });

    // Defer floating toolbar visibility while dragging a text selection
    this.handlePointerDown = (event: PointerEvent) => {
      if (event.button !== 0) return;
      const target = event.target as HTMLElement | null;
      if (target?.closest('.milkdown-toolbar')) return;
      this.wysiwygHost.classList.add('is-selecting');
    };
    this.handleSelectionEnd = () => {
      this.wysiwygHost.classList.remove('is-selecting');
    };
    // Rewrite clicks on relative local attachment links (in Milkdown's link tooltip
    // or Cmd/Ctrl+Click in editor) to `/api/assets/<path>` without mutating Markdown.
    this.handleLinkClick = (event: MouseEvent) => {
      const target = event.target as HTMLElement | null;
      const anchor = target?.closest('a[href]') as HTMLAnchorElement | null;
      if (!anchor) return;

      const isTooltipLink = anchor.classList.contains('link-display');
      const isModifierClick = event.metaKey || event.ctrlKey;
      if (!isTooltipLink && !isModifierClick) return;

      const rawHref = anchor.getAttribute('href')?.trim();
      if (!rawHref) return;

      const resolved = resolveAssetUrl(rawHref);
      if (resolved !== rawHref || isModifierClick) {
        event.preventDefault();
        event.stopPropagation();
        window.open(resolved, '_blank', 'noopener,noreferrer');
      }
    };
    // Only steal ArrowUp at the very start of the body when the properties table is open.
    this.handleWysiwygKeyDown = (event: KeyboardEvent) => {
      if (this.mode !== 'wysiwyg' || event.key !== 'ArrowUp') return;
      if (event.isComposing || event.keyCode === 229) return;
      if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      const prose = this.wysiwygHost.querySelector<HTMLElement>('.ProseMirror');
      if (!prose) return;
      const target = event.target as Node | null;
      if (!target || !prose.contains(target)) return;
      let firstBlock: HTMLElement | null = null;
      for (const child of Array.from(prose.children)) {
        if (
          child instanceof HTMLElement &&
          !child.classList.contains('prosemirror-virtual-cursor')
        ) {
          firstBlock = child;
          break;
        }
      }
      if (!firstBlock) return;
      const selection = window.getSelection();
      if (!selection || !selection.isCollapsed || selection.rangeCount === 0) return;
      const range = selection.getRangeAt(0);
      if (!firstBlock.contains(range.startContainer) && range.startContainer !== firstBlock) {
        return;
      }
      // Allow ArrowUp from anywhere on the first visual line of the first block.
      const caretRect = range.getBoundingClientRect();
      const firstRect = firstBlock.getBoundingClientRect();
      const lineHeight = parseFloat(window.getComputedStyle(firstBlock).lineHeight) || 26;
      const isOnFirstVisualLine =
        caretRect.height === 0 || caretRect.top - firstRect.top < lineHeight * 0.75;
      if (!isOnFirstVisualLine) return;
      if (this.frontmatterPanel.focusLastField()) {
        event.preventDefault();
        event.stopPropagation();
      }
    };
    window.addEventListener('click', this.dismissLanguagePicker, true);
    this.disposeCodeBlockCopy = installCodeBlockCopy(this.wysiwygHost);
    this.wysiwygHost.addEventListener('click', this.handleLinkClick);
    this.wysiwygHost.addEventListener('keydown', this.handleWysiwygKeyDown, true);

    this.wysiwygHost.addEventListener('pointerdown', this.handlePointerDown);
    window.addEventListener('pointerup', this.handleSelectionEnd);
    window.addEventListener('pointercancel', this.handleSelectionEnd);
    window.addEventListener('blur', this.handleSelectionEnd);
  }

  setCodeTheme(theme: ThemeMode) {
    // Crepe defaults to One Dark. An empty extension restores CodeMirror's light highlighting.
    this.crepe.editor.action(setCodeMirrorTheme(theme === 'dark' ? oneDark : []));
  }

  // Milkdown stops language button clicks before other pickers' window listeners run.
  private readonly dismissLanguagePicker = (event: MouseEvent) => {
    const button = this.wysiwygHost.querySelector<HTMLButtonElement>(
      '.milkdown-code-block .language-button[data-expanded="true"]',
    );
    if (!button || !(event.target instanceof Node)) return;
    if (button.contains(event.target) || button.nextElementSibling?.contains(event.target)) return;
    button.click();
  };

  async mount(): Promise<void> {
    await this.crepe.create();
    this.mounted = true;
    this.outline = this.crepe.editor.action(ctx => installOutline(this.wysiwygHost, ctx.get(editorViewCtx)));
    const initialDoc = this.getCurrentWysiwygDoc();
    if (initialDoc) {
      this.dirtyTracker.setWysiwygBaseline(this.initialContent, initialDoc, this.fmState);
    }
    this.emitHistoryState(this.getHistoryState());
    // Warm the serialization cache while idle so the first frontmatter edit's
    // dirty check doesn't block on serializing the whole document.
    const warm = () => {
      if (this.mounted) this.getBodyMarkdown();
    };
    if (typeof window.requestIdleCallback === 'function') window.requestIdleCallback(warm);
    else window.setTimeout(warm, 1000);
  }

  getHistoryState(): HistoryState {
    if (this.mode === 'source') {
      return this.sourceEditor?.getHistoryState() ?? { canUndo: false, canRedo: false };
    }
    if (!this.mounted) {
      return { canUndo: false, canRedo: false };
    }
    return this.crepe.editor.action((ctx) => {
      const view = ctx.get(editorViewCtx);
      return {
        canUndo: undoDepth(view.state) > 0,
        canRedo: redoDepth(view.state) > 0,
      };
    });
  }

  undo(): boolean {
    if (this.mode === 'source') {
      return this.sourceEditor?.undo() ?? false;
    }
    if (!this.mounted) return false;
    return this.crepe.editor.action((ctx) => {
      const view = ctx.get(editorViewCtx);
      return undo(view.state, view.dispatch);
    });
  }

  redo(): boolean {
    if (this.mode === 'source') {
      return this.sourceEditor?.redo() ?? false;
    }
    if (!this.mounted) return false;
    return this.crepe.editor.action((ctx) => {
      const view = ctx.get(editorViewCtx);
      return redo(view.state, view.dispatch);
    });
  }

  private emitHistoryState(next: HistoryState): void {
    if (
      next.canUndo === this.lastHistoryState.canUndo &&
      next.canRedo === this.lastHistoryState.canRedo
    ) {
      return;
    }
    this.lastHistoryState = next;
    this.onHistoryChange?.(next);
  }

  getMode(): EditorMode {
    return this.mode;
  }

  isSourceLineWrapping(): boolean {
    return this.sourceLineWrapping;
  }

  setSourceLineWrapping(enabled: boolean): void {
    this.sourceLineWrapping = enabled;
    saveWrapPreference(enabled);
    this.sourceEditor?.setLineWrapping(enabled);
  }

  private ensureSourceEditor(): Promise<SourceEditorController> {
    if (this.sourceEditor) return Promise.resolve(this.sourceEditor);
    if (!this.sourceEditorPromise) {
      this.sourceEditorPromise = import('./source-editor.ts')
        .then(({ SourceEditorController }) => {
          const instance = new SourceEditorController({
            parent: this.sourceEditorHost,
            initialValue: '',
            lineWrapping: this.sourceLineWrapping,
            onUserChange: () => {
              if (this.suppressExternal || this.mode !== 'source') return;
              this.onUserChange();
            },
            onHistoryChange: (state) => {
              if (this.mode !== 'source') return;
              this.emitHistoryState(state);
            },
          });
          this.sourceEditor = instance;
          return instance;
        })
        .catch((err) => {
          this.sourceEditorPromise = null;
          throw err;
        });
    }
    return this.sourceEditorPromise;
  }

  private syncFrontmatterPanel(): void {
    this.wysiwygHost.classList.toggle('has-frontmatter', this.fmState.hasFrontmatter);
    this.frontmatterPanel.setFrontmatter(this.fmState);
  }

  private focusBodyStart(): void {
    const prose = this.wysiwygHost.querySelector<HTMLElement>('.ProseMirror');
    if (!prose) return;
    prose.focus({ preventScroll: true });
    const selection = window.getSelection();
    if (!selection) return;
    let firstBlock: HTMLElement | null = null;
    for (const child of Array.from(prose.children)) {
      if (
        child instanceof HTMLElement &&
        !child.classList.contains('prosemirror-virtual-cursor')
      ) {
        firstBlock = child;
        break;
      }
    }
    const target = firstBlock ?? prose;
    const range = document.createRange();
    range.selectNodeContents(target);
    range.collapse(true);
    selection.removeAllRanges();
    selection.addRange(range);
    target.scrollIntoView({ block: 'nearest' });
  }

  private switchToWysiwygSync(): void {
    if (!this.sourceEditor) return;
    const sourceWasUnchanged = this.dirtyTracker.isSourceUnchanged(this.getContent());
    const sourceValue = this.sourceEditor.getValue();
    this.fmState = withDocumentFormat(splitFrontmatter(sourceValue), this.fmState);
    this.suppressExternal = true;
    try {
      this.crepe.setMarkdown(this.fmState.body, {
        addToHistory: false,
        origin: 'mode-switch',
      });
    } finally {
      this.suppressExternal = false;
    }
    this.dirtyTracker.onSwitchToWysiwyg(
      sourceWasUnchanged,
      this.getCurrentWysiwygDoc(),
      this.fmState,
    );
    this.sourceHost.hidden = true;
    this.wysiwygHost.hidden = false;
    this.mode = 'wysiwyg';
    this.syncFrontmatterPanel();
    this.emitHistoryState(this.getHistoryState());
  }

  /**
   * Printing needs the rendered WYSIWYG view: source mode uses CodeMirror's viewport
   * rendering, which only has visible lines in the DOM. Keeps logical mode in `'source'`
   * so saves and external updates continue reading/writing the source editor untouched.
   */
  prepareForPrint(): (() => void) | null {
    if (this.mode !== 'source' || !this.sourceEditor) return null;
    const sourceEditor = this.sourceEditor;
    const selectionSnapshot = sourceEditor.getSelectionSnapshot();
    const hadFocus = sourceEditor.hasFocus();
    const parts = splitFrontmatter(sourceEditor.getValue());

    this.suppressExternal = true;
    try {
      this.crepe.setMarkdown(parts.body, {
        addToHistory: false,
        origin: 'print',
      });
    } finally {
      this.suppressExternal = false;
    }

    this.sourceHost.hidden = true;
    this.wysiwygHost.hidden = false;

    return () => {
      if (this.mode !== 'source') return;
      this.wysiwygHost.hidden = true;
      this.sourceHost.hidden = false;
      sourceEditor.restoreSelectionSnapshot(selectionSnapshot);
      if (hadFocus) {
        sourceEditor.focus();
      }
    };
  }

  getContent(): string {
    return this.mode === 'source' && this.sourceEditor
      ? applyDocumentFormat(this.sourceEditor.getValue(), this.fmState)
      : joinFrontmatter(this.fmState, this.getBodyMarkdown());
  }

  private getCurrentWysiwygDoc(): ProseMirrorNode | null {
    if (!this.mounted) return null;
    return this.crepe.editor.action((ctx) => ctx.get(editorViewCtx).state.doc);
  }

  isUnchanged(savedContent: string): boolean {
    if (this.mode === 'source' && this.sourceEditor) {
      return this.getContent() === savedContent;
    }
    return this.dirtyTracker.isWysiwygUnchanged(
      this.getCurrentWysiwygDoc(),
      this.fmState,
      savedContent,
      () => this.getContent(),
    );
  }

  captureSaveBaseline(): SaveBaseline<ProseMirrorNode> {
    if (this.mode === 'source' && this.sourceEditor) {
      return { content: this.getContent(), doc: null, fmState: null };
    }
    const doc = this.getCurrentWysiwygDoc();
    const fmState = { ...this.fmState };
    return { content: this.getContent(), doc, fmState };
  }

  commitSaveBaseline(baseline: SaveBaseline<ProseMirrorNode>): void {
    this.dirtyTracker.commitSaved(baseline);
  }

  markSaved(content: string): void {
    if (this.mode === 'wysiwyg') {
      const doc = this.getCurrentWysiwygDoc();
      if (doc) {
        this.dirtyTracker.markSavedRaw(content, { doc, fmState: this.fmState });
        return;
      }
    }
    this.dirtyTracker.markSavedRaw(content);
  }

  /** Full-body serialization blocks the UI on large docs; reuse it while the doc is unchanged. */
  private getBodyMarkdown(): string {
    return (this.bodyMarkdownCache ??= this.crepe.getMarkdown());
  }

  async setMode(nextMode: EditorMode): Promise<void> {
    if (nextMode === this.mode) return;

    if (nextMode === 'source') {
      const sourceEditor = await this.ensureSourceEditor();
      const fullContent = this.dirtyTracker.getSourceTextForSwitch(
        this.getCurrentWysiwygDoc(),
        this.fmState,
        () => this.getBodyMarkdown(),
      );
      sourceEditor.setValue(fullContent);
      this.frontmatterPanel.dismissTransient();
      this.wysiwygHost.hidden = true;
      this.sourceHost.hidden = false;
      this.mode = 'source';
      this.emitHistoryState(sourceEditor.getHistoryState());
      // Avoid forcing software keyboard / iOS zoom on touch devices when toggling view mode
      if (!isTouchDevice()) {
        sourceEditor.focus();
      }
      return;
    }

    this.switchToWysiwygSync();
  }

  /**
   * Apply content coming from disk/WebSocket without marking dirty or firing save callbacks.
   */
  applyExternalContent(content: string): void {
    const parts = splitFrontmatter(content);
    if (this.mode === 'source' && this.sourceEditor) {
      this.fmState = parts;
      this.sourceEditor.setValue(joinFrontmatterCanonical(parts, parts.body));
      this.dirtyTracker.setSourceBaseline(content);
      this.syncFrontmatterPanel();
      return;
    }
    this.fmState = parts;
    this.suppressExternal = true;
    try {
      this.crepe.setMarkdown(this.fmState.body, {
        addToHistory: false,
        origin: 'external',
      });
    } finally {
      this.suppressExternal = false;
    }
    const doc = this.getCurrentWysiwygDoc();
    if (doc) {
      this.dirtyTracker.setWysiwygBaseline(content, doc, this.fmState);
    }
    this.syncFrontmatterPanel();
    this.emitHistoryState(this.getHistoryState());
  }

  scrollToCursor(line: number, totalLines: number, text?: string): void {
    // Do not interrupt active typing in the browser.
    if (Date.now() - this.lastUserEditAt < 1500) {
      return;
    }

    if (this.mode === 'source' && this.sourceEditor) {
      this.sourceEditor.scrollToLine(line);
      return;
    }

    const prose = this.wysiwygHost.querySelector<HTMLElement>('.ProseMirror');
    if (!prose) return;

    const frontmatterLines = countFrontmatterLines(this.fmState);
    const bodyLine = Math.max(1, line - frontmatterLines);
    const bodyTotalLines = Math.max(1, totalLines - frontmatterLines);
    const ratio = Math.max(0, Math.min(1, (bodyLine - 1) / Math.max(bodyTotalLines - 1, 1)));
    const cleaned = (text ?? '')
      .replace(/^[\s>#*\-+`]+/, '')
      .replace(/[*_`~[\]()]/g, '')
      .trim();

    if (cleaned.length >= 2) {
      const blocks = Array.from(prose.children).filter(
        (el): el is HTMLElement =>
          el instanceof HTMLElement && !el.classList.contains('prosemirror-virtual-cursor'),
      );
      if (blocks.length > 0) {
        let bestEl: HTMLElement | null = null;
        let bestDist = Number.POSITIVE_INFINITY;
        const targetIndex = ratio * Math.max(blocks.length - 1, 1);
        for (let i = 0; i < blocks.length; i += 1) {
          const blockText = (blocks[i]!.textContent ?? '').trim();
          if (blockText && blockText.includes(cleaned)) {
            const dist = Math.abs(i - targetIndex);
            if (dist < bestDist) {
              bestDist = dist;
              bestEl = blocks[i]!;
            }
          }
        }
        if (bestEl) {
          bestEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
          return;
        }
      }
    }

    const maxScroll = Math.max(
      0,
      document.documentElement.scrollHeight - window.innerHeight,
    );
    window.scrollTo({
      top: Math.round(maxScroll * ratio),
      behavior: 'smooth',
    });
  }

  async destroy(): Promise<void> {
    window.removeEventListener('click', this.dismissLanguagePicker, true);
    this.disposeCodeBlockCopy();
    this.outline?.destroy();
    this.frontmatterPanel.destroy();
    this.wysiwygHost.removeEventListener('click', this.handleLinkClick);
    this.wysiwygHost.removeEventListener('keydown', this.handleWysiwygKeyDown, true);
    this.wysiwygHost.removeEventListener('pointerdown', this.handlePointerDown);
    window.removeEventListener('pointerup', this.handleSelectionEnd);
    window.removeEventListener('pointercancel', this.handleSelectionEnd);
    window.removeEventListener('blur', this.handleSelectionEnd);
    this.sourceEditor?.destroy();
    await this.crepe.destroy();
  }
}
