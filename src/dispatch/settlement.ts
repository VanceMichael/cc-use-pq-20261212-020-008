import { label, integer, normalizeRanges, physicalSize, readRange, sha, type Range } from "../volume/framing.js";
import { readRecord, shape } from "../production/records.js";
import { Workshop, type Review } from "../production/decisions.js";
import type { Reader, Snapshot } from "../volume/files.js";

export const receiptLimit = 2 * 1024 * 1024;
const proofLimit = 4096;
type Request = {orders: string[]; through: number; proofLimit: number};
type Result = {order: string; line: string; requested: number; delivered: number; due: number};
type Receipt = {format: "MILL-PROOF-1"; request: Request; results: Result[];
  proof: {range: Range; bytes: string}[]; size: number};

function request(value: unknown): Request {
  const fields = shape(value,["orders","through","proofLimit"]);
  if (!Array.isArray(fields.orders) || fields.orders.length === 0 || fields.orders.length > 80) throw new RangeError("too many orders for settlement");
  const names = fields.orders.map(label).sort((a,b)=>a.localeCompare(b,"en"));
  if (new Set(names).size !== names.length) throw new TypeError("settlement repeats an order");
  return {orders:names,through:integer(fields.through,0,4_000_000_000,"settlement minute"),
    proofLimit:integer(fields.proofLimit,1,receiptLimit,"settlement evidence bytes")};
}

function result(review: Review): Result {
  if (!review.ready || review.line === null || review.due === null) throw new RangeError("unreleased order cannot be settled");
  return {order:review.order,line:review.line,requested:review.requested,delivered:review.phases[2].accepted,due:review.due};
}

function evidence(snapshot: Pick<Snapshot,"rows">, selected: Request) {
  const names = new Set(selected.orders);
  const ranges = normalizeRanges(snapshot.rows.filter(({record}) =>
    record.at <= selected.through && names.has(record.kind==="order" ? record.id : record.order),
  ).map(row=>row.range));
  return {ranges, bytes:physicalSize(ranges)};
}

function exact(range: Range, bytes: Buffer) {
  return bytes.length === range.end - range.begin && sha(bytes) === range.digest;
}

export async function settle(snapshot: Snapshot, input: unknown, read: Reader) {
  const inquiry = request(input);
  const workshop = new Workshop(snapshot,inquiry.through);
  const reviewed = inquiry.orders.map(name=>workshop.verify(name));
  const unresolved = reviewed.filter(row=>!row.ready);
  if (unresolved.length) return {done:false as const,reason:"some orders have unfinished phases",unresolved};
  const needed = evidence(snapshot,inquiry);
  if (needed.bytes > inquiry.proofLimit || needed.ranges.length > proofLimit) {
    return {done:false as const,reason:"complete settlement proof does not fit",bytes:needed.bytes};
  }
  const proof: Receipt["proof"] = [];
  for (const range of needed.ranges) {
    const bytes = await read(range);
    if (bytes === null || !exact(range,bytes)) {
      return {done:false as const,reason:"settlement source bytes could not be recovered",missing:range};
    }
    proof.push({range,bytes:bytes.toString("base64")});
  }
  const body: Receipt = {format:"MILL-PROOF-1",request:inquiry,results:reviewed.map(result),proof,size:needed.bytes};
  const sealed = {...body,digest:sha(Buffer.from(JSON.stringify(body)))};
  assertSettlement(sealed);
  return {done:true as const, receipt:sealed};
}

function decode(bytes: unknown, range: Range) {
  const expected = range.end - range.begin;
  if (typeof bytes !== "string" || bytes.length !== Math.ceil(expected / 3) * 4) throw new TypeError("evidence has an invalid length");
  const value = Buffer.from(bytes,"base64");
  if (!exact(range,value) || value.toString("base64") !== bytes) throw new RangeError("receipt evidence differs from its checksum");
  return {record:readRecord(value),range};
}

export function assertSettlement(raw: unknown) {
  const value = shape(raw,["format","request","results","proof","size","digest"]);
  if (value.format !== "MILL-PROOF-1" || !Array.isArray(value.proof) || !value.proof.length || value.proof.length > proofLimit) {
    throw new TypeError("invalid settlement receipt");
  }
  const inquiry = request(value.request);
  const size = integer(value.size,1,inquiry.proofLimit,"actual receipt bytes");
  const rows: Snapshot["rows"] = [];
  const ranges: Range[] = [];
  const proof: Receipt["proof"] = [];
  const wanted = new Set(inquiry.orders);
  let accounted = 0;
  for (const item of value.proof) {
    const fields = shape(item,["range","bytes"]);
    const range = readRange(fields.range);
    accounted += range.end-range.begin;
    if (accounted > size) throw new RangeError("receipt exceeds its stated evidence bytes");
    const row = decode(fields.bytes,range);
    if (row.record.at > inquiry.through || !wanted.has(row.record.kind==="order" ? row.record.id : row.record.order)) {
      throw new RangeError("receipt includes unrelated or later material");
    }
    rows.push(row);
    ranges.push(range);
    proof.push({range,bytes:fields.bytes as string});
  }
  if (accounted !== size || JSON.stringify(normalizeRanges(ranges)) !== JSON.stringify(ranges)) {
    throw new RangeError("receipt contains extra, missing or unordered evidence");
  }
  const store = new Workshop({rows},inquiry.through);
  const results = inquiry.orders.map(id=>result(store.verify(id)));
  if (JSON.stringify(results) !== JSON.stringify(value.results)) throw new RangeError("receipt results do not match the accepted work");
  const body = {format:value.format,request:inquiry,results,proof,size};
  if (value.digest !== sha(Buffer.from(JSON.stringify(body)))) throw new RangeError("settlement digest differs");
  return {request:inquiry,results,ranges,bytes:size};
}

export async function verifyMaterial(raw: unknown, read: Reader) {
  const result = assertSettlement(raw);
  const missing = [];
  for (const range of result.ranges) {
    const bytes = await read(range);
    if (!bytes || !exact(range,bytes)) missing.push(range);
  }
  return {results:result.results,bytes:result.bytes,sourceStillPresent:missing.length===0,missing};
}
