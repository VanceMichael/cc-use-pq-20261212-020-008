import { integer, label, normalizeRanges, type Range } from "../volume/framing.js";
import type { Item, Snapshot } from "../volume/files.js";
import { phases, type Inspection, type Order, type Phase, type RecordItem, type Work } from "./records.js";

export type Finding = {id: string; cause: string; evidence: Range[]};
export type Accepted = {
  id: string; phase: Phase; location: string; upstream: string | null; accepted: number;
  completedAt: number; releasedAt: number; evidence: Range[];
};
export type Review = {
  order: string; line: string | null; due: number | null; requested: number;
  phases: {phase: Phase; accepted: number; remaining: number}[];
  work: Accepted[]; findings: Finding[]; proof: Range[]; ready: boolean;
};
type Known<T> = {record: T; ranges: Range[]};
type Entries = {orders: Known<Order>[]; work: Known<Work>[]; review: Known<Inspection>[]; retracted: Known<Extract<RecordItem, {kind:"retraction"}>>[]};
type Decision = {accepted: number; at: number; proof: Range[]};

function blank(): Entries {
  return {orders:[],work:[],review:[],retracted:[]};
}

function distinct<T extends RecordItem>(rows: Known<T>[]) {
  const unique = new Map<string, Known<T>>();
  for (const row of rows) {
    const shape = JSON.stringify(row.record);
    const existing = unique.get(shape);
    if (existing) existing.ranges.push(...row.ranges);
    else unique.set(shape,{record:row.record,ranges:[...row.ranges]});
  }
  return [...unique.values()];
}

function indexed<T extends RecordItem>(rows: Known<T>[]) {
  const results = new Map<string, Known<T>[]>();
  for (const row of rows) {
    const bucket = results.get(row.record.id) ?? [];
    bucket.push(row);
    results.set(row.record.id,bucket);
  }
  return results;
}

function inspectionResults(entry: Entries, findings: Finding[]) {
  const invalid = new Map<string, Range[]>();
  for (const [id, versions] of indexed(entry.retracted)) {
    const unique = distinct(versions);
    if (unique.length !== 1) {
      findings.push({id,cause:"retraction identifier is disputed",evidence:normalizeRanges(versions.flatMap(row=>row.ranges))});
      for (const row of versions) {
        const pending = invalid.get(row.record.inspection) ?? [];
        pending.push(...row.ranges);
        invalid.set(row.record.inspection,pending);
      }
      continue;
    }
    const [retraction] = unique;
    const past = entry.review.find(row=>row.record.id===retraction.record.inspection);
    if (!past || past.record.at > retraction.record.at) {
      findings.push({id,cause:"retraction does not refer to an earlier inspection",evidence:retraction.ranges});
      continue;
    }
    const proof = invalid.get(retraction.record.inspection) ?? [];
    proof.push(...retraction.ranges);
    invalid.set(retraction.record.inspection,proof);
  }

  const byWork = new Map<string, Known<Inspection>[]>();
  for (const [id, versions] of indexed(entry.review)) {
    const matches = distinct(versions);
    if (matches.length !== 1) {
      findings.push({id,cause:"inspection identifier is disputed",evidence:normalizeRanges(versions.flatMap(row=>row.ranges))});
      continue;
    }
    const [review] = matches;
    const retracted = invalid.get(id);
    if (retracted) {
      findings.push({id,cause:"inspection was withdrawn",evidence:normalizeRanges([...review.ranges,...retracted])});
      continue;
    }
    const choices = byWork.get(review.record.work) ?? [];
    choices.push(review);
    byWork.set(review.record.work,choices);
  }
  return byWork;
}

function decide(record: Work, rows: Known<Inspection>[], findings: Finding[]): Decision | null {
  const eligible: Known<Inspection>[] = [];
  for (const item of rows) {
    const notice = item.record;
    if (notice.at < record.at || notice.phase !== record.phase || notice.accepted > record.count) {
      findings.push({id:notice.id,cause:"inspection does not match completed work",evidence:item.ranges});
    } else {
      eligible.push(item);
    }
  }
  if (!eligible.length) {
    findings.push({id:record.id,cause:"work awaits an applicable inspection",evidence:[]});
    return null;
  }
  const newest = eligible.reduce((latest,item)=>Math.max(latest,item.record.at),0);
  const current = eligible.filter(item=>item.record.at===newest);
  const counts = new Set(current.map(item=>item.record.accepted));
  const proof = normalizeRanges(current.flatMap(item=>item.ranges));
  if (counts.size !== 1) {
    findings.push({id:record.id,cause:"simultaneous inspections disagree",evidence:proof});
    return null;
  }
  return {accepted:current[0].record.accepted,at:newest,proof};
}

