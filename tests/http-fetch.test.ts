import assert from "node:assert/strict";
import http from "node:http";
import { after, test } from "node:test";
import { config } from "@aihot/backend/config";
import { createFetchTrace, guardedFetch, retryAfterSeconds, withFetchTrace } from "@aihot/backend/lib/http-fetch";

const saved = { allowPrivateNetworkFetch: config.allowPrivateNetworkFetch, outboundHostMinIntervalMs: config.outboundHostMinIntervalMs, outboundHostJitterMs: config.outboundHostJitterMs };
Object.assign(config, { allowPrivateNetworkFetch: true, outboundHostMinIntervalMs: 0, outboundHostJitterMs: 0 });
const hits: Array<{ method: string; body: string; headers: http.IncomingHttpHeaders }> = [];
const receive = async (req: http.IncomingMessage, res: http.ServerResponse) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  hits.push({ method: req.method!, body: Buffer.concat(chunks).toString(), headers: req.headers });
  res.end();
};
async function listen(server: http.Server) {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  after(() => new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); }));
  return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}
const other = await listen(http.createServer(receive));
const origin = await listen(http.createServer((req, res) => {
  const [_, status, cross] = req.url!.split("/");
  if (status === "receive") return void receive(req, res);
  if (status === "limited") { res.writeHead(429, { "retry-after": "1" }); res.end(); return; }
  res.writeHead(Number(status), { location: cross ? `${other}/receive` : "/receive" });
  res.end();
}));
after(() => Object.assign(config, saved));

const headers = { Authorization: "Bearer fixture", CoOkIe: "test=1", "Proxy-Authorization": "fixture", Accept: "application/json" };
test("redirects use the hop's method and drop body headers only when converting to GET", async () => {
  for (const [status, method, expected] of [[301, "POST", "GET"], [302, "POST", "GET"], [303, "PUT", "GET"], [307, "POST", "POST"], [308, "POST", "POST"], [302, "PUT", "PUT"]] as const) {
    const trace = createFetchTrace();
    await withFetchTrace(trace, () => guardedFetch(`${origin}/${status}`, {
      method, body: "{}", headers: { ...headers, "Content-Type": "application/json", "Content-Length": "2" },
    }));
    const hop = hits.at(-1)!;
    assert.deepEqual(trace.map((event) => event.method), [method, expected]);
    assert.deepEqual([hop.method, hop.body, hop.headers["content-type"], hop.headers["content-length"]],
      expected === "GET" ? ["GET", "", undefined, undefined] : [expected, "{}", "application/json", "2"]);
    assert.equal(hop.headers.authorization, headers.Authorization);
  }
});

test("cross-origin redirect refuses payloads and removes origin-bound credentials on reads", async () => {
  const before = hits.length;
  for (const status of [301, 302, 303, 307, 308]) {
    await assert.rejects(guardedFetch(`${origin}/${status}/cross`, { method: "POST", body: "{}", headers }));
  }
  assert.equal(hits.length, before);
  await guardedFetch(`${origin}/303/cross`, { method: "HEAD", headers });
  const hop = hits.at(-1)!;
  assert.deepEqual([hop.method, hop.headers.authorization, hop.headers.cookie, hop.headers["proxy-authorization"], hop.headers.accept],
    ["HEAD", undefined, undefined, undefined, headers.Accept]);
  assert.equal((await guardedFetch(`${origin}/304/cross`)).status, 304, "304 with Location is not a redirect");
  assert.equal(hits.length, before + 1);
});

test("Retry-After accepts bounded seconds and HTTP dates but not malformed deltas", () => {
  const now = Date.parse("2026-10-01T12:00:00Z");
  const cap = config.outboundRetryAfterMaxSeconds;
  config.outboundRetryAfterMaxSeconds = 120;
  try {
    const parse = (value: string) => retryAfterSeconds(new Headers({ "retry-after": value }), now);
    assert.deepEqual(["5", "99999", "-1", "1.5", "invalid", new Date(now + 46_000).toUTCString(), new Date(now - 2_000).toUTCString(), new Date(now + 240_000).toUTCString()].map(parse),
      [5, 120, null, null, null, 46, 0, 120]);
  } finally { config.outboundRetryAfterMaxSeconds = cap; }
});

test("a TLS failure and a 429 are each one transport attempt", async () => {
  const trace = createFetchTrace();
  // Connecting with TLS to a plain-HTTP fixture fails negotiation before a request is received.
  await assert.rejects(withFetchTrace(trace, () => guardedFetch(origin.replace("http:", "https:"))));
  assert.equal(trace.length, 1);
  assert.equal(trace[0]!.status, null);
  const res = await withFetchTrace(trace, () => guardedFetch(`${origin}/limited`));
  assert.deepEqual([trace.length, res.status, res.retryAfterSeconds], [2, 429, 1]);
});
