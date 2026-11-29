/**
 * lib/stripe/post-once.ts — the transport of the ONE refund POST (refund B1 v2 fix round, Astra finding 1, P1).
 *
 * Against a REAL loopback server (`node:http` `createServer` on 127.0.0.1, port 0): a test double on the loopback
 * interface, never a network call to anything real. For every answer the SERVER counts the requests it received:
 * exactly ONE, every time, and the result kind is the right one. The 421 case that would have caught the defect is
 * proved twice with the same server: global `fetch` DOES send the POST twice on a 421 (Node v22: the Fetch standard's
 * re-dispatch on a new connection), `postOnce` sends it once.
 *
 * Static: post-once.ts makes exactly one `request(` call, has no `fetch`, no loop and `agent: false`; `createRefund`
 * has no `fetch(`; nothing else in lib/ or app/ POSTs to /v1/refunds.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { __setPostOnceTransportForTests, postOnce, POST_ONCE_MAX_BODY_BYTES, type PostOnceResult } from "@/lib/stripe/post-once";

type Mode =
  | { kind: "status"; status: number; body?: string; headers?: Record<string, string> }
  | { kind: "never" }
  | { kind: "destroy_before_response" }
  | { kind: "destroy_mid_response" }
  | { kind: "huge" };

interface Loopback {
  url: string;
  /** Requests the server RECEIVED (each counted on arrival). */
  requests: () => number;
  /** TCP connections the server accepted. */
  connections: () => number;
  bodies: string[];
  headers: http.IncomingHttpHeaders[];
  close: () => Promise<void>;
}

let servers: Loopback[] = [];

