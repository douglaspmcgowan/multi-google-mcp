/**
 * A saved Google sign-in that stops working: the server renews it by itself, and when Google refuses the
 * renewal the answer names the account and the one step left. Google is faked one layer below OAuth2Client
 * (gaxios hands every request to a fetch, and this file supplies the fetch), so the token refresh, the
 * 401 retry and the error shapes are the real library's.
 */
import assert from "node:assert/strict";
import test, { after, mock, type TestContext } from "node:test";
import crypto from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { DEFAULT_CONFIG_FILE, READONLY_CONFIG_FILE, saveConfig, updateConfig, setConfigBackend, setConfigPath } from "../src/config.js";
import { createMcpServer } from "../src/server.js";
import { EncryptedStore } from "../src/http/store.js";
import { storeBackend } from "../src/http/app.js";
import { ScopeError, needsSignIn, reauthCommand, signInMessage } from "../src/scopes.js";
import { finishSignIn, takeClientFromStore } from "../src/setup.js";

// google-auth-library is CommonJS and brings its own copy of gaxios; patch the copy it uses.
const { Gaxios } = createRequire(createRequire(import.meta.url).resolve("google-auth-library"))("gaxios");
const realAdapter = Gaxios.prototype._defaultAdapter;
let current: { fetch: (input: string | URL, init: any) => Promise<Response> } | undefined;
Gaxios.prototype._defaultAdapter = function (this: unknown, config: any) {
  assert.ok(current, "no request may reach the network");
  return realAdapter.call(this, { ...config, fetchImplementation: current.fetch });
};

