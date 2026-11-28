/**
 * ONE HTTP POST, sent once — the transport of the catering refund create (`createRefund`, lib/stripe/client.ts). SERVER-ONLY.
 * No dependency beyond Node's own `node:https` / `node:http`.
 *
 * WHY THIS IS NOT `fetch` (Astra, refund B1 v2 panel, finding 1, P1). The Fetch standard's HTTP-network-or-cache fetch
 * re-dispatches a request on a NEW connection when the answer is HTTP 421 Misdirected Request and the body can be sent
 * again (a string body can), and Node's built-in fetch (undici) does so: one `fetch()` call, two POSTs, the same
 * Idempotency-Key — verified locally on Node v22.20.0 (tests/stripe-post-once.test.ts proves it against a loopback
 * server). `redirect: "manual"` does not stop it. The owner's decision D3 is exactly ONE outbound POST per refund
 * request, transport retries off. So the create leaves through Node's own client, which neither retries nor follows a
 * redirect by itself, and this module keeps it that way:
 *   - ONE `request` call per `postOnce` call, and no other in this file: no loop, no recursion, no second attempt;
 *   - `agent: false`: a fresh connection, never a kept-alive socket from a pool;
 *   - `Content-Length` from the body's byte length; the body is written once (`end(payload)`);
 *   - a hard deadline that destroys the socket;
 *   - the answer read to its end with a 1 MB cap; a 3xx / 421 / anything is returned AS IS (never followed);
 *   - it never throws for a transport outcome: no answer at all is `no_response` (`timeout` | `network_error`), whether
 *     the failure came before or after the body was written — the caller treats both as "may have been executed".
 *     Once a status line arrived the outcome is a `response`; `body: null` = the body could not be read to its end
 *     (cut, over the cap, or the deadline passed while reading).
 *
 * URLs: `https:` only. `http:` is accepted for 127.0.0.1 / localhost UNDER TEST ONLY (the loopback test server);
 * anything else is refused before any connection. Under test, an `https:` URL is refused unless a test transport is
 * installed, so a test can never reach a real network by mistake.
 *
 * THE TEST SEAM (`__setPostOnceTransportForTests`) throws unless the process is a test run (`VITEST=true` or
 * `NODE_ENV=test`): production can never install one. tests/stripe-http-fake.ts routes the POST into its fake world.
 */
import "server-only";

import * as http from "node:http";
import * as https from "node:https";

export interface PostOnceRequest {
  url: string;
  headers: Readonly<Record<string, string>>;
  body: string;
  timeoutMs: number;
}

export type PostOnceResult =
  | { kind: "response"; status: number; body: string | null }
  | { kind: "no_response"; code: "timeout" | "network_error" };

export type PostOnceTransport = (req: PostOnceRequest) => Promise<PostOnceResult>;

/** The most of an answer's body read (bytes). Past it the body is `null` and the socket is destroyed. */
export const POST_ONCE_MAX_BODY_BYTES = 1_048_576;

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost"]);

function underTest(): boolean {
  return process.env.VITEST === "true" || process.env.NODE_ENV === "test";
}

let testTransport: PostOnceTransport | null = null;

/** Tests only: route `postOnce` into a fake (null = the real client again). THROWS outside a test run. */
export function __setPostOnceTransportForTests(fn: PostOnceTransport | null): void {
  if (!underTest()) throw new Error("postOnce: the test transport cannot be set outside a test run");
  testTransport = fn;
}

/** Send ONE POST and report what came back (see the header). Rejects only for an argument it refuses to send. */
export function postOnce(req: PostOnceRequest): Promise<PostOnceResult> {
  if (testTransport && underTest()) return testTransport(req);
  let url: URL;
  try {
    url = new URL(req.url);
  } catch {
    return Promise.reject(new TypeError("postOnce: not a URL"));
  }
  const secure = url.protocol === "https:";
  const loopback = url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname) && underTest();
  if (!secure && !loopback) return Promise.reject(new TypeError("postOnce: only https (or loopback http under test)"));
  if (secure && underTest()) return Promise.reject(new Error("postOnce: no network under test (install a test transport)"));

  const payload = Buffer.from(req.body, "utf8");
  const ms = Number.isFinite(req.timeoutMs) ? Math.max(1, req.timeoutMs) : 1;
  const transport = secure ? https : http;

  return new Promise<PostOnceResult>((resolve) => {
    let settled = false;
    let status: number | null = null;
    const done = (r: PostOnceResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(r);
    };
    // After a status line, a failure is a response whose body could not be read; before it, no response at all.
    const fail = (code: "timeout" | "network_error"): PostOnceResult =>
      status !== null ? { kind: "response", status, body: null } : { kind: "no_response", code };

    const outbound = transport.request(url, {
      method: "POST",
      headers: { ...req.headers, "Content-Length": String(payload.length) },
      agent: false,
    }, (res) => {
      status = res.statusCode ?? 0;
      const chunks: Buffer[] = [];
      let size = 0;
      res.on("data", (chunk: Buffer) => {
        if (settled) return;
        size += chunk.length;
        if (size > POST_ONCE_MAX_BODY_BYTES) {
          done({ kind: "response", status: status ?? 0, body: null });
          outbound.destroy();
          return;
        }
        chunks.push(chunk);
      });
      res.on("end", () => done(res.complete ? { kind: "response", status: status ?? 0, body: Buffer.concat(chunks).toString("utf8") } : fail("network_error")));
      res.on("error", () => done(fail("network_error")));
      res.on("close", () => done(fail("network_error")));
    });
    const timer = setTimeout(() => {
      done(fail("timeout"));
      outbound.destroy();
    }, ms);
    outbound.on("error", () => done(fail("network_error")));
    outbound.end(payload);
  });
}
