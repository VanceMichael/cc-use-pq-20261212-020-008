import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sha } from "../src/volume/framing.js";
import { loadVolumes } from "../src/volume/files.js";
import { assertSettlement, settle, verifyMaterial } from "../src/dispatch/settlement.js";
import { compareRelease, distribute, findDispatch } from "../src/dispatch/plan.js";
import { openReceipt, saveReceipt } from "../src/dispatch/archive.js";
import { proofInventory, traceRelease } from "../src/dispatch/verification.js";
import { compareWorkPackets, prepareWorkPacket, readWorkPacket } from "../src/dispatch/work-packet.js";
import { complete, evidence, order, volume } from "../examples/fixture.js";

const pathFor=(id:string)=>[{file:"DAY",bytes:volume("DAY",2,complete(id)).bytes}];
const request={orders:["A"],through:40,proofLimit:16384};

test("complete settlement replays the released quantity and exact source range", async () => {
  const files=pathFor("A");
  const issued=await settle(loadVolumes(files),request,evidence(files));
  assert.ok(issued.done);
  const verified=assertSettlement(issued.receipt);
  assert.deepEqual(verified.results,[{order:"A",line:"EAST",requested:30,delivered:30,due:50}]);
  assert.equal(verified.ranges.length,7);
  assert.equal(verified.bytes,verified.ranges.reduce((n,row)=>n+row.end-row.begin,0));
  assert.equal((await verifyMaterial(issued.receipt,evidence(files))).sourceStillPresent,true);
});

test("proof capacity compares actual body sizes and never issues a partial settlement", async () => {
  const files=pathFor("A");
  const current=loadVolumes(files);
  const issued=await settle(current,request,evidence(files));
  assert.ok(issued.done);
  const exact=await settle(current,{...request,proofLimit:issued.receipt.size},evidence(files));
  assert.ok(exact.done);
  assert.equal(exact.receipt.size,issued.receipt.size);
  const short=await settle(current,{...request,proofLimit:issued.receipt.size-1},evidence(files));
  assert.ok(!short.done);
  assert.match(short.reason,/proof does not fit/);
  assert.equal(short.bytes,issued.receipt.size);
});

test("historical independent verification survives missing disk material", async () => {
  const files=pathFor("A");
  const current=loadVolumes(files);
  const issued=await settle(current,request,evidence(files));
  assert.ok(issued.done);
  const verified=await verifyMaterial(issued.receipt,async()=>null);
  assert.equal(verified.sourceStillPresent,false);
  assert.equal(verified.missing.length,7);
  assert.equal(verified.results[0].delivered,30);
  assert.equal((await settle(current,request,async()=>null)).done,false);
});

test("late withdrawals cannot be hidden by altering receipt cutoff or evidence", async () => {
  const source=volume("LATE",2,[...complete("A"),
    {kind:"retraction",id:"LATE-NOTICE",order:"A",at:45,inspection:"I-A-STITCH",reason:"修正车间检查误读"}]);
  const current=loadVolumes([source]);
  const old=await settle(current,request,evidence([source]));
  assert.ok(old.done);
  const check=await compareRelease(old.receipt,current,47,16384,evidence([source]));
  assert.equal(check.nowReleased,false);
  assert.equal(check.priorVerified,true);
  const fields={...old.receipt,proof:[...old.receipt.proof].reverse()};
  assert.throws(()=>assertSettlement(fields),/unordered/);
  const forged={...old.receipt,results:[{...old.receipt.results[0],delivered:88}]};
  assert.throws(()=>assertSettlement(forged),/do not match/);
  const poisoned={...old.receipt,proof:[{...old.receipt.proof[0],bytes:"AA=="} ,...old.receipt.proof.slice(1)]};
  assert.throws(()=>assertSettlement(poisoned),/length|checksum/);
});

test("dispatch can give one legitimate desk a complete shipment while another waits", async () => {
  const inputs=[volume("DAY",1,[...complete("A"),...complete("B")])];
  const current=loadVolumes(inputs);
  const a=await settle(current,request,evidence(inputs));
  assert.ok(a.done);
  const requests=[{desk:"FIRST",orders:["A"],allowance:8000},{desk:"SECOND",orders:["B"],allowance:8000}];
  const decision=await distribute(current,requests,40,a.receipt.size,evidence(inputs));
  assert.equal(decision.used,a.receipt.size);
  assert.equal(decision.deliveries.length,1);
  assert.equal(decision.waiting[0].desk,"SECOND");
  assert.equal(findDispatch(decision,"FIRST").received,true);
  assert.equal(findDispatch(decision,"SECOND").received,false);
  assert.throws(()=>findDispatch({...decision,used:0},"FIRST"),/digest/);
});

