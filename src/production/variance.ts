import { integer, label, normalizeRanges, physicalSize, type Range } from "../volume/framing.js";
import type { Snapshot } from "../volume/files.js";
import { Workshop } from "./decisions.js";
import { phases } from "./records.js";

export function holdReasons(snapshot: Snapshot, order: string, at: number, max: number) {
  const report = new Workshop(snapshot,at).verify(label(order));
  integer(max,1,300,"issue display count");
  const byReason = new Map<string,{ids:Set<string>;ranges:Range[]}>();
  for (const issue of report.findings) {
    const state = byReason.get(issue.cause)??{ids:new Set(),ranges:[]};
    state.ids.add(issue.id);
    for (const range of issue.evidence) state.ranges.push(range);
    byReason.set(issue.cause,state);
  }
  const ranked = [...byReason.entries()].map(([cause,item])=>{
    const ids = [...item.ids].sort();
    const ranges = normalizeRanges(item.ranges);
    return {cause,count:ids.length,work:ids,ranges,physical:physicalSize(ranges)};
  });
  ranked.sort((a,b)=>b.count-a.count || a.cause.localeCompare(b.cause,"en"));
  return {order,at,ready:report.ready,issues:ranked.slice(0,max),omitted:Math.max(0,ranked.length-max)};
}

export function absentVolume(snapshot: Snapshot, file: string, at: number, count: number) {
  label(file);
  integer(count,1,250,"impact result count");
  const source = snapshot.files.find(item=>item.file===file);
  if (!source) return {known:false as const,reason:"source is not in the catalog"};
  const prior = new Workshop(snapshot,at);
  const revised = new Workshop({rows:snapshot.rows.filter(row=>row.range.file!==file)},at);
  const changed = [];
  for (const id of prior.names()) {
    const before = prior.verify(id);
    const after = revised.verify(id);
    const shifts = before.phases.flatMap(({phase,accepted},i)=>
      accepted===(after.phases[i]?.accepted??0) ? [] : [{phase,before:accepted,after:after.phases[i]?.accepted??0}]);
    if (shifts.length || before.ready!==after.ready || before.line!==after.line) {
      const proof = normalizeRanges([...before.proof,...after.proof,...after.findings.flatMap(row=>row.evidence)]);
      changed.push({order:id,formerlyReady:before.ready,currentReady:after.ready,shifts,proof});
    }
  }
  return {known:true as const,file,at,fileBytes:source.length,missingRecords:source.accepted,
    changes:changed.slice(0,count),omitted:Math.max(0,changed.length-count)};
}

export function deadlines(snapshot: Snapshot, at: number, end: number, maximum: number) {
  integer(end,at,4_000_000_000,"upcoming due window");
  integer(maximum,1,300,"maximum deadline rows");
  const workshop = new Workshop(snapshot,at);
  const atRisk = [];
  const finished = [];
  for (const order of workshop.names()) {
    const report = workshop.verify(order);
    if (report.line===null || report.due===null || report.due>end) continue;
    const scope = {order,line:report.line,due:report.due,requested:report.requested};
    if (report.ready) {
      const lastAccepted = Math.max(...report.work.filter(row=>row.phase==="shape").map(row=>row.releasedAt));
      finished.push({...scope,lastAccepted,missed:lastAccepted>report.due});
      continue;
    }
    const constriction = phases.find((_,i)=>report.phases[i].remaining>0)??null;
    atRisk.push({...scope,late:report.due<at,constriction,waiting:report.phases[2].remaining,
      reasons:[...new Set(report.findings.map(row=>row.cause))]});
  }
  const byDue = (a:{due:number;order:string},b:{due:number;order:string}) => a.due-b.due || a.order.localeCompare(b.order,"en");
  atRisk.sort(byDue);
  finished.sort(byDue);
  return {through:at,windowEnd:end,completed:finished.slice(0,maximum),atRisk:atRisk.slice(0,maximum),
    missingCompleted:Math.max(0,finished.length-maximum),missingOpen:Math.max(0,atRisk.length-maximum)};
}
