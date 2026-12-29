export type Access = "read" | "write" | "send_share_delete";

/** The shape every registered tool has. `readOnly` is required: a tool cannot be left unmarked. */
export interface ToolDef {
  name: string;
  description: string;
  /**
   * true: only reads data. false: creates, changes, sends, shares, trashes, or
   * writes a file to disk. Read-only mode (MULTI_GOOGLE_READ_ONLY) drops every
   * tool where this is false from the tool list.
   */
  readOnly: boolean;
  /**
   * Which compact tool may run it (src/compact.ts). "read" exactly when readOnly. "write": only the account
   * owner sees it, or it can be undone. "send_share_delete": reaches other people, changes access, forwards
   * mail, transfers ownership or deletes. When unsure, use "send_share_delete".
   */
  access: Access;
  inputSchema: any;
  /**
   * What the answer looks like, printed by `call <operation>`: one "path: type" line per field, "[]" for a list,
   * "?" where it may be absent, "(text): ..." for a plain-text answer. test/output-shapes.test.ts checks it.
   */
  output?: string[];
  handler: (args: any) => Promise<ToolResult>;
}

export type ToolContent =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string }
  | { type: "resource"; resource: { uri: string; mimeType: string; text: string } | { uri: string; mimeType: string; blob: string } };
export type ToolResult = { content: ToolContent[]; isError?: boolean };

/**
 * Largest file a download tool returns inline (omitting its path argument).
 * Inline is how the remote connector hands a file to the caller, since it may
 * not write to its own disk; base64 grows the payload by a third.
 */
export const INLINE_MAX_BYTES = 10 * 1024 * 1024;

const TEXTUAL = /^text\/|json|xml|csv|yaml|javascript|markdown/i;

/** Schema for a file passed inline by the caller (the remote connector's route for uploads and attachments). */
export const inlineFileInput = {
  type: "object",
  properties: {
    filename: { type: "string", description: "File name, e.g. report.pdf" },
    content_base64: { type: "string", description: "File bytes, base64-encoded (up to 10 MB decoded)" },
    mime_type: { type: "string", description: "MIME type (default application/octet-stream)" },
  },
  required: ["filename", "content_base64"],
};

export interface InlineFileArg {
  filename: string;
  content_base64: string;
  mime_type?: string;
}

/** Decodes an inline file argument; the filename loses any path components. */
export function decodeInlineFile(f: InlineFileArg): { filename: string; mimeType: string; data: Buffer } {
  if (!f?.filename || typeof f.content_base64 !== "string") throw new Error("Each inline file needs filename and content_base64.");
  const data = Buffer.from(f.content_base64, "base64");
  const filename = f.filename.replace(/\\/g, "/").split("/").pop() || "file";
  assertInlineSize(data.length, filename);
  return { filename, mimeType: f.mime_type || "application/octet-stream", data };
}

/** Refuses a file too large to return inline, before it is fetched when the size is known. */
export function assertInlineSize(bytes: number, name: string): void {
  if (bytes > INLINE_MAX_BYTES) {
    throw new Error(
      `${name} is ${bytes} bytes, over the ${INLINE_MAX_BYTES}-byte inline limit. ` +
        `To save it to disk, run the operation in a shell with a local path (node dist/index.js call <operation> '<json>'), or share the file by link (drive_set_link_sharing).`
    );
  }
}

/** One file returned in the tool result: a summary line plus an embedded resource (text, or base64 blob). */
export function inlineFile(uri: string, name: string, mimeType: string, data: Buffer, extra: Record<string, unknown> = {}): ToolResult {
  assertInlineSize(data.length, name);
  const resource = TEXTUAL.test(mimeType)
    ? { uri, mimeType, text: data.toString("utf8") }
    : { uri, mimeType, blob: data.toString("base64") };
  return {
    content: [
      { type: "text", text: JSON.stringify({ name, mimeType, byteCount: data.length, inline: true, ...extra }) },
      { type: "resource", resource },
    ],
  };
}

/** The one place read-only mode is applied: write tools are removed, not refused. */
export function filterTools<T extends { readOnly: boolean }>(tools: readonly T[], readOnlyMode: boolean): T[] {
  return readOnlyMode ? tools.filter((t) => t.readOnly === true) : [...tools];
}
