import { text } from './i18n.ts';

export interface FileConfig {
  font_family?: string | null;
  font_size?: number | null;
  line_height?: number | null;
  content_width?: number | null;
  text_align?: 'left' | 'justify' | null;
  has_theme?: boolean;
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
  return activeSessionId ? { 'X-Mde-Session': activeSessionId } : {};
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

declare global {
  interface Window {
    mdeInitialFile?: Promise<Response | null>;
  }
}

export async function fetchFile(): Promise<FilePayload> {
  const initial = window.mdeInitialFile;
  delete window.mdeInitialFile;
  const res = (await initial) ?? await fetch('/api/file', {
    method: 'GET',
    headers: { Accept: 'application/json', ...sessionHeaders() },
    cache: 'no-store',
  });
  if (res.status === 410) {
    throw new SessionMismatchError();
  }
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}`);
  }
  return (await res.json()) as FilePayload;
}

export async function saveFile(content: string, baseVersion: string): Promise<SaveResult | null> {
  const res = await fetch('/api/file', {
    method: 'PUT',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      ...sessionHeaders(),
    },
    body: JSON.stringify({ content, base_version: baseVersion }),
  });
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

export async function uploadFile(file: File): Promise<UploadResult> {
  const filename = encodeURIComponent(file.name || '');
  const res = await fetch(`/api/upload?filename=${filename}`, {
    method: 'POST',
    headers: {
      'Content-Type': file.type || 'application/octet-stream',
      Accept: 'application/json',
      ...sessionHeaders(),
    },
    body: file,
  });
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
 * Rewrite relative image URLs (e.g. `./img/a.png`, `img/a.png`) to `/api/assets/<path>`
 * so Milkdown renders local document assets served by the backend without mutating markdown.
 */
export function resolveAssetUrl(rawUrl: string): string {
  const url = rawUrl.trim();
  if (!url || url.startsWith('/') || url.startsWith('#') || SCHEME_RE.test(url)) {
    return rawUrl;
  }
  const normalized = url.replace(/^\.\//, '');
  if (!activeSessionId) {
    return `/api/assets/${normalized}`;
  }
  const hashIdx = normalized.indexOf('#');
  const base = hashIdx >= 0 ? normalized.slice(0, hashIdx) : normalized;
  const hash = hashIdx >= 0 ? normalized.slice(hashIdx) : '';
  const sep = base.includes('?') ? '&' : '?';
  return `/api/assets/${base}${sep}s=${encodeURIComponent(activeSessionId)}${hash}`;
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

export function connectFileSocket(handlers: SocketHandlers): () => void {
  let closed = false;
  let socket: WebSocket | null = null;
  let reconnectTimer: number | null = null;
  let attempt = 0;

  const connect = () => {
    if (closed) return;
    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const sessionQuery = activeSessionId ? `?session=${encodeURIComponent(activeSessionId)}` : '';
    const wsUrl = `${protocol}//${window.location.host}/ws${sessionQuery}`;
    socket = new WebSocket(wsUrl);

    socket.addEventListener('open', () => {
      attempt = 0;
    });

    socket.addEventListener('message', (event) => {
      if (typeof event.data !== 'string') return;
      try {
        const msg = JSON.parse(event.data) as {
          type?: string;
          version?: unknown;
          line?: unknown;
          total_lines?: unknown;
          text?: unknown;
        };
        if (msg.type === 'shutdown' || msg.type === 'session_mismatch') {
          closed = true;
          handlers.onShutdown?.();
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
      } catch {
        // Ignore malformed messages
      }
    });

    socket.addEventListener('close', (event) => {
      socket = null;
      if (closed) return;
      if (event.code === 4001) {
        closed = true;
        handlers.onShutdown?.();
        return;
      }
      const delay = Math.min(200 * Math.pow(1.5, attempt), 10_000);
      attempt += 1;
      reconnectTimer = window.setTimeout(connect, delay);
    });

    socket.addEventListener('error', () => {
      // Close event handles reconnect
    });
  };

  const handlePageHide = () => {
    closed = true;
    if (reconnectTimer !== null) {
      window.clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    if (socket && socket.readyState === WebSocket.OPEN) {
      socket.close(1000, handlers.hasUnsavedChanges() ? 'pagehide-dirty' : 'pagehide-saved');
    }
  };
  window.addEventListener('pagehide', handlePageHide);

  connect();

  return () => {
    window.removeEventListener('pagehide', handlePageHide);
    closed = true;
    if (reconnectTimer !== null) {
      window.clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    if (socket) {
      socket.close();
      socket = null;
    }
  };
}
