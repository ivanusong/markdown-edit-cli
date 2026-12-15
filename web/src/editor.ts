import { isTouchDevice } from './editor-preferences.ts';
import { Crepe } from '@milkdown/crepe';
import { isChinese, text } from './i18n.ts';
import { zhCrepeFeatures } from './crepe-i18n.ts';
import { upload, uploadConfig, type Uploader } from '@milkdown/plugin-upload';
import { resolveAssetUrl, uploadFile, uploadImage } from './api.ts';
import {
  applyDocumentFormat,
  joinFrontmatter,
  joinFrontmatterCanonical,
  splitFrontmatter,
  withDocumentFormat,
  type FrontmatterParts,
} from './frontmatter.ts';
import { SourceEditorController } from './source-editor.ts';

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
  crepeRoot: HTMLElement;
  sourceHost: HTMLElement;
  sourceEditorHost: HTMLElement;
  initialContent: string;
  /** Called on user edits only; no content is serialized, callers read getContent() when needed. */
  onUserChange: () => void;
}

export class MarkdownEditorController {
  private crepe: Crepe;
  private sourceEditor: SourceEditorController;
  private mode: EditorMode = 'wysiwyg';
  private suppressExternal = false;
  private lastUserEditAt = 0;
  private fmState: FrontmatterParts;
  private readonly wysiwygHost: HTMLElement;
  private readonly sourceHost: HTMLElement;
  private readonly onUserChange: () => void;
  private readonly handlePointerDown: (event: PointerEvent) => void;
  private readonly handleSelectionEnd: () => void;
  private readonly handleLinkClick: (event: MouseEvent) => void;

  constructor(options: EditorControllerOptions) {
    this.wysiwygHost = options.wysiwygHost;
    this.sourceHost = options.sourceHost;
    this.onUserChange = () => {
      this.lastUserEditAt = Date.now();
      options.onUserChange();
    };

    this.fmState = splitFrontmatter(options.initialContent);

    this.sourceEditor = new SourceEditorController({
      parent: options.sourceEditorHost,
      initialValue: '',
      onUserChange: () => {
        if (this.suppressExternal || this.mode !== 'source') return;
        this.onUserChange();
      },
    });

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
    this.wysiwygHost.addEventListener('click', this.handleLinkClick);

    this.wysiwygHost.addEventListener('pointerdown', this.handlePointerDown);
    window.addEventListener('pointerup', this.handleSelectionEnd);
    window.addEventListener('pointercancel', this.handleSelectionEnd);
    window.addEventListener('blur', this.handleSelectionEnd);
  }

  async mount(): Promise<void> {
    await this.crepe.create();
  }

  getMode(): EditorMode {
    return this.mode;
  }

  isSourceLineWrapping(): boolean {
    return this.sourceEditor.isLineWrapping();
  }

  setSourceLineWrapping(enabled: boolean): void {
    this.sourceEditor.setLineWrapping(enabled);
  }

  /**
   * Printing needs the rendered WYSIWYG view: source mode uses CodeMirror's viewport
   * rendering, which only has visible lines in the DOM. Returns a callback that
   * restores the exact source text, selection, and scroll position after printing.
   */
  prepareForPrint(): (() => void) | null {
    if (this.mode !== 'source') return null;
    const sourceSnapshot = this.sourceEditor.getValue();
    const selectionSnapshot = this.sourceEditor.getSelectionSnapshot();
    this.setMode('wysiwyg');
    return () => {
      if (this.mode !== 'wysiwyg') return;
      this.setMode('source');
      this.sourceEditor.setValue(sourceSnapshot);
      this.sourceEditor.restoreSelectionSnapshot(selectionSnapshot);
    };
  }

  getContent(): string {
    return this.mode === 'wysiwyg'
      ? joinFrontmatter(this.fmState, this.crepe.getMarkdown())
      : applyDocumentFormat(this.sourceEditor.getValue(), this.fmState);
  }

  setMode(nextMode: EditorMode): void {
    if (nextMode === this.mode) return;

    if (nextMode === 'source') {
      const fullContent = joinFrontmatterCanonical(this.fmState, this.crepe.getMarkdown());
      this.sourceEditor.setValue(fullContent);
      this.wysiwygHost.hidden = true;
      this.sourceHost.hidden = false;
      this.mode = 'source';
      // Avoid forcing software keyboard / iOS zoom on touch devices when toggling view mode
      if (!isTouchDevice()) {
        this.sourceEditor.focus();
      }
      return;
    }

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
    this.sourceHost.hidden = true;
    this.wysiwygHost.hidden = false;
    this.mode = 'wysiwyg';
  }

  /**
   * Apply content coming from disk/WebSocket without marking dirty or firing save callbacks.
   */
  applyExternalContent(content: string): void {
    const parts = splitFrontmatter(content);
    if (this.mode === 'source') {
      this.fmState = parts;
      this.sourceEditor.setValue(joinFrontmatterCanonical(parts, parts.body));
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
  }

  scrollToCursor(line: number, totalLines: number, text?: string): void {
    // Do not interrupt active typing in the browser.
    if (Date.now() - this.lastUserEditAt < 1500) {
      return;
    }

    if (this.mode === 'source') {
      this.sourceEditor.scrollToLine(line);
      return;
    }

    const prose = this.wysiwygHost.querySelector<HTMLElement>('.ProseMirror');
    if (!prose) return;

    const ratio = Math.max(0, Math.min(1, (line - 1) / Math.max(totalLines - 1, 1)));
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
    this.wysiwygHost.removeEventListener('click', this.handleLinkClick);
    this.wysiwygHost.removeEventListener('pointerdown', this.handlePointerDown);
    window.removeEventListener('pointerup', this.handleSelectionEnd);
    window.removeEventListener('pointercancel', this.handleSelectionEnd);
    window.removeEventListener('blur', this.handleSelectionEnd);
    this.sourceEditor.destroy();
    await this.crepe.destroy();
  }
}
