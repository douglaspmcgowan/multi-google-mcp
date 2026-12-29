/**
 * A fake Google for tests. It replaces only the fetch the Google client libraries call at the bottom
 * (gaxios), so the real @googleapis libraries build each request: address, query, sign-in header, body.
 * Every request is recorded; one no route answers is recorded as unrouted and answered 404.
 */
import { Readable } from "node:stream";
import { crc32 } from "node:zlib";
import { OAuth2Client } from "google-auth-library";
// The Response class the Google libraries themselves use (gaxios loads node-fetch), so a stream answer is a Node stream.
import { Response as NodeResponse } from "node-fetch";
import { setConfigBackend } from "../src/config.js";

export interface Part {
  headers: Record<string, string>;
  body: Buffer;
}

export interface Seen {
  method: string;
  host: string;
  path: string;
  query: Record<string, string[]>;
  headers: Record<string, string>;
  /** The access token the request carried (the part after "Bearer "). */
  token: string;
  /** The parsed JSON body, or the first (metadata) part of a multipart upload. */
  body: any;
  /** Upload media (second multipart part) or any non-JSON body. */
  media?: Buffer;
  routed: boolean;
}

/** A reply other than a 200 JSON answer. */
export class Reply {
  constructor(
    public status: number,
    public body: unknown = {},
    public opts: { headers?: Record<string, string>; bytes?: Buffer; hang?: boolean } = {}
  ) {}
}
export const error = (status: number, message: string) => new Reply(status, { error: { code: status, message, status: "FAKE" } });
export const hang = () => new Reply(0, {}, { hang: true });

export type Handler = (req: Seen, params: Record<string, string>) => unknown;
interface Route {
  method: string;
  host: string;
  regex: RegExp;
  template: string;
  handler: Handler;
}

const HOSTS: Record<string, string> = {
  gmail: "gmail.googleapis.com",
  www: "www.googleapis.com",
  tasks: "tasks.googleapis.com",
  docs: "docs.googleapis.com",
  slides: "slides.googleapis.com",
  sheets: "sheets.googleapis.com",
  chat: "chat.googleapis.com",
  forms: "forms.googleapis.com",
  people: "people.googleapis.com",
  meet: "meet.googleapis.com",
  content: "lh3.googleusercontent.com",
  oauth: "oauth2.googleapis.com",
};

