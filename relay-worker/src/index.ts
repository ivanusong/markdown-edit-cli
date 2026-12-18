// Cloudflare Workers relay for wedit (wire-compatible with wedit relay v2).
// Frames are JSON controls (hello_v2/ready/goodbye/ping/pong/request/response/
// end/window_update/cancel) or binary data: kind byte (0 Body, 1 Text, 2 Binary,
// 3 TextMore, 4 BinaryMore) + u32 stream + payload, max 256KiB.
// Flow control: each stream direction has WINDOW=8 data-fragment credits (empty
// WS fragments count, controls don't); after consuming BATCH=4, the receiver
// sends window_update (+4). Worker waits before sending and acks only when the
// downstream consumes; Rust rejects window_update beyond WINDOW.
// Worker auths /_tunnel and peeks Hello to route by id; each DO is one tunnel.
const MAX_FRAME = 256 * 1024, DATA_CHUNK = MAX_FRAME - 5, RETAIN_MS = 15_000;
const MAX_WS_MESSAGE = 64 * 1024 * 1024, WINDOW = 8, BATCH = 4, UPLOAD_CHUNK = 128 * 1024;
const K = { Body: 0, Text: 1, Binary: 2, TextMore: 3, BinaryMore: 4 } as const;
const CONTROL_TYPES = new Set(["hello_v2", "ready", "goodbye", "ping", "pong", "request", "response", "end", "window_update", "cancel"]);
const FILTERED = new Set(["connection", "proxy-connection", "upgrade", "keep-alive", "transfer-encoding", "te", "trailer",
  "proxy-authorization", "proxy-authenticate", "sec-websocket-extensions", "sec-websocket-version",
  "sec-websocket-accept", "sec-websocket-key"]);
const ENC = new TextEncoder(), UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });
type Env = { TUNNEL: DurableObjectNamespace; RELAY_TOKEN?: string; MAX_BODY_SIZE?: string | number; IDLE_TIMEOUT?: string | number; MAX_TUNNEL_SECONDS?: string | number };
type Meta = { id: string; secret: string; alive: boolean; expiresAt: number | null; tunnelExpiresAt?: number | null };
type Frame = { type: string; payload?: any; stream?: number; kind?: number; data?: Uint8Array };
type ResponseInfo = { status: number; headers: [string, string][] };
type WsOut = { kind?: number; data?: Uint8Array; end?: boolean; cancel?: boolean; code?: number | null; reason?: string };
type StreamState = {
  id: number; conn: Conn; wsMode: boolean; response: ResponseInfo | null; responseError: string | null; waiters?: { resolve: (r: ResponseInfo) => void; reject: (e: Error) => void };
  chunks: Uint8Array[]; pull?: { controller: ReadableStreamDefaultController<Uint8Array>; resolve: () => void };
  ended: boolean; closed: boolean; noBody: boolean; ws?: WebSocket; wsClosed: boolean; frag: Fragments; wsQueue: WsOut[]; wsPumping: boolean;
  sendCredit: number; sendWaiters: ((ok: boolean) => void)[]; sendAborted: boolean; recvConsumed: number;
};
type Conn = {
  ws: WebSocket; id: string; secret: string; isResume: boolean; phase: "hello" | "ready" | "done"; bytesIn: number; bytesOut: number; last: number;
  streams: Map<number, StreamState>; nextStream: number; goodbye: boolean; finished: boolean; helloTimeout?: ReturnType<typeof setTimeout>; heartbeat?: ReturnType<typeof setInterval>;
};
const log = (event: string, extra: Record<string, unknown> = {}) => console.log(JSON.stringify({ event, ...extra }));
function envNumber(v: unknown, fallback: number): number {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() ? Number(v) : NaN;
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback;
}
const BASE62_ALPHABET = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
const randomHex32 = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("");
function randomBase62(len: number): string {
  // 248 = 62 * 4，拒绝 >= 248 的字节以避免取模偏差。
  let out = "";
  const buf = new Uint8Array(32);
  while (out.length < len) {
    crypto.getRandomValues(buf);
    for (const b of buf) {
      if (b < 248) {
        out += BASE62_ALPHABET[b % 62];
        if (out.length === len) break;
      }
    }
  }
  return out;
}
function forwardHeaders(pairs: [string, string][]): [string, string][] {
  const hop = new Set<string>();
  for (const [k, v] of pairs) if (k.toLowerCase() === "connection") for (const n of v.split(",")) hop.add(n.trim().toLowerCase());
  return pairs.flatMap(([k, v]) => { const n = k.toLowerCase(); return !hop.has(n) && !FILTERED.has(n) ? [[n, v] as [string, string]] : []; });
}
const ab = (u8: Uint8Array) => (u8.byteOffset === 0 && u8.byteLength === u8.buffer.byteLength ? u8.buffer as ArrayBuffer : u8.slice().buffer as ArrayBuffer);
const toU8 = (data: unknown): Uint8Array | null => data instanceof ArrayBuffer ? new Uint8Array(data)
  : ArrayBuffer.isView(data) ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) : null;
