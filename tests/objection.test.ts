import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { canonical, issue, original as exact, verify } from "../src/review/archive.js";
import { compareIssues } from "../src/review/compare.js";
import { decode, type Objection } from "../src/corpus/records.js";
import { inspect, objectionsView } from "../src/review/report.js";
import { sha } from "../src/stream/sequence.js";
import { cite, fold, original, query, rule, work } from "./sample.js";

function objection(id: string, citeId: string, citeVersion: number, start: number, end: number,
  fields: Record<string,unknown> = {}) {
  return {kind:"objection",id,version:1,cite:citeId,citeVersion,start,end,...fields};
}

function base() {
  const east=fold("East","Delivery",10,[
    work("A","Sky"),
    work("B","Math"),
    cite("AB","A","B",{evidence:'甲段 "来源" 章'}),
    cite("AB2","A","B",{evidence:"乙段 背景材料"}),
  ]);
  const west=fold("West","Delivery",12,[
    work("C","Sky",{affiliations:["West"]}),
    cite("CA","C","A"),
  ]);
  const files=[original("east",east),original("west",west)];
  const locate=(file: number,id: string)=>{
    const found=files[file].folds[0].entries.find(row=>(row.row as {id:string}).id===id);
    assert.ok(found,"fixture record exists");
    return found.location;
  };
  return {east,west,files,ab:locate(0,"AB"),ab2:locate(0,"AB2"),ca:locate(1,"CA")};
}

test("a directed objection suspends only the intersecting segment and the link still counts once", ()=>{
  const {east,files,ab2}=base();
  const review=fold("East","Review",40,[objection("Obj1","AB2",1,ab2.start,ab2.end)]);
  const all=[...files,original("review",review)];
  const current=inspect(rule,all,{...query,cutoff:45});
  assert.equal(current.summary.linkCount,2);
  const link=current.network.links.find(row=>row.id==="A/B")!;
  assert.equal(link.proof.id,"AB");
  assert.deepEqual(link.mirrors.map(row=>row.id),[]);
  assert.deepEqual(link.suspended.map(row=>row.id),["AB2"]);
  const control=current.network.links.find(row=>row.id==="C/A")!;
  assert.equal(control.proof.id,"CA");
  assert.equal(control.suspended.length,0);
  assert.equal(current.network.excluded.some(row=>row.reason==="evidence_suspended"),false);
  const view=objectionsView(current);
  assert.equal(view.cutoff,45);
  assert.equal(view.objections.length,1);
  const [decision]=view.objections;
  assert.equal(decision.state,"suspended");
  assert.equal(decision.issuer,"East");
  assert.deepEqual(decision.target,ab2);
  assert.equal(sha(east.subarray(ab2.start,ab2.end)),decision.target!.hash);
  const [record]=view.affected;
  assert.equal(record.id,"A/B");
  assert.equal(record.counted,true);
  assert.deepEqual(record.segments.map(row=>[row.cite,row.state]),[["AB","accepted"],["AB2","suspended"]]);
  assert.deepEqual(record.segments[0].role,"proof");
  assert.deepEqual(record.segments[1].objections,["Obj1"]);
  const archive=issue(current,"After");
  assert.equal(archive.body.summary.linkCount,2);
  assert.ok(archive.body.evidence.some(row=>row.id==="AB" && row.type==="cite"));
  assert.ok(!archive.body.evidence.some(row=>row.id==="AB2"));
  assert.ok(archive.body.evidence.some(row=>row.id==="CA"));
});

