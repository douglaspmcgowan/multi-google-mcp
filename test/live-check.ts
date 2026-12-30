/**
 * live:check tries every Google operation that can safely be tried on a real sign-in and prints what worked.
 *
 *   npm run live:check -- --account personal            only the operations that read
 *   npm run live:check -- --account personal --write    also makes its own test items, uses every write and delete
 *                                                       operation on them, reads each change back, removes them all
 *   npm run live:check -- --all-accounts [--write]      the same for every signed-in account
 *   npm run live:check -- --account personal --remove-space <id>    removes a Chat space an earlier run left behind
 *
 * One line per operation: ok, failed, skipped or not run, its name, milliseconds, and Google's message for a failure.
 * Nothing from the account is printed but its label, in the sign-in command. Exit 1 when anything failed or an item could not be removed.
 * The file name keeps it out of `npm test`; the proof against a fake Google is in the pull request.
 */
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { people } from "@googleapis/people";
import { OAuth2Client } from "google-auth-library";
import { getAuthenticatedClient } from "../src/auth.js";
import { getAccountNames, loadConfig, READ_ONLY_SCOPES, SCOPES, shortScopeName } from "../src/config.js";
import { grantedScopes, reauthCommand, SCOPE } from "../src/scopes.js";
import { accountsTool, allTools, createMcpServer } from "../src/server.js";
import { spaceName } from "../src/tools/chat.js";

/** Whether Google took, or may have taken, a change since this was last set to false. A plain refusal (4xx) is not one. */
const sent = { change: false };
function watchChanges(): () => void {
  const proto = OAuth2Client.prototype as any;
  const original = proto.requestAsync;
  proto.requestAsync = async function (opts: any, retried?: boolean) {
    const change = !/^(GET|HEAD)$/i.test(opts?.method ?? "GET");
    try {
      const res = await original.call(this, opts, retried);
      if (change) sent.change = true;
      return res;
    } catch (e: any) {
      const status = Number(e?.response?.status ?? e?.status);
      if (change && !(status >= 400 && status < 500 && status !== 408)) sent.change = true;
      throw e;
    }
  };
  return () => void (proto.requestAsync = original);
}

type Args = Record<string, unknown>;
type Ctx = Record<string, any>;
type Status = "ok" | "failed" | "skipped" | "not run";
interface Rec { status: Status; ms: number; msg: string }
type Ask = (op: string, args: Args) => Promise<any>;

/** What a step reads back: the text must (or, with `not`, must not) appear in the answer of `op`, or in the step's own answer. */
interface Back {
  see: string | ((text: string) => boolean);
  op?: string;
  args?: Args;
  not?: boolean;
  /** Another refusal that also means the item is gone. */
  gone?: RegExp;
}
interface Helpers {
  /** Remembers an id the answer carried, and that this run made it. */
  set(key: string, id: unknown): void;
  /** `set`, and remembers how to remove the item at the end. */
  keep(kind: string, key: string, id: unknown, op: string, args: (c: Ctx) => Args): void;
}
interface Step {
  op: string;
  needs: string[];
  args: (c: Ctx, ask: Ask) => Args | Promise<Args>;
  then?: (answer: any, c: Ctx, h: Helpers) => void;
  back?: (c: Ctx) => Back;
  /** The kept item this step removes, or brings back. */
  gone?: string;
  revive?: string;
}

/** How the title of everything this script makes begins. */
const TITLE = "multi-google live check";

const USAGE = [
  "Usage: npm run live:check -- --account <name> [--write]",
  "       npm run live:check -- --all-accounts [--write]",
  "       npm run live:check -- --account <name> --remove-space <id>",
  "Without --write only operations that read are run. --write also makes its own test items titled",
  `"${TITLE} <UTC time>", uses every write and delete operation on them, reads each change back,`,
  "and removes them. Account settings, ownership, sharing with people and anything that notifies someone are never run.",
  "Without the permission chat.delete the Chat writes are skipped, because the space they make could not be removed.",
  "--remove-space deletes a Chat space an earlier run left behind, by the id it printed, and refuses any other space.",
].join("\n");

// ---------- what is never run ----------

const SETTINGS = "changes account settings";
const NOT_RUN: Record<string, string> = {
  gmail_create_filter: SETTINGS, gmail_delete_filter: SETTINGS, gmail_set_vacation: SETTINGS, gmail_update_imap: SETTINGS,
  gmail_update_pop: SETTINGS, gmail_update_signature: SETTINGS, gmail_update_language: SETTINGS,
  drive_transfer_ownership: "hands a file to another person", drive_share: "gives a file to another person",
  calendar_share_calendar: "changes who can see a calendar", calendar_unshare_calendar: "changes who can see a calendar",
  calendar_rsvp: "answers an invitation the script did not create",
  chat_add_members: "adds another person", chat_remove_member: "removes another person", chat_update_member_role: "changes another person",
  chat_create_group_chat: "adds other people", chat_find_or_create_dm: "may message another person",
  forms_watch_create: "needs a Pub/Sub topic", forms_watch_renew: "needs a Pub/Sub topic", forms_watch_delete: "needs a Pub/Sub topic",
  contacts_copy_other_to_my_contacts: "copies a contact the script did not create",
  meet_create_space: "a Meet space cannot be deleted", meet_update_space: "changes a Meet space the script did not create",
  meet_end_active_conference: "ends a meeting the script did not start",
};

// ---------- reads ----------

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const iso = (ms: number) => new Date(Date.now() + ms).toISOString();
const b64 = (s: string) => Buffer.from(s).toString("base64");
const mime = (kind: string) => ({ query: `mimeType = 'application/vnd.google-apps.${kind}' and trashed = false`, max_results: 1 });

