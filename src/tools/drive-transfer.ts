import type { drive_v3 } from "@googleapis/drive";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import { open, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { createInflateRaw } from "node:zlib";
import { pipeline } from "node:stream/promises";
import { getAuthenticatedClient } from "../auth.js";
import { getAccountNames } from "../config.js";
import type { ToolDef } from "./types.js";

type DriveClient = drive_v3.Drive;
type GetDrive = (account: string) => DriveClient | Promise<DriveClient>;
type AuthClient = ReturnType<typeof getAuthenticatedClient>;
type GetAuthClient = (account: string) => AuthClient;
type ZipEntry = {
  name: string;
  parts: string[];
  directory: boolean;
  flags: number;
  method: number;
  compressedSize: number;
  uncompressedSize: number;
  dataOffset: number;
  crc32: number;
};

export const DRIVE_UNZIP_MAX_ARCHIVE_BYTES = 5 * 1024 ** 3;
export const DRIVE_UNZIP_MAX_ENTRIES = 10_000;
export const DRIVE_UNZIP_MAX_UNPACKED_BYTES = 20 * 1024 ** 3;
const DOWNLOAD_LINK_MAX_TTL_MINUTES = 30;
const DOWNLOAD_LINK_MAX_ACTIVE = 10_000;
const FOLDER_MIME_TYPE = "application/vnd.google-apps.folder";

async function getDrive(account: string): Promise<DriveClient> {
  const { drive } = await import("@googleapis/drive");
  return drive({ version: "v3", auth: getAuthenticatedClient(account) as never });
}

function accountDescription(): string {
  try {
    const names = getAccountNames();
    return names.length ? `Available accounts: ${names.join(", ")}` : "No accounts configured.";
  } catch {
    return "Account availability could not be determined.";
  }
}

function text(value: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(value) }] };
}

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let value = 0; value < table.length; value++) {
    let crc = value;
    for (let bit = 0; bit < 8; bit++) crc = (crc & 1) ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
    table[value] = crc >>> 0;
  }
  return table;
})();

function safeZipPath(name: string): string[] {
  if (!name || name.includes("\0") || name.includes("\\") || name.startsWith("/") || /^[a-zA-Z]:/.test(name)) {
    throw new Error(`unsafe ZIP entry: ${name}`);
  }
  const isDirectory = name.endsWith("/");
  const pathName = isDirectory ? name.slice(0, -1) : name;
  const parts = pathName.split("/");
  if (!pathName || parts.some((part) => part === "" || part === "." || part === "..")) {
    throw new Error(`unsafe ZIP entry: ${name}`);
  }
  if (parts.length > 100) throw new Error("ZIP path depth exceeds the 100-folder limit.");
  return parts;
}

const CP437_HIGH = Array.from("ÇüéâäàåçêëèïîìÄÅÉæÆôöòûùÿÖÜ¢£¥₧ƒáíóúñÑªº¿⌐¬½¼¡«»░▒▓│┤╡╢╖╕╣║╗╝╜╛┐└┴┬├─┼╞╟╚╔╩╦╠═╬╧╨╤╥╙╘╒╓╫╪┘┌█▄▌▐▀αßΓπΣσµτΦΘΩδ∞φε∩≡±≥≤⌠⌡÷≈°∙·√ⁿ²■ ");

function readZipName(buffer: Buffer, utf8: boolean): string {
  if (!utf8) {
    return Array.from(buffer, (byte) => byte < 0x80 ? String.fromCharCode(byte) : CP437_HIGH[byte - 0x80]).join("");
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(buffer);
  } catch {
    throw new Error("ZIP contains an invalid UTF-8 entry name.");
  }
}

async function readAt(handle: Awaited<ReturnType<typeof open>>, length: number, position: number): Promise<Buffer> {
  if (!Number.isSafeInteger(length) || length < 0 || !Number.isSafeInteger(position) || position < 0) {
    throw new Error("Invalid ZIP structure.");
  }
  const buffer = Buffer.alloc(length);
  const { bytesRead } = await handle.read(buffer, 0, length, position);
  if (bytesRead !== length) throw new Error("Truncated ZIP archive.");
  return buffer;
}

