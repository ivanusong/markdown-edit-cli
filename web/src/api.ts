import { text } from './i18n.ts';
import { prepareSaveBody } from './delta-save.ts';

export interface FileConfig {
  auto_save?: 'off' | 'md' | 'all';
  font_family?: string | null;
  font_size?: number | null;
  line_height?: number | null;
  content_width?: number | null;
  text_align?: 'left' | 'justify' | null;
  has_custom_css?: boolean;
}

export interface FilePayload {
  asset_key: string;
  version: string;
  path: string;
  filename: string;
  content: string;
  mtime_ms: number;
  config?: FileConfig;
}

let assetKey = '';

export class AccessKeyError extends Error {
  constructor(kind: 'missing' | 'invalid') {
    super(kind === 'missing' ? text.missingAccessKey : text.invalidAccessKey);
    this.name = 'AccessKeyError';
  }
}

function requestHeaders(): Record<string, string> {
  const key = window.weditAccessKey;
  if (!key) throw new AccessKeyError('missing');
  return { 'X-Wedit-Key': key };
}

function checkAccessStatus(res: Response): void {
  if (res.status === 401 || res.status === 403) {
    throw new AccessKeyError('invalid');
  }
}

export function customCssUrl(): string {
  return `api/custom.css?s=${encodeURIComponent(assetKey)}`;
}

export interface UploadResult {
  url: string;
  filename: string;
  bytes: number;
}

export interface SaveResult {
  version: string;
  ok: boolean;
  mtime_ms: number;
  bytes: number;
}

interface PrefetchedSocketState {
  socket: WebSocket;
  messages: Map<string, string>;
  closeCode?: number;
  stopped?: boolean;
  pageHidden?: boolean;
  detach: () => void;
}

declare global {
  interface Window {
    weditAccessKey?: string | null;
    weditInitialFile?: Promise<Response | null>;
    weditInitialSocket?: PrefetchedSocketState;
  }
}

function takePrefetchedSocket() {
  const initial = window.weditInitialSocket;
  delete window.weditInitialSocket;
  initial?.detach();
  return initial;
}

export function abortFileSocket(): void {
  takePrefetchedSocket()?.socket.close(1000, 'init-failed');
}

export async function fetchFile(): Promise<FilePayload> {
  const initial = window.weditInitialFile;
  delete window.weditInitialFile;
  const res = (await initial) ?? await fetch('api/file', {
    method: 'GET',
    headers: { Accept: 'application/json', ...requestHeaders() },
    cache: 'no-store',
  });
  checkAccessStatus(res);
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}`);
  }
  const file = (await res.json()) as FilePayload;
  assetKey = file.asset_key;
  return file;
}

function putSave(body: Awaited<ReturnType<typeof prepareSaveBody>>): Promise<Response> {
  return fetch('api/file', {
    method: 'PUT',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      ...requestHeaders(),
    },
    body: JSON.stringify(body),
  });
}

export async function saveFile(
  content: string,
  baseVersion: string,
  manual = true,
  baseContent?: string,
): Promise<SaveResult | null> {
  const prepared = await prepareSaveBody(content, baseContent, baseVersion, manual);
  let res = await putSave(prepared);
  checkAccessStatus(res);
  // Only a rejected delta falls back once to a full save on the same baseline.
  if ('patch' in prepared && res.status === 422) {
    res = await putSave({ content, base_version: baseVersion, manual });
    checkAccessStatus(res);
  }
  if (res.status === 409) return null;
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}`);
  }
  const data = (await res.json()) as SaveResult;
  if (!data.ok) {
    throw new Error(text.saveRejected);
  }
  return data;
}

