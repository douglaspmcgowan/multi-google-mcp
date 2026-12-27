// Each tool's `output` lines are compared with what its real handler returns. Google is mocked at
// the one point every API client goes through, OAuth2Client.request.
import { test, before, after, mock } from "node:test";
import assert from "node:assert/strict";
import { OAuth2Client } from "google-auth-library";
import { setConfigBackend } from "../src/config.js";
import { allTools } from "../src/server.js";
import { runCall } from "../src/cli-call.js";

const A = "https://www.googleapis.com/auth/";
const scope = ["gmail.modify", "drive", "documents", "spreadsheets", "calendar"].map((s) => A + s).join(" ");
const tokens = { access_token: "fake", refresh_token: "fake", token_type: "Bearer", expiry_date: Date.now() + 3600_000, scope };

let full = true;
const only = <T extends object>(required: T, optional: object) => (full ? { ...required, ...optional } : required);
const b64 = (s: string) => Buffer.from(s).toString("base64url");
const user = { displayName: "A", emailAddress: "a@b.c" };

function google(url: URL): unknown {
  const path = url.pathname;
  if (path.endsWith("/messages")) return { messages: [{ id: "m1", threadId: "t1" }] };
  if (path.endsWith("/messages/m1")) {
    const headers = ["From", "To", "Subject", "Date"].map((name) => ({ name, value: `${name}\tvalue` }));
    const attachment = { filename: "a.pdf", mimeType: "application/pdf", body: { attachmentId: "x", size: 3 } };
    return only(
      { id: "m1", payload: { headers, parts: full ? [{ mimeType: "text/plain", body: { data: b64("hi") } }, attachment] : [] } },
      { threadId: "t1", snippet: "hi", labelIds: ["INBOX"] }
    );
  }
  if (path.endsWith("/drive/v3/files")) {
    const q = url.searchParams.get("q") ?? "";
    if (q.includes("mimeType =")) return { files: [] };
    const file = only(
      { id: "f1", name: "n", mimeType: "text/plain" },
      { description: "d", createdTime: "2026-01-01", modifiedTime: "2026-01-02", size: "3", starred: false, webViewLink: "l", parents: ["p"], owners: [user], lastModifyingUser: user }
    );
    // Drive returns only the fields asked for.
    const asked = url.searchParams.get("fields") ?? "";
    return { files: [Object.fromEntries(Object.entries(file).filter(([k]) => new RegExp(`[(,]${k}\\b`).test(asked)))] };
  }
  if (path.endsWith("/events")) {
    const when = { dateTime: "2026-01-01T00:00:00Z" };
    return { items: [only({ id: "e1" }, { summary: "s", start: when, end: when, location: "l", description: "d", status: "confirmed", organizer: { email: "a@b.c" }, attendees: [{ email: "a@b.c", responseStatus: "accepted" }] })] };
  }
  if (path.endsWith("/calendarList")) return { items: [{ id: "c1", summary: "s", accessRole: "owner" }] };
  if (path.includes("/documents/")) return { body: { content: [{ paragraph: { elements: [{ textRun: { content: "hi\n" } }] } }] } };
  if (path.includes("/values/")) return only({ range: "A1:B1", majorDimension: "ROWS" }, { values: [["a", "b"]] });
  throw new Error(`unmocked ${path}`);
}

before(() => {
  setConfigBackend({ load: () => ({ clientId: "id", clientSecret: "s", accounts: { one: tokens, two: tokens } }), save: () => {} });
  mock.method(OAuth2Client.prototype, "request", async (opts: any) => {
    const url = new URL(String(opts.url));
    for (const [k, v] of Object.entries(opts.params ?? {})) url.searchParams.set(k, String(v));
    return { data: google(url), status: 200, headers: {} };
  });
});
after(() => {
  mock.restoreAll();
  setConfigBackend(undefined);
});

