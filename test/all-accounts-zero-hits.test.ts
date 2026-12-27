// `call --all-accounts` with no hits: every configured account keeps its line. Google is mocked
// at OAuth2Client.request, as in output-shapes.test.ts; here every search answers with no messages.
import { test, before, after, mock } from "node:test";
import assert from "node:assert/strict";
import { OAuth2Client } from "google-auth-library";
import { setConfigBackend } from "../src/config.js";
import { runCall } from "../src/cli-call.js";

const A = "https://www.googleapis.com/auth/";
const scope = ["gmail.modify"].map((s) => A + s).join(" ");
const tokens = { access_token: "fake", refresh_token: "fake", token_type: "Bearer", expiry_date: Date.now() + 3600_000, scope };

before(() => {
  setConfigBackend({ load: () => ({ clientId: "id", clientSecret: "s", accounts: { one: tokens, two: tokens } }), save: () => {} });
  mock.method(OAuth2Client.prototype, "request", async (opts: any) => {
    const url = new URL(String(opts.url));
    if (url.pathname.endsWith("/messages")) return { data: { resultSizeEstimate: 0 }, status: 200, headers: {} };
    throw new Error(`unmocked ${url.pathname}`);
  });
});
after(() => {
  mock.restoreAll();
  setConfigBackend(undefined);
});

test("call --all-accounts keeps a line for each account with zero hits", async () => {
  const r = await runCall(["gmail_search", "--all-accounts", "--fields", "id,subject", '{"query":"q"}']);
  assert.deepEqual(r, { code: 0, text: "account\tid\tsubject\none\t(no hits)\ntwo\t(no hits)" });
});
