/**
 * `call`: run one operation from a shell, with no tools loaded into a chat.
 * It is the local server's full tool list reached in-process, so it keeps the
 * same validation and errors and may read and write files on this computer,
 * which the remote connector may not.
 *
 *   node dist/index.js call                       list operations
 *   node dist/index.js call <operation>           show its input schema and answer fields
 *   node dist/index.js call <operation> <json|->  run it (- reads JSON from stdin)
 *
 * For a read operation that lists things, --fields a,b prints one tab-separated row
 * per hit, and --all-accounts runs it in every account (leave "account" out); an account with
 * no hits gets a "(no hits)" row.
 */
import { text as readStream } from "node:stream/consumers";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { allTools, createMcpServer } from "./server.js";
import { RUN_TOOLS } from "./compact.js";
import { getAccountNames } from "./config.js";
import type { ToolDef } from "./tools/types.js";

const CELL_MAX = 120;

/** The path to the list of hits in an operation's answer ("" when the answer is the list), from its shape. */
function listKey(op: ToolDef | undefined): string | undefined {
  return op?.output?.map((l) => /^(files|)\[\]\./.exec(l)?.[1]).find((k) => k !== undefined);
}

function cell(row: any, field: string): string {
  const value = field.split(".").reduce((v, k) => (Array.isArray(v) ? v.map((x) => x?.[k]) : v?.[k]), row);
  const flat = (typeof value === "object" ? JSON.stringify(value) : String(value ?? "")) ?? "";
  const line = flat.replace(/\s+/g, " ");
  return line.length > CELL_MAX ? `${line.slice(0, CELL_MAX - 1)}…` : line;
}

export async function runCall(argv: string[], stdin: NodeJS.ReadableStream = process.stdin): Promise<{ text: string; code: number }> {
  const rest = [...argv];
  const at = rest.indexOf("--all-accounts");
  const allAccounts = at >= 0;
  if (allAccounts) rest.splice(at, 1);
  const f = rest.indexOf("--fields");
  const fields = f >= 0 ? (rest.splice(f, 2)[1] ?? "").split(",").map((s) => s.trim()).filter(Boolean) : undefined;
  if (fields && fields.length === 0) return { text: "--fields needs a comma-separated list, e.g. --fields id,subject", code: 2 };
  process.env.MULTI_GOOGLE_TOOLSET = "full";
  const client = new Client({ name: "multi-google-call", version: "1.0.0" });
  const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
  await createMcpServer().connect(serverSide);
  await client.connect(clientSide);
  try {
    const [operation, json] = rest;
    const { tools } = await client.listTools();
    if (!operation) return { text: tools.map((t) => t.name).join("\n"), code: 0 };
    const tool = tools.find((t) => t.name === operation);
    if (!tool) return { text: `Unknown operation "${operation}". Run \`call\` with no name to list them.`, code: 2 };
    const def = allTools.find((t) => t.name === operation);
    if (json === undefined) {
      const answer = def?.output ? `\n\nAnswer:\n${def.output.join("\n")}` : "";
      return { text: `${JSON.stringify(tool.inputSchema, null, 1)}${answer}`, code: 0 };
    }
    // Sends, shares and deletes keep the separate approval their connector tool gets.
    if (def?.access === "send_share_delete") {
      return { text: `Refused: ${operation} sends, shares or deletes. Use the connector's ${RUN_TOOLS.send_share_delete} tool. Nothing was done.`, code: 1 };
    }
    const args = JSON.parse(json === "-" ? await readStream(stdin) : json);
    const run = async (input: unknown) => {
      const result: any = await client.callTool({ name: operation, arguments: input as Record<string, unknown> }, undefined, { timeout: 30 * 60_000 });
      const text: string = result.content.map((c: any) => c.text ?? c.resource?.text ?? c.resource?.blob ?? c.data ?? "").join("\n");
      return { text, code: result.isError ? 1 : 0 };
    };
    if (!allAccounts && !fields) return await run(args);

    const key = listKey(def);
    if (def?.access !== "read" || key === undefined || !("account" in (def.inputSchema.properties ?? {}))) {
      const usable = allTools.filter((t) => t.access === "read" && listKey(t) !== undefined && "account" in t.inputSchema.properties);
      return { text: `--all-accounts and --fields work with: ${usable.map((t) => t.name).join(", ")}. Nothing was done.`, code: 2 };
    }
    if (allAccounts && args.account !== undefined) return { text: `Leave "account" out with --all-accounts.`, code: 2 };
    const prefix = `${key}[].`;
    const known = def.output!.filter((l) => l.startsWith(prefix)).map((l) => l.slice(prefix.length).split(":")[0].replace(/\?|\[\]/g, ""));
    const columns = fields ?? known;
    const unknown = columns.filter((c) => !known.some((k) => k === c || k.startsWith(`${c}.`)));
    if (unknown.length) return { text: `Unknown field ${unknown.join(", ")}. Fields: ${known.join(", ")}`, code: 2 };

    const accounts: (string | undefined)[] = allAccounts ? getAccountNames() : [args.account];
    if (accounts.length === 0) return { text: "No accounts connected.", code: 1 };
    const answers = await Promise.all(accounts.map(async (account) => ({ account, ...(await run({ ...args, account })) })));
    const lines = [(allAccounts ? ["account", ...columns] : columns).join("\t")];
    for (const { account, text, code } of answers) {
      const lead = allAccounts ? [account!] : [];
      if (code) {
        lines.push([...lead, text.replace(/\s+/g, " ")].join("\t"));
        continue;
      }
      let data: any;
      try {
        data = JSON.parse(text);
      } catch {
        data = undefined; // a plain-text answer here means nothing matched
      }
      const rows: any[] = (data && (key ? data[key] : data)) ?? [];
      for (const row of rows) lines.push([...lead, ...columns.map((c) => cell(row, c))].join("\t"));
      if (data?.nextPageToken) lines.push([...lead, `(more: page_token ${data.nextPageToken})`].join("\t"));
      // With --all-accounts, an account with no hits still gets its line, so it is not mistaken for one never asked.
      if (allAccounts && rows.length === 0) lines.push([...lead, "(no hits)"].join("\t"));
    }
    return { text: lines.join("\n"), code: answers.some((a) => a.code) ? 1 : 0 };
  } finally {
    await client.close();
  }
}
