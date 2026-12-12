import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileLimit, frameLimit, makeVolume, readRange, readVolume, recordLimit, sha } from "../src/volume/framing.js";
import { loadVolumes, readBounded, readManifest, readVolumes } from "../src/volume/files.js";
import { compareVolumes, convertVolume, inspectRanges, volumeIndex } from "../src/volume/index.js";
import { auditVolumeMovement, duplicatesBySource } from "../src/volume/origins.js";
import { complete, evidence, order, volume } from "../examples/fixture.js";

test("legacy and current media retain the same decoded order with distinct physical ranges", () => {
  const legacy=volume("LEGACY",1,[order("A")]);
  const current=volume("CURRENT",2,[order("A")]);
  const old=loadVolumes([legacy]).rows[0];
  const updated=loadVolumes([current]).rows[0];
  assert.deepEqual(old.record,updated.record);
  assert.equal(old.range.begin,12);
  assert.equal(updated.range.begin,18);
  assert.equal(old.range.digest,updated.range.digest);
  assert.deepEqual(olderSource(current,legacy),["CURRENT","LEGACY"]);

  function olderSource(a:typeof current,b:typeof legacy) {
    return loadVolumes([b,a]).rows.map(row=>row.range.file);
  }
});

test("complete prefix is materialized and an incomplete body reports its own span", () => {
  const source=volume("RUN",2,[order("A"),order("B")]);
  const partial={...source,bytes:source.bytes.subarray(0,-2)};
  const full=loadVolumes([source]);
  const parsed=loadVolumes([partial]);
  assert.equal(parsed.rows.length,1);
  assert.equal(parsed.rows[0].record.id,"A");
  assert.equal(parsed.notices.length,1);
  assert.equal(parsed.notices[0].begin,full.rows[0].range.end);
  assert.equal(parsed.notices[0].end,partial.bytes.length);
  assert.match(parsed.notices[0].cause,/body is incomplete/);
});

test("a checksum mismatch at a known boundary only affects that frame", () => {
  const source=volume("V",2,[order("A"),order("B"),order("C")]);
  const before=loadVolumes([source]);
  const bytes=Buffer.from(source.bytes);
  bytes[before.rows[1].range.begin+1]^=1;
  const seen=loadVolumes([{...source,bytes}]);
  assert.deepEqual(seen.rows.map(row=>row.record.id),["A","C"]);
  assert.equal(seen.notices[0].sequence,2);
  assert.match(seen.notices[0].cause,/checksum/);
  assert.equal(seen.notices[0].end,before.rows[1].range.end);
  assert.equal(seen.rows[1].range.digest,before.rows[2].range.digest);
});

test("unknown frame boundary prevents accidental use of bytes after it", () => {
  const source=volume("V",1,[order("A"),order("B"),order("C")]);
  const full=loadVolumes([source]);
  const altered=Buffer.from(source.bytes);
  altered[full.rows[0].range.end]=0;
  const view=loadVolumes([{...source,bytes:altered}]);
  assert.equal(view.rows.length,1);
  assert.equal(view.notices.length,1);
  assert.match(view.notices[0].cause,/boundary is unknown/);
  assert.equal(view.notices[0].end,altered.length);
});

test("mismatched frame sequence can be diagnosed without losing later frames", () => {
  const source=volume("V",2,[order("A"),order("B"),order("C")]);
  const complete=loadVolumes([source]);
  const changed=Buffer.from(source.bytes);
  changed.writeUInt32LE(7,complete.rows[0].range.end+8);
  const state=loadVolumes([{...source,bytes:changed}]);
  assert.deepEqual(state.rows.map(row=>row.record.id),["A","C"]);
  assert.equal(state.notices[0].sequence,7);
  assert.match(state.notices[0].cause,/sequence/);
});

test("semantic rejection and byte recognition are reported separately", () => {
  const source=volume("V",1,[order("A"),{...order("B"),count:-1},order("C")]);
  const physical=readVolume("V",source.bytes);
  const business=loadVolumes([source]);
  assert.equal(physical.filter(row=>row.type==="record").length,3);
  assert.deepEqual(business.rows.map(row=>row.record.id),["A","C"]);
  assert.equal(business.notices[0].sequence,2);
  assert.match(business.notices[0].cause,/piece count/);
});

test("limits leave safe outcomes for empty and short inputs", () => {
  for (const [data,expected] of [
    [Buffer.alloc(0),/empty/],[Buffer.from("MILL"),/header/],
    [Buffer.from("???"),/edition/],
  ] as const) {
    const raw=readVolume("A",data);
    assert.equal(raw.length,1);
    const issue=raw[0];
    assert.ok(issue.type==="issue");
    assert.match(issue.cause,expected);
  }
  assert.throws(()=>readVolume("A",Buffer.alloc(fileLimit+1)),/volume length/);
  assert.throws(()=>makeVolume(1,[Buffer.alloc(recordLimit+1)]),/frame length/);
  assert.throws(()=>makeVolume(2,Array.from({length:frameLimit+1},()=>Buffer.of(5))),/frame count/);
});

