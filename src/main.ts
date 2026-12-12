import { integer, label, readRange, type Edition } from "./volume/framing.js";
import { readBounded, readManifest, readVolumes } from "./volume/files.js";
import { volumeIndex, convertVolume, inspectRanges } from "./volume/index.js";
import { duplicatesBySource } from "./volume/origins.js";
import { Workshop } from "./production/decisions.js";
import { shiftBoard, orderTimeline, locationSummary } from "./production/shift-board.js";
import { workRoute, propagation, compareWork } from "./production/work-map.js";
import { deadlines, absentVolume, holdReasons } from "./production/variance.js";
import { settle, verifyMaterial } from "./dispatch/settlement.js";
import { distribute } from "./dispatch/plan.js";
import { openReceipt, saveReceipt } from "./dispatch/archive.js";
import { prepareWorkPacket, readWorkPacket } from "./dispatch/work-packet.js";
import { proofInventory, traceRelease } from "./dispatch/verification.js";
import { commitNext } from "./production/commitments.js";
import { phases } from "./production/records.js";

function count(value: string, maximum: number, name: string) {
  return integer(/^\d+$/.test(value) ? Number(value) : null,0,maximum,name);
}

function minute(value: string) {
  return count(value,4_000_000_000,"minute");
}

async function input(path: string) {
  const bytes = await readBounded(path,256*1024);
  return JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(bytes)) as unknown;
}

const binary = 2*1024*1024;
async function run([command,file,...arguments_]: string[]) {
  if (!command || !file) throw new TypeError("expected a command and an existing local input");
  if (command==="read-receipt" && !arguments_.length) return (await openReceipt(file)).verified;
  if (command==="list-receipts" && arguments_.length>=1 && arguments_.length<=34) {
    const receipts = await Promise.all([file,...arguments_].map(openReceipt));
    return proofInventory(receipts.map(item=>item.source),100);
  }
  if (command==="read-work" && !arguments_.length) {
    const bytes=await readBounded(file,4*1024*1024);
    return readWorkPacket(JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(bytes)));
  }
  const {snapshot,read} = await readVolumes(await readManifest(file));
  const [one,two,three,four] = arguments_;
  switch(command) {
    case "catalog":
      if (arguments_.length===1) return volumeIndex(snapshot,count(one,400,"shown issues"));
      break;
    case "duplicate":
      if (arguments_.length===2) return duplicatesBySource(snapshot,one,2,count(two,300,"shown duplicate groups"));
      break;
    case "convert":
      if (arguments_.length===3) {
        const edition = integer(Number(two),1,2,"volume edition") as Edition;
        const result = await convertVolume(snapshot,one,edition,count(three,8*1024*1024,"volume maximum"),read);
        if (result.written) return {...result,bytes:result.bytes.toString("base64")};
        return result;
      }
      break;
    case "order":
      if (arguments_.length===2) return new Workshop(snapshot,minute(two)).verify(one);
      break;
    case "timeline":
      if (arguments_.length===3) return orderTimeline(snapshot,one,minute(two),minute(three));
      break;
    case "incidents":
      if (arguments_.length===3) return holdReasons(snapshot,one,minute(two),count(three,300,"issues shown"));
      break;
    case "line":
      if (arguments_.length===3) return shiftBoard(snapshot,minute(one),minute(two),count(three,250,"lines shown"));
      break;
    case "deadlines":
      if (arguments_.length===3) return deadlines(snapshot,minute(one),minute(two),count(three,300,"deadlines shown"));
      break;
    case "commit":
      if (arguments_.length===3) {
        const data=await input(one);
        if (!Array.isArray(data)) throw new TypeError("capacity input must be an array");
        const locations=data.map((entry: unknown)=>{
          if (typeof entry!=="object" || !entry || !("phase" in entry) || !("location" in entry) || !("available" in entry)) {
            throw new TypeError("capacity entry is incomplete");
          }
          const phase=phases.find(value=>value===entry.phase);
          if (!phase) throw new RangeError("capacity entry has an unknown work phase");
          return {phase,location:label(entry.location),
            available:integer(entry.available,0,1_000_000,"available capacity")};
        });
        return commitNext(snapshot,minute(two),minute(three),locations,250);
      }
      break;
    case "location":
      if (arguments_.length===3) return locationSummary(snapshot,one,minute(two),count(three,400,"work shown"));
      break;
    case "route":
      if (arguments_.length===2) return workRoute(snapshot,one,minute(two));
      break;
    case "upstream":
      if (arguments_.length===3) return propagation(snapshot,one,two,minute(three));
      break;
    case "compare-route":
      if (arguments_.length===3) return compareWork(snapshot,one,minute(two),minute(three));
      break;
    case "missing-source":
      if (arguments_.length===3) return absentVolume(snapshot,one,minute(two),count(three,250,"orders shown"));
      break;
    case "work-packet":
      if (arguments_.length===3) return prepareWorkPacket(snapshot,one,minute(two),count(three,binary,"work packet allowance"),read);
      break;
    case "trace":
      if (arguments_.length===3) return traceRelease(snapshot,one,minute(two),count(three,binary,"inspection maximum"),read);
      break;
    case "inspect-ranges":
      if (arguments_.length===2) {
        const value = await input(one);
        if (!Array.isArray(value)) throw new TypeError("expected a list of evidence ranges");
        return inspectRanges(value.map(readRange),count(two,binary,"maximum bytes examined"),read);
      }
      break;
    case "dispatch":
      if (arguments_.length===3) return distribute(snapshot,await input(one),minute(two),count(three,3*binary,"dispatch capacity"),read);
      break;
    case "recheck":
      if (arguments_.length===1) return verifyMaterial((await openReceipt(one)).source,read);
      break;
    case "settle":
      if (arguments_.length===3 || arguments_.length===4) {
        const orders = one.split(",").map(label);
        const released = await settle(snapshot,{orders,through:minute(two),proofLimit:count(three,binary,"proof bytes")},read);
        if (released.done && four) return saveReceipt(four,released.receipt);
        return released;
      }
      break;
  }
  throw new TypeError("unknown command or incorrect argument count");
}

try {
  process.stdout.write(JSON.stringify(await run(process.argv.slice(2)))+"\n");
} catch (error) {
  process.stderr.write((error instanceof Error ? error.message : "workshop processing failed")+"\n");
  process.exitCode = 1;
}
