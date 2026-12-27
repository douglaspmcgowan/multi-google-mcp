import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createMcpServer } from "./server.js";
import { wantsHttp } from "./transport.js";

async function main() {
  if (process.argv[2] === "call") {
    const { runCall } = await import("./cli-call.js");
    const { text, code } = await runCall(process.argv.slice(3));
    console.log(text);
    process.exitCode = code;
    return;
  }
  if (wantsHttp(process.argv.slice(2), process.env)) {
    const { startHttp } = await import("./http/start.js");
    await startHttp();
    return;
  }
  const server = createMcpServer();
  await server.connect(new StdioServerTransport());
}

main().catch((err) => {
  console.error("Server failed to start:", err?.message ?? String(err));
  process.exit(1);
});
