/** The compact tool set: every operation reachable, and every refusal. Fakes only; nothing reaches Google. */
import assert from "node:assert/strict";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { registerCompactTools, RUN_TOOLS } from "../src/compact.js";
import { setConfigBackend } from "../src/config.js";
import { LOCAL_PATH_ARGS } from "../src/http/local-paths.js";
import { accountsTool, allTools, createMcpServer, resolveToolset } from "../src/server.js";
import { INLINE_MAX_BYTES, type ToolDef } from "../src/tools/types.js";

const everything = [...allTools, accountsTool(true)];
const NAMES = Object.values(RUN_TOOLS);

/** Accounts with fake tokens; `narrow` was granted Gmail only. */
function fakeAccounts() {
  const tokens = (scope: string) => ({ access_token: "fixture", refresh_token: "fixture", token_type: "Bearer", expiry_date: Date.now() + 3_600_000, scope });
  setConfigBackend({
    load: () => ({ clientId: "x", clientSecret: "y", accounts: { work: tokens(""), narrow: tokens("https://www.googleapis.com/auth/gmail.modify") } }),
    save: () => {},
  });
}

async function connect(server: McpServer) {
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "compact-test", version: "1" });
  await Promise.all([server.connect(a), client.connect(b)]);
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r = (await client.callTool({ name, arguments: args })) as any;
    return { text: String(r.content[0].text), isError: !!r.isError };
  };
  return { client, call };
}

async function remoteServer(env: Record<string, string> = {}) {
  fakeAccounts();
  const audit: Array<{ tool: string; account: string | null; ok: boolean }> = [];
  const saved = { ...process.env };
  delete process.env.MULTI_GOOGLE_TOOLSET;
  delete process.env.MULTI_GOOGLE_READ_ONLY;
  Object.assign(process.env, env);
  const server = createMcpServer({ remote: { audit: (e) => audit.push(e) } });
  process.env = saved;
  return { ...(await connect(server)), audit };
}

test.after(() => setConfigBackend(undefined));

test("every operation has a class, and 'read' means exactly readOnly", () => {
  assert.ok(everything.length >= 190);
  assert.equal(new Set(everything.map((t) => t.name)).size, everything.length);
  for (const t of everything) {
    assert.ok(Object.keys(RUN_TOOLS).includes(t.access), `${t.name} has no class`);
    assert.equal(t.access === "read", t.readOnly, `${t.name}: class ${t.access} disagrees with readOnly`);
  }
});

test("operations that reach others, change access, forward mail, transfer or delete are in the strictest class", () => {
  const strict = [
    "gmail_send", "gmail_send_draft", "gmail_create_filter", "gmail_set_vacation", "gmail_trash", "drive_share", "drive_unshare",
    "drive_set_link_sharing", "drive_transfer_ownership", "drive_move", "drive_trash", "calendar_create_event", "calendar_share_calendar",
    "chat_post_message", "docs_add_comment", "forms_create", "sheets_clear_range", "docs_batch_update",
  ];
  const byName = new Map(everything.map((t) => [t.name, t]));
  for (const n of strict) assert.equal(byName.get(n)!.access, "send_share_delete", n);
  for (const t of everything) if (!t.readOnly && /_(delete|remove|send|share|unshare)(_|$)/.test(t.name) && t.name !== "contacts_remove_from_group") assert.equal(t.access, "send_share_delete", t.name);
});

test("the setting picks the toolset: compact for remote, full for local, one variable switches back", async () => {
  assert.equal(resolveToolset({}, true), "compact");
  assert.equal(resolveToolset({}, false), "full");
  assert.equal(resolveToolset({ MULTI_GOOGLE_TOOLSET: "full" }, true), "full");
  assert.equal(resolveToolset({ MULTI_GOOGLE_TOOLSET: "compact" }, false), "compact");
  assert.equal(resolveToolset({ MULTI_GOOGLE_TOOLSET: "nonsense" }, true), "compact");
  const full = await remoteServer({ MULTI_GOOGLE_TOOLSET: "full" });
  assert.equal((await full.client.listTools()).tools.length, everything.length);
});

test("four tools, with annotations that let an app ask approval on the right ones", async () => {
  const { client } = await remoteServer();
  const { tools } = await client.listTools();
  assert.deepEqual(
    Object.fromEntries(tools.map((t) => [t.name, [t.annotations?.readOnlyHint, t.annotations?.destructiveHint]])),
    { google_find: [true, false], google_read: [true, false], google_write: [false, false], google_send_share_delete: [false, true] }
  );
  assert.ok(JSON.stringify(tools).length < 5000);
  assert.match(tools.find((t) => t.name === "google_find")!.description!, /Accounts: work, narrow/);
});

/** A minimal value satisfying a schema property. */
function sample(prop: any): unknown {
  if (prop?.enum) return prop.enum[0];
  switch (prop?.type) {
    case "string": return "x";
    case "number":
    case "integer": return 1;
    case "boolean": return true;
    case "array": return [];
    case "object": return Object.fromEntries((prop.required ?? []).map((k: string) => [k, sample(prop.properties?.[k])]));
    default: return "x";
  }
}

