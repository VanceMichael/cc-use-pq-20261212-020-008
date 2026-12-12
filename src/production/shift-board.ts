import { integer, label, normalizeRanges, physicalSize, type Range } from "../volume/framing.js";
import { Workshop, type Review } from "./decisions.js";
import { phases, type Phase } from "./records.js";
import type { Snapshot } from "../volume/files.js";

type StepTotals = {phase: Phase; accepted: number; unresolved: number};
type Line = {line: string; open: number; due: number; ready: number; quantities: StepTotals[]; evidence: Range[]};

function emptyLine(line: string): Line {
  return {line,open:0,due:0,ready:0,quantities:phases.map(phase=>({phase,accepted:0,unresolved:0})),evidence:[]};
}

function add(line: Line, review: Review, ends: number) {
  line.open++;
  line.due+=Number(review.due !== null && review.due <= ends && !review.ready);
  line.ready+=Number(review.ready);
  for (const [index, step] of review.phases.entries()) {
    line.quantities[index].accepted+=step.accepted;
    line.quantities[index].unresolved+=step.remaining;
  }
  for (const range of review.proof) line.evidence.push(range);
}

export function shiftBoard(snapshot: Snapshot, at: number, ends: number, max: number) {
  integer(ends,at,4_000_000_000,"shift end");
  integer(max,1,250,"displayed lines");
  const workshop = new Workshop(snapshot,at);
  const lines = new Map<string,Line>();
  const held = [];
  for (const id of workshop.names()) {
    const review = workshop.verify(id);
    if (review.line === null) {
      held.push({order:id,why:review.findings[0],evidence:review.findings[0]?.evidence??[]});
      continue;
    }
    const line = lines.get(review.line)??emptyLine(review.line);
    add(line,review,ends);
    lines.set(review.line,line);
  }
  const ordered = [...lines.values()].sort((a,b)=>b.due-a.due || a.line.localeCompare(b.line,"en"));
  const output = ordered.slice(0,max).map(({evidence,...line})=>{
    const ranges = normalizeRanges(evidence);
    return {...line,physicalBytes:physicalSize(ranges),sources:[...new Set(ranges.map(row=>row.file))]};
  });
  return {asOf:at,shiftEnds:ends,lines:output,linesOmitted:Math.max(0,ordered.length-max),
    independentIssues:held.slice(0,max),independentIssuesOmitted:Math.max(0,held.length-max)};
}

export function orderTimeline(snapshot: Snapshot, id: string, from: number, until: number) {
  label(id);
  integer(from,0,3_999_999_999,"timeline starts");
  integer(until,from+1,4_000_000_000,"timeline ends");
  const relevant = snapshot.rows.filter(({record})=>(record.kind==="order" ? record.id : record.order)===id);
  const minutes = new Set([from,until]);
  for (const {record} of relevant) {
    if (record.at>from && record.at<until) minutes.add(record.at);
  }
  if (minutes.size>260) throw new RangeError("order has too many separate changed minutes");
  const breaks = [...minutes].sort((a,b)=>a-b);
  return {id,from,until,records:breaks.slice(0,-1).map((minute,i)=>{
    const current = new Workshop({rows:relevant},minute).verify(id);
    return {from:minute,to:breaks[i+1],ready:current.ready,
      accepted:current.phases.map(row=>row.accepted),
      issues:current.findings.map(({id,cause})=>({id,cause})),
      bytes:physicalSize(current.proof),
      sources:[...new Set(current.proof.map(row=>row.file))]};
  })};
}

export function locationSummary(snapshot: Snapshot, location: string, at: number, limit: number) {
  label(location);
  integer(limit,1,400,"location detail count");
  const shop = new Workshop(snapshot,at);
  const entries = shop.names().flatMap(id=>shop.verify(id).work
    .filter(item=>item.location===location)
    .map(item=>({order:id,...item})));
  entries.sort((a,b)=>a.releasedAt-b.releasedAt || a.order.localeCompare(b.order,"en") || a.id.localeCompare(b.id,"en"));
  const evidence = normalizeRanges(entries.flatMap(row=>row.evidence));
  const totals = phases.map(phase=>({phase,pieces:entries.filter(row=>row.phase===phase).reduce((n,row)=>n+row.accepted,0)}));
  return {location,asOf:at,work:entries.slice(0,limit),omitted:Math.max(0,entries.length-limit),
    totals,physicalBytes:physicalSize(evidence)};
}
