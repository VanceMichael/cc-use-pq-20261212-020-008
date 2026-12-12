import { integer, label } from "../volume/framing.js";

export const phases = ["cut", "stitch", "shape"] as const;
export type Phase = typeof phases[number];
export type Order = {
  kind: "order"; id: string; line: string; at: number; count: number;
  material: string; due: number; locations: Record<Phase, string>;
};
export type Work = {
  kind: "work"; id: string; order: string; phase: Phase; at: number;
  location: string; count: number; material: string; upstream: string | null;
};
export type Inspection = {
  kind: "inspection"; id: string; order: string; phase: Phase; at: number;
  work: string; accepted: number; inspector: string;
};
export type Retraction = {
  kind: "retraction"; id: string; order: string; at: number; inspection: string; reason: string;
};
export type RecordItem = Order | Work | Inspection | Retraction;

export function shape(raw: unknown, fields: string[]) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw) || Object.keys(raw).length !== fields.length ||
      !fields.every(key => Object.hasOwn(raw, key))) {
    throw new TypeError("unexpected work record fields");
  }
  return raw as {[key: string]: unknown};
}

function phase(value: unknown): Phase {
  if (!phases.includes(value as Phase)) throw new TypeError("unsupported processing phase");
  return value as Phase;
}

function time(value: unknown) {
  return integer(value, 0, 4_000_000_000, "record minute");
}

function quantity(value: unknown, min = 0) {
  return integer(value, min, 200_000, "piece count");
}

function narrative(value: unknown) {
  if (typeof value !== "string" || !value.trim() || Buffer.byteLength(value) > 320 || /[\p{Cc}\p{Cs}]/u.test(value)) {
    throw new TypeError("invalid notice description");
  }
  return value;
}

function order(raw: unknown): Order {
  const record = shape(raw, ["kind","id","line","at","count","material","due","locations"]);
  const locations = shape(record.locations, phases.slice());
  const at = time(record.at), due = time(record.due);
  if (due < at) throw new RangeError("order due time predates its reception");
  return {kind:"order",id:label(record.id),line:label(record.line),at,count:quantity(record.count,1),
    material:label(record.material),due,
    locations:{cut:label(locations.cut),stitch:label(locations.stitch),shape:label(locations.shape)}};
}

function work(raw: unknown): Work {
  const record = shape(raw, ["kind","id","order","phase","at","location","count","material","upstream"]);
  const step = phase(record.phase);
  const previous = record.upstream === null ? null : label(record.upstream);
  if ((step === "cut") !== (previous === null)) throw new TypeError("upstream work reference does not match the phase");
  return {kind:"work",id:label(record.id),order:label(record.order),phase:step,at:time(record.at),
    location:label(record.location),count:quantity(record.count,1),material:label(record.material),upstream:previous};
}

function inspection(raw: unknown): Inspection {
  const record = shape(raw, ["kind","id","order","phase","at","work","accepted","inspector"]);
  return {kind:"inspection",id:label(record.id),order:label(record.order),phase:phase(record.phase),at:time(record.at),
    work:label(record.work),accepted:quantity(record.accepted),inspector:label(record.inspector)};
}

function retraction(raw: unknown): Retraction {
  const record = shape(raw, ["kind","id","order","at","inspection","reason"]);
  return {kind:"retraction",id:label(record.id),order:label(record.order),at:time(record.at),
    inspection:label(record.inspection),reason:narrative(record.reason)};
}

const utf8 = new TextDecoder("utf-8", {fatal:true});
export function readRecord(bytes: Buffer): RecordItem {
  const decoded: unknown = JSON.parse(utf8.decode(bytes));
  const type = (decoded as {kind?:unknown} | null)?.kind;
  switch (type) {
    case "order": return order(decoded);
    case "work": return work(decoded);
    case "inspection": return inspection(decoded);
    case "retraction": return retraction(decoded);
    default: throw new TypeError("unknown workshop document type");
  }
}