function safeNumber(value: bigint): number {
  if (value < 0n || value > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("ZIP entry is too large to process safely.");
  return Number(value);
}

function zip64Values(extra: Buffer, need: { uncompressed: boolean; compressed: boolean; offset: boolean }): {
  uncompressed?: bigint;
  compressed?: bigint;
  offset?: bigint;
} {
  let pos = 0;
  while (pos + 4 <= extra.length) {
    const id = extra.readUInt16LE(pos);
    const size = extra.readUInt16LE(pos + 2);
    pos += 4;
    if (pos + size > extra.length) throw new Error("Invalid ZIP extra data.");
    if (id === 0x0001) {
      let cursor = pos;
      const result: { uncompressed?: bigint; compressed?: bigint; offset?: bigint } = {};
      const read64 = () => {
        if (cursor + 8 > pos + size) throw new Error("ZIP64 entry is missing required size metadata.");
        const value = extra.readBigUInt64LE(cursor);
        cursor += 8;
        return value;
      };
      if (need.uncompressed) result.uncompressed = read64();
      if (need.compressed) result.compressed = read64();
      if (need.offset) result.offset = read64();
      return result;
    }
    pos += size;
  }
  return {};
}

/** Reads and validates the whole central directory before any Drive writes occur. */
async function inspectZip(filePath: string): Promise<ZipEntry[]> {
  const handle = await open(filePath, "r");
  try {
    const size = (await handle.stat()).size;
    if (size < 22) throw new Error("Invalid ZIP archive.");
    const tailLength = Math.min(size, 65_557);
    const tailOffset = size - tailLength;
    const tail = await readAt(handle, tailLength, tailOffset);
    let endIndex = -1;
    for (let i = tail.length - 22; i >= 0; i--) {
      if (tail.readUInt32LE(i) === 0x06054b50 && i + 22 + tail.readUInt16LE(i + 20) === tail.length) {
        endIndex = i;
        break;
      }
    }
    if (endIndex < 0) throw new Error("Invalid ZIP end record.");
    const endOffset = tailOffset + endIndex;
    const disk = tail.readUInt16LE(endIndex + 4);
    const centralDisk = tail.readUInt16LE(endIndex + 6);
    if (disk !== 0 || centralDisk !== 0) throw new Error("Multi-disk ZIP archives are not supported.");
    let entryCount = BigInt(tail.readUInt16LE(endIndex + 10));
    let centralSize = BigInt(tail.readUInt32LE(endIndex + 12));
    let centralOffset = BigInt(tail.readUInt32LE(endIndex + 16));
    const zip64Required =
      entryCount === 0xffffn || centralSize === 0xffffffffn || centralOffset === 0xffffffffn;
    if (zip64Required) {
      if (endOffset < 20) throw new Error("Invalid ZIP64 locator.");
      const locator = await readAt(handle, 20, endOffset - 20);
      if (locator.readUInt32LE(0) !== 0x07064b50 || locator.readUInt32LE(4) !== 0 || locator.readUInt32LE(16) !== 1) {
        throw new Error("Multi-disk ZIP64 archives are not supported.");
      }
      const zip64Offset = safeNumber(locator.readBigUInt64LE(8));
      const zip64End = await readAt(handle, 56, zip64Offset);
      if (zip64End.readUInt32LE(0) !== 0x06064b50 || zip64End.readBigUInt64LE(4) < 44n) {
        throw new Error("Invalid ZIP64 end record.");
      }
      if (zip64End.readUInt32LE(16) !== 0 || zip64End.readUInt32LE(20) !== 0) {
        throw new Error("Multi-disk ZIP64 archives are not supported.");
      }
      const entriesOnDisk = zip64End.readBigUInt64LE(24);
      entryCount = zip64End.readBigUInt64LE(32);
      if (entriesOnDisk !== entryCount) throw new Error("Multi-disk ZIP64 archives are not supported.");
      centralSize = zip64End.readBigUInt64LE(40);
      centralOffset = zip64End.readBigUInt64LE(48);
    } else if (tail.readUInt16LE(endIndex + 8) !== tail.readUInt16LE(endIndex + 10)) {
      throw new Error("Multi-disk ZIP archives are not supported.");
    }
    if (entryCount > BigInt(DRIVE_UNZIP_MAX_ENTRIES)) {
      throw new Error(`ZIP entry count exceeds the ${DRIVE_UNZIP_MAX_ENTRIES} entry limit.`);
    }
    const count = safeNumber(entryCount);
    const cdOffset = safeNumber(centralOffset);
    const cdSize = safeNumber(centralSize);
    const cdEnd = cdOffset + cdSize;
    if (!Number.isSafeInteger(cdEnd) || cdEnd > size || cdOffset > size) throw new Error("Invalid ZIP central directory.");

    const entries: ZipEntry[] = [];
    const folderPaths = new Set<string>();
    const pathKinds = new Map<string, "file" | "directory">();
    let totalUnpacked = 0;
    let position = cdOffset;
    for (let i = 0; i < count; i++) {
      const header = await readAt(handle, 46, position);
      if (header.readUInt32LE(0) !== 0x02014b50) throw new Error("Invalid ZIP central directory entry.");
      const flags = header.readUInt16LE(8);
      const method = header.readUInt16LE(10);
      if ((flags & 0x41) !== 0) throw new Error("Encrypted ZIP entries are not supported.");
      if (method !== 0 && method !== 8) throw new Error("ZIP entry compression method is not supported.");
      const nameLength = header.readUInt16LE(28);
      const extraLength = header.readUInt16LE(30);
      const commentLength = header.readUInt16LE(32);
      const variable = await readAt(handle, nameLength + extraLength + commentLength, position + 46);
      const name = readZipName(variable.subarray(0, nameLength), (flags & 0x800) !== 0);
      const parts = safeZipPath(name);
      const isDirectory = name.endsWith("/");
      const folderDepth = isDirectory ? parts.length : parts.length - 1;
      for (let depth = 1; depth <= folderDepth; depth++) {
        const folderPath = parts.slice(0, depth).join("/");
        if (pathKinds.get(folderPath) === "file") throw new Error("ZIP file and folder paths conflict.");
        folderPaths.add(folderPath);
        pathKinds.set(folderPath, "directory");
      }
      if (folderPaths.size > DRIVE_UNZIP_MAX_ENTRIES) throw new Error(`ZIP folder count exceeds the ${DRIVE_UNZIP_MAX_ENTRIES} folder limit.`);
      if (!isDirectory) {
        const filePath = parts.join("/");
        if (pathKinds.get(filePath) === "directory") throw new Error("ZIP file and folder paths conflict.");
        if (pathKinds.get(filePath) === "file") throw new Error("ZIP contains a duplicate file path.");
        pathKinds.set(filePath, "file");
      }
      const extra = variable.subarray(nameLength, nameLength + extraLength);
      const compressedField = header.readUInt32LE(20);
      const uncompressedField = header.readUInt32LE(24);
      const offsetField = header.readUInt32LE(42);
      const zip64 = zip64Values(extra, {
        uncompressed: uncompressedField === 0xffffffff,
        compressed: compressedField === 0xffffffff,
        offset: offsetField === 0xffffffff,
      });
      const compressedSize = safeNumber(compressedField === 0xffffffff ? zip64.compressed! : BigInt(compressedField));
      const uncompressedSize = safeNumber(uncompressedField === 0xffffffff ? zip64.uncompressed! : BigInt(uncompressedField));
      const localOffset = safeNumber(offsetField === 0xffffffff ? zip64.offset! : BigInt(offsetField));
      if (method === 0 && compressedSize !== uncompressedSize) throw new Error("Invalid stored ZIP entry size.");
      totalUnpacked += uncompressedSize;
      if (totalUnpacked > DRIVE_UNZIP_MAX_UNPACKED_BYTES) {
        throw new Error(`ZIP unpacked size exceeds the ${DRIVE_UNZIP_MAX_UNPACKED_BYTES}-byte limit.`);
      }

      const localHeader = await readAt(handle, 30, localOffset);
      if (localHeader.readUInt32LE(0) !== 0x04034b50) throw new Error("Invalid ZIP local file header.");
      const localNameLength = localHeader.readUInt16LE(26);
      const localExtraLength = localHeader.readUInt16LE(28);
      const dataOffset = localOffset + 30 + localNameLength + localExtraLength;
      if (!Number.isSafeInteger(dataOffset + compressedSize) || dataOffset + compressedSize > cdOffset) {
        throw new Error("ZIP entry data extends beyond the archive payload.");
      }
      const localName = await readAt(handle, localNameLength, localOffset + 30);
      if (!localName.equals(variable.subarray(0, nameLength))) throw new Error("ZIP local and central entry names differ.");
      entries.push({ name, parts, directory: isDirectory, flags, method, compressedSize, uncompressedSize, dataOffset, crc32: header.readUInt32LE(16) });
      position += 46 + nameLength + extraLength + commentLength;
      if (position > cdEnd) throw new Error("Invalid ZIP central directory length.");
    }
    if (position > cdEnd) throw new Error("Invalid ZIP central directory length.");
    return entries;
  } finally {
    await handle.close();
  }
}

const DRIVE_MIME_BY_EXTENSION: Record<string, string> = {
  ".gif": "image/gif",
  ".heic": "image/heic",
  ".jpeg": "image/jpeg",
  ".jpg": "image/jpeg",
  ".json": "application/json",
  ".mov": "video/quicktime",
  ".mp3": "audio/mpeg",
  ".mp4": "video/mp4",
  ".pdf": "application/pdf",
  ".png": "image/png",
  ".txt": "text/plain",
  ".webp": "image/webp",
};

function mimeTypeForName(name: string): string {
  return DRIVE_MIME_BY_EXTENSION[path.posix.extname(name).toLowerCase()] || "application/octet-stream";
}

function zipEntryStream(filePath: string, entry: ZipEntry): Readable {
  if (entry.compressedSize === 0) return Readable.from([]);
  const source = fs.createReadStream(filePath, {
    start: entry.dataOffset,
    end: entry.dataOffset + entry.compressedSize - 1,
  });
  return entry.method === 8 ? source.pipe(createInflateRaw()) : source;
}

function boundedEntryStream(filePath: string, entry: ZipEntry): Readable {
  const source = zipEntryStream(filePath, entry);
  return Readable.from((async function* () {
    let seen = 0;
    let crc = 0xffffffff;
    for await (const chunk of source) {
      const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      seen += data.length;
      if (seen > entry.uncompressedSize || seen > DRIVE_UNZIP_MAX_UNPACKED_BYTES) {
        throw new Error("ZIP entry exceeded its declared unpacked size.");
      }
      for (const byte of data) crc = (crc >>> 8) ^ CRC32_TABLE[(crc ^ byte) & 0xff];
      yield data;
    }
    if (seen !== entry.uncompressedSize) throw new Error("ZIP entry did not match its declared unpacked size.");
    if (((crc ^ 0xffffffff) >>> 0) !== entry.crc32) throw new Error(`ZIP entry checksum did not match: ${entry.name}`);
  })());
}

async function validateZipPayload(filePath: string, entries: ZipEntry[]): Promise<void> {
  for (const entry of entries) {
    for await (const _chunk of boundedEntryStream(filePath, entry)) {
      // Drain each bounded stream so sizes, deflate data, and CRC are verified before Drive writes.
    }
  }
}

export class DriveDownloadLinks {
  private readonly links = new Map<string, {
    account: string;
    fileId: string;
    filename: string;
    mimeType: string;
    size: number;
    expiresAt: number;
  }>();

  constructor(
    private readonly publicBaseUrl: string,
    private readonly getClient: GetDrive = getDrive,
    private readonly now: () => number = Date.now
  ) {}

  issue(account: string, fileId: string, filename: string, mimeType: string, size: number, ttlMinutes = 30) {
    if (!Number.isInteger(ttlMinutes) || ttlMinutes < 1 || ttlMinutes > DOWNLOAD_LINK_MAX_TTL_MINUTES) {
      throw new Error("ttl_minutes must be between 1 and 30.");
    }
    if (!Number.isSafeInteger(size) || size < 0) throw new Error("Drive file size is invalid.");
    const now = this.now();
    for (const [token, item] of this.links) if (item.expiresAt <= now) this.links.delete(token);
    if (this.links.size >= DOWNLOAD_LINK_MAX_ACTIVE) throw new Error("Too many active Drive download links.");
    const token = randomBytes(32).toString("base64url");
    const base = new URL(this.publicBaseUrl.replace(/\/+$/, "") + "/");
    const url = new URL(`drive-transfer/download/${token}`, base).href;
    const expiresAt = now + ttlMinutes * 60_000;
    this.links.set(token, { account, fileId, filename, mimeType, size, expiresAt });
    return { url, expiresAt };
  }

  async take(token: string) {
    const item = this.links.get(token);
    if (!item) return undefined;
    this.links.delete(token);
    if (item.expiresAt <= this.now()) return undefined;
    const drive = await this.getClient(item.account);
    const metadata = await drive.files.get({
      fileId: item.fileId,
      fields: "name,mimeType,size",
      supportsAllDrives: true,
    } as never);
    if ((metadata.data as drive_v3.Schema$File).size == null) throw new Error("Drive file is no longer a binary file.");
    const response = await drive.files.get(
      { fileId: item.fileId, alt: "media", supportsAllDrives: true } as never,
      { responseType: "stream" } as never
    );
    const current = metadata.data as drive_v3.Schema$File;
    return {
      body: response.data as unknown as Readable,
      filename: current.name || item.filename,
      mimeType: current.mimeType || item.mimeType,
    };
  }
}

let activeDownloadLinks: DriveDownloadLinks | undefined;

export function configureDriveDownloadLinks(publicBaseUrl: string, getClient: GetDrive = getDrive): DriveDownloadLinks {
  activeDownloadLinks = new DriveDownloadLinks(publicBaseUrl, getClient);
  return activeDownloadLinks;
}

export function takeDriveDownloadLink(token: string) {
  return activeDownloadLinks?.take(token);
}

export function createDriveTransferTool(
  getClient: GetDrive = getDrive,
  getAuthClient: GetAuthClient = getAuthenticatedClient,
  getLinks: () => DriveDownloadLinks | undefined = () => activeDownloadLinks
): ToolDef {
  return {
    name: "drive_transfer",
    readOnly: false,
    access: "send_share_delete",
    description:
      "Handle large Drive transfers in one call. operation=unzip extracts a ZIP into a new Drive folder; " +
      "download_link returns a single-use file URL that expires in at most 30 minutes; " +
      `begin_upload returns a Google resumable session URI for one new file. ${accountDescription()}`,
    inputSchema: {
      type: "object",
      properties: {
        account: { type: "string", description: "Account label" },
        operation: { type: "string", enum: ["unzip", "download_link", "begin_upload"] },
        file_id: { type: "string", description: "ZIP or Drive file ID for unzip and download_link" },
        parent_id: { type: "string", description: "Destination folder ID; defaults to My Drive root" },
        ttl_minutes: { type: "number", description: "Download URL lifetime from 1 to 30 minutes (default 30)" },
        name: { type: "string", description: "Name for a new uploaded file" },
        mime_type: { type: "string", description: "MIME type for a new uploaded file" },
        size: { type: "number", description: "Exact upload size in bytes" },
      },
      required: ["account", "operation"],
    },
    handler: async (args: {
      account: string;
      operation: string;
      file_id?: string;
      parent_id?: string;
      ttl_minutes?: number;
      name?: string;
      mime_type?: string;
      size?: number;
    }) => {
      const drive = await getClient(args.account);
      if (args.operation === "download_link") {
        if (!args.file_id) throw new Error("file_id is required for download_link.");
        const response = await drive.files.get({
          fileId: args.file_id,
          fields: "id,name,mimeType,size",
          supportsAllDrives: true,
        } as never);
        const file = response.data as drive_v3.Schema$File;
        if (file.size == null) throw new Error("Google-native files need drive_export; download_link requires a binary file.");
        const size = Number(file.size);
        if (!Number.isSafeInteger(size) || size < 0) throw new Error("Drive file size is invalid.");
        const links = getLinks();
        if (!links) throw new Error("Download links are available only through the HTTP connector.");
        const issued = links.issue(
          args.account,
          args.file_id,
          file.name || args.file_id,
          file.mimeType || "application/octet-stream",
          size,
          args.ttl_minutes ?? 30
        );
        return text({ url: issued.url, filename: file.name || args.file_id, size_bytes: size, expires_at: new Date(issued.expiresAt).toISOString() });
      }
      if (args.operation === "begin_upload") {
        if (!args.name?.trim()) throw new Error("name is required for begin_upload.");
        if (!args.mime_type?.trim()) throw new Error("mime_type is required for begin_upload.");
        if (!Number.isSafeInteger(args.size) || args.size! < 0) throw new Error("size must be a non-negative safe integer.");
        const response = await getAuthClient(args.account).request({
          url: "https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&supportsAllDrives=true",
          method: "POST",
          headers: {
            "content-type": "application/json; charset=UTF-8",
            "x-upload-content-type": args.mime_type,
            "x-upload-content-length": String(args.size),
          },
          data: { name: args.name, ...(args.parent_id ? { parents: [args.parent_id] } : {}) },
        });
        const sessionUri = String(response.headers.get("location") ?? "");
        let sessionUrl: URL;
        try {
          sessionUrl = new URL(sessionUri);
        } catch {
          throw new Error("Google did not return a valid resumable upload session.");
        }
        if (sessionUrl.protocol !== "https:" || sessionUrl.hostname !== "www.googleapis.com" || sessionUrl.pathname !== "/upload/drive/v3/files") {
          throw new Error("Google did not return a valid resumable upload session.");
        }
        return text({ session_uri: sessionUrl.href, name: args.name, mime_type: args.mime_type, size_bytes: args.size });
      }
      if (args.operation === "unzip") {
        if (!args.file_id) throw new Error("file_id is required for unzip.");
        const response = await drive.files.get({
          fileId: args.file_id,
          fields: "name,mimeType,size",
          supportsAllDrives: true,
        } as never);
        const source = response.data as drive_v3.Schema$File;
        if (source.size == null) throw new Error("ZIP extraction requires a binary Drive file.");
        const archiveSize = Number(source.size);
        if (!Number.isSafeInteger(archiveSize) || archiveSize < 0 || archiveSize > DRIVE_UNZIP_MAX_ARCHIVE_BYTES) {
          throw new Error(`ZIP archive exceeds the ${DRIVE_UNZIP_MAX_ARCHIVE_BYTES}-byte compressed size limit.`);
        }
        const tempDir = await mkdtemp(path.join(os.tmpdir(), "multi-google-drive-"));
        const archivePath = path.join(tempDir, "archive.zip");
        try {
          const archive = await drive.files.get(
            { fileId: args.file_id, alt: "media", supportsAllDrives: true } as never,
            { responseType: "stream" } as never
          );
          let archiveBytes = 0;
          const archiveLimit = new Transform({
            transform(chunk: Buffer | string, encoding, callback) {
              const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, encoding as BufferEncoding);
              archiveBytes += data.length;
              if (archiveBytes > DRIVE_UNZIP_MAX_ARCHIVE_BYTES) callback(new Error("ZIP archive exceeded the compressed size limit."));
              else callback(null, data);
            },
            flush(callback) {
              if (archiveBytes !== archiveSize) callback(new Error("Drive ZIP size did not match its metadata."));
              else callback();
            },
          });
          await pipeline(archive.data as unknown as Readable, archiveLimit, fs.createWriteStream(archivePath));
          const entries = await inspectZip(archivePath);
          await validateZipPayload(archivePath, entries);
          const archiveName = path.posix.basename((source.name || "archive.zip").replace(/\\/g, "/"));
          const folderName = archiveName.replace(/\.zip$/i, "").replace(/[\\/\r\n]/g, "_") || "Archive";
          const rootResponse = await drive.files.create({
            requestBody: {
              name: folderName,
              mimeType: FOLDER_MIME_TYPE,
              ...(args.parent_id ? { parents: [args.parent_id] } : {}),
            },
            fields: "id,name",
            supportsAllDrives: true,
          } as never);
          const rootId = String((rootResponse.data as drive_v3.Schema$File).id || "");
          if (!rootId) throw new Error("Drive did not return an ID for the extraction folder.");
          const directories = new Map<string, string>([["", rootId]]);
          const ensureDirectory = async (parts: string[]): Promise<string> => {
            let parentId = rootId;
            let current = "";
            for (const part of parts) {
              current = current ? `${current}/${part}` : part;
              let id = directories.get(current);
              if (!id) {
                const created = await drive.files.create({
                  requestBody: { name: part, mimeType: FOLDER_MIME_TYPE, parents: [parentId] },
                  fields: "id,name",
                  supportsAllDrives: true,
                } as never);
                id = String((created.data as drive_v3.Schema$File).id || "");
                if (!id) throw new Error("Drive did not return an ID for an extracted folder.");
                directories.set(current, id);
              }
              parentId = id;
            }
            return parentId;
          };

          let fileCount = 0;
          let directoryCount = 0;
          try {
            for (const entry of entries) {
              if (entry.directory) {
                await ensureDirectory(entry.parts);
                directoryCount++;
                continue;
              }
              const parentId = await ensureDirectory(entry.parts.slice(0, -1));
              const name = entry.parts[entry.parts.length - 1];
              const mimeType = mimeTypeForName(name);
              const body = boundedEntryStream(archivePath, entry);
              const created = await drive.files.create({
                requestBody: { name, parents: [parentId], mimeType },
                media: { mimeType, body },
                fields: "id,name",
                supportsAllDrives: true,
              } as never);
              if (!(created.data as drive_v3.Schema$File).id) throw new Error("Drive did not return an ID for an extracted file.");
              fileCount++;
            }
          } catch (error) {
            // Drive has part of it by now; a second run makes a second folder.
            const e = error as Error;
            const total = entries.filter((entry) => !entry.directory).length;
            e.message = `${e.message.replace(/\.?\s*$/, ".")} The Drive folder "${folderName}" (${rootId}) was already made and holds ${fileCount} of ${total} files; trash it before running this again.`;
            throw e;
          }
          return text({
            folder_id: rootId,
            folder_name: folderName,
            file_count: fileCount,
            directory_count: directoryCount,
            limits: { archive_bytes: DRIVE_UNZIP_MAX_ARCHIVE_BYTES, entries: DRIVE_UNZIP_MAX_ENTRIES, unpacked_bytes: DRIVE_UNZIP_MAX_UNPACKED_BYTES },
          });
        } finally {
          await rm(tempDir, { recursive: true, force: true });
        }
      }
      throw new Error("operation must be unzip, download_link, or begin_upload.");
    },
  };
}

export const driveTransferTool = createDriveTransferTool();
