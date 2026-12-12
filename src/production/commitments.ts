import { integer, label, normalizeRanges, physicalSize, type Range } from "../volume/framing.js";
import type { Snapshot } from "../volume/files.js";
import { Workshop } from "./decisions.js";
import { phases, type Phase } from "./records.js";

type Capacity = {location:string;phase:Phase;available:number};
type QueueItem = {order:string;line:string;due:number;needed:number;assigned:number;remaining:number;history:Range[]};

function group(input: Capacity[]) {
  integer(input.length,1,64,"workshop capacity entries");
  const values = new Map<string,Capacity>();
  for (const entry of input) {
    label(entry.location);
    if (!phases.includes(entry.phase)) throw new RangeError("capacity has unknown phase");
    const key=entry.location+":"+entry.phase;
    if (values.has(key)) throw new TypeError("capacity for facility and phase repeats");
    values.set(key,{...entry,available:integer(entry.available,0,1_000_000,"available capacity")});
  }
  return values;
}

export function commitNext(
  snapshot: Snapshot,
  at: number,
  cutoff: number,
  entries: Capacity[],
  detail: number,
) {
  integer(cutoff,at,4_000_000_000,"request cutoff");
  integer(detail,1,500,"capacity detail allowance");
  const limits = group(entries);
  const workshop = new Workshop(snapshot,at);
  const orders = workshop.names().map(order=>workshop.verify(order)).filter(row=>
    row.line!==null && row.due!==null && row.due<=cutoff && !row.ready,
  );
  orders.sort((a,b)=>a.due!-b.due! || a.order.localeCompare(b.order,"en"));
  const places = new Map<string,Map<Phase,Set<string>>>();
  for (const {record} of snapshot.rows) {
    if (record.kind!=="order" || record.at>at) continue;
    const perPhase = places.get(record.id)??new Map(phases.map(phase=>[phase,new Set<string>()]));
    for (const phase of phases) perPhase.get(phase)!.add(record.locations[phase]);
    places.set(record.id,perPhase);
  }
  const work = new Map<string,QueueItem[]>();
  const waiting = [];
  for (const row of orders) {
    const current = row.phases.find(item=>item.remaining>0);
    if (!current) continue;
    const possible = places.get(row.order)?.get(current.phase);
    if (!possible || possible.size!==1) {
      waiting.push({order:row.order,phase:current.phase,cause:"cannot establish the working location"});
      continue;
    }
    const [location] = possible;
    const key = location+":"+current.phase;
    const remaining = limits.get(key)?.available??0;
    const accepted = Math.min(remaining,current.remaining);
    const operations = work.get(key)??[];
    operations.push({order:row.order,line:row.line!,due:row.due!,needed:current.remaining,
      assigned:accepted,remaining:current.remaining-accepted,history:row.proof});
    work.set(key,operations);
    const capacity = limits.get(key);
    if (capacity) capacity.available-=accepted;
    if (accepted<current.remaining) {
      waiting.push({order:row.order,phase:current.phase,cause:"shift has insufficient capacity"});
    }
  }
  const allocation = [...work].sort(([a],[b])=>a.localeCompare(b,"en")).map(([key,queue])=>{
    const [location,phase]=key.split(":");
    const proof=normalizeRanges(queue.flatMap(row=>row.history));
    return {location,phase,assigned:queue.reduce((n,row)=>n+row.assigned,0),proofBytes:physicalSize(proof),
      assignedOrders:queue.slice(0,detail),notDisplayed:Math.max(0,queue.length-detail),remaining:limits.get(key)?.available??0};
  });
  return {evaluatedAt:at,cutoff,commitments:allocation,waiting:waiting.slice(0,detail),
    waitingNotDisplayed:Math.max(0,waiting.length-detail)};
}
