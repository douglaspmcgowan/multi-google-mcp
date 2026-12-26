/** Causes of dropped or hung connections, each reproduced against fakes. */
import assert from "node:assert/strict";
import test, { mock } from "node:test";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import type { AddressInfo } from "node:net";
import * as auth from "../src/auth.js";
import { setConfigBackend } from "../src/config.js";
import { createConnectorApp } from "../src/http/app.js";
import { EncryptedStore } from "../src/http/store.js";

const listen = async (server: http.Server) => {
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
};
const close = (server: http.Server) => {
  server.closeAllConnections();
  server.close();
};

/** A Google client for a fake account whose access token needs no refresh. */
function fakeClient() {
  setConfigBackend({
    load: () => ({
      clientId: "fixture-client",
      clientSecret: "fixture-secret",
      accounts: { work: { access_token: "fixture", refresh_token: "fixture", token_type: "Bearer", expiry_date: Date.now() + 3_600_000, scope: "" } },
    }),
    save: () => {},
  });
  return auth.getAuthenticatedClient("work");
}

/** Runs `run` with short Google timeouts; "hung" when it has not settled in 3 s. */
async function within(run: () => Promise<unknown>): Promise<unknown> {
  const limits = (auth as any).requestTimeouts;
  const saved = limits && { ...limits };
  if (limits) Object.assign(limits, { ms: 300, streamBodyMs: 900 });
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([run(), new Promise((r) => (timer = setTimeout(() => r("hung"), 3000)))]);
  } finally {
    clearTimeout(timer);
    if (limits) Object.assign(limits, saved);
  }
}

test("a Google call that never answers fails instead of hanging the request, once", async () => {
  let hits = 0;
  const google = http.createServer(() => void hits++);
  const url = await listen(google);
  try {
    const client = fakeClient();
    const outcome = await within(() => client.request({ url, retry: true }).then(() => "answered", (e: Error) => e.message));
    assert.match(String(outcome), /Google did not answer/);
    assert.equal(hits, 1, "a timed-out call is not retried");
  } finally {
    close(google);
    setConfigBackend(undefined);
  }
});

test("an upload stream Google never answers also ends", async () => {
  const google = http.createServer((req) => void req.resume());
  const url = await listen(google);
  try {
    const client = fakeClient();
    const data = new PassThrough();
    data.end("bytes");
    const outcome = await within(() => client.request({ url, method: "POST", data }).then(() => "answered", (e: Error) => e.message));
    assert.match(String(outcome), /Google did not answer/);
  } finally {
    close(google);
    setConfigBackend(undefined);
  }
});

test("a download that has started streaming is not cut by the timeout", async () => {
  const google = http.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/octet-stream" });
    res.write("first ");
    setTimeout(() => res.end("last"), 700);
  });
  const url = await listen(google);
  try {
    const client = fakeClient();
    const body = await within(async () => {
      const r = await client.request({ url, responseType: "stream" });
      let text = "";
      for await (const chunk of r.data as AsyncIterable<Buffer>) text += chunk.toString();
      return text;
    });
    assert.equal(body, "first last");
  } finally {
    close(google);
    setConfigBackend(undefined);
  }
});

const CLAUDE_CB = "https://claude.ai/api/mcp/auth_callback";

async function connector() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mgm-rel-"));
  const store = EncryptedStore.open(path.join(dir, "store.enc"), { MULTI_GOOGLE_STORE_KEY: crypto.randomBytes(32).toString("base64") });
  const server = http.createServer();
  const base = await listen(server);
  const made = createConnectorApp({ store, publicBaseUrl: base, allowedEmails: new Set(["a@example.com"]), signInClientId: "fixture", audit: () => {} });
  server.on("request", made.app);
  const register = async (extra: Record<string, unknown>) =>
    (await fetch(`${base}/register`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ redirect_uris: [CLAUDE_CB], ...extra }) })).json() as any;
  /** A completed sign-in, without the Google round trip. */
  const grant = async (client: any) => {
    const verifier = crypto.randomBytes(32).toString("base64url");
    const code = made.provider.issueCode(
      { clientId: client.client_id, redirectUri: CLAUDE_CB, codeChallenge: crypto.createHash("sha256").update(verifier).digest("base64url"), scopes: [] } as any,
      "a@example.com"
    );
    return { grant_type: "authorization_code", code, code_verifier: verifier };
  };
  const token = (client: any, body: Record<string, string>) =>
    fetch(`${base}/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ client_id: client.client_id, ...(client.client_secret ? { client_secret: client.client_secret } : {}), ...body }),
    });
  return { base, store, register, grant, token, done: () => (close(server), setConfigBackend(undefined)) };
}

test("a client with a secret can still refresh after 30 days of regular use", async () => {
  const c = await connector();
  const realNow = Date.now();
  let now = realNow;
  const clock = mock.method(Date, "now", () => now);
  try {
    const client = await c.register({ token_endpoint_auth_method: "client_secret_post" });
    assert.ok(client.client_secret, "the fixture client has a secret");
    let res = await c.token(client, await c.grant(client));
    assert.equal(res.status, 200);
    let tokens = (await res.json()) as any;
    for (const day of [20, 40, 60]) {
      now = realNow + day * 86_400_000;
      res = await c.token(client, { grant_type: "refresh_token", refresh_token: tokens.refresh_token });
      assert.equal(res.status, 200, `refresh on day ${day}: ${JSON.stringify(await res.clone().json())}`);
      tokens = await res.json();
    }
    // Still bounded: the secret does not outlive the newest refresh token.
    assert.equal(c.store.data.clients[client.client_id].client_secret_expires_at, Math.floor((now + 30 * 86_400_000) / 1000));
    // And an idle grant still ends.
    now += 31 * 86_400_000;
    res = await c.token(client, { grant_type: "refresh_token", refresh_token: tokens.refresh_token });
    assert.equal(res.status, 400);
  } finally {
    clock.mock.restore();
    c.done();
  }
});

test("/mcp accepts an inline file of the documented 10 MB, and only from a signed-in caller", async () => {
  const c = await connector();
  try {
    const client = await c.register({ token_endpoint_auth_method: "none" });
    const tokens = (await (await c.token(client, await c.grant(client))).json()) as any;
    const big = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: { _meta: { blob: "A".repeat(Math.ceil((10 * 1024 * 1024) / 3) * 4) } } });
    const post = (authorization?: string) =>
      fetch(`${c.base}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...(authorization ? { authorization } : {}) },
        body: big,
      });
    assert.equal((await post(`Bearer ${tokens.access_token}`)).status, 200);
    assert.equal((await post()).status, 401);
  } finally {
    c.done();
  }
});