// These tests call operations by name, so they need the full tool list, not the four default tools.
const toolsetBefore = process.env.MULTI_GOOGLE_TOOLSET;
process.env.MULTI_GOOGLE_TOOLSET = "full";
after(() => {
  if (toolsetBefore === undefined) delete process.env.MULTI_GOOGLE_TOOLSET;
  else process.env.MULTI_GOOGLE_TOOLSET = toolsetBefore;
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const fresh = () => Date.now() + 3_600_000;
const past = () => Date.now() - 60_000;
const SCOPE = "https://www.googleapis.com/auth/gmail.modify";
const tok = (access: string | null, refresh: string | null, expiry: number | null, scope = SCOPE) => ({
  access_token: access,
  refresh_token: refresh,
  token_type: "Bearer",
  expiry_date: expiry,
  scope,
});

class FakeGoogle {
  /** The refresh token of each renewal request that reached Google. */
  tokenCalls: string[] = [];
  /** Each API request: method, path, the bearer it carried and the status it got. */
  api: Array<{ method: string; path: string; bearer: string; status: number }> = [];
  /** Access tokens Google accepts, and whose account they belong to. */
  live = new Map<string, string>();
  /** Refresh tokens Google renews, and whose account they belong to. */
  grants = new Map<string, string>();
  /** Refresh tokens Google answers with this error body instead. */
  refused = new Map<string, Record<string, unknown>>();
  /** Accounts the API refuses even with a fresh token. */
  refuseAlways = new Set<string>();
  /** Answer every authorized API request with this status. */
  apiFailure?: { status: number; message: string };
  tokenDelayMs = 0;
  /** Runs while a renewal request is in flight. */
  duringRenewal?: () => void | Promise<void>;
  private minted = 0;

  fetch = async (input: string | URL, init: any): Promise<Response> => {
    const url = new URL(String(input));
    return url.hostname === "oauth2.googleapis.com" ? this.token(init) : this.call(url, init);
  };

  private async token(init: any): Promise<Response> {
    const refresh = new URLSearchParams(String(init.body)).get("refresh_token") ?? "";
    this.tokenCalls.push(refresh);
    await this.duringRenewal?.();
    await sleep(this.tokenDelayMs);
    const refusal = this.refused.get(refresh);
    if (refusal) return json(400, refusal);
    const account = this.grants.get(refresh);
    if (!account) return json(400, { error: "invalid_grant", error_description: "Bad Request" });
    const access = `minted-${account}-${++this.minted}`;
    this.live.set(access, account);
    return json(200, { access_token: access, expires_in: 3599, scope: SCOPE, token_type: "Bearer" });
  }

  private async call(url: URL, init: any): Promise<Response> {
    // An upload stream is read to the end, as a server would.
    if (init?.body && typeof init.body !== "string") for await (const _ of init.body) void _;
    const bearer = (new Headers(init?.headers).get("authorization") ?? "").replace(/^Bearer /, "");
    const account = this.live.get(bearer);
    const entry = { method: String(init?.method ?? "GET"), path: url.pathname, bearer, status: 200 };
    this.api.push(entry);
    if (!account || this.refuseAlways.has(account)) {
      entry.status = 401;
      return json(401, {
        error: { code: 401, status: "UNAUTHENTICATED", message: "Request had invalid authentication credentials. Expected OAuth 2 access token, login cookie or other valid authentication credential." },
      });
    }
    if (this.apiFailure) {
      entry.status = this.apiFailure.status;
      return json(entry.status, { error: { code: entry.status, message: this.apiFailure.message } });
    }
    if (url.pathname === "/gmail/v1/users/me/messages") return json(200, { messages: [{ id: `${account}-1`, threadId: `${account}-t` }] });
    if (url.pathname === `/gmail/v1/users/me/messages/${account}-1`) {
      return json(200, { id: `${account}-1`, threadId: `${account}-t`, snippet: `hello ${account}`, payload: { headers: [{ name: "Subject", value: `Hi ${account}` }] } });
    }
    if (url.pathname === "/upload/drive/v3/files") return json(200, { id: "file-1", name: "a.txt" });
    entry.status = 404;
    return json(404, { error: { code: 404, message: `unexpected ${url.pathname}` } });
  }

  /** Google knows this account's access token and refresh token. */
  knows(account: string, t: { access_token: string | null; refresh_token: string | null }) {
    if (t.access_token) this.live.set(t.access_token, account);
    if (t.refresh_token) this.grants.set(t.refresh_token, account);
  }
}

type Tokens = ReturnType<typeof tok>;

/** A config.json in a temp directory, a fake Google under OAuth2Client, and an MCP client to the real server. */
async function scene(t: TestContext, accounts: Record<string, Tokens>, extra: Record<string, unknown> = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mgm-reconnect-"));
  const file = path.join(dir, "config.json");
  fs.writeFileSync(file, JSON.stringify({ clientId: "cid", clientSecret: "csecret", accounts, ...extra }, null, 2));
  setConfigPath(file);
  const google = new FakeGoogle();
  current = google;
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "reconnect-test", version: "1" });
  await Promise.all([createMcpServer().connect(a), client.connect(b)]);
  t.after(async () => {
    current = undefined;
    setConfigBackend(undefined);
    mock.restoreAll();
    await client.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r = (await client.callTool({ name, arguments: args })) as any;
    return { text: String(r.content[0].text), isError: !!r.isError };
  };
  const saved = () => JSON.parse(fs.readFileSync(file, "utf8")).accounts as Record<string, any>;
  return { google, call, saved, file, dir };
}

const search = (account: string) => ({ account, query: "x" });
const commandCount = (text: string) => text.split("npm run add-account").length - 1;

/** What the answer to an account that needs a new sign-in must say. */
function assertSignInAnswer(r: { text: string; isError: boolean }, account: string, file: string) {
  assert.equal(r.isError, true);
  assert.ok(r.text.includes(`account "${account}"`), r.text);
  assert.match(r.text, /Google refused to renew/);
  assert.equal(commandCount(r.text), 1, "exactly one command");
  assert.ok(r.text.includes(`--account ${account}`), r.text);
  assert.ok(r.text.includes(`--config '${file}'`), `the config in use is named: ${r.text}`);
  assert.match(r.text, /no restart is needed/i);
  assert.match(r.text, /Run this in PowerShell on the computer that runs the multi-google server/);
  assert.doesNotMatch(r.text, /then restart|restart the MCP server|restart Claude/i);
}

const noSecrets = (text: string) => assert.doesNotMatch(text, /refresh-|csecret|stale-|old-|minted-/);

test("a token past its expiry is renewed, the call answers and the renewed token is saved", { timeout: 20_000 }, async (t) => {
  const { google, call, saved } = await scene(t, { work: tok("old-work", "refresh-work", past()) });
  google.grants.set("refresh-work", "work");
  const r = await call("gmail_search", search("work"));
  assert.equal(r.isError, false, r.text);
  assert.match(r.text, /work-1/);
  assert.equal(google.tokenCalls.length, 1);
  const s = saved().work;
  assert.match(s.access_token, /^minted-work-/);
  assert.equal(s.refresh_token, "refresh-work");
  assert.ok(s.expiry_date > Date.now());
  assert.equal(s.scope, SCOPE);
});

test("a token Google refuses before its recorded expiry is renewed once and the call repeated once", { timeout: 20_000 }, async (t) => {
  const { google, call, saved } = await scene(t, { work: tok("stale-work", "refresh-work", fresh()) });
  google.grants.set("refresh-work", "work");
  const r = await call("gmail_search", search("work"));
  assert.equal(r.isError, false, r.text);
  assert.match(r.text, /work-1/);
  assert.equal(google.tokenCalls.length, 1, "one renewal");
  const lists = google.api.filter((c) => c.path === "/gmail/v1/users/me/messages");
  assert.deepEqual(lists.map((c) => [c.bearer === "stale-work", c.status]), [[true, 401], [false, 200]], "refused once, repeated once");
  assert.match(saved().work.access_token, /^minted-work-/);
});

test("a token still refused after renewal ends in the sign-in answer, with no loop", { timeout: 20_000 }, async (t) => {
  const { google, call, file } = await scene(t, { work: tok("stale-work", "refresh-work", fresh()) });
  google.grants.set("refresh-work", "work");
  google.refuseAlways.add("work");
  const r = await call("gmail_search", search("work"));
  assertSignInAnswer(r, "work", file);
  assert.equal(google.tokenCalls.length, 1, "renewed once");
  assert.equal(google.api.length, 2, "asked twice, not more");
  noSecrets(r.text);
});

test("a renewal Google refuses (invalid_grant) names the account and gives one command", { timeout: 20_000 }, async (t) => {
  const { google, call, file, saved } = await scene(t, { work: tok("old-work", "refresh-work", past()) });
  google.refused.set("refresh-work", { error: "invalid_grant", error_description: "Token has been expired or revoked." });
  const r = await call("gmail_search", search("work"));
  assertSignInAnswer(r, "work", file);
  noSecrets(r.text);
  assert.equal(google.tokenCalls.length, 1);
  assert.equal(google.api.length, 0, "nothing was asked of the API with a token Google would not renew");
  assert.equal(saved().work.access_token, "old-work", "a refused renewal saves nothing");
});

test("a Workspace re-sign-in demand (invalid_rapt, or a ReAuth description) gets the same answer", { timeout: 20_000 }, async (t) => {
  const bodies = [
    { error: "invalid_grant", error_description: "reauth related error (invalid_rapt)", error_subtype: "invalid_rapt" },
    { error: "invalid_grant", error_description: "Reauthentication is needed. Please run ReAuth to continue.", error_subtype: "invalid_rapt" },
  ];
  for (const body of bodies) {
    const { google, call, file } = await scene(t, { work: tok("old-work", "refresh-work", past()) });
    google.refused.set("refresh-work", body);
    assertSignInAnswer(await call("gmail_search", search("work")), "work", file);
  }
});

test("a token with no refresh token gets the same answer, expired or refused", { timeout: 20_000 }, async (t) => {
  const expired = await scene(t, { work: tok("old-work", null, past()) });
  assertSignInAnswer(await expired.call("gmail_search", search("work")), "work", expired.file);
  assert.equal(expired.google.tokenCalls.length, 0);

  const refused = await scene(t, { work: tok("stale-work", null, fresh()) });
  assertSignInAnswer(await refused.call("gmail_search", search("work")), "work", refused.file);
  assert.equal(refused.google.tokenCalls.length, 0);
});

test("simultaneous calls for one account share one renewal request", { timeout: 20_000 }, async (t) => {
  for (const n of [2, 5]) {
    const { google, call, saved } = await scene(t, { work: tok("old-work", "refresh-work", past()) });
    google.grants.set("refresh-work", "work");
    google.tokenDelayMs = 60;
    const answers = await Promise.all(Array.from({ length: n }, () => call("gmail_search", search("work"))));
    for (const r of answers) assert.equal(r.isError, false, r.text);
    assert.equal(google.tokenCalls.length, 1, `${n} calls, one renewal`);
    assert.match(saved().work.access_token, /^minted-work-/);
  }
});

test("simultaneous calls on a refused token share one renewal and one repeat each", { timeout: 20_000 }, async (t) => {
  const { google, call } = await scene(t, { work: tok("stale-work", "refresh-work", fresh()) });
  google.grants.set("refresh-work", "work");
  google.tokenDelayMs = 60;
  const answers = await Promise.all(Array.from({ length: 5 }, () => call("gmail_search", search("work"))));
  for (const r of answers) assert.equal(r.isError, false, r.text);
  assert.equal(google.tokenCalls.length, 1);
});

test("two accounts at once: one refused, the other still answers and is saved to its own account", { timeout: 20_000 }, async (t) => {
  const work = tok("old-work", "refresh-work", past());
  const { google, call, saved, file } = await scene(t, { work, home: tok("old-home", "refresh-home", past()) });
  google.refused.set("refresh-work", { error: "invalid_grant", error_description: "Token has been expired or revoked." });
  google.grants.set("refresh-home", "home");
  const [w, h] = await Promise.all([call("gmail_search", search("work")), call("gmail_search", search("home"))]);
  assertSignInAnswer(w, "work", file);
  assert.equal(h.isError, false, h.text);
  assert.match(h.text, /home-1/);
  assert.deepEqual(saved().work, work, "the refused account is untouched");
  assert.match(saved().home.access_token, /^minted-home-/);
  assert.equal(saved().home.refresh_token, "refresh-home");
});

test("gmail_search_all: the refused account carries the one step, the other's hits come back", { timeout: 20_000 }, async (t) => {
  const { google, call, file } = await scene(t, { work: tok("old-work", "refresh-work", past()), home: tok("old-home", "refresh-home", past()) });
  google.refused.set("refresh-work", { error: "invalid_grant", error_description: "Token has been expired or revoked." });
  google.grants.set("refresh-home", "home");
  const r = await call("gmail_search_all", { query: "x" });
  assert.equal(r.isError, false, r.text);
  const answer = JSON.parse(r.text);
  assert.equal(answer.home.results[0].id, "home-1");
  const refused = { text: String(answer.work.error), isError: true };
  assertSignInAnswer(refused, "work", file);
  noSecrets(r.text);
});

test("calendar_freebusy: the refused account carries the one step", { timeout: 20_000 }, async (t) => {
  const { google, call, file } = await scene(t, { work: tok("old-work", "refresh-work", past()) });
  google.refused.set("refresh-work", { error: "invalid_grant", error_description: "Token has been expired or revoked." });
  const r = await call("calendar_freebusy", { accounts: ["work"], time_min: "2026-01-05T00:00:00Z", time_max: "2026-01-06T00:00:00Z" });
  assert.equal(r.isError, false, r.text);
  assertSignInAnswer({ text: String(JSON.parse(r.text).accounts.work.error), isError: true }, "work", file);
});

test("a renewal that finishes after a new sign-in does not overwrite the new sign-in", { timeout: 20_000 }, async (t) => {
  const { google, call, saved, file } = await scene(t, { work: tok("old-work", "refresh-old", past(), "scope-old") });
  google.grants.set("refresh-old", "work");
  const signedIn = tok("signin-access", "refresh-new", fresh(), "scope-new");
  google.duringRenewal = () => {
    fs.writeFileSync(file, JSON.stringify({ clientId: "cid", clientSecret: "csecret", accounts: { work: signedIn } }, null, 2));
  };
  const r = await call("gmail_search", search("work"));
  assert.equal(r.isError, false, "the call still answers with the renewed token");
  assert.deepEqual(saved().work, signedIn);
});

test("a save that fails is reported without a token and does not fail the call", { timeout: 20_000 }, async (t) => {
  const { google, call } = await scene(t, { work: tok("old-work", "refresh-work", past()) });
  google.grants.set("refresh-work", "work");
  const cfg = { clientId: "cid", clientSecret: "csecret", accounts: { work: tok("old-work", "refresh-work", past()) } };
  const locked = () => {
    throw new Error("Store is locked (/tmp/store.enc.lock); retry");
  };
  setConfigBackend({ load: () => structuredClone(cfg), save: locked, update: locked });
  const logged: string[] = [];
  mock.method(console, "error", (...a: unknown[]) => void logged.push(a.join(" ")));
  const r = await call("gmail_search", search("work"));
  assert.equal(r.isError, false, r.text);
  assert.match(r.text, /work-1/);
  assert.equal(logged.length, 1);
  assert.match(logged[0], /work/);
  assert.match(logged[0], /locked/i);
  noSecrets(logged[0]);
});

test("a Google error that is not about the sign-in is shown as Google said it", { timeout: 20_000 }, async (t) => {
  const { google, call } = await scene(t, { work: tok("live-work", "refresh-work", fresh()) });
  google.knows("work", tok("live-work", "refresh-work", fresh()));
  google.apiFailure = { status: 404, message: "Requested entity was not found." };
  const r = await call("gmail_search", search("work"));
  assert.equal(r.isError, true);
  assert.match(r.text, /Requested entity was not found/);
  assert.equal(commandCount(r.text), 0);
  assert.equal(google.tokenCalls.length, 0);

  // A 403 is repeated once after a renewal (the library cannot tell a refused token from a refused request) and then shown as it was.
  google.apiFailure = { status: 403, message: "Rate Limit Exceeded" };
  const limited = await call("gmail_search", search("work"));
  assert.equal(limited.isError, true);
  assert.match(limited.text, /Rate Limit Exceeded/);
  assert.equal(commandCount(limited.text), 0);
  assert.equal(google.tokenCalls.length, 1, "one renewal, not a loop");
});

test("contacts and chat hand a sign-in problem up instead of listing it per source or per person", { timeout: 20_000 }, async (t) => {
  const A = "https://www.googleapis.com/auth/";
  const granted = `${A}contacts.readonly ${A}contacts.other.readonly ${A}chat.memberships`;
  const { call, file } = await scene(t, { work: tok("stale-work", null, fresh(), granted) });
  assertSignInAnswer(await call("contacts_search", { account: "work", query: "ann" }), "work", file);
  assertSignInAnswer(await call("chat_add_members", { account: "work", space: "spaces/AAA", emails: ["a@example.com", "b@example.com"] }), "work", file);
});

test("a media upload refused with 401 renews and saves the token, does not upload the file, and says to run it again", { timeout: 20_000 }, async (t) => {
  const { google, call, saved } = await scene(t, { work: tok("stale-work", "refresh-work", fresh()) });
  google.grants.set("refresh-work", "work");
  const upload = { account: "work", name: "a.txt", content_base64: Buffer.from("hello").toString("base64") };
  const first = await call("drive_upload", upload);
  assert.equal(first.isError, true);
  assert.match(first.text, /renewed/i);
  assert.match(first.text, /this file was not uploaded/i);
  assert.match(first.text, /again/i);
  assert.equal(commandCount(first.text), 0, "no sign-in step: the renewal worked");
  assert.equal(google.tokenCalls.length, 1);
  assert.equal(google.api.filter((c) => c.method === "POST").length, 1, "the stream was not sent twice");
  assert.match(saved().work.access_token, /^minted-work-/);
  const second = await call("drive_upload", upload);
  assert.equal(second.isError, false, second.text);
  assert.match(second.text, /file-1/);
  assert.equal(google.tokenCalls.length, 1);
});

test("a media upload with a refused renewal gets the sign-in answer", { timeout: 20_000 }, async (t) => {
  const { google, call, file } = await scene(t, { work: tok("stale-work", "refresh-work", fresh()) });
  google.refused.set("refresh-work", { error: "invalid_grant", error_description: "Token has been revoked." });
  const r = await call("drive_upload", { account: "work", name: "a.txt", content_base64: Buffer.from("hello").toString("base64") });
  assertSignInAnswer(r, "work", file);
});

test("the connector's encrypted store saves only the renewed account, under its lock", { timeout: 20_000 }, async (t) => {
  const { google, call } = await scene(t, {});
  const storeFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "mgm-reconnect-store-")), "store.enc");
  t.after(() => fs.rmSync(path.dirname(storeFile), { recursive: true, force: true }));
  const key = crypto.randomBytes(32).toString("base64");
  const store = EncryptedStore.open(storeFile, { MULTI_GOOGLE_STORE_KEY: key });
  const work = tok("old-work", "refresh-work", past());
  store.update((s) => {
    s.google = { clientId: "cid", clientSecret: "csecret", accounts: { work, home: tok("old-home", "refresh-home", past()) } };
    s.clients.c1 = { client_id: "c1", redirect_uris: [] };
  });
  setConfigBackend(storeBackend(store));
  google.refused.set("refresh-work", { error: "invalid_grant", error_description: "Token has been expired or revoked." });
  google.grants.set("refresh-home", "home");
  const [w, h] = await Promise.all([call("gmail_search", search("work")), call("gmail_search", search("home"))]);
  assert.equal(w.isError, true);
  assert.equal(h.isError, false, h.text);
  const reread = EncryptedStore.open(storeFile, { MULTI_GOOGLE_STORE_KEY: key }).data;
  assert.deepEqual(reread.google.accounts.work, work);
  assert.match(String(reread.google.accounts.home.access_token), /^minted-home-/);
  assert.ok(reread.clients.c1, "the connector's own state is kept");
  assert.equal(reread.google.clientId, "cid");
});

