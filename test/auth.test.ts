import assert from "node:assert/strict";
import test from "node:test";
import crypto from "node:crypto";
import { PassThrough } from "node:stream";
import { OAuth2Client } from "google-auth-library";
import {
  buildAuthUrl,
  createPkceSession,
  exchangeCallbackUrl,
  parseOAuthCallback,
  readSecretLine,
  routeAuthRequest,
  announceFlowStart,
  grantedShortNames,
  START_URL,
} from "../src/auth.js";
import { READ_ONLY_SCOPES, SCOPES } from "../src/config.js";

const client = new OAuth2Client("fake-client-id", "fake-secret", "http://localhost:3847/callback");

test("auth URL carries scopes, login_hint, offline access, forced consent, no include_granted_scopes", () => {
  const url = new URL(buildAuthUrl(client, { scopes: READ_ONLY_SCOPES, loginHint: "me@example.com" }));
  assert.equal(url.searchParams.get("login_hint"), "me@example.com");
  assert.equal(url.searchParams.get("access_type"), "offline");
  assert.equal(url.searchParams.get("prompt"), "consent");
  assert.equal(url.searchParams.has("include_granted_scopes"), false);
  assert.deepEqual(url.searchParams.get("scope")!.split(" "), READ_ONLY_SCOPES);
  const noHint = new URL(buildAuthUrl(client, { scopes: SCOPES }));
  assert.equal(noHint.searchParams.has("login_hint"), false);
});

test("GET /start redirects to the authorization URL only with --no-open", () => {
  const authUrl = buildAuthUrl(client, { scopes: READ_ONLY_SCOPES, loginHint: "me@example.com" });
  const r = routeAuthRequest("/start", authUrl, true)!;
  assert.equal(r.status, 302);
  assert.equal(r.headers!.Location, authUrl);
  const target = new URL(r.headers!.Location);
  assert.equal(target.searchParams.get("login_hint"), "me@example.com");
  assert.equal(target.searchParams.has("include_granted_scopes"), false);
  assert.equal(routeAuthRequest("/start", authUrl, false)!.status, 404);
  assert.equal(routeAuthRequest("/other", authUrl, true)!.status, 404);
  assert.equal(routeAuthRequest("/callback", authUrl, true), undefined);
});

test("with --no-open nothing prints the URL and the browser opener is never called", () => {
  const authUrl = buildAuthUrl(client, { scopes: READ_ONLY_SCOPES });
  const out: string[] = [];
  let opened = 0;
  announceFlowStart({ authUrl, noOpen: true, log: (l) => out.push(l), opener: () => { opened++; } });
  const text = out.join("\n");
  assert.equal(opened, 0);
  assert.ok(text.includes(START_URL));
  assert.ok(!text.includes("accounts.google.com"));
  assert.ok(!text.includes("client_id"));
  assert.ok(!text.includes(authUrl));
});

test("without --no-open the URL is printed and the opener is called", () => {
  const authUrl = buildAuthUrl(client, { scopes: SCOPES });
  const out: string[] = [];
  const opened: string[] = [];
  announceFlowStart({ authUrl, noOpen: false, log: (l) => out.push(l), opener: (u) => opened.push(u) });
  assert.ok(out.join("\n").includes(authUrl));
  assert.deepEqual(opened, [authUrl]);
});

test("granted scopes are reported by short name", () => {
  assert.deepEqual(
    grantedShortNames("https://www.googleapis.com/auth/drive.readonly openid"),
    ["drive.readonly", "openid"]
  );
  assert.deepEqual(grantedShortNames(undefined), []);
});

test("createPkceSession emits random state and S256 PKCE pair; buildAuthUrl carries them", () => {
  const a = createPkceSession();
  const b = createPkceSession();
  assert.notEqual(a.state, b.state);
  assert.notEqual(a.codeVerifier, b.codeVerifier);
  const expectedChallenge = crypto.createHash("sha256").update(a.codeVerifier).digest("base64url");
  assert.equal(a.codeChallenge, expectedChallenge);
  const url = new URL(buildAuthUrl(client, { scopes: READ_ONLY_SCOPES, state: a.state, codeChallenge: a.codeChallenge }));
  assert.equal(url.searchParams.get("state"), a.state);
  assert.equal(url.searchParams.get("code_challenge"), a.codeChallenge);
  assert.equal(url.searchParams.get("code_challenge_method"), "S256");
});

