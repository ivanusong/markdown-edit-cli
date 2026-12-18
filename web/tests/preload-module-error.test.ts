import { beforeEach, expect, test } from 'bun:test';

let window: Window;
const html = await Bun.file(new URL('../index.html', import.meta.url)).text();
const preload = new Function('window', 'WebSocket', 'fetch', html.split('<script>')[1].split('</script>')[0]);
let actions: string[];
let sockets: Socket[];

class Socket extends EventTarget {
  static OPEN = 1;
  readyState = 1;
  onmessage?: (event: MessageEvent) => void;
  onclose?: (event: CloseEvent) => void;
  constructor(public url: string, public protocols?: string | string[]) {
    super();
    sockets.push(this);
  }
  send(data: string) { actions.push(data); }
  close(_code?: number, reason?: string) {
    actions.push(reason ?? 'close');
    this.readyState = 3;
  }
}

function dispatchError(target: unknown) {
  const event = new Event('error');
  Object.defineProperty(event, 'target', { value: target });
  window.dispatchEvent(event);
}

function moduleScript(src: string) {
  return { tagName: 'SCRIPT', type: 'module', src };
}

beforeEach(() => {
  actions = [];
  sockets = [];
  window = Object.assign(new EventTarget(), {
    location: new URL('http://localhost:4101/#abcdefghij'),
  }) as unknown as Window;
  preload(window, Socket, () => Promise.resolve(null));
});

test('closes the prebuilt socket when the main module fails to download', () => {
  dispatchError(moduleScript('/src/main.ts'));
  expect(actions).toEqual(['init-failed']);
  expect(sockets[0].readyState).toBe(3);
  expect(window.weditInitialSocket).toBeUndefined();

  window.dispatchEvent(new Event('pagehide'));
  expect(actions).toEqual(['init-failed']);
});

test('accepts a Vite-built entry module moved into head', () => {
  dispatchError(moduleScript('./assets/index-CBWawkeD.js'));
  expect(actions).toEqual(['init-failed']);
});

test('ignores errors from other resources and the Vite dev client', () => {
  dispatchError({ tagName: 'LINK', type: '' });
  dispatchError({ tagName: 'IMG', type: '' });
  dispatchError({ tagName: 'SCRIPT', type: 'text/javascript' });
  dispatchError(moduleScript('./@vite/client'));
  expect(actions).toEqual([]);
  expect(window.weditInitialSocket).toBeDefined();
  expect(sockets[0].readyState).toBe(1);
});

test('does not close a socket already taken over by the editor', () => {
  const state = window.weditInitialSocket!;
  delete window.weditInitialSocket;
  dispatchError(moduleScript('/src/main.ts'));
  expect(actions).toEqual([]);

  window.weditInitialSocket = state;
  state.detach();
  dispatchError(moduleScript('/src/main.ts'));
  expect(actions).toEqual([]);
  expect(sockets[0].readyState).toBe(1);
});