test("config.json is replaced whole: a transient rename error is retried, a hard one leaves the old file", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mgm-reconnect-save-"));
  const file = path.join(dir, "config.json");
  t.after(() => {
    mock.restoreAll();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  setConfigPath(file);
  const config = (n: string) => ({ clientId: n, clientSecret: "s", accounts: {} });
  saveConfig(config("one"));
  const real = fs.renameSync;
  let failures = 1;
  mock.method(fs, "renameSync", (from: string, to: string) => {
    if (failures-- > 0) throw Object.assign(new Error("EPERM: operation not permitted, rename"), { code: "EPERM" });
    return real(from, to);
  });
  saveConfig(config("two"));
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).clientId, "two", "EPERM was retried");
  mock.restoreAll();
  mock.method(fs, "renameSync", () => {
    throw Object.assign(new Error("EIO"), { code: "EIO" });
  });
  assert.throws(() => saveConfig(config("three")), /EIO/);
  mock.restoreAll();
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).clientId, "two", "a failed save leaves the old file");
  assert.deepEqual(fs.readdirSync(dir), ["config.json"], "no temporary file is left");
});

test("one decision says a sign-in is needed, and it does not swallow other errors", () => {
  const yes: unknown[] = [
    new Error("invalid_grant"),
    new Error(JSON.stringify({ error: "invalid_grant", error_subtype: "invalid_rapt" })),
    new Error("Token has been expired or revoked."),
    new Error("No refresh token is set."),
    Object.assign(new Error("Request had invalid authentication credentials."), { status: 401 }),
    Object.assign(new Error("x"), { response: { status: 401 } }),
    Object.assign(new Error("x"), { code: "401" }),
  ];
  const no: unknown[] = [
    new Error("Requested entity was not found."),
    Object.assign(new Error("Rate Limit Exceeded"), { status: 403 }),
    Object.assign(new Error("Backend Error"), { status: 500 }),
    Object.assign(new Error("invalid_client"), { status: 401 }),
    "boom",
    undefined,
  ];
  for (const e of yes) assert.equal(needsSignIn(e), true, String(e));
  for (const e of no) assert.equal(needsSignIn(e), false, String(e));
});