function acceptOrders(entry: Entries, orderId: string) {
  const findings: Finding[] = [];
  const options = distinct(entry.orders);
  const open: Review = {order:orderId,line:null,due:null,requested:0,phases:[],work:[],findings,proof:[],ready:false};
  if (options.length !== 1) {
    open.findings.push({id:orderId,cause:options.length ? "multiple independent order records disagree" : "order record is missing",
      evidence:normalizeRanges(entry.orders.flatMap(item=>item.ranges))});
    return open;
  }
  const [main] = options;
  const order = main.record;
  open.requested = order.count;
  open.line = order.line;
  open.due = order.due;
  const ledger = new Map<string, Accepted>();
  const used = new Map<string, number>();
  const totals = new Map<Phase,number>(phases.map(step=>[step,0]));
  const candidates = [...indexed(entry.work)].flatMap(([id, versions]) => {
    const jobs = distinct(versions);
    if (jobs.length === 1) return jobs;
    findings.push({id,cause:"work identifier is disputed",evidence:normalizeRanges(versions.flatMap(item=>item.ranges))});
    return [];
  });
  const indexedInspections = inspectionResults(entry, findings);
  for (const [index, phase] of phases.entries()) {
    const ordered = candidates.filter(item=>item.record.phase===phase).sort((a,b)=>
      a.record.at-b.record.at || a.record.id.localeCompare(b.record.id,"en"),
    );
    for (const candidate of ordered) {
      const task = candidate.record;
      const fail = (cause: string, evidence: Range[] = []) => findings.push({
        id:task.id,cause,evidence:normalizeRanges([...candidate.ranges,...evidence]),
      });
      if (task.at < order.at || task.material !== order.material || task.location !== order.locations[phase]) {
        fail("work does not match the assigned material, location or order time",main.ranges);
        continue;
      }
      const decision = decide(task,indexedInspections.get(task.id)??[],findings);
      if (!decision || decision.accepted === 0) continue;
      const ancestor = task.upstream === null ? null : ledger.get(task.upstream);
      if (index > 0 && (!ancestor || ancestor.phase !== phases[index-1] || ancestor.releasedAt > task.at)) {
        fail("upstream work is not released for this phase",ancestor?.evidence);
        continue;
      }
      const before = totals.get(phase)!;
      if (before + decision.accepted > order.count) {
        fail("accepted work would exceed the requested order quantity",decision.proof);
        continue;
      }
      if (ancestor && (used.get(ancestor.id) ?? 0) + decision.accepted > ancestor.accepted) {
        fail("upstream accepted pieces are already assigned",ancestor.evidence);
        continue;
      }
      if (ancestor) used.set(ancestor.id,(used.get(ancestor.id)??0)+decision.accepted);
      const proof = normalizeRanges([...candidate.ranges,...decision.proof,...(ancestor?.evidence??[])]);
      ledger.set(task.id,{id:task.id,phase,location:task.location,upstream:task.upstream,accepted:decision.accepted,
        completedAt:task.at,releasedAt:decision.at,evidence:proof});
      totals.set(phase,before+decision.accepted);
    }
  }
  for (const [work, inspections] of indexedInspections) {
    if (candidates.some(item=>item.record.id===work)) continue;
    findings.push({id:work,cause:"inspection refers to unidentified work",evidence:normalizeRanges(inspections.flatMap(item=>item.ranges))});
  }
  const accepted = [...ledger.values()];
  return {order:orderId,line:order.line,due:order.due,requested:order.count,
    phases:phases.map(phase=>({phase,accepted:totals.get(phase)!,remaining:order.count-totals.get(phase)!})),
    work:accepted,findings:findings.sort((a,b)=>a.id.localeCompare(b.id,"en")||a.cause.localeCompare(b.cause,"en")),
    proof:normalizeRanges([...main.ranges,...accepted.flatMap(row=>row.evidence)]),
    ready:totals.get("shape")===order.count};
}

export class Workshop {
  private readonly byOrder = new Map<string, Entries>();
  readonly at: number;

  constructor(snapshot: Pick<Snapshot,"rows">, at: number) {
    this.at = integer(at,0,4_000_000_000,"workshop evaluation time");
    for (const item of snapshot.rows) this.add(item);
  }

  private add({record,range}: Item) {
    if (record.at > this.at) return;
    const key = record.kind === "order" ? record.id : record.order;
    const entry = this.byOrder.get(key) ?? blank();
    switch(record.kind) {
      case "order": entry.orders.push({record,ranges:[range]}); break;
      case "work": entry.work.push({record,ranges:[range]}); break;
      case "inspection": entry.review.push({record,ranges:[range]}); break;
      case "retraction": entry.retracted.push({record,ranges:[range]}); break;
    }
    this.byOrder.set(key,entry);
  }

  names() { return [...this.byOrder.keys()].sort((a,b)=>a.localeCompare(b,"en")); }

  verify(id: string) {
    return acceptOrders(this.byOrder.get(label(id))??blank(),id);
  }
}
