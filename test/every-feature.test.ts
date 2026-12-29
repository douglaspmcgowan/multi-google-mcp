/**
 * Every operation, run through the compact tools against a fake Google (test/fake-google.ts). The real
 * Google libraries build each request, so the address, the query, the sign-in header and the body are
 * what Google would receive. An operation with no row, a row with no operation, or one request that is
 * missing, extra or wrong fails the test and names the operation.
 * FEATURE_TABLE=<file> writes a markdown table of what each operation sent and answered.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { requestTimeouts } from "../src/auth.js";
import { RUN_TOOLS } from "../src/compact.js";
import { INLINE_MAX_BYTES } from "../src/tools/types.js";
import { configureDriveDownloadLinks } from "../src/tools/drive-transfer.js";
import { accountsTool, allTools, createMcpServer } from "../src/server.js";
import { driveFile, error, gmailMessage, hang, newFakeGoogle, parseMime, Reply, SHEET_VALUES, ZIP_ENTRIES, type Seen } from "./fake-google.js";

const operations = [...allTools, accountsTool(true)];

const TOKENS = { work: "tok-work", home: "tok-home" };
const fake = newFakeGoogle();

interface Answer {
  text: string;
  json: any;
  content: any[];
  isError: boolean;
}
type Check = { q?: Record<string, string | string[] | undefined>; body?: unknown; fn?: (r: Seen) => void };
type Req = string | [string, Check];
interface Row {
  args: Record<string, unknown>;
  reqs: Req[];
  answer?: (a: Answer) => void;
  /** The accounts whose tokens the requests must carry (default: the account argument). */
  accounts?: string[];
}
/** One row per way of calling an operation; most have one. */
const rows: Record<string, Row[]> = {};
const row = (name: string, args: Record<string, unknown>, reqs: Req[], answer?: Row["answer"], more: Partial<Row> = {}) => {
  (rows[name] ??= []).push({ args, reqs, answer, ...more });
};

/** Every key and value in `want` is in `got`; arrays match in length and order. */
function subset(got: unknown, want: unknown, at: string): void {
  if (want !== null && typeof want === "object") {
    assert.ok(got !== null && typeof got === "object", `${at}: expected an object or array, got ${JSON.stringify(got)}`);
    if (Array.isArray(want)) {
      assert.ok(Array.isArray(got) && got.length === want.length, `${at}: expected ${JSON.stringify(want)}, got ${JSON.stringify(got)}`);
      want.forEach((w, i) => subset((got as unknown[])[i], w, `${at}[${i}]`));
    } else {
      for (const [k, w] of Object.entries(want)) {
        if (w === undefined) assert.ok(!(k in (got as object)), `${at}.${k} should be absent`);
        else subset((got as Record<string, unknown>)[k], w, `${at}.${k}`);
      }
    }
    return;
  }
  assert.equal(got, want, `${at}: expected ${JSON.stringify(want)}, got ${JSON.stringify(got)}`);
}

function checkRequest(r: Seen, check: Check): void {
  for (const [k, want] of Object.entries(check.q ?? {})) {
    const got = r.query[k];
    if (want === undefined) assert.equal(got, undefined, `query ${k} should be absent, got ${JSON.stringify(got)}`);
    else {
      const w = JSON.stringify(Array.isArray(want) ? want : [want]);
      if (JSON.stringify(got) !== w) throw new Error(`query ${k}: expected ${w}, got ${JSON.stringify(got)}`);
    }
  }
  if (check.body !== undefined) subset(r.body, check.body, "body");
  check.fn?.(r);
}

const line = (r: Seen) => `${r.method} ${r.path}`;
/** Reads that are POSTs, because the API takes the query in a body. */
const READ_POSTS = new Set(["POST /calendar/v3/freeBusy", "POST /v1/spaces/-/messages:search"]);
/** Slide thumbnails are fetched from a signed address that needs no token. */
const PUBLIC_HOST = "lh3.googleusercontent.com";

function compare(name: string, access: string, seen: Seen[], row: Row): void {
  const want = row.reqs.map((r): [string, Check] => (typeof r === "string" ? [r, {}] : r));
  const used = new Set<number>();
  const missing: string[] = [];
  for (const [key, check] of want) {
    const i = seen.findIndex((r, ix) => !used.has(ix) && line(r) === key);
    if (i < 0) {
      missing.push(key);
      continue;
    }
    used.add(i);
    try {
      checkRequest(seen[i], check);
    } catch (e) {
      throw new Error(`${name}: ${key}: ${(e as Error).message}`);
    }
  }
  const extra = seen.filter((_, i) => !used.has(i)).map(line);
  if (missing.length || extra.length) throw new Error(`${name}: missing ${JSON.stringify(missing)}, unexpected ${JSON.stringify(extra)}; sent ${JSON.stringify(seen.map(line))}`);
  const tokens = new Set((row.accounts ?? [String(row.args.account ?? "work")]).map((a) => TOKENS[a as keyof typeof TOKENS]));
  for (const r of seen) {
    if (r.host === PUBLIC_HOST) assert.equal(r.token, "", `${name}: ${line(r)} sent a sign-in token to a public download address`);
    else assert.ok(tokens.has(r.token), `${name}: ${line(r)} carried the token of another account or none`);
  }
  if (access === "read") {
    for (const r of seen) assert.ok(r.method === "GET" || READ_POSTS.has(line(r)), `${name} is a read but sent ${line(r)}`);
  }
}

async function connect(remote = true) {
  const server = createMcpServer(remote ? { remote: { audit: () => {} } } : {});
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "every-feature", version: "1" });
  await Promise.all([server.connect(a), client.connect(b)]);
  return async (tool: string, operation: string, args: Record<string, unknown>): Promise<Answer> => {
    const r = (await client.callTool({ name: tool, arguments: { operation, arguments: args } })) as any;
    const text = String(r.content?.[0]?.text ?? "");
    let parsed: any;
    return {
      text,
      content: r.content ?? [],
      isError: !!r.isError,
      get json() {
        return (parsed ??= JSON.parse(text));
      },
    };
  };
}

const saved = { ...process.env };
delete process.env.MULTI_GOOGLE_TOOLSET;
delete process.env.MULTI_GOOGLE_READ_ONLY;
fake.install({ work: { token: TOKENS.work }, home: { token: TOKENS.home } });
configureDriveDownloadLinks("https://mcp.example.test");
const call = await connect();
const callLocal = await connect(false);
process.env = saved;
test.after(() => fake.restore());
test.afterEach(() => assert.deepEqual(fake.unrouted.splice(0).map((r) => `${r.method} ${r.host}${r.path}`), [], "requests fake Google has no answer for"));

const W = "work";
const b64 = (s: string) => Buffer.from(s).toString("base64");
const names = (xs: any[], key = "id") => xs.map((x) => x[key]);
const GM = "/gmail/v1/users/me";

// Gmail
const mime = (r: Seen) => parseMime(r.body.raw);
const sendBody = (to: string, extra: Record<string, unknown> = {}) => ({ to, subject: "Quarterly plan", body: "See attached.", ...extra });
row("gmail_list_labels", {}, [`GET ${GM}/labels`], (a) => assert.deepEqual(names(a.json), ["INBOX", "UNREAD", "Label_1"]));
row("gmail_search", { query: "from:alice", max_results: 2 }, [[`GET ${GM}/messages`, { q: { q: "from:alice", maxResults: "2" } }], [`GET ${GM}/messages/m1`, { q: { format: "metadata" } }], `GET ${GM}/messages/m2`], (a) => {
  assert.deepEqual(names(a.json), ["m1", "m2"]);
  assert.equal(a.json[0].thread_id, "t1");
  assert.equal(a.json[0].subject, "Subject of m1");
});
row("gmail_search_all", { query: "from:alice" }, [[`GET ${GM}/messages`, { q: { q: "from:alice" } }], `GET ${GM}/messages`, `GET ${GM}/messages/m1`, `GET ${GM}/messages/m2`, `GET ${GM}/messages/m1`, `GET ${GM}/messages/m2`], (a) => {
  assert.deepEqual(Object.keys(a.json).sort(), ["home", "work"]);
  assert.deepEqual(names(a.json.home.results), ["m1", "m2"]);
}, { accounts: ["work", "home"] });
row("gmail_read", { message_id: "m-att" }, [[`GET ${GM}/messages/m-att`, { q: { format: "full" } }]], (a) => {
  assert.equal(a.json.body, "Hello from m-att");
  assert.equal(a.json.attachments[0].attachmentId, "att1");
});
row("gmail_read_thread", { thread_id: "t1" }, [[`GET ${GM}/threads/t1`, { q: { format: "full" } }]], (a) => assert.deepEqual(names(a.json), ["m1", "m2"]));
row("gmail_list_attachments", { message_id: "m-att" }, [`GET ${GM}/messages/m-att`], (a) => assert.deepEqual(a.json, [{ filename: "report.pdf", mimeType: "application/pdf", size: 11, attachmentId: "att1" }]));
row("gmail_download_attachment", { message_id: "m-att", attachment_id: "att1" }, [`GET ${GM}/messages/m-att`, `GET ${GM}/messages/m-att/attachments/att1`], (a) => {
  assert.equal(a.json.name, "report.pdf");
  assert.equal(a.content[1].resource.blob, b64("%PDF-1.4 abc"));
});
row("gmail_send", sendBody("bob@example.com", { cc: "cc@example.com", bcc: "bcc@example.com" }), [[`POST ${GM}/messages/send`, { fn: (r) => {
  const m = mime(r);
  assert.deepEqual([m.headers.to, m.headers.cc, m.headers.bcc, m.headers.subject, m.text], ["bob@example.com", "cc@example.com", "bcc@example.com", "Quarterly plan", "See attached."]);
} }]], (a) => assert.match(a.text, /sent-1/));
row("gmail_draft", sendBody("bob@example.com", { attachments: [{ filename: "n.txt", content_base64: b64("note"), mime_type: "text/plain" }] }), [[`POST ${GM}/drafts`, { fn: (r) => {
  const m = parseMime(r.body.message.raw);
  assert.equal(m.headers.to, "bob@example.com");
  assert.deepEqual(m.attachments.map((x) => [x.filename, x.data.toString()]), [["n.txt", "note"]]);
} }]], (a) => assert.match(a.text, /d-new/));
row("gmail_list_drafts", { max_results: 2 }, [[`GET ${GM}/drafts`, { q: { maxResults: "2" } }], [`GET ${GM}/drafts/d1`, { q: { format: "metadata" } }], `GET ${GM}/drafts/d2`], (a) => assert.deepEqual(names(a.json, "draft_id"), ["d1", "d2"]));
row("gmail_update_draft", { draft_id: "d1", ...sendBody("bob@example.com", { reply_to_message_id: "m1" }) }, [`GET ${GM}/messages/m1`, [`PUT ${GM}/drafts/d1`, { body: { id: "d1", message: { threadId: "t1" } } }]], (a) => assert.match(a.text, /d1/));
row("gmail_delete_draft", { draft_id: "d1" }, [`DELETE ${GM}/drafts/d1`], (a) => assert.match(a.text, /d1 deleted/));
row("gmail_send_draft", { draft_id: "d1" }, [[`POST ${GM}/drafts/send`, { body: { id: "d1" } }]], (a) => assert.equal(a.json.message_id, "m-sent"));
row("gmail_modify_labels", { message_ids: ["m1", "m2"], add_labels: ["projects"], remove_labels: ["UNREAD"] }, [`GET ${GM}/labels`, `GET ${GM}/labels`, [`POST ${GM}/messages/batchModify`, { body: { ids: ["m1", "m2"], addLabelIds: ["Label_1"], removeLabelIds: ["UNREAD"] } }]], (a) => assert.equal(a.json.count, 2));
row("gmail_archive", { thread_id: "t1" }, [`GET ${GM}/labels`, [`POST ${GM}/threads/t1/modify`, { body: { addLabelIds: [], removeLabelIds: ["INBOX"] } }]], (a) => assert.equal(a.json.thread_id, "t1"));
row("gmail_mark_read", { message_ids: ["m1"] }, [`GET ${GM}/labels`, [`POST ${GM}/messages/batchModify`, { body: { ids: ["m1"], removeLabelIds: ["UNREAD"] } }]], (a) => assert.equal(a.json.modified, "messages"));
row("gmail_trash", { message_ids: ["m1"], thread_ids: ["t1"] }, [`POST ${GM}/messages/m1/trash`, `POST ${GM}/threads/t1/trash`], (a) => assert.deepEqual(a.json, { trashed: { messages: 1, threads: 1 } }));
row("gmail_untrash", { message_ids: ["m1"], thread_ids: ["t1"] }, [`POST ${GM}/messages/m1/untrash`, `POST ${GM}/threads/t1/untrash`], (a) => assert.deepEqual(a.json, { untrashed: { messages: 1, threads: 1 } }));
row("gmail_create_label", { name: "Projects/Alpha" }, [[`POST ${GM}/labels`, { body: { name: "Projects/Alpha" } }]], (a) => assert.equal(a.json.id, "Label_9"));
row("gmail_update_label", { label: "Label_1", name: "Renamed" }, [`GET ${GM}/labels`, [`PATCH ${GM}/labels/Label_1`, { body: { name: "Renamed" } }]], (a) => assert.equal(a.json.name, "Renamed"));
row("gmail_delete_label", { label: "Label_1" }, [`GET ${GM}/labels`, `DELETE ${GM}/labels/Label_1`], (a) => assert.deepEqual(a.json, { deleted_label: "Label_1" }));
row("gmail_list_filters", {}, [`GET ${GM}/settings/filters`], (a) => assert.equal(a.json[0].id, "f1"));
row("gmail_create_filter", { from: "boss@example.com", add_labels: ["Label_1"], archive: true }, [`GET ${GM}/labels`, [`POST ${GM}/settings/filters`, { body: { criteria: { from: "boss@example.com" }, action: { addLabelIds: ["Label_1"], removeLabelIds: ["INBOX"] } } }]], (a) => assert.equal(a.json.id, "f9"));
row("gmail_delete_filter", { filter_id: "f1" }, [`DELETE ${GM}/settings/filters/f1`], (a) => assert.deepEqual(a.json, { deleted_filter: "f1" }));
row("gmail_get_vacation", {}, [`GET ${GM}/settings/vacation`], (a) => assert.equal(a.json.responseSubject, "Away"));
row("gmail_set_vacation", { enabled: true, subject: "Away", body_text: "Back Monday" }, [[`PUT ${GM}/settings/vacation`, { body: { enableAutoReply: true, responseSubject: "Away", responseBodyPlainText: "Back Monday" } }]], (a) => assert.equal(a.json.enableAutoReply, true));
row("gmail_list_send_as", {}, [`GET ${GM}/settings/sendAs`], (a) => assert.equal(a.json[0].sendAsEmail, "me@example.com"));
row("gmail_update_signature", { send_as_email: "me@example.com", signature: "<b>Me</b>" }, [[`PATCH ${GM}/settings/sendAs/me@example.com`, { body: { signature: "<b>Me</b>" } }]], (a) => assert.equal(a.json.signature, "<b>Me</b>"));
row("gmail_get_profile", {}, [`GET ${GM}/profile`], (a) => assert.equal(a.json.emailAddress, "me@example.com"));
row("gmail_list_history", { start_history_id: "9000", max_results: 5 }, [[`GET ${GM}/history`, { q: { startHistoryId: "9000", maxResults: "5" } }]], (a) => assert.equal(a.json.historyId, "9003"));
row("gmail_list_forwarding_addresses", {}, [`GET ${GM}/settings/forwardingAddresses`], (a) => assert.equal(a.json.forwardingAddresses[0].forwardingEmail, "fwd@example.com"));
row("gmail_get_forwarding_address", { forwarding_email: "fwd@example.com" }, [`GET ${GM}/settings/forwardingAddresses/fwd@example.com`], (a) => assert.equal(a.json.verificationStatus, "accepted"));
row("gmail_get_auto_forwarding", {}, [`GET ${GM}/settings/autoForwarding`], (a) => assert.equal(a.json.enabled, false));
row("gmail_get_imap", {}, [`GET ${GM}/settings/imap`], (a) => assert.equal(a.json.enabled, true));
row("gmail_update_imap", { enabled: false }, [`GET ${GM}/settings/imap`, [`PUT ${GM}/settings/imap`, { body: { enabled: false, autoExpunge: true, expungeBehavior: "archive" } }]], (a) => assert.equal(a.json.enabled, false));
row("gmail_get_pop", {}, [`GET ${GM}/settings/pop`], (a) => assert.equal(a.json.accessWindow, "disabled"));
row("gmail_update_pop", { disposition: "archive" }, [`GET ${GM}/settings/pop`, [`PUT ${GM}/settings/pop`, { body: { accessWindow: "disabled", disposition: "archive" } }]], (a) => assert.equal(a.json.disposition, "archive"));
row("gmail_get_language", {}, [`GET ${GM}/settings/language`], (a) => assert.equal(a.json.displayLanguage, "en"));
row("gmail_update_language", { display_language: "en-GB" }, [[`PUT ${GM}/settings/language`, { body: { displayLanguage: "en-GB" } }]], (a) => assert.equal(a.json.displayLanguage, "en-GB"));

