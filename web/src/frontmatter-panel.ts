import {
  addFrontmatterField,
  changeFrontmatterFieldType,
  deleteFrontmatterField,
  parseFrontmatterModel,
  renameFrontmatterFieldKey,
  setFrontmatterFieldValue,
  type EditableFrontmatterKind,
  type FrontmatterFieldModel,
  type FrontmatterFieldType,
  type FrontmatterModel,
  type FrontmatterParts,
} from './frontmatter.ts';
import { formatFrontmatterDeleted, text } from './i18n.ts';

const SVG_OPEN =
  '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">';

const ICONS = {
  chevron: `${SVG_OPEN}<path d="m9 6 6 6-6 6"/></svg>`,
  x: `${SVG_OPEN}<path d="M6 6l12 12M18 6 6 18"/></svg>`,
  plus: `${SVG_OPEN}<path d="M12 5v14M5 12h14"/></svg>`,
  check: `${SVG_OPEN}<path d="m5 12 4 4L19 6"/></svg>`,
  trash: `${SVG_OPEN}<path d="M3 6h18M8 6V4h8v2M19 6l-1 14H6L5 6M10 11v5M14 11v5"/></svg>`,
  text: `${SVG_OPEN}<path d="M5 6h14M12 6v12M9 18h6"/></svg>`,
  tags: `${SVG_OPEN}<path d="M20.6 13.4 13.4 20.6a2 2 0 0 1-2.8 0L2 12V2h10l8.6 8.6a2 2 0 0 1 0 2.8Z"/><circle cx="7" cy="7" r="1.1"/></svg>`,
  date: `${SVG_OPEN}<rect x="3" y="5" width="18" height="16" rx="2"/><path d="M16 3v4M8 3v4M3 11h18"/></svg>`,
  bool: `${SVG_OPEN}<rect x="2.5" y="6" width="19" height="12" rx="6"/><circle cx="8.5" cy="12" r="2.6" fill="currentColor" stroke="none"/></svg>`,
  complex: `${SVG_OPEN}<path d="M8 3H6a2 2 0 0 0-2 2v4a2 2 0 0 1-2 2 2 2 0 0 1 2 2v4a2 2 0 0 0 2 2h2M16 3h2a2 2 0 0 1 2 2v4a2 2 0 0 0 2 2 2 2 0 0 0-2 2v4a2 2 0 0 1-2 2h-2"/></svg>`,
} as const;

export type FrontmatterPanelOptions = {
  host: HTMLElement;
  parts: FrontmatterParts;
  /** Called on user edits only with the latest raw YAML string. */
  onChange: (rawYaml: string) => void;
  /** Move focus to the start of the Milkdown body. */
  onBodyFocus: () => void;
};

type PanelView = 'visual' | 'yaml';

/** Stable non-cryptographic hash used only to pick one of six Morandi pill palettes. */
export function tagColorIndex(tag: string): number {
  let hash = 2166136261;
  for (let i = 0; i < tag.length; i += 1) {
    hash ^= tag.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0) % 6;
}

function make<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  return node;
}

function escapeHtml(textValue: string): string {
  return textValue
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function spanHtml(className: string, value: string): string {
  return `<span class="${className}">${escapeHtml(value)}</span>`;
}

function splitYamlComment(line: string): [string, string] {
  let single = false;
  let double = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    if (double) {
      if (ch === '\\') i += 1;
      else if (ch === '"') double = false;
      continue;
    }
    if (single) {
      if (ch === "'") {
        if (line[i + 1] === "'") i += 1;
        else single = false;
      }
      continue;
    }
    if (ch === '"') {
      double = true;
      continue;
    }
    if (ch === "'") {
      single = true;
      continue;
    }
    if (ch === '#' && (i === 0 || /\s/.test(line[i - 1]!))) {
      return [line.slice(0, i), line.slice(i)];
    }
  }
  return [line, ''];
}

function findMappingColon(line: string): number {
  let single = false;
  let double = false;
  let depth = 0;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    if (double) {
      if (ch === '\\') i += 1;
      else if (ch === '"') double = false;
      continue;
    }
    if (single) {
      if (ch === "'") {
        if (line[i + 1] === "'") i += 1;
        else single = false;
      }
      continue;
    }
    if (ch === '"') {
      double = true;
      continue;
    }
    if (ch === "'") {
      single = true;
      continue;
    }
    if (ch === '[' || ch === '{') {
      depth += 1;
      continue;
    }
    if (ch === ']' || ch === '}') {
      depth = Math.max(0, depth - 1);
      continue;
    }
    if (ch === ':' && depth === 0 && (i + 1 === line.length || /\s/.test(line[i + 1]!))) {
      return i;
    }
  }
  return -1;
}

function highlightYamlValue(value: string): string {
  let out = '';
  let i = 0;
  while (i < value.length) {
    const ch = value[i]!;
    if (/\s/.test(ch)) {
      out += ch;
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const quote = ch;
      let end = i + 1;
      while (end < value.length) {
        const current = value[end]!;
        if (quote === '"' && current === '\\') {
          end += 2;
          continue;
        }
        if (current === quote) {
          if (quote === "'" && value[end + 1] === "'") {
            end += 2;
            continue;
          }
          end += 1;
          break;
        }
        end += 1;
      }
      out += spanHtml('wedit-fm-yaml-str', value.slice(i, end));
      i = end;
      continue;
    }
    if ('[]{},:'.includes(ch)) {
      out += spanHtml('wedit-fm-yaml-punct', ch);
      i += 1;
      continue;
    }
    const rest = value.slice(i);
    if ((ch === '&' || ch === '*') && /^[&*][A-Za-z0-9_-]+/.test(rest)) {
      const match = /^[&*][A-Za-z0-9_-]+/.exec(rest)![0];
      out += spanHtml('wedit-fm-yaml-anchor', match);
      i += match.length;
      continue;
    }
    if (ch === '!' && /^![^\s,\]}"']+/.test(rest)) {
      const match = /^![^\s,\]}"']+/.exec(rest)![0];
      out += spanHtml('wedit-fm-yaml-key', match);
      i += match.length;
      continue;
    }
    if ((ch === '|' || ch === '>') && /^[|>][+-]?\d*/.test(rest)) {
      const match = /^[|>][+-]?\d*/.exec(rest)![0];
      out += spanHtml('wedit-fm-yaml-key', match);
      i += match.length;
      continue;
    }
    const dateMatch = /^\d{4}-\d{2}-\d{2}(?=$|[\s,\]}"'])/.exec(rest);
    if (dateMatch) {
      out += spanHtml('wedit-fm-yaml-num', dateMatch[0]);
      i += dateMatch[0].length;
      continue;
    }
    const numMatch = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?(?=$|[\s,\]}"'])/.exec(rest);
    if (numMatch) {
      out += spanHtml('wedit-fm-yaml-num', numMatch[0]);
      i += numMatch[0].length;
      continue;
    }
    if (ch === '~' && (i + 1 === value.length || /[\s,\]}]/.test(value[i + 1]!))) {
      out += spanHtml('wedit-fm-yaml-null', '~');
      i += 1;
      continue;
    }
    const wordMatch = /^[A-Za-z_][A-Za-z0-9_.-]*/.exec(rest);
    if (wordMatch) {
      const word = wordMatch[0]!;
      const lower = word.toLowerCase();
      if (lower === 'true' || lower === 'false') {
        out += spanHtml('wedit-fm-yaml-bool', word);
      } else if (lower === 'null') {
        out += spanHtml('wedit-fm-yaml-null', word);
      } else {
        out += escapeHtml(word);
      }
      i += word.length;
      continue;
    }
    out += escapeHtml(ch);
    i += 1;
  }
  return out;
}

