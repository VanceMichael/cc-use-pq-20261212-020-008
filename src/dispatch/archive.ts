import { randomUUID } from "node:crypto";
import { link, open, unlink } from "node:fs/promises";
import { basename,dirname,join,resolve } from "node:path";
import { readBounded } from "../volume/files.js";
import { assertSettlement } from "./settlement.js";

const rawLimit = 5*1024*1024;

export async function saveReceipt(path: string, receipt: unknown) {
  const baseline = assertSettlement(receipt);
  const content = Buffer.from(JSON.stringify(receipt)+"\n");
  if (content.length>rawLimit) throw new RangeError("serialized receipt exceeds archival size");
  const target = resolve(path);
  const staged = join(dirname(target),"."+basename(target)+"."+randomUUID()+".partial");
  const file = await open(staged,"wx",0o600);
  try {
    try {
      await file.writeFile(content);
      await file.sync();
    } finally {
      await file.close();
    }
    await link(staged,target);
  } finally {
    await unlink(staged);
  }
  return {path:target,physicalBytes:baseline.bytes,serializedBytes:content.length,
    orders:baseline.results.map(row=>row.order)};
}

export async function openReceipt(path: string) {
  const bytes = await readBounded(path,rawLimit);
  const value: unknown = JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(bytes));
  return {source:value,verified:assertSettlement(value)};
}
