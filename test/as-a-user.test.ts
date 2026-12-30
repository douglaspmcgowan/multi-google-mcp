/**
 * The parts together, as a chat uses them: the real server in its own process (local, then the connector over
 * HTTP with its encrypted store), its Google requests answered by the fake Google. List the tools, read mail for
 * two accounts, have a token refused once, then have its renewal refused.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Config } from "../src/config.js";
import { EncryptedStore, sha256 } from "../src/http/store.js";
import { error, newFakeGoogle, Reply } from "./fake-google.js";

const SERVER = ["--import", "tsx", "--import", path.resolve("test/as-a-user-preload.ts"), path.resolve("src/index.ts")];

/** A fake Google on a local port. It accepts the tokens in `live` and renews the refresh tokens in `grants`. */
async function fakeGoogle(t: TestContext) {
  const live = new Map([["tok-work", "work"], ["tok-home", "home"]]);
  const grants = new Set(["refresh-work", "refresh-home"]);
  const renewals: string[] = [];
  const google = newFakeGoogle();
  google.override((r) => {
    if (r.host !== "oauth2.googleapis.com") {
      if (!live.has(r.token)) return error(401, "Request had invalid authentication credentials.");
      return r.path === "/gmail/v1/users/me/messages" ? { messages: [{ id: `mail-of-${live.get(r.token)}`, threadId: "t1" }] } : undefined;
    }
    const refresh = new URLSearchParams(String(r.media)).get("refresh_token") ?? "";
    renewals.push(refresh);
    if (!grants.has(refresh)) return new Reply(400, { error: "invalid_grant", error_description: "Token has been expired or revoked." });
    const access = `renewed-${renewals.length}`;
    live.set(access, refresh.replace("refresh-", ""));
    return { access_token: access, expires_in: 3599, token_type: "Bearer" };
  });
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const { "x-fake-host": host, ...headers } = req.headers;
    const answer = await google.fetch(`https://${host}${req.url}`, { method: req.method, headers, body: Buffer.concat(chunks) });
    res.writeHead(answer.status, { "content-type": "application/json" }).end(await answer.text());
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => server.close());
  return { live, grants, renewals, google, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

const signIns = (): Config => ({
  clientId: "cid",
  clientSecret: "csecret",
  accounts: Object.fromEntries(["work", "home"].map((n) => [n, { access_token: `tok-${n}`, refresh_token: `refresh-${n}`, token_type: "Bearer", expiry_date: Date.now() + 3_600_000, scope: "" }])),
}) as Config;

function tempDir(t: TestContext): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mgm-user-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function serverEnv(extra: Record<string, string>): Record<string, string> {
  const env = { ...process.env, ...extra } as Record<string, string>;
  for (const k of ["MCP_TRANSPORT", "MULTI_GOOGLE_READ_ONLY", "MULTI_GOOGLE_TOOLSET"]) delete env[k];
  return env;
}

/** The walk every server must pass. `saved` reads the sign-ins the server keeps. */
async function walk(client: Client, g: Awaited<ReturnType<typeof fakeGoogle>>, saved: () => Config) {
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((x) => x.name).sort(), ["google_find", "google_read", "google_send_share_delete", "google_write"]);

  const mail = async (account: string) => {
    const r = (await client.callTool({ name: "google_read", arguments: { operation: "gmail_search", arguments: { account, query: "x" } } })) as any;
    return { text: String(r.content[0].text), isError: !!r.isError };
  };
  for (const account of ["work", "home"]) assert.match((await mail(account)).text, new RegExp(`mail-of-${account}`));
  assert.deepEqual(g.renewals, []);

  g.live.delete("tok-work");
  const renewed = await mail("work");
  assert.equal(renewed.isError, false, renewed.text);
  assert.match(renewed.text, /mail-of-work/);
  assert.deepEqual(g.renewals, ["refresh-work"], "renewed once, by itself");
  assert.equal(saved().accounts.work.access_token, "renewed-1");
  assert.equal(saved().accounts.home.access_token, "tok-home");

  g.live.delete("renewed-1");
  g.grants.delete("refresh-work");
  const refused = await mail("work");
  assert.equal(refused.isError, true);
  assert.match(refused.text, /Google refused to renew the sign-in for account "work"/);
  assert.equal(refused.text.split("npm run add-account").length, 2, "one step");
  assert.match(refused.text, /--account work/);
  assert.doesNotMatch(refused.text, /refresh-|csecret|renewed-1/);
  assert.match((await mail("home")).text, /mail-of-home/, "the other account still answers");
}

test("the local server, as a chat uses it", { timeout: 60_000 }, async (t) => {
  const g = await fakeGoogle(t);
  const file = path.join(tempDir(t), "config.json");
  fs.writeFileSync(file, JSON.stringify(signIns()));
  const client = new Client({ name: "as-a-user", version: "1" });
  t.after(() => client.close());
  await client.connect(new StdioClientTransport({ command: process.execPath, args: SERVER, env: serverEnv({ MULTI_GOOGLE_CONFIG: file, FAKE_GOOGLE: g.url }), stderr: "pipe" }));
  await walk(client, g, () => JSON.parse(fs.readFileSync(file, "utf8")));
});

test("the connector, as a cloud chat uses it", { timeout: 60_000 }, async (t) => {
  const g = await fakeGoogle(t);
  const dir = tempDir(t);
  const storeFile = path.join(dir, "store.enc");
  const key = { MULTI_GOOGLE_STORE_KEY: crypto.randomBytes(32).toString("base64") };
  // A free port: opened and closed again just before the server takes it.
  const probe = http.createServer();
  await new Promise<void>((r) => probe.listen(0, "127.0.0.1", r));
  const port = (probe.address() as AddressInfo).port;
  await new Promise((r) => probe.close(r));
  const base = `http://127.0.0.1:${port}`;
  // A chat that has signed in already (http-connector.test.ts covers the sign-in itself).
  EncryptedStore.open(storeFile, key).update((s) => {
    s.google = signIns();
    s.clients.chat = { client_id: "chat", redirect_uris: [], approved_at: Date.now() };
    s.accessTokens[sha256("chat-token")] = { clientId: "chat", email: "me@example.com", scopes: [], resource: `${base}/mcp`, expiresAt: Date.now() + 3_600_000, family: "f" };
  });
  const child = spawn(process.execPath, [...SERVER, "--http"], {
    env: serverEnv({
      ...key, FAKE_GOOGLE: g.url, MULTI_GOOGLE_STORE: storeFile, MULTI_GOOGLE_CONFIG: path.join(dir, "config.json"), MULTI_GOOGLE_AUDIT_LOG: path.join(dir, "audit.log"),
      MULTI_GOOGLE_PORT: String(port), MULTI_GOOGLE_PUBLIC_BASE_URL: base, MULTI_GOOGLE_SIGNIN_CLIENT_ID: "signin", ALLOWED_EMAILS: "me@example.com",
    }),
    stdio: ["ignore", "ignore", "pipe"],
  });
  t.after(() => child.kill());
  let log = "";
  await new Promise<void>((ready, fail) => {
    child.stderr.on("data", (d) => (log += d).includes("listening") && ready());
    child.on("exit", () => fail(new Error(`the connector stopped: ${log}`)));
  });
  const client = new Client({ name: "as-a-user", version: "1" });
  t.after(() => client.close());
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { authorization: "Bearer chat-token" } } }));
  await walk(client, g, () => EncryptedStore.open(storeFile, key).data.google);
});