/** `{name}` matches one path segment without a colon; `{name*}` also allows colons (a Sheets range). */
function compile(template: string): RegExp {
  const src = template
    .split(/(\{[a-z_]+\*?\})/)
    .map((p) => (p.startsWith("{") ? (p.endsWith("*}") ? "([^/]+?)" : "([^/:]+)") : p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")))
    .join("");
  return new RegExp(`^${src}$`);
}
const names = (template: string) => [...template.matchAll(/\{([a-z_]+)\*?\}/g)].map((m) => m[1]);

export interface Account {
  token: string;
  scope?: string;
}

export class FakeGoogle {
  requests: Seen[] = [];
  /** Requests no route or override answered. */
  unrouted: Seen[] = [];
  /** How many more label lists still show a deleted label: real Gmail can answer with the old list for a while. */
  labelDeleteLag = 0;
  private routes: Route[] = [];
  private overrides: Array<(req: Seen) => unknown> = [];
  private restoreFns: Array<() => void> = [];

  /** Adds an answer: `route("GET", "gmail", "/gmail/v1/users/me/labels", () => ({ labels: [] }))`. */
  route(method: string, host: keyof typeof HOSTS, template: string, handler: Handler): this {
    this.routes.push({ method, host: HOSTS[host], regex: compile(template), template, handler });
    return this;
  }

  /** Answers matching requests first, until the returned function is called. Return undefined to pass. */
  override(handler: (req: Seen) => unknown): () => void {
    this.overrides.push(handler);
    return () => {
      this.overrides = this.overrides.filter((h) => h !== handler);
    };
  }

  /** Takes over the fetch under every Google client and the account list. Call `restore()` when done. */
  install(accounts: Record<string, Account>): void {
    const Gaxios: any = (new OAuth2Client().transporter as any).constructor;
    const original = Gaxios.prototype._defaultAdapter;
    Gaxios.prototype._defaultAdapter = function (config: any) {
      config.fetchImplementation = (url: string | URL, init: any) => fake.fetch(url, init);
      return original.call(this, config);
    };
    const fake = this;
    this.restoreFns.push(() => (Gaxios.prototype._defaultAdapter = original));
    // One tool downloads a thumbnail with the global fetch, outside the Google libraries.
    const realFetch = globalThis.fetch;
    globalThis.fetch = ((url: string | URL, init: any) => fake.fetch(url, init ?? {})) as typeof fetch;
    this.restoreFns.push(() => (globalThis.fetch = realFetch));
    const hour = () => Date.now() + 3_600_000;
    setConfigBackend({
      load: () => ({
        clientId: "fixture-client",
        clientSecret: "fixture-secret",
        accounts: Object.fromEntries(
          Object.entries(accounts).map(([name, a]) => [
            name,
            { access_token: a.token, refresh_token: `refresh-${name}`, token_type: "Bearer", expiry_date: hour(), scope: a.scope ?? "" },
          ])
        ),
      }),
      save: () => {},
    });
    this.restoreFns.push(() => setConfigBackend(undefined));
  }

  restore(): void {
    for (const f of this.restoreFns.splice(0).reverse()) f();
  }

  /** The requests sent since the last call, oldest first. */
  take(): Seen[] {
    return this.requests.splice(0);
  }

  async fetch(url: string | URL, init: any): Promise<Response> {
    const u = new URL(String(url));
    const query: Record<string, string[]> = {};
    for (const [k, v] of u.searchParams) (query[k] ??= []).push(v);
    const headers: Record<string, string> = {};
    for (const [k, v] of new Headers(init.headers)) headers[k] = v;
    const raw = await readBody(init.body);
    const seen: Seen = {
      method: String(init.method ?? "GET").toUpperCase(),
      host: u.host,
      path: decodeURIComponent(u.pathname),
      query,
      headers,
      token: (headers.authorization ?? "").replace(/^Bearer /i, ""),
      body: undefined,
      routed: false,
    };
    splitBody(seen, headers["content-type"] ?? "", raw);
    this.requests.push(seen);

    let out: unknown;
    for (const o of this.overrides) if ((out = o(seen)) !== undefined) break;
    if (out === undefined) {
      const route = this.routes.find((r) => r.method === seen.method && r.host === seen.host && r.regex.test(seen.path));
      if (route) {
        seen.routed = true;
        const m = route.regex.exec(seen.path)!;
        const params = Object.fromEntries(names(route.template).map((n, i) => [n, m[i + 1]]));
        out = route.handler(seen, params);
      } else {
        this.unrouted.push(seen);
        out = error(404, `fake Google has no answer for ${seen.method} ${seen.host}${seen.path}`);
      }
    }
    return toResponse(out, init.signal);
  }
}

async function readBody(body: unknown): Promise<Buffer> {
  if (body === undefined || body === null) return Buffer.alloc(0);
  if (typeof body === "string") return Buffer.from(body);
  if (Buffer.isBuffer(body)) return body;
  if (body instanceof Uint8Array) return Buffer.from(body);
  const chunks: Buffer[] = [];
  for await (const c of body as Readable) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
  return Buffer.concat(chunks);
}

function splitBody(seen: Seen, contentType: string, raw: Buffer): void {
  if (raw.length === 0) return;
  if (/json/i.test(contentType)) {
    seen.body = JSON.parse(raw.toString("utf8"));
    return;
  }
  const boundary = /boundary=("?)([^";]+)\1/i.exec(contentType)?.[2];
  if (boundary) {
    const parts = multipart(raw, boundary);
    const first = parts[0];
    seen.body = first && /json/i.test(first.headers["content-type"] ?? "") ? JSON.parse(first.body.toString("utf8")) : undefined;
    seen.media = parts[1]?.body;
    return;
  }
  seen.media = raw;
}

export function multipart(raw: Buffer, boundary: string): Part[] {
  const text = raw.toString("latin1");
  const parts: Part[] = [];
  for (const chunk of text.split(`--${boundary}`).slice(1)) {
    if (chunk.startsWith("--")) break;
    const body = chunk.replace(/^\r?\n/, "");
    const cut = body.search(/\r?\n\r?\n/);
    const head = body.slice(0, cut);
    const rest = body.slice(cut).replace(/^\r?\n\r?\n/, "").replace(/\r?\n$/, "");
    const headers: Record<string, string> = {};
    for (const line of head.split(/\r?\n/)) {
      const i = line.indexOf(":");
      if (i > 0) headers[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim();
    }
    parts.push({ headers, body: Buffer.from(rest, "latin1") });
  }
  return parts;
}

function toResponse(out: unknown, signal?: AbortSignal): Promise<Response> | Response {
  const r = out instanceof Reply ? out : new Reply(200, out);
  if (r.opts.hang) {
    return new Promise((_, reject) => {
      const stop = () => reject(Object.assign(new Error("This operation was aborted"), { name: "AbortError" }));
      if (signal?.aborted) stop();
      else signal?.addEventListener("abort", stop, { once: true });
    });
  }
  const bytes = r.opts.bytes;
  const headers = { "content-type": bytes ? "application/octet-stream" : "application/json; charset=UTF-8", ...r.opts.headers };
  const payload = bytes ?? (r.status === 204 ? null : JSON.stringify(r.body));
  return new NodeResponse(payload as never, { status: r.status, headers }) as unknown as Response;
}

/** A parsed RFC 5322 message as Gmail receives it in the `raw` field. */
export interface Mime {
  headers: Record<string, string>;
  /** The header block as sent, before any decoding. */
  rawHead: string;
  text: string;
  attachments: Array<{ filename: string; data: Buffer }>;
}

function decodeWords(v: string): string {
  return v.replace(/=\?UTF-8\?B\?([^?]*)\?=(\s+(?==\?UTF-8\?B\?))?/gi, (_m, b64) => Buffer.from(b64, "base64").toString("utf8"));
}

export function parseMime(rawBase64url: string): Mime {
  const buf = Buffer.from(rawBase64url, "base64url");
  const split = (b: Buffer) => {
    const t = b.toString("latin1");
    const i = t.search(/\r?\n\r?\n/);
    const head = t.slice(0, i);
    const body = Buffer.from(t.slice(i).replace(/^\r?\n\r?\n/, ""), "latin1");
    const headers: Record<string, string> = {};
    let last = "";
    for (const line of head.split(/\r?\n/)) {
      if (/^\s/.test(line) && last) headers[last] += ` ${line.trim()}`;
      else {
        const k = line.indexOf(":");
        last = line.slice(0, k).toLowerCase();
        headers[last] = line.slice(k + 1).trim();
      }
    }
    return { headers, body };
  };
  const decodeBody = (h: Record<string, string>, b: Buffer): Buffer =>
    /base64/i.test(h["content-transfer-encoding"] ?? "") ? Buffer.from(b.toString("latin1").replace(/\s+/g, ""), "base64") : b;
  const top = split(buf);
  // Headers sent as raw UTF-8 were read as latin1 above; read them back as UTF-8.
  const headers = Object.fromEntries(
    Object.entries(top.headers).map(([k, v]) => [k, decodeWords(Buffer.from(v, "latin1").toString("utf8"))])
  );
  const attachments: Mime["attachments"] = [];
  let text = "";
  const boundary = /boundary="?([^";]+)"?/i.exec(top.headers["content-type"] ?? "")?.[1];
  if (boundary) {
    for (const p of multipart(top.body, boundary)) {
      const disposition = p.headers["content-disposition"] ?? "";
      if (/attachment/i.test(disposition)) {
        const name = /filename="?([^";]+)"?/i.exec(disposition)?.[1] ?? "";
        attachments.push({ filename: decodeWords(name), data: decodeBody(p.headers, p.body) });
      } else text += decodeBody(p.headers, p.body).toString("utf8");
    }
  } else text = decodeBody(top.headers, top.body).toString("utf8");
  return { headers, rawHead: buf.toString("latin1").split(/\r?\n\r?\n/)[0], text, attachments };
}

/** Google's answers, in the shape each API returns them. Ids come from the path so a check can tell them apart. */
const b64 = (s: string) => Buffer.from(s).toString("base64url");
const header = (name: string, value: string) => ({ name, value });

export function gmailMessage(id: string, threadId = "t1") {
  const parts: any[] = [{ partId: "0", mimeType: "text/plain", filename: "", body: { size: 20, data: b64(`Hello from ${id}`) } }];
  if (id === "m-att") parts.push({ partId: "1", mimeType: "application/pdf", filename: "report.pdf", body: { attachmentId: "att1", size: 11 } });
  return {
    id,
    threadId,
    labelIds: ["INBOX", "UNREAD"],
    snippet: `Hello from ${id}`,
    historyId: "9001",
    internalDate: "1767225600000",
    sizeEstimate: 2048,
    payload: {
      partId: "",
      mimeType: parts.length > 1 ? "multipart/mixed" : "multipart/alternative",
      filename: "",
      headers: [
        header("From", "Alice <alice@example.com>"),
        header("To", "me@example.com"),
        header("Subject", `Subject of ${id}`),
        header("Date", "Thu, 01 Jan 2026 09:00:00 +0000"),
        header("Message-ID", `<${id}@mail.example.com>`),
        header("References", "<m0@mail.example.com>"),
      ],
      body: { size: 0 },
      parts,
    },
  };
}