test("boundary-touching, unlocated and unauthorized objections give reasons and remove nothing", ()=>{
  const {files,ab2}=base();
  const westObjection=fold("West","Objection",40,[objection("ObjWest","AB2",1,ab2.start,ab2.end)]);
  const eastBad=fold("East","Objection",41,[
    objection("ObjTouch","AB2",1,ab2.end,ab2.end+9),
    objection("ObjBefore","AB2",1,ab2.start-4,ab2.start),
    objection("ObjMissing","ZZ",1,0,5),
    objection("ObjVersion","AB2",7,ab2.start,ab2.end),
  ]);
  const stranger=fold("Stranger","Review",42,[objection("ObjS","AB2",1,ab2.start,ab2.end)]);
  const all=[...files,original("westObjection",westObjection),original("eastBad",eastBad),
    original("stranger",stranger)];
  const current=inspect(rule,all,{...query,cutoff:45});
  assert.equal(current.corpus.sources.find(row=>row.source==="stranger")!.state,"unregistered");
  const states=new Map(objectionsView(current).objections.map(row=>[row.id,row.state]));
  assert.equal(states.get("ObjWest"),"unauthorized");
  assert.equal(states.get("ObjTouch"),"outside_range");
  assert.equal(states.get("ObjBefore"),"outside_range");
  assert.equal(states.get("ObjMissing"),"unknown_target");
  assert.equal(states.get("ObjVersion"),"unknown_target");
  assert.equal(states.has("ObjS"),false);
  const link=current.network.links.find(row=>row.id==="A/B")!;
  assert.equal(link.proof.id,"AB");
  assert.deepEqual(link.mirrors.map(row=>row.id),["AB2"]);
  assert.equal(link.suspended.length,0);
  assert.equal(current.summary.linkCount,2);
  assert.equal(current.network.excluded.some(row=>row.reason==="evidence_suspended"),false);
});

test("byte cuts anywhere in the frame suspend, inside quotes, Chinese characters and the final byte", ()=>{
  const {east,files,ab2}=base();
  const frame=east.subarray(ab2.start,ab2.end);
  const han=frame.indexOf(Buffer.from("背"));
  const quote=frame.indexOf(0x22);
  assert.ok(han>0 && quote>0);
  const cuts:[number,number][]=[
    [ab2.start,ab2.start+1],
    [ab2.end-1,ab2.end],
    [ab2.start+han+1,ab2.start+han+2],
    [ab2.start+quote,ab2.start+quote+1],
    [ab2.start,ab2.end],
  ];
  for (const [start,end] of cuts) {
    const review=fold("East","Review",40,[objection("Obj1","AB2",1,start,end)]);
    const current=inspect(rule,[...files,original("review",review)],{...query,cutoff:45});
    assert.equal(objectionsView(current).objections[0].state,"suspended");
    assert.deepEqual(current.network.links.find(row=>row.id==="A/B")!.suspended.map(row=>row.id),["AB2"]);
  }
});

test("lifted and revised objections follow the clock", ()=>{
  const {files,ab2}=base();
  const lifted=fold("East","Review",40,[objection("Obj1","AB2",1,ab2.start,ab2.end,{lift:50})]);
  const filesLifted=[...files,original("review",lifted)];
  const during=inspect(rule,filesLifted,{...query,cutoff:49});
  assert.equal(objectionsView(during).objections[0].state,"suspended");
  const after=inspect(rule,filesLifted,{...query,cutoff:50});
  assert.equal(objectionsView(after).objections[0].state,"lifted");
  assert.deepEqual(after.network.links.find(row=>row.id==="A/B")!.mirrors.map(row=>row.id),["AB2"]);
  assert.equal(after.network.links.find(row=>row.id==="A/B")!.suspended.length,0);
  const v1=fold("East","Review",40,[objection("Obj1","AB2",1,ab2.start,ab2.end)]);
  const v2=fold("East","ReviewLift",48,[{...objection("Obj1","AB2",1,ab2.start,ab2.end,{lift:52}),version:2}]);
  const revised=[...files,original("r1",v1),original("r2",v2)];
  assert.equal(objectionsView(inspect(rule,revised,{...query,cutoff:45})).objections[0].state,"suspended");
  assert.equal(objectionsView(inspect(rule,revised,{...query,cutoff:51})).objections[0].state,"suspended");
  assert.equal(objectionsView(inspect(rule,revised,{...query,cutoff:55})).objections[0].state,"lifted");
});

