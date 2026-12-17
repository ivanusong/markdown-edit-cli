import { text } from './i18n.ts';
import { detectLanguage, languages } from './languages.ts';
import { loadWrapPreference, saveWrapPreference } from './editor-preferences.ts';
import { SourceEditorController, type HistoryState } from './source-editor.ts';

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
  trigger.textContent = (language?.name ?? text.plainText) + ' ▾';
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
        trigger.textContent = name + ' ▾';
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
