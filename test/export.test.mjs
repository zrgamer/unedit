// Fast unit tests (no ffmpeg needed).
import { test } from "node:test";
import assert from "node:assert/strict";
import { timecode, toEDL, toXML } from "../src/export.mjs";
import { buildCutList } from "../src/match.mjs";

const fake = {
  final: { file: "/work/final.mp4", width: 1080, height: 1920, duration: 6, fps: 30, fpsFrac: [30, 1] },
  raws: [{ file: "/work/A001.mov", width: 3840, height: 2160, duration: 120, hasAudio: true }],
  fps: 30,
  cuts: [
    { finalStart: 0, finalEnd: 2, raw: 0, rawFile: "/work/A001.mov", rawStart: 10, speed: 1, confidence: 0.9, window: { x: 1000, y: 0, w: 1215, h: 2160 }, zoom: 1, voiceOver: false, cutaway: false },
    { finalStart: 2, finalEnd: 4, raw: 0, rawFile: "/work/A001.mov", rawStart: 50, speed: 1.1, confidence: 0.8, window: null, voiceOver: false, cutaway: true },
    { finalStart: 4, finalEnd: 6, raw: null, rawFile: null, rawStart: null, speed: 1, confidence: 0, window: null, voiceOver: true, cutaway: false },
  ],
};

test("timecode", () => {
  assert.equal(timecode(0, 30), "00:00:00:00");
  assert.equal(timecode(30 * 3661 + 7, 30), "01:01:01:07");
  assert.equal(timecode(25, 25), "00:00:01:00");
});

test("EDL: events, speed line, clip names; voice-over is left out", () => {
  const edl = toEDL(fake, "demo");
  assert.match(edl, /^TITLE: demo/);
  assert.match(edl, /001  RAW001   V     C        00:00:10:00 00:00:12:00 00:00:00:00 00:00:02:00/);
  assert.match(edl, /002  RAW001   V     C        00:00:50:00 00:00:52:06 00:00:02:00 00:00:04:00/);
  assert.match(edl, /M2   RAW001   033\.0      00:00:50:00/);
  assert.match(edl, /\* FROM CLIP NAME: A001\.mov/);
  assert.doesNotMatch(edl, /^003/m);
});

test("XML: one clip per sourced piece plus the reference final", () => {
  const xml = toXML(fake, "demo & co");
  assert.match(xml, /<name>demo &amp; co \(unedit\)<\/name>/);
  assert.equal((xml.match(/<clipitem id="clipitem-\d+">/g) || []).length, 2);
  assert.match(xml, /<in>300<\/in><out>360<\/out>/);
});

test("cut list covers the whole final and fills gaps from the neighbouring take", () => {
  const cuts = buildCutList(
    [
      { finalStart: 0, finalEnd: 3, raw: 0, offset: 10, speed: 1, conf: 0.9 },
      { finalStart: 3, finalEnd: 3.5, raw: null, offset: null, speed: 1, conf: 0 },
      { finalStart: 3.5, finalEnd: 6, raw: 0, offset: 40, speed: 1, conf: 0.9 },
    ],
    { finalDur: 6, fps: 30, rawDurs: [100] },
  );
  assert.equal(cuts[0].finalStart, 0);
  assert.equal(cuts.at(-1).finalEnd, 6);
  assert.ok(cuts.every((c) => c.raw === 0));
  assert.equal(cuts[0].rawStart, 10);
});