function addGmail(g: FakeGoogle): void {
  const labels = [
    { id: "INBOX", name: "INBOX", type: "system" },
    { id: "UNREAD", name: "UNREAD", type: "system" },
    { id: "Label_1", name: "Projects", type: "user" },
  ];
  const me = "/gmail/v1/users/me";
  /** The label a test made, and how many more lists show it once it is deleted. */
  let made: { label: any; lists: number } | undefined;
  g.route("GET", "gmail", `${me}/labels`, () => ({ labels: made && made.lists-- > 0 ? [...labels, made.label] : labels }))
    .route("POST", "gmail", `${me}/labels`, (r) => (made = { label: { id: "Label_9", type: "user", ...r.body }, lists: Infinity }).label)
    .route("PATCH", "gmail", `${me}/labels/{id}`, (r, p) => (p.id === made?.label.id ? Object.assign(made.label, r.body) : { id: p.id, type: "user", ...r.body }))
    .route("DELETE", "gmail", `${me}/labels/{id}`, (_r, p) => {
      if (p.id === made?.label.id) made!.lists = g.labelDeleteLag;
      return new Reply(204);
    })
    .route("GET", "gmail", `${me}/profile`, (r) => ({ emailAddress: r.token === "tok-home" ? "home@example.com" : "me@example.com", messagesTotal: 4200, threadsTotal: 1800, historyId: "9001" }))
    .route("GET", "gmail", `${me}/messages`, (r) => ({
      messages: [{ id: "m1", threadId: "t1" }, { id: "m2", threadId: "t2" }],
      nextPageToken: r.query.pageToken ? undefined : "next-1",
      resultSizeEstimate: 2,
    }))
    .route("GET", "gmail", `${me}/messages/{id}`, (_r, p) => gmailMessage(p.id, p.id === "m2" ? "t2" : "t1"))
    .route("GET", "gmail", `${me}/messages/{id}/attachments/{att}`, (_r, p) => ({ size: 11, data: b64("%PDF-1.4 abc") + "", attachmentId: p.att }))
    .route("POST", "gmail", `${me}/messages/send`, () => ({ id: "sent-1", threadId: "t-sent", labelIds: ["SENT"] }))
    .route("POST", "gmail", `${me}/messages/batchModify`, () => new Reply(204))
    .route("POST", "gmail", `${me}/messages/{id}/trash`, (_r, p) => ({ id: p.id, labelIds: ["TRASH"] }))
    .route("POST", "gmail", `${me}/messages/{id}/untrash`, (_r, p) => ({ id: p.id, labelIds: ["INBOX"] }))
    .route("GET", "gmail", `${me}/threads/{id}`, (_r, p) => ({
      id: p.id,
      historyId: "9001",
      messages: [gmailMessage("m1", p.id), gmailMessage("m2", p.id)],
    }))
    .route("POST", "gmail", `${me}/threads/{id}/modify`, (_r, p) => ({ id: p.id, messages: [] }))
    .route("POST", "gmail", `${me}/threads/{id}/trash`, (_r, p) => ({ id: p.id }))
    .route("POST", "gmail", `${me}/threads/{id}/untrash`, (_r, p) => ({ id: p.id }))
    .route("GET", "gmail", `${me}/drafts`, () => ({ drafts: [{ id: "d1", message: { id: "m1", threadId: "t1" } }, { id: "d2", message: { id: "m2", threadId: "t2" } }], resultSizeEstimate: 2 }))
    .route("GET", "gmail", `${me}/drafts/{id}`, (_r, p) => ({ id: p.id, message: gmailMessage(p.id === "d2" ? "m2" : "m1") }))
    .route("POST", "gmail", `${me}/drafts`, () => ({ id: "d-new", message: { id: "m-draft", threadId: "t-draft" } }))
    .route("PUT", "gmail", `${me}/drafts/{id}`, (_r, p) => ({ id: p.id, message: { id: "m-draft", threadId: "t-draft" } }))
    .route("DELETE", "gmail", `${me}/drafts/{id}`, () => new Reply(204))
    .route("POST", "gmail", `${me}/drafts/send`, () => ({ id: "m-sent", threadId: "t-sent", labelIds: ["SENT"] }))
    .route("GET", "gmail", `${me}/history`, () => ({ history: [{ id: "9002", messagesAdded: [{ message: { id: "m3", threadId: "t3" } }] }], historyId: "9003" }))
    .route("GET", "gmail", `${me}/settings/filters`, () => ({ filter: [{ id: "f1", criteria: { from: "boss@example.com" }, action: { addLabelIds: ["Label_1"] } }] }))
    .route("POST", "gmail", `${me}/settings/filters`, (r) => ({ id: "f9", ...r.body }))
    .route("DELETE", "gmail", `${me}/settings/filters/{id}`, () => new Reply(204))
    .route("GET", "gmail", `${me}/settings/vacation`, () => ({ enableAutoReply: false, responseSubject: "Away", responseBodyPlainText: "Back Monday" }))
    .route("PUT", "gmail", `${me}/settings/vacation`, (r) => r.body)
    .route("GET", "gmail", `${me}/settings/sendAs`, () => ({ sendAs: [{ sendAsEmail: "me@example.com", displayName: "Me", isPrimary: true, isDefault: true, verificationStatus: "accepted", signature: "-- Me" }] }))
    .route("PATCH", "gmail", `${me}/settings/sendAs/{email}`, (r, p) => ({ sendAsEmail: p.email, ...r.body }))
    .route("GET", "gmail", `${me}/settings/forwardingAddresses`, () => ({ forwardingAddresses: [{ forwardingEmail: "fwd@example.com", verificationStatus: "accepted" }] }))
    .route("GET", "gmail", `${me}/settings/forwardingAddresses/{email}`, (_r, p) => ({ forwardingEmail: p.email, verificationStatus: "accepted" }))
    .route("GET", "gmail", `${me}/settings/autoForwarding`, () => ({ enabled: false }))
    .route("GET", "gmail", `${me}/settings/imap`, () => ({ enabled: true, autoExpunge: true, expungeBehavior: "archive", maxFolderSize: 0 }))
    .route("PUT", "gmail", `${me}/settings/imap`, (r) => r.body)
    .route("GET", "gmail", `${me}/settings/pop`, () => ({ accessWindow: "disabled", disposition: "leaveInInbox" }))
    .route("PUT", "gmail", `${me}/settings/pop`, (r) => r.body)
    .route("GET", "gmail", `${me}/settings/language`, () => ({ displayLanguage: "en" }))
    .route("PUT", "gmail", `${me}/settings/language`, (r) => r.body);
}

