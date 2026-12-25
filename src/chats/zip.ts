/** Just enough of the ZIP format for a chat file, which holds one entry. Node's zlib does the compressing. */
import { promisify } from "node:util";
import { crc32, deflateRaw, inflateRaw } from "node:zlib";

const deflate = promisify(deflateRaw);
const inflate = promisify(inflateRaw);

const LOCAL_HEADER = 0x04034b50;
const CENTRAL_HEADER = 0x02014b50;
const END_RECORD = 0x06054b50;
const STORED = 0;
const DEFLATED = 8;
const UTF8_NAMES = 0x0800;

const uint32 = (value: number) => {
  const bytes = Buffer.alloc(4);
  bytes.writeUInt32LE(value);
  return bytes;
};

/** A ZIP archive holding {@link content} as {@link name}. */
export async function zip(name: string, content: Buffer, now = new Date()): Promise<Buffer> {
  const data = await deflate(content);
  const nameBytes = Buffer.from(name);

  // The fields the two headers of an entry share.
  const entry = Buffer.alloc(26);
  entry.writeUInt16LE(20, 0); // version needed to read it
  entry.writeUInt16LE(UTF8_NAMES, 2);
  entry.writeUInt16LE(DEFLATED, 4);
  entry.writeUInt16LE((now.getUTCHours() << 11) | (now.getUTCMinutes() << 5) | (now.getUTCSeconds() >> 1), 6);
  entry.writeUInt16LE(((now.getUTCFullYear() - 1980) << 9) | ((now.getUTCMonth() + 1) << 5) | now.getUTCDate(), 8);
  entry.writeUInt32LE(crc32(content), 10);
  entry.writeUInt32LE(data.length, 14);
  entry.writeUInt32LE(content.length, 18);
  entry.writeUInt16LE(nameBytes.length, 22);

  const local = Buffer.concat([uint32(LOCAL_HEADER), entry, nameBytes, data]);
  // After the shared fields come the comment length, attributes and the local header's offset, all 0 here.
  const central = Buffer.concat([uint32(CENTRAL_HEADER), Buffer.from([20, 0]), entry, Buffer.alloc(14), nameBytes]);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(END_RECORD, 0);
  end.writeUInt16LE(1, 8); // entries on this disk
  end.writeUInt16LE(1, 10); // entries in total
  end.writeUInt32LE(central.length, 12);
  end.writeUInt32LE(local.length, 16);
  return Buffer.concat([local, central, end]);
}

/**
 * The entry called {@link name}. Never produces more than {@link maxBytes}, however well the
 * archive claims (or fails to claim) to be compressed.
 * @throws {RangeError} with code `ERR_BUFFER_TOO_LARGE` when the entry is larger than that
 * @throws {Error} when this is not a ZIP archive with that entry in it
 */
export async function unzip(archive: Buffer, name: string, maxBytes: number): Promise<Buffer> {
  const end = archive.lastIndexOf(uint32(END_RECORD));
  if (end < 0) throw new Error("Not a ZIP archive");

  const entries = archive.readUInt16LE(end + 10);
  let at = archive.readUInt32LE(end + 16);
  for (let i = 0; i < entries; i++) {
    if (archive.readUInt32LE(at) !== CENTRAL_HEADER) throw new Error("Damaged ZIP archive");
    const nameLength = archive.readUInt16LE(at + 28);
    if (archive.subarray(at + 46, at + 46 + nameLength).toString() === name) {
      const method = archive.readUInt16LE(at + 10);
      const checksum = archive.readUInt32LE(at + 16);
      const size = archive.readUInt32LE(at + 20);
      const local = archive.readUInt32LE(at + 42);
      if (archive.readUInt32LE(local) !== LOCAL_HEADER) throw new Error("Damaged ZIP archive");
      const start = local + 30 + archive.readUInt16LE(local + 26) + archive.readUInt16LE(local + 28);
      const data = archive.subarray(start, start + size);

      if (method !== STORED && method !== DEFLATED) throw new Error("Unsupported ZIP compression");
      const content = method === DEFLATED ? await inflate(data, { maxOutputLength: maxBytes }) : data;
      if (content.length > maxBytes) {
        throw Object.assign(new RangeError("ZIP entry too large"), { code: "ERR_BUFFER_TOO_LARGE" });
      }
      if (crc32(content) !== checksum) throw new Error("Damaged ZIP archive");
      return content;
    }
    at += 46 + nameLength + archive.readUInt16LE(at + 30) + archive.readUInt16LE(at + 32);
  }
  throw new Error(`No ${name} in the archive`);
}
