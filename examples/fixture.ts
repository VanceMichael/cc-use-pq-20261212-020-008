import { makeVolume, sha, type Edition, type Range } from "../src/volume/framing.js";
import type { Input } from "../src/volume/files.js";
import type { Inspection, Order, Phase, RecordItem, Work } from "../src/production/records.js";

export function order(id:string,count=30,line="EAST"): Order {
  return {kind:"order",id,line,count,at:10,due:50,material:"COTTON",locations:{cut:"CUT-1",stitch:"STITCH-1",shape:"SHAPE-2"}};
}

export function work(id:string,order:string,phase:Phase,at:number,count:number,upstream:string|null):Work {
  const location={cut:"CUT-1",stitch:"STITCH-1",shape:"SHAPE-2"}[phase];
  return {kind:"work",id,order,phase,at,count,location,material:"COTTON",upstream};
}

export function inspected(job:Work, accepted=job.count, at=job.at+1): Inspection {
  return {kind:"inspection",id:"I-"+job.id,order:job.order,phase:job.phase,at,work:job.id,accepted,inspector:"WITNESS"};
}

export function volume(file:string,edition:Edition,rows:unknown[]):Input {
  const encoded=rows.map(row=>Buffer.from(JSON.stringify(row)));
  return {file,bytes:makeVolume(edition,encoded)};
}

export function complete(id:string,count=30):RecordItem[] {
  const first=work(id+"-CUT",id,"cut",14,count,null);
  const middle=work(id+"-STITCH",id,"stitch",22,count,first.id);
  const last=work(id+"-SHAPE",id,"shape",34,count,middle.id);
  return [order(id,count),first,inspected(first),middle,inspected(middle),last,inspected(last)];
}

export function evidence(files:Input[]) {
  const data=new Map(files.map(item=>[item.file,item.bytes]));
  return async (range:Range)=>{
    const bytes=data.get(range.file)?.subarray(range.begin,range.end);
    return bytes && sha(bytes)===range.digest ? bytes : null;
  };
}
