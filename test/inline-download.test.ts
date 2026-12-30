import assert from "node:assert/strict";
import test from "node:test";
import { createDriveTools } from "../dist/tools/drive.js";
import { createDraft, fetchAttachment } from "../dist/tools/gmail.js";
import { inlineFile, INLINE_MAX_BYTES } from "../dist/tools/types.js";
import { localPathRefusal } from "../dist/http/local-paths.js";

type Result = { content: Array<{ type: string; text?: string; resource?: { uri: string; mimeType: string; text?: string; blob?: string } }> };
type Tool = { name: string; handler: (args: Record<string, unknown>) => Promise<Result> };
const names = () => ["p"];
const find = (tools: readonly Tool[], n: string) => tools.find((t) => t.name === n)!;

function driveFake(meta: Record<string, unknown>, bytes: Buffer) {
  const calls: Array<Record<string, unknown>> = [];
  const respond = async (req: Record<string, unknown>, opts?: Record<string, unknown>) => {
    calls.push({ ...req, ...opts });
    return { data: opts?.responseType === "arraybuffer" ? bytes : meta };
  };
  return { client: { files: { get: respond, export: respond }, revisions: { get: respond } } as never, calls };
}

test("drive_download without destination_path returns the bytes as a base64 resource", async () => {
  const { client, calls } = driveFake({ name: "a.pdf", mimeType: "application/pdf", size: "3" }, Buffer.from("PDF"));
  const out = await find(createDriveTools(() => client, names) as Tool[], "drive_download").handler({ account: "p", file_id: "f1" });
  assert.equal(JSON.parse(out.content[0].text!).byteCount, 3);
  assert.equal(out.content[1].type, "resource");
  assert.equal(Buffer.from(out.content[1].resource!.blob!, "base64").toString(), "PDF");
  assert.equal(out.content[1].resource!.mimeType, "application/pdf");
  assert.equal(calls[1].alt, "media");
});

test("drive_download refuses a Google-native file and an oversize file before fetching bytes", async () => {
  const native = driveFake({ name: "Doc", mimeType: "application/vnd.google-apps.document" }, Buffer.from(""));
  const dl = (c: never) => find(createDriveTools(() => c, names) as Tool[], "drive_download").handler({ account: "p", file_id: "f" });
  await assert.rejects(() => dl(native.client), /drive_export/);
  const big = driveFake({ name: "big.bin", mimeType: "application/octet-stream", size: String(INLINE_MAX_BYTES + 1) }, Buffer.from(""));
  await assert.rejects(() => dl(big.client), /inline limit/);
  assert.equal(big.calls.length, 1);
});

test("drive_export without destination_path returns text formats as text", async () => {
  const { client } = driveFake({ name: "Notes", mimeType: "application/vnd.google-apps.document" }, Buffer.from("hello"));
  const out = await find(createDriveTools(() => client, names) as Tool[], "drive_export").handler({ account: "p", file_id: "d", export_mime_type: "text/plain" });
  assert.equal(out.content[1].resource!.text, "hello");
});

test("drive_download_revision without destination_path returns the revision inline", async () => {
  const { client } = driveFake({ mimeType: "image/png", size: "2", originalFilename: "x.png" }, Buffer.from([1, 2]));
  const out = await find(createDriveTools(() => client, names) as Tool[], "drive_download_revision").handler({ account: "p", file_id: "f", revision_id: "r" });
  assert.deepEqual([...Buffer.from(out.content[1].resource!.blob!, "base64")], [1, 2]);
});

test("fetchAttachment returns the attachment bytes with a path-stripped name", async () => {
  const gmail = {
    users: {
      messages: {
        get: async () => ({ data: { payload: { mimeType: "multipart/mixed", parts: [{ filename: "..\\x/a.pdf", mimeType: "application/pdf", body: { attachmentId: "att1", size: 3 } }] } } }),
        attachments: { get: async () => ({ data: { data: Buffer.from("PDF").toString("base64url") } }) },
      },
    },
  };
  const out = await fetchAttachment(gmail, { message_id: "m1", attachment_id: "att1" });
  assert.equal(out.name, "a.pdf");
  assert.equal(out.data.toString(), "PDF");
});

test("inline mode passes the remote connector's path guard", () => {
  assert.equal(localPathRefusal("drive_download", { account: "p", file_id: "f" }), undefined);
  assert.equal(localPathRefusal("gmail_download_attachment", { account: "p", message_id: "m" }), undefined);
  assert.throws(() => inlineFile("u", "n", "application/pdf", Buffer.alloc(INLINE_MAX_BYTES + 1)), /inline limit/);
});

test("drive_upload takes content_base64 with a name instead of source_path", async () => {
  const calls: Array<Record<string, any>> = [];
  const client = { files: { create: async (req: Record<string, any>) => { calls.push(req); return { data: { id: "new" } }; } } } as never;
  const up = find(createDriveTools(() => client, names) as Tool[], "drive_upload");
  await up.handler({ account: "p", content_base64: Buffer.from("a,b").toString("base64"), name: "t.csv", convert: true });
  assert.equal(calls[0].requestBody.name, "t.csv");
  assert.equal(calls[0].requestBody.mimeType, "application/vnd.google-apps.spreadsheet");
  const chunks: Buffer[] = [];
  for await (const c of calls[0].media.body) chunks.push(Buffer.from(c));
  assert.equal(Buffer.concat(chunks).toString(), "a,b");
  await assert.rejects(() => up.handler({ account: "p", content_base64: "eA==" }), /name is required/);
  await assert.rejects(() => up.handler({ account: "p" }), /exactly one/);
});

test("createDraft attaches inline files", async () => {
  let raw = "";
  const gmail = { users: { drafts: { create: async (r: any) => { raw = r.requestBody.message.raw; return { data: { id: "d" } }; } } } };
  await createDraft(gmail, { to: "a@b.c", subject: "s", body: "b", attachments: [{ filename: "n.txt", content_base64: Buffer.from("HELLO").toString("base64"), mime_type: "text/plain" }] });
  const mime = Buffer.from(raw, "base64url").toString();
  assert.match(mime, /filename="?n\.txt/);
  assert.match(mime, new RegExp(Buffer.from("HELLO").toString("base64")));
});
