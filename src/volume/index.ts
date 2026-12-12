import { makeVolume, integer, label, normalizeRanges, physicalSize, readRange, sha, type Edition, type Range } from "./framing.js";
import { loadVolumes, type Input, type Reader, type Snapshot } from "./files.js";
import { Workshop } from "../production/decisions.js";

function sameRange(range: Range, bytes: Buffer | null) {
  return bytes !== null && bytes.length===range.end-range.begin && sha(bytes)===range.digest;
}

export function volumeIndex(snapshot: Snapshot, max: number) {
  integer(max,1,400,"displayed volume issue count");
  const evidence = new Map<string,Range[]>();
  for (const row of snapshot.rows) {
    const parts = evidence.get(row.range.file)??[];
    parts.push(row.range);
    evidence.set(row.range.file,parts);
  }
  const notices = new Map<string,Snapshot["notices"]>();
  for (const row of snapshot.notices) {
    const issues = notices.get(row.file)??[];
    issues.push(row);
    notices.set(row.file,issues);
  }
  const files = snapshot.files.map(({file,length,accepted})=>{
    const ranges = evidence.get(file)??[];
    const issues = notices.get(file)??[];
    return {file,length,accepted,materializedBytes:physicalSize(ranges),validThrough:ranges.at(-1)?.end??0,
      diagnosed:issues.length,issues:issues.slice(0,max),issuesOmitted:Math.max(0,issues.length-max)};
  });
  return {files,inputBytes:snapshot.bytes,recordCount:snapshot.rows.length,issues:snapshot.notices.length};
}

export async function inspectRanges(input: Range[], allowance: number, read: Reader) {
  integer(allowance,1,2*1024*1024,"range inspection bytes");
  integer(input.length,1,2200,"range inspection size");
  const found = normalizeRanges(input.map(readRange));
  const confirmed: Range[] = [];
  const missing = [];
  let examined = 0;
  for (const range of found) {
    const length = range.end-range.begin;
    if (examined+length > allowance) {
      missing.push({range,reason:"inspection exceeds remaining byte allowance"});
      continue;
    }
    examined+=length;
    if (sameRange(range,await read(range))) confirmed.push(range);
    else missing.push({range,reason:"record bytes unavailable"});
  }
  return {examined,confirmed,missing,present:missing.length===0,volumeBytes:physicalSize(found)};
}

export async function convertVolume(snapshot: Snapshot, source: string, edition: Edition, max: number, read: Reader) {
  label(source);
  const limit = integer(max,1,8*1024*1024,"converted volume allowance");
  const ranges = snapshot.rows.filter(row=>row.range.file===source).map(row=>row.range);
  if (ranges.length === 0) return {written:false as const,reason:"no valid records in selected source"};
  const evidence: Buffer[] = [];
  for (const range of ranges) {
    const bytes = await read(range);
    if (!bytes || !sameRange(range,bytes)) return {written:false as const,reason:"original volume changed",missing:range};
    evidence.push(bytes);
  }
  let bytes: Buffer;
  try {
    bytes = makeVolume(edition,evidence);
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    return {written:false as const,reason:error.message};
  }
  if (bytes.length>limit) {
    return {written:false as const,reason:"converted volume does not fit",actualBytes:bytes.length};
  }
  const verified = loadVolumes([{file:"RESULT",bytes}]);
  if (verified.notices.length || verified.rows.some((row,index)=>row.range.digest!==ranges[index].digest)) {
    throw new Error("converted volume could not be validated");
  }
  return {written:true as const,source,edition,bytes,sourceDigest:sha(bytes),retained:ranges.length,
    unresolved:snapshot.notices.filter(row=>row.file===source)};
}

export function compareVolumes(previous: Input[], proposed: Input[], cutoff: number, cap: number) {
  integer(cap,1,24*1024*1024,"maximum combined volume bytes");
  const size = [...previous,...proposed].reduce((sum,{bytes})=>sum+bytes.length,0);
  if (size>cap) throw new RangeError("both volume sets exceed the comparison allowance");
  const before = loadVolumes(previous);
  const after = loadVolumes(proposed);
  const oldWorkshop = new Workshop(before,cutoff);
  const newWorkshop = new Workshop(after,cutoff);
  const findings = [];
  const names = [...new Set([...oldWorkshop.names(),...newWorkshop.names()])].sort((a,b)=>a.localeCompare(b,"en"));
  for (const name of names) {
    const old = oldWorkshop.verify(name);
    const current = newWorkshop.verify(name);
    const oldCounts = old.phases.map(row=>row.accepted);
    const newCounts = current.phases.map(row=>row.accepted);
    if (JSON.stringify(oldCounts)===JSON.stringify(newCounts) && old.ready===current.ready && old.line===current.line) continue;
    findings.push({order:name,old:oldCounts,current:newCounts,wasReady:old.ready,isReady:current.ready,
      evidence:normalizeRanges([...old.proof,...current.proof,...current.findings.flatMap(row=>row.evidence)])});
  }
  return {cutoff,physicalBytes:size,oldIssues:before.notices,newIssues:after.notices,findings};
}