const calendarEvent = (id: string, extra: Record<string, unknown> = {}) => ({
  kind: "calendar#event",
  id,
  status: "confirmed",
  htmlLink: `https://www.google.com/calendar/event?eid=${id}`,
  summary: `Event ${id}`,
  start: { dateTime: "2026-10-06T10:00:00-07:00" },
  end: { dateTime: "2026-10-06T11:00:00-07:00" },
  organizer: { email: "me@example.com", self: true },
  attendees: [
    { email: "me@example.com", self: true, responseStatus: "needsAction" },
    { email: "guest@example.com", responseStatus: "accepted" },
  ],
  ...extra,
});

function addCalendar(g: FakeGoogle): void {
  const c = "/calendar/v3";
  g.route("POST", "www", `${c}/freeBusy`, (r) => ({
    kind: "calendar#freeBusy",
    calendars: {
      primary: { busy: r.token === "tok-home" ? [{ start: "2026-10-06T20:00:00Z", end: "2026-10-06T21:00:00Z" }] : [{ start: "2026-10-06T17:00:00Z", end: "2026-10-06T18:00:00Z" }] },
    },
  }))
    .route("GET", "www", `${c}/calendars/{cal}/events`, (_r, p) => ({ kind: "calendar#events", items: [calendarEvent(`${p.cal}-e1`), calendarEvent(`${p.cal}-e2`)] }))
    .route("POST", "www", `${c}/calendars/{cal}/events`, (r) => calendarEvent("ev-new", { ...(r.body as object) }))
    .route("POST", "www", `${c}/calendars/{cal}/events/quickAdd`, (r) => calendarEvent("ev-quick", { summary: r.query.text?.[0] }))
    .route("GET", "www", `${c}/calendars/{cal}/events/{id}`, (_r, p) => calendarEvent(p.id))
    .route("PATCH", "www", `${c}/calendars/{cal}/events/{id}`, (r, p) => calendarEvent(p.id, { ...(r.body as object) }))
    .route("DELETE", "www", `${c}/calendars/{cal}/events/{id}`, () => new Reply(204))
    .route("GET", "www", `${c}/calendars/{cal}/events/{id}/instances`, (_r, p) => ({ items: [calendarEvent(`${p.id}_20261006`, { recurringEventId: p.id })] }))
    .route("POST", "www", `${c}/calendars/{cal}/events/{id}/move`, (_r, p) => calendarEvent(p.id))
    .route("GET", "www", `${c}/users/me/calendarList`, () => ({
      items: [{ id: "me@example.com", summary: "Me", primary: true, accessRole: "owner" }, { id: "team@group.calendar.google.com", summary: "Team", accessRole: "writer" }],
    }))
    .route("POST", "www", `${c}/calendars`, (r) => ({ id: "cal-new", timeZone: "UTC", ...(r.body as object) }))
    .route("PATCH", "www", `${c}/calendars/{cal}`, (r, p) => ({ id: p.cal, ...(r.body as object) }))
    .route("DELETE", "www", `${c}/calendars/{cal}`, () => new Reply(204))
    .route("GET", "www", `${c}/calendars/{cal}/acl`, () => ({ items: [{ id: "user:guest@example.com", role: "reader", scope: { type: "user", value: "guest@example.com" } }] }))
    .route("POST", "www", `${c}/calendars/{cal}/acl`, (r) => ({ id: "user:guest@example.com", ...(r.body as object) }))
    .route("DELETE", "www", `${c}/calendars/{cal}/acl/{rule*}`, () => new Reply(204))
    .route("GET", "www", `${c}/colors`, () => ({ calendar: { "1": { background: "#ac725e", foreground: "#1d1d1d" } }, event: { "1": { background: "#a4bdfc", foreground: "#1d1d1d" } } }))
    .route("GET", "www", `${c}/users/me/settings`, () => ({ items: [{ id: "timezone", value: "America/Los_Angeles" }] }));
}

function addMeet(g: FakeGoogle): void {
  const space = (id: string, extra: object = {}) => ({ name: `spaces/${id}`, meetingUri: `https://meet.google.com/${id}`, meetingCode: id, config: { accessType: "TRUSTED", entryPointAccess: "ALL" }, ...extra });
  const rec = "/v2/conferenceRecords/{rec}";
  g.route("POST", "meet", "/v2/spaces", (r) => space("abc-mnop-xyz", { config: (r.body as any)?.config }))
    .route("GET", "meet", "/v2/spaces/{id}", (_r, p) => space(p.id))
    .route("PATCH", "meet", "/v2/spaces/{id}", (r, p) => space(p.id, { config: (r.body as any)?.config }))
    .route("POST", "meet", "/v2/spaces/{id}:endActiveConference", () => ({}))
    .route("GET", "meet", "/v2/conferenceRecords", () => ({ conferenceRecords: [{ name: "conferenceRecords/c1", startTime: "2026-10-06T10:00:00Z", space: "spaces/abc-mnop-xyz" }] }))
    .route("GET", "meet", rec, (_r, p) => ({ name: `conferenceRecords/${p.rec}`, startTime: "2026-10-06T10:00:00Z", endTime: "2026-10-06T11:00:00Z" }))
    .route("GET", "meet", `${rec}/participants`, (_r, p) => ({ participants: [{ name: `conferenceRecords/${p.rec}/participants/p1`, signedinUser: { user: "users/1", displayName: "Alice" } }] }))
    .route("GET", "meet", `${rec}/participants/{part}/participantSessions`, (_r, p) => ({ participantSessions: [{ name: `conferenceRecords/${p.rec}/participants/${p.part}/participantSessions/s1`, startTime: "2026-10-06T10:00:00Z" }] }))
    .route("GET", "meet", `${rec}/recordings`, (_r, p) => ({ recordings: [{ name: `conferenceRecords/${p.rec}/recordings/r1`, state: "FILE_GENERATED", driveDestination: { file: "files/rec1" } }] }))
    .route("GET", "meet", `${rec}/transcripts`, (_r, p) => ({ transcripts: [{ name: `conferenceRecords/${p.rec}/transcripts/t1`, state: "FILE_GENERATED", docsDestination: { document: "documents/doc1" } }] }))
    .route("GET", "meet", `${rec}/transcripts/{tr}/entries`, (r, p) => ({
      transcriptEntries: [{ name: `conferenceRecords/${p.rec}/transcripts/${p.tr}/entries/${r.query.pageToken ? "e2" : "e1"}`, text: "Hello", languageCode: "en-US" }],
      nextPageToken: r.query.pageToken ? undefined : "entries-2",
    }));
}

export const driveFile = (id: string, extra: object = {}) => {
  const native = /^(doc|sheet|slides|form)/.test(id);
  return {
    kind: "drive#file",
    id,
    name: `File ${id}`,
    mimeType: native ? `application/vnd.google-apps.${id.startsWith("doc") ? "document" : id.startsWith("sheet") ? "spreadsheet" : "presentation"}` : "application/pdf",
    ...(native ? {} : { size: "11" }),
    createdTime: "2026-01-01T09:00:00.000Z",
    modifiedTime: "2026-02-01T09:00:00.000Z",
    webViewLink: `https://drive.google.com/file/d/${id}/view`,
    parents: ["folder1"],
    ...extra,
  };
};

