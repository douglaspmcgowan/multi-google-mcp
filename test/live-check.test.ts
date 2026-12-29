/** live:check against the fake Google: what it reports, what it touches, and what it leaves behind. */
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { error, newFakeGoogle, type Seen } from "./fake-google.js";
import { runLiveCheck } from "./live-check.js";

async function run(t: TestContext, write: boolean, override?: (r: Seen) => unknown, prepare?: (g: ReturnType<typeof newFakeGoogle>) => void) {
  const toolset = process.env.MULTI_GOOGLE_TOOLSET;
  const google = newFakeGoogle();
  google.install({ work: { token: "tok-work" } });
  t.after(() => {
    google.restore();
    if (toolset === undefined) delete process.env.MULTI_GOOGLE_TOOLSET;
    else process.env.MULTI_GOOGLE_TOOLSET = toolset;
  });
  if (override) google.override(override);
  prepare?.(google);
  const lines: string[] = [];
  const code = await runLiveCheck(["--account", "work", ...(write ? ["--write"] : [])], (l) => void lines.push(l), { retryMs: 0 });
  return { google, lines, code, text: lines.join("\n") };
}

test("reads change nothing, and a personal account with no directory passes", async (t) => {
  const r = await run(t, false, (q) => (q.path.includes("DirectoryPeople") ? error(403, "Must be a G Suite domain user.") : undefined));
  assert.equal(r.code, 0, r.lines.filter((l) => l.startsWith("failed")).join("\n"));
  assert.match(r.text, /skipped\s+contacts_list_directory .*Workspace accounts only/);
  assert.match(r.text, /skipped\s+contacts_search_directory .*Workspace accounts only/);
  const posts = new Set(r.google.requests.filter((q) => q.method !== "GET" && q.path !== "/token").map((q) => `${q.method} ${q.path}`));
  assert.deepEqual([...posts].sort(), ["POST /calendar/v3/freeBusy", "POST /v1/spaces/-/messages:search"], "queries that are POSTs, nothing else");
});

test("a read Google refuses fails the check", async (t) => {
  const r = await run(t, false, (q) => (q.path.endsWith("/labels") ? error(403, "Insufficient Permission") : undefined));
  assert.equal(r.code, 1);
  assert.match(r.text, /failed\s+gmail_list_labels/);
});

test("--write names an item Google may have made when its answer was lost", async (t) => {
  const r = await run(t, true, (q) => (q.method === "POST" && q.path === "/calendar/v3/calendars" ? error(503, "Backend Error") : undefined));
  assert.equal(r.code, 1);
  assert.match(r.text, /may be left behind {2}calendar {2}\(the call failed; look for the title "multi-google live check /);
});

test("--write does not send you looking for an item Google refused to make", async (t) => {
  const r = await run(t, true, (q) => (q.method === "POST" && q.path === "/calendar/v3/calendars" ? error(403, "Forbidden") : undefined));
  assert.match(r.text, /failed\s+calendar_create_calendar /);
  assert.doesNotMatch(r.text, /may be left behind {2}calendar /);
});

test("Ctrl-C stops the writes and still removes what was made", async (t) => {
  const r = await run(t, true, (q) => {
    if (q.method === "POST" && q.path === "/calendar/v3/calendars") process.emit("SIGINT");
    return undefined;
  });
  assert.equal(r.code, 1);
  const writes = r.google.requests.filter((q) => q.method !== "GET").map((q) => `${q.method} ${q.path}`);
  assert.ok(writes.includes("DELETE /calendar/v3/calendars/cal-new"), "the calendar is removed");
  assert.ok(!writes.includes("POST /drive/v3/files"), "no later step ran");
  assert.equal(process.listenerCount("SIGINT"), 0);
});

test("what real Google refused on 2026-12-29 works: form item, Chat space, bold heading, a label Gmail is slow to drop", async (t) => {
  const r = await run(t, true, undefined, (g) => void (g.labelDeleteLag = 3));
  for (const op of ["forms_update_item", "forms_move_item", "chat_update_space", "docs_heading_link", "gmail_delete_label"]) {
    assert.match(r.text, new RegExp(`^ok +${op} `, "m"), r.lines.find((l) => l.includes(` ${op} `)));
  }
});