// Calendar
const CAL = "/calendar/v3";
const GUEST = "guest@example.com";
row("calendar_freebusy", { time_min: "2026-10-06T16:00:00Z", time_max: "2026-10-06T22:00:00Z", min_minutes: 60 }, [[`POST ${CAL}/freeBusy`, { body: { timeMin: "2026-10-06T16:00:00Z", timeMax: "2026-10-06T22:00:00Z", items: [{ id: "primary" }] } }], `POST ${CAL}/freeBusy`], (a) => {
  assert.deepEqual(a.json.accounts.work.busy, [{ start: "2026-10-06T17:00:00.000Z", end: "2026-10-06T18:00:00.000Z" }]);
  assert.deepEqual(a.json.accounts.home.busy, [{ start: "2026-10-06T20:00:00.000Z", end: "2026-10-06T21:00:00.000Z" }]);
  assert.deepEqual(a.json.free_windows.map((w: any) => w.minutes), [60, 120, 60]);
}, { accounts: ["work", "home"] });
row("calendar_list_events", { max_results: 3, time_min: "2026-10-01T00:00:00Z", q: "standup" }, [[`GET ${CAL}/calendars/primary/events`, { q: { maxResults: "3", timeMin: "2026-10-01T00:00:00Z", q: "standup", singleEvents: "true", orderBy: "startTime" } }], ], (a) => assert.deepEqual(names(a.json), ["primary-e1", "primary-e2"]));
row("calendar_create_event", { summary: "Planning", start: "2026-10-06T10:00:00-07:00", end: "2026-10-06T11:00:00-07:00", attendees: [GUEST], send_updates: "all", add_meet: true }, [[`POST ${CAL}/calendars/primary/events`, { q: { sendUpdates: "all", conferenceDataVersion: "1" }, body: { summary: "Planning", attendees: [{ email: GUEST }], start: { dateTime: "2026-10-06T10:00:00-07:00" }, conferenceData: { createRequest: { conferenceSolutionKey: { type: "hangoutsMeet" } } } } }]], (a) => assert.equal(a.json.id, "ev-new"));
row("calendar_update_event", { event_id: "ev1", summary: "Renamed", send_updates: "all" }, [[`PATCH ${CAL}/calendars/primary/events/ev1`, { q: { sendUpdates: "all" }, body: { summary: "Renamed" } }]], (a) => assert.equal(a.json.summary, "Renamed"));
row("calendar_rsvp", { event_id: "ev1", response: "accepted" }, [`GET ${CAL}/calendars/primary/events/ev1`, [`PATCH ${CAL}/calendars/primary/events/ev1`, { q: { sendUpdates: "none" }, body: { attendees: [{ email: "me@example.com", responseStatus: "accepted" }, { email: GUEST }] } }]], (a) => assert.match(a.text, /RSVP recorded/));
row("calendar_delete_event", { event_id: "ev1" }, [`DELETE ${CAL}/calendars/primary/events/ev1`], (a) => assert.equal(a.text, "Event deleted."));
row("calendar_list_calendars", {}, [`GET ${CAL}/users/me/calendarList`], (a) => assert.deepEqual(names(a.json), ["me@example.com", "team@group.calendar.google.com"]));
row("calendar_get_event", { event_id: "ev1" }, [`GET ${CAL}/calendars/primary/events/ev1`], (a) => assert.equal(a.json.id, "ev1"));
row("calendar_search_events", { q: "lunch", all_calendars: true }, [`GET ${CAL}/users/me/calendarList`, [`GET ${CAL}/calendars/me@example.com/events`, { q: { q: "lunch" } }], [`GET ${CAL}/calendars/team@group.calendar.google.com/events`, { q: { q: "lunch" } }]], (a) => assert.equal(a.json.length, 4));
row("calendar_list_instances", { event_id: "ev1" }, [`GET ${CAL}/calendars/primary/events/ev1/instances`], (a) => assert.equal(a.json[0].recurring_event_id, "ev1"));
row("calendar_quick_add", { text: "Lunch tomorrow 1pm" }, [[`POST ${CAL}/calendars/primary/events/quickAdd`, { q: { text: "Lunch tomorrow 1pm", sendUpdates: "none" } }]], (a) => assert.equal(a.json.id, "ev-quick"));
row("calendar_move_event", { event_id: "ev1", destination_calendar_id: "team@group.calendar.google.com" }, [[`POST ${CAL}/calendars/primary/events/ev1/move`, { q: { destination: "team@group.calendar.google.com", sendUpdates: "none" } }]], (a) => assert.equal(a.json.id, "ev1"));
row("calendar_create_calendar", { summary: "Team" }, [[`POST ${CAL}/calendars`, { body: { summary: "Team" } }]], (a) => assert.equal(a.json.id, "cal-new"));
row("calendar_update_calendar", { calendar_id: "cal2", summary: "Team B" }, [[`PATCH ${CAL}/calendars/cal2`, { body: { summary: "Team B" } }]], (a) => assert.equal(a.json.id, "cal2"));
row("calendar_delete_calendar", { calendar_id: "cal2" }, [`DELETE ${CAL}/calendars/cal2`], (a) => assert.match(a.text, /cal2/));
row("calendar_list_acl", {}, [`GET ${CAL}/calendars/primary/acl`], (a) => assert.equal(a.json[0].scope_value, GUEST));
row("calendar_share_calendar", { scope_value: GUEST, role: "reader" }, [[`POST ${CAL}/calendars/primary/acl`, { q: { sendNotifications: "true" }, body: { role: "reader", scope: { type: "user", value: GUEST } } }]], (a) => assert.equal(a.json.role, "reader"));
row("calendar_unshare_calendar", { rule_id: `user:${GUEST}` }, [`DELETE ${CAL}/calendars/primary/acl/user:${GUEST}`], (a) => assert.match(a.text, /removed/));
row("calendar_list_colors", {}, [`GET ${CAL}/colors`], (a) => assert.equal(a.json.event["1"].background, "#a4bdfc"));
row("calendar_get_settings", {}, [`GET ${CAL}/users/me/settings`], (a) => assert.equal(a.json.timezone, "America/Los_Angeles"));

// Meet
row("meet_create_space", { access_type: "OPEN" }, [["POST /v2/spaces", { body: { config: { accessType: "OPEN" } } }]], (a) => assert.equal(a.json.meeting_code, "abc-mnop-xyz"));
row("meet_get_space", { space: "abc-mnop-xyz" }, ["GET /v2/spaces/abc-mnop-xyz"], (a) => assert.equal(a.json.name, "spaces/abc-mnop-xyz"));
row("meet_update_space", { space: "abc-mnop-xyz", access_type: "RESTRICTED" }, [["PATCH /v2/spaces/abc-mnop-xyz", { q: { updateMask: "config.accessType" }, body: { config: { accessType: "RESTRICTED" } } }]], (a) => assert.equal(a.json.access_type, "RESTRICTED"));
row("meet_list_conference_records", { page_size: 5 }, [["GET /v2/conferenceRecords", { q: { pageSize: "5" } }]], (a) => assert.equal(a.json.conference_records[0].name, "conferenceRecords/c1"));
row("meet_get_conference_record", { conference_record: "c1" }, ["GET /v2/conferenceRecords/c1"], (a) => assert.equal(a.json.name, "conferenceRecords/c1"));
row("meet_list_participants", { conference_record: "c1" }, ["GET /v2/conferenceRecords/c1/participants"], (a) => assert.equal(a.json.participants[0].signedinUser.displayName, "Alice"));
row("meet_list_participant_sessions", { participant: "p1", conference_record: "c1" }, ["GET /v2/conferenceRecords/c1/participants/p1/participantSessions"], (a) => assert.equal(a.json.participantSessions.length, 1));
row("meet_list_recordings", { conference_record: "c1" }, ["GET /v2/conferenceRecords/c1/recordings"], (a) => assert.equal(a.json.recordings[0].state, "FILE_GENERATED"));
row("meet_list_transcripts", { conference_record: "c1" }, ["GET /v2/conferenceRecords/c1/transcripts"], (a) => assert.equal(a.json.transcripts[0].docsDestination.document, "documents/doc1"));
row("meet_list_transcript_entries", { transcript: "t1", conference_record: "c1" }, ["GET /v2/conferenceRecords/c1/transcripts/t1/entries"], (a) => assert.equal(a.json.entries[0].text, "Hello"));
row("meet_end_active_conference", { space: "abc-mnop-xyz" }, ["POST /v2/spaces/abc-mnop-xyz:endActiveConference"], (a) => assert.match(a.text, /Ended the active conference/));

