import { EditorView } from '@codemirror/view';
import { copyText } from './clipboard.ts';
import { text } from './i18n.ts';

export { copyText };

const COPY_FEEDBACK_MS = 1800;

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