/** A ZIP with stored (uncompressed) entries; a name ending in "/" is a folder. */
export function buildZip(entries: Array<{ name: string; data?: Buffer }>): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const e of entries) {
    const name = Buffer.from(e.name);
    const data = e.data ?? Buffer.alloc(0);
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x800, 6);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x800, 8);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, name, data);
    centrals.push(central, name);
    offset += 30 + name.length + data.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

export const ZIP_ENTRIES = [{ name: "docs/" }, { name: "docs/readme.txt", data: Buffer.from("hello zip") }, { name: "top.png", data: Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]) }];
const SAMPLE_ZIP = buildZip(ZIP_ENTRIES);

function addDrive(g: FakeGoogle): void {
  const d = "/drive/v3";
  const media = (r: Seen) => r.query.alt?.[0] === "media";
  const bytes = (b: string) => new Reply(200, {}, { bytes: Buffer.from(b) });
  g.route("GET", "www", `${d}/files`, (r) => ({
    kind: "drive#fileList",
    files: [driveFile("file1"), driveFile("doc1")],
    nextPageToken: r.query.pageToken ? undefined : "page-2",
  }))
    .route("GET", "www", `${d}/files/{id}`, (r, p) =>
      p.id === "zip1" ? (media(r) ? new Reply(200, {}, { bytes: SAMPLE_ZIP }) : driveFile(p.id, { name: "bundle.zip", mimeType: "application/zip", size: String(SAMPLE_ZIP.length) })) : media(r) ? bytes("%PDF-1.4 abc") : driveFile(p.id)
    )
    .route("PATCH", "www", `${d}/files/{id}`, (r, p) => driveFile(p.id, r.body as object))
    .route("POST", "www", `${d}/files`, (r) => driveFile("new-file", r.body as object))
    .route("POST", "www", `${d}/files/{id}/copy`, (r) => driveFile("copy-file", r.body as object))
    .route("POST", "www", "/upload/drive/v3/files", (r) =>
      r.query.uploadType?.[0] === "resumable"
        ? new Reply(200, {}, { headers: { location: "https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=XYZ" } })
        : driveFile("new-file", r.body as object)
    )
    .route("PATCH", "www", "/upload/drive/v3/files/{id}", (r, p) => driveFile(p.id, r.body as object))
    .route("GET", "www", `${d}/files/{id}/export`, () => bytes("exported text"))
    .route("GET", "www", `${d}/files/{id}/permissions`, () => ({ permissions: [{ id: "p1", type: "user", emailAddress: "owner@example.com", role: "owner" }] }))
    .route("POST", "www", `${d}/files/{id}/permissions`, (r) => ({ id: "p-new", ...(r.body as object) }))
    .route("PATCH", "www", `${d}/files/{id}/permissions/{pid}`, (r, p) => ({ id: p.pid, ...(r.body as object) }))
    .route("DELETE", "www", `${d}/files/{id}/permissions/{pid}`, () => new Reply(204))
    .route("GET", "www", `${d}/files/{id}/revisions`, () => ({ revisions: [{ id: "rev1", modifiedTime: "2026-01-02T00:00:00.000Z", size: "14" }] }))
    .route("GET", "www", `${d}/files/{id}/revisions/{rid}`, (r) => (media(r) ? bytes("revision bytes") : { id: "rev1", mimeType: "application/pdf", size: "14", originalFilename: "report.pdf" }))
    .route("GET", "www", `${d}/drives`, () => ({ drives: [{ id: "drive1", name: "Team drive", createdTime: "2026-01-01T00:00:00.000Z" }] }))
    .route("GET", "www", `${d}/about`, () => ({ storageQuota: { limit: "16106127360", usage: "4200000000", usageInDrive: "3000000000", usageInDriveTrash: "1000" }, user: { displayName: "Me", emailAddress: "me@example.com" } }));
}

const textPara = (start: number, text: string, extra: Record<string, unknown> = {}) => ({
  startIndex: start,
  endIndex: start + text.length,
  paragraph: { elements: [{ startIndex: start, endIndex: start + text.length, textRun: { content: text } }], paragraphStyle: { namedStyleType: "NORMAL_TEXT" }, ...extra },
});

function addDocs(g: FakeGoogle): void {
  const tab = (tabId: string, title: string, index: number, content: unknown[]) => ({
    tabProperties: { tabId, title, index, nestingLevel: 0 },
    documentTab: { body: { content } },
  });
  const heading = textPara(1, "Intro\n", {});
  // Bold inside the heading, as real documents have: docs_read_markdown prints it as "# **Intro**".
  Object.assign(heading.paragraph.elements[0].textRun, { textStyle: { bold: true } });
  heading.paragraph.paragraphStyle = { namedStyleType: "HEADING_1", headingId: "h.intro" } as never;
  const doc = (id: string, title = "Plan") => ({
    documentId: id,
    title,
    tabs: [
      tab("t.0", "Notes", 0, [{ endIndex: 1, sectionBreak: {} }, heading, textPara(7, "Body text here\n")]),
      tab("t.1", "Archive", 1, [{ endIndex: 1, sectionBreak: {} }, textPara(1, "\n")]),
    ],
  });
  g.route("GET", "docs", "/v1/documents/{id}", (_r, p) => doc(p.id))
    .route("POST", "docs", "/v1/documents", (r) => doc("doc-new", r.body.title))
    .route("POST", "docs", "/v1/documents/{id}:batchUpdate", (r, p) => ({
      documentId: p.id,
      replies: r.body.requests.map((q: any) => (q.addDocumentTab ? { addDocumentTab: { tabProperties: { tabId: "t.new", title: q.addDocumentTab.tabProperties.title } } } : {})),
    }));
}

