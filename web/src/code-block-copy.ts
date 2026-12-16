import { EditorView } from '@codemirror/view';
import { text } from './i18n.ts';

const COPY_FEEDBACK_MS = 1800;

function execCopy(value: string): boolean {
  if (typeof document === 'undefined' || !document.body) return false;
  const ta = document.createElement('textarea');
  ta.value = value;
  ta.setAttribute('aria-hidden', 'true');
  ta.tabIndex = -1;
  // Fixed inside viewport and >= 16px so iOS Safari neither jumps scroll nor auto-zooms.
  ta.style.cssText = 'position:fixed;top:0;left:0;opacity:0;font-size:16px;pointer-events:none';
  document.body.appendChild(ta);
  try {
    ta.focus({ preventScroll: true });
    ta.select();
    ta.setSelectionRange(0, value.length);
    return document.execCommand('copy');
  } catch {
    return false;
  } finally {
    ta.remove();
  }
}

export function copyText(value: string): Promise<boolean> {
  if (
    typeof window !== 'undefined' &&
    window.isSecureContext &&
    typeof navigator !== 'undefined' &&
    typeof navigator.clipboard?.writeText === 'function'
  ) {
    return navigator.clipboard.writeText(value).then(
      () => true,
      () => execCopy(value),
    );
  }
  // Run synchronously within the click gesture (critical for HTTP on iOS Safari).
  return Promise.resolve(execCopy(value));
}

function readCodeBlockText(codeBlock: HTMLElement): string | null {
  const cmDom = codeBlock.querySelector<HTMLElement>('.cm-editor');
  const cmView = cmDom ? EditorView.findFromDOM(cmDom) : null;
  if (cmView) return cmView.state.doc.toString();

  const placeholder = codeBlock.querySelector<HTMLElement>('.milkdown-code-block-placeholder code');
  return placeholder ? (placeholder.textContent ?? '') : null;
}

function getLabelNode(button: HTMLButtonElement): Text | null {
  for (let i = button.childNodes.length - 1; i >= 0; i -= 1) {
    const node = button.childNodes[i];
    if (node?.nodeType === Node.TEXT_NODE) return node as Text;
  }
  return null;
}

/**
 * Intercept code-block copy clicks in the capture phase to bypass Milkdown's
 * built-in copyToClipboard (missing `await`, broken HTTP/iOS fallback, no feedback).
 */
export function installCodeBlockCopy(host: HTMLElement): () => void {
  const timers = new Map<HTMLButtonElement, { timer: number; originalText: string }>();

  const flash = (button: HTMLButtonElement, copied: boolean) => {
    const labelNode = getLabelNode(button);
    const existing = timers.get(button);
    if (existing) window.clearTimeout(existing.timer);
    const originalText = existing?.originalText ?? labelNode?.nodeValue ?? '';

    if (labelNode) labelNode.nodeValue = copied ? text.copied : text.copyFailed;
    button.dataset.copyState = copied ? 'copied' : 'error';

    const timer = window.setTimeout(() => {
      timers.delete(button);
      if (labelNode && button.isConnected) labelNode.nodeValue = originalText;
      delete button.dataset.copyState;
    }, COPY_FEEDBACK_MS);

    timers.set(button, { timer, originalText });
  };

  const onClick = (event: MouseEvent) => {
    const copyBtn = (event.target as HTMLElement | null)?.closest<HTMLButtonElement>(
      '.milkdown-code-block .copy-button',
    );
    const codeBlock = copyBtn?.closest<HTMLElement>('.milkdown-code-block');
    if (!copyBtn || !codeBlock) return;

    const code = readCodeBlockText(codeBlock);
    if (code === null) return;

    event.preventDefault();
    event.stopImmediatePropagation();
    event.stopPropagation();

    void copyText(code).then((copied) => flash(copyBtn, copied));
  };

  host.addEventListener('click', onClick, true);

  return () => {
    host.removeEventListener('click', onClick, true);
    for (const { timer } of timers.values()) window.clearTimeout(timer);
    timers.clear();
  };
}