test("the sign-in command is right for the config in use and never carries a secret", () => {
  const cmd = (configPath: string, readOnly: boolean, account = "work") => reauthCommand(account, { configPath, readOnly });
  const home = 'cd "$env:USERPROFILE\\multi-google-mcp"; npm run add-account -- --account';
  assert.equal(cmd(DEFAULT_CONFIG_FILE, false), `${home} work`);
  assert.equal(cmd(READONLY_CONFIG_FILE, true), `${home} work --read-only`);
  assert.equal(cmd("/x/other.json", false), `${home} work --config '/x/other.json'`);
  assert.equal(cmd("/x/ro.json", true), `${home} work --read-only --config '/x/ro.json'`);
  assert.equal(cmd(DEFAULT_CONFIG_FILE, true), `${home} work --config '${DEFAULT_CONFIG_FILE}'`, "setup refuses --read-only against config.json");
  assert.equal(cmd(DEFAULT_CONFIG_FILE, false, "my work"), `${home} 'my work'`);
  assert.equal(cmd("/x/it's.json", false), `${home} work --config '/x/it''s.json'`);
  const message = signInMessage("work", { configPath: DEFAULT_CONFIG_FILE, readOnly: false });
  assert.ok(message.includes('account "work"') && message.includes("no restart is needed"), message);
  assert.equal(commandCount(message), 1);
  const scope = new ScopeError("work", ["https://www.googleapis.com/auth/chat.spaces"]).message;
  assert.doesNotMatch(scope, /then restart/);
  assert.match(scope, /Run this in PowerShell on the computer that runs the multi-google server/);
  assert.match(message, /Run this in PowerShell on the computer that runs the multi-google server/);
});

