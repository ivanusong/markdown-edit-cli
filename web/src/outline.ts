import type { EditorView } from '@milkdown/kit/prose/view';
import { text } from './i18n.ts';

export function installOutline(host: HTMLElement, view: EditorView) {
  const nav = document.createElement('nav');
  nav.className = 'wedit-outline';
  nav.setAttribute('aria-label', text.outline);
  host.append(nav);

  let headings: HTMLElement[] = [];
  let active = -1;

  function layout() {
    const width = document.documentElement.clientWidth;
    const left = host.getBoundingClientRect().right;
    nav.hidden = host.hidden || !headings.length || width < 960 || width - left < 180;
    if (nav.hidden) return;
    nav.style.left = `${left}px`;
    highlight();
  }

  function highlight() {
    if (nav.hidden || host.hidden) return;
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
    nav.children[active]?.removeAttribute('aria-current');
    active = next;
    const item = nav.children[active] as HTMLElement;
    item.setAttribute('aria-current', 'location');
    nav.style.setProperty('--active-index', String(active));

    // Keep the current row visible without interrupting the page's smooth scroll.
    const y = item.offsetTop - nav.scrollTop;
    if (y < 0 || y + item.offsetHeight > nav.clientHeight) {
      nav.scrollTop += y - nav.clientHeight / 2;
    }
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
      el === headings[i] && el.textContent?.trim() === nav.children[i].textContent
    )) return highlight();
    headings = nodes;
    active = -1;
    nav.replaceChildren();
    const firstLevel = Math.min(6, ...nodes.map(el => Number(el.tagName.slice(1))));
    for (const el of nodes) {
      const button = document.createElement('button');
      button.type = 'button';
      button.title = button.textContent = el.textContent?.trim() ?? '';
      button.dataset.depth = String(Number(el.tagName.slice(1)) - firstLevel);
      button.style.setProperty('--depth', button.dataset.depth);
      button.onclick = () => {
        el.scrollIntoView({ behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth' });
      };
      nav.append(button);
    }
    layout();
  }

  let timer: number;
  const resize = new ResizeObserver(layout);
  resize.observe(host);
  window.addEventListener('resize', layout);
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
      window.removeEventListener('resize', layout);
      nav.remove();
    },
  };
}
