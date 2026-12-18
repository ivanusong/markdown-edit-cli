import '@milkdown/crepe/theme/common/style.css';
import '@milkdown/crepe/theme/frame.css';
import './styles/theme.css';
import { shortcutRows } from './shortcuts.ts';
import { isChinese, text } from './i18n.ts';
import { chevronsIcon } from './icons.ts';

import {
  SessionMismatchError,
  abortFileSocket,
  connectFileSocket,
  exitSession,
  fetchFile,
  saveFile,
  setSessionId,
  type FilePayload,
} from './api.ts';
import { copyText } from './clipboard.ts';
import { isTouchDevice, shouldAutoSave } from './editor-preferences.ts';
import { isMarkdown } from './languages.ts';
import type { MarkdownEditorController, EditorMode } from './editor.ts';
import type { HistoryState } from './source-editor.ts';
import {
  applyTheme,
  getInitialPreference,
  resolveTheme,
  saveThemePreference,
  watchSystemTheme,
  type ThemePreference,
} from './theme.ts';

type SaveStatus = 'saved' | 'dirty' | 'saving' | 'error';

const AUTO_SAVE_DELAY_MS = 800;
const DIRTY_CHECK_DELAY_MS = 300;
const COPY_FEEDBACK_MS = 1800;

const icon = (path: string) =>
  `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${path}"/></svg>`;

const SUN_ICON = icon('M16 12a4 4 0 1 1-8 0 4 4 0 1 1 8 0 M12 2v2 M12 20v2 M2 12h2 M20 12h2 M5 5l1.4 1.4 M17.6 17.6 19 19 M5 19l1.4-1.4 M17.6 6.4 19 5');
const MOON_ICON = icon('M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z');
const AUTO_ICON = icon('M4 3h16a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2Z M8 21h8 M12 17v4');
const SOURCE_ICON = icon('m7 7-5 5 5 5 M17 7l5 5-5 5 M14 4l-4 16');
const WRAP_ICON = icon('M3 6h18 M3 12h15a3 3 0 1 1 0 6h-4 M16 16l-2 2 2 2 M3 18h7');
const CHECK_ICON = '<svg class="wedit-check-icon" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m5 12 5 5L20 7"/></svg>';
const UNDO_ICON = icon('M9 14 4 9l5-5 M4 9h10.5a5.5 5.5 0 0 1 5.5 5.5a5.5 5.5 0 0 1-5.5 5.5H11');
const REDO_ICON = icon('m15 14 5-5-5-5 M20 9H9.5A5.5 5.5 0 0 0 4 14.5A5.5 5.5 0 0 0 9.5 20H13');
const DISCONNECTED_ICON = icon('M19 5l3-3 M2 22l3-3 M6.3 20.3a2.4 2.4 0 0 0 3.4 0L12 18l-6-6-2.3 2.3a2.4 2.4 0 0 0 0 3.4Z M7.5 13.5 10 11 M10.5 16.5 13 14 M12 6l6 6 2.3-2.3a2.4 2.4 0 0 0 0-3.4l-2.6-2.6a2.4 2.4 0 0 0-3.4 0Z');
const COPY_ICON = icon('M8 8h10a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2V10a2 2 0 0 1 2-2Z M4 16H3a1 1 0 0 1-1-1V3a1 1 0 0 1 1-1h12a1 1 0 0 1 1 1v1');
const CLOSE_ICON = icon('M18 6 6 18 M6 6l12 12');
const MORE_ICON = '<svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><circle cx="5" cy="12" r="1.6"/><circle cx="12" cy="12" r="1.6"/><circle cx="19" cy="12" r="1.6"/></svg>';
const SAVE_ICONS = {
  saved: icon('m5 12 4 4L19 6'),
  dirty: icon('M5 3h11l5 5v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2Z M7 3v6h9V3 M7 21v-7h10v7'),
  saving: icon('M21 12a9 9 0 1 1-9-9'),
  error: icon('M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0 M12 8v5 M12 16h.01'),
};

function toggleButton(id: string, label: string, icon: string) {
  return `<button type="button" class="wedit-btn wedit-toggle-btn" id="wedit-${id}-btn" hidden
    role="checkbox" aria-checked="false" title="${label}">
    <span class="wedit-checkbox" aria-hidden="true">${CHECK_ICON}</span>
    <span class="wedit-toggle-icon" aria-hidden="true">${icon}</span>
    <span class="wedit-toggle-label">${label}</span>
    <span class="wedit-toggle-check" aria-hidden="true">${CHECK_ICON}</span>
  </button>`;
}