/** A config.json and an encrypted store, in a temp directory, for the sign-in that follows `setup`. */
function signInScene(t: TestContext, storeClientId: string | null) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mgm-reconnect-setup-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const configFile = path.join(dir, "config.json");
  const storeFile = path.join(dir, "store.enc");
  const key = crypto.randomBytes(32).toString("base64");
  const env = { MULTI_GOOGLE_STORE: storeFile, MULTI_GOOGLE_STORE_KEY: key, MULTI_GOOGLE_CONFIG: configFile };
  const signedIn = tok("new-access", "new-refresh", fresh());
  fs.writeFileSync(configFile, JSON.stringify({ clientId: "cid", clientSecret: "csecret", accounts: { work: signedIn, other: tok("o", "o", fresh()) } }));
  setConfigPath(configFile);
  const other = tok("store-other", "store-other-refresh", fresh());
  if (storeClientId !== null) {
    EncryptedStore.open(storeFile, env).update((s) => {
      s.google = { clientId: storeClientId, clientSecret: "store-secret", accounts: { work: tok("old", "old-refresh", past()), other } };
    });
  }
  const lines: string[] = [];
  return { env, storeFile, signedIn, other, lines, log: (l: string) => void lines.push(l), stored: () => EncryptedStore.open(storeFile, env).data.google };
}