function addSlides(g: FakeGoogle): void {
  const run = (content: string) => ({ textRun: { content } });
  const deck = (id: string) => ({
    presentationId: id,
    title: "Q3 review",
    slides: [
      {
        objectId: "slide_1",
        pageElements: [
          { objectId: "title_1", shape: { text: { textElements: [run("Q3 review\n")] } } },
          { objectId: "table_1", table: { tableRows: [{ tableCells: [{ text: { textElements: [run("Region\n")] } }, { text: { textElements: [run("Sales\n")] } }] }] } },
        ],
        slideProperties: { notesPage: { notesProperties: { speakerNotesObjectId: "notes_1" }, pageElements: [{ objectId: "notes_1", shape: { text: { textElements: [run("old notes\n")] } } }] } },
      },
      { objectId: "slide_2", pageElements: [], slideProperties: { notesPage: { notesProperties: { speakerNotesObjectId: "notes_2" }, pageElements: [{ objectId: "notes_2", shape: {} }] } } },
    ],
  });
  g.route("GET", "slides", "/v1/presentations/{id}", (_r, p) => deck(p.id))
    .route("POST", "slides", "/v1/presentations/{id}:batchUpdate", (r, p) => ({
      presentationId: p.id,
      replies: r.body.requests.map((q: any) => (q.duplicateObject ? { duplicateObject: { objectId: `${q.duplicateObject.objectId}_copy` } } : q.createImage ? { createImage: { objectId: "img_1" } } : {})),
    }))
    .route("GET", "slides", "/v1/presentations/{id}/pages/{page}/thumbnail", () => ({ contentUrl: "https://lh3.googleusercontent.com/thumb/abc", width: 1600, height: 900 }))
    .route("GET", "content", "/thumb/{name}", () => new Reply(200, {}, { bytes: Buffer.from("\x89PNG fake image", "latin1") }));
}

export const SHEET_VALUES = [["Name", "Qty", "Price"], ["Widget", "4", "2.50"], ["Gadget", "7", "9.99"]];

function addSheets(g: FakeGoogle): void {
  const props = (sheetId: number, title: string, index: number) => ({ sheetId, title, index, gridProperties: { rowCount: 1000, columnCount: 26 } });
  const v = "/v4/spreadsheets/{id}/values/{range*}";
  g.route("GET", "sheets", "/v4/spreadsheets/{id}", (_r, p) => ({ spreadsheetId: p.id, properties: { title: "Budget" }, sheets: [{ properties: props(0, "Sheet1", 0) }, { properties: props(77, "Totals", 1) }] }))
    .route("POST", "sheets", "/v4/spreadsheets", (r) => ({
      spreadsheetId: "sheet-new",
      spreadsheetUrl: "https://docs.google.com/spreadsheets/d/sheet-new/edit",
      sheets: (r.body.sheets ?? [{ properties: { title: "Sheet1" } }]).map((s: any, i: number) => ({ properties: props(i, s.properties.title, i) })),
    }))
    .route("GET", "sheets", v, (_r, p) => ({ range: p.range.includes("!") ? p.range : `Sheet1!${p.range}`, majorDimension: "ROWS", values: SHEET_VALUES }))
    .route("PUT", "sheets", v, (r, p) => ({ spreadsheetId: p.id, updatedRange: p.range, updatedRows: r.body.values.length, updatedColumns: r.body.values[0].length, updatedCells: r.body.values.flat().length }))
    .route("POST", "sheets", "/v4/spreadsheets/{id}/values/{range*}:append", (r, p) => ({ spreadsheetId: p.id, tableRange: "Sheet1!A1:C3", updates: { updatedRange: "Sheet1!A4:C4", updatedRows: r.body.values.length } }))
    .route("POST", "sheets", "/v4/spreadsheets/{id}/values/{range*}:clear", (_r, p) => ({ spreadsheetId: p.id, clearedRange: p.range }))
    .route("POST", "sheets", "/v4/spreadsheets/{id}:batchUpdate", (r, p) => ({
      spreadsheetId: p.id,
      replies: r.body.requests.map((q: any) => (q.addSheet ? { addSheet: { properties: props(1234, q.addSheet.properties.title, q.addSheet.properties.index ?? 2) } } : {})),
    }));
}

function addComments(g: FakeGoogle): void {
  const d = "/drive/v3/files/{id}/comments";
  const author = { displayName: "Alice", emailAddress: "alice@example.com" };
  g.route("GET", "www", d, () => ({
    comments: [
      { id: "c1", content: "Please fix this", author, resolved: false, replies: [] },
      { id: "c2", content: "Done already", author, resolved: true, replies: [] },
    ],
  }))
    .route("POST", "www", d, (r) => ({ id: "c-new", author, replies: [], ...(r.body as object) }))
    .route("DELETE", "www", `${d}/{cid}`, () => new Reply(204))
    .route("POST", "www", `${d}/{cid}/replies`, (r) => ({ id: "r-new", author, ...(r.body as object) }));
}

function addTasks(g: FakeGoogle): void {
  const t = "/tasks/v1";
  const task = (id: string, extra: object = {}) => ({ kind: "tasks#task", id, title: `Task ${id}`, status: "needsAction", updated: "2026-10-01T00:00:00.000Z", position: "00000000000000000001", ...extra });
  g.route("GET", "tasks", `${t}/users/@me/lists`, () => ({ items: [{ id: "list1", title: "Work", updated: "2026-10-01T00:00:00.000Z" }, { id: "list2", title: "Home", updated: "2026-10-02T00:00:00.000Z" }] }))
    .route("POST", "tasks", `${t}/users/@me/lists`, (r) => ({ id: "list-new", ...(r.body as object) }))
    .route("PATCH", "tasks", `${t}/users/@me/lists/{list}`, (r, p) => ({ id: p.list, ...(r.body as object) }))
    .route("DELETE", "tasks", `${t}/users/@me/lists/{list}`, () => new Reply(204))
    .route("GET", "tasks", `${t}/lists/{list}/tasks`, () => ({ items: [task("tk1"), task("tk2", { status: "completed", completed: "2026-10-02T00:00:00.000Z" })] }))
    .route("POST", "tasks", `${t}/lists/{list}/tasks`, (r) => task("tk-new", r.body as object))
    .route("GET", "tasks", `${t}/lists/{list}/tasks/{id}`, (_r, p) => task(p.id))
    .route("PATCH", "tasks", `${t}/lists/{list}/tasks/{id}`, (r, p) => task(p.id, r.body as object))
    .route("DELETE", "tasks", `${t}/lists/{list}/tasks/{id}`, () => new Reply(204))
    .route("POST", "tasks", `${t}/lists/{list}/tasks/{id}/move`, (_r, p) => task(p.id))
    .route("POST", "tasks", `${t}/lists/{list}/clear`, () => new Reply(204));
}

