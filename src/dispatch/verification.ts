import { integer, label, normalizeRanges, physicalSize, rangeKey, sha, type Range } from "../volume/framing.js";
import type { Reader, Snapshot } from "../volume/files.js";
import { Workshop } from "../production/decisions.js";
import { assertSettlement } from "./settlement.js";

export async function traceRelease(snapshot: Snapshot, id: string, cutoff: number, max: number, read: Reader) {
  label(id);
  const allowed = integer(max,1,2*1024*1024,"support material allowance");
  const report = new Workshop(snapshot,cutoff).verify(id);
  const ranges = normalizeRanges([...report.proof,...report.findings.flatMap(row=>row.evidence)]);
  const supplied: Range[] = [];
  const missing = [];
  let used = 0;
  for (const range of ranges) {
    const required = range.end-range.begin;
    if (used+required>allowed) {
      missing.push({range,cause:"remaining inspection allowance is insufficient"});
      continue;
    }
    const actual = await read(range);
    if (!actual || actual.length!==required || sha(actual)!==range.digest) {
      missing.push({range,cause:"original work evidence could not be read"});
      continue;
    }
    used+=required;
    supplied.push(range);
  }
  const clean = ranges.length>0 && missing.length===0;
  return {order:id,through:cutoff,ready:report.ready,verified:clean,used,total:physicalSize(ranges),
    phases:report.phases,issues:report.findings.map(({id,cause})=>({id,cause})),supplied,missing};
}

export function proofInventory(receipts: unknown[], max: number) {
  integer(receipts.length,1,35,"receipt count");
  integer(max,1,1000,"range detail allowance");
  const rows = receipts.map(assertSettlement);
  const byFile = new Map<string,{ranges:Map<string,Range>;examples:Set<number>;used:number}>();
  for (const [index,row] of rows.entries()) {
    for (const range of row.ranges) {
      const entry = byFile.get(range.file)??{ranges:new Map(),examples:new Set(),used:0};
      entry.ranges.set(rangeKey(range),range);
      entry.examples.add(index);
      entry.used+=range.end-range.begin;
      byFile.set(range.file,entry);
    }
  }
  const volumes = [...byFile].sort(([a],[b])=>a.localeCompare(b,"en")).map(([file,item])=>{
    const list = normalizeRanges(item.ranges.values());
    const bytes = physicalSize(list);
    return {file,bytes,originalTransmission:item.used,receiptCount:item.examples.size,
      reusable:item.used-bytes,items:list.slice(0,max),omitted:Math.max(0,list.length-max)};
  });
  const summaries = rows.map((row,index)=>({index,through:row.request.through,orders:row.request.orders,physical:row.bytes}));
  return {receipts:summaries,volumes,uniqueBytes:volumes.reduce((n,row)=>n+row.bytes,0),
    originalBytes:volumes.reduce((n,row)=>n+row.originalTransmission,0)};
}