test("receipt persistence is independent and refuses to replace a previous signed output", async () => {
  const dir=await mkdtemp(join(tmpdir(),"mill-settle-"));
  try {
    const path=join(dir,"receipt.json");
    const files=pathFor("A");
    const issued=await settle(loadVolumes(files),request,evidence(files));
    assert.ok(issued.done);
    const saved=await saveReceipt(path,issued.receipt);
    assert.ok(saved.serializedBytes>saved.physicalBytes);
    assert.deepEqual(saved.orders,["A"]);
    assert.equal((await openReceipt(path)).verified.bytes,issued.receipt.size);
    await assert.rejects(saveReceipt(path,issued.receipt),{code:"EEXIST"});
    assert.deepEqual(await readdir(dir),["receipt.json"]);
    await writeFile(path,JSON.stringify({...issued.receipt,digest:"invalid"}));
    await assert.rejects(openReceipt(path),/digest/);
  } finally {
    await rm(dir,{recursive:true,force:true});
  }
});

test("proof inventory counts repeated physical assignments once for archive comparison", async () => {
  const files=pathFor("A");
  const state=loadVolumes(files);
  const early=await settle(state,request,evidence(files));
  const later=await settle(state,{...request,through:41},evidence(files));
  assert.ok(early.done && later.done);
  const index=proofInventory([early.receipt,later.receipt],2);
  assert.equal(index.receipts.length,2);
  assert.equal(index.uniqueBytes,early.receipt.size);
  assert.equal(index.originalBytes,2*early.receipt.size);
  assert.equal(index.volumes[0].receiptCount,2);
  assert.equal(index.volumes[0].omitted,5);
});

test("work packet may confirm a real unfinished state while retaining deadlines and history", async () => {
  const files=[volume("ORDERS",2,[order("A"),...complete("B")])];
  const state=loadVolumes(files);
  const pending=await prepareWorkPacket(state,"A",30,18000,evidence(files));
  assert.ok(pending.completed);
  const result=readWorkPacket(pending.packet);
  assert.equal(result.work.ready,false);
  assert.equal(result.work.requested,30);
  assert.equal(result.work.steps[2].remaining,30);
  const after=await prepareWorkPacket(state,"A",35,18000,evidence(files));
  assert.ok(after.completed);
  const archive=compareWorkPackets([after.packet,pending.packet]);
  assert.deepEqual(archive.orders.map(row=>[row.order,row.versions,row.earliest,row.latest]),[["A",2,30,35]]);
  const cap=await prepareWorkPacket(state,"A",35,pending.packet.bytes-1,evidence(files));
  assert.equal(cap.completed,false);
  const {digest:_digest,...body}=pending.packet;
  const replacement={...body,order:"B"};
  const disguised={...replacement,digest:sha(Buffer.from(JSON.stringify(replacement)))};
  assert.throws(()=>readWorkPacket(disguised),/unrelated/);
});

test("verified partial stage has distinct proof availability and operational release", async () => {
  const files=[volume("DAY",2,complete("A"))];
  const state=loadVolumes(files);
  const completeTrace=await traceRelease(state,"A",40,18000,evidence(files));
  assert.equal(completeTrace.ready,true);
  assert.equal(completeTrace.verified,true);
  const short=await traceRelease(state,"A",40,completeTrace.total-1,evidence(files));
  assert.equal(short.ready,true);
  assert.equal(short.verified,false);
  assert.ok(short.missing.some(row=>/allowance/.test(row.cause)));
  const open=await traceRelease(state,"A",20,18000,evidence(files));
  assert.equal(open.ready,false);
  assert.equal(open.verified,true);
  assert.deepEqual(open.phases.map(row=>row.accepted),[30,0,0]);
});

test("an earlier cutoff prevents dispatch from silently using a later signed inspection", async () => {
  const files=pathFor("A");
  const state=loadVolumes(files);
  const read=evidence(files);
  const target=[{desk:"FIRST",orders:["A"],allowance:8192}];
  const first=await distribute(state,target,34,8192,read);
  const next=await distribute(state,target,35,8192,read);
  assert.equal(first.deliveries.length,0);
  assert.match(first.waiting[0].reason,/unfinished/);
  const final=findDispatch(next,"FIRST");
  assert.ok(final.received);
  assert.equal(final.results[0].delivered,30);
  assert.equal(final.request.through,35);
});