function addPeople(g: FakeGoogle): void {
  const person = (resourceName: string, extra: object = {}) => ({
    resourceName,
    etag: "etag1",
    names: [{ displayName: "Ann Lee", givenName: "Ann", familyName: "Lee" }],
    emailAddresses: [{ value: "ann@example.com" }],
    phoneNumbers: [{ value: "+1 555 0100" }],
    ...extra,
  });
  const v = "/v1";
  g.route("GET", "people", `${v}/people:searchContacts`, () => ({ results: [{ person: person("people/c1") }] }))
    .route("GET", "people", `${v}/otherContacts:search`, () => ({ results: [{ person: person("otherContacts/o1", { names: [{ displayName: "Bob Other" }], emailAddresses: [{ value: "bob@example.net" }] }) }] }))
    .route("GET", "people", `${v}/people:searchDirectoryPeople`, () => ({ people: [person("people/d1")], totalSize: 1 }))
    .route("GET", "people", `${v}/people:listDirectoryPeople`, () => ({ people: [person("people/d1")], nextPageToken: "dir-2" }))
    .route("GET", "people", `${v}/people/me/connections`, () => ({ connections: [person("people/c1")], nextPageToken: "conn-2", totalItems: 40 }))
    .route("GET", "people", `${v}/people/{id}`, (_r, p) => person(`people/${p.id}`))
    .route("POST", "people", `${v}/people:createContact`, (r) => person("people/c-new", r.body as object))
    .route("PATCH", "people", `${v}/people/{id}:updateContact`, (r, p) => person(`people/${p.id}`, r.body as object))
    .route("DELETE", "people", `${v}/people/{id}:deleteContact`, () => ({}))
    .route("GET", "people", `${v}/contactGroups`, () => ({ contactGroups: [{ resourceName: "contactGroups/g1", name: "Friends", groupType: "USER_CONTACT_GROUP", memberCount: 3 }] }))
    .route("POST", "people", `${v}/contactGroups`, (r) => ({ resourceName: "contactGroups/g-new", name: r.body.contactGroup.name }))
    .route("POST", "people", `${v}/contactGroups/{id}/members:modify`, () => ({ notFoundResourceNames: ["people/missing"] }))
    .route("POST", "people", `${v}/otherContacts/{id}:copyOtherContactToMyContactsGroup`, () => person("people/c-copied"));
}

