#!/usr/bin/env node
// unedit command line. Run `unedit --help`.
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { analyze, scanFolder } from "../src/analyze.mjs";
import { renderBefore, renderSideBySide } from "../src/render.mjs";
import { toEDL, toXML, toTable } from "../src/export.mjs";

const HELP = `unedit: recover the edit from a finished video and its raw footage.

Usage
  unedit <final> <raw> [more raw files…] [options]
  unedit --dir <folder> [options]        (the final is the video with "final"/"export" in its name)

Options
  -o, --out <folder>    where to write the results (default: ./unedit-<final name>)
      --before          also render before.mp4: the raw footage cut, framed and timed like the final
      --side-by-side    also render side-by-side.mp4: BEFORE | FINAL (implies --before)
      --cpu             encode with x264 only (no GPU encoder)
      --json            print the analysis JSON to stdout instead of the table
  -q, --quiet           no progress messages
  -h, --help            this help
  -v, --version         print the version

Always written to the output folder
  cuts.json   every piece of the final: source file, source time, speed, crop window, confidence, flags
  edit.edl    CMX3600 EDL (Premiere, Resolve, Avid…), pointing at the original raw files
  edit.xml    FCP7 XML sequence (Premiere, Resolve, Final Cut via XML)

Needs ffmpeg and ffprobe on PATH (or UNEDIT_FFMPEG / UNEDIT_FFPROBE).`;

let opts;
try {
  opts = parseArgs({
    allowPositionals: true,
    options: {
      out: { type: "string", short: "o" },
      dir: { type: "string" },
      before: { type: "boolean" },
      "side-by-side": { type: "boolean" },
      cpu: { type: "boolean" },
      json: { type: "boolean" },
      quiet: { type: "boolean", short: "q" },
      help: { type: "boolean", short: "h" },
      version: { type: "boolean", short: "v" },
    },
  });
} catch (e) {
  console.error(e.message + "\n\n" + HELP);
  process.exit(2);
}
const { values: o, positionals } = opts;
if (o.help) { console.log(HELP); process.exit(0); }
if (o.version) {
  const pkg = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  console.log(pkg.version);
  process.exit(0);
}

let final, raws;
if (o.dir) ({ final, raws } = scanFolder(o.dir));
else [final, ...raws] = positionals;
if (!final || !raws?.length) {
  console.error(o.dir ? `No final found in ${o.dir}: put "final" in the edited video's file name.` : HELP);
  process.exit(2);
}
for (const f of [final, ...raws]) if (!fs.existsSync(f)) { console.error(`Not found: ${f}`); process.exit(2); }

const t0 = Date.now();
const log = o.quiet ? () => {} : (m) => console.error(`${((Date.now() - t0) / 1000).toFixed(1).padStart(6)}s  ${m}`);
const out = path.resolve(o.out || `unedit-${path.parse(final).name}`);
fs.mkdirSync(out, { recursive: true });
const gpu = o.cpu ? "off" : "auto";

try {
  const a = await analyze({ final, raws, log });
  fs.writeFileSync(path.join(out, "cuts.json"), JSON.stringify(a, null, 2));
  fs.writeFileSync(path.join(out, "edit.edl"), toEDL(a));
  fs.writeFileSync(path.join(out, "edit.xml"), toXML(a));
  log(`cuts.json, edit.edl, edit.xml → ${out}`);
  if (o.before || o["side-by-side"]) {
    let last = 0;
    const before = await renderBefore(a, path.join(out, "before.mp4"), {
      gpu, log,
      onProgress: (p) => { if (p - last >= 0.2) { last = p; log(`rendering ${Math.round(p * 100)}%`); } },
    });
    if (o["side-by-side"]) await renderSideBySide(a, before, path.join(out, "side-by-side.mp4"), { gpu, log });
  }
  if (o.json) console.log(JSON.stringify(a, null, 2));
  else {
    console.log(toTable(a));
    console.log(`\nMatched ${a.coverage}% of the final · confidence ${a.confidence}% · verdict: ${a.verdict}`);
  }
} catch (e) {
  console.error("unedit: " + e.message);
  process.exit(1);
}