test("after a sign-in the connector's store gets that account only, when it holds the same OAuth client", (t) => {
  const s = signInScene(t, "cid");
  finishSignIn("work", s.env, s.log);
  assert.deepEqual(s.stored().accounts.work, s.signedIn);
  assert.deepEqual(s.stored().accounts.other, s.other, "other accounts are left alone");
  assert.equal(s.stored().clientSecret, "store-secret", "the store's client is left alone");
  assert.equal(s.lines.length, 1);
  assert.match(s.lines[0], /work/);
  assert.doesNotMatch(s.lines.join("\n"), /new-refresh|new-access|csecret/);
});

test("a store with another OAuth client is not touched, and the step is named", (t) => {
  const s = signInScene(t, "another-client");
  finishSignIn("work", s.env, s.log);
  assert.equal(s.stored().accounts.work.access_token, "old");
  assert.match(s.lines.join("\n"), /different OAuth client/);
  assert.match(s.lines.join("\n"), /npm run store:migrate/);
});

test("a store that cannot be opened is reported with the same step", (t) => {
  const s = signInScene(t, "cid");
  finishSignIn("work", { ...s.env, MULTI_GOOGLE_STORE_KEY: crypto.randomBytes(32).toString("base64") }, s.log);
  assert.match(s.lines.join("\n"), /could not be opened/);
  assert.match(s.lines.join("\n"), /npm run store:migrate/);
  assert.equal(s.stored().accounts.work.access_token, "old");
});