// Drive
const DR = "/drive/v3";
const UP = "/upload/drive/v3/files";
const ALL_DRIVES = { supportsAllDrives: "true", includeItemsFromAllDrives: "true" };
row("drive_search", { query: "name contains 'plan'", max_results: 5 }, [[`GET ${DR}/files`, { q: { q: "name contains 'plan'", pageSize: "5", ...ALL_DRIVES } }]], (a) => assert.deepEqual(names(a.json), ["file1", "doc1"]));
row("drive_list_recent", { folder_id: "folder1", since: "2026-10-01" }, [[`GET ${DR}/files`, { q: { q: "'folder1' in parents and trashed = false and modifiedTime > '2026-10-01T00:00:00.000Z'", pageToken: undefined, ...ALL_DRIVES } }], [`GET ${DR}/files`, { q: { pageToken: "page-2", ...ALL_DRIVES } }]], (a) => assert.deepEqual([a.json.files[0].id, a.json.totalMatched], ["file1", 4]));
row("drive_get_metadata", { file_id: "file1" }, [[`GET ${DR}/files/file1`, { q: { supportsAllDrives: "true" } }]], (a) => assert.equal(a.json.id, "file1"));
row("drive_get_permissions", { file_id: "file1" }, [[`GET ${DR}/files/file1/permissions`, { q: { supportsAllDrives: "true" } }]], (a) => assert.equal(a.json[0].id, "p1"));
row("drive_download", { file_id: "file1" }, [`GET ${DR}/files/file1`, [`GET ${DR}/files/file1`, { q: { alt: "media", supportsAllDrives: "true" } }]], (a) => {
  assert.equal(a.json.byteCount, 12);
  assert.equal(a.content[1].resource.blob, b64("%PDF-1.4 abc"));
});
row("drive_export", { file_id: "doc1", export_mime_type: "text/plain" }, [`GET ${DR}/files/doc1`, [`GET ${DR}/files/doc1/export`, { q: { mimeType: "text/plain" } }]], (a) => assert.equal(a.content[1].resource.text, "exported text"));
row("drive_share", { file_id: "file1", email: GUEST, role: "writer", notify: false }, [[`POST ${DR}/files/file1/permissions`, { q: { sendNotificationEmail: "false", supportsAllDrives: "true" }, body: { type: "user", role: "writer", emailAddress: GUEST } }]], (a) => assert.equal(a.json.permissionId, "p-new"));
row("drive_unshare", { file_id: "file1", permission_id: "p1" }, [[`DELETE ${DR}/files/file1/permissions/p1`, { q: { supportsAllDrives: "true" } }]], (a) => assert.equal(a.json.removed, true));
row("drive_create", { name: "Notes", mime_type: "doc", text: "hello", parent_id: "folder1" }, [[`POST ${UP}`, { q: { uploadType: "multipart", supportsAllDrives: "true" }, body: { name: "Notes", mimeType: "application/vnd.google-apps.document", parents: ["folder1"] }, fn: (r) => assert.equal(r.media?.toString(), "hello") }]], (a) => assert.equal(a.json.name, "Notes"));
row("drive_update_content", { file_id: "doc1", html: "<h1>Title</h1>" }, [[`PATCH ${UP}/doc1`, { q: { supportsAllDrives: "true" }, fn: (r) => assert.equal(r.media?.toString(), "<h1>Title</h1>") }]], (a) => assert.equal(a.json.id, "doc1"));
row("drive_upload", { content_base64: b64("raw bytes"), name: "data.bin", parent_id: "folder1" }, [[`POST ${UP}`, { q: { supportsAllDrives: "true" }, body: { name: "data.bin", parents: ["folder1"] }, fn: (r) => assert.equal(r.media?.toString(), "raw bytes") }]], (a) => assert.equal(a.json.name, "data.bin"));
row("drive_rename", { file_id: "file1", name: "Renamed" }, [[`PATCH ${DR}/files/file1`, { q: { supportsAllDrives: "true" }, body: { name: "Renamed" } }]], (a) => assert.equal(a.json.name, "Renamed"));
row("drive_move", { file_id: "file1", parent_id: "folder2" }, [`GET ${DR}/files/file1`, [`PATCH ${DR}/files/file1`, { q: { addParents: "folder2", removeParents: "folder1", supportsAllDrives: "true" } }]], (a) => assert.equal(a.json.id, "file1"));
row("drive_copy", { file_id: "file1", name: "Copy of file", parent_id: "folder2" }, [[`POST ${DR}/files/file1/copy`, { q: { supportsAllDrives: "true" }, body: { name: "Copy of file", parents: ["folder2"] } }]], (a) => assert.equal(a.json.id, "copy-file"));
row("drive_trash", { file_id: "file1" }, [[`PATCH ${DR}/files/file1`, { q: { supportsAllDrives: "true" }, body: { trashed: true } }]], (a) => assert.equal(a.json.trashed, true));
row("drive_untrash", { file_id: "file1" }, [[`PATCH ${DR}/files/file1`, { q: { supportsAllDrives: "true" }, body: { trashed: false } }]], (a) => assert.equal(a.json.trashed, false));
row("drive_list_folder", { folder_id: "folder1", page_size: 50 }, [[`GET ${DR}/files`, { q: { q: "'folder1' in parents and trashed = false", pageSize: "50", ...ALL_DRIVES } }]], (a) => assert.deepEqual([a.json.count, a.json.nextPageToken], [2, "page-2"]));
row("drive_list_shared_drives", {}, [`GET ${DR}/drives`], (a) => assert.equal(a.json.drives[0].id, "drive1"));
row("drive_list_revisions", { file_id: "file1" }, [`GET ${DR}/files/file1/revisions`], (a) => assert.equal(a.json.revisions[0].id, "rev1"));
row("drive_download_revision", { file_id: "file1", revision_id: "rev1" }, [`GET ${DR}/files/file1/revisions/rev1`, [`GET ${DR}/files/file1/revisions/rev1`, { q: { alt: "media" } }]], (a) => assert.equal(a.content[1].resource.blob, b64("revision bytes")));
row("drive_update_permission", { file_id: "file1", permission_id: "p1", role: "commenter" }, [[`PATCH ${DR}/files/file1/permissions/p1`, { q: { supportsAllDrives: "true" }, body: { role: "commenter" } }]], (a) => assert.equal(a.json.role, "commenter"));
row("drive_transfer_ownership", { file_id: "file1", email: "colleague@corp.example" }, [[`GET ${DR}/files/file1/permissions`, { q: { supportsAllDrives: "true" } }], [`POST ${DR}/files/file1/permissions`, { q: { transferOwnership: "true", supportsAllDrives: "true" }, body: { type: "user", emailAddress: "colleague@corp.example", role: "owner" } }]], (a) => assert.equal(a.json.mode, "direct"));
row("drive_set_link_sharing", { file_id: "file1", access: "anyone" }, [`GET ${DR}/files/file1/permissions`, [`POST ${DR}/files/file1/permissions`, { q: { supportsAllDrives: "true" }, body: { type: "anyone", role: "reader" } }]], (a) => assert.equal(a.json.access, "anyone"));
row("drive_star", { file_id: "file1", starred: true }, [[`PATCH ${DR}/files/file1`, { q: { supportsAllDrives: "true" }, body: { starred: true } }]], (a) => assert.equal(a.json.starred, true));
row("drive_update_metadata", { file_id: "file1", description: "Q3 plan" }, [[`PATCH ${DR}/files/file1`, { q: { supportsAllDrives: "true" }, body: { description: "Q3 plan" } }]], (a) => assert.equal(a.json.description, "Q3 plan"));
row("drive_get_storage_quota", {}, [`GET ${DR}/about`], (a) => assert.equal(a.json.storageQuota.usage, "4200000000"));

// Docs
const DOCS = "/v1/documents";
const TABS = { q: { includeTabsContent: "true" } };
/** The batchUpdate a Docs tool sends; `head` means only the first requests are named (the styling after them is not). */
const batch = (id: string, requests: unknown[], head = false, more: Check = {}): [string, Check] => [
  `POST ${DOCS}/${id}:batchUpdate`,
  head ? { fn: (r) => { subset(r.body.requests.slice(0, requests.length), requests, "requests"); more.fn?.(r); } } : { body: { requests }, ...more },
];
row("docs_get_structure", { document_id: "doc1" }, [[`GET ${DOCS}/doc1`, TABS]], (a) => {
  assert.deepEqual(names(a.json.tabs, "tabId"), ["t.0", "t.1"]);
  assert.deepEqual([a.json.tabs[0].paragraphs[0].style, a.json.tabs[0].paragraphs[0].text], ["HEADING_1", "Intro"]);
});
row("docs_list_tabs", { document_id: "doc1" }, [[`GET ${DOCS}/doc1`, TABS]], (a) => assert.deepEqual(a.json.tabs.map((t: any) => [t.tabId, t.title, t.endIndex]), [["t.0", "Notes", 22], ["t.1", "Archive", 2]]));
row("docs_add_tab", { document_id: "doc1", title: "Ideas", parent_tab_id: "t.0", index: 1 }, [batch("doc1", [{ addDocumentTab: { tabProperties: { title: "Ideas", parentTabId: "t.0", index: 1 } } }])], (a) => assert.equal(a.json.tab.tabId, "t.new"));
row("docs_rename_tab", { document_id: "doc1", tab_id: "t.0", title: "Notes 2" }, [batch("doc1", [{ updateDocumentTabProperties: { tabProperties: { tabId: "t.0", title: "Notes 2" }, fields: "title" } }])], (a) => assert.equal(a.json.documentId, "doc1"));
row("docs_delete_tab", { document_id: "doc1", tab_id: "t.1", confirm_title: "Archive" }, [[`GET ${DOCS}/doc1`, TABS], batch("doc1", [{ deleteTab: { tabId: "t.1" } }])], (a) => assert.equal(a.json.deleted.title, "Archive"));
row("docs_write_tab", { document_id: "doc1", tab_id: "t.0", paragraphs: [{ text: "Hello", style: "HEADING_1" }, { text: "item", list: "bullet" }] }, [[`GET ${DOCS}/doc1`, TABS], batch("doc1", [{ deleteContentRange: { range: { startIndex: 1, endIndex: 21, tabId: "t.0" } } }, { insertText: { location: { index: 1, tabId: "t.0" }, text: "Hello\nitem" } }], true, { fn: (r) => assert.ok(r.body.requests.some((q: any) => q.createParagraphBullets?.bulletPreset === "BULLET_DISC_CIRCLE_SQUARE")) })], (a) => assert.equal(a.json.paragraphsWritten, 2));
const written = (id: string, tab: string, created: boolean) => (a: Answer) => assert.deepEqual([a.json.documentId, a.json.tabId, a.json.created, a.json.url], [id, tab, created, `https://docs.google.com/document/d/${id}/edit?tab=${tab}`]);
row("docs_write_markdown", { markdown: "# Title\n\nSome text", document_id: "doc1", tab_id: "t.0" }, [[`GET ${DOCS}/doc1`, TABS], batch("doc1", [{ deleteContentRange: { range: { startIndex: 1, endIndex: 21, tabId: "t.0" } } }, { insertText: { location: { index: 1, tabId: "t.0" }, text: "Title\nSome text" } }], true)], written("doc1", "t.0", false));
row("docs_write_markdown", { markdown: "Fresh", title: "New plan" }, [[`POST ${DOCS}`, { body: { title: "New plan" } }], [`GET ${DOCS}/doc-new`, TABS], batch("doc-new", [{ deleteContentRange: { range: { startIndex: 1, endIndex: 21, tabId: "t.0" } } }, { insertText: { location: { index: 1, tabId: "t.0" }, text: "Fresh" } }], true)], written("doc-new", "t.0", true));
row("docs_write_markdown", { markdown: "Fresh", title: "New plan", parent_id: "folder1" }, [[`POST ${DR}/files`, { q: { supportsAllDrives: "true" }, body: { name: "New plan", mimeType: "application/vnd.google-apps.document", parents: ["folder1"] } }], [`GET ${DOCS}/new-file`, TABS], batch("new-file", [{ deleteContentRange: { range: { startIndex: 1, endIndex: 21, tabId: "t.0" } } }, { insertText: { location: { index: 1, tabId: "t.0" }, text: "Fresh" } }], true)], written("new-file", "t.0", true));
row("docs_append_to_tab", { document_id: "doc1", tab_id: "t.0", heading: "Log", paragraphs: [{ text: "Added line" }] }, [[`GET ${DOCS}/doc1`, TABS], batch("doc1", [{ insertText: { location: { index: 21, tabId: "t.0" }, text: "\nLog\nAdded line" } }], true)], (a) => assert.deepEqual([a.json.appendedAt, a.json.paragraphsAppended], [21, 2]));
row("docs_read_markdown", { document_id: "doc1", tab_id: "t.0" }, [[`GET ${DOCS}/doc1`, TABS]], (a) => assert.equal(a.text.trim(), "# **Intro**\n\nBody text here"));
row("docs_heading_link", { document_id: "doc1", heading: "intro" }, [[`GET ${DOCS}/doc1`, TABS]], (a) => assert.equal(a.json.url, "https://docs.google.com/document/d/doc1/edit?tab=t.0#heading=h.intro"));
row("docs_replace_text", { document_id: "doc1", tab_id: "t.0", replacements: [{ find: "Q3", replace: "Q4" }] }, [batch("doc1", [{ replaceAllText: { containsText: { text: "Q3", matchCase: true }, replaceText: "Q4", tabsCriteria: { tabIds: ["t.0"] } } }])], (a) => assert.equal(a.json.documentId, "doc1"));
row("docs_batch_update", { document_id: "doc1", tab_id: "t.0", requests: [{ insertText: { location: { index: 1 }, text: "Hi" } }] }, [batch("doc1", [{ insertText: { location: { index: 1, tabId: "t.0" }, text: "Hi" } }])], (a) => assert.equal(a.json.documentId, "doc1"));

