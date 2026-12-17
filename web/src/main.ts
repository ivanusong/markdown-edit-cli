import '@milkdown/crepe/theme/common/style.css';
import '@milkdown/crepe/theme/frame.css';
import './styles/theme.css';
import { isChinese, text } from './i18n.ts';

import {
  SessionMismatchError,
  abortFileSocket,
  connectFileSocket,
  fetchFile,
  saveFile,
  setSessionId,
  type FilePayload,
} from './api.ts';
import { isTouchDevice, shouldAutoSave } from './editor-preferences.ts';
import { isMarkdown } from './languages.ts';
import type { MarkdownEditorController, EditorMode } from './editor.ts';
import {
  applyTheme,
  getInitialTheme,
  saveThemePreference,
  watchSystemTheme,
  type ThemeMode,
} from './theme.ts';

type SaveStatus = 'saved' | 'dirty' | 'saving' | 'error';

const AUTO_SAVE_DELAY_MS = 800;

const icon = (path: string) =>
  `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${path}"/></svg>`;

const SUN_ICON = icon('M16 12a4 4 0 1 1-8 0 4 4 0 1 1 8 0 M12 2v2 M12 20v2 M2 12h2 M20 12h2 M5 5l1.4 1.4 M17.6 17.6 19 19 M5 19l1.4-1.4 M17.6 6.4 19 5');
const MOON_ICON = icon('M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z');
const SOURCE_ICON = icon('m7 7-5 5 5 5 M17 7l5 5-5 5 M14 4l-4 16');
const SAVE_ICONS = {
  saved: icon('m5 12 4 4L19 6'),
  dirty: icon('M5 3h11l5 5v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2Z M7 3v6h9V3 M7 21v-7h10v7'),
  saving: icon('M21 12a9 9 0 1 1-9-9'),
  error: icon('M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0 M12 8v5 M12 16h.01'),
};

function buildShell(root: HTMLElement) {
  root.innerHTML = `
    <div class="mde-shell">
      <header class="mde-topbar">
        <div class="mde-topbar-left">
          <span class="mde-filename" id="mde-filename">${text.loading}</span>
          <button type="button" class="mde-btn mde-status" id="mde-save-btn"
            aria-live="polite" aria-keyshortcuts="Control+s Meta+s" disabled hidden></button>
        </div>
        <div class="mde-topbar-right">
          <button type="button" class="mde-btn mde-btn-icon" id="mde-mode-btn" hidden
            aria-label="${text.sourceTitle}" aria-pressed="false" title="${text.source}"
          >${SOURCE_ICON}</button>
          <button type="button" class="mde-btn mde-btn-icon" id="mde-theme-btn"></button>
        </div>
      </header>

      <div class="mde-banner" id="mde-conflict-banner" hidden>
        <span>${text.conflict}</span>
        <div class="mde-banner-actions">
          <button type="button" class="mde-btn" id="mde-reload-btn">${text.reload}</button>
          <button type="button" class="mde-btn" id="mde-ignore-btn">${text.ignore}</button>
        </div>
      </div>

      <main class="mde-main">
        <div class="mde-message-state" id="mde-loading-state">${text.loadingFile}</div>
        <div class="mde-editor-host" id="mde-wysiwyg-host" hidden>
          <div class="mde-frontmatter-host" id="mde-frontmatter-host" hidden></div>
          <div class="mde-crepe-root" id="mde-crepe-root"></div>
        </div>
        <div class="mde-source-host" id="mde-source-host" hidden>
          <div class="mde-source-card">
            <div class="mde-source-toolbar">
              <span class="mde-source-title">${text.sourceTitle}</span>
              <div class="mde-source-actions">
                <button type="button" class="mde-btn" id="mde-search" aria-label="${text.findReplace}"
                  title="${text.findReplace} (Ctrl+F / ⌘F)">${icon('M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0 M15 15l6 6')}</button>
                <button type="button" class="mde-btn" id="mde-goto" aria-label="${text.goToLine}"
                  title="${text.goToLine} (Ctrl+G / ⌘G)">${icon('M4 5h16 M4 19h16 M3 12h9 M9 9l3 3-3 3 M16 12h4')}</button>
              </div>
              <label class="mde-source-wrap-toggle">
                <input type="checkbox" id="mde-source-wrap-checkbox" />
                <span>${text.wrap}</span>
              </label>
            </div>
            <div class="mde-source-editor" id="mde-source-editor"></div>
          </div>
        </div>
      </main>
    </div>
  `;

  return {
    filenameEl: root.querySelector<HTMLSpanElement>('#mde-filename')!,
    modeBtn: root.querySelector<HTMLButtonElement>('#mde-mode-btn')!,
    themeBtn: root.querySelector<HTMLButtonElement>('#mde-theme-btn')!,
    saveBtn: root.querySelector<HTMLButtonElement>('#mde-save-btn')!,
    bannerEl: root.querySelector<HTMLDivElement>('#mde-conflict-banner')!,
    reloadBtn: root.querySelector<HTMLButtonElement>('#mde-reload-btn')!,
    ignoreBtn: root.querySelector<HTMLButtonElement>('#mde-ignore-btn')!,
    loadingEl: root.querySelector<HTMLDivElement>('#mde-loading-state')!,
    wysiwygHost: root.querySelector<HTMLDivElement>('#mde-wysiwyg-host')!,
    frontmatterHost: root.querySelector<HTMLDivElement>('#mde-frontmatter-host')!,
    crepeRoot: root.querySelector<HTMLDivElement>('#mde-crepe-root')!,
    sourceHost: root.querySelector<HTMLDivElement>('#mde-source-host')!,
    sourceEditorHost: root.querySelector<HTMLDivElement>('#mde-source-editor')!,
    sourceWrapCheckbox: root.querySelector<HTMLInputElement>('#mde-source-wrap-checkbox')!,
  };
}

