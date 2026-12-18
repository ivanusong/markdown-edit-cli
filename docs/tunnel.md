# wedit tunnel v2

Connect to `/_tunnel` over WebSocket, optionally with an HTTP Bearer token. Each message is binary and at most 262144 bytes, including its header. The first octet identifies the encoding.

- `0x7b` starts a UTF-8 JSON object. For example, the client sends `{"type":"hello_v2","payload":{"resume":null}}` and receives `{"type":"ready","payload":{"id":"…","resume":"…"}}`. To resume after a transport failure, send the opaque resume credential instead of null. The client expects the original ID. `{"type":"goodbye"}` releases it.
- Octets 0 through 4 carry HTTP bytes, final text, final binary, continued text and continued binary respectively. The next four bytes are the unsigned big-endian stream ID, then raw bytes. Join fragments before UTF-8 decoding. An empty WS message still has a final frame.

The relay assigns a stream per request. See [Frame](../src/protocol/mod.rs) for field names. Paths include the original query without the share prefix. Header pairs preserve repeated names. HTTP requests and responses each end with an end control. For WS, wait for a 101 response with the selected subprotocol before bridging messages. Preserve the close code and reason in the end control. Cancel abandons one stream. Resume starts fresh streams without replaying requests. Ping and pong are tunnel-level controls.

Each direction of each stream starts with eight data-frame credits. Each binary data fragment (including empty WS messages) costs one credit. After consuming four fragments, return four credits with `{"type":"window_update","payload":{"stream":42}}`. Count fragments before WS reassembly. Control frames are exempt. A sender at zero waits only on that stream and direction. Cancel or tunnel loss discards outstanding credits.