// Slides
const SL = "/v1/presentations";
const sbatch = (requests: unknown[]): [string, Check] => [`POST ${SL}/slides1:batchUpdate`, { body: { requests } }];
const THUMB = [`GET ${SL}/slides1/pages/slide_1/thumbnail`, { q: { "thumbnailProperties.mimeType": "PNG", "thumbnailProperties.thumbnailSize": "SMALL" } }] as [string, Check];
row("slides_get_structure", { presentation_id: "slides1" }, [`GET ${SL}/slides1`], (a) => assert.deepEqual([a.json.slides.map((s: any) => s.objectId), a.json.slides[0].elements[0]], [["slide_1", "slide_2"], { objectId: "title_1", text: "Q3 review" }]));
row("slides_replace_text", { presentation_id: "slides1", replacements: [{ find: "Q3", replace: "Q4", match_case: false }] }, [sbatch([{ replaceAllText: { containsText: { text: "Q3", matchCase: false }, replaceText: "Q4" } }])], (a) => assert.equal(a.json.presentationId, "slides1"));
row("slides_add_from_outline", { presentation_id: "slides1", outline: [{ title: "Intro", bullets: ["a", "b"] }] }, [sbatch([{ createSlide: { objectId: "slide_0" } }, { insertText: { objectId: "slide_0_title", text: "Intro" } }, { insertText: { objectId: "slide_0_body", text: "a\nb" } }, { createParagraphBullets: { objectId: "slide_0_body" } }])], (a) => assert.equal(a.json.presentationId, "slides1"));
row("slides_batch_update", { presentation_id: "slides1", requests: [{ insertText: { objectId: "title_1", text: "x" } }] }, [sbatch([{ insertText: { objectId: "title_1", text: "x" } }])], (a) => assert.equal(a.json.presentationId, "slides1"));
row("slides_read_text", { presentation_id: "slides1" }, [`GET ${SL}/slides1`], (a) => assert.deepEqual([a.json.slides[0].speakerNotes, a.json.slides[0].elements.map((e: any) => e.text)], ["old notes", ["Q3 review", "Region | Sales"]]));
row("slides_get_thumbnail", { presentation_id: "slides1", slide_id: "slide_1", size: "small" }, [THUMB], (a) => assert.equal(a.json.contentUrl, "https://lh3.googleusercontent.com/thumb/abc"));
row("slides_save_thumbnail", { presentation_id: "slides1", slide_id: "slide_1", size: "small" }, [THUMB, "GET /thumb/abc"], (a) => assert.deepEqual([a.content[1].mimeType, a.content[1].data], ["image/png", Buffer.from("\x89PNG fake image", "latin1").toString("base64")]));
row("slides_delete_slide", { presentation_id: "slides1", slide_id: "slide_2" }, [sbatch([{ deleteObject: { objectId: "slide_2" } }])], (a) => assert.equal(a.json.deleted, true));
row("slides_duplicate_slide", { presentation_id: "slides1", slide_id: "slide_1" }, [sbatch([{ duplicateObject: { objectId: "slide_1" } }])], (a) => assert.equal(a.json.newSlideId, "slide_1_copy"));
row("slides_reorder_slides", { presentation_id: "slides1", slide_ids: ["slide_2"], insertion_index: 0 }, [sbatch([{ updateSlidesPosition: { slideObjectIds: ["slide_2"], insertionIndex: 0 } }])], (a) => assert.equal(a.json.presentationId, "slides1"));
row("slides_insert_image", { presentation_id: "slides1", slide_id: "slide_1", url: "https://example.com/logo.png", x: 10, y: 20, width: 100, height: 50 }, [sbatch([{ createImage: { url: "https://example.com/logo.png", elementProperties: { pageObjectId: "slide_1", size: { width: { magnitude: 100, unit: "PT" }, height: { magnitude: 50, unit: "PT" } }, transform: { translateX: 10, translateY: 20, unit: "PT" } } } }])], (a) => assert.equal(a.json.imageObjectId, "img_1"));
row("slides_set_speaker_notes", { presentation_id: "slides1", slide_id: "slide_1", notes: "New notes" }, [`GET ${SL}/slides1`, sbatch([{ deleteText: { objectId: "notes_1", textRange: { type: "ALL" } } }, { insertText: { objectId: "notes_1", insertionIndex: 0, text: "New notes" } }])], (a) => assert.equal(a.json.changed, true));

// Sheets
const SH = "/v4/spreadsheets";
const vals = (range: string, suffix = "") => `${SH}/sheet1/values/${range}${suffix}`;
const shbatch = (requests: unknown[]): [string, Check] => [`POST ${SH}/sheet1:batchUpdate`, { body: { requests } }];
row("sheets_get_structure", { spreadsheet_id: "sheet1" }, [[`GET ${SH}/sheet1`, { q: { fields: "spreadsheetId,properties.title,sheets.properties" } }]], (a) => assert.deepEqual([a.json.title, names(a.json.sheets, "sheetId")], ["Budget", [0, 77]]));
row("sheets_read_range", { spreadsheet_id: "sheet1", range: "Sheet1!A1:C3" }, [`GET ${vals("Sheet1!A1:C3")}`], (a) => assert.deepEqual(a.json.values, SHEET_VALUES));
row("sheets_write_range", { spreadsheet_id: "sheet1", range: "Sheet1!A1:B2", values: [["a", 1], ["b", 2]] }, [[`PUT ${vals("Sheet1!A1:B2")}`, { q: { valueInputOption: "USER_ENTERED" }, body: { values: [["a", 1], ["b", 2]] } }]], (a) => assert.deepEqual([a.json.updatedRange, a.json.updatedCells], ["Sheet1!A1:B2", 4]));
row("sheets_write_range", { spreadsheet_id: "sheet1", range: "Sheet1!A1", values: [["=1+1"]], raw: true }, [[`PUT ${vals("Sheet1!A1")}`, { q: { valueInputOption: "RAW" }, body: { values: [["=1+1"]] } }]], (a) => assert.equal(a.json.updatedCells, 1));
row("sheets_append_rows", { spreadsheet_id: "sheet1", range: "Sheet1!A1", values: [["x", "y"]] }, [[`POST ${vals("Sheet1!A1", ":append")}`, { q: { valueInputOption: "USER_ENTERED", insertDataOption: "INSERT_ROWS" }, body: { values: [["x", "y"]] } }]], (a) => assert.equal(a.json.updates.updatedRange, "Sheet1!A4:C4"));
row("sheets_batch_update", { spreadsheet_id: "sheet1", requests: [{ updateSheetProperties: { properties: { sheetId: 0, title: "New" }, fields: "title" } }] }, [shbatch([{ updateSheetProperties: { properties: { sheetId: 0, title: "New" }, fields: "title" } }])], (a) => assert.equal(a.json.spreadsheetId, "sheet1"));
row("sheets_clear_range", { spreadsheet_id: "sheet1", range: "Sheet1!A1:C3" }, [`POST ${vals("Sheet1!A1:C3", ":clear")}`], (a) => assert.equal(a.json.clearedRange, "Sheet1!A1:C3"));
row("sheets_create", { title: "Budget 2027", tabs: ["Jan", "Feb"] }, [[`POST ${SH}`, { q: { fields: "spreadsheetId,spreadsheetUrl,sheets.properties" }, body: { properties: { title: "Budget 2027" }, sheets: [{ properties: { title: "Jan" } }, { properties: { title: "Feb" } }] } }]], (a) => assert.deepEqual([a.json.spreadsheetId, a.json.sheets.map((s: any) => s.title)], ["sheet-new", ["Jan", "Feb"]]));
row("sheets_add_tab", { spreadsheet_id: "sheet1", title: "Totals2", index: 1, rows: 50, columns: 5 }, [shbatch([{ addSheet: { properties: { title: "Totals2", index: 1, gridProperties: { rowCount: 50, columnCount: 5 } } } }])], (a) => assert.equal(a.json.sheet.sheetId, 1234));
row("sheets_rename_tab", { spreadsheet_id: "sheet1", sheet_id: 0, title: "Renamed" }, [shbatch([{ updateSheetProperties: { properties: { sheetId: 0, title: "Renamed" }, fields: "title" } }])], (a) => assert.equal(a.json.spreadsheetId, "sheet1"));
row("sheets_delete_tab", { spreadsheet_id: "sheet1", sheet_id: 77 }, [shbatch([{ deleteSheet: { sheetId: 77 } }])], (a) => assert.deepEqual([a.json.sheetId, a.json.deleted], [77, true]));
row("sheets_find", { spreadsheet_id: "sheet1", range: "Sheet1!A1:C3", query: "gadget" }, [`GET ${vals("Sheet1!A1:C3")}`], (a) => assert.deepEqual(a.json.matches, [{ cell: "A3", value: "Gadget" }]));

// Comments on a Drive file
const CM = `${DR}/files/doc1/comments`;
row("docs_list_comments", { file_id: "doc1" }, [[`GET ${CM}`, { q: { pageSize: "100", includeDeleted: "false" } }]], (a) => assert.deepEqual(names(a.json.comments), ["c1"]));
row("docs_list_comments", { file_id: "doc1", include_resolved: true }, [`GET ${CM}`], (a) => assert.deepEqual(names(a.json.comments), ["c1", "c2"]));
row("docs_add_comment", { file_id: "doc1", content: "Check the totals", quoted_text: "Total: 5" }, [[`POST ${CM}`, { body: { content: "Check the totals", quotedFileContent: { mimeType: "text/plain", value: "Total: 5" } } }]], (a) => assert.equal(a.json.id, "c-new"));
row("docs_reply_comment", { file_id: "doc1", comment_id: "c1", content: "Fixed" }, [[`POST ${CM}/c1/replies`, { body: { content: "Fixed" } }]], (a) => assert.equal(a.json.id, "r-new"));
row("docs_resolve_comment", { file_id: "doc1", comment_id: "c1" }, [[`POST ${CM}/c1/replies`, { body: { action: "resolve" } }]], (a) => assert.equal(a.json.action, "resolve"));
row("docs_resolve_comment", { file_id: "doc1", comment_id: "c1", reopen: true }, [[`POST ${CM}/c1/replies`, { body: { action: "reopen" } }]], (a) => assert.equal(a.json.action, "reopen"));
row("docs_reopen_comment", { file_id: "doc1", comment_id: "c1", content: "Still open" }, [[`POST ${CM}/c1/replies`, { body: { action: "reopen", content: "Still open" } }]], (a) => assert.equal(a.json.reply.content, "Still open"));
row("docs_delete_comment", { file_id: "doc1", comment_id: "c1" }, [`DELETE ${CM}/c1`], (a) => assert.equal(a.json.deleted, true));