async function bootstrap(): Promise<void> {
  document.documentElement.lang = isChinese ? 'zh-CN' : 'en';
  const appRoot = document.getElementById('app');
  if (!appRoot) {
    abortFileSocket();
    return;
  }

  const ui = buildShell(appRoot);

  // Keep the selection and software keyboard when a tap synthesizes a mouse press.
  for (const button of [ui.saveBtn, ui.themeBtn, ui.sourceWrapCheckbox]) {
    button.addEventListener('mousedown', (event) => {
      const active = document.activeElement;
      if (active instanceof HTMLElement && active.isContentEditable && isTouchDevice()) {
        event.preventDefault();
      }
    });
  }

  // Safari can shrink only the visual viewport. Leave room to scroll the last line
  // above the keyboard, without treating pinch zoom as a keyboard resize.
  const viewport = window.visualViewport;
  if (viewport && isTouchDevice()) {
    const updateInset = () => {
      const inset = viewport.scale === 1 ? Math.max(0, window.innerHeight - viewport.height) : 0;
      appRoot.style.setProperty('--keyboard-inset', `${inset}px`);
    };
    viewport.addEventListener('resize', updateInset);
    updateInset();
  }

  // Theme initialization & system theme listener
  let currentTheme: ThemeMode = getInitialTheme();
  const renderTheme = (theme: ThemeMode) => {
    currentTheme = theme;
    applyTheme(theme);
    ui.themeBtn.innerHTML = theme === 'dark' ? SUN_ICON : MOON_ICON;
    ui.themeBtn.title = theme === 'dark' ? text.light : text.dark;
    ui.themeBtn.setAttribute('aria-label', ui.themeBtn.title);
  };
  renderTheme(currentTheme);
  watchSystemTheme((systemTheme) => {
    renderTheme(systemTheme);
  });
  ui.themeBtn.addEventListener('click', () => {
    const next: ThemeMode = currentTheme === 'dark' ? 'light' : 'dark';
    saveThemePreference(next);
    renderTheme(next);
  });

  // Load initial file from backend
  let initialFile;
  try {
    initialFile = await fetchFile();
  } catch (err) {
    abortFileSocket();
    const msg = err instanceof Error ? err.message : String(err);
    ui.loadingEl.textContent = `${text.loadFailed}${msg}`;
    return;
  }
  setSessionId(initialFile.session_id ?? null);

  const customFontFamily = initialFile.config?.font_family?.trim();
  if (customFontFamily) {
    document.documentElement.style.setProperty('--mde-font-sans', customFontFamily);
  }
  if (initialFile.config?.font_size && initialFile.config.font_size > 0) {
    document.documentElement.style.setProperty(
      '--mde-font-size',
      `${initialFile.config.font_size}px`,
    );
  }
  if (initialFile.config?.line_height && initialFile.config.line_height > 0) {
    document.documentElement.style.setProperty(
      '--mde-line-height',
      String(initialFile.config.line_height),
    );
  }
  if (initialFile.config?.content_width && initialFile.config.content_width > 0) {
    document.documentElement.style.setProperty(
      '--editor-max-width',
      `${initialFile.config.content_width}px`,
    );
  }
  if (initialFile.config?.text_align === 'justify' || initialFile.config?.text_align === 'left') {
    document.documentElement.style.setProperty(
      '--mde-text-align',
      initialFile.config.text_align,
    );
  }
  const loadStylesheet = (path: string) => {
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = path;
    document.head.appendChild(link);
  };
  if (initialFile.config?.has_theme) loadStylesheet('/api/theme.css');
  if (initialFile.config?.has_custom_css) loadStylesheet('/api/custom.css');

  ui.filenameEl.textContent = initialFile.filename;
  ui.filenameEl.title = initialFile.path;
  document.title = `${initialFile.filename} - mde`;

  // State machine
  let lastSavedContent = initialFile.content;
  let baseVersion = initialFile.version;
  let refreshId = 0;
  let deferredVersion: string | null | undefined = null;
  let composing = false;
  let isDirty = false;
  let savingContent: string | null = null;
  let resaveRequested = false;
  let stopped = false;
  let saveStatus: SaveStatus = 'saved';
  let saveTimer: number | null = null;
  let pendingExternal: FilePayload | null = null;
  let editor: Pick<MarkdownEditorController,
    'getSourceEditor' | 'getContent' | 'applyExternalContent' | 'scrollToCursor' | 'prepareForPrint' |
    'isSourceLineWrapping' | 'setSourceLineWrapping'> | null = null;
  let disconnectSocket: (() => void) | null = null;

  const hasUnsavedChanges = () =>
    !!pendingExternal || isDirty || savingContent !== null || saveStatus === 'error';

  const stopForDisconnect = (allowAutoClose: boolean) => {
    if (stopped) return;
    stopped = true;
    clearSaveTimer();
    disconnectSocket?.();
    disconnectSocket = null;
    document.title = `[${text.stopped}] ${initialFile.filename} - mde`;
    ui.saveBtn.textContent = text.disconnected;
    ui.saveBtn.title = text.disconnected;
    ui.saveBtn.dataset.state = 'error';
    ui.saveBtn.disabled = true;
    if (hasUnsavedChanges()) {
      ui.saveBtn.textContent = text.copyChanges;
    } else if (allowAutoClose) {
      // Attempt to close the tab (browsers may block this for non-script-opened tabs).
      window.close();
    }
  };

  const setSaveStatus = (next: SaveStatus) => {
    if (stopped) return;
    saveStatus = next;
    ui.saveBtn.hidden = false;
    ui.saveBtn.dataset.state = next;
    ui.saveBtn.disabled = !!pendingExternal || next === 'saving' || next === 'saved';
    ui.saveBtn.innerHTML = SAVE_ICONS[next] + text[next];
    const action = next === 'error' ? text.retry : text.dirty;
    ui.saveBtn.title = pendingExternal ? text.conflict
      : ui.saveBtn.disabled ? text[next] : `${action} (Ctrl+S / Cmd+S)`;
  };

  const clearSaveTimer = () => {
    if (saveTimer !== null) {
      window.clearTimeout(saveTimer);
      saveTimer = null;
    }
  };

  const autoSave = shouldAutoSave(initialFile.config?.auto_save, initialFile.filename);
  const scheduleAutoSave = () => {
    if (!autoSave) return;
    clearSaveTimer();
    saveTimer = window.setTimeout(() => {
      saveTimer = null;
      void saveNow(false);
    }, AUTO_SAVE_DELAY_MS);
  };

  const saveNow = async (force: boolean, snapshot?: string): Promise<void> => {
    clearSaveTimer();
    if (composing || stopped || !editor || pendingExternal || (!force && !isDirty)) return;
    if (savingContent !== null) {
      if (force) resaveRequested = true;
      return;
    }

    const contentToSave = snapshot ?? editor.getContent();

    if (!force && contentToSave === lastSavedContent) {
      isDirty = false;
      setSaveStatus('saved');
      return;
    }

    // While the PUT is pending, isDirty tracks edits made after this snapshot.
    ++refreshId;
    savingContent = contentToSave;
    isDirty = false;
    setSaveStatus('saving');

    try {
      const result = await saveFile(contentToSave, baseVersion);
      if (!result) {
        isDirty = true;
        resaveRequested = false;
        deferredVersion = undefined;
        setSaveStatus('dirty');
        return;
      }
      lastSavedContent = contentToSave;
      baseVersion = result.version;

      // If user kept editing while save request was in flight, stay dirty & re-debounce
      if (isDirty) {
        setSaveStatus('dirty');
        if (!resaveRequested) {
          scheduleAutoSave();
        }
      } else {
        isDirty = false;
        setSaveStatus('saved');
      }
    } catch (err) {
      isDirty = true;
      if (err instanceof SessionMismatchError) {
        stopForDisconnect(false);
        return;
      }
      setSaveStatus('error');
    } finally {
      savingContent = null;
      if (deferredVersion !== null) {
        const version = deferredVersion;
        deferredVersion = null;
        await refreshFile(version);
      }
      if (resaveRequested) {
        resaveRequested = false;
        void saveNow(true);
      }
    }
  };

  // Pre-edit text can stay in the document longer than the autosave delay.
  appRoot.addEventListener('compositionstart', () => {
    composing = true;
    clearSaveTimer();
  }, true);
  const finishComposition = () => {
    if (!composing) return;
    composing = false;
    if (isDirty) scheduleAutoSave();
    if (deferredVersion !== null && savingContent === null) {
      const version = deferredVersion;
      deferredVersion = null;
      void refreshFile(version);
    }
  };
  appRoot.addEventListener('compositionend', finishComposition, true);
  appRoot.addEventListener('focusout', finishComposition, true);

  const handleUserChange = () => {
    isDirty = true;
    if (saveStatus !== 'dirty') setSaveStatus('dirty');
    if (!composing) scheduleAutoSave();
  };

  if (isMarkdown(initialFile.filename)) {
    const { MarkdownEditorController } = await import('./editor.ts');
    const markdown = new MarkdownEditorController({
      wysiwygHost: ui.wysiwygHost,
      frontmatterHost: ui.frontmatterHost,
      crepeRoot: ui.crepeRoot,
      sourceHost: ui.sourceHost,
      sourceEditorHost: ui.sourceEditorHost,
      initialContent: initialFile.content,
      onUserChange: handleUserChange,
    });

    await markdown.mount();
    editor = markdown;
    ui.wysiwygHost.hidden = false;
    ui.modeBtn.hidden = false;

    // Mode toggle: WYSIWYG <-> Source
    const renderModeButton = (mode: EditorMode) => {
      ui.modeBtn.setAttribute('aria-pressed', String(mode === 'source'));
      ui.modeBtn.title = mode === 'wysiwyg' ? text.source : text.visual;
    };
    renderModeButton('wysiwyg');

    ui.modeBtn.addEventListener('click', () => {
      if (ui.modeBtn.disabled) return;
      const nextMode: EditorMode = markdown.getMode() === 'wysiwyg' ? 'source' : 'wysiwyg';
      ui.modeBtn.disabled = true;
      void markdown
        .setMode(nextMode)
        .then(() => {
          renderModeButton(markdown.getMode());
        })
        .catch((err) => {
          console.error('Failed to switch editor mode:', err);
          ui.modeBtn.title = text.sourceLoadFailed;
        })
        .finally(() => {
          ui.modeBtn.disabled = false;
        });
    });
  } else {
    const { mountSourceFile } = await import('./source-file.ts');
    ui.sourceHost.hidden = false;
    editor = mountSourceFile(ui.sourceHost, initialFile.filename, initialFile.content, handleUserChange);
  }

  ui.sourceHost.querySelector('#mde-search')!.addEventListener('click', () => editor?.getSourceEditor()?.openSearch());
  ui.sourceHost.querySelector('#mde-goto')!.addEventListener('click', () => editor?.getSourceEditor()?.goToLine());
  ui.sourceWrapCheckbox.checked = editor.isSourceLineWrapping();
  ui.sourceWrapCheckbox.addEventListener('change', () => {
    editor?.setSourceLineWrapping(ui.sourceWrapCheckbox.checked);
  });

  ui.loadingEl.hidden = true;
  setSaveStatus('saved');

  // Manual save button & Ctrl/Cmd+S shortcut
  ui.saveBtn.addEventListener('click', () => {
    void saveNow(true);
  });

  window.addEventListener('keydown', (event) => {
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
      event.preventDefault();
      void saveNow(true);
    }
  });

  // Source mode uses CodeMirror's viewport rendering; temporarily show the rendered
  // WYSIWYG view for printing, then restore the source view exactly as it was.
  let restoreAfterPrint: (() => void) | null = null;
  window.addEventListener('beforeprint', () => {
    if (!editor || restoreAfterPrint) return;
    restoreAfterPrint = editor.prepareForPrint();
  });
  window.addEventListener('afterprint', () => {
    const restore = restoreAfterPrint;
    restoreAfterPrint = null;
    restore?.();
  });

  // Warn before closing with unsaved changes
  window.addEventListener('beforeunload', (event) => {
    if (hasUnsavedChanges()) {
      event.preventDefault();
      event.returnValue = '';
    }
  });

  // Conflict banner actions
  ui.reloadBtn.addEventListener('click', () => {
    if (!editor || !pendingExternal || savingContent !== null) return;
    clearSaveTimer();
    const { content, version } = pendingExternal;
    pendingExternal = null;
    ui.bannerEl.hidden = true;

    editor.applyExternalContent(content);
    lastSavedContent = content;
    baseVersion = version;
    isDirty = false;
    setSaveStatus('saved');
  });

  ui.ignoreBtn.addEventListener('click', () => {
    if (!pendingExternal) return;
    // Recreate a deleted, untouched file byte-for-byte without editor serialization.
    const snapshot = isDirty ? undefined : lastSavedContent;
    lastSavedContent = pendingExternal.content;
    baseVersion = pendingExternal.version;
    pendingExternal = null;
    isDirty = true;
    setSaveStatus('dirty');
    ui.bannerEl.hidden = true;
    void saveNow(true, snapshot);
  });

  async function refreshFile(version?: string) {
    if (composing || savingContent !== null) {
      deferredVersion = version;
      return;
    }
    const id = ++refreshId;
    if (version === baseVersion && !pendingExternal) return;
    let disk: FilePayload;
    try {
      disk = await fetchFile();
    } catch (err) {
      if (err instanceof SessionMismatchError) {
        stopForDisconnect(false);
        return;
      }
      if (id === refreshId) setSaveStatus('error');
      return;
    }
    // A newer notification or a save can supersede an in-flight GET.
    if (id !== refreshId || stopped || !editor) return;
    if (composing) {
      deferredVersion = version;
      return;
    }
    if (disk.version === baseVersion) {
      pendingExternal = null;
      ui.bannerEl.hidden = true;
      setSaveStatus(isDirty ? 'dirty' : 'saved');
      if (isDirty) scheduleAutoSave();
      return;
    }

    clearSaveTimer();
    const deleted = disk.version === 'missing';
    const current = isDirty ? editor.getContent() : lastSavedContent;
    if (!deleted && (current === lastSavedContent || current === disk.content)) {
      if (current !== disk.content) editor.applyExternalContent(disk.content);
      lastSavedContent = disk.content;
      baseVersion = disk.version;
      isDirty = false;
      pendingExternal = null;
      ui.bannerEl.hidden = true;
      setSaveStatus('saved');
      return;
    }

    pendingExternal = disk;
    ui.bannerEl.querySelector('span')!.textContent = deleted ? text.deleted : text.conflict;
    ui.reloadBtn.textContent = deleted ? text.discard : text.reload;
    ui.ignoreBtn.textContent = deleted ? text.recreate : text.ignore;
    ui.bannerEl.hidden = false;
    setSaveStatus('dirty');
  }

  // WebSocket live external file change listener
  disconnectSocket = connectFileSocket({
    hasUnsavedChanges,
    onShutdown: () => stopForDisconnect(true),
    onCursor: (msg) => {
      if (!composing) editor?.scrollToCursor(msg.line, msg.total_lines, msg.text);
    },
    onFileChanged: refreshFile,
  });
  if (stopped) {
    disconnectSocket();
    disconnectSocket = null;
  }
}

void bootstrap().catch((err) => {
  abortFileSocket();
  console.error('Failed to initialize editor:', err);
});
