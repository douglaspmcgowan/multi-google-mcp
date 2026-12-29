import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { wantsHttp } from "../src/transport.js";

test("transport selection: --http or MCP_TRANSPORT=http, stdio otherwise", () => {
  assert.equal(wantsHttp([], {}), false);
  assert.equal(wantsHttp(["--http"], {}), true);
  assert.equal(wantsHttp([], { MCP_TRANSPORT: "HTTP" }), true);
  assert.equal(wantsHttp([], { MCP_TRANSPORT: "stdio" }), false);
});

/** The real server over stdio, with a fake account and the given extra environment. */
async function stdioServer(extraEnv: Record<string, string> = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mgm-stdio-"));
  const cfg = path.join(dir, "config.json");
  fs.writeFileSync(cfg, JSON.stringify({ clientId: "x", clientSecret: "y", accounts: { work: { refresh_token: "fixture" } } }));
  const env = { ...process.env, MULTI_GOOGLE_CONFIG: cfg, ...extraEnv } as Record<string, string>;
  for (const k of ["MCP_TRANSPORT", "MULTI_GOOGLE_READ_ONLY", "MULTI_GOOGLE_TOOLSET"]) if (!(k in extraEnv)) delete env[k];
  const transport = new StdioClientTransport({ command: process.execPath, args: ["--import", "tsx", path.resolve("src/index.ts")], env, stderr: "pipe" });
  const client = new Client({ name: "stdio-test", version: "1" });
  await client.connect(transport);
  return { client, dir };
}

test("stdio mode offers the four tools by default, and a local file path still reaches google_write", { timeout: 60_000 }, async () => {
  const { client, dir } = await stdioServer();
  try {
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map((t) => t.name).sort(), ["google_find", "google_read", "google_send_share_delete", "google_write"]);
    const missing = path.join(dir, "no-such-file.txt");
    const r = (await client.callTool({
      name: "google_write",
      arguments: { operation: "drive_upload", arguments: { account: "work", source_path: missing } },
    })) as any;
    const text = String(r.content[0].text);
    assert.ok(r.isError);
    assert.doesNotMatch(text, /^Refused/);
    assert.ok(text.includes(`No such file: ${missing}`), text);
  } finally {
    await client.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("MULTI_GOOGLE_TOOLSET=full lists every operation, with local path arguments", { timeout: 60_000 }, async () => {
  const { client, dir } = await stdioServer({ MULTI_GOOGLE_TOOLSET: "full" });
  try {
    const { tools } = await client.listTools();
    assert.ok(tools.length >= 190, `tools: ${tools.length}`);
    assert.ok(tools.some((t) => t.name === "google_list_accounts"));
    const dl = tools.find((t) => t.name === "drive_download")!;
    assert.ok(Object.keys((dl.inputSchema as any).properties).includes("destination_path"));
  } finally {
    await client.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