// Tasks
const TK = "/tasks/v1";
row("tasks_list_lists", {}, [[`GET ${TK}/users/@me/lists`, { q: { maxResults: "100" } }]], (a) => assert.deepEqual(names(a.json), ["list1", "list2"]));
row("tasks_list", { list_id: "list1", show_completed: true, due_min: "2026-10-01", max_results: 5 }, [[`GET ${TK}/lists/list1/tasks`, { q: { showCompleted: "true", showHidden: "true", maxResults: "5", dueMin: "2026-10-01T00:00:00.000Z" } }]], (a) => assert.deepEqual(names(a.json), ["tk1", "tk2"]));
row("tasks_create", { list_id: "list1", title: "Pay rent", notes: "Flat 4", due: "2026-10-31", parent: "tk0", previous: "tk1" }, [[`POST ${TK}/lists/list1/tasks`, { q: { parent: "tk0", previous: "tk1" }, body: { title: "Pay rent", notes: "Flat 4", due: "2026-10-31T00:00:00.000Z" } }]], (a) => assert.deepEqual([a.json.id, a.json.title], ["tk-new", "Pay rent"]));
row("tasks_update", { task_id: "tk1", title: "Pay rent now", due: "" }, [[`PATCH ${TK}/lists/@default/tasks/tk1`, { body: { title: "Pay rent now", due: null } }]], (a) => assert.equal(a.json.title, "Pay rent now"));
row("tasks_complete", { task_id: "tk1" }, [[`PATCH ${TK}/lists/@default/tasks/tk1`, { body: { status: "completed" } }]], (a) => assert.equal(a.json.status, "completed"));
row("tasks_complete", { task_id: "tk1", completed: false }, [[`PATCH ${TK}/lists/@default/tasks/tk1`, { body: { status: "needsAction", completed: null } }]], (a) => assert.equal(a.json.status, "needsAction"));
row("tasks_get", { list_id: "list2", task_id: "tk1" }, [`GET ${TK}/lists/list2/tasks/tk1`], (a) => assert.equal(a.json.id, "tk1"));
row("tasks_delete", { list_id: "list1", task_id: "tk1" }, [`DELETE ${TK}/lists/list1/tasks/tk1`], (a) => assert.equal(a.json.deleted, "tk1"));
row("tasks_move", { task_id: "tk1", parent: "tk0", previous: "tk2", destination_list_id: "list2" }, [[`POST ${TK}/lists/@default/tasks/tk1/move`, { q: { parent: "tk0", previous: "tk2", destinationTasklist: "list2" } }]], (a) => assert.equal(a.json.id, "tk1"));
row("tasks_clear_completed", { list_id: "list1" }, [`POST ${TK}/lists/list1/clear`], (a) => assert.equal(a.json.cleared, "list1"));
row("tasks_create_list", { title: "Errands" }, [[`POST ${TK}/users/@me/lists`, { body: { title: "Errands" } }]], (a) => assert.deepEqual([a.json.id, a.json.title], ["list-new", "Errands"]));
row("tasks_rename_list", { list_id: "list1", title: "Office" }, [[`PATCH ${TK}/users/@me/lists/list1`, { body: { title: "Office" } }]], (a) => assert.deepEqual([a.json.id, a.json.title], ["list1", "Office"]));
row("tasks_delete_list", { list_id: "list1" }, [`DELETE ${TK}/users/@me/lists/list1`], (a) => assert.equal(a.json.deleted, "list1"));

// Contacts
const PP = "/v1";
const PERSON = "names,emailAddresses,phoneNumbers,organizations,biographies,memberships";
row("contacts_search", { query: "ann", max_results: 5 }, [[`GET ${PP}/people:searchContacts`, { q: { query: "ann", readMask: "names,emailAddresses,phoneNumbers", pageSize: "5" } }], [`GET ${PP}/otherContacts:search`, { q: { query: "ann", pageSize: "5" } }]], (a) => assert.deepEqual(a.json.contacts.map((c: any) => [c.source, c.emails[0]]), [["contacts", "ann@example.com"], ["other", "bob@example.net"]]));
row("contacts_list", { page_size: 10, page_token: "conn-1" }, [[`GET ${PP}/people/me/connections`, { q: { personFields: PERSON, pageSize: "10", pageToken: "conn-1" } }]], (a) => assert.deepEqual([a.json.contacts[0].resourceName, a.json.next_page_token, a.json.total_items], ["people/c1", "conn-2", 40]));
row("contacts_get", { resource_name: "people/c1" }, [[`GET ${PP}/people/c1`, { q: { personFields: PERSON } }]], (a) => assert.deepEqual([a.json.names, a.json.emails], [["Ann Lee"], ["ann@example.com"]]));
row("contacts_create", { given_name: "Cy", family_name: "Doe", emails: ["cy@example.com"], organization: "Acme", notes: "Met at expo" }, [[`POST ${PP}/people:createContact`, { q: { personFields: PERSON }, body: { names: [{ givenName: "Cy", familyName: "Doe" }], emailAddresses: [{ value: "cy@example.com" }], organizations: [{ name: "Acme" }], biographies: [{ value: "Met at expo", contentType: "TEXT_PLAIN" }] } }]], (a) => assert.deepEqual([a.json.resourceName, a.json.emails], ["people/c-new", ["cy@example.com"]]));
row("contacts_update", { resource_name: "people/c1", phones: ["+1 555 0199"] }, [[`GET ${PP}/people/c1`, { q: { personFields: "metadata" } }], [`PATCH ${PP}/people/c1:updateContact`, { q: { updatePersonFields: "phoneNumbers", personFields: PERSON }, body: { etag: "etag1", phoneNumbers: [{ value: "+1 555 0199" }] } }]], (a) => assert.deepEqual(a.json.phones, ["+1 555 0199"]));
row("contacts_delete", { resource_name: "people/c1" }, [`DELETE ${PP}/people/c1:deleteContact`], (a) => assert.ok(a.text.length > 0));
row("contacts_list_groups", {}, [[`GET ${PP}/contactGroups`, { q: { pageSize: "200" } }]], (a) => assert.deepEqual(names(a.json, "resourceName"), ["contactGroups/g1"]));
row("contacts_create_group", { name: "Climbing" }, [[`POST ${PP}/contactGroups`, { body: { contactGroup: { name: "Climbing" } } }]], (a) => assert.deepEqual([a.json.resourceName, a.json.name], ["contactGroups/g-new", "Climbing"]));
row("contacts_add_to_group", { group_resource_name: "contactGroups/g1", contact_resource_names: ["people/c1"] }, [[`POST ${PP}/contactGroups/g1/members:modify`, { body: { resourceNamesToAdd: ["people/c1"], resourceNamesToRemove: undefined } }]], (a) => assert.deepEqual(a.json.notFound, ["people/missing"]));
row("contacts_remove_from_group", { group_resource_name: "contactGroups/g1", contact_resource_names: ["people/c1"] }, [[`POST ${PP}/contactGroups/g1/members:modify`, { body: { resourceNamesToRemove: ["people/c1"], resourceNamesToAdd: undefined } }]], (a) => assert.equal(a.json.group, "contactGroups/g1"));
row("contacts_copy_other_to_my_contacts", { resource_name: "otherContacts/o1" }, [[`POST ${PP}/otherContacts/o1:copyOtherContactToMyContactsGroup`, { body: { copyMask: "names,emailAddresses,phoneNumbers", readMask: PERSON } }]], (a) => assert.equal(a.json.resourceName, "people/c-copied"));
const SOURCES = ["DIRECTORY_SOURCE_TYPE_DOMAIN_PROFILE", "DIRECTORY_SOURCE_TYPE_DOMAIN_CONTACT"];
row("contacts_search_directory", { query: "ann" }, [[`GET ${PP}/people:searchDirectoryPeople`, { q: { query: "ann", readMask: "names,emailAddresses,phoneNumbers", sources: SOURCES, pageSize: "20" } }]], (a) => assert.deepEqual([a.json.people[0].emails, a.json.total_size], [["ann@example.com"], 1]));
row("contacts_list_directory", {}, [[`GET ${PP}/people:listDirectoryPeople`, { q: { readMask: "names,emailAddresses,phoneNumbers", sources: SOURCES, pageSize: "100" } }]], (a) => assert.equal(a.json.next_page_token, "dir-2"));

// Accounts
row("google_list_accounts", {}, [], (a) => assert.equal(a.text, "Connected accounts: work, home"));

