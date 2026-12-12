import test from "node:test";
import assert from "node:assert/strict";
import { Workshop } from "../src/production/decisions.js";
import { loadVolumes } from "../src/volume/files.js";
import { compareWork, propagation, workRoute } from "../src/production/work-map.js";
import { locationSummary, orderTimeline, shiftBoard } from "../src/production/shift-board.js";
import { absentVolume, deadlines, holdReasons } from "../src/production/variance.js";
import { commitNext } from "../src/production/commitments.js";
import { complete, inspected, order, volume, work } from "../examples/fixture.js";

function snapshot(rows:unknown[]) {
  return loadVolumes([volume("DAY",2,rows)]);
}

test("all three stages carry the correct usage and release times", () => {
  const state=snapshot(complete("A"));
  const current=new Workshop(state,35).verify("A");
  assert.equal(current.ready,true);
  assert.deepEqual(current.phases.map(row=>row.accepted),[30,30,30]);
  assert.equal(current.proof.length,7);
  assert.deepEqual(current.work.map(row=>row.releasedAt),[15,23,35]);
  const before=new Workshop(state,34).verify("A");
  assert.equal(before.ready,false);
  assert.deepEqual(before.phases.map(row=>row.accepted),[30,30,0]);
});

test("duplicate work is not counted twice and incompatible independent copies are held", () => {
  const base=complete("A");
  const replay=snapshot([...base,base[1]]);
  assert.equal(new Workshop(replay,35).verify("A").phases[0].accepted,30);
  if (base[1].kind!=="work") throw Error("first item is not work");
  const conflicting=snapshot([...base,{...base[1],count:29}]);
  const result=new Workshop(conflicting,35).verify("A");
  assert.equal(result.ready,false);
  assert.deepEqual(result.phases.map(row=>row.accepted),[0,0,0]);
  assert.ok(result.findings.some(row=>row.cause==="work identifier is disputed" && row.evidence.length===2));
});

test("unreleased or consumed upstream work cannot certify a line's downstream jobs", () => {
  const cut=work("CUT","A","cut",12,30,null);
  const first=work("S1","A","stitch",17,20,"CUT");
  const second=work("S2","A","stitch",18,15,"CUT");
  const early=work("RUSH","A","stitch",12,10,"CUT");
  const items=[order("A",50),cut,inspected(cut),first,inspected(first),second,inspected(second),early,inspected(early)];
  const report=new Workshop(snapshot(items),35).verify("A");
  assert.deepEqual(report.phases.map(row=>row.accepted),[30,20,0]);
  assert.ok(report.findings.some(row=>row.id==="S2" && /already assigned/.test(row.cause)));
  assert.ok(report.findings.some(row=>row.id==="RUSH" && /not released/.test(row.cause)));
});

test("time-specific withdrawal removes dependent approvals and appears in the work graph", () => {
  const content=[...complete("A"),{kind:"retraction",id:"REVOKE",order:"A",
    at:48,inspection:"I-A-CUT",reason:"初检材料复核"}];
  const state=snapshot(content);
  const past=propagation(state,"A","A-CUT",47);
  assert.ok(past.available);
  assert.equal(past.affected.length,2);
  assert.deepEqual(past.byPhase.map(row=>row.potentiallyAffected),[30,30,30]);
  const current=propagation(state,"A","A-CUT",48);
  assert.equal(current.available,false);
  const history=compareWork(state,"A",47,48);
  assert.equal(history.formerlyReleased,true);
  assert.equal(history.currentlyReleased,false);
  assert.equal(history.comparison.length,3);
  assert.deepEqual(workRoute(state,"A",47).nodes.map(row=>row.available),[0,0,30]);
});

test("physical and business evidence stay separate when a work order is disputed", () => {
  const source=snapshot([order("A"),order("A",30,"WEST"),...complete("B")]);
  const result=new Workshop(source,45).verify("A");
  assert.equal(result.line,null);
  assert.equal(result.ready,false);
  assert.equal(result.findings[0].evidence.length,2);
  const day=shiftBoard(source,45,55,20);
  assert.equal(day.independentIssues.length,1);
  assert.equal(day.lines[0].ready,1);
  assert.equal(day.lines[0].line,"EAST");
});

test("inspect whichever time-specific evidence was present, keeping late quality exceptions", () => {
  const cutting=work("CUT","A","cut",14,30,null);
  const group=snapshot([order("A"),cutting,inspected(cutting,30,15),
    {...inspected(cutting,18,15),id:"I-SECOND"},
    {...inspected(cutting,22,24),id:"I-THIRD"}]);
  const early=new Workshop(group,15).verify("A");
  assert.match(early.findings[0].cause,/simultaneous inspections disagree/);
  const detail=holdReasons(group,"A",15,10).issues;
  assert.equal(detail[0].ranges.length,2);
  const late=new Workshop(group,24).verify("A");
  assert.equal(late.phases[0].accepted,22);
  assert.equal(late.findings.length,0);
  assert.equal(late.ready,false);
});