function buildShell(root: HTMLElement) {
  root.innerHTML = `
    <div class="wedit-shell">
      <header class="wedit-topbar">
        <div class="wedit-topbar-left">
          <span class="wedit-filename" id="wedit-filename">${text.loading}</span>
          <span class="wedit-status" id="wedit-status" role="status" hidden></span>
          <button type="button" class="wedit-btn" id="wedit-save-btn"
            aria-keyshortcuts="Control+s Meta+s" hidden></button>
          ${toggleButton('auto-save', text.autoSave, SAVE_ICONS.dirty)}
        </div>
        <div class="wedit-topbar-right">
          <button type="button" class="wedit-btn wedit-btn-icon" id="wedit-undo-btn" hidden disabled
            aria-label="${text.undo}" aria-keyshortcuts="Control+z Meta+z" title="${text.undo} (Ctrl+Z / Cmd+Z)"
          >${UNDO_ICON}</button>
          <button type="button" class="wedit-btn wedit-btn-icon" id="wedit-redo-btn" hidden disabled
            aria-label="${text.redo}" aria-keyshortcuts="Control+y Control+Shift+z Meta+Shift+z" title="${text.redo} (Ctrl+Y / Cmd+Shift+Z)"
          >${REDO_ICON}</button>
          <button type="button" class="wedit-btn wedit-btn-icon wedit-more-btn" id="wedit-more-btn"
            aria-label="${text.more}" aria-expanded="false" aria-haspopup="menu" title="${text.more}"
          >${MORE_ICON}</button>
          <div class="wedit-more-group" id="wedit-more-group">
            <span id="wedit-lang-slot" hidden></span>
            ${toggleButton('wrap', text.wrap, WRAP_ICON)}
            <button type="button" class="wedit-btn wedit-btn-icon" id="wedit-mode-btn" hidden
              aria-label="${text.sourceTitle}" aria-pressed="false" title="${text.source}"
            >${SOURCE_ICON}<span class="wedit-menu-label">${text.sourceShort}</span></button>
            <button type="button" class="wedit-btn wedit-btn-icon" id="wedit-theme-btn"
              aria-haspopup="menu" aria-label="${text.theme}" title="${text.theme}"
            ></button>
            <div class="wedit-fm-menu wedit-theme-menu" id="wedit-theme-menu" popover="auto" role="menu"></div>
          </div>
          <button type="button" class="wedit-btn wedit-btn-icon" id="wedit-exit-btn"
            aria-label="${text.exit}" title="${text.exit}"
          >${CLOSE_ICON}</button>
        </div>
      </header>

      <div class="wedit-dialog-backdrop" id="wedit-exit-dialog" role="dialog" aria-modal="true"
        aria-labelledby="wedit-exit-dialog-title" aria-describedby="wedit-exit-dialog-desc"
        aria-hidden="true" data-open="false" inert>
        <div class="wedit-dialog-card">
          <div class="wedit-dialog-header">
            <h2 class="wedit-dialog-title" id="wedit-exit-dialog-title">${text.exitDialogTitle}</h2>
            <button type="button" class="wedit-dialog-close" id="wedit-exit-close-btn"
              aria-label="${text.cancel}" title="${text.cancel}"
            >${CLOSE_ICON}</button>
          </div>
          <p class="wedit-dialog-desc" id="wedit-exit-dialog-desc">${text.exitDialogMessage}</p>
          <div class="wedit-dialog-actions">
            <button type="button" class="wedit-btn wedit-btn-danger-ghost" id="wedit-exit-discard-btn">${text.discardAndExit}</button>
            <button type="button" class="wedit-btn wedit-btn-primary" id="wedit-exit-save-btn">${text.saveAndExit}</button>
          </div>
        </div>
      </div>

      <div class="wedit-banner" id="wedit-conflict-banner" hidden>
        <span role="alert"></span>
        <div class="wedit-banner-actions">
          <button type="button" class="wedit-btn" id="wedit-read-btn" hidden>${text.retryRead}</button>
          <button type="button" class="wedit-btn" id="wedit-reload-btn"></button>
          <button type="button" class="wedit-btn" id="wedit-keep-btn"></button>
        </div>
      </div>

      <div class="wedit-banner wedit-disconnect-banner" id="wedit-disconnect-banner" role="status" hidden>
        <div class="wedit-banner-content">
          <span class="wedit-banner-icon" id="wedit-disconnect-icon" aria-hidden="true"></span>
          <span class="wedit-banner-text" id="wedit-disconnect-text"></span>
        </div>
        <div class="wedit-banner-actions">
          <button type="button" class="wedit-btn wedit-banner-copy-btn" id="wedit-copy-content-btn" hidden></button>
        </div>
      </div>

      <main class="wedit-main">
        <div class="wedit-message-state" id="wedit-loading-state">${text.loadingFile}</div>
        <div class="wedit-editor-host" id="wedit-wysiwyg-host" hidden>
          <div class="wedit-frontmatter-host" id="wedit-frontmatter-host" hidden></div>
          <div class="wedit-crepe-root" id="wedit-crepe-root"></div>
        </div>
        <div class="wedit-source-host" id="wedit-source-host" hidden>
          <div class="wedit-source-card">
            <div class="wedit-source-editor" id="wedit-source-editor"></div>
          </div>
        </div>
      </main>
      <div class="wedit-help" hidden>
        <button type="button" class="wedit-btn" aria-label="${isChinese ? '键盘快捷键' : 'Keyboard shortcuts'}"
          aria-describedby="wedit-shortcuts">?</button>
        <div id="wedit-shortcuts" role="tooltip"><div class="wedit-shortcut-list"></div></div>
      </div>
    </div>
  `;

  return {
    help: root.querySelector<HTMLElement>('.wedit-help')!,
    shortcuts: root.querySelector<HTMLElement>('.wedit-shortcut-list')!,
    filenameEl: root.querySelector<HTMLSpanElement>('#wedit-filename')!,
    undoBtn: root.querySelector<HTMLButtonElement>('#wedit-undo-btn')!,
    redoBtn: root.querySelector<HTMLButtonElement>('#wedit-redo-btn')!,
    moreBtn: root.querySelector<HTMLButtonElement>('#wedit-more-btn')!,
    moreGroup: root.querySelector<HTMLDivElement>('#wedit-more-group')!,
    modeBtn: root.querySelector<HTMLButtonElement>('#wedit-mode-btn')!,
    themeBtn: root.querySelector<HTMLButtonElement>('#wedit-theme-btn')!,
    themeMenu: root.querySelector<HTMLDivElement>('#wedit-theme-menu')!,
    exitBtn: root.querySelector<HTMLButtonElement>('#wedit-exit-btn')!,
    exitDialog: root.querySelector<HTMLDivElement>('#wedit-exit-dialog')!,
    exitDialogDesc: root.querySelector<HTMLParagraphElement>('#wedit-exit-dialog-desc')!,
    exitCloseBtn: root.querySelector<HTMLButtonElement>('#wedit-exit-close-btn')!,
    exitDiscardBtn: root.querySelector<HTMLButtonElement>('#wedit-exit-discard-btn')!,
    exitSaveBtn: root.querySelector<HTMLButtonElement>('#wedit-exit-save-btn')!,
    status: root.querySelector<HTMLSpanElement>('#wedit-status')!,
    readBtn: root.querySelector<HTMLButtonElement>('#wedit-read-btn')!,
    autoSaveBtn: root.querySelector<HTMLButtonElement>('#wedit-auto-save-btn')!,
    saveBtn: root.querySelector<HTMLButtonElement>('#wedit-save-btn')!,
    bannerEl: root.querySelector<HTMLDivElement>('#wedit-conflict-banner')!,
    reloadBtn: root.querySelector<HTMLButtonElement>('#wedit-reload-btn')!,
    keepBtn: root.querySelector<HTMLButtonElement>('#wedit-keep-btn')!,
    disconnectBanner: root.querySelector<HTMLDivElement>('#wedit-disconnect-banner')!,
    disconnectIcon: root.querySelector<HTMLSpanElement>('#wedit-disconnect-icon')!,
    disconnectText: root.querySelector<HTMLSpanElement>('#wedit-disconnect-text')!,
    copyContentBtn: root.querySelector<HTMLButtonElement>('#wedit-copy-content-btn')!,
    loadingEl: root.querySelector<HTMLDivElement>('#wedit-loading-state')!,
    wysiwygHost: root.querySelector<HTMLDivElement>('#wedit-wysiwyg-host')!,
    frontmatterHost: root.querySelector<HTMLDivElement>('#wedit-frontmatter-host')!,
    crepeRoot: root.querySelector<HTMLDivElement>('#wedit-crepe-root')!,
    sourceHost: root.querySelector<HTMLDivElement>('#wedit-source-host')!,
    sourceEditorHost: root.querySelector<HTMLDivElement>('#wedit-source-editor')!,
    langSlot: root.querySelector<HTMLSpanElement>('#wedit-lang-slot')!,
    wrapBtn: root.querySelector<HTMLButtonElement>('#wedit-wrap-btn')!,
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

  // Keep editor focus and selection intact when clicking undo/redo buttons.
  for (const button of [ui.undoBtn, ui.redoBtn]) {
    button.addEventListener('mousedown', (event) => {
      event.preventDefault();
    });
  }

  // Keep the selection and software keyboard when a tap synthesizes a mouse press.
  for (const button of [ui.saveBtn, ui.autoSaveBtn, ui.moreBtn, ui.wrapBtn, ui.themeBtn, ui.exitBtn]) {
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

  const setMoreMenuOpen = (open: boolean) => {
    ui.moreGroup.dataset.open = open ? 'true' : 'false';
    ui.moreBtn.setAttribute('aria-expanded', String(open));
  };
  const compact = window.matchMedia('(max-width: 720px)');
  const placeAutoSave = () => {
    if (compact.matches) ui.wrapBtn.before(ui.autoSaveBtn);
    else ui.saveBtn.after(ui.autoSaveBtn);
    setMoreMenuOpen(false);
  };
  compact.addEventListener('change', placeAutoSave);
  placeAutoSave();

  ui.moreBtn.addEventListener('click', (event) => {
    event.stopPropagation();
    setMoreMenuOpen(ui.moreGroup.dataset.open !== 'true');
  });
  document.addEventListener('click', (event) => {
    if (ui.moreGroup.dataset.open !== 'true') return;
    const target = event.target as Node | null;
    if (target && (ui.moreGroup.contains(target) || ui.moreBtn.contains(target))) return;
    setMoreMenuOpen(false);
  });

  // Theme initialization & popover selector (light / dark / auto).
  const themes = {
    light: { icon: SUN_ICON, label: text.lightShort },
    dark: { icon: MOON_ICON, label: text.darkShort },
    auto: { icon: AUTO_ICON, label: text.autoShort },
  } satisfies Record<ThemePreference, { icon: string; label: string }>;
  let themePreference: ThemePreference = getInitialPreference();
  ui.themeBtn.popoverTargetElement = ui.themeMenu;

  const renderTheme = () => {
    applyTheme(resolveTheme(themePreference));
    const current = themes[themePreference];
    ui.themeBtn.innerHTML = current.icon + `<span class="wedit-menu-label">${current.label}</span>${chevronsIcon('wedit-menu-caret')}`;
    ui.themeBtn.title = `${text.theme} (${current.label})`;
    ui.themeBtn.setAttribute('aria-label', ui.themeBtn.title);
    ui.themeMenu.innerHTML = Object.entries(themes).map(([opt, { icon, label }]) => {
      const selected = opt === themePreference;
      return `<button type="button" class="wedit-fm-menu-item wedit-theme-option" role="menuitemradio" aria-checked="${selected}" data-theme-option="${opt}">
        <span class="wedit-theme-option-icon" aria-hidden="true">${icon}</span>
        <span class="wedit-theme-option-label">${label}</span>
        <span class="wedit-theme-option-check" aria-hidden="true">${CHECK_ICON}</span>
      </button>`;
    }).join('');
  };
  renderTheme();
  watchSystemTheme(renderTheme);

  ui.themeMenu.addEventListener('beforetoggle', (event) => {
    if ((event as ToggleEvent).newState !== 'open') return;
    const rect = ui.themeBtn.getBoundingClientRect();
    ui.themeMenu.style.top = `${rect.bottom + 4}px`;
    ui.themeMenu.style.right = `${Math.max(12, window.innerWidth - rect.right)}px`;
  });

  ui.themeMenu.addEventListener('click', (event) => {
    const btn = (event.target as HTMLElement | null)?.closest<HTMLButtonElement>('[data-theme-option]');
    const next = btn?.dataset.themeOption as ThemePreference | undefined;
    if (!next) return;
    themePreference = next;
    saveThemePreference(next);
    renderTheme();
    ui.themeMenu.hidePopover();
    setMoreMenuOpen(false);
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
    document.documentElement.style.setProperty('--wedit-font-sans', customFontFamily);
  }
  if (initialFile.config?.font_size && initialFile.config.font_size > 0) {
    document.documentElement.style.setProperty(
      '--wedit-font-size',
      `${initialFile.config.font_size}px`,
    );
  }
  if (initialFile.config?.line_height && initialFile.config.line_height > 0) {
    document.documentElement.style.setProperty(
      '--wedit-line-height',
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
      '--wedit-text-align',
      initialFile.config.text_align,
    );
  }
  if (initialFile.config?.has_custom_css) {
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = '/api/custom.css';
    document.head.appendChild(link);
  }

  ui.filenameEl.textContent = initialFile.filename;
  ui.filenameEl.title = initialFile.path;
  document.title = `${initialFile.filename} - wedit`;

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
    'getContent' | 'isUnchanged' | 'captureSaveBaseline' | 'commitSaveBaseline' | 'markSaved' |
    'applyExternalContent' | 'scrollToCursor' | 'prepareForPrint' |
    'isSourceLineWrapping' | 'setSourceLineWrapping' | 'getHistoryState' | 'undo' | 'redo'> | null = null;
  let disconnectSocket: ((reason?: string) => void) | null = null;
  let copyFeedbackTimer: number | null = null;
  let exiting = false;

  const hasUnsavedChanges = () =>
    !!pendingExternal || isDirty || savingContent !== null || saveStatus === 'error';

  const resetCopyButton = () => {
    if (copyFeedbackTimer !== null) {
      window.clearTimeout(copyFeedbackTimer);
      copyFeedbackTimer = null;
    }
    delete ui.copyContentBtn.dataset.copyState;
    ui.copyContentBtn.innerHTML = COPY_ICON + text.copyContent;
  };

  const renderDisconnectBanner = (unsaved: boolean) => {
    ui.disconnectBanner.dataset.tone = unsaved ? 'danger' : 'neutral';
    ui.disconnectBanner.setAttribute('role', unsaved ? 'alert' : 'status');
    ui.disconnectIcon.innerHTML = unsaved ? SAVE_ICONS.error : DISCONNECTED_ICON;
    ui.disconnectText.textContent = unsaved ? text.disconnectedUnsaved : text.disconnectedSaved;
    if (unsaved) {
      ui.disconnectBanner.querySelector('.wedit-banner-actions')!.append(ui.copyContentBtn);
      if (ui.copyContentBtn.hidden) resetCopyButton();
      ui.copyContentBtn.hidden = false;
    } else {
      ui.copyContentBtn.hidden = true;
    }
    ui.disconnectBanner.hidden = false;
  };

  const isExitDialogOpen = () => ui.exitDialog.dataset.open === 'true';
  const setBackgroundInert = (inert: boolean) => {
    for (const child of ui.exitDialog.parentElement!.children) {
      if (child !== ui.exitDialog && child instanceof HTMLElement) child.inert = inert;
    }
  };
  let exitDialogReturnFocus: HTMLElement | null = null;

  const closeExitDialog = (restoreFocus = true) => {
    if (!isExitDialogOpen()) return;
    ui.exitDialog.dataset.open = 'false';
    ui.exitDialog.setAttribute('aria-hidden', 'true');
    ui.exitDialog.inert = true;
    setBackgroundInert(false);
    const returnFocus = exitDialogReturnFocus;
    exitDialogReturnFocus = null;
    if (restoreFocus && returnFocus?.isConnected && !returnFocus.hasAttribute('disabled')) {
      returnFocus.focus();
    }
  };

  const openExitDialog = () => {
    setMoreMenuOpen(false);
    const active = document.activeElement;
    exitDialogReturnFocus = active instanceof HTMLElement && active !== document.body ? active : ui.exitBtn;
    const hasConflict = !!pendingExternal;
    ui.exitDialogDesc.textContent = hasConflict ? text.exitDialogConflict : text.exitDialogMessage;
    ui.exitSaveBtn.hidden = hasConflict;
    setBackgroundInert(true);
    ui.exitDialog.inert = false;
    ui.exitDialog.setAttribute('aria-hidden', 'false');
    ui.exitDialog.dataset.open = 'true';
    (hasConflict ? ui.exitCloseBtn : ui.exitSaveBtn).focus();
  };

  const stopForDisconnect = (allowAutoClose: boolean, closeReason?: string) => {
    if (stopped) return;
    reconcileDirtyState();
    stopped = true;
    clearSaveTimer();
    closeExitDialog(false);
    setMoreMenuOpen(false);
    disconnectSocket?.(closeReason);
    disconnectSocket = null;
    ui.bannerEl.hidden = true;
    document.title = `[${text.stopped}] ${initialFile.filename} - wedit`;
    ui.saveBtn.hidden = true;
    ui.autoSaveBtn.hidden = true;
    ui.help.hidden = true;
    ui.status.hidden = false;
    ui.status.dataset.state = 'disconnected';
    ui.status.innerHTML = DISCONNECTED_ICON + `<span>${text.disconnected}</span>`;
    ui.status.title = text.disconnectedTitle;
    ui.exitBtn.disabled = true;

    const unsaved = hasUnsavedChanges();
    renderDisconnectBanner(unsaved);
    if (!unsaved && allowAutoClose) {
      // Attempt to close the tab (browsers may block this for non-script-opened tabs).
      window.close();
    }
  };

  const updateExitButton = () => {
    ui.exitBtn.disabled = stopped || exiting || saveStatus === 'saving';
  };

  const setSaveStatus = (next: SaveStatus) => {
    if (stopped) return;
    saveStatus = next;
    ui.status.hidden = !!pendingExternal || next === 'dirty';
    ui.status.dataset.state = next;
    ui.status.innerHTML = SAVE_ICONS[next] + `<span class="wedit-status-label">${text[next]}</span>`;
    ui.saveBtn.hidden = !!pendingExternal || (next !== 'dirty' && next !== 'error');
    const action = next === 'error' ? text.retry : text.dirty;
    ui.saveBtn.title = `${action} (Ctrl+S / Cmd+S)`;
    ui.saveBtn.setAttribute('aria-label', action);
    ui.saveBtn.innerHTML = SAVE_ICONS.dirty + `<span class="wedit-status-label">${action}</span>`;
    updateExitButton();
  };

  const clearSaveTimer = () => {
    if (saveTimer !== null) {
      window.clearTimeout(saveTimer);
      saveTimer = null;
    }
  };

  const reconcileDirtyState = () => {
    if (composing || stopped || !editor || pendingExternal || savingContent !== null || !isDirty) {
      return;
    }
    if (editor.isUnchanged(lastSavedContent)) {
      isDirty = false;
      setSaveStatus('saved');
    }
  };

  let autoSave = shouldAutoSave(initialFile.config?.auto_save, initialFile.filename);
  // Auto-save handles dirty reconciliation via saveNow(); when off, debounce a lightweight equality check.
  const scheduleAfterEdit = () => {
    clearSaveTimer();
    saveTimer = window.setTimeout(
      () => {
        saveTimer = null;
        if (autoSave) {
          void saveNow(false);
        } else {
          reconcileDirtyState();
        }
      },
      autoSave ? AUTO_SAVE_DELAY_MS : DIRTY_CHECK_DELAY_MS,
    );
  };

  const saveNow = async (force: boolean, snapshot?: string): Promise<boolean> => {
    clearSaveTimer();
    if (composing || stopped || !editor || pendingExternal || (!force && !isDirty)) return false;
    if (savingContent !== null) {
      if (force) resaveRequested = true;
      return false;
    }

    if (!force && editor.isUnchanged(lastSavedContent)) {
      isDirty = false;
      setSaveStatus('saved');
      return true;
    }

    const saveBaseline = snapshot === undefined ? editor.captureSaveBaseline() : null;
    const contentToSave = snapshot ?? saveBaseline?.content ?? editor.getContent();

    if (!force && contentToSave === lastSavedContent) {
      isDirty = false;
      setSaveStatus('saved');
      return true;
    }

    // While the PUT is pending, isDirty tracks edits made after this snapshot.
    ++refreshId;
    savingContent = contentToSave;
    isDirty = false;
    setSaveStatus('saving');

    let succeeded = false;
    try {
      const result = await saveFile(contentToSave, baseVersion, force);
      if (!result) {
        isDirty = true;
        resaveRequested = false;
        deferredVersion = undefined;
        setSaveStatus('dirty');
        return false;
      }
      ui.bannerEl.hidden = true;
      lastSavedContent = contentToSave;
      baseVersion = result.version;
      if (saveBaseline) {
        editor.commitSaveBaseline(saveBaseline);
      } else {
        editor.markSaved(contentToSave);
      }
      succeeded = true;

      // If user kept editing while save request was in flight, stay dirty & re-debounce
      if (isDirty) {
        setSaveStatus('dirty');
        if (!resaveRequested) {
          scheduleAfterEdit();
        }
      } else {
        isDirty = false;
        setSaveStatus('saved');
      }
    } catch (err) {
      isDirty = true;
      if (err instanceof SessionMismatchError) {
        stopForDisconnect(false);
        return false;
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
    return succeeded;
  };

  const exitNow = async (mode: 'direct' | 'save' | 'discard'): Promise<void> => {
    if (stopped || exiting || savingContent !== null) return;
    exiting = true;
    updateExitButton();
    try {
      if (mode === 'save') {
        const ok = await saveNow(true);
        if (!ok || hasUnsavedChanges()) return;
      } else if (mode === 'discard') {
        clearSaveTimer();
        isDirty = false;
        pendingExternal = null;
        saveStatus = 'saved';
      }
      void exitSession(mode === 'save' ? 'saved' : 'closed').catch(() => {});
      stopForDisconnect(true, 'exit-saved');
    } catch (err) {
      if (err instanceof SessionMismatchError) {
        stopForDisconnect(false);
        return;
      }
      setSaveStatus('error');
    } finally {
      exiting = false;
      if (!stopped) updateExitButton();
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
    if (isDirty) scheduleAfterEdit();
    if (deferredVersion !== null && savingContent === null) {
      const version = deferredVersion;
      deferredVersion = null;
      void refreshFile(version);
    }
  };
  appRoot.addEventListener('compositionend', finishComposition, true);
  appRoot.addEventListener('focusout', finishComposition, true);

  const renderHistoryButtons = (state: HistoryState) => {
    ui.undoBtn.disabled = !state.canUndo;
    ui.redoBtn.disabled = !state.canRedo;
  };

  const handleUserChange = () => {
    isDirty = true;
    if (stopped) {
      renderDisconnectBanner(true);
      return;
    }
    if (saveStatus !== 'dirty') setSaveStatus('dirty');
    if (!composing) scheduleAfterEdit();
  };

  const renderShortcuts = (mode: EditorMode) => {
    ui.shortcuts.innerHTML = shortcutRows(mode, /Mac|iPhone|iPad/.test(navigator.platform));
    ui.help.hidden = false;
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
      onHistoryChange: renderHistoryButtons,
    });

    await markdown.mount();
    editor = markdown;
    ui.wysiwygHost.hidden = false;
    ui.modeBtn.hidden = false;

    // Mode toggle: WYSIWYG <-> Source
    const renderModeButton = (mode: EditorMode) => {
      const label = mode === 'wysiwyg' ? text.source : text.visual;
      const shortLabel = mode === 'wysiwyg' ? text.sourceShort : text.visualShort;
      ui.modeBtn.setAttribute('aria-pressed', String(mode === 'source'));
      ui.modeBtn.title = label;
      ui.modeBtn.setAttribute('aria-label', label);
      ui.modeBtn.innerHTML = SOURCE_ICON + `<span class="wedit-menu-label">${shortLabel}</span>`;
      ui.wrapBtn.hidden = mode !== 'source';
      renderShortcuts(mode);
    };
    renderModeButton('wysiwyg');

    ui.modeBtn.addEventListener('click', () => {
      if (ui.modeBtn.disabled) return;
      setMoreMenuOpen(false);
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
    ui.wrapBtn.hidden = false;
    renderShortcuts('source');
    editor = mountSourceFile(
      ui.sourceHost,
      ui.langSlot,
      initialFile.filename,
      initialFile.content,
      handleUserChange,
      renderHistoryButtons,
    );
  }

  ui.undoBtn.hidden = false;
  ui.redoBtn.hidden = false;
  renderHistoryButtons(editor.getHistoryState());
  ui.undoBtn.addEventListener('click', () => {
    if (!editor || ui.undoBtn.disabled) return;
    editor.undo();
    renderHistoryButtons(editor.getHistoryState());
  });
  ui.redoBtn.addEventListener('click', () => {
    if (!editor || ui.redoBtn.disabled) return;
    editor.redo();
    renderHistoryButtons(editor.getHistoryState());
  });

  const renderWrapButton = (enabled: boolean) => {
    ui.wrapBtn.setAttribute('aria-checked', String(enabled));
  };
  renderWrapButton(editor.isSourceLineWrapping());
  ui.wrapBtn.addEventListener('click', () => {
    if (!editor) return;
    const next = !editor.isSourceLineWrapping();
    editor.setSourceLineWrapping(next);
    renderWrapButton(next);
  });

  ui.loadingEl.hidden = true;
  setSaveStatus('saved');

  ui.autoSaveBtn.hidden = false;
  ui.autoSaveBtn.setAttribute('aria-checked', String(autoSave));
  ui.autoSaveBtn.addEventListener('click', () => {
    autoSave = !autoSave;
    ui.autoSaveBtn.setAttribute('aria-checked', String(autoSave));
    if (isDirty && !composing && !pendingExternal) scheduleAfterEdit();
  });

  ui.saveBtn.addEventListener('click', () => {
    void saveNow(true);
  });

  ui.exitBtn.addEventListener('click', () => {
    if (stopped || exiting || savingContent !== null) return;
    reconcileDirtyState();
    if (hasUnsavedChanges()) {
      openExitDialog();
    } else {
      void exitNow('direct');
    }
  });

  ui.exitCloseBtn.addEventListener('click', () => closeExitDialog());
  ui.exitDialog.addEventListener('click', (event) => {
    if (event.target === ui.exitDialog) closeExitDialog();
  });
  ui.exitDiscardBtn.addEventListener('click', () => {
    closeExitDialog(false);
    void exitNow('discard');
  });
  ui.exitSaveBtn.addEventListener('click', () => {
    closeExitDialog(false);
    void exitNow('save');
  });

  window.addEventListener('keydown', (event) => {
    if (event.key === 'Tab' && isExitDialogOpen()) {
      const first = ui.exitCloseBtn;
      const last = ui.exitSaveBtn.hidden ? ui.exitDiscardBtn : ui.exitSaveBtn;
      if (document.activeElement === (event.shiftKey ? first : last)) {
        event.preventDefault();
        (event.shiftKey ? last : first).focus();
      }
      return;
    }
    if (event.key === 'Escape') {
      if (isExitDialogOpen()) {
        event.preventDefault();
        closeExitDialog();
        return;
      }
      // Let the native Escape action dismiss the theme or language popover first.
      if (ui.moreGroup.querySelector(':popover-open')) return;
      if (ui.moreGroup.dataset.open === 'true') {
        event.preventDefault();
        setMoreMenuOpen(false);
        ui.moreBtn.focus();
        return;
      }
    }
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
      event.preventDefault();
      if (isExitDialogOpen()) return;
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
    reconcileDirtyState();
    if (hasUnsavedChanges()) {
      event.preventDefault();
      event.returnValue = '';
    }
  });

  // Reuse the copy action across mutually exclusive file warnings.
  const showFileWarning = (message: string, readFailed: boolean) => {
    ui.bannerEl.querySelector('span')!.textContent = message;
    ui.readBtn.hidden = !readFailed;
    ui.reloadBtn.hidden = ui.keepBtn.hidden = readFailed;
    ui.readBtn.before(ui.copyContentBtn);
    resetCopyButton();
    ui.copyContentBtn.hidden = false;
    ui.bannerEl.hidden = false;
  };

  ui.readBtn.addEventListener('click', async () => {
    ui.readBtn.disabled = true;
    try {
      await refreshFile();
    } finally {
      ui.readBtn.disabled = false;
    }
  });

  ui.copyContentBtn.addEventListener('click', () => {
    const content = editor ? editor.getContent() : lastSavedContent;
    void copyText(content).then((copied) => {
      if (copyFeedbackTimer !== null) window.clearTimeout(copyFeedbackTimer);
      ui.copyContentBtn.dataset.copyState = copied ? 'copied' : 'error';
      ui.copyContentBtn.innerHTML = (copied ? SAVE_ICONS.saved : SAVE_ICONS.error)
        + (copied ? text.copied : text.copyFailed);
      copyFeedbackTimer = window.setTimeout(() => {
        copyFeedbackTimer = null;
        resetCopyButton();
      }, COPY_FEEDBACK_MS);
    });
  });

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

  ui.keepBtn.addEventListener('click', () => {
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
    if (version === baseVersion && !pendingExternal && ui.bannerEl.hidden) return;
    let disk: FilePayload;
    try {
      disk = await fetchFile();
    } catch (err) {
      if (err instanceof SessionMismatchError) {
        stopForDisconnect(false);
        return;
      }
      if (id === refreshId && !stopped) showFileWarning(text.refreshFailed, true);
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
      if (isDirty) scheduleAfterEdit();
      return;
    }

    clearSaveTimer();
    const deleted = disk.version === 'missing';
    const unchanged = !isDirty || editor.isUnchanged(lastSavedContent);
    const current = unchanged ? lastSavedContent : editor.getContent();
    if (!deleted && (unchanged || current === disk.content)) {
      if (current !== disk.content) {
        editor.applyExternalContent(disk.content);
      } else {
        editor.markSaved(disk.content);
      }
      lastSavedContent = disk.content;
      baseVersion = disk.version;
      isDirty = false;
      pendingExternal = null;
      ui.bannerEl.hidden = true;
      setSaveStatus('saved');
      return;
    }

    pendingExternal = disk;
    ui.reloadBtn.textContent = deleted ? text.discard : text.useDisk;
    ui.keepBtn.textContent = deleted ? text.recreate : text.keepEdits;
    showFileWarning(deleted ? text.deleted : text.conflict, false);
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