test("parseOAuthCallback accepts matching state and exact redirect URI, and refuses bad cases without leaking secrets", () => {
  const pkce = createPkceSession();
  const fakeCode = "4/made-up-secret-code-123";
  const good = `http://localhost:3847/callback?state=${encodeURIComponent(pkce.state)}&code=${encodeURIComponent(fakeCode)}&scope=email`;
  assert.equal(parseOAuthCallback(good, pkce.state), fakeCode);

  const wrongStateUrl = `http://localhost:3847/callback?state=wrong-state&code=${encodeURIComponent(fakeCode)}`;
  assert.throws(
    () => parseOAuthCallback(wrongStateUrl, pkce.state),
    (err: Error) => {
      assert.match(err.message, /state mismatch/i);
      assert.ok(!err.message.includes(fakeCode));
      assert.ok(!err.message.includes("wrong-state"));
      assert.ok(!err.message.includes(pkce.state));
      return true;
    }
  );

  const missingStateUrl = `http://localhost:3847/callback?code=${encodeURIComponent(fakeCode)}`;
  assert.throws(() => parseOAuthCallback(missingStateUrl, pkce.state), /state mismatch|missing state/i);

  const wrongOrigin = `http://evil.example/callback?state=${encodeURIComponent(pkce.state)}&code=${encodeURIComponent(fakeCode)}`;
  assert.throws(() => parseOAuthCallback(wrongOrigin, pkce.state), /does not match/i);

  const wrongPath = `http://localhost:3847/other?state=${encodeURIComponent(pkce.state)}&code=${encodeURIComponent(fakeCode)}`;
  assert.throws(() => parseOAuthCallback(wrongPath, pkce.state), /does not match/i);

  const noCode = `http://localhost:3847/callback?state=${encodeURIComponent(pkce.state)}`;
  assert.throws(() => parseOAuthCallback(noCode, pkce.state), /No authorization code/i);

  const oauthError = `http://localhost:3847/callback?state=${encodeURIComponent(pkce.state)}&error=access_denied`;
  assert.throws(() => parseOAuthCallback(oauthError, pkce.state), /OAuth error: access_denied/);

  const badError = `http://localhost:3847/callback?state=${encodeURIComponent(pkce.state)}&error=${encodeURIComponent(fakeCode)}`;
  assert.throws(
    () => parseOAuthCallback(badError, pkce.state),
    (err: Error) => {
      assert.match(err.message, /OAuth error: unknown/);
      assert.ok(!err.message.includes(fakeCode));
      return true;
    }
  );
});

test("exchangeCallbackUrl refuses wrong state before calling getToken, passes PKCE verifier, and redacts errors", async () => {
  const pkce = createPkceSession();
  const fakeCode = "4/made-up-code-xyz";
  let called = 0;
  const fakeClient = {
    getToken: async (opts: { code: string; codeVerifier?: string; redirect_uri?: string }) => {
      called++;
      assert.equal(opts.code, fakeCode);
      assert.equal(opts.codeVerifier, pkce.codeVerifier);
      assert.equal(opts.redirect_uri, "http://localhost:3847/callback");
      return { tokens: { access_token: "a", refresh_token: "r", token_type: "Bearer", expiry_date: 1, scope: "openid" } };
    },
  } as unknown as Pick<OAuth2Client, "getToken">;

  await assert.rejects(
    () =>
      exchangeCallbackUrl({
        client: fakeClient,
        callbackUrl: `http://localhost:3847/callback?state=bad&code=${encodeURIComponent(fakeCode)}`,
        expectedState: pkce.state,
        codeVerifier: pkce.codeVerifier,
      }),
    /state mismatch/i
  );
  assert.equal(called, 0, "wrong state must never call getToken");

  const tokens = await exchangeCallbackUrl({
    client: fakeClient,
    callbackUrl: `http://localhost:3847/callback?state=${encodeURIComponent(pkce.state)}&code=${encodeURIComponent(fakeCode)}`,
    expectedState: pkce.state,
    codeVerifier: pkce.codeVerifier,
  });
  assert.equal(tokens.scope, "openid");
  assert.equal(called, 1);

  const failingClient = {
    getToken: async () => {
      throw new Error(`invalid_grant for ${fakeCode} and ${pkce.codeVerifier}`);
    },
  } as unknown as Pick<OAuth2Client, "getToken">;
  await assert.rejects(
    () =>
      exchangeCallbackUrl({
        client: failingClient,
        callbackUrl: `http://localhost:3847/callback?state=${encodeURIComponent(pkce.state)}&code=${encodeURIComponent(fakeCode)}`,
        expectedState: pkce.state,
        codeVerifier: pkce.codeVerifier,
      }),
    (err: Error) => {
      assert.ok(!err.message.includes(fakeCode));
      assert.ok(!err.message.includes(pkce.codeVerifier));
      assert.match(err.message, /\[redacted\]/);
      return true;
    }
  );
});

test("readSecretLine reads piped input without echoing it and supports abort", async () => {
  const input = new PassThrough();
  let written = "";
  const output = { write: (s: string) => { written += s; } };
  const secret = "http://localhost:3847/callback?state=s&code=secret-value";
  const pending = readSecretLine({ prompt: "Paste: ", input, output });
  input.write(secret + "\n");
  assert.equal(await pending, secret);
  assert.equal(written, "Paste: ");
  assert.ok(!written.includes("secret-value"));

  const ttyInput = new PassThrough() as PassThrough & { isTTY: boolean; setRawMode: (m: boolean) => void };
  const modes: boolean[] = [];
  ttyInput.isTTY = true;
  ttyInput.setRawMode = (m) => { modes.push(m); };
  let ttyWritten = "";
  const ttyOutput = { write: (s: string) => { ttyWritten += s; } };
  const ttyPending = readSecretLine({ prompt: "Paste: ", input: ttyInput, output: ttyOutput });
  ttyInput.write(`\x1b[200~${secret}\x1b[201~\r`);
  assert.equal(await ttyPending, secret);
  assert.deepEqual(modes, [true, false]);
  assert.equal(ttyWritten, "Paste: \n");
  assert.ok(!ttyWritten.includes("secret-value"));

  const ac = new AbortController();
  const abortInput = new PassThrough();
  const abortPending = readSecretLine({ prompt: "Paste: ", input: abortInput, output: { write: () => {} }, signal: ac.signal });
  ac.abort(new Error("OAuth flow timed out"));
  await assert.rejects(() => abortPending, /timed out/);
});
