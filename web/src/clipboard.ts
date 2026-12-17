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
