// Cloudflare Workers relay for wedit (wire-compatible with crates/wedit-relay).
//
// Every WebSocket message is one binary frame:
// - Control: UTF-8 JSON adjacently tagged enum, e.g. {"type":"ping"} or
//   {"type":"hello_v1","payload":{"resume":null}}.
// - Data: 1 byte kind (0 Body, 1 Text, 2 Binary, 3 TextMore, 4 BinaryMore),
//   big-endian u32 stream id, payload. MAX_FRAME = 256KiB; Text/Binary split
//   with *More fragments, Body chunks are independent frames.
//
// Worker: owns /_tunnel auth + id generation + the CLI WebSocket bridge (resume
// id lives inside Hello, so the Worker peeks Hello then opens the DO socket),
// and forwards /{id}/... to the Durable Object named by id. DO: one tunnel id;
// owns protocol state, HTTP/WS stream state machine, secret storage and alarms.

const MAX_FRAME = 256 * 1024, DATA_CHUNK = MAX_FRAME - 5, RETAIN_MS = 15_000;
const MAX_WS_MESSAGE = 64 * 1024 * 1024;
const K = { Body: 0, Text: 1, Binary: 2, TextMore: 3, BinaryMore: 4 } as const;
const CONTROL_TYPES = new Set(["hello_v1", "ready", "goodbye", "ping", "pong", "request", "response", "end", "cancel"]);
const FILTERED = new Set(["connection", "upgrade", "keep-alive", "transfer-encoding", "te", "trailer",
  "proxy-authorization", "proxy-authenticate", "sec-websocket-extensions", "sec-websocket-version",
  "sec-websocket-accept", "sec-websocket-key"]);
const ENC = new TextEncoder();

interface Env { TUNNEL: DurableObjectNamespace; RELAY_TOKEN?: string; MAX_BODY_SIZE?: string | number; IDLE_TIMEOUT?: string | number }
interface Meta { id: string; secret: string; alive: boolean; expiresAt: number | null }
interface Frame { type: string; payload?: any; stream?: number; kind?: number; data?: Uint8Array }
interface ResponseInfo { status: number; headers: [string, string][] }
interface Conn {
  ws: WebSocket; id: string; secret: string; isResume: boolean; phase: "hello" | "ready" | "done";
  bytesIn: number; bytesOut: number; last: number; streams: Map<number, StreamState>; nextStream: number;
  goodbye: boolean; finished: boolean;
  helloTimeout?: ReturnType<typeof setTimeout>; heartbeat?: ReturnType<typeof setInterval>;
}
interface StreamState {
  id: number; conn: Conn; wsMode: boolean; response: ResponseInfo | null; responseError: string | null;
  waiters?: { resolve: (r: ResponseInfo) => void; reject: (e: Error) => void };
  chunks: Uint8Array[]; controller?: ReadableStreamDefaultController<Uint8Array>;
  ended: boolean; closed: boolean; noBody: boolean; ws?: WebSocket; wsClosed: boolean; frag: Fragments;
}

