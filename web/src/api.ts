import { text } from './i18n.ts';

export interface FileConfig {
  font_family?: string | null;
  font_size?: number | null;
  line_height?: number | null;
  content_width?: number | null;
  text_align?: 'left' | 'justify' | null;
  has_custom_css?: boolean;
}

export interface FilePayload {
  path: string;
  filename: string;
  content: string;
  mtime_ms: number;
  config?: FileConfig;
}

export interface UploadResult {
  url: string;
  filename: string;
  bytes: number;
}

export interface SaveResult {
  ok: boolean;
  mtime_ms: number;
  bytes: number;
}

export interface WsFileChangedMessage {
  type: 'file_changed';
  content: string;
  mtime_ms: number;
}

export async function fetchFile(): Promise<FilePayload> {
  const res = await fetch('/api/file', {
    method: 'GET',
    headers: { Accept: 'application/json' },
    cache: 'no-store',
  });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}`);
  }
  return (await res.json()) as FilePayload;
}

export async function saveFile(content: string): Promise<SaveResult> {
  const res = await fetch('/api/file', {
    method: 'PUT',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify({ content }),
  });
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
    },
    body: file,
  });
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
  return `/api/assets/${normalized}`;
}

export interface WsCursorMessage {
  type: 'cursor';
  line: number;
  total_lines: number;
  text?: string;
}

export interface SocketHandlers {
  onFileChanged: (msg: WsFileChangedMessage) => void;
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
    const wsUrl = `${protocol}//${window.location.host}/ws`;
    socket = new WebSocket(wsUrl);

    socket.addEventListener('open', () => {
      attempt = 0;
    });

    socket.addEventListener('message', (event) => {
      if (typeof event.data !== 'string') return;
      try {
        const msg = JSON.parse(event.data) as {
          type?: string;
          content?: unknown;
          mtime_ms?: unknown;
          line?: unknown;
          total_lines?: unknown;
          text?: unknown;
        };
        if (msg.type === 'shutdown') {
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
        if (
          msg.type === 'file_changed' &&
          typeof msg.content === 'string' &&
          typeof msg.mtime_ms === 'number'
        ) {
          handlers.onFileChanged({
            type: 'file_changed',
            content: msg.content,
            mtime_ms: msg.mtime_ms,
          });
        }
      } catch {
        // Ignore malformed messages
      }
    });

    socket.addEventListener('close', () => {
      socket = null;
      if (closed) return;
      const delay = Math.min(1000 * Math.pow(1.5, attempt), 10_000);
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