test("independent orders scoped to due date and line do not corrupt the next-work queue", () => {
  const state=snapshot([order("A"),{...order("B",25,"WEST"),due:45},...complete("C")]);
  const available=[{location:"CUT-1",phase:"cut" as const,available:35}];
  const list=commitNext(state,39,51,available,10);
  assert.equal(list.commitments.length,1);
  assert.deepEqual(list.commitments[0].assignedOrders.map(row=>[row.order,row.assigned]),[["B",25],["A",10]]);
  assert.equal(list.waiting[0].order,"A");
  assert.equal(list.commitments[0].remaining,0);
  assert.equal(available[0].available,35);
  assert.throws(()=>commitNext(state,39,51,[...available,...available],10),/repeats/);
});

test("cold source removal treats unrelated lines and historical records independently", () => {
  const clip=complete("A");
  const files=[volume("CUT",1,clip.slice(0,3)),volume("FINISH",2,clip.slice(3)),volume("OTHER",1,complete("B"))];
  const source=loadVolumes(files);
  const absent=absentVolume(source,"FINISH",40,10);
  assert.ok(absent.known);
  assert.deepEqual(absent.changes.map(row=>[row.order,row.formerlyReady,row.currentReady]),[["A",true,false]]);
  assert.deepEqual(absent.changes[0].shifts.map(item=>item.phase),["stitch","shape"]);
  assert.equal(absentVolume(source,"UNKNOWN",40,10).known,false);
  assert.equal(new Workshop(source,40).verify("B").ready,true);
});

test("timeline, workstation view and deadlines agree on the observable release boundary", () => {
  const source=snapshot([...complete("A"),{...order("B",12,"WEST"),due:29}]);
  const time=orderTimeline(source,"A",30,40);
  assert.deepEqual(time.records.map(row=>[row.from,row.to,row.ready]),[[30,34,false],[34,35,false],[35,40,true]]);
  const location=locationSummary(source,"SHAPE-2",35,10);
  assert.equal(location.work[0].order,"A");
  assert.equal(location.totals[2].pieces,30);
  const due=deadlines(source,35,50,10);
  assert.deepEqual(due.completed.map(row=>row.order),["A"]);
  assert.equal(due.atRisk[0].late,true);
  assert.equal(due.atRisk[0].waiting,12);
  assert.equal(due.atRisk[0].constriction,"cut");
});

test("quality notices for an independent abandoned work identifier do not override released jobs", () => {
  const source=snapshot([...complete("A"),{kind:"inspection",id:"INVALID-LINK",order:"A",
    phase:"cut",at:24,work:"UNKNOWN",accepted:18,inspector:"CHECKER"}]);
  const result=new Workshop(source,39).verify("A");
  assert.equal(result.ready,true);
  assert.equal(result.phases[2].accepted,30);
  assert.equal(result.findings.length,1);
  assert.equal(result.findings[0].id,"UNKNOWN");
  assert.match(result.findings[0].cause,/unidentified/);
  const reasons=holdReasons(source,"A",39,10);
  assert.equal(reasons.issues[0].physical,result.findings[0].evidence[0].end-result.findings[0].evidence[0].begin);
});

test("out of order source manifests cannot vary receipt release time", () => {
  const jobs=complete("A");
  const latest=volume("LAST",2,jobs.slice(5));
  const earliest=volume("FIRST",1,jobs.slice(0,3));
  const middle=volume("MIDDLE",2,jobs.slice(3,5));
  const at=40;
  const a=new Workshop(loadVolumes([latest,earliest,middle]),at).verify("A");
  const b=new Workshop(loadVolumes([earliest,middle,latest]),at).verify("A");
  assert.deepEqual(a,b);
  assert.equal(a.ready,true);
  assert.ok(a.proof.some(range=>range.file==="FIRST"));
  assert.ok(a.proof.some(range=>range.file==="LAST"));
  assert.ok(a.proof.some(range=>range.file==="MIDDLE"));
});

test("two already accepted partial lots remain distinct when their downstream allocations split", () => {
  const cut1=work("CUT1","A","cut",12,15,null);
  const cut2=work("CUT2","A","cut",13,15,null);
  const a=work("S1","A","stitch",18,12,"CUT1");
  const b=work("S2","A","stitch",19,10,"CUT2");
  const c=work("S3","A","stitch",21,3,"CUT1");
  const input=[order("A"),cut1,cut2,inspected(cut1),inspected(cut2),a,inspected(a),b,inspected(b),c,inspected(c)];
  const route=workRoute(snapshot(input),"A",30);
  assert.equal(route.ready,false);
  assert.deepEqual(route.edges.map(edge=>[edge.original,edge.next,edge.pieces]),[
    ["CUT1","S1",12],["CUT2","S2",10],["CUT1","S3",3],
  ]);
  assert.deepEqual(route.nodes.slice(0,2).map(row=>row.available),[0,5]);
  assert.equal(route.requested,30);
});