async function loopback(modeFor: (n: number) => Mode): Promise<Loopback> {
  let n = 0;
  let conns = 0;
  const bodies: string[] = [];
  const headers: http.IncomingHttpHeaders[] = [];
  const sockets = new Set<import("node:net").Socket>();
  const server = http.createServer((req, res) => {
    n++;
    const mode = modeFor(n);
    headers.push(req.headers);
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      bodies.push(Buffer.concat(chunks).toString("utf8"));
      switch (mode.kind) {
        case "status": {
          const loc = mode.status >= 300 && mode.status < 400 ? { Location: req.url ?? "/" } : {};
          res.writeHead(mode.status, { "Content-Type": "application/json", ...loc, ...(mode.headers ?? {}) });
          res.end(mode.body ?? "{}");
          break;
        }
        case "never":
          break; // no answer, ever: the client's deadline must end it
        case "destroy_before_response":
          req.socket.destroy();
          break;
        case "destroy_mid_response":
          res.writeHead(200, { "Content-Type": "application/json", "Content-Length": "1000" });
          res.write('{"id":"re_fake_cut","amou');
          setTimeout(() => req.socket.destroy(), 20);
          break;
        case "huge":
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end("x".repeat(POST_ONCE_MAX_BODY_BYTES + 10));
          break;
      }
    });
  });
  server.on("connection", (s) => {
    conns++;
    sockets.add(s);
    s.on("close", () => sockets.delete(s));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  const lb: Loopback = {
    url: `http://127.0.0.1:${port}/v1/refunds`,
    requests: () => n,
    connections: () => conns,
    bodies,
    headers,
    close: () => new Promise<void>((resolve) => {
      for (const s of sockets) s.destroy();
      server.close(() => resolve());
    }),
  };
  servers.push(lb);
  return lb;
}

const FORM = "payment_intent=pi_fake_1&amount=2500&metadata%5Brefund_request_id%5D=11111111-1111-4111-8111-111111111111";
const HEADERS = {
  Authorization: "Bearer sk_test_fake_post_once",
  "Content-Type": "application/x-www-form-urlencoded",
  "Idempotency-Key": "catering-refund:11111111-1111-4111-8111-111111111111",
};
const send = (url: string, timeoutMs = 2_000): Promise<PostOnceResult> => postOnce({ url, headers: HEADERS, body: FORM, timeoutMs });

beforeEach(() => __setPostOnceTransportForTests(null));
afterEach(async () => {
  for (const s of servers) await s.close();
  servers = [];
});

describe("postOnce against a real loopback server: the server receives exactly ONE request, whatever it answers", () => {
  it.each([421, 307, 308, 500, 429, 400, 200, 201])("HTTP %i: ONE request, ONE connection, the answer returned AS IS (never followed, never re-sent)", async (code) => {
    const body = code < 300 ? '{"id":"re_fake_ok","object":"refund"}' : '{"error":{"code":"fake"}}';
    const lb = await loopback(() => ({ kind: "status", status: code, body }));
    const out = await send(lb.url);
    expect(out).toEqual({ kind: "response", status: code, body });
    expect(lb.requests()).toBe(1);
    expect(lb.connections()).toBe(1);
    // The body was written once, whole, with its Content-Length and the request's own Idempotency-Key.
    expect(lb.bodies).toEqual([FORM]);
    expect(lb.headers[0]!["content-length"]).toBe(String(Buffer.byteLength(FORM)));
    expect(lb.headers[0]!["idempotency-key"]).toBe(HEADERS["Idempotency-Key"]);
  });

  it("a response that never comes: no_response `timeout` at the deadline, ONE request", async () => {
    const lb = await loopback(() => ({ kind: "never" }));
    const t0 = Date.now();
    expect(await send(lb.url, 300)).toEqual({ kind: "no_response", code: "timeout" });
    expect(Date.now() - t0).toBeLessThan(2_000);
    await new Promise((r) => setTimeout(r, 100));
    expect(lb.requests()).toBe(1);
  });

  it("a socket destroyed after the body arrived, before any response: no_response `network_error` (may have executed), ONE request", async () => {
    const lb = await loopback(() => ({ kind: "destroy_before_response" }));
    expect(await send(lb.url)).toEqual({ kind: "no_response", code: "network_error" });
    expect(lb.requests()).toBe(1);
    expect(lb.bodies).toEqual([FORM]);
  });

  it("a socket destroyed MID-response: a response whose body could not be read (`body: null`), ONE request", async () => {
    const lb = await loopback(() => ({ kind: "destroy_mid_response" }));
    expect(await send(lb.url)).toEqual({ kind: "response", status: 200, body: null });
    expect(lb.requests()).toBe(1);
  });

  it("a body over the 1 MB cap: `body: null`, ONE request", async () => {
    const lb = await loopback(() => ({ kind: "huge" }));
    expect(await send(lb.url)).toEqual({ kind: "response", status: 200, body: null });
    expect(lb.requests()).toBe(1);
  });

  it("nothing listening (refused before the request was written): no_response `network_error`", async () => {
    const lb = await loopback(() => ({ kind: "never" }));
    const url = lb.url;
    await lb.close();
    servers = [];
    expect(await send(url)).toEqual({ kind: "no_response", code: "network_error" });
  });

  it("refuses any http: URL that is not loopback, and (under test) any https: URL with no transport installed, before any connection", async () => {
    await expect(send("http://example.test/v1/refunds")).rejects.toThrow(/only https/);
    await expect(send("https://api.stripe.com/v1/refunds")).rejects.toThrow(/no network under test/);
    await expect(send("not a url")).rejects.toThrow(/not a URL/);
  });
});

describe("why the refund POST does not use fetch: the 421 re-send", () => {
  it("global fetch DOES send the POST TWICE on a 421 (same Idempotency-Key, `redirect: \"manual\"`): Node's fetch re-dispatches on a new connection", async () => {
    const lb = await loopback((n) => (n === 1 ? { kind: "status", status: 421 } : { kind: "status", status: 200 }));
    const res = await fetch(lb.url, { method: "POST", headers: HEADERS, body: FORM, redirect: "manual" });
    expect(res.status).toBe(200); // the caller never even sees the 421
    expect(lb.requests()).toBe(2);
    expect(lb.headers.map((h) => h["idempotency-key"])).toEqual([HEADERS["Idempotency-Key"], HEADERS["Idempotency-Key"]]);
    expect(lb.bodies).toEqual([FORM, FORM]);
  });

  it("postOnce sends it ONCE against the same server behaviour, and returns the 421", async () => {
    const lb = await loopback((n) => (n === 1 ? { kind: "status", status: 421 } : { kind: "status", status: 200 }));
    expect(await send(lb.url)).toMatchObject({ kind: "response", status: 421 });
    expect(lb.requests()).toBe(1);
  });
});

describe("the test seam cannot be used in production", () => {
  it("__setPostOnceTransportForTests throws unless VITEST=true or NODE_ENV=test", () => {
    // vi.stubEnv restores both on unstub (process.env.NODE_ENV is typed read-only, so it is never assigned directly).
    vi.stubEnv("VITEST", "");
    vi.stubEnv("NODE_ENV", "production");
    try {
      expect(() => __setPostOnceTransportForTests(async () => ({ kind: "no_response", code: "network_error" }))).toThrow(/outside a test run/);
    } finally {
      vi.unstubAllEnvs();
    }
    expect(process.env.VITEST).toBe("true");
  });
});

describe("statically", () => {
  const strip = (src: string) => src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'])\/\/[^\n]*/g, "$1");

  it("post-once.ts: exactly ONE `request(` call, no fetch, no loop keyword, no recursion, `agent: false`, no dependency beyond Node", () => {
    const src = strip(readFileSync("lib/stripe/post-once.ts", "utf8"));
    expect(src.match(/\brequest\(/g)).toHaveLength(1);
    expect(src).not.toMatch(/\bfetch\b/);
    expect(src).not.toMatch(/\b(for|while|do)\s*[({]/);
    expect(src).not.toMatch(/\.forEach\(|\bsetInterval\(/);
    expect(src.match(/\bpostOnce\(/g)).toHaveLength(1); // its own declaration: it never calls itself
    expect(src).toContain("agent: false");
    const imports = [...src.matchAll(/^import\s+(?:[^"']*from\s+)?["']([^"']+)["']/gm)].map((m) => m[1]);
    expect(imports.sort()).toEqual(["node:http", "node:https", "server-only"]);
  });

  it("createRefund has no `fetch(`; it calls postOnce once", () => {
    const src = strip(readFileSync("lib/stripe/client.ts", "utf8"));
    const start = src.indexOf("export async function createRefund(");
    const body = src.slice(start, src.indexOf("\n}\n", start));
    expect(body).not.toMatch(/\bfetch\(/);
    expect(body.match(/\bpostOnce\(/g)).toHaveLength(1);
  });

  it("nothing else in lib/ or app/ POSTs to /v1/refunds, and only client.ts calls postOnce", () => {
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const p = path.join(dir, name);
        if (statSync(p).isDirectory()) walk(p);
        else if (/\.(ts|tsx|mjs|js)$/.test(name)) files.push(p.split(path.sep).join("/"));
      }
    };
    walk("lib");
    walk("app");
    const naming = files.filter((f) => /\/v1\/refunds|`\$\{STRIPE_API\}\/refunds`/.test(strip(readFileSync(f, "utf8"))));
    expect(naming).toEqual(["lib/stripe/client.ts"]);
    const callers = files.filter((f) => f !== "lib/stripe/post-once.ts" && /\bpostOnce\(/.test(strip(readFileSync(f, "utf8"))));
    expect(callers).toEqual(["lib/stripe/client.ts"]);
    // In client.ts, the refunds URL is used by the GETs (lists, retrieve) and by the ONE postOnce; no fetch POSTs it.
    const client = strip(readFileSync("lib/stripe/client.ts", "utf8"));
    expect(client).not.toMatch(/fetch\(\s*`\$\{STRIPE_API\}\/refunds`/);
  }, 420_000); // a repo-wide scan (about 1,350 files): slow on a loaded machine
});