const log = (event: string, extra: Record<string, unknown> = {}) => console.log(JSON.stringify({ event, ...extra }));
function envNumber(v: unknown, fallback: number): number {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() ? Number(v) : NaN;
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback;
}
function randomHex32(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("");
}
const forwardHeader = (name: string) => !FILTERED.has(name.toLowerCase());
function ab(u8: Uint8Array): ArrayBuffer {
  return u8.byteOffset === 0 && u8.byteLength === u8.buffer.byteLength ? (u8.buffer as ArrayBuffer) : (u8.slice().buffer as ArrayBuffer);
}
function toU8(data: unknown): Uint8Array | null {
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  return null;
}
function decodeFrame(bytes: Uint8Array): Frame | null {
  if (bytes.byteLength > MAX_FRAME || bytes.byteLength === 0) return null;
  if (bytes[0] === 0x7b) {
    try {
      const obj = JSON.parse(new TextDecoder().decode(bytes));
      return obj && typeof obj === "object" && CONTROL_TYPES.has(obj.type) ? obj : null;
    } catch { return null; }
  }
  if (bytes.byteLength < 5 || bytes[0] > K.BinaryMore) return null;
  const stream = (((bytes[1] << 24) | (bytes[2] << 16) | (bytes[3] << 8) | bytes[4]) >>> 0);
  return { type: "data", stream, kind: bytes[0], data: bytes.subarray(5) };
}
function frameStream(frame: Frame): number | null {
  if (frame.type === "data") return typeof frame.stream === "number" ? frame.stream : null;
  const s = ["request", "response", "end", "cancel"].includes(frame.type) ? frame.payload?.stream : undefined;
  return typeof s === "number" ? s : null;
}
function safeClose(ws: WebSocket, code?: number, reason?: string): void {
  try {
    if (code !== undefined && ![1005, 1006, 1015].includes(code)) ws.close(code, (reason ?? "").slice(0, 120));
    else ws.close();
  } catch { try { ws.close(); } catch {} }
}
function safeSend(ws: WebSocket, data: any): boolean {
  try { ws.send(data); return true; } catch { return false; }
}
function sendBytes(conn: Conn, bytes: Uint8Array): boolean {
  if (conn.finished) return false;
  conn.bytesOut += bytes.byteLength;
  return safeSend(conn.ws, ab(bytes));
}
const sendControl = (conn: Conn, frame: unknown) => sendBytes(conn, ENC.encode(JSON.stringify(frame)));
function sendData(conn: Conn, stream: number, kind: number, data: Uint8Array): boolean {
  const total = data.byteLength, count = Math.max(1, Math.ceil(total / DATA_CHUNK));
  for (let i = 0; i < count; i++) {
    const start = i * DATA_CHUNK, end = Math.min(start + DATA_CHUNK, total);
    let tag: number = kind;
    if (end < total && kind === K.Text) tag = K.TextMore;
    else if (end < total && kind === K.Binary) tag = K.BinaryMore;
    const out = new Uint8Array(5 + end - start);
    out[0] = tag; out[1] = (stream >>> 24) & 255; out[2] = (stream >>> 16) & 255; out[3] = (stream >>> 8) & 255; out[4] = stream & 255;
    out.set(data.subarray(start, end), 5);
    if (!sendBytes(conn, out)) return false;
  }
  return true;
}

class Fragments {
  private chunks: Uint8Array[] = [];
  private len = 0;
  private text: boolean | null = null;
  push(kind: number, data: Uint8Array): Uint8Array | null {
    const text = kind === K.Text || kind === K.TextMore;
    if (kind === K.Body || (this.text !== null && this.text !== text)) throw new Error("invalid fragments");
    if (this.len + data.byteLength > MAX_WS_MESSAGE) throw new Error("ws message too large");
    if (kind === K.TextMore || kind === K.BinaryMore) { this.text = text; this.chunks.push(data); this.len += data.byteLength; return null; }
    if (this.text === null) return data;
    this.text = null; this.chunks.push(data); this.len += data.byteLength;
    const out = new Uint8Array(this.len);
    let off = 0;
    for (const c of this.chunks) { out.set(c, off); off += c.byteLength; }
    this.chunks = []; this.len = 0;
    return out;
  }
}

function waitResponse(stream: StreamState, timeoutMs: number): Promise<ResponseInfo> {
  if (stream.response) return Promise.resolve(stream.response);
  if (stream.responseError) return Promise.reject(new Error(stream.responseError));
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { if (stream.waiters) { stream.waiters = undefined; reject(new Error("timeout")); } }, timeoutMs);
    stream.waiters = {
      resolve: (r) => { clearTimeout(timer); resolve(r); },
      reject: (e) => { clearTimeout(timer); reject(e); },
    };
  });
}
function dropStream(conn: Conn, stream: StreamState, notifyCli: boolean, reason: string): void {
  const existed = conn.streams.delete(stream.id);
  stream.closed = true;
  if (stream.waiters) { const w = stream.waiters; stream.waiters = undefined; w.reject(new Error(reason)); }
  if (stream.controller) { const c = stream.controller; stream.controller = undefined; try { c.error(new Error(reason)); } catch {} }
  if (stream.ws && !stream.wsClosed) { stream.wsClosed = true; safeClose(stream.ws, 1011, reason); }
  if (notifyCli && existed) sendControl(conn, { type: "cancel", payload: { stream: stream.id } });
}