function decodeFrame(bytes: Uint8Array): Frame | null {
  if (!bytes.byteLength || bytes.byteLength > MAX_FRAME) return null;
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
  const s = ["request", "response", "end", "window_update", "cancel"].includes(frame.type) ? frame.payload?.stream : undefined;
  return typeof s === "number" ? s : null;
}
function safeClose(ws: WebSocket, code?: number, reason = ""): void {
  try { code !== undefined && ![1005, 1006, 1015].includes(code) ? ws.close(code, reason.slice(0, 120)) : ws.close(); }
  catch { try { ws.close(); } catch {} }
}
const safeSend = (ws: WebSocket, data: any): boolean => { try { ws.send(data); return true; } catch { return false; } };
function sendBytes(conn: Conn, bytes: Uint8Array): boolean {
  if (conn.finished) return false;
  conn.bytesOut += bytes.byteLength; return safeSend(conn.ws, ab(bytes));
}
const sendControl = (conn: Conn, frame: unknown) => sendBytes(conn, ENC.encode(JSON.stringify(frame)));
function dataFrame(stream: number, kind: number, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(5 + data.byteLength);
  out[0] = kind; out[1] = (stream >>> 24) & 255; out[2] = (stream >>> 16) & 255; out[3] = (stream >>> 8) & 255; out[4] = stream & 255;
  out.set(data, 5);
  return out;
}
function* dataFrames(stream: number, kind: number, data: Uint8Array): Generator<Uint8Array> {
  const total = data.byteLength, count = Math.max(1, Math.ceil(total / DATA_CHUNK));
  for (let i = 0; i < count; i++) {
    const start = i * DATA_CHUNK, end = Math.min(start + DATA_CHUNK, total);
    let tag: number = kind;
    if (end < total && kind === K.Text) tag = K.TextMore;
    else if (end < total && kind === K.Binary) tag = K.BinaryMore;
    yield dataFrame(stream, tag, data.subarray(start, end));
  }
}
class Fragments {
  private chunks: Uint8Array[] = []; private len = 0; private text: boolean | null = null;
  push(kind: number, data: Uint8Array): Uint8Array | null {
    const text = kind === K.Text || kind === K.TextMore;
    if (kind === K.Body || (this.text !== null && this.text !== text)) throw new Error("invalid fragments");
    if (this.len + data.byteLength > MAX_WS_MESSAGE) throw new Error("ws message too large");
    if (kind === K.TextMore || kind === K.BinaryMore) { this.text = text; this.chunks.push(data); this.len += data.byteLength; return null; }
    if (this.text === null) return data;
    this.text = null; this.chunks.push(data); this.len += data.byteLength;
    const out = new Uint8Array(this.len); let off = 0;
    for (const c of this.chunks) { out.set(c, off); off += c.byteLength; }
    this.chunks = []; this.len = 0; return out;
  }
}
function waitResponse(stream: StreamState): Promise<ResponseInfo> {
  if (stream.response) return Promise.resolve(stream.response);
  if (stream.responseError) return Promise.reject(new Error(stream.responseError));
  return new Promise((resolve, reject) => { stream.waiters = { resolve, reject }; });
}
function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("timeout")), ms);
    p.then((v) => { clearTimeout(timer); resolve(v); }, (e) => { clearTimeout(timer); reject(e); });
  });
}
function wakeSenders(stream: StreamState): void {
  const stopped = stream.closed || stream.conn.finished || stream.sendAborted;
  while (!stopped && stream.sendWaiters.length && stream.sendCredit > 0) { stream.sendCredit--; stream.sendWaiters.shift()!(true); }
  if (stopped) for (const resolve of stream.sendWaiters.splice(0)) resolve(false);
}
function takeCredit(stream: StreamState): Promise<boolean> {
  if (stream.closed || stream.conn.finished || stream.sendAborted) return Promise.resolve(false);
  if (stream.sendCredit > 0) { stream.sendCredit--; return Promise.resolve(true); }
  return new Promise((resolve) => stream.sendWaiters.push(resolve));
}
async function sendData(conn: Conn, stream: StreamState, kind: number, data: Uint8Array): Promise<boolean> {
  for (const frame of dataFrames(stream.id, kind, data)) if (!(await takeCredit(stream)) || !sendBytes(conn, frame)) return false;
  return true;
}
function ackData(conn: Conn, stream: StreamState): boolean {
  for (stream.recvConsumed++; stream.recvConsumed >= BATCH; stream.recvConsumed -= BATCH)
    if (!sendControl(conn, { type: "window_update", payload: { stream: stream.id } })) return false;
  return true;
}
function closeStream(stream: StreamState, reason: string, closeWs: boolean, code?: number, wsReason = reason): void {
  if (stream.closed) return;
  stream.closed = true; stream.responseError = reason;
  if (stream.waiters) { const w = stream.waiters; stream.waiters = undefined; w.reject(new Error(reason)); }
  if (stream.pull) { const p = stream.pull; stream.pull = undefined; try { p.controller.error(new Error(reason)); } catch {} p.resolve(); }
  if (closeWs && stream.ws && !stream.wsClosed) { stream.wsClosed = true; safeClose(stream.ws, code, wsReason); }
  stream.chunks = []; stream.wsQueue = []; for (const resolve of stream.sendWaiters.splice(0)) resolve(false);
}
function dropStream(conn: Conn, stream: StreamState, notifyCli: boolean, reason: string): void {
  const existed = conn.streams.delete(stream.id); closeStream(stream, reason, true, 1011, reason);
  if (notifyCli && existed) sendControl(conn, { type: "cancel", payload: { stream: stream.id } });
}
export class Tunnel implements DurableObject {
  private meta: Meta | null = null; private loaded = false; private loading: Promise<void> | null = null;
  private storageChain: Promise<unknown> = Promise.resolve(); private conn: Conn | null = null;
  private maxBody: number; private idleMs: number; private maxTunnelMs: number;
  constructor(private ctx: DurableObjectState, private env: Env) {
    this.maxBody = envNumber(env.MAX_BODY_SIZE, 100 * 1024 * 1024); this.idleMs = envNumber(env.IDLE_TIMEOUT, 90) * 1000; this.maxTunnelMs = envNumber(env.MAX_TUNNEL_SECONDS, 0) * 1000;
  }
  private ensureLoaded(): Promise<void> {
    if (this.loaded) return Promise.resolve();
    this.loading ??= (async () => {
      this.meta = (await this.ctx.storage.get<Meta>("meta")) ?? null; this.loaded = true;
      const now = Date.now();
      if (this.meta?.alive && !this.conn) { // DO rebuilt while CLI was gone: keep secret for resume grace.
        this.meta = { ...this.meta, alive: false, expiresAt: now + RETAIN_MS }; this.persistMeta(); this.setAlarm(this.meta.expiresAt!);
      } else if (this.meta && !this.meta.alive && this.meta.expiresAt != null && this.meta.expiresAt <= now) { this.meta = null; this.persistMeta(); this.clearAlarm(); }
    })().catch((err) => { this.loading = null; throw err; });
    return this.loading;
  }
  private queueStorage(fn: () => Promise<unknown>): void { this.storageChain = this.storageChain.then(fn, fn).catch((err) => log("storage_error", { reason: String(err) })); }
  private persistMeta(): void { const meta = this.meta && { ...this.meta }; this.queueStorage(() => meta ? this.ctx.storage.put("meta", meta) : this.ctx.storage.delete("meta")); }
  private setAlarm(at: number): void { this.queueStorage(() => this.ctx.storage.setAlarm(at)); }
  private clearAlarm(): void { this.queueStorage(() => this.ctx.storage.deleteAlarm()); }
  private isExpired(): boolean { return this.meta?.tunnelExpiresAt != null && Date.now() >= this.meta.tunnelExpiresAt; }
  private expireTunnel(): void {
    if (!this.meta) return;
    const id = this.meta.id, conn = this.conn;
    log("expired", { id });
    this.meta = null; this.persistMeta(); this.clearAlarm();
    if (conn) this.finishConn(conn, "expired", false);
  }
  async alarm(): Promise<void> {
    await this.ensureLoaded();
    if (this.isExpired()) { this.expireTunnel(); return; }
    if (this.meta && !this.meta.alive && this.meta.expiresAt != null && Date.now() >= this.meta.expiresAt) { this.meta = null; this.persistMeta(); }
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
    const conn: Conn = { ws: server, id, secret: h.get("x-wedit-secret") || "", isResume: h.get("x-wedit-resume") === "1",
      phase: "hello", bytesIn: 0, bytesOut: 0, last: Date.now(), streams: new Map(), nextStream: 1, goodbye: false, finished: false };
    conn.helloTimeout = setTimeout(() => { if (conn.phase === "hello" && !conn.finished) {
      log("register_rejected", { reason: "handshake_timeout", id }); this.finishConn(conn, "handshake_timeout", false);
    } }, this.idleMs);
    server.addEventListener("message", (ev) => {
      const data = (ev as MessageEvent).data;
      if (!conn.finished && conn.phase === "hello") this.handleHello(conn, data);
      else if (!conn.finished && conn.phase === "ready") this.handleIncoming(conn, data);
    });
    server.addEventListener("close", () => { if (!conn.finished) this.finishConn(conn, "closed"); });
    server.addEventListener("error", () => { if (!conn.finished) this.finishConn(conn, "socket_error"); });
    return new Response(null, { status: 101, webSocket: client });
  }
  private rejectHello(conn: Conn, reason: string): void { log("register_rejected", { reason, id: conn.id }); this.finishConn(conn, reason, false); }
  private handleHello(conn: Conn, data: unknown): void {
    const bytes = typeof data === "string" ? null : toU8(data);
    const frame = bytes ? decodeFrame(bytes) : null;
    if (!frame || frame.type !== "hello_v2") return this.rejectHello(conn, "invalid_hello");
    const resume = frame.payload && typeof frame.payload === "object" ? frame.payload.resume : null;
    if (resume != null && typeof resume !== "string") return this.rejectHello(conn, "invalid_hello");
    if (conn.isResume) {
      const idx = typeof resume === "string" ? resume.indexOf(":") : -1, meta = this.meta;
      if (idx <= 0 || resume!.slice(0, idx) !== conn.id || !meta || meta.id !== conn.id || meta.secret !== resume!.slice(idx + 1)) return this.rejectHello(conn, "invalid_resume");
      if (this.isExpired()) { this.expireTunnel(); return this.rejectHello(conn, "expired_resume"); }
      if (this.conn) { sendControl(this.conn, { type: "goodbye" }); this.finishConn(this.conn, "replaced", false); }
      conn.secret = meta.secret;
      this.meta = { ...meta, alive: true, expiresAt: null };
    } else {
      if (resume != null || !conn.secret) return this.rejectHello(conn, resume != null ? "invalid_hello" : "missing_secret");
      if (this.conn) this.finishConn(this.conn, "replaced", false);
      this.meta = { id: conn.id, secret: conn.secret, alive: true, expiresAt: null, tunnelExpiresAt: this.maxTunnelMs > 0 ? Date.now() + this.maxTunnelMs : null };
    }
    this.persistMeta(); this.clearAlarm();
    if (conn.helloTimeout !== undefined) clearTimeout(conn.helloTimeout);
    conn.phase = "ready"; conn.last = Date.now(); this.conn = conn;
    log("connected", { id: conn.id, resumed: conn.isResume });
    conn.heartbeat = setInterval(() => {
      if (conn.finished) return;
      if (this.isExpired()) { this.expireTunnel(); return; }
      if (Date.now() - conn.last >= this.idleMs) this.finishConn(conn, "idle_timeout");
      else if (!sendControl(conn, { type: "ping" })) this.finishConn(conn, "send_failed");
    }, Math.max(1, Math.floor(this.idleMs / 3)));
    if (!sendControl(conn, { type: "ready", payload: { id: conn.id, resume: `${conn.id}:${this.meta!.secret}` } })) this.finishConn(conn, "send_failed");
  }
  private finishConn(conn: Conn, reason: string, route = true): void {
    if (conn.finished) return;
    const wasReady = conn.phase === "ready", wasCurrent = this.conn === conn;
    conn.finished = true; conn.phase = "done";
    if (conn.helloTimeout !== undefined) clearTimeout(conn.helloTimeout);
    if (conn.heartbeat !== undefined) clearInterval(conn.heartbeat);
    if (wasCurrent) this.conn = null;
    for (const s of conn.streams.values()) closeStream(s, reason, true, 1011, "tunnel closed");
    conn.streams.clear();
    try { conn.ws.close(); } catch {}
    if (wasReady) log("disconnected", { id: conn.id, bytes_in: conn.bytesIn, bytes_out: conn.bytesOut, goodbye: conn.goodbye, reason });
    if (!route || !wasReady || !wasCurrent || !this.meta) return;
    if (conn.goodbye) { this.meta = null; this.persistMeta(); this.clearAlarm(); }
    else if (this.isExpired()) this.expireTunnel();
    else { this.meta = { ...this.meta, alive: false, expiresAt: Date.now() + RETAIN_MS }; this.persistMeta(); this.setAlarm(this.meta.expiresAt!); }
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
    if (frame.type === "window_update") {
      if (!stream) return;
      if (stream.sendCredit > WINDOW - BATCH) return dropStream(conn, stream, true, "window_overflow");
      stream.sendCredit += BATCH; wakeSenders(stream);
      return;
    }
    if (frame.type === "end" || frame.type === "cancel") conn.streams.delete(sid);
    if (!stream) return;
    if (frame.type === "response") {
      if (stream.closed || stream.response) return;
      const p = frame.payload || {};
      stream.response = { status: Number(p.status) || 0, headers: Array.isArray(p.headers) ? p.headers : [] };
      if (stream.response.status !== 101) stream.wsMode = false; // rejected WS upgrade is an HTTP response
      if (stream.waiters) { const w = stream.waiters; stream.waiters = undefined; w.resolve(stream.response); }
    } else if (stream.wsMode) this.deliverWs(conn, stream, frame);
    else this.deliverHttp(conn, stream, frame);
  }
  private deliverHttp(conn: Conn, stream: StreamState, frame: Frame): void {
    if (stream.closed) return;
    if (frame.type === "data") {
      if (frame.kind !== K.Body) return dropStream(conn, stream, true, "invalid_body_frame");
      if (stream.noBody) { if (!ackData(conn, stream)) this.finishConn(conn, "send_failed"); return; }
      if (!stream.pull) { stream.chunks.push(frame.data!); return; }
      const p = stream.pull; stream.pull = undefined;
      if (!ackData(conn, stream)) { this.finishConn(conn, "send_failed"); try { p.controller.error(new Error("tunnel closed")); } catch {} p.resolve(); return; }
      try { p.controller.enqueue(frame.data!); } catch {} p.resolve();
    } else if (frame.type === "end") {
      stream.ended = true;
      if (stream.pull) { const p = stream.pull; stream.pull = undefined; try { p.controller.close(); } catch {} p.resolve(); }
    } else if (frame.type === "cancel") closeStream(stream, "cancelled", false);
    else dropStream(conn, stream, true, "unexpected_frame");
  }
  private deliverWs(conn: Conn, stream: StreamState, frame: Frame): void {
    if (stream.closed) return;
    const ws = stream.ws;
    if (!ws) return dropStream(conn, stream, true, "missing_ws");
    if (frame.type === "data") {
      if (stream.wsClosed) return;
      let msg: Uint8Array | null;
      try { msg = stream.frag.push(frame.kind!, frame.data!); } catch { return dropStream(conn, stream, true, "bad_fragments"); }
      // Count fragments before reassembly: a >window message must keep sender moving.
      if (!ackData(conn, stream)) { this.finishConn(conn, "send_failed"); return; }
      if (!msg) return;
      try { frame.kind === K.Text ? ws.send(UTF8.decode(msg)) : ws.send(ab(msg)); }
      catch { dropStream(conn, stream, true, "ws_send_failed"); }
    } else if (frame.type === "end") {
      const p = frame.payload || {};
      closeStream(stream, "ended", !stream.wsClosed, typeof p.code === "number" ? p.code : undefined, String(p.reason ?? ""));
    } else if (frame.type === "cancel") closeStream(stream, "cancelled", !stream.wsClosed, 1011, "cancelled");
    else dropStream(conn, stream, true, "unexpected_frame");
  }
  private async pumpWs(conn: Conn, stream: StreamState): Promise<void> {
    if (stream.wsPumping) return;
    stream.wsPumping = true;
    try {
      while (stream.wsQueue.length && !stream.closed && !conn.finished) {
        const item = stream.wsQueue[0];
        if (item.kind !== undefined) {
          if (!(await sendData(conn, stream, item.kind, item.data!))) {
            if (!conn.finished && !stream.closed && !stream.sendAborted) this.finishConn(conn, "send_failed");
            return;
          }
          stream.wsQueue.shift(); continue;
        }
        stream.wsQueue.shift();
        const ok = item.end
          ? sendControl(conn, { type: "end", payload: { stream: stream.id, code: item.code ?? null, reason: item.reason ?? "" } })
          : sendControl(conn, { type: "cancel", payload: { stream: stream.id } });
        stream.closed = true; stream.wsQueue = []; conn.streams.delete(stream.id);
        if (!ok) this.finishConn(conn, "send_failed");
        return;
      }
    } finally {
      stream.wsPumping = false;
      if (stream.wsQueue.length && !stream.closed && !stream.sendAborted && !conn.finished) void this.pumpWs(conn, stream);
    }
  }
  private async handleForward(request: Request, url: URL): Promise<Response> {
    await this.ensureLoaded();
    const pathAndQuery = url.pathname + url.search, id = url.pathname.slice(1).split("/")[0], suffix = pathAndQuery.slice(1 + id.length);
    const fail = (status: number, reason: string) => { log("forward_error", { id, status, reason }); return new Response(null, { status }); };
    if (!this.meta || this.meta.id !== id) return fail(404, "tunnel_not_found");
    if (this.isExpired()) { this.expireTunnel(); return fail(404, "tunnel_expired"); }
    const active = this.conn && !this.conn.finished && this.conn.phase === "ready" ? this.conn : null;
    if (!active) {
      const now = Date.now();
      if (!this.meta.alive && this.meta.expiresAt != null && now >= this.meta.expiresAt) { this.meta = null; this.persistMeta(); this.clearAlarm(); return fail(404, "tunnel_expired"); }
      if (this.meta.alive) { this.meta = { ...this.meta, alive: false, expiresAt: now + RETAIN_MS }; this.persistMeta(); this.setAlarm(this.meta.expiresAt!); }
      return fail(503, "tunnel_offline");
    }
    const conn = active;
    if (!suffix.startsWith("/")) return new Response(null, { status: 302, headers: { Location: `/${id}/${suffix}` } });
    const path = suffix, wsPath = path.split("?")[0] === "/ws";
    if (wsPath && request.headers.get("upgrade")?.toLowerCase() !== "websocket") return fail(400, "not_websocket");
    const cl = request.headers.get("content-length");
    if (cl != null && Number.isFinite(Number(cl)) && Number(cl) > this.maxBody) return fail(413, "payload_too_large");
    const rawHeaders: [string, string][] = [];
    // workerd injects Accept-Encoding and may compress responses tunnel clients do not expect.
    request.headers.forEach((value, key) => { if (key !== "accept-encoding") rawHeaders.push([key, value]); });
    const headers = forwardHeaders(rawHeaders), sid = conn.nextStream;
    const requestFrame = { type: "request", payload: { stream: sid, method: request.method, path, headers, ws: wsPath } };
    if (ENC.encode(JSON.stringify(requestFrame)).byteLength > MAX_FRAME) {
      headers.length = 0;
      const uriTooLong = ENC.encode(JSON.stringify(requestFrame)).byteLength > MAX_FRAME;
      return fail(uriTooLong ? 414 : 431, uriTooLong ? "uri_too_long" : "request_headers_too_large");
    }
    conn.nextStream = ((sid + 1) >>> 0) || 1;
    const stream: StreamState = { id: sid, conn, wsMode: wsPath, response: null, responseError: null, waiters: undefined, chunks: [], pull: undefined,
      ended: false, closed: false, noBody: false, ws: undefined, wsClosed: false, frag: new Fragments(), wsQueue: [], wsPumping: false,
      sendCredit: WINDOW, sendWaiters: [], sendAborted: false, recvConsumed: 0 };
    conn.streams.set(sid, stream);
    if (!sendControl(conn, requestFrame)) { conn.streams.delete(sid); this.finishConn(conn, "send_failed"); return fail(502, "send_failed"); }
    const resp = waitResponse(stream);
    const failResponse = (err: unknown) => {
      const timeout = err instanceof Error && err.message === "timeout";
      dropStream(conn, stream, true, timeout ? "response_timeout" : "response_error");
      return fail(timeout ? 504 : 502, timeout ? "response_timeout" : "response_error");
    };
    let response: ResponseInfo;
    if (wsPath) {
      try { response = await withTimeout(resp, this.idleMs); }
      catch (err) { return failResponse(err); }
    } else {
      let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
      const stopUpload = () => { stream.sendAborted = true; wakeSenders(stream); reader?.cancel().catch(() => {}); };
      const upload = (async (): Promise<number> => { // 0 ok, -1 aborted, else HTTP error status
        reader = request.body?.getReader();
        let remaining = this.maxBody, pending: Uint8Array[] = [], pendingLen = 0;
        const flush = async (): Promise<number> => {
          if (stream.sendAborted) return -1;
          if (!pendingLen) return 0;
          const data = new Uint8Array(pendingLen); let off = 0;
          for (const c of pending) { data.set(c, off); off += c.byteLength; }
          pending = []; pendingLen = 0;
          if (await sendData(conn, stream, K.Body, data)) return 0;
          if (stream.sendAborted || stream.closed || conn.finished) return -1;
          this.finishConn(conn, "send_failed"); return 502;
        };
        try {
          if (reader) for (;;) {
            if (stream.sendAborted || stream.closed || conn.finished) return -1;
            const { done, value } = await withTimeout(reader.read(), this.idleMs);
            if (done) break;
            if (!value?.byteLength) continue;
            if (value.byteLength > remaining) { reader.cancel().catch(() => {}); return 413; }
            remaining -= value.byteLength; pending.push(value); pendingLen += value.byteLength;
            // workerd yields tiny body chunks; batching keeps tunnel frames and window roundtrips low.
            if (pendingLen >= UPLOAD_CHUNK) { const code = await flush(); if (code) return code; }
          }
          const code = await flush(); if (code) return code;
          if (stream.sendAborted || stream.closed || conn.finished) return -1;
          if (!sendControl(conn, { type: "end", payload: { stream: sid, code: null, reason: "" } })) { this.finishConn(conn, "send_failed"); return 502; }
          return 0;
        } catch (err) {
          if (stream.sendAborted || stream.closed || conn.finished) return -1;
          return err instanceof Error && err.message === "timeout" ? 408 : 400;
        }
      })();
      const first = await Promise.race([
        resp.then((r) => ({ response: r }), (e) => ({ error: e as Error })), upload.then((code) => ({ upload: code })),
      ]);
      if ("response" in first) { stopUpload(); response = first.response; }
      else if ("error" in first) { stopUpload(); return failResponse(first.error); }
      else if (first.upload !== 0) {
        if (first.upload < 0) return fail(502, "tunnel_closed");
        const reason = first.upload === 413 ? "payload_too_large" : first.upload === 400 ? "body_read_error" : first.upload === 408 ? "request_timeout" : "send_failed";
        dropStream(conn, stream, true, reason); return fail(first.upload, reason);
      } else {
        try { response = await withTimeout(resp, this.idleMs); } catch (err) { return failResponse(err); }
      }
    }
    if (wsPath && response.status === 101) {
      const protocol = response.headers.find(([k]) => k.toLowerCase() === "sec-websocket-protocol");
      const [client, server] = Object.values(new WebSocketPair()) as [WebSocket, WebSocket];
      server.accept(); stream.ws = server;
      server.addEventListener("message", (ev) => {
        if (conn.finished || stream.closed || stream.wsClosed) return;
        const data = (ev as MessageEvent).data;
        if (typeof data === "string") stream.wsQueue.push({ kind: K.Text, data: ENC.encode(data) });
        else { const bytes = toU8(data); if (bytes) stream.wsQueue.push({ kind: K.Binary, data: bytes }); }
        void this.pumpWs(conn, stream);
      });
      server.addEventListener("close", (ev) => {
        if (stream.wsClosed) return;
        stream.wsClosed = true;
        if (stream.closed) return;
        const e = ev as any, code = typeof e.code === "number" ? e.code : null, reason = typeof e.reason === "string" ? e.reason : "";
        safeClose(server, code ?? undefined, reason); // echo close to browser before End/Cancel to CLI
        stream.wsQueue.push(code === 1006 ? { cancel: true } : { end: true, code, reason });
        void this.pumpWs(conn, stream);
      });
      server.addEventListener("error", () => { if (!stream.wsClosed) dropStream(conn, stream, true, "ws_error"); });
      const init: ResponseInit & { webSocket?: WebSocket } = { status: 101, webSocket: client };
      if (protocol) init.headers = { "Sec-WebSocket-Protocol": protocol[1] };
      return new Response(null, init);
    }
    const status = response.status;
    if (status < 200 || status > 599) { dropStream(conn, stream, true, "invalid_status"); return fail(502, "invalid_status"); }
    const respHeaders = new Headers();
    for (const [k, v] of forwardHeaders(response.headers)) { try { respHeaders.append(k, v); } catch {} }
    if (request.method === "HEAD" || status === 204 || status === 205 || status === 304) {
      stream.noBody = true;
      try { return new Response(null, { status, headers: respHeaders }); }
      catch { dropStream(conn, stream, true, "bad_response"); return fail(502, "bad_response"); }
    }
    const body = new ReadableStream<Uint8Array>({
      pull: (controller) => {
        if (stream.closed) { try { controller.error(new Error(stream.responseError || "stream_closed")); } catch {} return; }
        if (stream.chunks.length) {
          const chunk = stream.chunks.shift()!;
          if (!ackData(conn, stream)) { this.finishConn(conn, "send_failed"); try { controller.error(new Error("tunnel closed")); } catch {} return; }
          controller.enqueue(chunk); return;
        }
        if (stream.ended) { controller.close(); return; }
        return new Promise<void>((resolve) => { stream.pull = { controller, resolve }; });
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
  if (token && request.headers.get("authorization") !== `Bearer ${token}`) { log("register_rejected", { reason: "unauthorized" }); return new Response(null, { status: 401 }); }
  if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") return new Response(null, { status: 400 });
  const [client, server] = Object.values(new WebSocketPair()) as [WebSocket, WebSocket];
  server.accept();
  const idleMs = envNumber(env.IDLE_TIMEOUT, 90) * 1000;
  let helloSeen = false, doWs: WebSocket | null = null, peerClosed = false;
  const pending: any[] = [];
  const timer = setTimeout(() => { if (!helloSeen) { log("register_rejected", { reason: "handshake_timeout" }); safeClose(server, 1011, "timeout"); } }, idleMs);
  const connectDo = async (raw: any): Promise<void> => {
    try {
      const bytes = typeof raw === "string" ? null : toU8(raw);
      const frame = bytes && decodeFrame(bytes);
      if (!bytes || !frame || frame.type !== "hello_v2") throw new Error("hello");
      const resume = frame.payload && typeof frame.payload === "object" ? frame.payload.resume : null;
      if (resume != null && typeof resume !== "string") throw new Error("hello");
      let id: string, secret = "", isResume = false;
      if (typeof resume === "string") {
        const idx = resume.indexOf(":");
        if (idx <= 0) throw new Error("resume");
        id = resume.slice(0, idx); isResume = true;
      } else { id = randomBase62(10); secret = randomHex32(); }
      const headers = new Headers({ Upgrade: "websocket", "x-wedit-id": id, "x-wedit-resume": isResume ? "1" : "0" });
      if (!isResume) headers.set("x-wedit-secret", secret);
      const resp = await env.TUNNEL.get(env.TUNNEL.idFromName(id)).fetch("https://do.internal/_connect", { headers });
      const ws = resp.webSocket;
      if (resp.status !== 101 || !ws) { log("register_rejected", { reason: "do_connect_failed", id }); safeClose(server, 1011, "connect failed"); return; }
      ws.accept();
      if (peerClosed) { safeClose(ws); return; }
      doWs = ws;
      ws.addEventListener("message", (ev) => { safeSend(server, (ev as MessageEvent).data); });
      ws.addEventListener("close", (ev) => { const e = ev as any; safeClose(server, e.code, e.reason); });
      ws.addEventListener("error", () => safeClose(server, 1011, "upstream error"));
      safeSend(ws, ab(bytes));
      for (const item of pending.splice(0)) safeSend(ws, item);
    } catch (err) {
      log("register_rejected", { reason: `invalid_hello:${err instanceof Error ? err.message : "bad_hello"}` });
      safeClose(server, 1008, "invalid hello");
    }
  };
  server.addEventListener("message", (ev) => {
    const data = (ev as MessageEvent).data;
    if (!helloSeen) { helloSeen = true; clearTimeout(timer); void connectDo(data); }
    else if (doWs) safeSend(doWs, data); else pending.push(data);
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
