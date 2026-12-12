import { label, integer, normalizeRanges, physicalSize, rangeKey, readRange, sha, type Range } from "../volume/framing.js";
import type { Snapshot, Reader } from "../volume/files.js";
import { readRecord, shape } from "../production/records.js";
import { Workshop } from "../production/decisions.js";

const materialLimit=1536*1024;
const recordCountLimit=2600;
type Evidence = {range:Range;encoded:string};

function match(range:Range, bytes:Buffer|null) {
  return bytes!==null && bytes.length===range.end-range.begin && sha(bytes)===range.digest;
}
function summary(snapshot: Pick<Snapshot,"rows">, order:string, through:number) {
  const decision=new Workshop(snapshot,through).verify(order);
  return {line:decision.line,due:decision.due,requested:decision.requested,
    ready:decision.ready,steps:decision.phases,unresolved:decision.findings.map(({id,cause})=>({id,cause}))};
}

export async function prepareWorkPacket(snapshot:Snapshot, order:string, through:number, maximum:number, read:Reader) {
  label(order);
  integer(maximum,1,materialLimit,"order packet allowance");
  const work=summary(snapshot,order,through);
  const relevant=normalizeRanges(snapshot.rows.filter(({record})=>
    record.at<=through && (record.kind==="order" ? record.id : record.order)===order,
  ).map(row=>row.range));
  const bytes=physicalSize(relevant);
  if (relevant.length===0) return {completed:false as const,reason:"no material establishes this order",work};
  if (bytes>maximum || relevant.length>recordCountLimit) {
    return {completed:false as const,reason:"complete work packet exceeds allowance",work,bytes};
  }
  const items: Evidence[]=[];
  for (const range of relevant) {
    const body=await read(range);
    if (body===null || !match(range,body)) return {completed:false as const,reason:"order evidence changed",range,work};
    items.push({range,encoded:body.toString("base64")});
  }
  const body={format:"WORK-REVIEW-1",order,through,bytes,work,items};
  const packet={...body,digest:sha(Buffer.from(JSON.stringify(body)))};
  readWorkPacket(packet);
  return {completed:true as const,packet};
}

export function readWorkPacket(packet:unknown) {
  const raw=shape(packet,["format","order","through","bytes","work","items","digest"]);
  if (raw.format!=="WORK-REVIEW-1" || !Array.isArray(raw.items) || !raw.items.length || raw.items.length>recordCountLimit) {
    throw new RangeError("invalid work evidence packet format");
  }
  const order=label(raw.order);
  const through=integer(raw.through,0,4_000_000_000,"work packet evaluation minute");
  const bytes=integer(raw.bytes,1,materialLimit,"work packet physical evidence");
  const items:Evidence[]=[];
  const rows:Snapshot["rows"]=[];
  let used=0;
  for (const item of raw.items) {
    const row=shape(item,["range","encoded"]);
    const range=readRange(row.range);
    const span=range.end-range.begin;
    used+=span;
    if (used>bytes || typeof row.encoded!=="string" || row.encoded.length!==Math.ceil(span/3)*4) {
      throw new RangeError("passage exceeds declared work packet evidence bytes");
    }
    const content=Buffer.from(row.encoded,"base64");
    if (!match(range,content) || content.toString("base64")!==row.encoded) throw new RangeError("work packet content does not match range");
    const record=readRecord(content);
    if (record.at>through || (record.kind==="order" ? record.id : record.order)!==order) {
      throw new RangeError("work packet contains unrelated or later material");
    }
    rows.push({record,range});
    items.push({range,encoded:row.encoded});
  }
  const ranges=items.map(item=>item.range);
  if (used!==bytes || JSON.stringify(ranges)!==JSON.stringify(normalizeRanges(ranges))) {
    throw new RangeError("work packet ranges are incomplete or out of order");
  }
  const work=summary({rows},order,through);
  if (JSON.stringify(work)!==JSON.stringify(raw.work)) throw new RangeError("decision does not agree with the work packet");
  const body={format:raw.format,order,through,bytes,work,items};
  if (sha(Buffer.from(JSON.stringify(body)))!==raw.digest) throw new RangeError("work packet checksum differs");
  return {order,through,work,bytes,ranges};
}

export function compareWorkPackets(packets:unknown[]) {
  integer(packets.length,1,35,"work packet archive count");
  const old=packets.map(readWorkPacket);
  const byOrder=new Map<string,typeof old>();
  for (const row of old) {
    const used=byOrder.get(row.order)??[];
    used.push(row);
    byOrder.set(row.order,used);
  }
  const order=[...byOrder].sort(([a],[b])=>a.localeCompare(b,"en")).map(([id,previous])=>{
    previous.sort((a,b)=>a.through-b.through);
    const context=previous.flatMap(({ranges})=>ranges);
    const latest=previous.at(-1)!;
    const known=new Set(context.map(rangeKey));
    return {order:id,versions:previous.length,originalBytes:previous.reduce((n,row)=>n+row.bytes,0),
      distinct:known.size,earliest:previous[0].through,latest:latest.through,
      ready:latest.work.ready,actualBytes:physicalSize(normalizeRanges(context))};
  });
  return {orders:order};
}