/** Ids the reads need, found in the account itself: [operation, arguments, what to remember from the answer]. */
const FIND: Array<[string, (c: Ctx) => Args, (a: any, c: Ctx) => void, string[]?]> = [
  ["gmail_get_profile", () => ({}), (a, c) => { c.self = a.emailAddress; c.history = a.historyId; }],
  ["gmail_search", () => ({ query: "in:anywhere", max_results: 1 }), (a, c) => { c.msg = a[0].id; c.thread = a[0].thread_id; }],
  ["gmail_list_forwarding_addresses", () => ({}), (a, c) => { c.forward = a.forwardingAddresses[0].forwardingEmail; }],
  ["calendar_list_events", () => ({ max_results: 50, time_min: iso(-30 * DAY) }), (a, c) => {
    c.event = a[0].id;
    c.recurring = a.find((e: any) => e.recurring_event_id)?.recurring_event_id;
  }],
  ["meet_list_conference_records", () => ({ page_size: 1 }), (a, c) => { c.conference = a.conference_records[0].name; c.meet_space = a.conference_records[0].space; }],
  ["meet_list_participants", (c) => ({ conference_record: c.conference, page_size: 1 }), (a, c) => { c.participant = a.participants[0].name; }, ["conference"]],
  ["meet_list_transcripts", (c) => ({ conference_record: c.conference, page_size: 1 }), (a, c) => { c.transcript = a.transcripts[0].name; }, ["conference"]],
  ["drive_search", () => mime("document"), (a, c) => { c.doc = a[0].id; }],
  ["drive_search", () => mime("spreadsheet"), (a, c) => { c.sheet = a[0].id; }],
  ["drive_search", () => mime("presentation"), (a, c) => { c.deck = a[0].id; }],
  ["drive_search", () => ({ query: "trashed = false and mimeType != 'application/vnd.google-apps.folder'", max_results: 1 }), (a, c) => { c.file = a[0].id; }],
  ["docs_read_markdown", (c) => ({ document_id: c.doc }), (a, c) => { c.heading = /^#{1,6}\s+(.+)$/m.exec(String(a))?.[1]; }, ["doc"]],
  ["slides_get_structure", (c) => ({ presentation_id: c.deck }), (a, c) => { c.slide = a.slides[0].objectId; }, ["deck"]],
  ["forms_list", () => ({ max_results: 1 }), (a, c) => { c.form = a.forms[0].id; }],
  ["forms_list_responses", (c) => ({ form_id: c.form, max_results: 1 }), (a, c) => { c.response = a.responses[0].responseId; }, ["form"]],
  ["tasks_list_lists", () => ({}), (a, c) => { c.tasklist = a[0].id; }],
  ["tasks_list", (c) => ({ list_id: c.tasklist, max_results: 1, show_completed: true }), (a, c) => { c.task = a[0].id; }, ["tasklist"]],
  ["contacts_list", () => ({ page_size: 1 }), (a, c) => { c.contact = a.contacts[0].resourceName; }],
  ["chat_list_spaces", () => ({ max_results: 1 }), (a, c) => { c.space = a[0].name; }],
  ["chat_list_messages", (c) => ({ space: c.space, max_results: 50 }), (a, c) => {
    c.message = a[0].name;
    c.attachment = a.find((m: any) => m.attachments?.length)?.name;
  }, ["space"]],
];

/** What a missing id means, for the skipped line. */
const WHAT: Record<string, string> = {
  msg: "message", thread: "thread", history: "history id", forward: "forwarding address", event: "calendar event", recurring: "recurring event",
  conference: "conference record", meet_space: "Meet space", participant: "meeting participant", transcript: "transcript", doc: "Google Doc",
  sheet: "Google Sheet", deck: "Google Slides deck", file: "Drive file", slide: "slide", heading: "heading in the first Doc", form: "Google Form",
  response: "form response", tasklist: "task list", task: "task", contact: "contact", space: "Chat space", message: "Chat message", attachment: "Chat attachment",
};

/** Every operation of access "read": [operation, ids it needs, arguments]. */
const READS: Array<[string, string[], ((c: Ctx) => Args)?]> = [
  ["google_list_accounts", []],
  ["gmail_get_profile", []], ["gmail_list_labels", []], ["gmail_list_drafts", [], () => ({ max_results: 1 })],
  ["gmail_search", [], () => ({ query: "in:anywhere", max_results: 1 })],
  ["gmail_search_all", [], (c) => ({ query: "in:anywhere", accounts: [c.account], max_results: 1 })],
  ["gmail_read", ["msg"], (c) => ({ message_id: c.msg })], ["gmail_read_thread", ["thread"], (c) => ({ thread_id: c.thread })],
  ["gmail_list_attachments", ["msg"], (c) => ({ message_id: c.msg })],
  ["gmail_list_filters", []], ["gmail_get_vacation", []], ["gmail_get_imap", []], ["gmail_get_pop", []], ["gmail_get_language", []],
  ["gmail_get_auto_forwarding", []], ["gmail_list_send_as", []], ["gmail_list_forwarding_addresses", []],
  ["gmail_get_forwarding_address", ["forward"], (c) => ({ forwarding_email: c.forward })],
  ["gmail_list_history", ["history"], (c) => ({ start_history_id: c.history, max_results: 1 })],
  ["calendar_list_calendars", []], ["calendar_list_events", [], () => ({ max_results: 1 })],
  ["calendar_get_event", ["event"], (c) => ({ event_id: c.event })],
  ["calendar_list_instances", ["recurring"], (c) => ({ event_id: c.recurring, max_results: 1 })],
  ["calendar_search_events", [], () => ({ q: "a", max_results: 1 })], ["calendar_list_acl", []], ["calendar_list_colors", []], ["calendar_get_settings", []],
  ["calendar_freebusy", [], (c) => ({ accounts: [c.account], time_min: iso(0), time_max: iso(DAY) })],
  ["meet_list_conference_records", [], () => ({ page_size: 1 })],
  ["meet_get_conference_record", ["conference"], (c) => ({ conference_record: c.conference })],
  ["meet_list_participants", ["conference"], (c) => ({ conference_record: c.conference, page_size: 1 })],
  ["meet_list_participant_sessions", ["participant"], (c) => ({ participant: c.participant, page_size: 1 })],
  ["meet_list_recordings", ["conference"], (c) => ({ conference_record: c.conference, page_size: 1 })],
  ["meet_list_transcripts", ["conference"], (c) => ({ conference_record: c.conference, page_size: 1 })],
  ["meet_list_transcript_entries", ["transcript"], (c) => ({ transcript: c.transcript, page_size: 1 })],
  ["meet_get_space", ["meet_space"], (c) => ({ space: c.meet_space })],
  ["drive_search", [], () => ({ query: "trashed = false", max_results: 1 })],
  ["drive_get_metadata", ["file"], (c) => ({ file_id: c.file })], ["drive_get_permissions", ["file"], (c) => ({ file_id: c.file })],
  ["drive_list_revisions", ["file"], (c) => ({ file_id: c.file, page_size: 1 })],
  ["drive_list_folder", [], () => ({ folder_id: "root", page_size: 1 })],
  ["drive_list_recent", [], () => ({ folder_id: "root", since: iso(-7 * DAY), recursive: false, max_results: 1, max_folders: 1 })],
  ["drive_list_shared_drives", [], () => ({ page_size: 1 })], ["drive_get_storage_quota", []],
  ["docs_get_structure", ["doc"], (c) => ({ document_id: c.doc })], ["docs_list_tabs", ["doc"], (c) => ({ document_id: c.doc })],
  ["docs_read_markdown", ["doc"], (c) => ({ document_id: c.doc })],
  ["docs_heading_link", ["doc", "heading"], (c) => ({ document_id: c.doc, heading: c.heading })],
  ["docs_list_comments", ["doc"], (c) => ({ file_id: c.doc, max_results: 1 })],
  ["sheets_get_structure", ["sheet"], (c) => ({ spreadsheet_id: c.sheet })],
  ["sheets_read_range", ["sheet"], (c) => ({ spreadsheet_id: c.sheet, range: "A1:B2" })],
  ["sheets_find", ["sheet"], (c) => ({ spreadsheet_id: c.sheet, range: "A1:B2", query: "a", max_results: 1 })],
  ["slides_get_structure", ["deck"], (c) => ({ presentation_id: c.deck })], ["slides_read_text", ["deck"], (c) => ({ presentation_id: c.deck })],
  ["slides_get_thumbnail", ["deck", "slide"], (c) => ({ presentation_id: c.deck, slide_id: c.slide, size: "small" })],
  ["forms_list", [], () => ({ max_results: 1 })], ["forms_get", ["form"], (c) => ({ form_id: c.form })],
  ["forms_responder_url", ["form"], (c) => ({ form_id: c.form })], ["forms_watch_list", ["form"], (c) => ({ form_id: c.form })],
  ["forms_list_responses", ["form"], (c) => ({ form_id: c.form, max_results: 1 })],
  ["forms_get_response", ["form", "response"], (c) => ({ form_id: c.form, response_id: c.response })],
  ["tasks_list_lists", []], ["tasks_list", ["tasklist"], (c) => ({ list_id: c.tasklist, max_results: 1 })],
  ["tasks_get", ["tasklist", "task"], (c) => ({ list_id: c.tasklist, task_id: c.task })],
  ["contacts_list", [], () => ({ page_size: 1 })], ["contacts_get", ["contact"], (c) => ({ resource_name: c.contact })],
  ["contacts_search", [], () => ({ query: "a", max_results: 1 })], ["contacts_list_groups", []],
  ["contacts_search_directory", [], () => ({ query: "a", page_size: 1 })], ["contacts_list_directory", [], () => ({ page_size: 1 })],
  ["chat_list_spaces", [], () => ({ max_results: 1 })], ["chat_get_space", ["space"], (c) => ({ space: c.space })],
  ["chat_list_members", ["space"], (c) => ({ space: c.space, max_results: 1 })],
  ["chat_list_messages", ["space"], (c) => ({ space: c.space, max_results: 1 })],
  ["chat_get_message", ["message"], (c) => ({ message: c.message })],
  ["chat_list_reactions", ["message"], (c) => ({ message: c.message, max_results: 1 })],
  ["chat_list_pins", ["space"], (c) => ({ space: c.space, page_size: 1 })],
  ["chat_get_read_state", ["space"], (c) => ({ space: c.space })], ["chat_get_notification_setting", ["space"], (c) => ({ space: c.space })],
  ["chat_search_messages", [], () => ({ query: "a", page_size: 1 })],
  ["chat_download_attachment", ["attachment"], (c) => ({ message: c.attachment })],
];

// ---------- writes: each step uses one operation on an item this run made ----------

/** Operations that remove something. Only `remove` may call them, and only on ids this run made. */
const REMOVERS = new Set([
  "gmail_trash", "gmail_delete_draft", "gmail_delete_label", "calendar_delete_event", "calendar_delete_calendar", "drive_trash", "drive_unshare",
  "docs_delete_comment", "docs_delete_tab", "sheets_delete_tab", "sheets_clear_range", "slides_delete_slide", "forms_delete_item", "tasks_delete",
  "tasks_clear_completed", "tasks_delete_list", "contacts_delete", "contacts_remove_from_group", "chat_delete_message", "chat_delete_space",
  "chat_remove_reaction", "chat_unpin_message",
]);
const GROUP_DELETE = "contactGroups.delete"; // no operation deletes a contact group
const LOCAL_PATHS = ["destination_path", "dest_dir", "file_path", "source_path", "attachment_paths"];
const LITERAL = new Set(["confirm_title", "range"]); // arguments of a removal that are not ids

const S = (op: string, needs: string[], args: Step["args"], more: Partial<Step> = {}): Step => ({ op, needs, args, ...more });
const idIn = (answer: unknown, word: string) => new RegExp(`${word} ID: ([^\\s.]+)`).exec(String(answer))?.[1];

function buildSteps(T: string): Step[] {
  const FILE = { filename: "check.txt", content_base64: b64("live check file"), mime_type: "text/plain" };
  const keepDraft = (key: string) => (a: any, c: Ctx, h: Helpers) => h.keep("Gmail draft", key, idIn(a, "Draft"), "gmail_delete_draft", (c) => ({ draft_id: c[key] }));
  const keepMail = (key: string, id: (a: any) => unknown) => (a: any, c: Ctx, h: Helpers) => h.keep("Gmail message", key, id(a), "gmail_trash", (c) => ({ message_ids: [c[key]] }));
  const keepCal = (key: string) => (a: any, c: Ctx, h: Helpers) => h.keep("calendar", key, a.id, "calendar_delete_calendar", (c) => ({ calendar_id: c[key] }));
  const keepFile = (kind: string, key: string, id: (a: any) => unknown = (a) => a.id) => (a: any, c: Ctx, h: Helpers) => h.keep(kind, key, id(a), "drive_trash", (c) => ({ file_id: c[key] }));
  const meta = (key: string, see: string): ((c: Ctx) => Back) => (c) => ({ see, op: "drive_get_metadata", args: { file_id: c[key] } });
  const inFolder = (key: string): ((c: Ctx) => Back) => (c) => ({ see: c[key], op: "drive_list_folder", args: { folder_id: c.folder, page_size: 100 } });
  const labels = (see: string | ((c: Ctx) => string), not = false) => (c: Ctx): Back => ({ see: typeof see === "string" ? see : see(c), op: "gmail_list_labels", not });
  const mail = (key: string, see: string, not = false) => (c: Ctx): Back => ({ see, op: "gmail_read", args: { message_id: c[key] }, not });
  const drafts = (key: string, not = false) => (c: Ctx): Back => ({ see: c[key], op: "gmail_list_drafts", args: { max_results: 100 }, not });
  const event = (cal: string, see: string) => (c: Ctx): Back => ({ see, op: "calendar_get_event", args: { calendar_id: c[cal], event_id: c.ev } });
  const events = (cal: string, key: string, not = false) => (c: Ctx): Back => ({ see: c[key], op: "calendar_list_events", args: { calendar_id: c[cal], time_min: iso(-DAY), max_results: 50 }, not });
  const calendars = (see: (c: Ctx) => string, not = false) => (c: Ctx): Back => ({ see: see(c), op: "calendar_list_calendars", not });
  const perms = (see: (c: Ctx) => string, not = false) => (c: Ctx): Back => ({ see: see(c), op: "drive_get_permissions", args: { file_id: c.text }, not });
  const docText = (see: string, tab = "ntab2") => (c: Ctx): Back => ({ see, op: "docs_read_markdown", args: { document_id: c.ndoc, tab_id: c[tab] } });
  const tabs = (see: (c: Ctx) => string, not = false) => (c: Ctx): Back => ({ see: see(c), op: "docs_list_tabs", args: { document_id: c.ndoc }, not });
  const comments = (see: string | ((c: Ctx) => string), not = false) => (c: Ctx): Back => ({ see: typeof see === "string" ? see : see(c), op: "docs_list_comments", args: { file_id: c.ndoc, include_resolved: true, max_results: 100 }, not });
  const cells = (see: string, range = "Check!A1:B6", not = false) => (c: Ctx): Back => ({ see, op: "sheets_read_range", args: { spreadsheet_id: c.nsheet, range }, not });
  const sheet = (see: (c: Ctx) => string, not = false) => (c: Ctx): Back => ({ see: see(c), op: "sheets_get_structure", args: { spreadsheet_id: c.nsheet }, not });
  const deckText = (see: string) => (c: Ctx): Back => ({ see, op: "slides_read_text", args: { presentation_id: c.ndeck } });
  const deck = (see: (c: Ctx) => string | ((text: string) => boolean), not = false) => (c: Ctx): Back => ({ see: see(c), op: "slides_get_structure", args: { presentation_id: c.ndeck }, not });
  const form = (see: string | ((text: string) => boolean), not = false) => (c: Ctx): Back => ({ see, op: "forms_get", args: { form_id: c.nform }, not });
  const lists = (see: (c: Ctx) => string, not = false) => (c: Ctx): Back => ({ see: see(c), op: "tasks_list_lists", not });
  const tasks = (key: string, not = false) => (c: Ctx): Back => ({ see: c[key], op: "tasks_list", args: { list_id: c.nlist, max_results: 100 }, not });
  const task = (key: string, see: string) => (c: Ctx): Back => ({ see, op: "tasks_get", args: { list_id: c.nlist, task_id: c[key] } });
  const contact = (see: (c: Ctx) => string, not = false) => (c: Ctx): Back => ({ see: see(c), op: "contacts_get", args: { resource_name: c.ncontact }, not });
  const space = (see: string): ((c: Ctx) => Back) => (c) => ({ see, op: "chat_get_space", args: { space: c.nspace } });
  const message = (key: string, see: string): ((c: Ctx) => Back) => (c) => ({ see, op: "chat_get_message", args: { message: c[key] } });
  const reactions = (not = false) => (c: Ctx): Back => ({ see: c.nreact, op: "chat_list_reactions", args: { message: c.nmsg }, not });
  const pins = (not = false) => (c: Ctx): Back => ({ see: c.npin, op: "chat_list_pins", args: { space: c.nspace }, not });
  const before = (first: string, second: string) => (text: string) => text.includes(first) && text.indexOf(first) < text.indexOf(second);

  return [
    // Gmail: one label, one draft that is updated and sent, a second draft that is deleted, one mail to the account's own address
    S("gmail_create_label", [], () => ({ name: T }), { then: (a, c, h) => h.keep("Gmail label", "label", a.id, "gmail_delete_label", (c) => ({ label: c.label })), back: labels((c) => c.label) }),
    S("gmail_update_label", ["label"], (c) => ({ label: c.label, name: `${T} b` }), { back: labels(`${T} b`) }),
    S("gmail_draft", ["self"], (c) => ({ to: c.self, subject: T, body: "live check", attachments: [FILE] }), { then: keepDraft("draft"), back: drafts("draft") }),
    S("gmail_update_draft", ["draft", "self"], (c) => ({ draft_id: c.draft, to: c.self, subject: `${T} v2`, body: "live check", attachments: [FILE] }), { then: (a, c, h) => h.set("draft", idIn(a, "Draft") ?? c.draft), back: drafts("draft") }),
    S("gmail_send_draft", ["draft"], (c) => ({ draft_id: c.draft }), { then: keepMail("mail2", (a) => a.message_id ?? a.id), gone: "draft", back: mail("mail2", `${T} v2`) }),
    S("gmail_draft", ["self"], (c) => ({ to: c.self, subject: `${T} spare`, body: "live check" }), { then: keepDraft("draft2"), back: drafts("draft2") }),
    S("gmail_delete_draft", ["draft2"], (c) => ({ draft_id: c.draft2 }), { gone: "draft2", back: drafts("draft2", true) }),
    S("gmail_send", ["self"], (c) => ({ to: c.self, subject: T, body: "live check" }), { then: keepMail("mail", (a) => idIn(a, "Message")), back: mail("mail", T) }),
    S("gmail_modify_labels", ["mail", "label"], (c) => ({ message_ids: [c.mail], add_labels: [c.label] }), { back: (c) => mail("mail", c.label)(c) }),
    S("gmail_mark_read", ["mail"], (c) => ({ message_ids: [c.mail], read: true }), { back: mail("mail", "UNREAD", true) }),
    S("gmail_archive", ["mail"], (c) => ({ message_ids: [c.mail] }), { back: mail("mail", "INBOX", true) }),
    S("gmail_download_attachment", ["mail2"], (c) => ({ message_id: c.mail2, filename: "check.txt" }), { back: () => ({ see: "live check file" }) }),
    S("gmail_trash", ["mail"], (c) => ({ message_ids: [c.mail] }), { gone: "mail", back: mail("mail", "TRASH") }),
    S("gmail_untrash", ["mail"], (c) => ({ message_ids: [c.mail] }), { revive: "mail", back: mail("mail", "TRASH", true) }),
    S("gmail_delete_label", ["label"], (c) => ({ label: c.label }), { gone: "label", back: labels((c) => `"${c.label}"`, true) }),

    // Calendar: one secondary calendar holds the events, a second one only receives the moved event; no attendees
    S("calendar_create_calendar", [], () => ({ summary: T }), { then: keepCal("cal"), back: calendars((c) => c.cal) }),
    S("calendar_update_calendar", ["cal"], (c) => ({ calendar_id: c.cal, summary: `${T} b` }), { back: calendars(() => `${T} b`) }),
    S("calendar_create_event", ["cal"], (c) => ({ calendar_id: c.cal, summary: T, start: iso(DAY), end: iso(DAY + HOUR), send_updates: "none" }), { then: (a, c, h) => h.set("ev", a.id), back: event("cal", T) }),
    S("calendar_update_event", ["cal", "ev"], (c) => ({ calendar_id: c.cal, event_id: c.ev, summary: `${T} b`, send_updates: "none" }), { back: event("cal", `${T} b`) }),
    S("calendar_quick_add", ["cal"], (c) => ({ calendar_id: c.cal, text: "multi-google live check tomorrow at 9am", send_updates: "none" }), { then: (a, c, h) => h.set("ev2", a.id), back: (c) => ({ see: c.ev2, op: "calendar_get_event", args: { calendar_id: c.cal, event_id: c.ev2 } }) }),
    S("calendar_create_calendar", [], () => ({ summary: `${T} second` }), { then: keepCal("cal2"), back: calendars((c) => c.cal2) }),
    S("calendar_move_event", ["cal", "cal2", "ev2"], (c) => ({ calendar_id: c.cal, event_id: c.ev2, destination_calendar_id: c.cal2, send_updates: "none" }), { back: events("cal2", "ev2") }),
    S("calendar_delete_event", ["cal", "ev"], (c) => ({ calendar_id: c.cal, event_id: c.ev }), { back: events("cal", "ev", true) }),
    S("calendar_delete_calendar", ["cal2"], (c) => ({ calendar_id: c.cal2 }), { gone: "cal2", back: calendars((c) => c.cal2, true) }),

    // Drive: one folder holds the files; the Doc, Sheet, Slides deck and Form below go into it too
    S("drive_create", [], () => ({ name: `${T} folder`, mime_type: "folder" }), { then: keepFile("Drive folder", "folder"), back: meta("folder", T) }),
    S("drive_create", ["folder"], (c) => ({ name: `${T} text.txt`, mime_type: "text/plain", text: "live check file", parent_id: c.folder }), { then: keepFile("Drive file", "text"), back: meta("text", T) }),
    S("drive_upload", ["folder"], (c) => ({ name: `${T} upload.txt`, content_base64: b64("live check upload"), content_mime_type: "text/plain", parent_id: c.folder }), { then: keepFile("Drive file", "upload"), back: meta("upload", T) }),
    S("drive_update_content", ["text"], (c) => ({ file_id: c.text, text: "live check changed" }), { back: (c) => ({ see: "live check changed", op: "drive_download", args: { file_id: c.text } }) }),
    S("drive_rename", ["text"], (c) => ({ file_id: c.text, name: `${T} renamed.txt` }), { back: meta("text", `${T} renamed`) }),
    S("drive_update_metadata", ["text"], (c) => ({ file_id: c.text, description: "live-check-note", properties: { live_check: "1" } }), { back: meta("text", "live-check-note") }),
    S("drive_star", ["text"], (c) => ({ file_id: c.text, starred: true }), { back: () => ({ see: '"starred":true' }) }),
    S("drive_copy", ["text", "folder"], (c) => ({ file_id: c.text, name: `${T} copy.txt`, parent_id: c.folder }), { then: keepFile("Drive file", "copy"), back: meta("copy", T) }),
    S("drive_download", ["text"], (c) => ({ file_id: c.text }), { back: () => ({ see: "live check changed" }) }),
    S("drive_download_revision", ["text"], async (c, ask) => {
      const revision = (await ask("drive_list_revisions", { file_id: c.text })).revisions?.[0]?.id;
      if (!revision) throw new Error("the file has no saved revision to download");
      return { file_id: c.text, revision_id: revision };
    }),
    S("drive_trash", ["copy", "folder"], (c) => ({ file_id: c.copy }), { gone: "copy", back: (c) => ({ ...inFolder("copy")(c), not: true }) }),
    S("drive_untrash", ["copy", "folder"], (c) => ({ file_id: c.copy }), { revive: "copy", back: inFolder("copy") }),
    S("drive_set_link_sharing", ["text"], (c) => ({ file_id: c.text, access: "anyone", role: "reader" }), { then: (a, c, h) => h.keep("Drive link", "perm", a.permission?.id, "drive_unshare", (c) => ({ file_id: c.text, permission_id: c.perm })), back: perms((c) => c.perm) }),
    S("drive_update_permission", ["text", "perm"], (c) => ({ file_id: c.text, permission_id: c.perm, role: "commenter" }), { back: perms(() => "commenter") }),
    S("drive_unshare", ["text", "perm"], (c) => ({ file_id: c.text, permission_id: c.perm }), { gone: "perm", back: perms((c) => c.perm, true) }),
    S("drive_transfer", ["folder"], (c) => ({ operation: "begin_upload", name: `${T} t.txt`, mime_type: "text/plain", size: 1, parent_id: c.folder }), { back: () => ({ see: "session_uri" }) }),

    // Docs: one Doc with a second tab and a comment
    S("docs_write_markdown", ["folder"], (c) => ({ title: `${T} doc`, markdown: "# Check\n\nlive check body", parent_id: c.folder }), {
      then: (a, c, h) => { h.keep("Google Doc", "ndoc", a.documentId, "drive_trash", (c) => ({ file_id: c.ndoc })); h.set("ntab", a.tabId); },
      back: (c) => ({ see: "live check body", op: "docs_read_markdown", args: { document_id: c.ndoc } }),
    }),
    S("docs_add_tab", ["ndoc"], (c) => ({ document_id: c.ndoc, title: "Second" }), { then: (a, c, h) => h.set("ntab2", a.tab?.tabId), back: tabs((c) => c.ntab2) }),
    S("docs_rename_tab", ["ndoc", "ntab2"], (c) => ({ document_id: c.ndoc, tab_id: c.ntab2, title: "Renamed" }), { back: tabs(() => "Renamed") }),
    S("docs_write_tab", ["ndoc", "ntab2"], (c) => ({ document_id: c.ndoc, tab_id: c.ntab2, paragraphs: [{ text: "written" }] }), { back: docText("written") }),
    S("docs_append_to_tab", ["ndoc", "ntab2"], (c) => ({ document_id: c.ndoc, tab_id: c.ntab2, paragraphs: [{ text: "appended" }] }), { back: docText("appended") }),
    S("docs_replace_text", ["ndoc", "ntab2"], (c) => ({ document_id: c.ndoc, tab_id: c.ntab2, replacements: [{ find: "appended", replace: "replaced" }] }), { back: docText("replaced") }),
    S("docs_batch_update", ["ndoc", "ntab2"], (c) => ({ document_id: c.ndoc, tab_id: c.ntab2, requests: [{ insertText: { location: { index: 1 }, text: "batch " } }] }), { back: docText("batch ") }),
    S("drive_export", ["ndoc"], (c) => ({ file_id: c.ndoc, export_mime_type: "text/plain" }), { back: () => ({ see: "live check body" }) }),
    S("docs_add_comment", ["ndoc"], (c) => ({ file_id: c.ndoc, content: "live check comment" }), { then: (a, c, h) => h.set("ncomment", a.id), back: comments((c) => c.ncomment) }),
    S("docs_reply_comment", ["ndoc", "ncomment"], (c) => ({ file_id: c.ndoc, comment_id: c.ncomment, content: "live check reply" }), { back: comments("live check reply") }),
    S("docs_resolve_comment", ["ndoc", "ncomment"], (c) => ({ file_id: c.ndoc, comment_id: c.ncomment }), { back: comments('"resolved":true') }),
    S("docs_reopen_comment", ["ndoc", "ncomment"], (c) => ({ file_id: c.ndoc, comment_id: c.ncomment, content: "live check again" }), { back: comments("live check again") }),
    S("docs_delete_comment", ["ndoc", "ncomment"], (c) => ({ file_id: c.ndoc, comment_id: c.ncomment }), { back: comments((c) => c.ncomment, true) }),
    S("docs_delete_tab", ["ndoc", "ntab2"], (c) => ({ document_id: c.ndoc, tab_id: c.ntab2, confirm_title: "Renamed" }), { back: tabs((c) => c.ntab2, true) }),

    // Sheets: one Sheet with a second tab
    S("sheets_create", [], () => ({ title: `${T} sheet`, tabs: ["Check"] }), {
      then: (a, c, h) => h.keep("Google Sheet", "nsheet", a.spreadsheetId, "drive_trash", (c) => ({ file_id: c.nsheet })),
      back: (c) => ({ see: "Check", op: "sheets_get_structure", args: { spreadsheet_id: c.nsheet } }),
    }),
    S("drive_move", ["nsheet", "folder"], (c) => ({ file_id: c.nsheet, parent_id: c.folder }), { back: inFolder("nsheet") }),
    S("sheets_write_range", ["nsheet"], (c) => ({ spreadsheet_id: c.nsheet, range: "Check!A1:B2", values: [["a", 1], ["b", 2]] }), { back: cells('"b"') }),
    S("sheets_append_rows", ["nsheet"], (c) => ({ spreadsheet_id: c.nsheet, range: "Check!A1", values: [["appended", "x"]] }), { back: cells("appended") }),
    S("sheets_add_tab", ["nsheet"], (c) => ({ spreadsheet_id: c.nsheet, title: "Two" }), { then: (a, c, h) => h.set("nsheettab", a.sheet?.sheetId), back: sheet(() => "Two") }),
    S("sheets_rename_tab", ["nsheet", "nsheettab"], (c) => ({ spreadsheet_id: c.nsheet, sheet_id: c.nsheettab, title: "Renamed" }), { back: sheet(() => "Renamed") }),
    S("sheets_batch_update", ["nsheet"], (c) => ({ spreadsheet_id: c.nsheet, requests: [{ updateSpreadsheetProperties: { properties: { title: `${T} sheet b` }, fields: "title" } }] }), { back: sheet(() => `${T} sheet b`) }),
    S("sheets_clear_range", ["nsheet"], (c) => ({ spreadsheet_id: c.nsheet, range: "Check!A1:B6" }), { back: cells("appended", "Check!A1:B6", true) }),
    S("sheets_delete_tab", ["nsheet", "nsheettab"], (c) => ({ spreadsheet_id: c.nsheet, sheet_id: c.nsheettab }), { back: sheet(() => "Renamed", true) }),

    // Slides: one deck made through Drive, with slides added to it
    S("drive_create", ["folder"], (c) => ({ name: `${T} slides`, mime_type: "slides", parent_id: c.folder }), { then: keepFile("Google Slides deck", "ndeck"), back: meta("ndeck", T) }),
    S("slides_add_from_outline", ["ndeck"], (c) => ({ presentation_id: c.ndeck, outline: [{ title: "Check", bullets: ["one", "two"] }] }), { then: (a, c, h) => h.set("nslide", "slide_0"), back: deckText("one") }),
    S("slides_replace_text", ["ndeck", "nslide"], (c) => ({ presentation_id: c.ndeck, replacements: [{ find: "one", replace: "uno" }] }), { back: deckText("uno") }),
    S("slides_set_speaker_notes", ["ndeck", "nslide"], (c) => ({ presentation_id: c.ndeck, slide_id: c.nslide, notes: "live check note" }), { back: deckText("live check note") }),
    S("slides_duplicate_slide", ["ndeck", "nslide"], (c) => ({ presentation_id: c.ndeck, slide_id: c.nslide }), { then: (a, c, h) => h.set("nslide2", a.newSlideId), back: deck((c) => c.nslide2) }),
    S("slides_reorder_slides", ["ndeck", "nslide", "nslide2"], (c) => ({ presentation_id: c.ndeck, slide_ids: [c.nslide2], insertion_index: 0 }), { back: deck((c) => before(c.nslide2, c.nslide)) }),
    S("slides_batch_update", ["ndeck"], (c) => ({ presentation_id: c.ndeck, requests: [{ createSlide: { objectId: "live_check_blank" } }] }), { then: (a, c, h) => h.set("nslide3", "live_check_blank"), back: deck((c) => c.nslide3) }),
    S("slides_insert_image", ["ndeck", "nslide3"], (c) => ({ presentation_id: c.ndeck, slide_id: c.nslide3, url: "https://www.google.com/images/branding/googlelogo/1x/googlelogo_color_272x92dp.png", x: 10, y: 10, width: 100, height: 40 })),
    S("slides_save_thumbnail", ["ndeck", "nslide"], (c) => ({ presentation_id: c.ndeck, slide_id: c.nslide, size: "small" }), { back: () => ({ see: '"inline":true' }) }),
    S("slides_delete_slide", ["ndeck", "nslide3"], (c) => ({ presentation_id: c.ndeck, slide_id: c.nslide3 }), { back: deck((c) => c.nslide3, true) }),

    // Forms: one unpublished Form with three questions
    S("forms_create", [], () => ({ title: `${T} form`, publish: false, questions: [{ title: "Q1", type: "short_text" }, { title: "Q2", type: "short_text" }] }), {
      then: (a, c, h) => h.keep("Google Form", "nform", a.formId, "drive_trash", (c) => ({ file_id: c.nform })),
      back: form("Q1"),
    }),
    S("drive_move", ["nform", "folder"], (c) => ({ file_id: c.nform, parent_id: c.folder }), { back: inFolder("nform") }),
    S("forms_add_questions", ["nform"], (c) => ({ form_id: c.nform, questions: [{ title: "Q3", type: "short_text" }] }), { back: form("Q3") }),
    S("forms_update_info", ["nform"], (c) => ({ form_id: c.nform, description: "live check info" }), { back: form("live check info") }),
    S("forms_update_settings", ["nform"], (c) => ({ form_id: c.nform, quiz_mode: true }), { back: form('"isQuiz":true') }),
    S("forms_update_item", ["nform"], (c) => ({ form_id: c.nform, index: 0, item: { title: "Q1 b" }, update_mask: "title" }), { back: form("Q1 b") }),
    S("forms_move_item", ["nform"], (c) => ({ form_id: c.nform, from_index: 0, to_index: 1 }), { back: form(before("Q2", "Q1 b")) }),
    S("forms_batch_update", ["nform"], (c) => ({ form_id: c.nform, requests: [{ updateFormInfo: { info: { description: "live check batch" }, updateMask: "description" } }] }), { back: form("live check batch") }),
    S("forms_set_publish_settings", ["nform"], (c) => ({ form_id: c.nform, published: false }), { back: form('"isPublished":true', true) }),
    S("forms_delete_item", ["nform"], (c) => ({ form_id: c.nform, index: 1 }), { back: form("Q1 b", true) }),

    // Tasks: one list with two tasks
    S("tasks_create_list", [], () => ({ title: T }), { then: (a, c, h) => h.keep("task list", "nlist", a.id, "tasks_delete_list", (c) => ({ list_id: c.nlist })), back: lists((c) => c.nlist) }),
    S("tasks_rename_list", ["nlist"], (c) => ({ list_id: c.nlist, title: `${T} b` }), { back: lists(() => `${T} b`) }),
    S("tasks_create", ["nlist"], (c) => ({ list_id: c.nlist, title: "task one" }), { then: (a, c, h) => h.set("ntask", a.id), back: tasks("ntask") }),
    S("tasks_create", ["nlist"], (c) => ({ list_id: c.nlist, title: "task two" }), { then: (a, c, h) => h.set("ntask2", a.id), back: tasks("ntask2") }),
    S("tasks_update", ["nlist", "ntask"], (c) => ({ list_id: c.nlist, task_id: c.ntask, title: "task one b", notes: "live check" }), { back: task("ntask", "task one b") }),
    S("tasks_move", ["nlist", "ntask", "ntask2"], (c) => ({ list_id: c.nlist, task_id: c.ntask2, parent: c.ntask }), { back: (c) => task("ntask2", c.ntask)(c) }),
    S("tasks_complete", ["nlist", "ntask2"], (c) => ({ list_id: c.nlist, task_id: c.ntask2 }), { back: task("ntask2", "completed") }),
    S("tasks_clear_completed", ["nlist"], (c) => ({ list_id: c.nlist }), { back: tasks("ntask2", true) }),
    S("tasks_delete", ["nlist", "ntask"], (c) => ({ list_id: c.nlist, task_id: c.ntask }), { back: tasks("ntask", true) }),
    S("tasks_delete_list", ["nlist"], (c) => ({ list_id: c.nlist }), { gone: "nlist", back: lists((c) => c.nlist, true) }),

    // Contacts: one contact and one contact group
    S("contacts_create", [], () => ({ given_name: T }), { then: (a, c, h) => h.keep("contact", "ncontact", a.resourceName, "contacts_delete", (c) => ({ resource_name: c.ncontact })), back: contact(() => T) }),
    S("contacts_update", ["ncontact"], (c) => ({ resource_name: c.ncontact, organization: "live check inc", notes: "live check" }), { back: contact(() => "live check inc") }),
    S("contacts_create_group", [], () => ({ name: T }), { then: (a, c, h) => h.keep("contact group", "ngroup", a.resourceName, GROUP_DELETE, (c) => ({ resource_name: c.ngroup })) }),
    S("contacts_add_to_group", ["ncontact", "ngroup"], (c) => ({ group_resource_name: c.ngroup, contact_resource_names: [c.ncontact] }), { back: contact((c) => c.ngroup) }),
    S("contacts_remove_from_group", ["ncontact", "ngroup"], (c) => ({ group_resource_name: c.ngroup, contact_resource_names: [c.ncontact] }), { back: contact((c) => c.ngroup, true) }),
    S("contacts_delete", ["ncontact"], (c) => ({ resource_name: c.ncontact }), { gone: "ncontact", back: contact((c) => c.ncontact, true) }),

    // Chat: one space with no other member
    S("chat_create_space", [], () => ({ display_name: T, description: "live check" }), { then: (a, c, h) => h.keep("Chat space", "nspace", a.name, "chat_delete_space", (c) => ({ space: c.nspace })), back: space(T) }),
    S("chat_update_space", ["nspace"], (c) => ({ space: c.nspace, description: "live check b" }), { back: space("live check b") }),
    S("chat_post_message", ["nspace"], (c) => ({ space: c.nspace, text: "live check message" }), { then: (a, c, h) => h.set("nmsg", a.name), back: message("nmsg", "live check message") }),
    S("chat_update_message", ["nmsg"], (c) => ({ message: c.nmsg, text: "live check edited" }), { back: message("nmsg", "live check edited") }),
    S("chat_add_reaction", ["nmsg"], (c) => ({ message: c.nmsg, emoji: "\u{1F44D}" }), { then: (a, c, h) => h.set("nreact", a.name), back: reactions() }),
    S("chat_remove_reaction", ["nreact", "nmsg"], (c) => ({ reaction: c.nreact }), { back: reactions(true) }),
    S("chat_pin_message", ["nmsg", "nspace"], (c) => ({ message: c.nmsg }), { then: (a, c, h) => h.set("npin", a.name), back: pins() }),
    S("chat_unpin_message", ["npin", "nspace"], (c) => ({ pin: c.npin }), { back: pins(true) }),
    S("chat_upload_attachment", ["nspace"], (c) => ({ space: c.nspace, filename: "check.txt", content_base64: b64("live check file"), text: "live check upload" }), { then: (a, c, h) => h.set("nmsg2", a.name), back: message("nmsg2", "check.txt") }),
    S("chat_mark_space_read", ["nspace"], (c) => ({ space: c.nspace }), { back: (c) => ({ see: "lastReadTime", op: "chat_get_read_state", args: { space: c.nspace } }) }),
    S("chat_set_notification_setting", ["nspace"], (c) => ({ space: c.nspace, mute_setting: "MUTED" }), { back: (c) => ({ see: "MUTED", op: "chat_get_notification_setting", args: { space: c.nspace } }) }),
    S("chat_delete_message", ["nmsg2"], (c) => ({ message: c.nmsg2 }), { back: (c) => ({ see: c.nmsg2, op: "chat_list_messages", args: { space: c.nspace, max_results: 100 }, not: true }) }),
    S("chat_delete_space", ["nspace"], (c) => ({ space: c.nspace }), { gone: "nspace", back: (c) => ({ see: c.nspace, op: "chat_get_space", args: { space: c.nspace }, not: true, gone: /permission|not a member/i }) }),
  ];
}

// ---------- the runner ----------

class NoId extends Error {
  constructor(public kind: string) {
    super(`${kind}: its id was not in the answer`);
  }
}

/** One line of Google's message, with addresses and tokens taken out. */
export function scrub(e: unknown): string {
  const text = String((e as Error)?.message ?? e).replace(/^Error:\s*/, "").split("\n")[0];
  return text
    .replace(/[^\s<>"']+@[^\s<>"']+\.[a-z]{2,}/gi, "<address>")
    .replace(/ya29\.[\w.-]+|Bearer\s+\S+|\b1\/\/[\w-]+/g, "<token>")
    .replace(/\s+/g, " ")
    .slice(0, 200);
}

/** Runs `fn` over `items`, `n` at a time. */
async function pool<T>(items: T[], n: number, fn: (x: T) => Promise<void>): Promise<void> {
  let next = 0;
  await Promise.all(Array.from({ length: n }, async () => { while (next < items.length) await fn(items[next++]); }));
}

/** The operations of the server, in print order. */
const OPS = (): string[] => [...allTools, accountsTool(false)].map((t) => t.name);

/** One line saying what to fix when the lists and the server disagree, or undefined. */
export function planProblem(steps: Step[]): string | undefined {
  const defs = new Map([...allTools, accountsTool(false)].map((t) => [t.name, t.access]));
  const listed = new Set([...READS.map((r) => r[0]), ...steps.map((s) => s.op), ...Object.keys(NOT_RUN)]);
  const missing = [...defs.keys()].filter((n) => !listed.has(n));
  const stale = [...listed].filter((n) => !defs.has(n));
  const readsWrong = READS.map((r) => r[0]).filter((n) => defs.get(n) !== "read");
  const readsMissing = [...defs].filter(([n, a]) => a === "read" && !READS.some((r) => r[0] === n)).map(([n]) => n);
  const twice = [...listed].filter((n) => [READS.some((r) => r[0] === n), steps.some((s) => s.op === n), n in NOT_RUN].filter(Boolean).length > 1);
  const found = [
    missing.length && `operations in no list: ${missing.join(", ")}`,
    stale.length && `listed but not offered by the server: ${stale.join(", ")}`,
    readsWrong.length && `not read operations but listed as reads: ${readsWrong.join(", ")}`,
    readsMissing.length && `read operations not listed as reads: ${readsMissing.join(", ")}`,
    twice.length && `in more than one list: ${twice.join(", ")}`,
  ].filter(Boolean);
  return found.length ? `Refused: test/live-check.ts is out of date (${found.join("; ")}). Add each to READS, the write steps or NOT_RUN. Nothing was run.` : undefined;
}

interface Options {
  /** How long to wait before each further read back of a change Google does not show yet, in ms. */
  waits: number[];
  stop?: { now: boolean };
}

/** One call to the server: its answer, or an error with the server's message. */
async function call(client: Client, op: string, args: Args): Promise<any> {
  const result: any = await client.callTool({ name: op, arguments: args }, undefined, { timeout: 120_000 });
  const text = ((result.content ?? []) as any[]).map((p) => p.text ?? p.resource?.text ?? "").join("\n");
  if (result.isError) throw new Error(text || "no message");
  try { return JSON.parse(text); } catch { return text; }
}

/** The permission an answer asks for, when the sign-in is known not to have it. */
function lacking(e: unknown, granted: string[] | undefined): string | undefined {
  const names = /was authorized before scope (.+?) was added/.exec(String((e as Error)?.message))?.[1];
  const has = names?.split(" or ").some((n) => granted?.some((g) => shortScopeName(g) === n));
  return granted && names && !has ? `needs permission ${names}, which this sign-in does not have` : undefined;
}

/** Removes a Chat space an earlier run left behind. Only a space with this script's title is removed. */
async function removeSpace(client: Client, account: string, id: string, out: (line: string) => void): Promise<number> {
  const space = spaceName(id);
  if (!grantedScopes(account)?.includes(SCOPE.chatDelete)) {
    out(`Refused: this sign-in does not have the permission chat.delete. One new sign-in adds it: ${reauthCommand(account)}`);
    return 2;
  }
  try {
    const found = await call(client, "chat_get_space", { account, space });
    if (!new RegExp(`^${TITLE} \\d{8}T\\d{6}Z$`).test(String(found.displayName))) {
      out(`Refused: ${space} was not made by this check (its title is not "${TITLE} <UTC time>"). Nothing was removed.`);
      return 2;
    }
    await call(client, "chat_delete_space", { account, space });
  } catch (e) {
    out(`failed   ${space} was not removed  ${scrub(e)}`);
    return 1;
  }
  out(`removed  Chat space  ${space}`);
  return 0;
}

/** Runs the check for one account and prints its lines; returns how many of each status and whether anything is left behind. */
async function checkAccount(client: Client, account: string, write: boolean, out: (line: string) => void, opts: Options): Promise<{ counts: Record<Status, number>; bad: boolean }> {
  const stamp = new Date().toISOString().replace(/[-:]|\.\d+/g, "");
  const T = `${TITLE} ${stamp}`;
  const granted = grantedScopes(account);
  const defs = new Map(allTools.map((t) => [t.name, t]));
  const rows = new Map<string, Rec>();
  const c: Ctx = { account };
  const made = new Set<string>();
  const items: Array<{ kind: string; key: string; op: string; args: (c: Ctx) => Args; gone: boolean }> = [];
  const lost: string[] = [];
  /** Steps that make an item and whose answer never came: Google may have made it. */
  const unsure: string[] = [];

  const rec = (op: string, status: Status, ms = 0, msg = "") => {
    const old = rows.get(op);
    if (!old || old.status === "skipped" || old.status === "not run") rows.set(op, { status, ms, msg });
    else if (status === "ok" || status === "failed") rows.set(op, { status: old.status === "failed" || status === "failed" ? "failed" : "ok", ms: old.ms + ms, msg: old.msg || msg });
  };

  /** One call to the server. Removals are refused here unless `remove` made the call. */
  const raw = async (op: string, args: Args, viaRemove = false): Promise<any> => {
    if (REMOVERS.has(op) && !viaRemove) throw new Error(`refused: ${op} removes things and only runs through remove()`);
    if (LOCAL_PATHS.some((k) => k in args)) throw new Error(`refused: ${op} would use a path on this computer`);
    const props: Record<string, unknown> = (defs.get(op)?.inputSchema as any)?.properties ?? {};
    return call(client, op, "account" in props ? { account, ...args } : args);
  };

  /** The one function every removal goes through: it refuses any id this run did not make. */
  const remove = async (op: string, args: Args): Promise<unknown> => {
    const ids = Object.entries(args).flatMap(([k, v]) => LITERAL.has(k) ? [] : Array.isArray(v) ? v.map(String) : typeof v === "string" || (typeof v === "number" && k.endsWith("_id")) ? [String(v)] : []);
    const alien = ids.find((id) => !made.has(id));
    if (alien !== undefined) throw new Error(`refused: ${alien} was not made by this run`);
    if (op === GROUP_DELETE) {
      await people({ version: "v1", auth: getAuthenticatedClient(account) as never }).contactGroups.delete({ resourceName: String(args.resource_name) });
      return {};
    }
    return raw(op, args, true);
  };

  const timed = async (op: string, run: () => Promise<unknown>) => {
    const t0 = Date.now();
    try { await run(); rec(op, "ok", Date.now() - t0); } catch (e) {
      const personal = /must be a (G Suite|Google Workspace)( domain)? user/i.test(String((e as Error).message));
      const why = personal ? "Workspace accounts only" : lacking(e, granted);
      rec(op, why ? "skipped" : "failed", Date.now() - t0, why ?? scrub(e));
    }
  };

  // Reads: first find the ids they need, then run every read, a few at a time.
  for (const [op, args, pick, needs = []] of FIND) {
    if (needs.some((k) => c[k] === undefined)) continue;
    try { pick(await raw(op, args(c)), c); } catch { /* nothing of that kind in the account: its reads are skipped */ }
  }
  await pool(READS, 4, async ([op, needs, args]) => {
    const absent = needs.find((k) => c[k] === undefined || c[k] === "");
    if (absent) return rec(op, "skipped", 0, `no ${WHAT[absent] ?? absent} to try it on`);
    await timed(op, () => raw(op, args ? args(c) : {}));
  });

  for (const [op, why] of Object.entries(NOT_RUN)) rec(op, "not run", 0, why);

  const steps = buildSteps(T);
  if (!write) for (const s of steps) rec(s.op, "not run", 0, "needs --write");
  else {
    const h: Helpers = {
      set(key, id) {
        if (id === undefined || id === null || id === "") throw new Error(`${key}: its id was not in the answer`);
        c[key] = id;
        made.add(String(id));
      },
      keep(kind, key, id, op, args) {
        if (id === undefined || id === null || id === "") throw new NoId(kind);
        h.set(key, id);
        if (!items.some((i) => i.key === key)) items.push({ kind, key, op, args, gone: false });
      },
    };
    const sees = async (b: Back, answer: unknown) => {
      let got = answer;
      if (b.op) {
        try { got = await raw(b.op, b.args ?? {}); } catch (e) {
          if (b.not && b.gone?.test(String((e as Error).message))) return;
          if (b.not && /not ?found|404|410|gone|deleted|does not exist/i.test(String((e as Error).message))) return; // an item that is gone may answer "not found"
          throw e;
        }
      }
      const text = typeof got === "string" ? got : JSON.stringify(got);
      const found = typeof b.see === "function" ? b.see(text) : text.includes(b.see);
      if (found === !!b.not) throw new Error(b.not ? "read back: the change did not take effect, the item is still there" : "read back: the change is not there");
    };
    /** Reads a change back until Google shows it, since Google can answer with the old state for a while; says how long that took. */
    const settles = async (b: Back, answer: unknown): Promise<string> => {
      const t0 = Date.now();
      const seconds = () => `${Math.round((Date.now() - t0) / 100) / 10} s`;
      for (let i = 0; ; i++) {
        try {
          await sees(b, answer);
          return i ? `Google showed it after ${seconds()}` : "";
        } catch (e) {
          // An answer the step already has does not change by waiting, and neither does a missing permission.
          if (!b.op || lacking(e, granted) || i >= opts.waits.length || opts.stop?.now) throw i ? new Error(`${scrub(e)} (after ${seconds()})`) : e;
          const until = Date.now() + opts.waits[i];
          // In short pieces, so Ctrl-C does not wait for the whole pause.
          while (Date.now() < until && !opts.stop?.now) await new Promise((done) => setTimeout(done, Math.min(200, until - Date.now())));
        }
      }
    };
    /** The Chat steps start by making a space, so without the permission to delete it none of them run. */
    const noChat = granted?.includes(SCOPE.chatDelete)
      ? undefined
      : granted
        ? "needs permission chat.delete, which this sign-in does not have: the test space could not be removed"
        : "the sign-in does not say whether it has the permission chat.delete: the test space might not be removable";
    try {
      /** What a step makes and later removes, if anything. */
      const makes = (s: Step): string | undefined => {
        try { s.then?.({}, c, { set() {}, keep(kind) { throw new NoId(kind); } }); } catch (e) { return e instanceof NoId ? e.kind : undefined; }
      };
      for (const s of steps) {
        if (opts.stop?.now) { rec(s.op, "not run", 0, "stopped by Ctrl-C"); continue; }
        if (noChat && s.op.startsWith("chat_")) { rec(s.op, "skipped", 0, noChat); continue; }
        const absent = s.needs.find((k) => c[k] === undefined);
        if (absent) { rec(s.op, "skipped", 0, `needs ${absent}, which an earlier step did not make`); continue; }
        const t0 = Date.now();
        let answered = false;
        sent.change = false;
        try {
          const args = await s.args(c, raw);
          const answer = REMOVERS.has(s.op) ? await remove(s.op, args) : await raw(s.op, args);
          answered = true;
          // The call is done: what it removed or brought back stays so even if the read back below fails.
          for (const key of [s.gone, s.revive]) {
            const item = items.find((i) => i.key === key);
            if (item) item.gone = key === s.gone;
          }
          s.then?.(answer, c, h);
          const note = s.back ? await settles(s.back(c), answer) : "";
          rec(s.op, "ok", Date.now() - t0, note);
        } catch (e) {
          if (e instanceof NoId) lost.push(e.kind);
          const kind = answered || !sent.change ? undefined : makes(s);
          if (kind && !unsure.includes(kind)) unsure.push(kind);
          const why = lacking(e, granted);
          rec(s.op, why ? "skipped" : "failed", Date.now() - t0, why ?? scrub(e));
        }
      }
    } finally {
      for (const item of [...items].reverse()) {
        if (item.gone) continue;
        const t0 = Date.now();
        try {
          await remove(item.op, item.args(c));
          item.gone = true;
          if (item.op !== GROUP_DELETE) rec(item.op, "ok", Date.now() - t0);
        } catch (e) {
          if (item.op !== GROUP_DELETE) rec(item.op, "failed", Date.now() - t0, scrub(e));
        }
      }
    }
  }

  const width = Math.max(...OPS().map((n) => n.length));
  const counts: Record<Status, number> = { ok: 0, failed: 0, skipped: 0, "not run": 0 };
  for (const op of OPS()) {
    const r = rows.get(op) ?? { status: "skipped" as Status, ms: 0, msg: "not reached" };
    counts[r.status]++;
    out(`${r.status.padEnd(7)}  ${op.padEnd(width)}  ${String(r.ms).padStart(6)} ms${r.msg ? `  ${r.msg}` : ""}`);
  }
  const left = items.filter((i) => !i.gone);
  for (const i of left) out(`left behind  ${i.kind}  ${c[i.key]}${i.key === "nspace" ? "  (remove it with --account and --remove-space <this id>)" : ""}`);
  for (const kind of lost) out(`left behind  ${kind}  (id unknown; look for the title "${T}")`);
  for (const kind of unsure) out(`may be left behind  ${kind}  (the call failed; look for the title "${T}")`);
  const missing = granted && (loadConfig().readOnly ? READ_ONLY_SCOPES : SCOPES).filter((s) => !granted.includes(s)).map(shortScopeName);
  if (missing?.length) out(`missing permissions  ${missing.join(", ")}  (one new sign-in adds them all: ${reauthCommand(account)})`);
  if (write) out(`items made ${items.length}, removed ${items.length - left.length}${lost.length ? `, ${lost.length} with no id` : ""}`);
  out(`${counts.ok} ok, ${counts.failed} failed, ${counts.skipped} skipped, ${counts["not run"]} not run, ${OPS().length} operations`);
  return { counts, bad: counts.failed > 0 || left.length > 0 || lost.length > 0 || opts.stop?.now === true };
}

/** Runs the check as `argv` says (without the node and script words), printing through `out`; returns the exit code. */
export async function runLiveCheck(argv: string[], out: (line: string) => void = console.log, opts: Options = { waits: [1500, 3000, 6000, 12_000, 24_000] }): Promise<number> {
  if (argv.includes("--help") || argv.includes("-h")) {
    out(USAGE);
    return 0;
  }
  const rest = [...argv];
  const take = (flag: string) => { const i = rest.indexOf(flag); if (i >= 0) rest.splice(i, 1); return i >= 0; };
  const write = take("--write");
  const all = take("--all-accounts");
  const at = rest.indexOf("--account");
  const named = at >= 0 ? rest.splice(at, 2)[1] : undefined;
  const removing = rest.indexOf("--remove-space");
  const leftover = removing >= 0 ? rest.splice(removing, 2)[1] ?? "" : undefined;
  if (rest.length || (all ? named !== undefined : !named) || (leftover !== undefined && (!leftover || all || write))) {
    out(USAGE);
    return 2;
  }

  const problem = planProblem(buildSteps(""));
  if (problem) {
    out(problem);
    return 2;
  }
  let known: string[];
  try { known = getAccountNames(); } catch (e) { out(`Refused: could not read the signed-in accounts (${scrub(e)}).`); return 2; }
  if (!all && !known.includes(named!)) {
    out(`Refused: no signed-in account "${scrub(named)}". Signed in: ${known.map(scrub).join(", ") || "none"}.`);
    return 2;
  }
  const accounts = all ? known : [named!];
  if (accounts.length === 0) {
    out("Refused: no account is signed in.");
    return 2;
  }

  process.env.MULTI_GOOGLE_TOOLSET = "full";
  const client = new Client({ name: "multi-google-live-check", version: "1.0.0" });
  const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
  await createMcpServer().connect(serverSide);
  await client.connect(clientSide);
  // The first Ctrl-C ends the writes after the current step and still removes what was made; a second one ends at once.
  const stop = { now: false };
  const onInterrupt = () => { stop.now = true; out("Stopping: removing what this run made. Press Ctrl-C again to end at once."); };
  process.once("SIGINT", onInterrupt);
  const unwatch = watchChanges();
  try {
    if (leftover !== undefined) return await removeSpace(client, named!, leftover, out);
    if (write) {
      const offered = new Set((await client.listTools()).tools.map((t) => t.name));
      const hidden = buildSteps("").map((s) => s.op).filter((n) => !offered.has(n));
      if (hidden.length) {
        out(`Refused: --write needs the write operations, but the server is in read-only mode (hidden: ${[...new Set(hidden)].slice(0, 3).join(", ")} and more). Nothing was run.`);
        return 2;
      }
    }
    let bad = false;
    for (const account of accounts) {
      if (stop.now) break;
      if (all) out(`account ${scrub(account)}`);
      bad = (await checkAccount(client, account, write, out, { ...opts, stop })).bad || bad;
    }
    return bad ? 1 : 0;
  } finally {
    process.off("SIGINT", onInterrupt);
    unwatch();
    await client.close();
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runLiveCheck(process.argv.slice(2)).then((code) => { process.exitCode = code; });
}