function addChat(g: FakeGoogle): void {
  const v = "/v1";
  const space = (id: string, extra: object = {}) => ({ name: `spaces/${id}`, displayName: `Space ${id}`, spaceType: "SPACE", spaceUri: `https://chat.google.com/room/${id}`, ...extra });
  const message = (sp: string, id: string, extra: object = {}) => ({
    name: `spaces/${sp}/messages/${id}`,
    sender: { name: "users/1" },
    text: `Message ${id}`,
    thread: { name: `spaces/${sp}/threads/t1` },
    createTime: "2026-10-06T10:00:00Z",
    attachment: id === "m1" ? [{ contentName: "a.txt", contentType: "text/plain", attachmentDataRef: { resourceName: "res-1" } }] : undefined,
    ...extra,
  });
  const member = (sp: string, who: string, extra: object = {}) => ({ name: `spaces/${sp}/members/${who}`, member: { name: `users/${who}`, displayName: who, type: "HUMAN" }, role: "ROLE_MEMBER", state: "JOINED", ...extra });
  /** The space a test made; the others never change. */
  let made: any;
  /** The field paths spaces.patch documents; Google names a refused one in snake case. */
  const PATCHABLE = /^(space_details|display_name|space_type|space_history_state|access_settings\..+|permission_settings\..+)$/;
  const patchSpace = (r: Seen, id: string) => {
    const paths = (r.query.updateMask?.[0] ?? "").split(",");
    const bad = paths.map((m) => m.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`)).find((m) => !PATCHABLE.test(m));
    if (bad !== undefined) return error(400, `Invalid update mask: ${bad}.`);
    if (made?.name !== `spaces/${id}`) return space(id, r.body);
    // A path replaces the whole field, so a description sent alone clears the guidelines.
    for (const m of paths) made[m.replace(/_([a-z])/g, (_x, c) => c.toUpperCase())] = r.body[m];
    return made;
  };
  g.route("GET", "chat", `${v}/spaces`, () => ({ spaces: [space("s1", { displayName: "Team" }), space("s2")] }))
    .route("POST", "chat", `${v}/spaces`, (r) => (made = space("s-new", r.body)))
    .route("POST", "chat", `${v}/spaces:setup`, (r) => space("s-setup", r.body.space))
    .route("GET", "chat", `${v}/spaces:findDirectMessage`, (r) => (r.query.name?.[0] === "users/new@example.com" ? error(404, "Not found") : space("dm1", { spaceType: "DIRECT_MESSAGE" })))
    .route("GET", "chat", `${v}/spaces/{s}`, (_r, p) =>
      made?.name !== `spaces/${p.s}` ? space(p.s, { spaceDetails: { description: "Launch talk", guidelines: "Be kind" } }) : made.deleted ? error(404, "Space not found.") : made
    )
    .route("PATCH", "chat", `${v}/spaces/{s}`, (r, p) => patchSpace(r, p.s))
    .route("DELETE", "chat", `${v}/spaces/{s}`, (_r, p) => {
      if (made?.name === `spaces/${p.s}`) made.deleted = true;
      return {};
    })
    .route("GET", "chat", `${v}/spaces/{s}/messages`, (_r, p) => ({ messages: [message(p.s, "m1"), message(p.s, "m2")] }))
    .route("POST", "chat", `${v}/spaces/{s}/messages`, (r, p) => message(p.s, "m-new", { ...r.body, thread: { name: `spaces/${p.s}/threads/t-new` } }))
    .route("POST", "chat", `${v}/spaces/-/messages:search`, () => ({ results: [{ message: message("s1", "m1") }], nextPageToken: "search-2" }))
    .route("GET", "chat", `${v}/spaces/{s}/messages/{m}`, (_r, p) => message(p.s, p.m))
    .route("PATCH", "chat", `${v}/spaces/{s}/messages/{m}`, (r, p) => message(p.s, p.m, r.body))
    .route("DELETE", "chat", `${v}/spaces/{s}/messages/{m}`, () => ({}))
    .route("GET", "chat", `${v}/spaces/{s}/members`, (_r, p) => ({ memberships: [member(p.s, "ann@example.com"), member(p.s, "bob@example.com", { role: "ROLE_ASSISTANT_MANAGER" })] }))
    .route("POST", "chat", `${v}/spaces/{s}/members`, (r, p) => ({ name: `spaces/${p.s}/members/new`, state: "INVITED", member: r.body.member }))
    .route("PATCH", "chat", `${v}/spaces/{s}/members/{who}`, (r, p) => member(p.s, p.who, r.body))
    .route("DELETE", "chat", `${v}/spaces/{s}/members/{who}`, () => ({}))
    .route("POST", "chat", `${v}/spaces/{s}/messages/{m}/reactions`, (r, p) => ({ name: `spaces/${p.s}/messages/${p.m}/reactions/r-new`, emoji: r.body.emoji }))
    .route("GET", "chat", `${v}/spaces/{s}/messages/{m}/reactions`, (_r, p) => ({ reactions: [{ name: `spaces/${p.s}/messages/${p.m}/reactions/r1`, emoji: { unicode: "\u{1F44D}" }, user: { name: "users/1" } }] }))
    .route("DELETE", "chat", `${v}/spaces/{s}/messages/{m}/reactions/{r}`, () => ({}))
    .route("GET", "chat", `${v}/spaces/{s}/messagePins`, (_r, p) => ({ messagePins: [{ name: `spaces/${p.s}/messagePins/p1`, message: `spaces/${p.s}/messages/m1` }] }))
    .route("POST", "chat", `${v}/spaces/{s}/messagePins`, (r, p) => ({ name: `spaces/${p.s}/messagePins/p-new`, message: r.body.message }))
    .route("DELETE", "chat", `${v}/spaces/{s}/messagePins/{pin}`, () => ({}))
    .route("GET", "chat", `${v}/users/me/spaces/{s}/spaceReadState`, (_r, p) => ({ name: `users/me/spaces/${p.s}/spaceReadState`, lastReadTime: "2026-10-05T09:00:00Z" }))
    .route("PATCH", "chat", `${v}/users/me/spaces/{s}/spaceReadState`, (r, p) => ({ name: `users/me/spaces/${p.s}/spaceReadState`, ...r.body }))
    .route("GET", "chat", `${v}/users/me/spaces/{s}/threads/{t}/threadReadState`, (_r, p) => ({ name: `users/me/spaces/${p.s}/threads/${p.t}/threadReadState`, lastReadTime: "2026-10-05T10:00:00Z" }))
    .route("GET", "chat", `${v}/users/me/spaces/{s}/spaceNotificationSetting`, (_r, p) => ({ name: `users/me/spaces/${p.s}/spaceNotificationSetting`, notificationSetting: "ALL", muteSetting: "UNMUTED" }))
    .route("PATCH", "chat", `${v}/users/me/spaces/{s}/spaceNotificationSetting`, (r, p) => ({ name: `users/me/spaces/${p.s}/spaceNotificationSetting`, ...r.body }))
    .route("POST", "chat", `/upload/v1/spaces/{s}/attachments:upload`, () => ({ attachmentDataRef: { attachmentUploadToken: "up-token-1" } }))
    .route("GET", "chat", `${v}/media/{res}`, () => new Reply(200, {}, { bytes: Buffer.from("attachment bytes") }));
}

function addForms(g: FakeGoogle): void {
  const v = "/v1/forms";
  const form = (id: string, extra: object = {}) => ({
    formId: id,
    info: { title: "Survey", documentTitle: "Survey" },
    responderUri: `https://docs.google.com/forms/d/e/${id}/viewform`,
    publishSettings: { publishState: { isPublished: true, isAcceptingResponses: true } },
    items: [
      { itemId: "i1", title: "Name", questionItem: { question: { questionId: "q1", textQuestion: {} } } },
      { itemId: "i2", title: "Color", questionItem: { question: { questionId: "q2", choiceQuestion: { type: "RADIO", options: [{ value: "Red" }, { value: "Blue" }] } } } },
    ],
    ...extra,
  });
  const response = (id: string) => ({
    responseId: id,
    lastSubmittedTime: "2026-10-02T00:00:00Z",
    respondentEmail: "ann@example.com",
    answers: { q1: { questionId: "q1", textAnswers: { answers: [{ value: "Ann" }] } }, q2: { questionId: "q2", textAnswers: { answers: [{ value: "Blue" }] } } },
  });
  /** The form a test made, which keeps its changes; the others never change. */
  let made: any;
  const get = (id: string) => (made?.formId === id ? made : form(id));
  const batch = (r: Seen, id: string) => {
    const f = structuredClone(get(id));
    for (const [i, q] of (r.body.requests as any[]).entries()) {
      if (q.createItem) f.items.splice(q.createItem.location.index, 0, { itemId: `i-new${f.items.length}`, ...q.createItem.item });
      if (q.deleteItem) f.items.splice(q.deleteItem.location.index, 1);
      if (q.moveItem) f.items.splice(q.moveItem.newLocation.index, 0, ...f.items.splice(q.moveItem.originalLocation.index, 1));
      if (q.updateFormInfo) Object.assign(f.info, q.updateFormInfo.info);
      if (q.updateSettings) f.settings = { ...f.settings, ...q.updateSettings.settings };
      if (q.updateItem) {
        const { item, location, updateMask } = q.updateItem;
        const old = f.items[location.index];
        if (!old) return error(400, `Invalid requests[${i}]: no item at that index.`);
        const question = (x: any) => !!(x.questionItem ?? x.questionGroupItem);
        // Google looks at the item sent, whatever the mask names.
        if (question(old) && !question(item)) {
          return error(400, `Invalid requests[${i}]: A QuestionItem or QuestionGroupItem cannot be changed into a non question Item type by an Update operation.`);
        }
        for (const field of new Set((updateMask as string).split(",").map((m) => m.split(".")[0]))) old[field] = item[field];
      }
    }
    if (made?.formId === id) made = f;
    return { form: r.body.includeFormInResponse ? f : undefined, replies: r.body.requests.map(() => ({})) };
  };
  g.route("POST", "forms", v, (r) => (made = form("form-new", { info: r.body.info, items: [] })))
    .route("GET", "forms", `${v}/{id}`, (_r, p) => get(p.id))
    .route("POST", "forms", `${v}/{id}:batchUpdate`, (r, p) => batch(r, p.id))
    .route("POST", "forms", `${v}/{id}:setPublishSettings`, (r, p) => ({ formId: p.id, publishSettings: r.body.publishSettings }))
    .route("GET", "forms", `${v}/{id}/responses`, () => ({ responses: [response("r1")] }))
    .route("GET", "forms", `${v}/{id}/responses/{rid}`, (_r, p) => response(p.rid))
    .route("GET", "forms", `${v}/{id}/watches`, () => ({ watches: [{ id: "w1", eventType: "RESPONSES", state: "ACTIVE" }] }))
    .route("POST", "forms", `${v}/{id}/watches`, (r) => ({ id: r.body.watchId ?? "w-new", state: "ACTIVE", ...r.body.watch }))
    .route("DELETE", "forms", `${v}/{id}/watches/{wid}`, () => ({}))
    .route("POST", "forms", `${v}/{id}/watches/{wid}:renew`, (_r, p) => ({ id: p.wid, state: "ACTIVE", expireTime: "2026-10-13T00:00:00Z" }));
}

export function newFakeGoogle(): FakeGoogle {
  const g = new FakeGoogle();
  addGmail(g);
  addCalendar(g);
  addMeet(g);
  addDrive(g);
  addDocs(g);
  addSlides(g);
  addSheets(g);
  addComments(g);
  addTasks(g);
  addPeople(g);
  addChat(g);
  addForms(g);
  // A renewal of a sign-in: the token every account gets when Google refused its token.
  g.route("POST", "oauth", "/token", () => ({ access_token: "tok-renewed", expires_in: 3600, token_type: "Bearer" }));
  return g;
}