// Chat
const CH = "/v1";
const member = (email: string) => ({ member: { name: `users/${email}`, type: "HUMAN" } });
const THUMBS_UP = "\u{1F44D}";
row("chat_list_spaces", { filter: 'spaceType = "SPACE"', max_results: 5 }, [[`GET ${CH}/spaces`, { q: { pageSize: "5", filter: 'spaceType = "SPACE"' } }]], (a) => assert.deepEqual(names(a.json, "name"), ["spaces/s1", "spaces/s2"]));
row("chat_post_message", { space: "s1", text: "Hello team", thread_key: "standup" }, [[`POST ${CH}/spaces/s1/messages`, { q: { messageReplyOption: "REPLY_MESSAGE_FALLBACK_TO_NEW_THREAD" }, body: { text: "Hello team", thread: { threadKey: "standup" } } }]], (a) => assert.deepEqual([a.json.name, a.json.space], ["spaces/s1/messages/m-new", undefined]));
row("chat_list_members", { space: "s1", show_invited: true, max_results: 10 }, [[`GET ${CH}/spaces/s1/members`, { q: { pageSize: "10", showInvited: "true" } }]], (a) => assert.deepEqual(a.json.map((m: any) => [m.member.displayName, m.role]), [["ann@example.com", "ROLE_MEMBER"], ["bob@example.com", "ROLE_ASSISTANT_MANAGER"]]));
row("chat_add_members", { space: "s1", emails: ["ann@example.com", "bob@example.com"] }, [[`POST ${CH}/spaces/s1/members`, { body: member("ann@example.com") }], [`POST ${CH}/spaces/s1/members`, { body: member("bob@example.com") }]], (a) => assert.deepEqual([a.json.added, a.json.failed], [2, 0]));
row("chat_create_space", { display_name: "Launch", description: "Launch talk", external_users: false }, [[`POST ${CH}/spaces`, { body: { spaceType: "SPACE", displayName: "Launch", spaceDetails: { description: "Launch talk" }, externalUserAllowed: false } }]], (a) => assert.deepEqual([a.json.name, a.json.displayName], ["spaces/s-new", "Launch"]));
row("chat_create_space", { display_name: "Launch", email: "ann@example.com" }, [[`POST ${CH}/spaces:setup`, { body: { space: { spaceType: "SPACE", displayName: "Launch" }, memberships: [member("ann@example.com")] } }]], (a) => assert.equal(a.json.name, "spaces/s-setup"));
row("chat_create_group_chat", { emails: ["ann@example.com", "bob@example.com"] }, [[`POST ${CH}/spaces:setup`, { body: { space: { spaceType: "GROUP_CHAT" }, memberships: [member("ann@example.com"), member("bob@example.com")] } }]], (a) => assert.equal(a.json.name, "spaces/s-setup"));
row("chat_find_or_create_dm", { email: "ann@example.com" }, [[`GET ${CH}/spaces:findDirectMessage`, { q: { name: "users/ann@example.com" } }]], (a) => assert.deepEqual([a.json.created, a.json.name], [false, "spaces/dm1"]));
row("chat_find_or_create_dm", { email: "new@example.com" }, [`GET ${CH}/spaces:findDirectMessage`, [`POST ${CH}/spaces:setup`, { body: { space: { spaceType: "DIRECT_MESSAGE" }, memberships: [member("new@example.com")] } }]], (a) => assert.equal(a.json.created, true));
row("chat_get_space", { space: "s1" }, [`GET ${CH}/spaces/s1`], (a) => assert.deepEqual([a.json.name, a.json.description, a.json.guidelines], ["spaces/s1", "Launch talk", "Be kind"]));
row("chat_update_space", { space: "s1", display_name: "Launch 2", description: "New" }, [`GET ${CH}/spaces/s1`, [`PATCH ${CH}/spaces/s1`, { q: { updateMask: "displayName,spaceDetails" }, body: { displayName: "Launch 2", spaceDetails: { description: "New", guidelines: "Be kind" } } }]], (a) => assert.equal(a.json.displayName, "Launch 2"));
row("chat_list_messages", { space: "s1", after: "2026-10-01T00:00:00Z", order: "asc", show_deleted: true, max_results: 10 }, [[`GET ${CH}/spaces/s1/messages`, { q: { pageSize: "10", orderBy: "createTime asc", filter: 'createTime > "2026-10-01T00:00:00Z"', showDeleted: "true" } }]], (a) => assert.deepEqual(names(a.json, "name"), ["spaces/s1/messages/m1", "spaces/s1/messages/m2"]));
row("chat_get_message", { message: "m1", space: "s1" }, [`GET ${CH}/spaces/s1/messages/m1`], (a) => assert.deepEqual([a.json.name, a.json.attachments], ["spaces/s1/messages/m1", ["a.txt"]]));
row("chat_update_message", { message: "spaces/s1/messages/m1", text: "Edited" }, [[`PATCH ${CH}/spaces/s1/messages/m1`, { q: { updateMask: "text" }, body: { text: "Edited" } }]], (a) => assert.equal(a.json.text, "Edited"));
row("chat_delete_message", { message: "m1", space: "s1", force: true }, [[`DELETE ${CH}/spaces/s1/messages/m1`, { q: { force: "true" } }]], (a) => assert.equal(a.json.deleted, "spaces/s1/messages/m1"));
row("chat_remove_member", { space: "s1", email: "ann@example.com" }, [`DELETE ${CH}/spaces/s1/members/ann@example.com`], (a) => assert.equal(a.json.removed, "spaces/s1/members/ann@example.com"));
row("chat_update_member_role", { space: "s1", email: "ann@example.com", role: "manager" }, [[`PATCH ${CH}/spaces/s1/members/ann@example.com`, { q: { updateMask: "role" }, body: { role: "ROLE_ASSISTANT_MANAGER" } }]], (a) => assert.equal(a.json.role, "ROLE_ASSISTANT_MANAGER"));
row("chat_add_reaction", { message: "m1", space: "s1", emoji: THUMBS_UP }, [[`POST ${CH}/spaces/s1/messages/m1/reactions`, { body: { emoji: { unicode: THUMBS_UP } } }]], (a) => assert.deepEqual([a.json.name, a.json.emoji], ["spaces/s1/messages/m1/reactions/r-new", THUMBS_UP]));
row("chat_list_reactions", { message: "m1", space: "s1", emoji: THUMBS_UP }, [[`GET ${CH}/spaces/s1/messages/m1/reactions`, { q: { pageSize: "100", filter: `emoji.unicode = "${THUMBS_UP}"` } }]], (a) => assert.equal(a.json[0].emoji, THUMBS_UP));
row("chat_remove_reaction", { reaction: "spaces/s1/messages/m1/reactions/r1" }, [`DELETE ${CH}/spaces/s1/messages/m1/reactions/r1`], (a) => assert.equal(a.json.deleted, "spaces/s1/messages/m1/reactions/r1"));
row("chat_list_pins", { space: "s1", page_size: 5 }, [[`GET ${CH}/spaces/s1/messagePins`, { q: { pageSize: "5" } }]], (a) => assert.equal(a.json.pins[0].name, "spaces/s1/messagePins/p1"));
row("chat_pin_message", { message: "spaces/s1/messages/m1" }, [[`POST ${CH}/spaces/s1/messagePins`, { body: { message: "spaces/s1/messages/m1" } }]], (a) => assert.equal(a.json.name, "spaces/s1/messagePins/p-new"));
row("chat_unpin_message", { pin: "p1", space: "s1" }, [`DELETE ${CH}/spaces/s1/messagePins/p1`], (a) => assert.equal(a.json.unpinned, "spaces/s1/messagePins/p1"));
row("chat_unpin_message", { message: "m1", space: "s1" }, [`DELETE ${CH}/spaces/s1/messagePins/m1`], (a) => assert.equal(a.json.unpinned, "spaces/s1/messagePins/m1"));
row("chat_delete_space", { space: "s1" }, [`DELETE ${CH}/spaces/s1`], (a) => assert.equal(a.json.deleted, "spaces/s1"));
row("chat_get_read_state", { space: "s1" }, [`GET ${CH}/users/me/spaces/s1/spaceReadState`], (a) => assert.equal(a.json.lastReadTime, "2026-10-05T09:00:00Z"));
row("chat_get_read_state", { space: "s1", thread: "t1" }, [`GET ${CH}/users/me/spaces/s1/threads/t1/threadReadState`], (a) => assert.equal(a.json.lastReadTime, "2026-10-05T10:00:00Z"));
row("chat_mark_space_read", { space: "s1", read_time: "2026-10-06T12:00:00Z" }, [[`PATCH ${CH}/users/me/spaces/s1/spaceReadState`, { q: { updateMask: "lastReadTime" }, body: { lastReadTime: "2026-10-06T12:00:00.000Z" } }]], (a) => assert.equal(a.json.lastReadTime, "2026-10-06T12:00:00.000Z"));
row("chat_get_notification_setting", { space: "s1" }, [`GET ${CH}/users/me/spaces/s1/spaceNotificationSetting`], (a) => assert.equal(a.json.notificationSetting, "ALL"));
row("chat_set_notification_setting", { space: "s1", notification_setting: "FOR_YOU", mute_setting: "MUTED" }, [[`PATCH ${CH}/users/me/spaces/s1/spaceNotificationSetting`, { q: { updateMask: "notification_setting,mute_setting" }, body: { notificationSetting: "FOR_YOU", muteSetting: "MUTED" } }]], (a) => assert.deepEqual([a.json.notificationSetting, a.json.muteSetting], ["FOR_YOU", "MUTED"]));
row("chat_search_messages", { query: "budget", page_size: 5 }, [[`POST ${CH}/spaces/-/messages:search`, { body: { filter: "budget", pageSize: 5 } }]], (a) => assert.deepEqual([a.json.results[0].name, a.json.next_page_token], ["spaces/s1/messages/m1", "search-2"]));
row("chat_upload_attachment", { space: "s1", filename: "n.txt", content_base64: b64("note"), text: "see attached" }, [[`POST /upload/v1/spaces/s1/attachments:upload`, { q: { uploadType: "multipart" }, body: { filename: "n.txt" }, fn: (r) => assert.equal(r.media?.toString(), "note") }], [`POST ${CH}/spaces/s1/messages`, { body: { text: "see attached", attachment: [{ attachmentDataRef: { attachmentUploadToken: "up-token-1" }, contentName: "n.txt" }] } }]], (a) => assert.deepEqual([a.json.uploaded, a.json.bytes], ["n.txt", 4]));
row("chat_download_attachment", { message: "spaces/s1/messages/m1" }, [`GET ${CH}/spaces/s1/messages/m1`, [`GET ${CH}/media/res-1`, { q: { alt: "media" } }]], (a) => assert.equal(a.content[1].resource.text, "attachment bytes"));

// Forms
const FM = "/v1/forms";
const fbatch = (requests: unknown[], more: Check = {}): [string, Check] => [`POST ${FM}/form1:batchUpdate`, { body: { requests }, ...more }];
const PUBLISH = (accepting: boolean) => ({ publishSettings: { publishState: { isPublished: true, isAcceptingResponses: accepting } }, updateMask: "publishState" });
row("forms_create", { title: "Survey", description: "Quick survey", questions: [{ title: "Name", type: "short_text", required: true }, { title: "Color", type: "multiple_choice", options: ["Red", "Blue"], other: true }] }, [
  [`POST ${FM}`, { q: { unpublished: "false" }, body: { info: { title: "Survey", documentTitle: "Survey" } } }],
  [`POST ${FM}/form-new:batchUpdate`, { body: { requests: [
    { updateFormInfo: { info: { description: "Quick survey" }, updateMask: "description" } },
    { createItem: { item: { title: "Name", questionItem: { question: { required: true, textQuestion: { paragraph: false } } } }, location: { index: 0 } } },
    { createItem: { item: { title: "Color", questionItem: { question: { required: false, choiceQuestion: { type: "RADIO", options: [{ value: "Red" }, { value: "Blue" }, { isOther: true }] } } } }, location: { index: 1 } } },
  ] } }],
  [`POST ${FM}/form-new:setPublishSettings`, { body: PUBLISH(true) }],
], (a) => assert.deepEqual([a.json.formId, a.json.published, a.json.questions], ["form-new", true, 2]));
row("forms_create", { title: "Draft", publish: false }, [[`POST ${FM}`, { q: { unpublished: "true" }, body: { info: { title: "Draft", documentTitle: "Draft" } } }]], (a) => assert.deepEqual([a.json.formId, a.json.published], ["form-new", false]));
row("forms_set_publish_settings", { form_id: "form1", published: true, accepting_responses: false }, [[`POST ${FM}/form1:setPublishSettings`, { body: PUBLISH(false) }]], (a) => assert.equal(a.json.formId, "form1"));
row("forms_responder_url", { form_id: "form1" }, [`GET ${FM}/form1`], (a) => assert.deepEqual([a.json.responderUri, a.json.published], ["https://docs.google.com/forms/d/e/form1/viewform", true]));
row("forms_list", { max_results: 5 }, [[`GET ${DR}/files`, { q: { q: "mimeType = 'application/vnd.google-apps.form' and trashed = false", orderBy: "modifiedTime desc", pageSize: "5", ...ALL_DRIVES } }]], (a) => assert.equal(a.json.count, 2));
row("forms_get", { form_id: "form1" }, [`GET ${FM}/form1`], (a) => assert.deepEqual(names(a.json.items, "itemId"), ["i1", "i2"]));
row("forms_add_questions", { form_id: "form1", position: 1, questions: [{ title: "Age", type: "scale", low: 1, high: 5 }] }, [`GET ${FM}/form1`, fbatch([{ createItem: { item: { title: "Age", questionItem: { question: { required: false, scaleQuestion: { low: 1, high: 5 } } } }, location: { index: 1 } } }])], (a) => assert.deepEqual([a.json.startIndex, a.json.itemCount], [1, 3]));
row("forms_update_info", { form_id: "form1", title: "New title", description: "New text" }, [fbatch([{ updateFormInfo: { info: { title: "New title", description: "New text" }, updateMask: "title,description" } }])], (a) => assert.ok(Array.isArray(a.json.replies)));
row("forms_update_settings", { form_id: "form1", quiz_mode: true, email_collection: "VERIFIED" }, [fbatch([{ updateSettings: { settings: { quizSettings: { isQuiz: true }, emailCollectionType: "VERIFIED" }, updateMask: "quizSettings.isQuiz,emailCollectionType" } }])], (a) => assert.ok(Array.isArray(a.json.replies)));
row("forms_update_item", { form_id: "form1", index: 0, item: { title: "Full name" }, update_mask: "title" }, [`GET ${FM}/form1`, fbatch([{ updateItem: { item: { itemId: "i1", title: "Full name", questionItem: { question: { questionId: "q1", textQuestion: {} } } }, location: { index: 0 }, updateMask: "title" } }])], (a) => assert.ok(Array.isArray(a.json.replies)));
row("forms_move_item", { form_id: "form1", from_index: 0, to_index: 1 }, [fbatch([{ moveItem: { originalLocation: { index: 0 }, newLocation: { index: 1 } } }])], (a) => assert.ok(Array.isArray(a.json.replies)));
row("forms_delete_item", { form_id: "form1", index: 1 }, [fbatch([{ deleteItem: { location: { index: 1 } } }])], (a) => assert.ok(Array.isArray(a.json.replies)));
row("forms_batch_update", { form_id: "form1", requests: [{ deleteItem: { location: { index: 0 } } }], include_form_in_response: true }, [[`POST ${FM}/form1:batchUpdate`, { body: { requests: [{ deleteItem: { location: { index: 0 } } }], includeFormInResponse: true } }]], (a) => assert.equal(a.json.form.formId, "form1"));
row("forms_watch_create", { form_id: "form1", topic_name: "projects/p1/topics/t1", event_type: "RESPONSES", watch_id: "w9" }, [[`POST ${FM}/form1/watches`, { body: { watch: { eventType: "RESPONSES", target: { topic: { topicName: "projects/p1/topics/t1" } } }, watchId: "w9" } }]], (a) => assert.equal(a.json.id, "w9"));
row("forms_watch_list", { form_id: "form1" }, [`GET ${FM}/form1/watches`], (a) => assert.equal(a.json.watches[0].id, "w1"));
row("forms_watch_renew", { form_id: "form1", watch_id: "w1" }, [`POST ${FM}/form1/watches/w1:renew`], (a) => assert.equal(a.json.expireTime, "2026-10-13T00:00:00Z"));
row("forms_watch_delete", { form_id: "form1", watch_id: "w1" }, [`DELETE ${FM}/form1/watches/w1`], (a) => assert.equal(a.text, "{}"));
row("forms_list_responses", { form_id: "form1", since: "2026-10-01", max_results: 10 }, [`GET ${FM}/form1`, [`GET ${FM}/form1/responses`, { q: { pageSize: "10", filter: "timestamp > 2026-10-01T00:00:00.000Z" } }]], (a) => assert.deepEqual([a.json.count, a.json.responses[0].responseId, a.json.responses[0].answers], [1, "r1", { Name: "Ann", Color: "Blue" }]));
row("forms_get_response", { form_id: "form1", response_id: "r1" }, [`GET ${FM}/form1`, `GET ${FM}/form1/responses/r1`], (a) => assert.deepEqual(a.json.response.answers, { Name: "Ann", Color: "Blue" }));

