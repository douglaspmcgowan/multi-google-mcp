/**
 * `call`: run one operation from a shell, with no tools loaded into a chat.
 * It is the local server's full tool list reached in-process, so it keeps the
 * same validation and errors and may read and write files on this computer,
 * which the remote connector may not.
 *
 *   node dist/index.js call                       list operations
 *   node dist/index.js call <operation>           show its input schema
 *   node dist/index.js call <operation> <json|->  run it (- reads JSON from stdin)
 */
import { text as readStream } from "node:stream/consumers";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { allTools, createMcpServer } from "./server.js";
import { RUN_TOOLS } from "./compact.js";

export async function runCall(argv: string[], stdin: NodeJS.ReadableStream = process.stdin): Promise<{ text: string; code: number }> {
  process.env.MULTI_GOOGLE_TOOLSET = "full";
  const client = new Client({ name: "multi-google-call", version: "1.0.0" });
  const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
  await createMcpServer().connect(serverSide);
  await client.connect(clientSide);
  try {
    const [operation, json] = argv;
    const { tools } = await client.listTools();
    if (!operation) return { text: tools.map((t) => t.name).join("\n"), code: 0 };
    const tool = tools.find((t) => t.name === operation);
    if (!tool) return { text: `Unknown operation "${operation}". Run \`call\` with no name to list them.`, code: 2 };
    if (json === undefined) return { text: JSON.stringify(tool.inputSchema, null, 1), code: 0 };
    // Sends, shares and deletes keep the separate approval their connector tool gets.
    if (allTools.find((t) => t.name === operation)?.access === "send_share_delete") {
      return { text: `Refused: ${operation} sends, shares or deletes. Use the connector's ${RUN_TOOLS.send_share_delete} tool. Nothing was done.`, code: 1 };
    }
    const args = JSON.parse(json === "-" ? await readStream(stdin) : json);
    const result: any = await client.callTool({ name: operation, arguments: args }, undefined, { timeout: 30 * 60_000 });
    const text = result.content.map((c: any) => c.text ?? c.resource?.text ?? c.resource?.blob ?? c.data ?? "").join("\n");
    return { text, code: result.isError ? 1 : 0 };
  } finally {
    await client.close();
  }
}
