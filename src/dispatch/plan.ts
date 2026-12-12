import { integer, label, normalizeRanges, physicalSize, sha, type Range } from "../volume/framing.js";
import type { Reader, Snapshot } from "../volume/files.js";
import { shape } from "../production/records.js";
import { settle, assertSettlement, verifyMaterial } from "./settlement.js";

const transportLimit = 6 * 1024 * 1024;
type Granted = Extract<Awaited<ReturnType<typeof settle>>,{done:true}>["receipt"];
type Load = {desk: string; orders: string[]; allowance: number};

function requests(input: unknown): Load[] {
  if (!Array.isArray(input) || input.length===0 || input.length>25) throw new RangeError("invalid delivery desk count");
  const seen = new Set<string>();
  return input.map(item=>{
    const row = shape(item,["desk","orders","allowance"]);
    const desk = label(row.desk);
    if (seen.has(desk)) throw new TypeError("delivery desk repeats");
    seen.add(desk);
    if (!Array.isArray(row.orders) || !row.orders.length || row.orders.length>80) throw new RangeError("unsupported desk order count");
    return {desk,orders:row.orders.map(label),
      allowance:integer(row.allowance,1,2*1024*1024,"desk evidence allowance")};
  });
}

export async function distribute(snapshot: Snapshot, input: unknown, through: number, limit: number, read: Reader) {
  integer(through,0,4_000_000_000,"dispatch release time");
  integer(limit,1,transportLimit,"combined dispatch capacity");
  const deliveries: {desk:string;receipt:Granted}[] = [];
  const waiting: {desk:string;reason:string;orders:string[]}[] = [];
  let used = 0;
  for (const row of requests(input)) {
    const available = Math.min(row.allowance,limit-used);
    if (available < 1) {
      waiting.push({desk:row.desk,reason:"dispatch budget exhausted",orders:row.orders});
      continue;
    }
    const decision = await settle(snapshot,{orders:row.orders,through,proofLimit:available},read);
    if (!decision.done) {
      waiting.push({desk:row.desk,reason:decision.reason,orders:row.orders});
      continue;
    }
    used+=decision.receipt.size;
    deliveries.push({desk:row.desk,receipt:decision.receipt});
  }
  const body = {format:"WORKSHOP-DISPATCH-1",through,limit,used,deliveries,waiting};
  return {...body,digest:sha(Buffer.from(JSON.stringify(body)))};
}

export function findDispatch(raw: unknown, desk: string) {
  label(desk);
  const input = shape(raw,["format","through","limit","used","deliveries","waiting","digest"]);
  if (input.format !== "WORKSHOP-DISPATCH-1" || !Array.isArray(input.deliveries) || !Array.isArray(input.waiting) ||
      input.deliveries.length+input.waiting.length>25) throw new TypeError("invalid workshop dispatch package");
  const through = integer(input.through,0,4_000_000_000,"dispatch release time");
  const limit = integer(input.limit,1,transportLimit,"combined dispatch capacity");
  const used = integer(input.used,0,limit,"declared dispatch evidence bytes");
  const body = {format:input.format,through,limit,used,deliveries:input.deliveries,waiting:input.waiting};
  if (input.digest !== sha(Buffer.from(JSON.stringify(body)))) throw new RangeError("dispatch digest has changed");
  const lookedAt = new Set<string>();
  let physical = 0;
  let picked = null;
  for (const cell of input.deliveries) {
    const row = shape(cell,["desk","receipt"]);
    const name = label(row.desk);
    if (lookedAt.has(name)) throw new TypeError("repeated delivery desk");
    lookedAt.add(name);
    const report = assertSettlement(row.receipt);
    if (report.request.through!==through) throw new RangeError("delivery has a different release time");
    physical+=report.bytes;
    if (name===desk) picked=report;
  }
  if (physical!==used) throw new RangeError("dispatch evidence byte count has changed");
  let reason = "delivery desk was not requested";
  for (const cell of input.waiting) {
    const row = shape(cell,["desk","reason","orders"]);
    const name = label(row.desk);
    if (lookedAt.has(name) || typeof row.reason!=="string" || !Array.isArray(row.orders)) throw new TypeError("invalid waiting desk");
    lookedAt.add(name);
    for (const order of row.orders) label(order);
    if (name===desk) reason=row.reason;
  }
  return picked ? {received:true as const,desk,...picked} : {received:false as const,desk,reason};
}

export async function compareRelease(before: unknown, snapshot: Snapshot, cutoff: number, max: number, read: Reader) {
  const original = assertSettlement(before);
  integer(cutoff,original.request.through,4_000_000_000,"release comparison time");
  const last = await verifyMaterial(before,read);
  const next = await settle(snapshot,{orders:original.request.orders,through:cutoff,proofLimit:max},read);
  if (!next.done) {
    return {nowReleased:false as const,priorVerified:last.sourceStillPresent,original:original.results,reason:next.reason};
  }
  const updated = assertSettlement(next.receipt);
  const oldProof = new Set(original.ranges.map(range=>[range.file,range.begin,range.end,range.digest].join(":")));
  const additions: Range[] = [];
  for (const range of updated.ranges) {
    if (!oldProof.has([range.file,range.begin,range.end,range.digest].join(":"))) additions.push(range);
  }
  const ranges = normalizeRanges(additions);
  return {nowReleased:true as const,priorVerified:last.sourceStillPresent,original:original.results,
    current:updated.results,extraBytes:physicalSize(ranges),extraRanges:ranges,receipt:next.receipt};
}