// Drive transfer: three ways of calling the one operation
row("drive_transfer", { operation: "download_link", file_id: "file1", ttl_minutes: 10 }, [[`GET ${DR}/files/file1`, { q: { fields: "id,name,mimeType,size", supportsAllDrives: "true" } }]], (a) => {
  assert.match(a.json.url, /^https:\/\/mcp\.example\.test\/drive-transfer\/download\/[\w-]{20,}$/);
  assert.deepEqual([a.json.filename, a.json.size_bytes], ["File file1", 11]);
});
row("drive_transfer", { operation: "begin_upload", name: "big.bin", mime_type: "application/octet-stream", size: 5_000_000, parent_id: "folder1" }, [[`POST ${UP}`, { q: { uploadType: "resumable", supportsAllDrives: "true" }, body: { name: "big.bin", parents: ["folder1"] }, fn: (r) => assert.deepEqual([r.headers["x-upload-content-type"], r.headers["x-upload-content-length"]], ["application/octet-stream", "5000000"]) }]], (a) => assert.equal(a.json.session_uri, "https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=XYZ"));
const upload = (name: string, mimeType: string, data: string | Buffer): [string, Check] => [`POST ${UP}`, { q: { uploadType: "multipart", supportsAllDrives: "true" }, body: { name, parents: ["new-file"], mimeType }, fn: (r) => assert.deepEqual(r.media, Buffer.from(data)) }];
const folder = (name: string, parent?: string): [string, Check] => [`POST ${DR}/files`, { q: { supportsAllDrives: "true" }, body: { name, mimeType: "application/vnd.google-apps.folder", ...(parent ? { parents: [parent] } : {}) } }];
row("drive_transfer", { operation: "unzip", file_id: "zip1", parent_id: "folder1" }, [
  [`GET ${DR}/files/zip1`, { q: { fields: "name,mimeType,size", supportsAllDrives: "true" } }],
  [`GET ${DR}/files/zip1`, { q: { alt: "media", supportsAllDrives: "true" } }],
  folder("bundle", "folder1"),
  folder("docs", "new-file"),
  upload("readme.txt", "text/plain", ZIP_ENTRIES[1].data!),
  upload("top.png", "image/png", ZIP_ENTRIES[2].data!),
], (a) => assert.deepEqual([a.json.folder_name, a.json.file_count, a.json.directory_count], ["bundle", 2, 1]));

// ---------------------------------------------------------------------------------------------------

const accessOf = new Map(operations.map((o) => [o.name, o.access]));
const takesAccount = new Set(operations.filter((o) => o.inputSchema.properties?.account).map((o) => o.name));
/** One operation through the compact tool of its access class, as the account `work` unless told otherwise. */
const run = (name: string, args: Record<string, unknown> = {}, account = W) => call(RUN_TOOLS[accessOf.get(name)!], name, takesAccount.has(name) ? { account, ...args } : args);

interface Ran {
  access: string;
  row: Row;
  seen: Seen[];
  answer: Answer;
}
let ranAll: Promise<Map<string, Ran[]>> | undefined;
/** Runs every row once, in order; the other tests read what each operation sent. */
function runAll(): Promise<Map<string, Ran[]>> {
  return (ranAll ??= (async () => {
    const out = new Map<string, Ran[]>();
    for (const op of operations) {
      for (const r of rows[op.name] ?? []) {
        fake.take();
        const answer = await run(op.name, r.args);
        out.set(op.name, [...(out.get(op.name) ?? []), { access: op.access, row: r, seen: fake.take(), answer }]);
      }
    }
    return out;
  })());
}

test("every operation has a row and every row an operation", () => {
  const have = new Set(operations.map((o) => o.name));
  assert.deepEqual(operations.map((o) => o.name).filter((n) => !rows[n]?.length), [], "operations with no row");
  assert.deepEqual(Object.keys(rows).filter((n) => !have.has(n)), [], "rows with no operation");
});

test("every operation sends the requests its row names, with its own account's token", async () => {
  const ran = await runAll();
  const failures: string[] = [];
  const table = ["| operation | access | requests | result |", "|---|---|---|---|"];
  for (const op of operations) {
    for (const got of ran.get(op.name) ?? []) {
      try {
        assert.ok(!got.answer.isError, `${op.name} answered an error: ${got.answer.text.slice(0, 300)}`);
        compare(op.name, op.access, got.seen, got.row);
        try {
          got.row.answer?.(got.answer);
        } catch (e) {
          throw new Error(`${op.name}: the answer ${got.answer.text.slice(0, 120)} failed: ${(e as Error).message}`);
        }
      } catch (e) {
        failures.push((e as Error).message);
      }
      const sent = got.seen.map(line).join("<br>");
      table.push(`| ${op.name} | ${op.access} | ${sent.replace(/\|/g, "\\|")} | ${got.answer.text.slice(0, 80).replace(/[|\n]/g, " ")} |`);
    }
  }
  if (process.env.FEATURE_TABLE) fs.writeFileSync(process.env.FEATURE_TABLE, table.join("\n") + "\n");
  assert.deepEqual(failures, []);
});

// ---------------------------------------------------------------------------------------------------
// Two accounts

test("two accounts at once: every request carries the token of the account that asked", async () => {
  const reads = (a: string): Array<[string, Record<string, unknown>]> => [
    ["drive_get_metadata", { file_id: `${a}-file` }],
    ["docs_get_structure", { document_id: `${a}-doc` }],
    ["sheets_read_range", { spreadsheet_id: `${a}-sheet`, range: "Sheet1!A1:B2" }],
    ["slides_get_structure", { presentation_id: `${a}-deck` }],
    ["forms_get", { form_id: `${a}-form` }],
    ["calendar_get_event", { event_id: `${a}-event` }],
    ["gmail_read", { message_id: `${a}-msg` }],
    ["tasks_get", { list_id: "list1", task_id: `${a}-task` }],
    ["chat_get_space", { space: `${a}-space` }],
    ["contacts_get", { resource_name: `people/${a}-person` }],
    ["meet_get_space", { space: `${a}-space` }],
  ];
  fake.take();
  const answers = await Promise.all(["work", "home"].flatMap((a) => reads(a).map(async ([op, args]) => ({ a, op, got: await run(op, args, a) }))));
  for (const { a, op, got } of answers) assert.ok(!got.isError, `${op} as ${a}: ${got.text.slice(0, 200)}`);
  const seen = fake.take();
  const count: Record<string, number> = { work: 0, home: 0 };
  for (const r of seen) {
    const owner = /\b(work|home)-/.exec(r.path)?.[1];
    assert.ok(owner, `${line(r)} names no account`);
    assert.equal(r.token, TOKENS[owner as keyof typeof TOKENS], `${line(r)} carried the token of the other account`);
    count[owner]++;
  }
  assert.ok(count.work >= 11 && count.work === count.home, `each account sends the same requests: ${JSON.stringify(count)}`);
});

test("two accounts: each is its own mailbox, and a search over both keeps them apart", async () => {
  const profiles = await Promise.all(["work", "home"].map((a) => run("gmail_get_profile", {}, a)));
  assert.deepEqual(profiles.map((p) => p.json.emailAddress), ["me@example.com", "home@example.com"]);
  const off = fake.override((r) => (r.method === "GET" && r.path === `${GM}/messages` ? { messages: [{ id: `${r.token}-1`, threadId: "t1" }] } : undefined));
  try {
    fake.take();
    const a = await run("gmail_search_all", { query: "from:alice" });
    assert.deepEqual([names(a.json.work.results), names(a.json.home.results)], [["tok-work-1"], ["tok-home-1"]]);
    const fetched = fake.take().filter((r) => r.path.includes("/messages/tok-"));
    assert.ok(fetched.length >= 2);
    for (const r of fetched) assert.equal(r.token, /messages\/(tok-(?:work|home))-1/.exec(r.path)![1], `${line(r)} carried the token of the other account`);
  } finally {
    off();
  }
});

test("an account that is not connected is refused before any request is sent", async () => {
  fake.take();
  const a = await run("drive_get_metadata", { file_id: "file1" }, "nobody");
  assert.ok(a.isError);
  assert.match(a.text, /Account "nobody" not found/);
  assert.deepEqual(fake.take(), []);
});

// ---------------------------------------------------------------------------------------------------
// Shared drives

/** The Drive calls whose API takes supportsAllDrives: files and permissions. Export, revisions, comments, about and drives have no such parameter. */
const FILE_CALL = /^\/(upload\/)?drive\/v3\/files(\/[^/]+(\/(copy|permissions(\/[^/]+)?))?)?$/;

test("every Drive request for a file says supportsAllDrives, and every file list also includeItemsFromAllDrives", async () => {
  const ran = await runAll();
  const missing: string[] = [];
  const noFileCall: string[] = [];
  for (const op of operations) {
    const sent = (ran.get(op.name) ?? []).flatMap((x) => x.seen).filter((r) => r.host === "www.googleapis.com" && FILE_CALL.test(r.path));
    // drive_list_revisions and drive_download_revision use only the revisions API, which has no such parameter.
    if (op.name.startsWith("drive_") && /"(file_id|folder_id)"/.test(JSON.stringify(op.inputSchema)) && !sent.length && !/revision/.test(op.name)) noFileCall.push(op.name);
    for (const got of ran.get(op.name) ?? []) {
      for (const r of got.seen.filter((r) => r.host === "www.googleapis.com" && FILE_CALL.test(r.path))) {
        if (r.query.supportsAllDrives?.[0] !== "true") missing.push(`${op.name}: ${line(r)} sends no supportsAllDrives`);
        if (r.method === "GET" && r.path === "/drive/v3/files" && r.query.includeItemsFromAllDrives?.[0] !== "true") missing.push(`${op.name}: ${line(r)} sends no includeItemsFromAllDrives`);
      }
    }
  }
  assert.deepEqual(noFileCall, [], "Drive operations with a file or folder that sent no files or permissions request, so nothing was checked");
  assert.deepEqual(missing, []);
});

