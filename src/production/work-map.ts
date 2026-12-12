import { integer, label, normalizeRanges, physicalSize, type Range } from "../volume/framing.js";
import { Workshop, type Accepted, type Review } from "./decisions.js";
import { phases, type Phase } from "./records.js";
import type { Snapshot } from "../volume/files.js";

type Edge = {original: string; next: string; pieces: number};
type Balance = {work: string; phase: Phase; location: string; pieces: number; assigned: number; available: number; proof: Range[]};
type Route = {nodes: Balance[]; edges: Edge[]; missing: string[]};

function connections(work: Accepted[]): Route {
  const names = new Set(work.map(item=>item.id));
  const claims = new Map<string,number>();
  const edges: Edge[] = [];
  const missing: string[] = [];
  for (const item of work) {
    if (item.upstream===null) continue;
    if (!names.has(item.upstream)) {
      missing.push(item.id);
      continue;
    }
    const spent = (claims.get(item.upstream)??0)+item.accepted;
    claims.set(item.upstream,spent);
    edges.push({original:item.upstream,next:item.id,pieces:item.accepted});
  }
  const nodes = work.map(item=>{
    const assigned = claims.get(item.id)??0;
    return {work:item.id,phase:item.phase,location:item.location,pieces:item.accepted,assigned,
      available:item.accepted-assigned,proof:item.evidence};
  });
  return {nodes,edges,missing};
}

export function workRoute(snapshot: Snapshot, id: string, at: number) {
  const report = new Workshop(snapshot,at).verify(label(id));
  const result = connections(report.work);
  return {order:id,asOf:at,ready:report.ready,requested:report.requested,...result,
    issues:report.findings,sourceBytes:physicalSize(normalizeRanges(result.nodes.flatMap(row=>row.proof)))};
}

export function propagation(snapshot: Snapshot, id: string, work: string, at: number) {
  label(work);
  const route = workRoute(snapshot,id,at);
  const start = route.nodes.find(item=>item.work===work);
  if (!start) return {available:false as const,reason:"work is not currently released"};
  const branches = new Map<string,Edge[]>();
  for (const edge of route.edges) {
    const found = branches.get(edge.original)??[];
    found.push(edge);
    branches.set(edge.original,found);
  }
  const visited = new Set([work]);
  const queue = [work];
  const affected: Edge[] = [];
  for (let i=0;i<queue.length;i++) {
    for (const edge of branches.get(queue[i])??[]) {
      affected.push(edge);
      if (visited.has(edge.next)) continue;
      visited.add(edge.next);
      queue.push(edge.next);
    }
  }
  const relevant = route.nodes.filter(row=>visited.has(row.work));
  const proof = normalizeRanges(relevant.flatMap(row=>row.proof));
  return {available:true as const,order:id,work,start,affected,proof,proofBytes:physicalSize(proof),
    byPhase:phases.map(phase=>({phase,potentiallyAffected:relevant.filter(row=>row.phase===phase).reduce((sum,row)=>sum+row.pieces,0)}))};
}

export function compareWork(snapshot: Snapshot, id: string, anchor: number, cutoff: number) {
  integer(cutoff,anchor,4_000_000_000,"route comparison cutoff");
  const prior = new Workshop(snapshot,anchor).verify(label(id));
  const after = new Workshop(snapshot,cutoff).verify(id);
  const top = new Map(prior.work.map(item=>[item.id,item]));
  const next = new Map(after.work.map(item=>[item.id,item]));
  const comparison = [];
  for (const work of [...new Set([...top.keys(),...next.keys()])].sort()) {
    const old = top.get(work);
    const current = next.get(work);
    if (old?.accepted===current?.accepted && old?.releasedAt===current?.releasedAt) continue;
    const related = after.findings.filter(item=>item.id===work);
    const proof = normalizeRanges([...(old?.evidence??[]),...(current?.evidence??[]),...related.flatMap(row=>row.evidence)]);
    comparison.push({work,phase:(old??current)!.phase,before:old?.accepted??0,now:current?.accepted??0,
      previousRelease:old?.releasedAt??null,currentRelease:current?.releasedAt??null,
      reasons:related.map(row=>row.cause),proof});
  }
  const count = (report: Review) => report.phases.map(({phase,accepted})=>({phase,accepted}));
  return {order:id,anchor,cutoff,formerlyReleased:prior.ready,currentlyReleased:after.ready,
    previous:count(prior),current:count(after),comparison};
}