test("with no store file nothing is said or created, and a read-only config never goes to the store, which is said", (t) => {
  const none = signInScene(t, null);
  finishSignIn("work", none.env, none.log);
  assert.deepEqual(none.lines, []);
  assert.equal(fs.existsSync(none.storeFile), false);

  const s = signInScene(t, "cid");
  fs.writeFileSync(path.join(path.dirname(s.storeFile), "config.json"), JSON.stringify({ clientId: "cid", clientSecret: "csecret", readOnly: true, accounts: { work: s.signedIn } }));
  finishSignIn("work", s.env, s.log);
  assert.match(s.lines.join("\n"), /is not read-only and this sign-in is, so "work" was not copied/);
  assert.equal(s.stored().accounts.work.access_token, "old");
});

test("a sign-in on some other config file leaves the connector's account of the same name alone", (t) => {
  const s = signInScene(t, "cid");
  finishSignIn("work", { ...s.env, MULTI_GOOGLE_CONFIG: undefined }, s.log);
  assert.equal(s.stored().accounts.work.access_token, "old");
  assert.deepEqual(s.lines, []);
});

test("a read-only sign-in reaches a read-only store, and a write sign-in does not", (t) => {
  const s = signInScene(t, "cid");
  EncryptedStore.open(s.storeFile, s.env).update((x) => void (x.google.readOnly = true));
  finishSignIn("work", s.env, s.log);
  assert.equal(s.stored().accounts.work.access_token, "old", "write scopes stay out of a read-only store");
  const config = JSON.parse(fs.readFileSync(s.env.MULTI_GOOGLE_CONFIG, "utf8"));
  fs.writeFileSync(s.env.MULTI_GOOGLE_CONFIG, JSON.stringify({ ...config, readOnly: true }));
  finishSignIn("work", s.env, s.log);
  assert.deepEqual(s.stored().accounts.work, s.signedIn);
});