const args: Record<string, object> = {
  gmail_search: { account: "one", query: "q" },
  gmail_search_all: { query: "q" },
  gmail_read: { account: "one", message_id: "m1" },
  drive_search: { account: "one", query: "q" },
  drive_list_folder: { account: "one", folder_id: "root" },
  drive_list_recent: { account: "one", folder_id: "root", since: "2026-01-01" },
  calendar_list_events: { account: "one" },
  calendar_list_calendars: { account: "one" },
  docs_read_markdown: { account: "one", document_id: "d" },
  sheets_read_range: { account: "one", spreadsheet_id: "s", range: "A1:B1" },
};

/** Every "path: type" in a JSON value. */
function leaves(value: unknown, path: string, out: Set<string>): Set<string> {
  if (Array.isArray(value)) value.forEach((v) => leaves(v, `${path}[]`, out));
  else if (value && typeof value === "object") {
    for (const [k, v] of Object.entries(value)) leaves(v, path && `${path}.${k}`.replace(/^\./, "") || k, out);
  } else out.add(`${path}: ${value === null ? "null" : typeof value}`);
  return out;
}

test("the common read operations all describe their answer", () => {
  assert.deepEqual(allTools.filter((t) => t.output).map((t) => t.name).sort(), Object.keys(args).sort());
});

for (const [name, input] of Object.entries(args)) {
  test(`${name} returns what its output shape says`, async () => {
    const tool = allTools.find((t) => t.name === name)!;
    const lines = tool.output!.filter((l) => !l.startsWith("("));
    const shape = new Map(lines.map((l) => [l.split(": ")[0].replace(/\?/g, ""), { line: l, types: l.split(": ")[1].split("|") }]));
    for (full of [true, false]) {
      const result = await tool.handler(input);
      assert.ok(!result.isError);
      const text = (result.content[0] as { text: string }).text;
      if (tool.output!.length !== lines.length && lines.length === 0) {
        assert.throws(() => JSON.parse(text));
        continue;
      }
      let data = JSON.parse(text);
      if (name === "gmail_search_all") data = { "{account}": data.one };
      const got = new Set<string>();
      for (const leaf of leaves(data, "", new Set())) {
        const [path, type] = leaf.replace(/^\[\]/, "[]").split(": ");
        assert.ok(shape.get(path)?.types.includes(type), `${leaf} is not in the shape`);
        got.add(path);
      }
      for (const [path, { line }] of shape) {
        // "?" marks what may be absent; everything is present in the full response, bar a failed account's error.
        const optional = line.split(": ")[0].includes("?");
        if ((full && !line.startsWith("{account}.error")) || !optional) assert.ok(got.has(path), `${line} was not returned`);
      }
    }
    full = true;
  });
}

test("call <operation> prints the answer's fields", async () => {
  const r = await runCall(["gmail_search"]);
  assert.match(r.text, /\nAnswer:\n\[\]\.id: string\n/);
});

test("call --all-accounts --fields gives one row per hit", async () => {
  const r = await runCall(["gmail_search", "--all-accounts", "--fields", "id,subject", '{"query":"q"}']);
  assert.deepEqual(r, { code: 0, text: "account\tid\tsubject\none\tm1\tSubject value\ntwo\tm1\tSubject value" });
  const events = await runCall(["calendar_list_events", "--all-accounts", "--fields", "attendees.email", "{}"]);
  assert.equal(events.text.split("\n")[1], 'one\t["a@b.c"]');
  const files = await runCall(["drive_list_folder", "--fields", "name", '{"account":"one","folder_id":"root"}']);
  assert.equal(files.text, "name\nn");
});

test("call row mode rejects bad input and still refuses send, share and delete", async () => {
  assert.equal((await runCall(["gmail_search", "--fields", "nope", '{"account":"one","query":"q"}'])).code, 2);
  assert.equal((await runCall(["gmail_search", "--all-accounts", '{"account":"one","query":"q"}'])).code, 2);
  assert.equal((await runCall(["gmail_read", "--all-accounts", '{"message_id":"m1"}'])).code, 2);
  assert.equal((await runCall(["gmail_search", "--all-accounts", "{}"])).code, 1);
  for (const argv of [["gmail_send", "--all-accounts", "{}"], ["--fields", "id", "drive_trash", "{}"]]) {
    const r = await runCall(argv);
    assert.equal(r.code, 1);
    assert.match(r.text, /google_send_share_delete/);
  }
});