export class Tunnel implements DurableObject {
  private meta: Meta | null = null;
  private loaded = false;
  private loading: Promise<void> | null = null;
  private storageChain: Promise<unknown> = Promise.resolve();
  private conn: Conn | null = null;
  private maxBody: number;
  private idleMs: number;

  constructor(private ctx: DurableObjectState, private env: Env) {
    this.maxBody = envNumber(env.MAX_BODY_SIZE, 100 * 1024 * 1024);
    this.idleMs = envNumber(env.IDLE_TIMEOUT, 90) * 1000;
  }
  private ensureLoaded(): Promise<void> {
    if (this.loaded) return Promise.resolve();
    if (!this.loading) {
      this.loading = (async () => {
        this.meta = (await this.ctx.storage.get<Meta>("meta")) ?? null;
        this.loaded = true;
        const now = Date.now();
        if (this.meta?.alive && !this.conn) {
          // DO rebuilt while CLI was gone: keep secret for the 15s resume window.
          this.meta = { ...this.meta, alive: false, expiresAt: now + RETAIN_MS };
          this.persistMeta(); this.setAlarm(this.meta.expiresAt!);
        } else if (this.meta && !this.meta.alive && this.meta.expiresAt != null && this.meta.expiresAt <= now) {
          this.meta = null; this.persistMeta(); this.clearAlarm();
        }
      })().catch((err) => { this.loading = null; throw err; });
    }
    return this.loading;
  }
  private queueStorage(fn: () => Promise<unknown>): void {
    this.storageChain = this.storageChain.then(fn, fn).catch((err) => log("storage_error", { reason: String(err) }));
  }
  private persistMeta(): void {
    const meta = this.meta ? { ...this.meta } : null;
    this.queueStorage(() => (meta ? this.ctx.storage.put("meta", meta) : this.ctx.storage.delete("meta")));
  }
  private setAlarm(at: number): void { this.queueStorage(() => this.ctx.storage.setAlarm(at)); }
  private clearAlarm(): void { this.queueStorage(() => this.ctx.storage.deleteAlarm()); }
  private logForwardError(id: string, status: number, reason: string): void { log("forward_error", { id, status, reason }); }

