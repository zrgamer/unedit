// End to end on synthetic footage with a known answer (needs ffmpeg). Run: npm test
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { makeSynth } from "./synth.mjs";
import { analyze, rawAt, renderBefore, toEDL, toXML, probe } from "../src/index.mjs";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "unedit-test-"));
process.on("exit", () => fs.rmSync(dir, { recursive: true, force: true }));

/** Share of the final's time (sampled every 1/30 s) where unedit names the right source and source time (±tol s). */
function accuracy(a, truth, tol = 0.1) {
  let ok = 0, n = 0;
  for (let t = 0.02; t < truth.pieces.at(-1).finalEnd; t += 1 / 30) {
    const p = truth.pieces.find((x) => t >= x.finalStart && t < x.finalEnd);
    const c = a.cuts.find((x) => t >= x.finalStart && t < x.finalEnd);
    if (!p || !c) continue;
    n++;
    if (p.vo) { if (c.voiceOver) ok++; continue; }
    if (c.voiceOver || c.rawFile === null || path.basename(c.rawFile) !== p.rawFile) continue;
    const want = p.from + (t - p.finalStart) * truth.speed;
    if (Math.abs(rawAt(c, t) - want) <= tol) ok++;
  }
  return ok / n;
}

test("recovers a cut with punch-ins, a vertical crop, jump cuts, a grade, music and voice-over", { timeout: 600_000 }, async () => {
  const { final, raws, truth } = await makeSynth(dir);
  const a = await analyze({ final, raws });
  assert.ok(a.cuts.every((c) => c.speed === 1), "no speed change reported on a normal-speed final");
  const acc = accuracy(a, truth);
  assert.ok(acc >= 0.95, `source + timing right on ${(acc * 100).toFixed(1)}% of the final`);

  // every picture cut of the edit found to the frame
  const cuts = a.cuts.map((c) => c.finalStart);
  for (const p of truth.pieces.slice(1)) {
    const jump = truth.pieces.indexOf(p) === 3; // same framing either side: only the sound tells where it is
    assert.ok(cuts.some((t) => Math.abs(t - p.finalStart) <= (jump ? 0.15 : 0.04)), `cut at ${p.finalStart}s found (got ${cuts.join(", ")})`);
  }

  // framing: the crop window of each piece within 3% of the raw height
  for (const p of truth.pieces.filter((x) => !x.vo)) {
    const mid = (p.finalStart + p.finalEnd) / 2;
    const c = a.cuts.find((x) => mid >= x.finalStart && mid < x.finalEnd);
    assert.ok(c.window, `piece at ${mid}s has a crop window`);
    for (const k of ["x", "y", "w", "h"]) assert.ok(Math.abs(c.window[k] - p.window[k]) <= 0.03 * 720, `piece at ${mid}s: ${k} ${c.window[k]} vs ${p.window[k]}`);
  }

  // the voice-over piece is reported as voice-over, not as some random take
  const vo = truth.pieces.find((x) => x.vo);
  const voMid = (vo.finalStart + vo.finalEnd) / 2;
  assert.ok(a.cuts.find((x) => voMid >= x.finalStart && voMid < x.finalEnd).voiceOver, "voice-over detected");

  // exports
  const edl = toEDL(a);
  assert.match(edl, /^001  RAW001   V     C        00:00:04:00 00:00:08:00 00:00:00:00 00:00:04:00/m);
  assert.match(toXML(a), /<xmeml version="4">/);

  // the rebuilt BEFORE has the final's length and size
  const out = path.join(dir, "before.mp4");
  await renderBefore(a, out, { gpu: "off" });
  const b = probe(out);
  assert.equal(b.width, a.final.width);
  assert.equal(b.height, a.final.height);
  assert.ok(Math.abs(b.duration - a.final.duration) < 0.1, `before is ${b.duration}s, final ${a.final.duration}s`);
});

test("finds the speed when the whole final was sped up (1.08x)", { timeout: 600_000 }, async () => {
  const { final, raws, truth } = await makeSynth(dir, { speed: 1.08 });
  const logs = [];
  const a = await analyze({ final, raws, log: (m) => logs.push(m) });
  const speeds = a.cuts.filter((c) => !c.voiceOver).map((c) => c.speed);
  assert.ok(speeds.every((s) => Math.abs(s - 1.08) <= 0.02), `speed found: ${[...new Set(speeds)].join(", ")} | ${logs.filter((m) => /speed|plays/.test(m)).join(" | ")}`);
  const acc = accuracy(a, truth, 0.15);
  assert.ok(acc >= 0.85, `source + timing right on ${(acc * 100).toFixed(1)}% of the final (speed ${speeds[0]})`);
});
