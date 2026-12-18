import type { EditorView } from '@milkdown/kit/prose/view';
import { text } from './i18n.ts';

export function installOutline(host: HTMLElement, view: EditorView) {
  const nav = document.createElement('nav');
  nav.className = 'wedit-outline';
  nav.setAttribute('aria-label', text.outline);
  const toggle = document.createElement('button');
  toggle.type = 'button';
  toggle.className = 'wedit-outline-toggle';
  toggle.setAttribute('aria-label', text.outline);
  const list = document.createElement('div');
  list.className = 'wedit-outline-list';
  nav.append(toggle, list);
  host.append(nav);

  let headings: HTMLElement[] = [];
  let active = -1;
  // Scroll only the outline so tracking never interrupts a smooth page jump.
  function reveal(container: HTMLElement) {
    const item = container.children[active];
    if (!item || container.scrollHeight <= container.clientHeight) return;
    const y = item.getBoundingClientRect().top - container.getBoundingClientRect().top;
    if (y < 0 || y + item.clientHeight > container.clientHeight) {
      container.scrollTop += y - container.clientHeight / 2;
    }
  }

  function show(open: boolean) {
    list.hidden = !open;
    toggle.setAttribute('aria-expanded', String(open));
    if (open) reveal(list);
  }
  show(false);
  nav.onpointerenter = e => { if (e.pointerType === 'mouse') show(true); };
  nav.onpointerleave = e => { if (e.pointerType === 'mouse' && !list.matches(':focus-within')) show(false); };
  toggle.onclick = e => show((e.detail > 0 && matchMedia('(hover: hover)').matches) || !!list.hidden);
  nav.onkeydown = e => {
    if (e.key === 'Escape') {
      toggle.focus({ preventScroll: true });
      show(false);
    }
  };
  nav.addEventListener('focusout', e => { if (!nav.contains(e.relatedTarget as Node)) show(false); });
  const outside = (e: PointerEvent) => { if (!nav.contains(e.target as Node)) show(false); };
  document.addEventListener('pointerdown', outside);

  function highlight() {
    if (host.hidden) return show(false);
    if (!headings.length) return;
    let low = 0, high = headings.length;
    const top = nav.getBoundingClientRect().top + 8;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (headings[mid].getBoundingClientRect().top <= top) low = mid + 1;
      else high = mid;
    }
    const bottom = window.scrollY > 0 && window.scrollY + innerHeight >= document.documentElement.scrollHeight - 1;
    const next = bottom ? headings.length - 1 : Math.max(0, low - 1);
    if (next === active) return;
    for (const container of [toggle, list]) {
      container.children[active]?.removeAttribute('aria-current');
      container.children[next].setAttribute('aria-current', 'location');
    }
    active = next;
    reveal(toggle);
    if (!list.hidden) reveal(list);
  }

  function refresh() {
    const nodes: HTMLElement[] = [];
    // Resolve positions directly because repeated headings can share a slug.
    view.state.doc.descendants((node, pos) => {
      if (node.type.name !== 'heading') return !node.isTextblock;
      const el = view.nodeDOM(pos);
      if (el instanceof HTMLElement && node.textContent.trim()) nodes.push(el);
      return false;
    });
    if (nodes.length && nodes.length === headings.length && nodes.every((el, i) =>
      el === headings[i] && el.textContent?.trim() === list.children[i].textContent
    )) return highlight();
    headings = nodes;
    if (!nodes.length) show(false);
    nav.hidden = !nodes.length;
    active = -1;
    list.replaceChildren();
    toggle.replaceChildren();
    for (const el of nodes) {
      const mark = document.createElement('i');
      const button = document.createElement('button');
      button.type = 'button';
      button.title = button.textContent = el.textContent?.trim() ?? '';
      for (const item of [mark, button]) item.style.setProperty('--level', el.tagName.slice(1));
      button.onclick = () => {
        show(false);
        el.scrollIntoView({ behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth' });
      };
      toggle.append(mark);
      list.append(button);
    }
    highlight();
  }

  let timer: number;
  const resize = new ResizeObserver(highlight);
  resize.observe(host);
  window.addEventListener('scroll', highlight);
  refresh();
  return {
    update() {
      clearTimeout(timer);
      timer = window.setTimeout(refresh, 150);
    },
    destroy() {
      clearTimeout(timer);
      resize.disconnect();
      window.removeEventListener('scroll', highlight);
      document.removeEventListener('pointerdown', outside);
      nav.remove();
    },
  };
}