function highlightYamlLine(line: string): string {
  const [code, comment] = splitYamlComment(line);
  let out = '';
  let rest = code;

  const wsMatch = /^\s*/.exec(rest)!;
  out += wsMatch[0];
  rest = rest.slice(wsMatch[0].length);

  const listMatch = /^-\s+/.exec(rest);
  if (listMatch) {
    out += spanHtml('wedit-fm-yaml-punct', '-');
    out += listMatch[0].slice(1);
    rest = rest.slice(listMatch[0].length);
  }

  const colon = findMappingColon(rest);
  if (colon > 0) {
    const keyPart = rest.slice(0, colon);
    const keyMatch = /^(\s*)([\s\S]*?)(\s*)$/.exec(keyPart)!;
    out += keyMatch[1];
    out += spanHtml('wedit-fm-yaml-key', keyMatch[2]!);
    out += keyMatch[3];
    out += spanHtml('wedit-fm-yaml-punct', ':');
    out += highlightYamlValue(rest.slice(colon + 1));
  } else {
    out += highlightYamlValue(rest);
  }

  if (comment) out += spanHtml('wedit-fm-yaml-comment', comment);
  return out;
}

/**
 * Zero-dependency YAML syntax highlighter for the `<pre>` mirror layer.
 * Preserves the input text character-for-character (HTML-escaped) so the
 * transparent textarea overlay stays pixel-aligned.
 */
export function highlightYaml(raw: string): string {
  const lines = raw.split('\n');
  let out = '';
  for (let i = 0; i < lines.length; i += 1) {
    out += highlightYamlLine(lines[i]!);
    if (i < lines.length - 1) out += '\n';
  }
  return out;
}

export class FrontmatterPanel {
  private readonly host: HTMLElement;
  private readonly onChange: (rawYaml: string) => void;
  private readonly onBodyFocus: () => void;

  private rawYaml = '';
  private model: FrontmatterModel = { valid: true, isMap: true, error: null, fields: [] };
  private expanded = false;
  private yamlMode = false;
  private currentView: PanelView = 'visual';

  private readonly root: HTMLDivElement;
  private readonly headerEl: HTMLDivElement;
  private readonly toggleBtn: HTMLButtonElement;
  private readonly chevronEl: HTMLSpanElement;
  private readonly countEl: HTMLSpanElement;
  private readonly summaryEl: HTMLSpanElement;
  private readonly yamlBtn: HTMLButtonElement;
  private readonly collapseEl: HTMLDivElement;
  private readonly dividerEl: HTMLDivElement;
  private readonly visualEl: HTMLDivElement;
  private readonly fieldsEl: HTMLDivElement;
  private readonly addBtn: HTMLButtonElement;
  private readonly yamlViewEl: HTMLDivElement;
  private readonly yamlPreEl: HTMLPreElement;
  private readonly yamlCodeEl: HTMLElement;
  private readonly yamlInputEl: HTMLTextAreaElement;
  private readonly yamlHintEl: HTMLDivElement;

  private menuEl: HTMLDivElement | null = null;
  private menuTrigger: HTMLButtonElement | null = null;
  private menuCleanup: (() => void) | null = null;

  private toastEl: HTMLDivElement | null = null;
  private toastTimer: number | null = null;
  private toastHideTimer: number | null = null;
  private undoSnapshot: string | null = null;
  private readonly leaveTimers = new Set<number>();
  private flipCleanup: (() => void) | null = null;
  private toastDelayTimer: number | null = null;

  constructor(options: FrontmatterPanelOptions) {
    this.host = options.host;
    this.onChange = options.onChange;
    this.onBodyFocus = options.onBodyFocus;

    this.root = make('div', 'wedit-fm');
    this.root.dataset.expanded = 'false';
    this.root.dataset.view = 'visual';

    this.headerEl = make('div', 'wedit-fm-header');
    this.toggleBtn = make('button', 'wedit-fm-toggle');
    this.toggleBtn.type = 'button';
    this.toggleBtn.setAttribute('aria-controls', 'wedit-fm-collapse');
    this.toggleBtn.setAttribute('aria-expanded', 'false');
    this.toggleBtn.setAttribute('aria-label', text.fmToggle);
    this.chevronEl = make('span', 'wedit-fm-chevron');
    this.chevronEl.innerHTML = ICONS.chevron;
    const titleEl = make('span', 'wedit-fm-title');
    titleEl.textContent = text.fmProperties;
    this.countEl = make('span', 'wedit-fm-count');
    this.summaryEl = make('span', 'wedit-fm-summary');
    this.toggleBtn.append(this.chevronEl, titleEl, this.countEl, this.summaryEl);

    this.yamlBtn = make('button', 'wedit-fm-yaml-btn');
    this.yamlBtn.type = 'button';
    this.yamlBtn.textContent = text.fmYaml;
    this.yamlBtn.title = text.fmEditYaml;
    this.yamlBtn.setAttribute('aria-label', text.fmEditYaml);
    this.yamlBtn.setAttribute('aria-pressed', 'false');
    this.headerEl.append(this.toggleBtn, this.yamlBtn);

    this.collapseEl = make('div', 'wedit-fm-collapse');
    this.collapseEl.id = 'wedit-fm-collapse';
    this.collapseEl.setAttribute('aria-hidden', 'true');
    this.collapseEl.inert = true;
    const collapseInner = make('div', 'wedit-fm-collapse-inner');

    this.visualEl = make('div', 'wedit-fm-visual');
    this.fieldsEl = make('div', 'wedit-fm-fields');
    this.addBtn = make('button', 'wedit-fm-add');
    this.addBtn.type = 'button';
    const addIcon = make('span', 'wedit-fm-add-icon');
    addIcon.innerHTML = ICONS.plus;
    const addLabel = make('span', 'wedit-fm-add-label');
    addLabel.textContent = text.fmAddProperty;
    this.addBtn.append(addIcon, addLabel);
    this.visualEl.append(this.fieldsEl, this.addBtn);

    this.yamlViewEl = make('div', 'wedit-fm-yaml-view');
    this.yamlViewEl.hidden = true;
    const yamlShell = make('div', 'wedit-fm-yaml-shell');
    this.yamlPreEl = make('pre', 'wedit-fm-yaml-pre');
    this.yamlPreEl.setAttribute('aria-hidden', 'true');
    this.yamlCodeEl = make('code');
    this.yamlPreEl.append(this.yamlCodeEl);
    this.yamlInputEl = make('textarea', 'wedit-fm-yaml-input');
    this.yamlInputEl.setAttribute('spellcheck', 'false');
    this.yamlInputEl.setAttribute('autocapitalize', 'off');
    this.yamlInputEl.setAttribute('autocomplete', 'off');
    this.yamlInputEl.setAttribute('autocorrect', 'off');
    this.yamlInputEl.setAttribute('wrap', 'soft');
    this.yamlInputEl.rows = 1;
    this.yamlInputEl.setAttribute('aria-label', text.fmYaml);
    yamlShell.append(this.yamlPreEl, this.yamlInputEl);
    this.yamlHintEl = make('div', 'wedit-fm-yaml-hint');
    this.yamlHintEl.hidden = true;
    this.yamlHintEl.setAttribute('role', 'status');
    this.yamlViewEl.append(yamlShell, this.yamlHintEl);

    collapseInner.append(this.visualEl, this.yamlViewEl);
    this.collapseEl.append(collapseInner);
    this.dividerEl = make('div', 'wedit-fm-divider');
    this.dividerEl.setAttribute('aria-hidden', 'true');
    this.root.append(this.headerEl, this.collapseEl, this.dividerEl);
    this.host.append(this.root);

    this.toggleBtn.addEventListener('click', () => {
      this.setExpanded(!this.expanded);
    });
    this.yamlBtn.addEventListener('click', (event) => {
      event.stopPropagation();
      this.toggleYamlView();
    });
    this.addBtn.addEventListener('click', () => {
      this.addProperty();
    });
    this.fieldsEl.addEventListener('click', this.handleFieldsClick);
    this.fieldsEl.addEventListener('input', this.handleFieldsInput);
    this.fieldsEl.addEventListener('keydown', this.handleFieldsKeyDown);
    this.fieldsEl.addEventListener('focusout', this.handleFieldsFocusOut);
    this.fieldsEl.addEventListener('mousedown', this.handleRowControlMouseDown);
    this.yamlInputEl.addEventListener('input', this.handleYamlInput);
    this.yamlInputEl.addEventListener('keydown', this.handleYamlKeyDown);

    this.setFrontmatter(options.parts, true);
  }