test("the connector's sign-in command follows its store, not a local config file", { timeout: 20_000 }, async (t) => {
  for (const readOnly of [false, true]) {
    const { google, call } = await scene(t, {});
    const accounts = { work: tok("old-work", "refresh-work", past()) };
    setConfigBackend({ load: () => ({ clientId: "cid", clientSecret: "csecret", readOnly, accounts }), save: () => {} });
    google.refused.set("refresh-work", { error: "invalid_grant" });
    const r = await call("gmail_search", search("work"));
    assert.ok(r.text.trimEnd().endsWith(readOnly ? "--account work --read-only" : "--account work"), r.text);
  }
});

test("with no config.json, the sign-in command takes the OAuth client from the connector's store", { timeout: 60_000 }, (t) => {
  const s = signInScene(t, "cid");
  fs.rmSync(s.env.MULTI_GOOGLE_CONFIG);
  const r = spawnSync(process.execPath, ["--import", "tsx", "src/setup.ts", "--add-account", "--account", "work", "--dry-run"], { env: { ...process.env, ...s.env }, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /stopping before the browser sign-in/);
  assert.doesNotMatch(r.stdout + r.stderr, /store-secret/);
  assert.equal(fs.existsSync(s.env.MULTI_GOOGLE_CONFIG), false, "a dry run writes nothing");
  setConfigPath(s.env.MULTI_GOOGLE_CONFIG);
  assert.equal(takeClientFromStore(s.env), true);
  assert.equal(JSON.parse(fs.readFileSync(s.env.MULTI_GOOGLE_CONFIG, "utf8")).clientSecret, "store-secret");
});

test("two processes changing config.json at once keep both changes", { timeout: 60_000 }, async (t) => {
  const { file, saved } = await scene(t, { work: tok("old-work", "refresh-work", past()), home: tok("old-home", "refresh-home", past()) });
  let done: Promise<unknown> | undefined;
  updateConfig((config) => {
    const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e",
      `const { updateConfig } = await import(${JSON.stringify(pathToFileURL(path.resolve("src/config.ts")).href)}); updateConfig((c) => { c.accounts.work.access_token = "signed-in"; });`,
    ], { env: { ...process.env, MULTI_GOOGLE_CONFIG: file }, stdio: "inherit" });
    done = new Promise((r) => child.on("exit", r));
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2_000); // the other process has started and wants to write
    config.accounts.home.access_token = "renewed-home";
  });
  assert.equal(await done, 0);
  assert.equal(saved().work.access_token, "signed-in");
  assert.equal(saved().home.access_token, "renewed-home");
});
