import { afterEach, beforeEach, expect, test } from 'bun:test';
import {
  AccessKeyError,
  abortFileSocket,
  connectFileSocket,
  customCssUrl,
  exitSession,
  fetchFile,
  resolveAssetUrl,
  saveFile,
  uploadFile,
} from '../src/api.ts';
import { text } from '../src/i18n.ts';

const original = { window: globalThis.window, WebSocket: globalThis.WebSocket, fetch: globalThis.fetch };
const html = await Bun.file(new URL('../index.html', import.meta.url)).text();
const preload = new Function('fetch', html.split('<script>')[1].split('</script>')[0]);
let actions: string[];
let reconnect: (() => void) | undefined;
let sockets: Socket[];

class Socket extends EventTarget {
  static OPEN = 1;
  readyState = 1;
  onmessage?: (event: MessageEvent) => void;
  onclose?: (event: CloseEvent) => void;
  protocols?: string[];
  constructor(public url: string, protocols?: string | string[]) {
    super();
    this.protocols = typeof protocols === 'string' ? [protocols] : protocols;
    sockets.push(this);
  }
  receive(msg: object) {
    const event = new MessageEvent('message', { data: JSON.stringify(msg) });
    this.onmessage?.(event);
    this.dispatchEvent(event);
  }
  send(data: string) { actions.push(data); }
  close(_code?: number, reason?: string) { actions.push(reason ?? 'close'); }
}

beforeEach(() => {
  actions = [];
  sockets = [];
  reconnect = undefined;
  Object.assign(globalThis, {
    WebSocket: Socket,
    window: Object.assign(new EventTarget(), {
      location: new URL('http://localhost:4101/#abcdefghij'),
      setTimeout(cb: () => void) { reconnect = cb; },
      clearTimeout() { reconnect = undefined; },
      close() { actions.push('window.close'); },
    }),
  });
  preload(() => Promise.resolve(null));
});

afterEach(() => {
  Object.assign(globalThis, original);
});

function attach(dirty = true) {
  return connectFileSocket({
    onFileChanged: version => actions.push(String(version)),
    onCursor: msg => actions.push(String(msg.line)),
    onShutdown: () => actions.push('shutdown'),
    hasUnsavedChanges: () => dirty,
  });
}

test('reuses early connection and only replays latest updates', () => {
  const ws = sockets[0];
  ws.receive({ type: 'file_changed' });
  ws.receive({ type: 'cursor', line: 1, total_lines: 9 });
  ws.receive({ type: 'cursor', line: 3, total_lines: 9 });
  ws.receive({ type: 'file_changed', version: 'v2' });
  attach();
  expect(sockets).toHaveLength(1);
  expect(sockets[0].protocols).toEqual(['wedit', 'key.abcdefghij']);
  expect(actions).toEqual(['v2', '3']);
  window.dispatchEvent(new Event('pagehide'));
  expect(actions.at(-1)).toBe('pagehide-dirty');
  expect(reconnect).toBeUndefined();
});

test('handles the initial bare file_changed', () => {
  attach();
  sockets[0].receive({ type: 'file_changed' });
  expect(actions).toEqual(['undefined']);
  sockets[0].receive({ type: 'file_changed', version: 'v2' });
  expect(actions).toEqual(['undefined', 'v2']);
});

test('acknowledges shutdown immediately even before the editor loads', () => {
  sockets[0].receive({ type: 'shutdown' });
  expect(actions).toEqual(['shutdown_ack', 'window.close']);
  attach();
  expect(actions).toEqual(['shutdown_ack', 'window.close', 'shutdown', 'close']);
});

test('acknowledges shutdown with dirty flag when editor has unsaved work', () => {
  attach(true);
  sockets[0].receive({ type: 'shutdown' });
  expect(actions).toEqual(['shutdown_ack_dirty', 'shutdown', 'close']);
});

test('acknowledges shutdown cleanly when editor has no unsaved work', () => {
  attach(false);
  sockets[0].receive({ type: 'shutdown' });
  expect(actions).toEqual(['shutdown_ack', 'shutdown', 'close']);
});

test('reconnects after early network failure with only the startup key', () => {
  sockets[0].onclose?.({ code: 1006 } as CloseEvent);
  attach();
  reconnect?.();
  expect(sockets[1].url).toBe('ws://localhost:4101/ws');
  expect(sockets[1].protocols).toEqual(['wedit', 'key.abcdefghij']);
});

test('cleans up preconnection on init failure', () => {
  abortFileSocket();
  expect(actions).toEqual(['init-failed']);
  expect(window.weditInitialSocket).toBeUndefined();
});

test('resolves API, asset and WebSocket URLs relative to a reverse-proxy subpath', async () => {
  sockets = [];
  const fetched: string[] = [];
  Object.assign(window, {
    location: new URL('https://edit.example.com/s/abc123/#zyxwvutsrq'),
  });
  preload((url: string) => {
    fetched.push(url);
    return Promise.resolve(new Response(JSON.stringify({
      asset_key: 'asset-key', version: 'v1', path: '/a.md', filename: 'a.md', content: '', mtime_ms: 0,
    }), { status: 200 }));
  });

  expect(fetched).toEqual(['api/file']);
  await fetchFile();
  expect(sockets[0].url).toBe('wss://edit.example.com/s/abc123/ws');
  expect(sockets[0].protocols).toEqual(['wedit', 'key.zyxwvutsrq']);

  sockets[0].onclose?.({ code: 1006 } as CloseEvent);
  attach();
  reconnect?.();
  expect(sockets[1].url).toBe('wss://edit.example.com/s/abc123/ws');

  expect(resolveAssetUrl('./img/demo.png')).toBe('api/assets/img/demo.png?s=asset-key');
  expect(resolveAssetUrl('img/demo.png#top')).toBe('api/assets/img/demo.png?s=asset-key#top');
  expect(resolveAssetUrl('img/demo.png?v=2#top')).toBe('api/assets/img/demo.png?v=2&s=asset-key#top');
  expect(resolveAssetUrl('https://cdn.example.com/a.png')).toBe('https://cdn.example.com/a.png');
  expect(resolveAssetUrl('/abs/a.png')).toBe('/abs/a.png');
});