  /** Replace the displayed frontmatter while preserving session expand/raw preferences. */
  setFrontmatter(parts: FrontmatterParts, initial = false): void {
    if (!parts.hasFrontmatter) {
      this.host.hidden = true;
      this.expanded = false;
      this.yamlMode = false;
      this.currentView = 'visual';
      this.rawYaml = '';
      this.model = { valid: true, isMap: true, error: null, fields: [] };
      this.closeMenu();
      this.clearToast();
      this.clearLeaveTimers();
      this.fieldsEl.replaceChildren();
      this.setExpandedDom(false);
      return;
    }

    if (!initial && !this.host.hidden && parts.frontmatter === this.rawYaml) {
      return;
    }

    this.host.hidden = false;
    this.rawYaml = parts.frontmatter;
    this.model = parseFrontmatterModel(this.rawYaml);
    const usable = this.model.valid && this.model.isMap;
    this.currentView = this.yamlMode || !usable ? 'yaml' : 'visual';
    // Invalid/non-map YAML opens directly in the raw fallback on first load; valid
    // documents start collapsed and later refreshes preserve the session state.
    if (initial && !usable) this.expanded = true;
    this.closeMenu();
    this.clearToast();
    this.clearLeaveTimers();
    this.setExpandedDom(this.expanded);
    this.renderAll();
  }

  /** Move focus into the last field's value control (or YAML end), if open. */
  focusLastField(): boolean {
    if (!this.expanded) return false;
    if (this.currentView === 'yaml') {
      this.yamlInputEl.focus();
      const end = this.yamlInputEl.value.length;
      this.yamlInputEl.setSelectionRange(end, end);
      return true;
    }
    if (!this.model.valid || !this.model.isMap || this.model.fields.length === 0) return false;
    const index = this.model.fields.length - 1;
    return this.focusRowControl(index, 'value');
  }

  /** Close menus/toasts when the editor leaves WYSIWYG mode or reloads externally. */
  dismissTransient(): void {
    this.closeMenu();
    this.clearToast();
  }

  destroy(): void {
    this.closeMenu();
    this.clearToast();
    this.clearLeaveTimers();
    this.root.remove();
  }

  private setExpandedDom(next: boolean): void {
    this.root.dataset.expanded = String(next);
    this.toggleBtn.setAttribute('aria-expanded', String(next));
    this.collapseEl.inert = !next;
    this.collapseEl.setAttribute('aria-hidden', String(!next));
  }

  private setExpanded(next: boolean): void {
    if (this.expanded === next) return;
    this.expanded = next;
    this.setExpandedDom(next);
    if (!next) {
      this.finishFlip();
      this.closeMenu();
    } else if (this.currentView === 'yaml') {
      this.autoGrowYaml();
    }
  }

  private renderAll(): void {
    this.root.dataset.view = this.currentView;
    this.renderHeader();
    if (this.currentView === 'visual') {
      this.visualEl.hidden = false;
      this.yamlViewEl.hidden = true;
      this.renderFields();
    } else {
      this.visualEl.hidden = true;
      this.yamlViewEl.hidden = false;
      this.syncYamlView(true);
    }
  }

  private renderHeader(): void {
    const usable = this.model.valid && this.model.isMap;
    this.countEl.textContent = usable ? String(this.model.fields.length) : '!';
    if (usable) this.countEl.removeAttribute('data-invalid');
    else this.countEl.dataset.invalid = 'true';
    this.renderSummary();

    const yamlActive = this.currentView === 'yaml';
    this.yamlBtn.setAttribute('aria-pressed', String(yamlActive));
    const canReturn = yamlActive && usable;
    this.yamlBtn.disabled = yamlActive && !usable;
    const title = canReturn ? text.fmBackToVisual : text.fmEditYaml;
    this.yamlBtn.title = title;
    this.yamlBtn.setAttribute('aria-label', title);
  }

  private renderSummary(): void {
    this.summaryEl.replaceChildren();
    if (!this.model.valid || !this.model.isMap) {
      this.summaryEl.hidden = true;
      return;
    }

    const dates: string[] = [];
    const tags: string[] = [];
    for (const field of this.model.fields) {
      if (field.type === 'date' && typeof field.value === 'string' && field.value) {
        dates.push(field.value);
      }
      if (field.type === 'tags' && Array.isArray(field.value)) {
        for (const tag of field.value) {
          if (tags.length >= 3) break;
          tags.push(tag);
        }
      }
    }

    for (const date of dates) {
      const span = make('span', 'wedit-fm-summary-date');
      span.textContent = date;
      this.summaryEl.append(span);
    }
    for (const tag of tags) {
      const pill = make('span', 'wedit-fm-summary-pill');
      pill.dataset.color = String(tagColorIndex(tag));
      pill.textContent = tag;
      this.summaryEl.append(pill);
    }
    this.summaryEl.hidden = dates.length === 0 && tags.length === 0;
  }

  private renderFields(): void {
    this.clearLeaveTimers();
    this.fieldsEl.replaceChildren();
    for (let index = 0; index < this.model.fields.length; index += 1) {
      const field = this.model.fields[index]!;
      this.fieldsEl.append(this.createFieldShell(field, index));
    }
  }

