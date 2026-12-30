/**
 * The compact tool set: four tools that reach every operation in the one
 * ToolDef list, so a chat does not load about 210 schemas. No handler is
 * copied; each call goes through the same wrapper (local-path refusal, error
 * translation, audit under the operation's own name) as the full set.
 */
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Access, ToolDef, ToolResult } from "./tools/types.js";
import { jsonSchemaToZod, parseJsonString } from "./schema.js";

export const FIND_TOOL = "google_find";
export const RUN_TOOLS: Record<Access, string> = {
  read: "google_read",
  write: "google_write",
  send_share_delete: "google_send_share_delete",
};

const RUN_DESCRIPTIONS: Record<Access, string> = {
  read: "Run one read-only Google operation by name. Changes nothing.",
  write: "Run one Google operation that creates or changes things only the account owner sees, or that can be undone.",
  send_share_delete:
    "Run one Google operation that reaches other people, changes access, forwards mail, transfers ownership or deletes.",
};

export const SEARCH_LIMIT = 40;

export type Wrap = (name: string, run: (args: any) => Promise<ToolResult>) => (args: any) => Promise<ToolResult>;

export interface CompactOptions {
  /** Operations this server may run (already filtered for read-only mode). */
  operations: ToolDef[];
  /** Every operation, to say why a filtered one is unavailable. */
  allOperations: ToolDef[];
  readOnly: boolean;
  accounts: () => string[];
  wrap: Wrap;
}

const ok = (text: string): ToolResult => ({ content: [{ type: "text", text }] });
const fail = (text: string): ToolResult => ({ content: [{ type: "text", text }], isError: true });

/** The description without the account list the tool modules append. */
function summary(op: ToolDef): string {
  return op.description.replace(/\s*(Available accounts:|No accounts|Account availability)[\s\S]*$/, "").trim();
}

function oneLine(op: ToolDef): string {
  const first = summary(op).split(/(?<=[.!?])\s|\n/)[0];
  return first.length > 120 ? `${first.slice(0, 117)}...` : first;
}

const serviceOf = (name: string) => name.split("_")[0];

/** Operations matching every word (else any word), name matches first. */
export function searchOperations(operations: ToolDef[], query: string, service?: string): ToolDef[] {
  const words = query.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  const pool = service ? operations.filter((o) => serviceOf(o.name) === service.trim().toLowerCase()) : operations;
  if (words.length === 0) return pool;
  const scored = pool.map((op) => {
    const text = `${op.name} ${summary(op)}`.toLowerCase();
    const hit = words.filter((w) => text.includes(w));
    return { op, hits: hit.length, score: hit.length + 2 * words.filter((w) => op.name.includes(w)).length };
  });
  const all = scored.filter((s) => s.hits === words.length);
  return (all.length ? all : scored.filter((s) => s.hits > 0)).sort((a, b) => b.score - a.score).map((s) => s.op);
}

export function registerCompactTools(server: McpServer, opts: CompactOptions): void {
  const { operations, allOperations, wrap } = opts;
  const byName = new Map(operations.map((o) => [o.name, o]));
  const services = [...new Set(operations.map((o) => serviceOf(o.name)).filter((s) => s !== "google"))];
  const accountLine = () => {
    const names = opts.accounts();
    return names.length ? `Accounts: ${names.join(", ")}` : "Accounts: none connected (run google_list_accounts for how to add one)";
  };
  const line = (op: ToolDef) => `${op.name} [${RUN_TOOLS[op.access]}]: ${oneLine(op)}`;

  server.tool(
    FIND_TOOL,
    `Find Google operations (${services.join(", ")}). Search by words and/or service, or name one operation to get its input schema. ${accountLine()}`,
    {
      query: z.string().optional().describe("Words to search for, e.g. 'send email' or 'share file'"),
      service: z.string().optional().describe("Limit to one service, e.g. gmail"),
      operation: z.string().optional().describe("Exact operation name: returns its full input schema"),
    },
    { readOnlyHint: true, destructiveHint: false },
    wrap(FIND_TOOL, async (args: { query?: string; service?: string; operation?: string }) => {
      if (args.operation) {
        const op = byName.get(args.operation);
        if (!op) return fail(unavailable(args.operation));
        return ok(
          JSON.stringify(
            { operation: op.name, run_with: RUN_TOOLS[op.access], description: summary(op), accounts: opts.accounts(), input_schema: op.inputSchema },
            null,
            1
          )
        );
      }
      if (!args.query && !args.service) {
        const counts = services.map((s) => `${s} (${operations.filter((o) => serviceOf(o.name) === s).length})`);
        return ok(`${accountLine()}\nServices: ${counts.join(", ")}\nPass query or service to list operations.`);
      }
      const found = searchOperations(operations, args.query ?? "", args.service);
      if (found.length === 0) return ok(`${accountLine()}\nNo operation matches. Services: ${services.join(", ")}`);
      // A whole service is listed in full; only a word search is cut.
      const shown = args.query ? found.slice(0, SEARCH_LIMIT) : found;
      const more = found.length > shown.length ? `\n(${found.length - shown.length} more; narrow the search)` : "";
      return ok(`${accountLine()}\n${shown.map(line).join("\n")}${more}`);
    }) as any
  );

  function unavailable(name: string): string {
    if (opts.readOnly && allOperations.some((o) => o.name === name)) {
      return `${name} changes data and this server is read-only.`;
    }
    const near = searchOperations(operations, name.replace(/_/g, " ")).slice(0, 5).map((o) => o.name);
    return `Unknown operation "${name}".${near.length ? ` Closest: ${near.join(", ")}.` : ""} Use ${FIND_TOOL} to search.`;
  }

  const classes: Access[] = opts.readOnly ? ["read"] : ["read", "write", "send_share_delete"];
  for (const access of classes) {
    const toolName = RUN_TOOLS[access];
    server.tool(
      toolName,
      `${RUN_DESCRIPTIONS[access]} Get names and input schemas from ${FIND_TOOL}.`,
      {
        operation: z.string().describe("Operation name, e.g. gmail_search"),
        arguments: z
          .preprocess(parseJsonString, z.record(z.string(), z.any()))
          .optional()
          .describe("The operation's arguments, per its input schema"),
      },
      { readOnlyHint: access === "read", destructiveHint: access === "send_share_delete" },
      (async ({ operation, arguments: args = {} }: { operation: string; arguments?: Record<string, unknown> }) => {
        const op = byName.get(operation);
        if (!op) return wrap(toolName, async () => fail(unavailable(operation)))({ account: args.account });
        if (op.access !== access || (access === "read" && !op.readOnly)) {
          return wrap(op.name, async () => fail(`Refused: ${op.name} is run with ${RUN_TOOLS[op.access]}, not ${toolName}. Nothing was done.`))({
            account: args.account,
          });
        }
        return wrap(op.name, async (raw) => {
          const parsed = z.object(jsonSchemaToZod(op.inputSchema)).strict().safeParse(raw);
          if (!parsed.success) {
            const issues = parsed.error.issues.map((i) => `${i.path.join(".") || "arguments"}: ${i.message}`).join("; ");
            return fail(`Invalid arguments for ${op.name}: ${issues}\nInput schema: ${JSON.stringify(op.inputSchema)}`);
          }
          return op.handler(parsed.data);
        })(args);
      }) as any
    );
  }
}