  async alarm(): Promise<void> {
    await this.ensureLoaded();
    if (this.meta && !this.meta.alive && this.meta.expiresAt != null && Date.now() >= this.meta.expiresAt) {
      this.meta = null; this.persistMeta();
    }
  }
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    return url.pathname === "/_connect" ? this.handleConnect(request) : this.handleForward(request, url);
  }

  private async handleConnect(request: Request): Promise<Response> {
    const h = request.headers, id = h.get("x-wedit-id") || "";
    if (h.get("upgrade")?.toLowerCase() !== "websocket" || !id) return new Response(null, { status: 400 });
    await this.ensureLoaded();
    const [client, server] = Object.values(new WebSocketPair()) as [WebSocket, WebSocket];
    server.accept();
    const conn: Conn = {
      ws: server, id, secret: h.get("x-wedit-secret") || "", isResume: h.get("x-wedit-resume") === "1",
      phase: "hello", bytesIn: 0, bytesOut: 0, last: Date.now(), streams: new Map(), nextStream: 1,
      goodbye: false, finished: false,
    };
    conn.helloTimeout = setTimeout(() => {
      if (conn.phase === "hello" && !conn.finished) {
        log("register_rejected", { reason: "handshake_timeout", id });
        this.finishConn(conn, "handshake_timeout", false);
      }
    }, this.idleMs);
    server.addEventListener("message", (ev) => {
      if (conn.finished) return;
      const data = (ev as MessageEvent).data;
      if (conn.phase === "hello") this.handleHello(conn, data);
      else if (conn.phase === "ready") this.handleIncoming(conn, data);
    });
    server.addEventListener("close", () => { if (!conn.finished) this.finishConn(conn, "closed"); });
    server.addEventListener("error", () => { if (!conn.finished) this.finishConn(conn, "socket_error"); });
    return new Response(null, { status: 101, webSocket: client });
  }
  private rejectHello(conn: Conn, reason: string): void {
    log("register_rejected", { reason, id: conn.id });
    this.finishConn(conn, reason, false);
  }
  private handleHello(conn: Conn, data: unknown): void {
    const bytes = typeof data === "string" ? null : toU8(data);
    const frame = bytes ? decodeFrame(bytes) : null;
    if (!frame || frame.type !== "hello_v1") return this.rejectHello(conn, "invalid_hello");
    const p = frame.payload, resume = p && typeof p === "object" && "resume" in p ? p.resume : null;
    if (resume !== null && resume !== undefined && typeof resume !== "string") return this.rejectHello(conn, "invalid_hello");
    if (conn.isResume) {
      if (typeof resume !== "string") return this.rejectHello(conn, "invalid_resume");
      const idx = resume.indexOf(":");
      if (idx <= 0) return this.rejectHello(conn, "invalid_resume");
      const tokenId = resume.slice(0, idx), key = resume.slice(idx + 1), meta = this.meta;
      if (tokenId !== conn.id || !meta || meta.id !== conn.id || meta.secret !== key) return this.rejectHello(conn, "invalid_resume");
      if (!meta.alive && meta.expiresAt != null && Date.now() >= meta.expiresAt) {
        this.meta = null; this.persistMeta(); this.clearAlarm();
        return this.rejectHello(conn, "expired_resume");
      }
      if (this.conn && this.conn !== conn) this.finishConn(this.conn, "replaced", false);
      conn.secret = meta.secret;
      this.meta = { ...meta, alive: true, expiresAt: null };
    } else {
      if (resume !== null && resume !== undefined) return this.rejectHello(conn, "invalid_hello");
      if (!conn.secret) return this.rejectHello(conn, "missing_secret");
      if (this.conn) this.finishConn(this.conn, "replaced", false);
      this.meta = { id: conn.id, secret: conn.secret, alive: true, expiresAt: null };
    }
    this.persistMeta(); this.clearAlarm();
    if (conn.helloTimeout !== undefined) clearTimeout(conn.helloTimeout);
    conn.phase = "ready"; conn.last = Date.now(); this.conn = conn;
    log("connected", { id: conn.id, resumed: conn.isResume });
    conn.heartbeat = setInterval(() => {
      if (conn.finished) return;
      if (Date.now() - conn.last >= this.idleMs) { this.finishConn(conn, "idle_timeout"); return; }
      if (!sendControl(conn, { type: "ping" })) this.finishConn(conn, "send_failed");
    }, Math.max(1, Math.floor(this.idleMs / 3)));
    if (!sendControl(conn, { type: "ready", payload: { id: conn.id, resume: `${conn.id}:${this.meta!.secret}` } })) {
      this.finishConn(conn, "send_failed");
    }
  }
  private finishConn(conn: Conn, reason: string, route = true): void {
    if (conn.finished) return;
    const wasReady = conn.phase === "ready", wasCurrent = this.conn === conn;
    conn.finished = true; conn.phase = "done";
    if (conn.helloTimeout !== undefined) clearTimeout(conn.helloTimeout);
    if (conn.heartbeat !== undefined) clearInterval(conn.heartbeat);
    if (wasCurrent) this.conn = null;
    for (const s of conn.streams.values()) {
      s.closed = true; s.responseError = reason;
      if (s.waiters) { const w = s.waiters; s.waiters = undefined; w.reject(new Error(reason)); }
      if (s.controller) { const c = s.controller; s.controller = undefined; try { c.error(new Error(reason)); } catch {} }
      if (s.ws && !s.wsClosed) { s.wsClosed = true; safeClose(s.ws, 1011, "tunnel closed"); }
    }
    conn.streams.clear();
    try { conn.ws.close(); } catch {}
    if (wasReady) log("disconnected", { id: conn.id, bytes_in: conn.bytesIn, bytes_out: conn.bytesOut, goodbye: conn.goodbye, reason });
    if (route && wasReady && wasCurrent && this.meta) {
      if (conn.goodbye) { this.meta = null; this.persistMeta(); this.clearAlarm(); }
      else {
        this.meta = { ...this.meta, alive: false, expiresAt: Date.now() + RETAIN_MS };
        this.persistMeta(); this.setAlarm(this.meta.expiresAt!);
      }
    }
  }
  private handleIncoming(conn: Conn, data: unknown): void {
    if (typeof data === "string") return;
    const bytes = toU8(data);
    if (!bytes) return;
    if (bytes.byteLength > MAX_FRAME) return this.finishConn(conn, "frame_too_large");
    conn.bytesIn += bytes.byteLength; conn.last = Date.now();
    const frame = decodeFrame(bytes);
    if (!frame) return this.finishConn(conn, "invalid_frame");
    if (frame.type === "goodbye") { conn.goodbye = true; return this.finishConn(conn, "goodbye"); }
    if (frame.type === "ping") { if (!sendControl(conn, { type: "pong" })) this.finishConn(conn, "send_failed"); return; }
    if (frame.type === "pong") return;
    const sid = frameStream(frame);
    if (sid === null) return this.finishConn(conn, "invalid_frame");
    const stream = conn.streams.get(sid);
    if (frame.type === "end" || frame.type === "cancel") conn.streams.delete(sid);
    if (!stream) return;
    if (frame.type === "response") this.deliverResponse(stream, frame);
    else if (stream.wsMode) this.deliverWs(conn, stream, frame);
    else this.deliverHttp(stream, frame);
  }
  private deliverResponse(stream: StreamState, frame: Frame): void {
    if (stream.closed || stream.response) return;
    const p = frame.payload || {};
    stream.response = { status: Number(p.status) || 0, headers: Array.isArray(p.headers) ? p.headers : [] };
    if (stream.waiters) { const w = stream.waiters; stream.waiters = undefined; w.resolve(stream.response); }
  }
  private deliverHttp(stream: StreamState, frame: Frame): void {
    if (stream.closed) return;
    if (frame.type === "data") {
      if (frame.kind !== K.Body) return this.failHttp(stream, "invalid_body_frame");
      if (stream.noBody) return;
      if (stream.controller) { try { stream.controller.enqueue(frame.data!); } catch {} }
      else stream.chunks.push(frame.data!);
    } else if (frame.type === "end") {
      stream.ended = true;
      if (!stream.response) return this.failHttp(stream, "missing_response");
      if (stream.controller) { const c = stream.controller; stream.controller = undefined; try { c.close(); } catch {} }
    } else if (frame.type === "cancel") this.failHttp(stream, "cancelled");
    else this.failHttp(stream, "unexpected_frame");
  }
  private failHttp(stream: StreamState, reason: string): void {
    if (stream.closed) return;
    stream.closed = true; stream.responseError = reason;
    if (stream.waiters) { const w = stream.waiters; stream.waiters = undefined; w.reject(new Error(reason)); }
    if (stream.controller) { const c = stream.controller; stream.controller = undefined; try { c.error(new Error(reason)); } catch {} }
  }
  private deliverWs(conn: Conn, stream: StreamState, frame: Frame): void {
    if (stream.closed || stream.wsClosed) return;
    const ws = stream.ws!;
    if (frame.type === "data") {
      let msg: Uint8Array | null;
      try { msg = stream.frag.push(frame.kind!, frame.data!); } catch { return dropStream(conn, stream, true, "bad_fragments"); }
      if (!msg) return;
      try {
        if (frame.kind === K.Text) ws.send(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(msg));
        else ws.send(ab(msg));
      } catch { dropStream(conn, stream, true, "ws_send_failed"); }
    } else if (frame.type === "end") {
      stream.closed = true; stream.wsClosed = true;
      const p = frame.payload || {};
      safeClose(ws, typeof p.code === "number" ? p.code : undefined, String(p.reason ?? ""));
    } else if (frame.type === "cancel") {
      stream.closed = true; stream.wsClosed = true; safeClose(ws, 1011, "cancelled");
    } else dropStream(conn, stream, true, "unexpected_frame");
  }

  private async handleForward(request: Request, url: URL): Promise<Response> {
    await this.ensureLoaded();
    const pathAndQuery = url.pathname + url.search, id = url.pathname.slice(1).split("/")[0];
    const suffix = pathAndQuery.slice(1 + id.length);
    const fail = (status: number, reason: string) => { this.logForwardError(id, status, reason); return new Response(null, { status }); };
    if (!this.meta || this.meta.id !== id) return fail(404, "tunnel_not_found");
    const active = this.conn && !this.conn.finished && this.conn.phase === "ready" ? this.conn : null;
    if (!active) {
      const now = Date.now();
      if (!this.meta.alive && this.meta.expiresAt != null && now >= this.meta.expiresAt) {
        this.meta = null; this.persistMeta(); this.clearAlarm();
        return fail(404, "tunnel_expired");
      }
      if (this.meta.alive) {
        this.meta = { ...this.meta, alive: false, expiresAt: now + RETAIN_MS };
        this.persistMeta(); this.setAlarm(this.meta.expiresAt!);
      }
      return fail(503, "tunnel_offline");
    }
    const conn = active;
    if (!suffix.startsWith("/")) return new Response(null, { status: 302, headers: { Location: `/${id}/${suffix}` } });
    const path = suffix, wsPath = path.split("?")[0] === "/ws";
    if (wsPath && request.headers.get("upgrade")?.toLowerCase() !== "websocket") return fail(400, "not_websocket");
    const cl = request.headers.get("content-length");
    if (cl != null && Number.isFinite(Number(cl)) && Number(cl) > this.maxBody) return fail(413, "payload_too_large");
    const headers: [string, string][] = [];
    // workerd injects Accept-Encoding and may compress responses tunnel clients do not expect.
    request.headers.forEach((value, key) => { if (key !== "accept-encoding" && forwardHeader(key)) headers.push([key, value]); });
    const sid = conn.nextStream;
    conn.nextStream = ((sid + 1) >>> 0) || 1;
    const stream: StreamState = {
      id: sid, conn, wsMode: wsPath, response: null, responseError: null, waiters: undefined, chunks: [],
      controller: undefined, ended: false, closed: false, noBody: false, ws: undefined, wsClosed: false, frag: new Fragments(),
    };
    conn.streams.set(sid, stream);
    if (!sendControl(conn, { type: "request", payload: { stream: sid, method: request.method, path, headers, ws: wsPath } })) {
      conn.streams.delete(sid); this.finishConn(conn, "send_failed");
      return fail(502, "send_failed");
    }
    if (!wsPath) {
      try {
        const reader = request.body?.getReader();
        if (reader) {
          let remaining = this.maxBody;
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            if (!value || value.byteLength === 0) continue;
            if (value.byteLength > remaining) {
              dropStream(conn, stream, true, "payload_too_large");
              try { for (;;) { if ((await reader.read()).done) break; } } catch {}
              return fail(413, "payload_too_large");
            }
            remaining -= value.byteLength;
            if (!sendData(conn, sid, K.Body, value)) {
              dropStream(conn, stream, false, "send_failed"); this.finishConn(conn, "send_failed");
              return fail(502, "send_failed");
            }
          }
        }
      } catch {
        dropStream(conn, stream, true, "body_read_error");
        return fail(400, "body_read_error");
      }
      if (!sendControl(conn, { type: "end", payload: { stream: sid, code: null, reason: "" } })) {
        dropStream(conn, stream, false, "send_failed"); this.finishConn(conn, "send_failed");
        return fail(502, "send_failed");
      }
    }
    let response: ResponseInfo;
    try { response = await waitResponse(stream, this.idleMs); }
    catch (err) {
      const msg = err instanceof Error ? err.message : String(err), timeout = msg === "timeout";
      dropStream(conn, stream, true, msg);
      return fail(timeout ? 504 : 502, timeout ? "response_timeout" : "response_error");
    }
    if (wsPath) {
      if (response.status !== 101) {
        dropStream(conn, stream, true, "ws_rejected");
        return fail(response.status >= 200 && response.status <= 599 ? response.status : 502, "ws_rejected");
      }
      const protocol = response.headers.find(([k]) => k.toLowerCase() === "sec-websocket-protocol");
      const [client, server] = Object.values(new WebSocketPair()) as [WebSocket, WebSocket];
      server.accept();
      stream.ws = server;
      server.addEventListener("message", (ev) => {
        if (conn.finished || stream.closed || stream.wsClosed) return;
        const data = (ev as MessageEvent).data;
        let ok = true;
        if (typeof data === "string") ok = sendData(conn, sid, K.Text, ENC.encode(data));
        else { const bytes = toU8(data); if (bytes) ok = sendData(conn, sid, K.Binary, bytes); }
        if (!ok) { dropStream(conn, stream, false, "send_failed"); this.finishConn(conn, "send_failed"); }
      });
      server.addEventListener("close", (ev) => {
        if (stream.wsClosed) return;
        stream.wsClosed = true; stream.closed = true;
        if (!conn.streams.delete(sid)) return;
        const e = ev as any, code = typeof e.code === "number" ? e.code : null;
        const ok = code === 1006
          ? sendControl(conn, { type: "cancel", payload: { stream: sid } })
          : sendControl(conn, { type: "end", payload: { stream: sid, code, reason: typeof e.reason === "string" ? e.reason : "" } });
        if (!ok) this.finishConn(conn, "send_failed");
      });
      server.addEventListener("error", () => { if (!stream.wsClosed) dropStream(conn, stream, true, "ws_error"); });
      const init: ResponseInit & { webSocket?: WebSocket } = { status: 101, webSocket: client };
      if (protocol) init.headers = { "Sec-WebSocket-Protocol": protocol[1] };
      return new Response(null, init);
    }
    const status = response.status;
    if (status < 200 || status > 599) {
      dropStream(conn, stream, true, "invalid_status");
      return fail(502, "invalid_status");
    }
    const respHeaders = new Headers();
    for (const [k, v] of response.headers) if (forwardHeader(k)) { try { respHeaders.append(k, v); } catch {} }
    if (request.method === "HEAD" || status === 204 || status === 205 || status === 304) {
      stream.noBody = true;
      try { return new Response(null, { status, headers: respHeaders }); }
      catch { dropStream(conn, stream, true, "bad_response"); return fail(502, "bad_response"); }
    }
    const body = new ReadableStream<Uint8Array>({
      start: (c) => {
        stream.controller = c;
        for (const chunk of stream.chunks.splice(0)) { try { c.enqueue(chunk); } catch {} }
        if (stream.closed) { stream.controller = undefined; try { c.error(new Error(stream.responseError || "cancelled")); } catch {} }
        else if (stream.ended) { stream.controller = undefined; try { c.close(); } catch {} }
      },
      cancel: () => { if (conn.streams.has(sid)) dropStream(conn, stream, true, "client_cancelled"); },
    });
    try { return new Response(body, { status, headers: respHeaders }); }
    catch { dropStream(conn, stream, true, "bad_response"); return fail(502, "bad_response"); }
  }
}

