import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { deflateRawSync } from "node:zlib";
import test from "node:test";
import { createDriveTransferTool, DriveDownloadLinks } from "../src/tools/drive-transfer.js";

function crc32(data: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of data) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc & 1) ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function zip(entries: Array<{ name: string; data?: string; declaredSize?: number; deflate?: boolean; rawName?: Buffer }>): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = entry.rawName ?? Buffer.from(entry.name);
    const data = Buffer.from(entry.data ?? "");
    const declared = entry.declaredSize ?? data.length;
    const checksum = crc32(data);
    const method = entry.deflate || declared > data.length ? 8 : 0;
    const compressed = method === 8 ? deflateRawSync(data) : data;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(checksum, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(checksum, 16);
    central.writeUInt32LE(compressed.length, 20);
    const centralExtra = declared > 0xffffffff ? Buffer.alloc(12) : Buffer.alloc(0);
    if (centralExtra.length) {
      centralExtra.writeUInt16LE(1, 0);
      centralExtra.writeUInt16LE(8, 2);
      centralExtra.writeBigUInt64LE(BigInt(declared), 4);
    }
    central.writeUInt32LE(declared > 0xffffffff ? 0xffffffff : declared, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt16LE(centralExtra.length, 30);
    central.writeUInt32LE(offset, 42);
    locals.push(local, name, compressed);
    centrals.push(central, name, centralExtra);
    offset += local.length + name.length + compressed.length;
  }
  const central = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(central.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, central, end]);
}

function resultJson(result: any): any {
  return JSON.parse(result.content[0].text);
}

function fakeDrive(archive: Buffer, calls: any[] = [], metadataSize = archive.length) {
  let next = 0;
  let mediaReads = 0;
  return {
    get mediaReads() { return mediaReads; },
    files: {
      get: async (params: any, options?: any) => {
        if (params.fields) return { data: { id: params.fileId, name: "photos.zip", mimeType: "application/zip", size: String(metadataSize) } };
        if (params.alt === "media") { mediaReads++; return { data: Readable.from([archive]) }; }
        throw new Error("unexpected files.get call");
      },
      create: async (request: any) => {
        const chunks: Buffer[] = [];
        if (request.media?.body) for await (const chunk of request.media.body) chunks.push(Buffer.from(chunk));
        calls.push({ request, bytes: Buffer.concat(chunks) });
        return { data: { id: `id-${++next}` } };
      },
    },
  };
}

test("drive_transfer is one tool with bounded unzip, one-use download, and resumable upload operations", async () => {
  const archive = zip([
    { name: "2026/photo.jpg", data: "photo bytes", deflate: true },
    { name: "2026/notes.txt", data: "notes" },
  ]);
  const calls: any[] = [];
  const drive = fakeDrive(archive, calls);
  let now = 1_000;
  const links = new DriveDownloadLinks("https://connector.example/base/", () => drive as never, () => now);
  const tool = createDriveTransferTool(() => drive as never, () => ({
    request: async (request: any) => {
      calls.push({ request });
      return { headers: new Headers({ location: "https://www.googleapis.com/upload/drive/v3/files?upload_id=one-file" }) };
    },
  } as never), () => links);

  assert.equal(tool.name, "drive_transfer");
  assert.equal(tool.readOnly, false);

  const unpacked = resultJson(await tool.handler({ account: "p", operation: "unzip", file_id: "archive", parent_id: "destination" }));
  assert.equal(unpacked.file_count, 2);
  assert.equal(calls[0].request.requestBody.mimeType, "application/vnd.google-apps.folder");
  assert.equal(calls[0].request.requestBody.parents[0], "destination");
  assert.deepEqual(calls.slice(-2).map((c) => c.request.requestBody.name), ["photo.jpg", "notes.txt"]);
  assert.deepEqual(calls.slice(-2).map((c) => c.bytes.toString()), ["photo bytes", "notes"]);
  assert.deepEqual(calls.slice(-2).map((c) => c.request.requestBody.mimeType), ["image/jpeg", "text/plain"]);

  const link = resultJson(await tool.handler({ account: "p", operation: "download_link", file_id: "archive" }));
  assert.match(link.url, /^https:\/\/connector\.example\/base\/drive-transfer\/download\/[A-Za-z0-9_-]+$/);
  assert.equal(link.filename, "photos.zip");
  assert.equal(link.expires_at, new Date(now + 30 * 60_000).toISOString());
  const token = link.url.split("/").at(-1)!;
  const claimed = await links.take(token);
  assert.ok(claimed);
  assert.equal((await links.take(token)), undefined);
  now += 31 * 60_000;
  assert.equal(await links.take(token), undefined);

  const uploaded = resultJson(await tool.handler({
    account: "p", operation: "begin_upload", name: "render.mp4", parent_id: "destination",
    mime_type: "video/mp4", size: 500_000_000,
  }));
  assert.equal(uploaded.session_uri, "https://www.googleapis.com/upload/drive/v3/files?upload_id=one-file");
  const request = calls.at(-1).request;
  assert.equal(request.method, "POST");
  assert.equal(request.headers["x-upload-content-length"], "500000000");
  assert.deepEqual(request.data, { name: "render.mp4", parents: ["destination"] });
});