export async function exitSession(reason: 'saved' | 'closed' = 'closed'): Promise<void> {
  const res = await fetch('api/exit', {
    method: 'POST',
    keepalive: true,
    headers: {
      'Content-Type': 'application/json',
      ...requestHeaders(),
    },
    body: JSON.stringify({ reason }),
  });
  checkAccessStatus(res);
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}`);
  }
}

export async function uploadFile(file: File): Promise<UploadResult> {
  const filename = encodeURIComponent(file.name || '');
  const res = await fetch(`api/upload?filename=${filename}`, {
    method: 'POST',
    headers: {
      'Content-Type': file.type || 'application/octet-stream',
      Accept: 'application/json',
      ...requestHeaders(),
    },
    body: file,
  });
  checkAccessStatus(res);
  if (!res.ok) {
    let message = `HTTP ${res.status}`;
    try {
      const errBody = (await res.json()) as { error?: string };
      if (errBody.error) {
        message = errBody.error;
      }
    } catch {
      // Ignore non-JSON error responses
    }
    throw new Error(message);
  }
  const data = (await res.json()) as UploadResult;
  if (!data.url) {
    throw new Error(text.missingUrl);
  }
  return data;
}

export async function uploadImage(file: File): Promise<string> {
  const res = await uploadFile(file);
  return res.url;
}

const SCHEME_RE = /^[a-zA-Z][a-zA-Z\d+\-.]*:/;

/**
 * Rewrite relative image URLs (e.g. `./img/a.png`, `img/a.png`) to `api/assets/<path>`
 * so Milkdown renders local document assets served by the backend without mutating markdown,
 * while remaining compatible with reverse-proxy subpaths (e.g. `/s/<hash>/`).
 */
export function resolveAssetUrl(rawUrl: string): string {
  const url = rawUrl.trim();
  if (!url || url.startsWith('/') || url.startsWith('#') || SCHEME_RE.test(url)) {
    return rawUrl;
  }
  const normalized = url.replace(/^\.\//, '');
  const hashIdx = normalized.indexOf('#');
  const base = hashIdx >= 0 ? normalized.slice(0, hashIdx) : normalized;
  const hash = hashIdx >= 0 ? normalized.slice(hashIdx) : '';
  const sep = base.includes('?') ? '&' : '?';
  return `api/assets/${base}${sep}s=${encodeURIComponent(assetKey)}${hash}`;
}

export interface WsCursorMessage {
  type: 'cursor';
  line: number;
  total_lines: number;
  text?: string;
}

export interface SocketHandlers {
  onFileChanged: (version?: string) => void;
  hasUnsavedChanges: () => boolean;
  onCursor?: (msg: WsCursorMessage) => void;
  onShutdown?: () => void;
}

export function connectFileSocket(handlers: SocketHandlers): (reason?: string) => void {
  let closed = false;
  let socket: WebSocket | null = null;
  let reconnectTimer: number | undefined;
  let attempt = 0;

  const stop = (reason?: string) => {
    if (closed) return;
    closed = true;
    window.removeEventListener('pagehide', handlePageHide);
    window.clearTimeout(reconnectTimer);
    if (reason) socket?.close(1000, reason);
    else socket?.close();
  };

  const shutdown = () => {
    handlers.onShutdown?.();
    stop();
  };

  const handleMessage = (data: unknown) => {
    if (closed || typeof data !== 'string') return;
    let msg;
    try { msg = JSON.parse(data); } catch { return; }
    if (!msg) return;
    if (msg.type === 'shutdown') {
      if (socket?.readyState === WebSocket.OPEN) {
        socket.send(handlers.hasUnsavedChanges() ? 'shutdown_ack_dirty' : 'shutdown_ack');
      }
      shutdown();
      return;
    }
    if (
      msg.type === 'cursor' &&
      typeof msg.line === 'number' &&
      typeof msg.total_lines === 'number'
    ) {
      handlers.onCursor?.({
        type: 'cursor',
        line: msg.line,
        total_lines: msg.total_lines,
        text: typeof msg.text === 'string' ? msg.text : undefined,
      });
      return;
    }
    if (msg.type === 'file_changed') {
      handlers.onFileChanged(typeof msg.version === 'string' ? msg.version : undefined);
    }
  };

  const disconnected = async (code: number) => {
    socket = null;
    if (closed) return;
    // Only probe after a reconnect failed. A transient outage must remain retryable.
    if (attempt > 0 && code === 1006) {
      try {
        const res = await fetch('api/file', {
          method: 'HEAD', headers: requestHeaders(), cache: 'no-store', signal: AbortSignal.timeout(3000),
        });
        checkAccessStatus(res);
      } catch (err) {
        if (!closed && err instanceof AccessKeyError) return shutdown();
      }
      if (closed) return;
    }
    const delay = Math.min(200 * Math.pow(1.5, attempt++), 10_000);
    reconnectTimer = window.setTimeout(() => connect(), delay);
  };

  const connect = (initial?: PrefetchedSocketState) => {
    if (closed) return;
    const key = window.weditAccessKey;
    if (!key) return shutdown();
    const wsUrl = new URL('ws', window.location.href);
    wsUrl.protocol = wsUrl.protocol === 'https:' ? 'wss:' : 'ws:';
    socket = initial?.socket
      ?? new WebSocket(wsUrl.toString(), ['wedit', `key.${key}`]);
    if (initial?.pageHidden) return stop();
    if (initial?.stopped) return shutdown();
    socket.addEventListener('open', () => { attempt = 0; });
    socket.addEventListener('message', event => handleMessage(event.data));
    socket.addEventListener('close', event => disconnected(event.code));
    initial?.messages.forEach(handleMessage);
    if (initial?.closeCode !== undefined) disconnected(initial.closeCode);
  };

  const handlePageHide = () => stop(handlers.hasUnsavedChanges() ? 'pagehide-dirty' : 'pagehide-saved');
  window.addEventListener('pagehide', handlePageHide);
  connect(takePrefetchedSocket());
  return (reason?: string) => stop(reason);
}