test("a download to a local path sends supportsAllDrives on the file request and writes the bytes", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "every-feature-"));
  try {
    const dest = path.join(dir, "out.pdf");
    fake.take();
    const got = await callLocal(RUN_TOOLS.write, "drive_download", { account: W, file_id: "file1", destination_path: dest });
    assert.ok(!got.isError, got.text.slice(0, 200));
    assert.deepEqual(got.json, { path: dest, byteCount: 12 });
    assert.equal(fs.readFileSync(dest, "utf8"), "%PDF-1.4 abc");
    const seen = fake.take();
    assert.deepEqual(seen.map((r) => [line(r), r.query.alt?.[0], r.query.supportsAllDrives?.[0]]), [[`GET ${DR}/files/file1`, "media", "true"]]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------------------------------
// Large answers

test("a long mail thread and a big sheet range come back whole, as valid JSON", async () => {
  const bodyOf = (i: number) => `Message ${i}\n${"Café ☕ line of text. ".repeat(70)}end ${i}`;
  const messages = Array.from({ length: 400 }, (_, i) => {
    const m = gmailMessage(`b${i}`, "t-big");
    m.payload.parts[0].body.data = Buffer.from(bodyOf(i)).toString("base64url");
    return m;
  });
  const cell = (row: number, col: number) => `r${row}c${col}`;
  const values = Array.from({ length: 5000 }, (_, r) => Array.from({ length: 26 }, (_, c) => cell(r, c)));
  const off = fake.override((r) => {
    if (r.path === `${GM}/threads/t-big`) return { id: "t-big", messages };
    if (r.path.startsWith("/v4/spreadsheets/sheet-big/values/")) return { range: "Sheet1!A1:Z5000", majorDimension: "ROWS", values };
  });
  try {
    const thread = await run("gmail_read_thread", { thread_id: "t-big" });
    assert.ok(!thread.isError, thread.text.slice(0, 200));
    assert.ok(thread.text.length > 400 * 1500, `the answer is ${thread.text.length} characters`);
    assert.equal(thread.json.length, 400);
    thread.json.forEach((m: any, i: number) => assert.deepEqual([m.id, m.body], [`b${i}`, bodyOf(i)]));
    const sheet = await run("sheets_read_range", { spreadsheet_id: "sheet-big", range: "Sheet1!A1:Z5000" });
    assert.ok(!sheet.isError, sheet.text.slice(0, 200));
    assert.deepEqual(sheet.json.values, values);
  } finally {
    off();
  }
});

test("an inline download over 10 MB is refused with its reason and never fetched; one at the limit comes back whole", async () => {
  const file = (id: string, size: number) => fake.override((r) => (r.method === "GET" && r.path === `/drive/v3/files/${id}` && r.query.alt?.[0] !== "media" ? driveFile(id, { name: `${id}.bin`, mimeType: "application/octet-stream", size: String(size) }) : undefined));
  const exact = Buffer.alloc(INLINE_MAX_BYTES, "0123456789abcdef");
  const offBig = file("big1", INLINE_MAX_BYTES + 1);
  const offExact = file("exact1", INLINE_MAX_BYTES);
  const offBytes = fake.override((r) => (r.path === "/drive/v3/files/exact1" && r.query.alt?.[0] === "media" ? new Reply(200, {}, { bytes: exact }) : undefined));
  try {
    fake.take();
    const big = await run("drive_download", { file_id: "big1" });
    assert.ok(big.isError);
    assert.match(big.text, new RegExp(`big1\\.bin is ${INLINE_MAX_BYTES + 1} bytes, over the ${INLINE_MAX_BYTES}-byte inline limit`));
    assert.ok(fake.take().every((r) => r.query.alt?.[0] !== "media"), "the file itself was fetched");
    const ok = await run("drive_download", { file_id: "exact1" });
    assert.ok(!ok.isError, ok.text.slice(0, 200));
    assert.equal(ok.content[1].resource.blob, exact.toString("base64"));
  } finally {
    offBig();
    offExact();
    offBytes();
  }
  const big = await run("drive_upload", { content_base64: Buffer.alloc(INLINE_MAX_BYTES + 1).toString("base64"), name: "big.bin" });
  assert.ok(big.isError);
  assert.match(big.text, /over the \d+-byte inline limit/);
});

test("a long list reports its next page token and takes it back; chat messages follow the pages themselves", async () => {
  fake.take();
  const first = await run("drive_list_folder", { folder_id: "folder1" });
  assert.equal(first.json.nextPageToken, "page-2");
  const second = await run("drive_list_folder", { folder_id: "folder1", page_token: "page-2" });
  assert.equal(second.json.nextPageToken ?? null, null);
  assert.deepEqual(fake.take().map((r) => r.query.pageToken?.[0]), [undefined, "page-2"]);

  const page = (token?: string) => (token === "p3" ? [5, 6] : token === "p2" ? [3, 4] : [1, 2]);
  const off = fake.override((r) => {
    if (r.path !== "/v1/spaces/s-paged/messages") return undefined;
    const token = r.query.pageToken?.[0];
    return { messages: page(token).map((n) => ({ name: `spaces/s-paged/messages/m${n}`, text: `Message ${n}`, createTime: "2026-10-06T10:00:00Z" })), nextPageToken: token === "p3" ? undefined : token === "p2" ? "p3" : "p2" };
  });
  try {
    const all = await run("chat_list_messages", { space: "s-paged", max_results: 25 });
    assert.deepEqual(names(all.json, "name"), [1, 2, 3, 4, 5, 6].map((n) => `spaces/s-paged/messages/m${n}`));
    assert.deepEqual(fake.take().map((r) => r.query.pageToken?.[0]), [undefined, "p2", "p3"]);
    const some = await run("chat_list_messages", { space: "s-paged", max_results: 3 });
    assert.equal(some.json.length, 3);
    assert.deepEqual(fake.take().map((r) => r.query.pageToken?.[0]), [undefined, "p2"]);
  } finally {
    off();
  }
});

// ---------------------------------------------------------------------------------------------------
// A send

test("a send is one request with the right recipients, subject and body", async () => {
  const subject = "Réunion – 5 € 日本語 ☕";
  const body = "Café ☕ 日本語\nsecond line";
  fake.take();
  const sent = await run("gmail_send", { to: "bob@example.com", cc: "cc1@example.com, cc2@example.com", bcc: "bcc@example.com", subject, body });
  assert.ok(!sent.isError, sent.text);
  const seen = fake.take();
  assert.deepEqual(seen.map(line), [`POST ${GM}/messages/send`]);
  const m = mime(seen[0]);
  assert.deepEqual([m.headers.to, m.headers.cc, m.headers.bcc, m.headers.subject, m.text], ["bob@example.com", "cc1@example.com, cc2@example.com", "bcc@example.com", subject, body.replace(/\n/g, "\r\n")]);
  assert.ok(!/[^\x00-\x7f]/.test(m.rawHead), "a header was written as raw UTF-8");
});

test("a draft keeps a non-ASCII subject encoded, attachment bytes intact, and a reply in its thread", async () => {
  const bytes = Buffer.from(Array.from({ length: 256 * 40 }, (_, i) => i % 256));
  fake.take();
  const made = await run("gmail_draft", { to: "bob@example.com", subject: "Réunion – 日本語", body: "Café", attachments: [{ filename: "Rapport – 日本.bin", content_base64: bytes.toString("base64"), mime_type: "application/octet-stream" }] });
  assert.ok(!made.isError, made.text);
  const [post, ...extra] = fake.take();
  assert.deepEqual([line(post), extra.length], [`POST ${GM}/drafts`, 0]);
  const m = parseMime(post.body.message.raw);
  assert.ok(!/[^\x00-\x7f]/.test(m.rawHead), "a header was written as raw UTF-8");
  assert.deepEqual([m.headers.subject, m.text], ["Réunion – 日本語", "Café"]);
  assert.deepEqual(m.attachments.map((x) => [x.filename, x.data.equals(bytes)]), [["Rapport – 日本.bin", true]]);

  const reply = { to: "alice@example.com", subject: "Re: Subject of m1", body: "Thanks", reply_to_message_id: "m1" };
  for (const [op, args, method] of [["gmail_draft", reply, "POST"], ["gmail_update_draft", { draft_id: "d1", ...reply }, "PUT"]] as const) {
    const r = await run(op, args);
    assert.ok(!r.isError, r.text);
    const seen = fake.take();
    assert.deepEqual(seen.map(line), [`GET ${GM}/messages/m1`, `${method} ${GM}/drafts${method === "PUT" ? "/d1" : ""}`], op);
    const message = seen[1].body.message as { raw: string; threadId: string };
    const h = parseMime(message.raw).headers;
    assert.deepEqual([message.threadId, h["in-reply-to"], h.references], ["t1", "<m1@mail.example.com>", "<m0@mail.example.com> <m1@mail.example.com>"], op);
  }
});

test("a line break in a recipient is refused before any request; in a subject it never adds a header", async () => {
  const evil = "evil@example.com";
  const base = { to: "bob@example.com", subject: "Hi", body: "x" };
  for (const op of ["gmail_send", "gmail_draft"]) {
    for (const field of ["to", "cc", "bcc"]) {
      for (const value of [`bob@example.com\nBcc: ${evil}`, `bob@example.com\r\nBcc: ${evil}`]) {
        fake.take();
        const got = await run(op, { ...base, [field]: value });
        assert.ok(got.isError && new RegExp(`${field}.*line break`).test(got.text), `${op} ${field}: ${got.text.slice(0, 200)}`);
        assert.deepEqual(fake.take(), [], `${op} ${field} sent a request`);
      }
    }
    fake.take();
    const got = await run(op, { ...base, subject: `Hi\nBcc: ${evil}` });
    assert.ok(!got.isError, got.text);
    const [r] = fake.take();
    const m = parseMime(op === "gmail_send" ? r.body.raw : r.body.message.raw);
    assert.ok(!/^bcc:/im.test(m.rawHead), `${op}: a subject with a line break added a Bcc header`);
    assert.equal(m.headers.subject, `Hi\nBcc: ${evil}`);
  }
});

test("a send that fails or times out is sent once: neither we nor the library repeat it", async () => {
  const sends: Array<[string, Record<string, unknown>, string]> = [
    ["gmail_send", { to: "bob@example.com", subject: "Hi", body: "x" }, `POST ${GM}/messages/send`],
    ["gmail_send_draft", { draft_id: "d1" }, `POST ${GM}/drafts/send`],
    ["chat_post_message", { space: "s1", text: "Hello" }, "POST /v1/spaces/s1/messages"],
  ];
  const attempts = async (op: string, args: Record<string, unknown>, answer: unknown) => {
    const off = fake.override((r) => (r.method === "POST" || r.path === `${GM}/profile` ? answer : undefined));
    try {
      fake.take();
      const got = await run(op, args);
      return { got, seen: fake.take() };
    } finally {
      off();
    }
  };
  // Control: the library does repeat a read that fails, so a single request below means something.
  const read = await attempts("gmail_get_profile", {}, error(503, "backend gone"));
  assert.ok(read.got.isError && read.seen.length > 1, `a failed read should be repeated; it sent ${read.seen.length}`);

  for (const [op, args, key] of sends) {
    for (const status of [500, 503, 429]) {
      const { got, seen } = await attempts(op, args, error(status, `backend gone ${status}`));
      assert.ok(got.isError, `${op} ${status} should be an error`);
      assert.match(got.text, new RegExp(`backend gone ${status}`), `${op} ${status}`);
      assert.deepEqual(seen.map(line), [key], `${op} answered ${status}`);
    }
    const before = requestTimeouts.ms;
    requestTimeouts.ms = 100;
    try {
      const { got, seen } = await attempts(op, args, hang());
      assert.ok(got.isError && /did not answer/.test(got.text) && /check before repeating/.test(got.text), `${op} timeout: ${got.text.slice(0, 200)}`);
      assert.deepEqual(seen.map(line), [key], `${op} timed out`);
    } finally {
      requestTimeouts.ms = before;
    }
  }
});

test("a send refused with 401 or 403 is repeated once after a renewal; one still refused is not repeated again", async () => {
  const send = { to: "bob@example.com", subject: "Hi", body: "x" };
  const key = `POST ${GM}/messages/send`;
  for (const status of [401, 403]) {
    let refused = 1;
    let accepted = 0;
    const off = fake.override((r) => {
      if (line(r) !== key) return undefined;
      if (refused-- > 0) return error(status, "Request had invalid authentication credentials");
      accepted++;
      return undefined;
    });
    try {
      fake.take();
      const got = await run("gmail_send", send);
      assert.ok(!got.isError, `${status}: ${got.text.slice(0, 200)}`);
      const seen = fake.take();
      assert.deepEqual(seen.map(line), [key, "POST /token", key], `answered ${status}`);
      assert.deepEqual([seen[0].token, seen[2].token, accepted], ["tok-work", "tok-renewed", 1], `answered ${status}`);
    } finally {
      off();
    }
  }
  const off = fake.override((r) => (line(r) === key ? error(401, "Request had invalid authentication credentials") : undefined));
  try {
    fake.take();
    const got = await run("gmail_send", send);
    assert.ok(got.isError);
    assert.deepEqual(fake.take().map(line), [key, "POST /token", key], "a send still refused after the renewal");
  } finally {
    off();
  }
});
