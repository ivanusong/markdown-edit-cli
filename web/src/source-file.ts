import { text } from './i18n.ts';
import { detectLanguage, languages } from './languages.ts';
import { loadWrapPreference, saveWrapPreference } from './editor-preferences.ts';
import { SourceEditorController, type HistoryState } from './source-editor.ts';

const LANG_ICON = '<svg class="wedit-lang-icon" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 3H7a2 2 0 0 0-2 2v5a2 2 0 0 1-2 2 2 2 0 0 1 2 2v5c0 1.1.9 2 2 2h1 M16 21h1a2 2 0 0 0 2-2v-5c0-1.1.9-2 2-2a2 2 0 0 1-2-2V5a2 2 0 0 0-2-2h-1"/></svg>';
const CHEVRONS_ICON = '<svg class="wedit-lang-caret" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m7 15 5 5 5-5"/><path d="m7 9 5-5 5 5"/></svg>';

export function mountSourceFile(
  host: HTMLElement,
  langSlot: HTMLElement,
  filename: string,
  initialValue: string,
  onChange: () => void,
  onHistoryChange?: (state: HistoryState) => void,
) {
  const language = detectLanguage(filename);
  let lastEdit = 0;
  let wrap = loadWrapPreference();
  const source = new SourceEditorController({
    parent: host.querySelector<HTMLElement>('.wedit-source-editor')!,
    initialValue,
    language,
    lineWrapping: wrap,
    onUserChange() {
      lastEdit = Date.now();
      onChange();
    },
    onHistoryChange,
  });

  const trigger = document.createElement('button');
  trigger.type = 'button';
  trigger.className = 'wedit-btn wedit-lang-btn';
  trigger.title = text.findLanguage;
  const triggerLabel = document.createElement('span');
  triggerLabel.className = 'wedit-lang-label';
  const renderLangLabel = (name: string) => {
    triggerLabel.textContent = name;
  };
  renderLangLabel(language?.name ?? text.plainText);
  trigger.innerHTML = LANG_ICON;
  trigger.append(triggerLabel);
  trigger.insertAdjacentHTML('beforeend', CHEVRONS_ICON);
  const menu = document.createElement('div');
  menu.className = 'wedit-fm-menu wedit-languages';
  menu.popover = 'auto';
  trigger.popoverTargetElement = menu;
  const search = document.createElement('input');
  search.placeholder = text.findLanguage;
  search.setAttribute('aria-label', search.placeholder);
  search.autofocus = true;
  const list = document.createElement('div');
  menu.append(search, list);
  langSlot.replaceWith(trigger, menu);
  const choices = [null, ...languages.slice().sort((a, b) => a.name.localeCompare(b.name))];
  function filter() {
    const query = search.value.trim().toLowerCase().replace(/^\./, '');
    list.replaceChildren();
    menu.scrollTop = 0;
    for (const lang of choices) {
      const name = lang?.name ?? text.plainText;
      const terms = [name, ...(lang?.alias ?? []), ...(lang?.extensions ?? [])];
      if (!terms.some(term => term.toLowerCase().includes(query))) continue;
      const item = document.createElement('button');
      item.className = 'wedit-fm-menu-item';
      item.textContent = name;
      item.onclick = () => {
        renderLangLabel(name);
        void source.setLanguage(lang);
        menu.hidePopover();
        source.focus();
      };
      if (query && terms.some(term => term.toLowerCase() === query)) list.prepend(item);
      else list.append(item);
    }
  }
  menu.onbeforetoggle = event => {
    if (event.newState !== 'open') return;
    const rect = trigger.getBoundingClientRect();
    menu.style.top = rect.bottom + 4 + 'px';
    menu.style.right = Math.max(12, window.innerWidth - rect.right) + 'px';
    search.value = '';
    filter();
  };
  search.oninput = filter;
  search.onkeydown = event => {
    if (event.key === 'Enter' && !event.isComposing) menu.querySelector('button')?.click();
  };

  return {
    getContent: () => source.getValue(),
    isUnchanged: (savedContent: string) => source.getValue() === savedContent,
    captureSaveBaseline: () => ({ content: source.getValue(), doc: null, fmState: null }),
    commitSaveBaseline: () => {},
    markSaved: () => {},
    applyExternalContent: (content: string) => source.setValue(content),
    getHistoryState: () => source.getHistoryState(),
    undo: () => source.undo(),
    redo: () => source.redo(),
    isSourceLineWrapping: () => wrap,
    setSourceLineWrapping(enabled: boolean) {
      wrap = enabled;
      saveWrapPreference(enabled);
      source.setLineWrapping(enabled);
    },
    scrollToCursor(line: number) {
      if (Date.now() - lastEdit >= 1500) source.scrollToLine(line);
    },
    prepareForPrint() {
      const pre = document.createElement('pre');
      pre.style.whiteSpace = 'pre-wrap';
      pre.textContent = source.getValue();
      host.after(pre);
      return () => pre.remove();
    },
  };
}