  private createFieldShell(field: FrontmatterFieldModel, index: number): HTMLElement {
    const shell = make('div', 'wedit-fm-row-shell');
    shell.dataset.index = String(index);
    const row = make('div', 'wedit-fm-row');
    row.dataset.type = field.type;

    const typeBtn = make('button', 'wedit-fm-type-btn');
    typeBtn.type = 'button';
    typeBtn.dataset.action = 'type-menu';
    typeBtn.setAttribute('aria-haspopup', 'menu');
    typeBtn.setAttribute('aria-expanded', 'false');
    const typeLabel = this.typeLabel(field.type);
    const actionHint = field.type === 'complex' ? text.fmEditInYaml : text.fmChangeType;
    typeBtn.title = `${typeLabel} · ${actionHint}`;
    typeBtn.setAttribute('aria-label', `${typeLabel} · ${actionHint}`);
    typeBtn.innerHTML = ICONS[field.type];

    const keyInput = make('input', 'wedit-fm-key-input');
    keyInput.type = 'text';
    keyInput.value = field.key;
    keyInput.setAttribute('spellcheck', 'false');
    keyInput.setAttribute('autocomplete', 'off');
    keyInput.setAttribute('autocapitalize', 'off');
    keyInput.setAttribute('autocorrect', 'off');
    keyInput.placeholder = text.fmKeyPlaceholder;
    keyInput.setAttribute('aria-label', text.fmKeyLabel);

    const valueEl = make('div', 'wedit-fm-value');
    this.populateValue(valueEl, field);

    const deleteBtn = make('button', 'wedit-fm-delete-btn');
    deleteBtn.type = 'button';
    deleteBtn.dataset.action = 'delete';
    deleteBtn.title = text.fmDeleteProperty;
    deleteBtn.setAttribute('aria-label', `${text.fmDeleteProperty}: ${field.key}`);
    deleteBtn.innerHTML = ICONS.trash;

    row.append(typeBtn, keyInput, valueEl, deleteBtn);
    shell.append(row);
    return shell;
  }

  private populateValue(container: HTMLElement, field: FrontmatterFieldModel): void {
    container.replaceChildren();
    if (field.type === 'text' || field.type === 'date') {
      const input = make('input', 'wedit-fm-value-input');
      input.type = 'text';
      if (field.type === 'date') {
        input.classList.add('wedit-fm-date-input');
        input.placeholder = text.fmDatePlaceholder;
      }
      input.dataset.kind = field.type;
      input.value = typeof field.value === 'string' ? field.value : '';
      input.setAttribute('spellcheck', 'false');
      input.setAttribute('autocomplete', 'off');
      input.setAttribute('autocapitalize', 'off');
      input.setAttribute('autocorrect', 'off');
      input.setAttribute('aria-label', field.key || this.typeLabel(field.type));
      container.append(input);
      return;
    }

    if (field.type === 'bool') {
      const checked = field.value === true;
      const sw = make('button', 'wedit-fm-switch');
      sw.type = 'button';
      sw.dataset.action = 'toggle-bool';
      sw.setAttribute('role', 'switch');
      sw.setAttribute('aria-checked', String(checked));
      sw.setAttribute('aria-label', field.key || text.fmSwitchLabel);
      sw.title = text.fmSwitchLabel;
      const thumb = make('span', 'wedit-fm-switch-thumb');
      sw.append(thumb);
      const boolLabel = make('span', 'wedit-fm-bool-label');
      boolLabel.textContent = checked ? 'true' : 'false';
      container.append(sw, boolLabel);
      return;
    }

    if (field.type === 'tags') {
      const tags = Array.isArray(field.value) ? field.value : [];
      const wrap = make('div', 'wedit-fm-tags');
      for (const tag of tags) wrap.append(this.createTagPill(tag));
      const input = make('input', 'wedit-fm-tags-input');
      input.type = 'text';
      input.setAttribute('spellcheck', 'false');
      input.setAttribute('autocomplete', 'off');
      input.setAttribute('autocapitalize', 'off');
      input.setAttribute('autocorrect', 'off');
      input.placeholder = text.fmTagPlaceholder;
      input.setAttribute('aria-label', field.key || text.fmTypeTags);
      wrap.append(input);
      container.append(wrap);
      return;
    }

    const button = make('button', 'wedit-fm-complex-btn');
    button.type = 'button';
    button.dataset.action = 'edit-yaml';
    button.title = text.fmEditInYaml;
    const complexLabel = this.complexLabel(field);
    button.setAttribute('aria-label', `${field.key} · ${complexLabel} · ${text.fmEditInYaml}`);
    const badge = make('span', 'wedit-fm-complex-badge');
    badge.textContent = complexLabel;
    const summary = make('span', 'wedit-fm-complex-summary');
    summary.textContent = field.summary || '…';
    button.append(badge, summary);
    container.append(button);
  }

  private createTagPill(tag: string, entering = false): HTMLSpanElement {
    const pill = make('span', 'wedit-fm-pill');
    pill.dataset.color = String(tagColorIndex(tag));
    if (entering) pill.classList.add('is-entering');
    const label = make('span', 'wedit-fm-pill-text');
    label.textContent = tag;
    const remove = make('button', 'wedit-fm-pill-remove');
    remove.type = 'button';
    remove.dataset.action = 'remove-tag';
    remove.setAttribute('aria-label', `${text.fmRemoveTag}: ${tag}`);
    remove.title = text.fmRemoveTag;
    remove.innerHTML = ICONS.x;
    pill.append(label, remove);
    return pill;
  }

  private typeLabel(type: FrontmatterFieldType): string {
    switch (type) {
      case 'text':
        return text.fmTypeText;
      case 'tags':
        return text.fmTypeTags;
      case 'date':
        return text.fmTypeDate;
      case 'bool':
        return text.fmTypeBool;
      case 'complex':
        return text.fmTypeComplex;
    }
  }

  private complexLabel(field: FrontmatterFieldModel): string {
    switch (field.complexKind) {
      case 'map':
        return text.fmComplexMap;
      case 'seq':
        return text.fmComplexSeq;
      case 'multiline':
        return text.fmComplexMultiline;
      default:
        return text.fmComplexOther;
    }
  }

  private applyEdit(nextRaw: string): void {
    if (nextRaw === this.rawYaml) return;
    this.rawYaml = nextRaw;
    this.model = parseFrontmatterModel(nextRaw);
    this.dismissUndoToast();
    this.onChange(nextRaw);
    this.renderHeader();
  }

  private handleFieldsClick = (event: MouseEvent): void => {
    const target = event.target as HTMLElement | null;
    if (!target) return;
    const shell = target.closest<HTMLElement>('.wedit-fm-row-shell');
    if (!shell) return;
    const index = Number(shell.dataset.index);
    const field = this.model.fields[index];
    if (!field) return;
    const actionEl = target.closest<HTMLElement>('[data-action]');
    const action = actionEl?.dataset.action;
    if (action === 'type-menu' && actionEl instanceof HTMLButtonElement) {
      this.openTypeMenu(index, actionEl, field);
      return;
    }
    if (action === 'delete') {
      this.deleteField(index);
      return;
    }
    if (action === 'toggle-bool' && actionEl instanceof HTMLButtonElement) {
      this.toggleBool(index, actionEl);
      return;
    }
    if (action === 'remove-tag' && actionEl) {
      this.removeTag(index, actionEl);
      return;
    }
    if (action === 'edit-yaml') {
      this.enterYamlView(true);
    }
  };

  private handleRowControlMouseDown = (event: MouseEvent): void => {
    const target = event.target as HTMLElement | null;
    if (target?.closest('button')) {
      event.preventDefault();
    }
  };