async function handleRegister(request: Request, env: Env): Promise<Response> {
  if (request.method !== "GET") return new Response(null, { status: 405 });
  const token = env.RELAY_TOKEN;
  if (token && request.headers.get("authorization") !== `Bearer ${token}`) {
    log("register_rejected", { reason: "unauthorized" });
    return new Response(null, { status: 401 });
  }
  if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") return new Response(null, { status: 400 });
  const [client, server] = Object.values(new WebSocketPair()) as [WebSocket, WebSocket];
  server.accept();
  const idleMs = envNumber(env.IDLE_TIMEOUT, 90) * 1000;
  let helloSeen = false, doWs: WebSocket | null = null, peerClosed = false;
  const pending: any[] = [];
  const timer = setTimeout(() => {
    if (!helloSeen) { log("register_rejected", { reason: "handshake_timeout" }); safeClose(server, 1011, "timeout"); }
  }, idleMs);
  const connectDo = async (raw: any): Promise<void> => {
    try {
      if (typeof raw === "string") throw new Error("text");
      const bytes = toU8(raw), frame = bytes ? decodeFrame(bytes) : null;
      if (!bytes || !frame || frame.type !== "hello_v1") throw new Error("hello");
      const p = frame.payload, resume = p && typeof p === "object" && "resume" in p ? p.resume : null;
      if (resume !== null && resume !== undefined && typeof resume !== "string") throw new Error("hello");
      let id: string, secret = "", isResume = false;
      if (typeof resume === "string") {
        const idx = resume.indexOf(":");
        if (idx <= 0) throw new Error("resume");
        id = resume.slice(0, idx); isResume = true;
      } else {
        id = randomHex32(); secret = randomHex32();
      }
      const stub = env.TUNNEL.get(env.TUNNEL.idFromName(id));
      const headers = new Headers({ Upgrade: "websocket", "x-wedit-id": id, "x-wedit-resume": isResume ? "1" : "0" });
      if (!isResume) headers.set("x-wedit-secret", secret);
      const resp = await stub.fetch("https://do.internal/_connect", { headers });
      const ws = resp.webSocket;
      if (resp.status !== 101 || !ws) {
        log("register_rejected", { reason: "do_connect_failed", id });
        safeClose(server, 1011, "connect failed");
        return;
      }
      ws.accept();
      if (peerClosed) { safeClose(ws); return; }
      doWs = ws;
      ws.addEventListener("message", (ev) => { safeSend(server, (ev as MessageEvent).data); });
      ws.addEventListener("close", (ev) => { const e = ev as any; safeClose(server, e.code, e.reason); });
      ws.addEventListener("error", () => safeClose(server, 1011, "upstream error"));
      safeSend(ws, ab(bytes));
      for (const item of pending.splice(0)) safeSend(ws, item);
    } catch (err) {
      const reason = err instanceof Error ? err.message : "bad_hello";
      log("register_rejected", { reason: `invalid_hello:${reason}` });
      safeClose(server, 1008, "invalid hello");
    }
  };
  server.addEventListener("message", (ev) => {
    const data = (ev as MessageEvent).data;
    if (!helloSeen) { helloSeen = true; clearTimeout(timer); void connectDo(data); }
    else if (doWs) safeSend(doWs, data);
    else pending.push(data);
  });
  server.addEventListener("close", (ev) => {
    clearTimeout(timer); peerClosed = true;
    if (!helloSeen) log("register_rejected", { reason: "client_closed" });
    if (doWs) { const e = ev as any; safeClose(doWs, e.code, e.reason); }
  });
  server.addEventListener("error", () => { peerClosed = true; if (doWs) safeClose(doWs); });
  return new Response(null, { status: 101, webSocket: client });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/_tunnel") return handleRegister(request, env);
    const id = url.pathname.slice(1).split("/")[0];
    if (!id) { log("forward_error", { id: "", status: 404, reason: "missing_tunnel_id" }); return new Response(null, { status: 404 }); }
    try { return await env.TUNNEL.get(env.TUNNEL.idFromName(id)).fetch(request); }
    catch (err) {
      const reason = err instanceof Error ? err.message : "fetch_failed";
      log("forward_error", { id, status: 502, reason });
      return new Response(null, { status: 502 });
    }
  },
} satisfies ExportedHandler<Env>;
