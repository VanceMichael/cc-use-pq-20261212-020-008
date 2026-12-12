import assert from "node:assert/strict";
import { mkdtemp,rm,writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { readManifest,readVolumes } from "../src/volume/files.js";
import { Workshop } from "../src/production/decisions.js";
import { workRoute } from "../src/production/work-map.js";
import { assertSettlement,settle } from "../src/dispatch/settlement.js";
import { openReceipt,saveReceipt } from "../src/dispatch/archive.js";
import { complete,volume } from "./fixture.js";

const work=await mkdtemp(join(tmpdir(),"mill-acceptance-"));
try {
  const ordinary=volume("LEGACY",1,complete("NORTH"));
  const affected=volume("MODERN",2,complete("SOUTH"));
  const a=join(work,"legacy.bin"), b=join(work,"current.bin");
  await writeFile(a,ordinary.bytes);
  await writeFile(b,affected.bytes.subarray(0,-5));
  const manifest=join(work,"manifest.json");
  await writeFile(manifest,JSON.stringify([{file:ordinary.file,path:a},{file:affected.file,path:b}]));
  const sources=await readVolumes(await readManifest(manifest));
  assert.equal(sources.snapshot.notices.length,1);
  assert.equal(sources.snapshot.notices[0].file,"MODERN");
  const workshop=new Workshop(sources.snapshot,42);
  assert.deepEqual(workshop.verify("NORTH").phases.map(row=>row.accepted),[30,30,30]);
  assert.deepEqual(workshop.verify("SOUTH").phases.map(row=>row.accepted),[30,30,0]);
  assert.equal(workRoute(sources.snapshot,"NORTH",42).edges.length,2);
  const past=await settle(sources.snapshot,{orders:["NORTH"],through:42,proofLimit:4096},sources.read);
  assert.ok(past.done);
  const path=join(work,"committed-receipt.json");
  await saveReceipt(path,past.receipt);
  const checked=await openReceipt(path);
  assert.equal(checked.verified.results[0].delivered,30);
  const dual=await settle(sources.snapshot,{orders:["NORTH","SOUTH"],through:42,proofLimit:4096},sources.read);
  assert.equal(dual.done,false);
  await writeFile(b,affected.bytes);
  const restored=await readVolumes(await readManifest(manifest));
  const completeRelease=await settle(restored.snapshot,{orders:["NORTH","SOUTH"],through:45,proofLimit:4096},restored.read);
  assert.ok(completeRelease.done);
  const result=assertSettlement(completeRelease.receipt);
  assert.deepEqual(result.results.map(row=>row.order),["NORTH","SOUTH"]);
  const last=await settle(restored.snapshot,{orders:["NORTH","SOUTH"],through:45,proofLimit:result.bytes-1},restored.read);
  assert.equal(last.done,false);
  console.log(JSON.stringify({prior:sources.snapshot.notices,oldOrders:checked.verified.results,
    final:result.results,materialBytes:result.bytes}));
} finally {
  await rm(work,{recursive:true,force:true});
}