test('prefetches with the startup key header, keeps the fragment, and captures the key', () => {
  sockets = [];
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  window.location.hash = '#ab12cd34ef';
  preload((url: string, init?: RequestInit) => {
    calls.push({ url, init });
    return Promise.resolve(null);
  });
  expect(calls).toHaveLength(1);
  expect(calls[0].url).toBe('api/file');
  expect(new Headers(calls[0].init?.headers).get('X-Wedit-Key')).toBe('ab12cd34ef');
  expect(window.location.hash).toBe('#ab12cd34ef');
  expect(sockets[0].protocols).toEqual(['wedit', 'key.ab12cd34ef']);

  window.location.hash = '#changed123';
  sockets[0].onclose?.({ code: 1006 } as CloseEvent);
  attach();
  reconnect?.();
  expect(sockets[1].protocols).toEqual(['wedit', 'key.ab12cd34ef']);
});

test('shows safe no-request state when the launch key is missing or malformed', async () => {
  for (const hash of ['', '#abcdefgh', '#Ab12cd34ef', '#ab12_-34ef']) {
    sockets = [];
    const calls: string[] = [];
    window.location.hash = hash;
    preload((url: string) => {
      calls.push(url);
      return Promise.resolve(null);
    });
    expect(calls).toEqual([]);
    expect(sockets).toEqual([]);
    expect(window.weditAccessKey).toBeNull();
  }
  delete window.weditInitialFile;
  await expect(fetchFile()).rejects.toBeInstanceOf(AccessKeyError);
  await expect(fetchFile()).rejects.toThrow(text.missingAccessKey);
});

test('rejects a server access-key failure with a friendly error', async () => {
  for (const status of [401, 403]) {
    delete window.weditInitialFile;
    Object.assign(globalThis, {
      fetch: async () => new Response('{}', { status }),
    });
    await expect(fetchFile()).rejects.toBeInstanceOf(AccessKeyError);
    await expect(fetchFile()).rejects.toThrow(text.invalidAccessKey);
  }
});

test('sends only X-Wedit-Key on API requests and uses asset_key for asset and custom CSS URLs', async () => {
  delete window.weditInitialFile;
  const requests: Array<{ url: string; init?: RequestInit }> = [];
  Object.assign(globalThis, {
    fetch: async (url: string, init?: RequestInit) => {
      requests.push({ url, init });
      if (url === 'api/exit') return new Response(null, { status: 204 });
      if (url.startsWith('api/upload')) {
        return new Response(JSON.stringify({ url: 'a.png', filename: 'a.png', bytes: 1 }), { status: 200 });
      }
      if (init?.method === 'PUT') {
        return new Response(JSON.stringify({ version: 'v2', ok: true, mtime_ms: 1, bytes: 1 }), { status: 200 });
      }
      return new Response(JSON.stringify({
        asset_key: 'asset-key', version: 'v1', path: '/a.md', filename: 'a.md', content: '', mtime_ms: 0,
      }), { status: 200 });
    },
  });

  await fetchFile();
  await saveFile('x', 'v1');
  await exitSession();
  await uploadFile(new File(['x'], 'a.png', { type: 'image/png' }));

  expect(requests.map(r => r.url)).toEqual([
    'api/file',
    'api/file',
    'api/exit',
    'api/upload?filename=a.png',
  ]);
  for (const request of requests) {
    expect(new Headers(request.init?.headers).get('X-Wedit-Key')).toBe('abcdefghij');
    expect(request.url).not.toContain('abcdefgh');
  }
  expect(customCssUrl()).toBe('api/custom.css?s=asset-key');
  expect(resolveAssetUrl('img/a.png')).toBe('api/assets/img/a.png?s=asset-key');
  expect(resolveAssetUrl('img/a.png?v=2#top')).toBe('api/assets/img/a.png?v=2&s=asset-key#top');
  expect(resolveAssetUrl('https://cdn.example.com/a.png')).toBe('https://cdn.example.com/a.png');
  expect(resolveAssetUrl('api/assets/a.png')).not.toContain('abcdefgh');
});

test('a failed reconnect retries offline but stops when the port belongs to a new instance', async () => {
  const probes: RequestInit[] = [];
  Object.assign(globalThis, {
    fetch: async (_url: string, init: RequestInit) => {
      probes.push(init);
      if (probes.length === 1) throw new TypeError('offline');
      return new Response(null, { status: 403 });
    },
  });
  attach();
  for (let i = 0; i < 3; i++) {
    sockets[i].dispatchEvent(new CloseEvent('close', { code: 1006 }));
    await Bun.sleep(0);
    reconnect?.();
  }
  expect(sockets).toHaveLength(3);
  expect(probes.map(p => p.method)).toEqual(['HEAD', 'HEAD']);
  expect(new Headers(probes[1].headers).get('X-Wedit-Key')).toBe('abcdefghij');
  expect(actions).toEqual(['shutdown']);
  expect(reconnect).toBeUndefined();
});

test('saving with a stale key signals lost access, conflicts remain recoverable', async () => {
  for (const status of [401, 403, 409]) {
    Object.assign(globalThis, { fetch: async () => new Response(null, { status }) });
    const result = saveFile('unsaved', 'old');
    if (status === 409) expect(await result).toBeNull();
    else await expect(result).rejects.toBeInstanceOf(AccessKeyError);
  }
});
