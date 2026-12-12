import { integer, label, physicalSize, rangeKey, normalizeRanges, sha, type Range } from "./framing.js";
import type { Reader, Snapshot } from "./files.js";
import { readRecord } from "../production/records.js";

function byDigest(snapshot: Snapshot) {
  const found = new Map<string,Range[]>();
  for (const item of snapshot.rows) {
    const list = found.get(item.range.digest)??[];
    list.push(item.range);
    found.set(item.range.digest,list);
  }
  return found;
}

export function duplicatesBySource(snapshot: Snapshot, file: string, minimum: number, maximum: number) {
  label(file);
  integer(minimum,2,24,"minimum independent source count");
  integer(maximum,1,300,"displayed duplicate groups");
  const matches = [];
  for (const [digest,ranges] of byDigest(snapshot)) {
    if (!ranges.some(range=>range.file===file)) continue;
    const volumes = [...new Set(ranges.map(range=>range.file))].sort();
    if (volumes.length<minimum) continue;
    const normalized = normalizeRanges(ranges);
    const redundant = physicalSize(normalized) - (normalized[0].end-normalized[0].begin);
    matches.push({digest,volumes,redundant,ranges:normalized});
  }
  matches.sort((a,b)=>b.redundant-a.redundant || a.digest.localeCompare(b.digest,"en"));
  return {file,duplicates:matches.slice(0,maximum),groups:matches.length};
}

export async function auditVolumeMovement(
  before: Snapshot,
  after: Snapshot,
  origin: string,
  max: number,
  read: Reader,
) {
  label(origin);
  integer(max,1,2*1024*1024,"archive search budget");
  const original = before.rows.filter(row=>row.range.file===origin);
  const choices = byDigest(after);
  const resolved = [];
  const pending = [];
  let spent = 0;
  let reuse = 0;
  const known = new Map<string,boolean>();
  for (const item of original) {
    const options = choices.get(item.range.digest)??[];
    const matching = normalizeRanges(options);
    let first: Range | null = null;
    for (const candidate of matching) {
      const key = rangeKey(candidate);
      const previous = known.get(key);
      if (previous===true) { first=candidate; reuse++; break; }
      if (previous===false) continue;
      const count = candidate.end-candidate.begin;
      if (spent+count>max) break;
      spent+=count;
      const raw = await read(candidate);
      if (raw && raw.length===count && sha(raw)===candidate.digest &&
          JSON.stringify(readRecord(raw))===JSON.stringify(item.record)) {
        known.set(key,true);
        first=candidate;
        break;
      }
      known.set(key,false);
    }
    if (first) resolved.push({before:item.range,after:first,relocated:rangeKey(item.range)!==rangeKey(first)});
    else pending.push({before:item.range,cause:matching.length ? "candidate locations could not be fully verified" : "no matching material recorded"});
  }
  return {origin,spent,reusedChecks:reuse,migrated:resolved.filter(row=>row.relocated).length,resolved,pending};
}
