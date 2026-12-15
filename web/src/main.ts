import '@milkdown/crepe/theme/common/style.css';
import '@milkdown/crepe/theme/frame.css';
import './styles/theme.css';
import { isChinese, text } from './i18n.ts';

import {
  connectFileSocket,
  fetchFile,
  saveFile,
  type WsFileChangedMessage,
} from './api.ts';
import { MarkdownEditorController, type EditorMode } from './editor.ts';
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
          <button type="button" class="mde-btn mde-btn-icon" id="mde-mode-btn"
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
          <div class="mde-crepe-root" id="mde-crepe-root"></div>
        </div>
        <div class="mde-source-host" id="mde-source-host" hidden>
          <div class="mde-source-card">
            <div class="mde-source-toolbar">
              <span class="mde-source-title">${text.sourceTitle}</span>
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
    crepeRoot: root.querySelector<HTMLDivElement>('#mde-crepe-root')!,
    sourceHost: root.querySelector<HTMLDivElement>('#mde-source-host')!,
    sourceEditorHost: root.querySelector<HTMLDivElement>('#mde-source-editor')!,
    sourceWrapCheckbox: root.querySelector<HTMLInputElement>('#mde-source-wrap-checkbox')!,
  };
}

async function bootstrap(): Promise<void> {
  document.documentElement.lang = isChinese ? 'zh-CN' : 'en';
  const appRoot = document.getElementById('app');
  if (!appRoot) return;

  const ui = buildShell(appRoot);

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
    const msg = err instanceof Error ? err.message : String(err);
    ui.loadingEl.textContent = `${text.loadFailed}${msg}`;
    return;
  }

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
  if (initialFile.config?.has_custom_css) {
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = `/api/custom.css?t=${Date.now()}`;
    document.head.appendChild(link);
  }

  ui.filenameEl.textContent = initialFile.filename;
  ui.filenameEl.title = initialFile.path;
  document.title = `${initialFile.filename} - mde`;

  // State machine
  let lastSavedContent = initialFile.content;
  let lastSavedMtimeMs = initialFile.mtime_ms;
  let isDirty = false;
  let savingContent: string | null = null;
  let resaveRequested = false;
  let stopped = false;
  let saveStatus: SaveStatus = 'saved';
  let saveTimer: number | null = null;
  let pendingExternal: WsFileChangedMessage | null = null;
  let editor: MarkdownEditorController | null = null;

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

  const scheduleAutoSave = () => {
    clearSaveTimer();
    saveTimer = window.setTimeout(() => {
      saveTimer = null;
      void saveNow(false);
    }, AUTO_SAVE_DELAY_MS);
  };

  const saveNow = async (force: boolean): Promise<void> => {
    clearSaveTimer();
    if (stopped || !editor || pendingExternal || (!force && !isDirty)) return;
    if (savingContent !== null) {
      if (force) resaveRequested = true;
      return;
    }

    const contentToSave = editor.getContent();

    if (!force && contentToSave === lastSavedContent) {
      isDirty = false;
      setSaveStatus('saved');
      return;
    }

    // While the PUT is pending, isDirty tracks edits made after this snapshot.
    savingContent = contentToSave;
    isDirty = false;
    setSaveStatus('saving');

    try {
      const result = await saveFile(contentToSave);
      lastSavedContent = contentToSave;
      lastSavedMtimeMs = result.mtime_ms;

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
    } catch {
      isDirty = true;
      setSaveStatus('error');
    } finally {
      savingContent = null;
      ui.reloadBtn.disabled = false;
      if (resaveRequested) {
        resaveRequested = false;
        void saveNow(true);
      }
    }
  };

  const handleUserChange = () => {
    isDirty = true;
    if (saveStatus !== 'dirty') setSaveStatus('dirty');
    scheduleAutoSave();
  };

  editor = new MarkdownEditorController({
    wysiwygHost: ui.wysiwygHost,
    crepeRoot: ui.crepeRoot,
    sourceHost: ui.sourceHost,
    sourceEditorHost: ui.sourceEditorHost,
    initialContent: initialFile.content,
    onUserChange: handleUserChange,
  });

  ui.sourceWrapCheckbox.checked = editor.isSourceLineWrapping();
  ui.sourceWrapCheckbox.addEventListener('change', () => {
    editor?.setSourceLineWrapping(ui.sourceWrapCheckbox.checked);
  });

  await editor.mount();
  ui.loadingEl.hidden = true;
  ui.wysiwygHost.hidden = false;
  setSaveStatus('saved');

  // Mode toggle: WYSIWYG <-> Source
  const renderModeButton = (mode: EditorMode) => {
    ui.modeBtn.setAttribute('aria-pressed', String(mode === 'source'));
    ui.modeBtn.title = mode === 'wysiwyg' ? text.source : text.visual;
  };
  renderModeButton('wysiwyg');

  ui.modeBtn.addEventListener('click', () => {
    if (!editor) return;
    const nextMode: EditorMode = editor.getMode() === 'wysiwyg' ? 'source' : 'wysiwyg';
    editor.setMode(nextMode);
    renderModeButton(nextMode);
  });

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

  // Warn before closing with unsaved changes
  const hasUnsavedChanges = () => isDirty || savingContent !== null || saveStatus === 'error';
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
    const { content, mtime_ms } = pendingExternal;
    pendingExternal = null;
    ui.bannerEl.hidden = true;

    editor.applyExternalContent(content);
    lastSavedContent = content;
    lastSavedMtimeMs = mtime_ms;
    isDirty = false;
    setSaveStatus('saved');
  });

  ui.ignoreBtn.addEventListener('click', () => {
    if (!pendingExternal) return;
    lastSavedContent = pendingExternal.content;
    lastSavedMtimeMs = pendingExternal.mtime_ms;
    pendingExternal = null;
    isDirty = true;
    setSaveStatus('dirty');
    scheduleAutoSave();
    ui.bannerEl.hidden = true;
  });

  // WebSocket live external file change listener
  connectFileSocket({
    hasUnsavedChanges,
    onShutdown: () => {
      stopped = true;
      clearSaveTimer();
      document.title = `[${text.stopped}] ${initialFile.filename} - mde`;
      ui.saveBtn.textContent = text.disconnected;
      ui.saveBtn.title = text.disconnected;
      ui.saveBtn.dataset.state = 'error';
      ui.saveBtn.disabled = true;
      // Attempt to close the tab (browsers may block this for non-script-opened tabs).
      if (hasUnsavedChanges()) {
        ui.saveBtn.textContent = text.copyChanges;
      } else {
        window.close();
      }
    },
    onCursor: (msg) => {
      editor?.scrollToCursor(msg.line, msg.total_lines, msg.text);
    },
    onFileChanged: (msg) => {
      if (!editor) return;

      // Ignore self-echo after our own PUT /api/file
      if (
        msg.content === savingContent ||
        (msg.content === lastSavedContent &&
          (!hasUnsavedChanges() || msg.mtime_ms <= lastSavedMtimeMs))
      ) {
        lastSavedMtimeMs = Math.max(lastSavedMtimeMs, msg.mtime_ms);
        return;
      }

      // Resolve undo and identical external edits only when a snapshot is needed.
      const current = isDirty ? editor.getContent() : lastSavedContent;
      if (savingContent === null && (current === lastSavedContent || current === msg.content)) {
        clearSaveTimer();
        if (current !== msg.content) editor.applyExternalContent(msg.content);
        lastSavedContent = msg.content;
        lastSavedMtimeMs = msg.mtime_ms;
        isDirty = false;
        pendingExternal = null;
        ui.bannerEl.hidden = true;
        setSaveStatus('saved');
        return;
      }

      clearSaveTimer();
      ui.saveBtn.disabled = true;
      ui.saveBtn.title = text.conflict;
      ui.reloadBtn.disabled = savingContent !== null;
      pendingExternal = msg;
      ui.bannerEl.hidden = false;
    },
  });
}

void bootstrap();
