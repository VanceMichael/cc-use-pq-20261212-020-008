import { createHash, timingSafeEqual } from "node:crypto";

export const fileLimit = 8 * 1024 * 1024;
export const recordLimit = 32 * 1024;
export const frameLimit = 4096;
const legacyHeader = 12;
const currentHeader = 18;
const magic = [Buffer.from("MILL"), Buffer.from("MIV2")];

export type Edition = 1 | 2;
export type Range = {file: string; begin: number; end: number; digest: string};
export type Reading =
  | {type: "record"; range: Range; sequence: number; body: Buffer}
  | {type: "issue"; begin: number; end: number; cause: string; sequence: number | null};

export function sha(bytes: Uint8Array) {
  return createHash("sha256").update(bytes).digest("hex");
}

export function integer(value: unknown, min: number, max: number, name: string) {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new RangeError(name + " exceeds its allowed range");
  }
  return value;
}

export function label(value: unknown) {
  if (typeof value !== "string" || !/^[A-Z0-9][A-Z0-9_-]{0,39}$/.test(value)) {
    throw new TypeError("invalid workshop reference");
  }
  return value;
}

function header(edition: Edition) {
  return edition === 1 ? legacyHeader : currentHeader;
}

export function makeVolume(edition: Edition, bodies: Buffer[]) {
  if (edition !== 1 && edition !== 2) throw new TypeError("unknown workshop archive edition");
  integer(bodies.length, 1, frameLimit, "volume frame count");
  const size = header(edition);
  const total = bodies.reduce((sum, body) => sum + size + integer(body.length, 1, recordLimit, "frame length"), 0);
  integer(total, 1, fileLimit, "volume length");
  const output = Buffer.alloc(total);
  let offset = 0;
  for (const [index, body] of bodies.entries()) {
    magic[edition - 1].copy(output, offset);
    output.writeUInt32LE(body.length, offset + 4);
    output.writeUInt32LE(index + 1, offset + 8);
    if (edition === 2) Buffer.from(sha(body).slice(0, 12), "hex").copy(output, offset + legacyHeader);
    body.copy(output, offset + size);
    offset += size + body.length;
  }
  return output;
}

export function readVolume(file: string, bytes: Buffer) {
  label(file);
  integer(bytes.length, 0, fileLimit, "volume length");
  const output: Reading[] = [];
  function issue(begin: number, end: number, cause: string, sequence: number | null = null) {
    output.push({type: "issue", begin, end, cause, sequence});
  }
  if (bytes.length === 0) {
    issue(0,0,"empty work volume");
    return output;
  }
  const initial = bytes.subarray(0, 4);
  const edition: Edition | null = initial.equals(magic[0]) ? 1 : initial.equals(magic[1]) ? 2 : null;
  if (edition === null) {
    issue(0, Math.min(bytes.length, 4), "unrecognized volume edition");
    return output;
  }

  const size = header(edition);
  let next = 0;
  let expected = 1;
  while (next < bytes.length) {
    const begin = next;
    if (expected > frameLimit) {
      issue(begin, bytes.length, "volume frame allowance exhausted");
      break;
    }
    if (bytes.length - begin < size) {
      issue(begin, bytes.length, "work record header is incomplete");
      break;
    }
    if (!bytes.subarray(begin, begin + 4).equals(magic[edition - 1])) {
      issue(begin, bytes.length, "next work record boundary is unknown");
      break;
    }
    const length = bytes.readUInt32LE(begin + 4);
    const seq = bytes.readUInt32LE(begin + 8);
    if (length < 1 || length > recordLimit) {
      issue(begin, bytes.length, "work record length is invalid", seq);
      break;
    }
    const content = begin + size;
    next = content + length;
    if (next > bytes.length) {
      issue(begin, bytes.length, "work record body is incomplete", seq);
      break;
    }
    const body = bytes.subarray(content, next);
    const digest = sha(body);
    if (edition === 2 && !timingSafeEqual(bytes.subarray(begin + legacyHeader, content), Buffer.from(digest.slice(0, 12), "hex"))) {
      issue(begin, next, "work record content does not match its checksum", seq);
    } else if (seq !== expected) {
      issue(begin, next, "work record sequence does not match its position", seq);
    } else {
      output.push({type: "record", range: {file, begin: content, end: next, digest}, sequence: seq, body});
    }
    expected++;
  }
  return output;
}

export function readRange(value: unknown): Range {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new TypeError("invalid evidence range");
  const input = value as Partial<Range>;
  const file = label(input.file);
  const begin = integer(input.begin, 0, fileLimit - 1, "range start");
  const end = integer(input.end, begin + 1, Math.min(fileLimit, begin + recordLimit), "range end");
  if (typeof input.digest !== "string" || !/^[a-f0-9]{64}$/.test(input.digest) || Object.keys(input).length !== 4) {
    throw new TypeError("invalid physical evidence checksum");
  }
  return {file, begin, end, digest: input.digest};
}

export function rangeKey(range: Range) {
  return [range.file, range.begin, range.end, range.digest].join(":");
}

export function normalizeRanges(ranges: Iterable<Range>) {
  return [...new Map([...ranges].map(range => [rangeKey(range), range])).values()].sort((left, right) =>
    left.file.localeCompare(right.file, "en") || left.begin - right.begin ||
    left.end - right.end || left.digest.localeCompare(right.digest, "en"),
  );
}

export function physicalSize(ranges: Range[]) {
  return ranges.reduce((size, range) => size + range.end - range.begin, 0);
}
