import { afterEach, beforeEach, expect, test } from 'bun:test';
import { abortFileSocket, connectFileSocket, resolveAssetUrl, setSessionId } from '../src/api.ts';

const original = { window: globalThis.window, WebSocket: globalThis.WebSocket };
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
  constructor(public url: string) {
    super();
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
  setSessionId('current');
  actions = [];
  sockets = [];
  reconnect = undefined;
  Object.assign(globalThis, {
    WebSocket: Socket,
    window: Object.assign(new EventTarget(), {
      location: new URL('http://localhost:4101/'),
      setTimeout(cb: () => void) { reconnect = cb; },
      clearTimeout() { reconnect = undefined; },
      close() { actions.push('window.close'); },
    }),
  });
  preload(() => Promise.resolve(null));
});

afterEach(() => {
  setSessionId(null);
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
  ws.receive({ type: 'file_changed', session_id: 'current' });
  ws.receive({ type: 'cursor', line: 1, total_lines: 9 });
  ws.receive({ type: 'cursor', line: 3, total_lines: 9 });
  ws.receive({ type: 'file_changed', version: 'v2' });
  attach();
  expect(sockets).toHaveLength(1);
  expect(actions).toEqual(['v2', '3']);
  window.dispatchEvent(new Event('pagehide'));
  expect(actions.at(-1)).toBe('pagehide-dirty');
  expect(reconnect).toBeUndefined();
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

test('reconnects with session after early network failure', () => {
  sockets[0].onclose?.({ code: 1006 } as CloseEvent);
  attach();
  reconnect?.();
  expect(sockets[1].url).toBe('ws://localhost:4101/ws?session=current');
});

test('rejects an early socket from a different session', () => {
  sockets[0].receive({ type: 'file_changed', session_id: 'previous' });
  attach();
  expect(actions).toEqual(['shutdown', 'close']);
});

test('cleans up preconnection on init failure', () => {
  abortFileSocket();
  expect(actions).toEqual(['init-failed']);
  expect(window.weditInitialSocket).toBeUndefined();
});

test('resolves API, asset and WebSocket URLs relative to a reverse-proxy subpath', () => {
  sockets = [];
  const fetched: string[] = [];
  Object.assign(window, {
    location: new URL('https://edit.example.com/s/abc123/'),
  });
  preload((url: string) => {
    fetched.push(url);
    return Promise.resolve(null);
  });

  expect(fetched).toEqual(['api/file']);
  expect(sockets[0].url).toBe('wss://edit.example.com/s/abc123/ws');

  sockets[0].onclose?.({ code: 1006 } as CloseEvent);
  attach();
  reconnect?.();
  expect(sockets[1].url).toBe('wss://edit.example.com/s/abc123/ws?session=current');

  expect(resolveAssetUrl('./img/demo.png')).toBe('api/assets/img/demo.png?s=current');
  expect(resolveAssetUrl('img/demo.png#top')).toBe('api/assets/img/demo.png?s=current#top');
  expect(resolveAssetUrl('https://cdn.example.com/a.png')).toBe('https://cdn.example.com/a.png');
  expect(resolveAssetUrl('/abs/a.png')).toBe('/abs/a.png');
});