test("an objection to a superseded version leaves current evidence alone", ()=>{
  const {files,ab2}=base();
  const revise=fold("East","Revise",38,[cite("AB2","A","B",{version:2,evidence:"乙段 修订后"})]);
  const reviseFile=original("revise",revise);
  const review=fold("East","Review",40,[objection("Obj1","AB2",1,ab2.start,ab2.end)]);
  const current=inspect(rule,[...files,reviseFile,original("review",review)],{...query,cutoff:45});
  assert.equal(objectionsView(current).objections[0].state,"superseded");
  const link=current.network.links.find(row=>row.id==="A/B")!;
  assert.deepEqual(link.mirrors.map(row=>row.id),["AB2"]);
  assert.equal(link.suspended.length,0);
  const v2loc=reviseFile.folds[0].entries[0].location;
  const review2=fold("East","Review",40,[objection("Obj2","AB2",2,v2loc.start,v2loc.end)]);
  const current2=inspect(rule,[...files,reviseFile,original("review",review2)],{...query,cutoff:45});
  assert.equal(objectionsView(current2).objections[0].state,"suspended");
  assert.deepEqual(current2.network.links.find(row=>row.id==="A/B")!.suspended.map(row=>row.id),["AB2"]);
});

test("when every segment is suspended the pair stops counting but the control work is issued in full", ()=>{
  const {files,ab,ab2}=base();
  const review=fold("East","Review",40,[
    objection("Obj1","AB",1,ab.start,ab.end),
    objection("Obj2","AB2",1,ab2.start,ab2.end),
  ]);
  const all=[...files,original("review",review)];
  const current=inspect(rule,all,{...query,cutoff:45});
  assert.equal(current.summary.linkCount,1);
  assert.deepEqual(current.network.links.map(row=>row.id),["C/A"]);
  const excluded=current.network.excluded.find(row=>row.reason==="evidence_suspended")!;
  assert.equal(excluded.from,"A");
  assert.equal(excluded.to,"B");
  const view=objectionsView(current);
  const record=view.affected.find(row=>row.id==="A/B")!;
  assert.equal(record.counted,false);
  assert.deepEqual(record.segments.map(row=>[row.cite,row.state]),[["AB","suspended"],["AB2","suspended"]]);
  assert.deepEqual(record.segments.map(row=>row.objections),[["Obj1"],["Obj2"]]);
  const archive=issue(current,"Control");
  assert.equal(archive.body.summary.linkCount,1);
  assert.ok(archive.body.evidence.some(row=>row.id==="CA" && row.type==="cite"));
  assert.ok(archive.body.evidence.some(row=>row.id==="C" && row.type==="work"));
  assert.ok(!archive.body.evidence.some(row=>row.id==="AB" || row.id==="AB2"));
  assert.equal(verify(archive,all).verified,true);
});

test("old issues verify against the segments accepted then and nothing is rewritten", ()=>{
  const {east,west,files,ab2}=base();
  const opening=issue(inspect(rule,files,query),"Opening");
  const openingText=canonical(opening);
  const eastBefore=sha(east);
  const westBefore=sha(west);
  const review=fold("East","Review",40,[objection("Obj1","AB2",1,ab2.start,ab2.end)]);
  const all=[...files,original("review",review)];
  const corrected=issue(inspect(rule,all,{...query,cutoff:45}),"Corrected");
  assert.equal(verify(opening,all).verified,true);
  assert.equal(verify(corrected,all).verified,true);
  assert.equal(canonical(opening),openingText);
  assert.equal(sha(east),eastBefore);
  assert.equal(sha(west),westBefore);
  assert.ok(opening.body.evidence.some(row=>row.id==="AB2" && row.type==="mirror"));
  assert.ok(!corrected.body.evidence.some(row=>row.id==="AB2"));
  const difference=compareIssues(opening,corrected);
  assert.equal(difference.linkDelta,0);
  assert.ok(difference.evidence.lost.some(row=>row.id==="AB2"));
  const proof=exact(opening,all,"AB2");
  assert.equal(proof.length,1);
  assert.deepEqual(proof[0].location,ab2);
});