  private handleFieldsInput = (event: Event): void => {
    const target = event.target as HTMLElement | null;
    if (!(target instanceof HTMLInputElement)) return;
    const shell = target.closest<HTMLElement>('.wedit-fm-row-shell');
    if (!shell) return;
    const index = Number(shell.dataset.index);
    if (!Number.isInteger(index) || !this.model.fields[index]) return;

    if (target.classList.contains('wedit-fm-key-input')) {
      this.handleKeyInput(target, index);
      return;
    }
    if (target.classList.contains('wedit-fm-value-input')) {
      const kind: EditableFrontmatterKind = target.dataset.kind === 'date' ? 'date' : 'text';
      const nextRaw = setFrontmatterFieldValue(this.rawYaml, index, target.value, { kind });
      if (nextRaw !== this.rawYaml) this.applyEdit(nextRaw);
    }
  };

  private handleKeyInput(input: HTMLInputElement, index: number): void {
    const field = this.model.fields[index];
    if (!field) return;
    const nextKey = input.value.trim();
    const invalid =
      !nextKey || this.model.fields.some((other, i) => i !== index && other.key === nextKey);
    if (invalid) {
      input.classList.add('is-invalid');
      return;
    }
    input.classList.remove('is-invalid');
    if (nextKey === field.key) return;
    const nextRaw = renameFrontmatterFieldKey(this.rawYaml, index, nextKey);
    if (nextRaw !== this.rawYaml) this.applyEdit(nextRaw);
  }

  private normalizeKeyInput(input: HTMLInputElement, index: number): void {
    const field = this.model.fields[index];
    if (!field) return;
    const nextKey = input.value.trim();
    const invalid =
      !nextKey || this.model.fields.some((other, i) => i !== index && other.key === nextKey);
    if (invalid) {
      input.value = field.key;
      input.classList.remove('is-invalid');
      return;
    }
    if (nextKey !== field.key) {
      const nextRaw = renameFrontmatterFieldKey(this.rawYaml, index, nextKey);
      if (nextRaw !== this.rawYaml) this.applyEdit(nextRaw);
    }
    input.value = nextKey;
    input.classList.remove('is-invalid');
  }

  private handleFieldsFocusOut = (event: FocusEvent): void => {
    const target = event.target as HTMLElement | null;
    if (!(target instanceof HTMLInputElement)) return;
    const shell = target.closest<HTMLElement>('.wedit-fm-row-shell');
    if (!shell) return;
    const index = Number(shell.dataset.index);
    if (!Number.isInteger(index) || !this.model.fields[index]) return;
    if (target.classList.contains('wedit-fm-key-input')) {
      this.normalizeKeyInput(target, index);
      return;
    }
    if (target.classList.contains('wedit-fm-tags-input')) {
      this.commitTagInput(target, index);
    }
  };

  private commitTagInput(input: HTMLInputElement, index: number): void {
    const pieces = input.value
      .split(/[,\uFF0C]/)
      .map((item) => item.trim())
      .filter(Boolean);
    if (pieces.length === 0) {
      input.value = '';
      return;
    }
    const field = this.model.fields[index];
    if (!field || field.type !== 'tags' || !Array.isArray(field.value)) {
      input.value = '';
      return;
    }
    const nextTags = [...field.value];
    const added: string[] = [];
    for (const tag of pieces) {
      if (!nextTags.includes(tag)) {
        nextTags.push(tag);
        added.push(tag);
      }
    }
    input.value = '';
    if (added.length === 0) return;
    const nextRaw = setFrontmatterFieldValue(this.rawYaml, index, nextTags, { kind: 'tags' });
    if (nextRaw === this.rawYaml) return;
    this.applyEdit(nextRaw);
    const wrap = input.parentElement;
    if (!wrap || !wrap.classList.contains('wedit-fm-tags')) return;
    for (const tag of added) {
      wrap.insertBefore(this.createTagPill(tag, true), input);
    }
  }

  private removeTag(index: number, actionEl: HTMLElement): void {
    const field = this.model.fields[index];
    if (!field || field.type !== 'tags' || !Array.isArray(field.value)) return;
    const pill = actionEl.closest<HTMLElement>('.wedit-fm-pill');
    const wrap = pill?.parentElement;
    if (!pill || !wrap) return;
    const pills = Array.from(wrap.querySelectorAll<HTMLElement>('.wedit-fm-pill'));
    const tagIndex = pills.indexOf(pill);
    if (tagIndex < 0) return;
    const nextTags = [...field.value];
    nextTags.splice(tagIndex, 1);
    const nextRaw = setFrontmatterFieldValue(this.rawYaml, index, nextTags, { kind: 'tags' });
    if (nextRaw === this.rawYaml) return;
    this.applyEdit(nextRaw);
    pill.remove();
  }

  private removeLastTag(index: number, wrap: HTMLElement): void {
    const field = this.model.fields[index];
    if (!field || field.type !== 'tags' || !Array.isArray(field.value) || field.value.length === 0) {
      return;
    }
    const nextTags = field.value.slice(0, -1);
    const nextRaw = setFrontmatterFieldValue(this.rawYaml, index, nextTags, { kind: 'tags' });
    if (nextRaw === this.rawYaml) return;
    this.applyEdit(nextRaw);
    const pills = wrap.querySelectorAll<HTMLElement>('.wedit-fm-pill');
    pills[pills.length - 1]?.remove();
  }

  private toggleBool(index: number, button: HTMLButtonElement): void {
    const field = this.model.fields[index];
    if (!field || field.type !== 'bool') return;
    const next = field.value !== true;
    const nextRaw = setFrontmatterFieldValue(this.rawYaml, index, next, { kind: 'bool' });
    if (nextRaw === this.rawYaml) return;
    this.applyEdit(nextRaw);
    button.setAttribute('aria-checked', String(next));
    const label = button.parentElement?.querySelector<HTMLElement>('.wedit-fm-bool-label');
    if (label) label.textContent = next ? 'true' : 'false';
  }

  private handleFieldsKeyDown = (event: KeyboardEvent): void => {
    if (event.isComposing || event.keyCode === 229) return;
    const target = event.target as HTMLElement | null;
    if (!(target instanceof HTMLInputElement || target instanceof HTMLButtonElement)) return;
    const shell = target.closest<HTMLElement>('.wedit-fm-row-shell');
    if (!shell) return;
    const index = Number(shell.dataset.index);
    if (!Number.isInteger(index) || !this.model.fields[index]) return;

    const isKey = target.classList.contains('wedit-fm-key-input');
    const isValueInput = target.classList.contains('wedit-fm-value-input');
    const isTagsInput = target.classList.contains('wedit-fm-tags-input');
    const isSwitch = target.classList.contains('wedit-fm-switch');
    const isComplex = target.classList.contains('wedit-fm-complex-btn');

    if (isTagsInput) {
      if (event.key === 'Enter' || event.key === ',' || event.key === '，') {
        event.preventDefault();
        const tagInput = target as HTMLInputElement;
        if (event.key === 'Enter' && tagInput.value.trim() === '') {
          const nextIndex = index + 1;
          if (nextIndex >= this.model.fields.length) this.onBodyFocus();
          else this.focusRowControl(nextIndex, 'value');
          return;
        }
        this.commitTagInput(tagInput, index);
        return;
      }
      if (event.key === 'Backspace' && (target as HTMLInputElement).value === '') {
        event.preventDefault();
        const wrap = target.parentElement;
        if (wrap) this.removeLastTag(index, wrap);
        return;
      }
    }

    if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
      if (!(isKey || isValueInput || isTagsInput || isSwitch || isComplex)) return;
      event.preventDefault();
      if (isTagsInput) this.commitTagInput(target as HTMLInputElement, index);
      const direction = event.key === 'ArrowDown' ? 1 : -1;
      const nextIndex = index + direction;
      if (nextIndex >= 0 && nextIndex < this.model.fields.length) {
        this.focusRowControl(nextIndex, isKey ? 'key' : 'value');
      } else if (direction === 1 && nextIndex >= this.model.fields.length) {
        this.onBodyFocus();
      }
      return;
    }