test("range rejects invalid geometry and preserves independently verifiable checksums", () => {
  const bytes=Buffer.from("work");
  const range={file:"V",begin:4,end:8,digest:sha(bytes)};
  assert.deepEqual(readRange(range),range);
  assert.throws(()=>readRange({...range,end:range.begin}),/range end/);
  assert.throws(()=>readRange({...range,digest:"unexpected"}),/checksum/);
  assert.throws(()=>readRange({...range,file:"p/other"}),/workshop reference/);
});

test("filesystem ingestion agrees with in memory catalog and detects overwrites", async () => {
  const temp=await mkdtemp(join(tmpdir(),"mill-volumes-"));
  try {
    const first=volume("CURRENT",2,complete("A"));
    const second=volume("LEGACY",1,complete("B"));
    const paths=[join(temp,"first"),join(temp,"second")];
    const manifest=join(temp,"manifest.json");
    await writeFile(paths[0],first.bytes);
    await writeFile(paths[1],second.bytes);
    const references=[{file:"LEGACY",path:paths[1]},{file:"CURRENT",path:paths[0]}];
    await writeFile(manifest,JSON.stringify(references));
    const disk=await readVolumes(await readManifest(manifest));
    assert.deepEqual(disk.snapshot,loadVolumes([second,first]));
    const range=disk.snapshot.rows[0].range;
    assert.equal((await disk.read(range))?.length,range.end-range.begin);
    await writeFile(paths[0],Buffer.alloc(first.bytes.length));
    assert.equal(await disk.read(range),null);
    assert.equal(await disk.read({...range,file:"OTHER"}),null);
    await assert.rejects(readBounded(paths[1],second.bytes.length-1),/allowed size/);
    await writeFile(manifest,JSON.stringify([references[0],references[0]]));
    await assert.rejects(readManifest(manifest),/repeats/);
  } finally {
    await rm(temp,{recursive:true,force:true});
  }
});

test("converted output retains only validated records, original notices and its own physical limit", async () => {
  const original=volume("MAIN",1,[order("A"),order("B")]);
  const truncated={...original,bytes:original.bytes.subarray(0,-4)};
  const inputs=[truncated];
  const snapshot=loadVolumes(inputs);
  const conversion=await convertVolume(snapshot,"MAIN",2,1800,evidence(inputs));
  assert.ok(conversion.written);
  assert.equal(conversion.retained,1);
  assert.equal(conversion.unresolved.length,1);
  const retry=await convertVolume(snapshot,"MAIN",2,conversion.bytes.length-1,evidence(inputs));
  assert.ok(!retry.written);
  assert.match(retry.reason,/does not fit/);
  assert.deepEqual(loadVolumes([{file:"NEW",bytes:conversion.bytes}]).rows.map(row=>row.record.id),["A"]);
  assert.equal((await convertVolume(snapshot,"MAIN",2,1800,async()=>null)).written,false);
});

test("inspection measures each distinct range and reports omitted vs unavailable", async () => {
  const inputs=[volume("MAIN",2,complete("A"))];
  const snapshot=loadVolumes(inputs);
  const [a,b]=snapshot.rows.map(row=>row.range);
  const request=[b,a,a];
  const allowance=a.end-a.begin;
  const tested=await inspectRanges(request,allowance,evidence(inputs));
  assert.equal(tested.confirmed.length,1);
  assert.equal(tested.missing.length,1);
  assert.match(tested.missing[0].reason,/allowance/);
  const unread=await inspectRanges([a],allowance,async()=>null);
  assert.match(unread.missing[0].reason,/unavailable/);
  assert.equal(unread.examined,allowance);
});

test("same bytes in a moved volume change provenance without losing verified identity", async () => {
  const old=[volume("ORIGIN",1,[order("A"),order("B")])];
  const newFiles=[volume("FRESH",2,[order("A")]),volume("DUP",2,[order("A")])];
  const proposed=loadVolumes(newFiles);
  const result=await auditVolumeMovement(loadVolumes(old),proposed,"ORIGIN",4000,evidence(newFiles));
  assert.equal(result.migrated,1);
  assert.equal(result.resolved[0].after.file,"DUP");
  assert.equal(result.pending.length,1);
  assert.match(result.pending[0].cause,/no matching/);
  assert.equal(duplicatesBySource(proposed,"DUP",2,10).groups,1);
  assert.equal(duplicatesBySource(proposed,"DUP",3,10).groups,0);
});

test("combined report captures both impact and unreadable prefix limits", () => {
  const clean=[volume("MAIN",2,complete("A"))];
  const cut=[{...clean[0],bytes:clean[0].bytes.subarray(0,-5)}];
  const info=compareVolumes(clean,cut,40,20_000);
  assert.equal(info.findings.length,1);
  assert.equal(info.findings[0].wasReady,true);
  assert.equal(info.findings[0].isReady,false);
  assert.equal(info.newIssues.length,1);
  assert.match(info.newIssues[0].cause,/body is incomplete/);
  assert.throws(()=>compareVolumes(clean,cut,40,7),/comparison allowance/);
  const outcome=volumeIndex(loadVolumes(cut),5);
  assert.equal(outcome.files[0].accepted,6);
  assert.equal(outcome.files[0].diagnosed,1);
  assert.ok(outcome.files[0].validThrough<cut[0].bytes.length);
});