test("copies of the same original range are not independent evidence", ()=>{
  const {east,files}=base();
  const mirror=original("eastCopy",east);
  const again=fold("East","Again",11,[cite("AB2","A","B",{evidence:"乙段 背景材料"})]);
  const current=inspect(rule,[...files,mirror,original("again",again)],query);
  const link=current.network.links.find(row=>row.id==="A/B")!;
  assert.equal(link.proof.id,"AB");
  assert.deepEqual(link.mirrors.map(row=>row.id),["AB2"]);
  assert.equal(current.corpus.sources.find(row=>row.source==="eastCopy")!.state,"mirror");
  assert.ok(current.corpus.outcomes.some(row=>row.reference==="cite/AB2" && row.state==="duplicate"));
  assert.equal(current.summary.linkCount,2);
});

test("objection records are bounded and well formed", ()=>{
  assert.throws(()=>decode(objection("O","AB2",1,10,10)),/outside the supported range/);
  assert.throws(()=>decode(objection("O","AB2",1,10,9)),/outside the supported range/);
  assert.throws(()=>decode({...objection("O","AB2",1,0,5),lift:"soon"}),/outside the supported range/);
  assert.throws(()=>decode({...objection("O","AB2",1,0,5),extra:1}),/does not recognize/);
  assert.throws(()=>decode({...objection("O","AB2",1,0,5),citeVersion:0}),/outside the supported range/);
  const lifted=decode(objection("O","AB2",1,0,5,{lift:40})) as Objection;
  assert.equal(lifted.lift,40);
  const open=decode(objection("O","AB2",1,0,5)) as Objection;
  assert.equal(open.lift,null);
});

test("cli objections view, issuance and verification keep inputs immutable", async t=>{
  const {east,west,ab2}=base();
  const review=fold("East","Review",40,[objection("Obj1","AB2",1,ab2.start,ab2.end)]);
  const folder=await mkdtemp(join(tmpdir(),"frontier-objection-"));
  t.after(()=>rm(folder,{recursive:true,force:true}));
  const selection=[
    {label:"east",file:"east.jsons",bytes:east},
    {label:"west",file:"west.jsons",bytes:west},
    {label:"review",file:"review.jsons",bytes:review},
  ];
  const policy=join(folder,"policy.json");
  const manifest=join(folder,"sources.json");
  await Promise.all([
    writeFile(policy,JSON.stringify(rule)),
    writeFile(manifest,JSON.stringify({sources:selection.map(({label,file})=>({label,file}))})),
    ...selection.map(row=>writeFile(join(folder,row.file),row.bytes)),
  ]);
  const cli=new URL("../src/cli.js",import.meta.url).pathname;
  const run=(...args:string[])=>JSON.parse(execFileSync(process.execPath,[cli,...args],{encoding:"utf8"}));
  const using=["--manifest",manifest];
  const options=[...using,"--policy",policy,"--first","2020","--last","2024"];
  const before={
    east:sha(await readFile(join(folder,"east.jsons"))),
    west:sha(await readFile(join(folder,"west.jsons"))),
    review:sha(await readFile(join(folder,"review.jsons"))),
  };
  const oldPath=join(folder,"opening.json");
  run("issue",...options,"--cutoff","30","--name","Opening","--out",oldPath);
  const credential=sha(await readFile(oldPath));
  const view=run("objections",...options,"--cutoff","45");
  assert.equal(view.objections.length,1);
  assert.equal(view.objections[0].state,"suspended");
  const record=view.affected.find((row:{id:string})=>row.id==="A/B");
  assert.equal(record.counted,true);
  assert.deepEqual(record.segments.map((row:{state:string})=>row.state),["accepted","suspended"]);
  const newPath=join(folder,"corrected.json");
  run("issue",...options,"--cutoff","45","--name","Corrected","--out",newPath);
  assert.equal(run("verify",...using,"--archive",newPath).verified,true);
  assert.equal(run("verify",...using,"--archive",oldPath).verified,true);
  assert.equal(sha(await readFile(oldPath)),credential);
  assert.equal(sha(await readFile(join(folder,"east.jsons"))),before.east);
  assert.equal(sha(await readFile(join(folder,"west.jsons"))),before.west);
  assert.equal(sha(await readFile(join(folder,"review.jsons"))),before.review);
  const target=view.objections[0].target;
  const raw=await readFile(join(folder,"east.jsons"));
  assert.equal(target.file,"east");
  assert.equal(sha(raw.subarray(target.start,target.end)),target.hash);
});
