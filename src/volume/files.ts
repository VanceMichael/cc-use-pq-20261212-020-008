import { open } from "node:fs/promises";
import { fileLimit, integer, label, readRange, readVolume, sha, type Range } from "./framing.js";
import { readRecord, shape, type RecordItem } from "../production/records.js";

export const groupLimit = 24 * 1024 * 1024;
const totalRecordLimit = 18_000;
const maxFiles = 24;
const manifestLimit = 64 * 1024;

type Location = {file: string; path: string};
export type Input = {file: string; bytes: Buffer};
export type Item = {record: RecordItem; range: Range};
export type Notice = {file: string; begin: number; end: number; cause: string; sequence: number | null};
export type Snapshot = {rows: Item[]; notices: Notice[]; files: {file: string; length: number; accepted: number}[]; bytes: number};
export type Reader = (range: Range) => Promise<Buffer | null>;

function ordered<T extends {file: string}>(files: T[]) {
  integer(files.length, 1, maxFiles, "volume count");
  const names = new Set<string>();
  for (const item of files) {
    const file = label(item.file);
    if (names.has(file)) throw new TypeError("volume file name repeats");
    names.add(file);
  }
  return [...files].sort((a,b) => a.file.localeCompare(b.file, "en"));
}

function inspect(file: string, bytes: Buffer, current: Snapshot) {
  if (current.bytes + bytes.length > groupLimit) throw new RangeError("workshop group exceeds volume limit");
  const starting = current.rows.length;
  for (const item of readVolume(file, bytes)) {
    if (item.type === "issue") {
      const {begin, end, cause, sequence} = item;
      current.notices.push({file, begin, end, cause, sequence});
      continue;
    }
    let record: RecordItem;
    try {
      record = readRecord(item.body);
    } catch (error) {
      if (!(error instanceof TypeError || error instanceof RangeError || error instanceof SyntaxError)) throw error;
      current.notices.push({file, begin:item.range.begin, end:item.range.end, sequence:item.sequence, cause:error.message});
      continue;
    }
    if (current.rows.length >= totalRecordLimit) throw new RangeError("workshop group exceeds record allowance");
    current.rows.push({record, range:item.range});
  }
  current.files.push({file, length:bytes.length, accepted:current.rows.length - starting});
  current.bytes += bytes.length;
}

export function loadVolumes(input: Input[]): Snapshot {
  const snapshot: Snapshot = {rows:[],notices:[],files:[],bytes:0};
  for (const item of ordered(input)) inspect(item.file,item.bytes,snapshot);
  return snapshot;
}

export async function readBounded(path: string, limit: number) {
  const handle = await open(path, "r");
  try {
    const initial = await handle.stat();
    if (!initial.isFile() || initial.size > limit) throw new RangeError("local file exceeds allowed size");
    const bytes = Buffer.alloc(initial.size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const {bytesRead} = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    const after = await handle.stat();
    if (offset !== initial.size || after.mtimeMs !== initial.mtimeMs || after.ctimeMs !== initial.ctimeMs) {
      throw new Error("local file changed during inspection");
    }
    return bytes.subarray(0, offset);
  } finally {
    await handle.close();
  }
}

export async function readManifest(path: string) {
  const bytes = await readBounded(path, manifestLimit);
  const input: unknown = JSON.parse(new TextDecoder("utf-8", {fatal:true}).decode(bytes));
  if (!Array.isArray(input)) throw new TypeError("manifest must list volumes");
  return ordered(input.map(row => {
    const item = shape(row, ["file","path"]);
    if (typeof item.path !== "string" || !item.path || item.path.includes("\0")) throw new TypeError("invalid volume path");
    return {file:label(item.file),path:item.path};
  }));
}

export async function readVolumes(files: Location[]) {
  const locations = ordered(files);
  const snapshot: Snapshot = {rows:[],notices:[],files:[],bytes:0};
  const paths = new Map<string,string>();
  for (const row of locations) {
    const input = await readBounded(row.path, fileLimit);
    inspect(row.file,input,snapshot);
    paths.set(row.file,row.path);
  }
  const read: Reader = async raw => {
    const range = readRange(raw);
    const path = paths.get(range.file);
    if (!path) return null;
    const handle = await open(path,"r");
    try {
      const current = await handle.stat();
      if (!current.isFile() || current.size < range.end) return null;
      const result = Buffer.alloc(range.end - range.begin);
      let filled = 0;
      while (filled < result.length) {
        const {bytesRead} = await handle.read(result,filled,result.length-filled,range.begin+filled);
        if (!bytesRead) return null;
        filled += bytesRead;
      }
      return sha(result) === range.digest ? result : null;
    } finally {
      await handle.close();
    }
  };
  return {snapshot, read};
}
