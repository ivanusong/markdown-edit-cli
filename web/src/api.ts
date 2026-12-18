import { text } from './i18n.ts';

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
  session_id?: string;
  version: string;
  path: string;
  filename: string;
  content: string;
  mtime_ms: number;
  config?: FileConfig;
}

export class SessionMismatchError extends Error {
  constructor() {
    super('Session mismatch');
    this.name = 'SessionMismatchError';
  }
}

let activeSessionId: string | null = null;

export function setSessionId(id: string | null): void {
  activeSessionId = id;
}

function sessionHeaders(): Record<string, string> {
  return activeSessionId ? { 'X-Wedit-Session': activeSessionId } : {};
}

export class AccessKeyError extends Error {
  constructor(kind: 'missing' | 'invalid') {
    super(kind === 'missing' ? text.missingAccessKey : text.invalidAccessKey);
    this.name = 'AccessKeyError';
  }
}

function accessKeyHeaders(): Record<string, string> {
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
  return activeSessionId
    ? `api/custom.css?s=${encodeURIComponent(activeSessionId)}`
    : 'api/custom.css';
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
  sessionId?: string;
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
    headers: { Accept: 'application/json', ...sessionHeaders(), ...accessKeyHeaders() },
    cache: 'no-store',
  });
  checkAccessStatus(res);
  if (res.status === 410) {
    throw new SessionMismatchError();
  }
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}`);
  }
  return (await res.json()) as FilePayload;
}

export async function saveFile(
  content: string,
  baseVersion: string,
  manual = true,
): Promise<SaveResult | null> {
  const res = await fetch('api/file', {
    method: 'PUT',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      ...sessionHeaders(),
      ...accessKeyHeaders(),
    },
    body: JSON.stringify({ content, base_version: baseVersion, manual }),
  });
  checkAccessStatus(res);
  if (res.status === 410) {
    throw new SessionMismatchError();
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
      ...sessionHeaders(),
      ...accessKeyHeaders(),
    },
    body: JSON.stringify({ reason }),
  });
  checkAccessStatus(res);
  if (res.status === 410) {
    throw new SessionMismatchError();
  }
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
      ...sessionHeaders(),
      ...accessKeyHeaders(),
    },
    body: file,
  });
  checkAccessStatus(res);
  if (res.status === 410) {
    throw new SessionMismatchError();
  }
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
  if (!activeSessionId) {
    return `api/assets/${normalized}`;
  }
  const hashIdx = normalized.indexOf('#');
  const base = hashIdx >= 0 ? normalized.slice(0, hashIdx) : normalized;
  const hash = hashIdx >= 0 ? normalized.slice(hashIdx) : '';
  const sep = base.includes('?') ? '&' : '?';
  return `api/assets/${base}${sep}s=${encodeURIComponent(activeSessionId)}${hash}`;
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
    if (msg.type === 'shutdown' && socket?.readyState === WebSocket.OPEN) {
      socket.send(handlers.hasUnsavedChanges() ? 'shutdown_ack_dirty' : 'shutdown_ack');
    }
    if (msg.type === 'shutdown' || msg.type === 'session_mismatch' ||
        (msg.session_id && activeSessionId && msg.session_id !== activeSessionId)) {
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

  const disconnected = (code: number) => {
    socket = null;
    if (closed) return;
    if (code === 4001) return shutdown();
    const delay = Math.min(200 * Math.pow(1.5, attempt++), 10_000);
    reconnectTimer = window.setTimeout(() => connect(), delay);
  };

  const connect = (initial?: PrefetchedSocketState) => {
    if (closed) return;
    const key = window.weditAccessKey;
    if (!key) return shutdown();
    const wsUrl = new URL('ws', window.location.href);
    wsUrl.protocol = wsUrl.protocol === 'https:' ? 'wss:' : 'ws:';
    if (activeSessionId) {
      wsUrl.searchParams.set('session', activeSessionId);
    }
    socket = initial?.socket
      ?? new WebSocket(wsUrl.toString(), ['wedit', `key.${key}`]);
    if (initial?.pageHidden) return stop();
    if (initial?.stopped || (initial?.sessionId && activeSessionId && initial.sessionId !== activeSessionId)) {
      return shutdown();
    }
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