    if (event.key === 'Enter') {
      if (isKey) {
        event.preventDefault();
        this.normalizeKeyInput(target as HTMLInputElement, index);
        this.focusRowControl(index, 'value');
        return;
      }
      if (isValueInput) {
        event.preventDefault();
        const nextIndex = index + 1;
        if (nextIndex >= this.model.fields.length) this.onBodyFocus();
        else this.focusRowControl(nextIndex, 'key');
      }
      return;
    }

    if (event.key === 'Tab' && !event.altKey && !event.ctrlKey && !event.metaKey) {
      if (!(isKey || isValueInput || isTagsInput)) return;
      event.preventDefault();
      if (isTagsInput) this.commitTagInput(target as HTMLInputElement, index);
      if (!event.shiftKey) {
        if (isKey) {
          this.focusRowControl(index, 'value');
          return;
        }
        const nextIndex = index + 1;
        if (nextIndex < this.model.fields.length) this.focusRowControl(nextIndex, 'key');
        else this.addBtn.focus();
        return;
      }
      if (isKey) {
        if (index > 0) this.focusRowControl(index - 1, 'value');
        else this.toggleBtn.focus();
        return;
      }
      this.focusRowControl(index, 'key');
    }
  };

  private focusRowControl(index: number, kind: 'key' | 'value'): boolean {
    const shell = this.fieldsEl.querySelector<HTMLElement>(
      `.wedit-fm-row-shell[data-index="${index}"]`,
    );
    if (!shell) return false;
    const selector =
      kind === 'key'
        ? '.wedit-fm-key-input'
        : '.wedit-fm-value-input, .wedit-fm-tags-input, .wedit-fm-switch, .wedit-fm-complex-btn';
    const control = shell.querySelector<HTMLElement>(selector);
    if (!control) return false;
    control.focus();
    return true;
  }

  private addProperty(): void {
    const existing = new Set(this.model.fields.map((field) => field.key));
    let key = 'property';
    let suffix = 2;
    while (existing.has(key)) {
      key = `property-${suffix}`;
      suffix += 1;
    }
    const nextRaw = addFrontmatterField(this.rawYaml, key, '');
    if (nextRaw === this.rawYaml) return;
    this.rawYaml = nextRaw;
    this.model = parseFrontmatterModel(nextRaw);
    this.dismissUndoToast();
    this.onChange(nextRaw);
    this.renderHeader();
    this.renderFields();
    const index = this.model.fields.length - 1;
    const shell = this.fieldsEl.querySelector<HTMLElement>(
      `.wedit-fm-row-shell[data-index="${index}"]`,
    );
    if (!shell) return;
    shell.classList.add('is-entering');
    shell.addEventListener(
      'animationend',
      () => {
        shell.classList.remove('is-entering');
      },
      { once: true },
    );
    const keyInput = shell.querySelector<HTMLInputElement>('.wedit-fm-key-input');
    keyInput?.focus();
    keyInput?.select();
  }

  private changeType(index: number, nextType: EditableFrontmatterKind): void {
    const nextRaw = changeFrontmatterFieldType(this.rawYaml, index, nextType);
    if (nextRaw === this.rawYaml) return;
    this.rawYaml = nextRaw;
    this.model = parseFrontmatterModel(nextRaw);
    this.dismissUndoToast();
    this.onChange(nextRaw);
    this.renderHeader();
    this.renderFields();
    const shell = this.fieldsEl.querySelector<HTMLElement>(
      `.wedit-fm-row-shell[data-index="${index}"]`,
    );
    if (!shell) return;
    shell.classList.add('is-entering');
    shell.addEventListener(
      'animationend',
      () => {
        shell.classList.remove('is-entering');
      },
      { once: true },
    );
    const target = shell.querySelector<HTMLElement>(
      '.wedit-fm-value-input, .wedit-fm-tags-input, .wedit-fm-switch, .wedit-fm-complex-btn',
    );
    target?.focus();
  }

  private deleteField(index: number): void {
    const field = this.model.fields[index];
    if (!field) return;
    const beforeRaw = this.rawYaml;
    const nextRaw = deleteFrontmatterField(beforeRaw, index);
    if (nextRaw === beforeRaw) return;
    this.closeMenu();

    const shell = this.fieldsEl.querySelector<HTMLElement>(
      `.wedit-fm-row-shell[data-index="${index}"]`,
    );
    this.rawYaml = nextRaw;
    this.model = parseFrontmatterModel(nextRaw);
    this.dismissUndoToast();
    this.onChange(nextRaw);
    this.renderHeader();

    const shells = Array.from(this.fieldsEl.querySelectorAll<HTMLElement>('.wedit-fm-row-shell'));
    const movers = shells.filter((item) => Number(item.dataset.index) > index);
    for (const item of shells) {
      if (item === shell) {
        item.dataset.leaving = 'true';
        delete item.dataset.index;
        continue;
      }
      const itemIndex = Number(item.dataset.index);
      if (Number.isInteger(itemIndex) && itemIndex > index) {
        item.dataset.index = String(itemIndex - 1);
      }
    }

    if (shell) {
      movers.push(this.addBtn);
      this.animateRowExit(shell, movers);
    }
    this.scheduleUndoToast(field.key, beforeRaw);
  }

  /**
   * FLIP exit: the leaving row fades out as an absolute overlay while the rows below,
   * the add button, the panel divider, and the editor body below all slide up together
   * via transform. Layout runs once; every animation frame is compositor-only, and
   * measuring visual tops before/after keeps rapid consecutive deletes seamless.
   */
  private animateRowExit(shell: HTMLElement, movers: HTMLElement[]): void {
    if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
      this.finishFlip();
      shell.remove();
      return;
    }

    const body =
      this.host.nextElementSibling instanceof HTMLElement ? this.host.nextElementSibling : null;
    const targets = body ? [...movers, this.dividerEl, body] : [...movers, this.dividerEl];

    // Capture current visual positions (including any in-flight transform) before resetting.
    const fieldsTop = this.fieldsEl.getBoundingClientRect().top;
    const shellTop = shell.getBoundingClientRect().top - fieldsTop;
    const beforeTops = new Map<HTMLElement, number>();
    for (const el of targets) {
      beforeTops.set(el, el.getBoundingClientRect().top);
    }

    this.finishFlip();
    this.root.classList.add('is-row-exiting');
    shell.style.position = 'absolute';
    shell.style.top = `${shellTop}px`;
    shell.style.left = '0';
    shell.style.right = '0';
    shell.classList.add('is-leaving');
    const removeTimer = window.setTimeout(() => {
      this.leaveTimers.delete(removeTimer);
      shell.remove();
    }, 180);
    this.leaveTimers.add(removeTimer);

    const deltas: Array<[HTMLElement, number]> = [];
    for (const el of targets) {
      const before = beforeTops.get(el);
      if (before === undefined) continue;
      const delta = before - el.getBoundingClientRect().top;
      if (Math.abs(delta) > 0.5) deltas.push([el, delta]);
    }
    for (const [el, delta] of deltas) {
      el.style.transition = 'none';
      el.style.transform = `translateY(${delta}px)`;
    }
    // Commit the inverted positions before playing, or both writes batch into one frame.
    void this.fieldsEl.offsetHeight;
    for (const [el] of deltas) {
      el.style.transition = 'transform var(--motion-normal) cubic-bezier(0.23, 1, 0.32, 1)';
      el.style.transform = '';
    }
    const settle = () => {
      this.root.classList.remove('is-row-exiting');
      for (const [el] of deltas) {
        el.style.transition = '';
        el.style.transform = '';
      }
    };
    const flipTimer = window.setTimeout(() => {
      this.flipCleanup = null;
      settle();
    }, 220);
    this.flipCleanup = () => {
      window.clearTimeout(flipTimer);
      settle();
    };
  }

  private finishFlip(): void {
    if (!this.flipCleanup) return;
    this.flipCleanup();
    this.flipCleanup = null;
  }

  /** Show the undo toast only after the collapse finishes: its backdrop blur would
   *  otherwise re-render every frame while the content behind it is still moving. */
  private scheduleUndoToast(key: string, beforeRaw: string): void {
    this.undoSnapshot = beforeRaw;
    this.toastDelayTimer = window.setTimeout(() => {
      this.toastDelayTimer = null;
      this.showUndoToast(key, beforeRaw);
    }, 210);
  }

  private showUndoToast(key: string, beforeRaw: string): void {
    this.clearToast();
    this.undoSnapshot = beforeRaw;
    const toast = make('div', 'wedit-fm-toast');
    toast.setAttribute('role', 'status');
    toast.setAttribute('aria-live', 'polite');
    const message = make('span', 'wedit-fm-toast-text');
    message.textContent = formatFrontmatterDeleted(key);
    const separator = make('span', 'wedit-fm-toast-sep');
    separator.textContent = '·';
    const undo = make('button', 'wedit-fm-toast-undo');
    undo.type = 'button';
    undo.textContent = text.fmUndo;
    undo.addEventListener('mousedown', (event) => event.preventDefault());
    undo.addEventListener('click', (event) => {
      event.stopPropagation();
      this.undoDelete();
    });
    toast.append(message, separator, undo);
    this.root.append(toast);
    this.toastEl = toast;
    this.toastTimer = window.setTimeout(() => {
      this.toastTimer = null;
      this.hideToast();
    }, 4000);
  }

  private hideToast(): void {
    if (this.toastTimer !== null) {
      window.clearTimeout(this.toastTimer);
      this.toastTimer = null;
    }
    const toast = this.toastEl;
    this.toastEl = null;
    this.undoSnapshot = null;
    if (toast) {
      toast.classList.add('is-leaving');
      this.toastHideTimer = window.setTimeout(() => {
        this.toastHideTimer = null;
        toast.remove();
      }, 180);
    }
  }

  private clearToast(): void {
    if (this.toastDelayTimer !== null) {
      window.clearTimeout(this.toastDelayTimer);
      this.toastDelayTimer = null;
    }
    if (this.toastTimer !== null) {
      window.clearTimeout(this.toastTimer);
      this.toastTimer = null;
    }
    if (this.toastHideTimer !== null) {
      window.clearTimeout(this.toastHideTimer);
      this.toastHideTimer = null;
    }
    this.toastEl?.remove();
    this.toastEl = null;
    this.undoSnapshot = null;
  }

  private dismissUndoToast(): void {
    if (this.toastEl || this.toastTimer !== null || this.undoSnapshot !== null) {
      this.clearToast();
    }
  }

  private undoDelete(): void {
    const snapshot = this.undoSnapshot;
    if (snapshot === null) return;
    this.clearToast();
    this.rawYaml = snapshot;
    this.model = parseFrontmatterModel(snapshot);
    this.yamlMode = false;
    this.currentView = this.model.valid && this.model.isMap ? 'visual' : 'yaml';
    this.onChange(snapshot);
    this.renderAll();
  }

  private clearLeaveTimers(): void {
    for (const timer of this.leaveTimers) window.clearTimeout(timer);
    this.leaveTimers.clear();
    this.finishFlip();
  }

  // ---- YAML raw fallback view ------------------------------------------------

  private toggleYamlView(): void {
    if (this.currentView === 'yaml') {
      if (!(this.model.valid && this.model.isMap)) return;
      this.yamlMode = false;
      this.currentView = 'visual';
      this.renderAll();
      return;
    }
    this.yamlMode = true;
    this.currentView = 'yaml';
    this.renderAll();
    this.yamlInputEl.focus();
    const end = this.yamlInputEl.value.length;
    this.yamlInputEl.setSelectionRange(end, end);
  }

  private enterYamlView(focus: boolean): void {
    this.closeMenu();
    if (this.currentView !== 'yaml') {
      this.yamlMode = true;
      this.currentView = 'yaml';
      this.renderAll();
    }
    if (focus) {
      this.yamlInputEl.focus();
      const end = this.yamlInputEl.value.length;
      this.yamlInputEl.setSelectionRange(end, end);
    }
  }

  private syncYamlView(forceValue: boolean): void {
    if (forceValue || this.yamlInputEl.value !== this.rawYaml) {
      this.yamlInputEl.value = this.rawYaml;
    }
    this.updateYamlHighlight();
    this.updateYamlHint();
    this.autoGrowYaml();
  }

  private updateYamlHighlight(): void {
    this.yamlCodeEl.innerHTML = `${highlightYaml(this.rawYaml)}\u200b`;
  }

  private updateYamlHint(): void {
    if (this.model.valid && this.model.isMap) {
      this.yamlHintEl.hidden = true;
      this.yamlHintEl.textContent = '';
      delete this.yamlHintEl.dataset.tone;
      return;
    }
    this.yamlHintEl.hidden = false;
    if (!this.model.valid) {
      this.yamlHintEl.dataset.tone = 'error';
      this.yamlHintEl.textContent = `${text.fmYamlError}${this.model.error ?? ''}${text.fmYamlKeep}`;
    } else {
      this.yamlHintEl.dataset.tone = 'info';
      this.yamlHintEl.textContent = text.fmYamlNotMap;
    }
  }

  private autoGrowYaml(): void {
    this.yamlInputEl.style.height = 'auto';
    const height = Math.max(72, this.yamlInputEl.scrollHeight);
    this.yamlInputEl.style.height = `${height}px`;
  }

  private handleYamlValueEdited(): void {
    const nextRaw = this.yamlInputEl.value;
    this.yamlMode = true;
    this.currentView = 'yaml';
    this.root.dataset.view = 'yaml';
    this.rawYaml = nextRaw;
    this.model = parseFrontmatterModel(nextRaw);
    this.dismissUndoToast();
    this.onChange(nextRaw);
    this.renderHeader();
    this.updateYamlHighlight();
    this.updateYamlHint();
    this.autoGrowYaml();
  }

  private handleYamlInput = (): void => {
    this.handleYamlValueEdited();
  };

  private applyYamlIndent(input: HTMLTextAreaElement, unindent: boolean): void {
    const value = input.value;
    const start = input.selectionStart;
    const end = input.selectionEnd;

    if (!unindent && start === end) {
      input.setRangeText('  ', start, end, 'end');
      this.handleYamlValueEdited();
      return;
    }

    const firstLineStart = value.lastIndexOf('\n', start - 1) + 1;
    const endProbe = end > start ? end - 1 : end;
    const lastLineNl = value.indexOf('\n', endProbe);
    const lastLineEnd = lastLineNl === -1 ? value.length : lastLineNl;
    const originalBlock = value.slice(firstLineStart, lastLineEnd);
    const lines = originalBlock.split('\n');
    let nextBlock: string;
    if (unindent) {
      nextBlock = lines
        .map((line) => {
          if (line.startsWith('\t')) return line.slice(1);
          const match = /^( {1,2})/.exec(line);
          return match ? line.slice(match[1]!.length) : line;
        })
        .join('\n');
    } else {
      nextBlock = lines.map((line) => `  ${line}`).join('\n');
    }
    if (nextBlock === originalBlock) return;
    input.setRangeText(nextBlock, firstLineStart, lastLineEnd, 'preserve');
    this.handleYamlValueEdited();
  }

  private handleYamlKeyDown = (event: KeyboardEvent): void => {
    if (event.isComposing || event.keyCode === 229) return;
    const input = this.yamlInputEl;
    if (
      event.key === 'ArrowDown' &&
      !event.shiftKey &&
      !event.altKey &&
      !event.ctrlKey &&
      !event.metaKey
    ) {
      if (!input.value.slice(input.selectionEnd).includes('\n')) {
        event.preventDefault();
        this.onBodyFocus();
        return;
      }
    }
    if (event.key === 'Tab') {
      event.preventDefault();
      this.applyYamlIndent(input, event.shiftKey);
      return;
    }
    if (event.key === 'Enter') {
      event.preventDefault();
      const value = input.value;
      const start = input.selectionStart;
      const end = input.selectionEnd;
      const lineStart = value.lastIndexOf('\n', start - 1) + 1;
      const beforeCaret = value.slice(lineStart, start);
      const indent = /^[ \t]*/.exec(beforeCaret)?.[0] ?? '';
      const isListItem = /^[ \t]*-(?:[ \t]+|$)/.test(beforeCaret);
      const insert = `\n${indent}${isListItem ? '- ' : ''}`;
      input.setRangeText(insert, start, end, 'end');
      this.handleYamlValueEdited();
    }
  };

  // ---- Type menu -------------------------------------------------------------

  private createMenuItem(
    icon: string,
    label: string,
    options?: { checked?: boolean; danger?: boolean },
  ): HTMLButtonElement {
    const button = make('button', 'wedit-fm-menu-item');
    button.type = 'button';
    button.setAttribute('role', options?.checked ? 'menuitemradio' : 'menuitem');
    if (options?.checked) button.setAttribute('aria-checked', 'true');
    if (options?.danger) button.dataset.danger = 'true';
    const iconEl = make('span', 'wedit-fm-menu-icon');
    iconEl.innerHTML = icon;
    const labelEl = make('span', 'wedit-fm-menu-item-label');
    labelEl.textContent = label;
    button.append(iconEl, labelEl);
    if (options?.checked) {
      const check = make('span', 'wedit-fm-menu-check');
      check.innerHTML = ICONS.check;
      button.append(check);
    }
    return button;
  }

  private openTypeMenu(
    index: number,
    trigger: HTMLButtonElement,
    field: FrontmatterFieldModel,
  ): void {
    if (this.menuEl && this.menuTrigger === trigger) {
      this.closeMenu();
      return;
    }
    this.closeMenu();

    const menu = make('div', 'wedit-fm-menu');
    menu.setAttribute('role', 'menu');
    const items: HTMLButtonElement[] = [];

    if (field.type === 'complex') {
      const editYaml = this.createMenuItem(ICONS.complex, text.fmEditInYaml);
      editYaml.addEventListener('click', () => {
        this.closeMenu();
        this.enterYamlView(true);
      });
      menu.append(editYaml);
      items.push(editYaml);
    } else {
      const types: EditableFrontmatterKind[] = ['text', 'tags', 'date', 'bool'];
      for (const type of types) {
        const item = this.createMenuItem(ICONS[type], this.typeLabel(type), {
          checked: field.type === type,
        });
        item.addEventListener('click', () => {
          this.closeMenu();
          this.changeType(index, type);
        });
        menu.append(item);
        items.push(item);
      }
    }

    const separator = make('div', 'wedit-fm-menu-sep');
    separator.setAttribute('role', 'separator');
    menu.append(separator);

    const deleteItem = this.createMenuItem(ICONS.trash, text.fmDeleteProperty, { danger: true });
    deleteItem.addEventListener('click', () => {
      this.closeMenu();
      this.deleteField(index);
    });
    menu.append(deleteItem);
    items.push(deleteItem);

    document.body.append(menu);
    this.menuEl = menu;
    this.menuTrigger = trigger;
    trigger.setAttribute('aria-expanded', 'true');

    menu.style.visibility = 'hidden';
    const rect = trigger.getBoundingClientRect();
    const menuRect = menu.getBoundingClientRect();
    const margin = 8;
    let left = rect.left;
    let top = rect.bottom + 6;
    if (left + menuRect.width > window.innerWidth - margin) {
      left = Math.max(margin, window.innerWidth - menuRect.width - margin);
    }
    if (top + menuRect.height > window.innerHeight - margin) {
      top = Math.max(margin, rect.top - menuRect.height - 6);
    }
    menu.style.left = `${Math.round(left)}px`;
    menu.style.top = `${Math.round(top)}px`;
    menu.style.visibility = 'visible';

    items[0]?.focus({ preventScroll: true });

    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (menu.contains(target)) return;
      if (trigger.contains(target)) return;
      this.closeMenu();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        this.closeMenu();
        trigger.focus();
        return;
      }
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        event.stopPropagation();
        const current = items.indexOf(document.activeElement as HTMLButtonElement);
        const direction = event.key === 'ArrowDown' ? 1 : -1;
        const next = items[(current + direction + items.length) % items.length];
        next?.focus();
        return;
      }
      if (event.key === 'Tab') {
        this.closeMenu();
      }
    };
    const onViewportChange = () => {
      this.closeMenu();
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('resize', onViewportChange);
    window.addEventListener('scroll', onViewportChange, true);
    this.menuCleanup = () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('resize', onViewportChange);
      window.removeEventListener('scroll', onViewportChange, true);
    };
  }

  private closeMenu(): void {
    this.menuCleanup?.();
    this.menuCleanup = null;
    this.menuEl?.remove();
    this.menuEl = null;
    this.menuTrigger?.setAttribute('aria-expanded', 'false');
    this.menuTrigger = null;
  }
}