test("every operation is found by google_find and runs through its own tool, and no other", async () => {
  const ran: string[] = [];
  const stubs: ToolDef[] = everything.map((t) => ({ ...t, handler: async () => (ran.push(t.name), { content: [{ type: "text", text: "ran" }] }) }));
  const server = new McpServer({ name: "stub", version: "1" });
  registerCompactTools(server, { operations: stubs, allOperations: stubs, readOnly: false, accounts: () => ["work"], wrap: (_n, run) => run });
  const { call } = await connect(server);

  const listed = new Set<string>();
  for (const service of new Set(everything.map((t) => t.name.split("_")[0]))) {
    for (const line of (await call("google_find", { service })).text.split("\n")) listed.add(line.split(" ")[0]);
  }
  for (const op of everything) {
    assert.ok(listed.has(op.name), `${op.name} is not listed`);
    const described = JSON.parse((await call("google_find", { operation: op.name })).text);
    assert.equal(described.run_with, RUN_TOOLS[op.access]);
    assert.deepEqual(described.input_schema, JSON.parse(JSON.stringify(op.inputSchema)));
    const args = Object.fromEntries((op.inputSchema.required ?? []).map((k: string) => [k, sample(op.inputSchema.properties[k])]));
    for (const tool of NAMES.filter((n) => n !== RUN_TOOLS[op.access])) {
      const refused = await call(tool, { operation: op.name, arguments: args });
      assert.ok(refused.isError && refused.text.includes(`run with ${RUN_TOOLS[op.access]}`), `${op.name} via ${tool}: ${refused.text}`);
    }
    assert.ok(!ran.includes(op.name), `${op.name} ran through the wrong tool`);
    const done = await call(RUN_TOOLS[op.access], { operation: op.name, arguments: args });
    assert.equal(done.text, "ran", `${op.name}: ${done.text}`);
  }
  assert.equal(ran.length, everything.length);
});

test("google_find searches by words and service", async () => {
  const { call } = await remoteServer();
  assert.match((await call("google_find", { query: "send email" })).text, /gmail_send \[google_send_share_delete\]/);
  const calendar = (await call("google_find", { service: "calendar" })).text;
  assert.match(calendar, /calendar_list_events \[google_read\]/);
  assert.doesNotMatch(calendar, /gmail_/);
});

test("wrong arguments return the schema, and the audit names the real operation", async () => {
  const { call, audit } = await remoteServer();
  for (const args of [{}, { account: "work", qurey: "typo" }]) {
    const r = await call("google_read", { operation: "gmail_search", arguments: args });
    assert.ok(r.isError);
    assert.match(r.text, /Invalid arguments for gmail_search/);
    assert.match(r.text, /Input schema: \{.*"query"/);
  }
  assert.deepEqual(audit.at(-1), { tool: "gmail_search", account: "work", ok: false });
  const unknown = await call("google_read", { operation: "gmail_find_mail" });
  assert.match(unknown.text, /Unknown operation.*google_find/);
  const wrong = await call("google_read", { operation: "gmail_send", arguments: { account: "work" } });
  assert.match(wrong.text, /run with google_send_share_delete/);
  assert.deepEqual(audit.at(-1), { tool: "gmail_send", account: "work", ok: false });
});

test("read-only mode offers only find and read, and refuses a write by name", async () => {
  const { client, call } = await remoteServer({ MULTI_GOOGLE_READ_ONLY: "1" });
  assert.deepEqual((await client.listTools()).tools.map((t) => t.name).sort(), ["google_find", "google_read"]);
  assert.match((await call("google_read", { operation: "gmail_send", arguments: {} })).text, /read-only/);
  assert.match((await call("google_find", { operation: "gmail_send" })).text, /read-only/);
  assert.doesNotMatch((await call("google_find", { service: "gmail" })).text, /gmail_send |google_write/);
});

test("local paths are refused for every path argument on the compact path", async () => {
  const { call, audit } = await remoteServer();
  for (const key of LOCAL_PATH_ARGS) {
    const op = everything.find((t) => t.inputSchema.properties?.[key])!;
    assert.ok(op, `no operation takes ${key}`);
    const value = key === "attachment_paths" ? ["/etc/passwd"] : "/etc/passwd";
    const r = await call(RUN_TOOLS[op.access], { operation: op.name, arguments: { account: "work", [key]: value } });
    assert.match(r.text, /^Refused/, `${op.name} ${key}`);
    assert.deepEqual(audit.at(-1), { tool: op.name, account: "work", ok: false });
  }
});

test("scope checks and inline size limits still apply on the compact path", async () => {
  const { call } = await remoteServer();
  const scope = await call("google_write", { operation: "tasks_create", arguments: { account: "narrow", title: "x" } });
  assert.ok(scope.isError);
  assert.match(scope.text, /Re-auth needed: account "narrow".*tasks/);
  const big = Buffer.alloc(INLINE_MAX_BYTES + 1).toString("base64");
  const size = await call("google_send_share_delete", {
    operation: "chat_upload_attachment",
    arguments: { account: "work", space: "spaces/A", content_base64: big, filename: "big.bin" },
  });
  assert.ok(size.isError);
  assert.match(size.text, /over the \d+-byte inline limit/);
});