test("drive_transfer rejects archive path traversal and declared unpacked-size overflow before creating Drive files", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "drive-transfer-test-"));
  try {
    for (const [name, declaredSize, expected] of [
      ["../outside.txt", 1, /unsafe ZIP entry/],
      ["C:/outside.txt", 1, /unsafe ZIP entry/],
      [Array(102).fill("a").join("/") + "/leaf.txt", 1, /path depth/],
      ["huge.bin", 20 * 1024 ** 3 + 1, /unpacked size exceeds/],
    ] as const) {
      const archive = zip([{ name, data: "x", declaredSize }]);
      const archivePath = path.join(dir, "bad.zip");
      await writeFile(archivePath, archive);
      const calls: any[] = [];
      const drive = fakeDrive(archive, calls);
      const tool = createDriveTransferTool(() => drive as never);
      await assert.rejects(
        () => tool.handler({ account: "p", operation: "unzip", file_id: "archive", parent_id: "destination" }),
        expected
      );
      assert.equal(calls.length, 0);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("download links are single-use and expire after the requested TTL", async () => {
  let now = 10_000;
  const drive = fakeDrive(Buffer.from("large file"));
  const links = new DriveDownloadLinks("https://connector.example/", () => drive as never, () => now);
  const issued = links.issue("p", "one", "large.bin", "application/octet-stream", 11, 5);
  assert.equal(issued.expiresAt, now + 5 * 60_000);
  const token = issued.url.split("/").at(-1)!;
  assert.ok(await links.take(token));
  assert.equal(await links.take(token), undefined);
  const expired = links.issue("p", "two", "other.bin", "application/octet-stream", 12, 1);
  now += 60_001;
  assert.equal(await links.take(expired.url.split("/").at(-1)!), undefined);
  assert.throws(() => links.issue("p", "three", "bad.bin", "application/octet-stream", 1, 31), /between 1 and 30/);
});

test("drive_transfer rejects ZIPs over the entry-count limit before Drive writes", async () => {
  const archive = zip(Array.from({ length: 10_001 }, (_, index) => ({ name: `folder-${index}/` })));
  const calls: any[] = [];
  const drive = fakeDrive(archive, calls);
  const tool = createDriveTransferTool(() => drive as never);
  await assert.rejects(
    () => tool.handler({ account: "p", operation: "unzip", file_id: "archive" }),
    /entry count exceeds/
  );
  assert.equal(calls.length, 0);
});

test("drive_transfer rejects same-size ZIP entries with a bad CRC", async () => {
  const archive = zip([{ name: "photo.jpg", data: "same bytes" }]);
  const centralOffset = archive.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
  archive.writeUInt32LE(0, centralOffset + 16);
  const calls: any[] = [];
  const drive = fakeDrive(archive, calls);
  const tool = createDriveTransferTool(() => drive as never);
  await assert.rejects(
    () => tool.handler({ account: "p", operation: "unzip", file_id: "archive" }),
    /checksum did not match/
  );
  assert.equal(calls.length, 0, "CRC validation runs before the extraction folder is created");
});

test("drive_transfer rejects oversized compressed ZIPs before downloading them", async () => {
  const calls: any[] = [];
  const drive = fakeDrive(Buffer.from("not downloaded"), calls, 5 * 1024 ** 3 + 1);
  const tool = createDriveTransferTool(() => drive as never);
  await assert.rejects(
    () => tool.handler({ account: "p", operation: "unzip", file_id: "archive" }),
    /compressed size limit/
  );
  assert.equal(calls.length, 0);
  assert.equal(drive.mediaReads, 0);
});

test("drive_transfer extracts valid deflated ZIP entries and checks their CRC", async () => {
  const archive = zip([{ name: "nested/video.mp4", data: "deflated bytes", deflate: true }]);
  const calls: any[] = [];
  const drive = fakeDrive(archive, calls);
  const tool = createDriveTransferTool(() => drive as never);
  const result = resultJson(await tool.handler({ account: "p", operation: "unzip", file_id: "archive" }));
  assert.equal(result.file_count, 1);
  assert.equal(calls.at(-1).bytes.toString(), "deflated bytes");
  assert.equal(calls.at(-1).request.requestBody.mimeType, "video/mp4");
});

test("drive_transfer rejects ZIP file/directory path conflicts before Drive writes", async () => {
  const archive = zip([
    { name: "same", data: "file" },
    { name: "same/child.txt", data: "child" },
  ]);
  const calls: any[] = [];
  const drive = fakeDrive(archive, calls);
  const tool = createDriveTransferTool(() => drive as never);
  await assert.rejects(
    () => tool.handler({ account: "p", operation: "unzip", file_id: "archive" }),
    /file and folder paths conflict/
  );
  assert.equal(calls.length, 0);
});

test("drive_transfer decodes legacy ZIP entry names as CP437", async () => {
  const archive = zip([{
    name: "unused",
    rawName: Buffer.from([0x63, 0x61, 0x66, 0x82, 0x2e, 0x74, 0x78, 0x74]),
    data: "legacy name",
  }]);
  const calls: any[] = [];
  const drive = fakeDrive(archive, calls);
  const tool = createDriveTransferTool(() => drive as never);
  await tool.handler({ account: "p", operation: "unzip", file_id: "archive" });
  assert.equal(calls.at(-1).request.requestBody.name, "café.txt");
});

test("an unzip that stops part way names the folder it already made", async () => {
  const drive = fakeDrive(zip([{ name: "a.txt", data: "a" }, { name: "b.txt", data: "b" }]));
  const create = drive.files.create;
  drive.files.create = async (request: any) => {
    if (request.requestBody.name === "b.txt") throw Object.assign(new Error("Quota exceeded."), { status: 403 });
    return create(request);
  };
  const tool = createDriveTransferTool(() => drive as never);
  await assert.rejects(
    () => tool.handler({ account: "p", operation: "unzip", file_id: "archive" }),
    (e: any) => e.status === 403 && /^Quota exceeded\. /.test(e.message) && /folder "photos" \(id-1\).*1 of 2 files/.test(e.message)
  );
});
