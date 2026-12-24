// HTTP + websocket tunnel over the agent's one hub socket, for local servers
// the agent itself started (Sapling's ISL on localhost: ::1 on macOS, so the
// tunnel dials "localhost" and lets Node pick the family). Only ports the agent
// registered are reachable: this is not a general proxy into the machine.
//
//   hub → agent  http.req {reqId, port, method, path, headers, body(b64)}
//   agent → hub  http.res {reqId, status, headers, body(b64)} | http.err {reqId, error}
//   hub → agent  ws.open {wsId, port, path} · ws.data {wsId, data(b64), binary} · ws.close {wsId, code, reason}
//   agent → hub  ws.opened {wsId} · ws.data {…} · ws.closed {wsId, code, reason}
import http from "node:http";
import { WebSocket } from "ws";

const MAX_BODY = 32 * 1024 * 1024;

export function createTunnel({ send, log }) {
  const allowed = new Set();
  const sockets = new Map();
  const safeSend = (o) => {
    try {
      send(o);
    } catch (e) {
      log(`tunnel: hub socket closed while sending ${o.t}: ${e.message}`);
    }
  };

  function allow(port) {
    allowed.add(Number(port));
  }

  function httpReq(m) {
    const reqId = String(m.reqId ?? "");
    const port = Number(m.port);
    if (!allowed.has(port)) return safeSend({ t: "http.err", reqId, error: `port ${port} was not opened by the agent` });
    const headers = {};
    for (const [k, v] of Object.entries(m.headers || {})) {
      const key = k.toLowerCase();
      if (["host", "connection", "accept-encoding", "content-length", "cookie"].includes(key)) continue;
      headers[key] = String(v);
    }
    headers.host = `localhost:${port}`;
    headers["accept-encoding"] = "identity";
    const body = m.body ? Buffer.from(String(m.body), "base64") : null;
    if (body) headers["content-length"] = String(body.length);
    const req = http.request({ host: "localhost", port, method: String(m.method || "GET"), path: String(m.path || "/"), headers, timeout: 30_000 }, (res) => {
      const chunks = [];
      let size = 0;
      res.on("data", (c) => {
        size += c.length;
        if (size <= MAX_BODY) chunks.push(c);
      });
      res.on("end", () => {
        if (size > MAX_BODY) return safeSend({ t: "http.err", reqId, error: "response too large" });
        const h = {};
        for (const [k, v] of Object.entries(res.headers)) if (v != null) h[k] = Array.isArray(v) ? v.join(", ") : String(v);
        safeSend({ t: "http.res", reqId, status: res.statusCode || 502, headers: h, body: Buffer.concat(chunks).toString("base64") });
      });
      res.on("error", (e) => safeSend({ t: "http.err", reqId, error: e.message }));
    });
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", (e) => safeSend({ t: "http.err", reqId, error: e.message }));
    if (body) req.write(body);
    req.end();
  }

  function wsOpen(m) {
    const wsId = String(m.wsId ?? "");
    const port = Number(m.port);
    if (!allowed.has(port)) return safeSend({ t: "ws.closed", wsId, code: 1008, reason: "port not opened by the agent" });
    if (sockets.has(wsId)) return;
    let sock;
    try {
      sock = new WebSocket(`ws://localhost:${port}${String(m.path || "/ws")}`, { perMessageDeflate: false, maxPayload: MAX_BODY });
    } catch (e) {
      return safeSend({ t: "ws.closed", wsId, code: 1011, reason: e.message });
    }
    sockets.set(wsId, sock);
    sock.on("open", () => safeSend({ t: "ws.opened", wsId }));
    sock.on("message", (data, isBinary) => safeSend({ t: "ws.data", wsId, data: Buffer.from(data).toString("base64"), binary: !!isBinary }));
    sock.on("close", (code, reason) => {
      sockets.delete(wsId);
      safeSend({ t: "ws.closed", wsId, code, reason: reason ? reason.toString() : "" });
    });
    sock.on("error", (e) => log(`tunnel ws ${wsId.slice(0, 8)}: ${e.message}`));
  }

  function wsData(m) {
    const s = sockets.get(String(m.wsId ?? ""));
    if (!s || s.readyState !== WebSocket.OPEN) return;
    const buf = Buffer.from(String(m.data ?? ""), "base64");
    s.send(m.binary ? buf : buf.toString("utf8"));
  }

  function wsClose(m) {
    const id = String(m.wsId ?? "");
    const s = sockets.get(id);
    if (!s) return;
    sockets.delete(id);
    try {
      s.close(Number(m.code) || 1000, String(m.reason || ""));
    } catch {}
  }

  /** Hub socket dropped: every relayed websocket is dead with it. */
  function closeAll() {
    for (const s of sockets.values()) {
      try {
        s.close(1001, "agent disconnected");
      } catch {}
    }
    sockets.clear();
  }

  return { allow, httpReq, wsOpen, wsData, wsClose, closeAll };
}
