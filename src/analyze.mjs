// Analysis: find every piece of the FINAL inside the RAW file(s), by sound first, then by picture.
import fs from "node:fs";
import path from "node:path";
import { decodeAudio, probe, sceneCuts } from "./ffmpeg.mjs";
import { alignCut, checkWindow } from "./align.mjs";
import { features } from "./features.mjs";
import { buildCutList, matchAll } from "./match.mjs";

/** Raw time of final time `t` inside cut `c` (pieces can play faster/slower than the raw when the edit re-timed them). */
export const rawAt = (c, t) => (c.rawStart ?? c.finalStart + c.offset) + (t - c.finalStart) * (c.speed || 1);

export const VIDEO_EXT = [".mp4", ".mov", ".mxf", ".m4v", ".avi", ".mkv", ".mts", ".m2ts", ".mpg", ".mpeg", ".wmv", ".webm"];
export const AUDIO_EXT = [".mp3", ".wav", ".m4a", ".aac", ".flac", ".ogg", ".opus"];
const FINAL_RE = /(final|export|after|master)/i;

/** A piece of the final with no matching sound in the raw, long enough to be real voice-over (not a matching gap). */
export const VO_MIN = 1.0;

/**
 * Find the final and the raw files in a folder: the final is the video with "final" / "export" / "after" /
 * "master" in its name (the newest one if several), everything else with sound or picture is raw.
 */
export function scanFolder(dir) {
  const files = fs
    .readdirSync(dir)
    .filter((f) => [...VIDEO_EXT, ...AUDIO_EXT].includes(path.extname(f).toLowerCase()) && !f.startsWith("."))
    .map((f) => path.resolve(dir, f));
  const isVideo = (f) => VIDEO_EXT.includes(path.extname(f).toLowerCase());
  const finals = files.filter((f) => isVideo(f) && FINAL_RE.test(path.basename(f))).sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
  const final = finals[0] || null;
  const raws = files.filter((f) => f !== final);
  return { final, raws };
}

/**
 * Analyse an edit.
 * @param {object} o
 * @param {string} o.final   the finished, edited video
 * @param {string[]} o.raws  the raw footage it was cut from (video files, and/or sound-only voice-over files)
 * @param {(msg:string)=>void} [o.log]
 * @returns {Promise<object>} analysis: { final, raws, fps, cuts[], coverage, confidence, verdict, ... }
 */
export async function analyze({ final, raws, log = () => {} }) {
  if (!final) throw new Error("No final video given.");
  if (!raws?.length) throw new Error("No raw footage given.");
  const fin = probe(final);
  if (fin.audioOnly) throw new Error("The final has no video stream.");
  if (!fin.hasAudio) throw new Error("The final has no audio: matching needs the sound.");
  const all = raws.map(probe);
  const withAudio = all.filter((r) => r.hasAudio);
  const silent = all.filter((r) => !r.hasAudio);
  if (silent.length) log(`Skipping ${silent.length} raw file(s) without sound: ${silent.map((r) => path.basename(r.file)).join(", ")}`);
  if (!withAudio.length) throw new Error("None of the raw files has audio.");
  if (fin.duration < 3) throw new Error("The final is shorter than 3 seconds.");
  const fps = fin.fps;
  const snap = (t) => Math.round(t * fps) / fps;
  const geo = { finalFile: final, finalW: fin.width, finalH: fin.height };

  log(`Listening to the final and ${withAudio.length} raw file(s)…`);
  const scenesP = sceneCuts(final, 0.3);
  const finalF = features(await decodeAudio(final));
  const rawF = [];
  for (const r of withAudio) rawF.push(features(await decodeAudio(r.file)));
  log("Searching the raw for every piece of the final…");
  const matches = matchAll(finalF, rawF, log);
  // A weak, short audio hit is usually another sentence of the same speaker (or music), not the real take:
  // leave it unmatched instead of reporting a wrong source… unless it simply continues the take next to it
  // (a short jump cut: same raw, a few seconds further on).
  const continues = (m, o) => o && o.raw === m.raw && o.conf >= 0.6 && Math.abs(m.finalStart + m.offset - (o.finalStart + o.offset + (m.finalStart - o.finalStart) * (o.speed || 1))) <= 4;
  const weak = matches.map((m, i) => m.raw !== null && m.conf < 0.6 && m.finalEnd - m.finalStart < 2.5 && !(m.conf >= 0.4 && m.finalEnd - m.finalStart >= 0.25 && (continues(m, matches[i - 1]) || continues(m, matches[i + 1]))));
  matches.forEach((m, i) => { if (weak[i]) { m.raw = null; m.offset = null; m.weak = true; } });
  log("Finding the picture cuts…");
  const scenes = await scenesP;
  const cuts = [];
  // pieces of a few frames left over by snapping at a jump cut go to the piece before them
  for (const c of buildCutList(matches, { finalDur: fin.duration, fps, rawDurs: withAudio.map((r) => r.duration), sceneCuts: scenes })) {
    if (cuts.length && c.finalEnd - c.finalStart < 3.5 / fps) cuts[cuts.length - 1].finalEnd = c.finalEnd;
    else cuts.push(c);
  }
  if (cuts.length > 1 && cuts[0].finalEnd - cuts[0].finalStart < 3.5 / fps) { cuts[1].finalStart = 0; cuts.shift(); }

  // ── framing: where the final's frame sits inside the raw, per cut (punch-ins, reframes, vertical crops) ──
  log("Aligning the framing of every piece…");
  const aligned = new Array(cuts.length).fill(null);
  const todo = cuts.map((c, i) => i).filter((i) => cuts[i].raw !== null && !cuts[i].filled && !withAudio[cuts[i].raw]?.audioOnly && cuts[i].finalEnd - cuts[i].finalStart >= 0.4);
  let next = 0;
  const worker = async () => {
    while (next < todo.length) {
      const i = todo[next++], c = cuts[i], r = withAudio[c.raw];
      const len = c.finalEnd - c.finalStart, mid = c.finalStart + len * 0.5;
      try {
        aligned[i] = await alignCut({ ...geo, rawFile: r.file, rawW: r.width, rawH: r.height, finalTimes: [c.finalStart + len * 0.3, c.finalStart + len * 0.7], rawOffset: rawAt(c, mid) - mid });
      } catch { aligned[i] = null; }
    }
  };
  await Promise.all([worker(), worker()]);
  // filled pieces keep the framing of the shot they roll on from
  for (let i = 0; i < cuts.length; i++) {
    if (aligned[i]?.window) continue;
    const prev = [...Array(i).keys()].reverse().find((j) => aligned[j]?.window && cuts[j].raw === cuts[i].raw);
    if (cuts[i].filled && prev !== undefined) aligned[i] = { ...aligned[prev], inherited: true };
  }
  cuts.forEach((c, i) => (c.align = aligned[i]));
  const nAligned = aligned.filter((a) => a?.window && !a.inherited).length;
  log(`Framing matched on ${nAligned}/${todo.length} piece(s)`);

  // ── cutaways: b-roll laid over the speaker's audio. The sound matches the raw, the picture doesn't. ──
  log("Checking every shot's picture (b-roll over voice)…");
  const shots = [];
  for (const c of cuts) {
    const inner = c.filled || c.raw === null ? [] : scenes.map(snap).filter((t) => t > c.finalStart + 0.25 && t < c.finalEnd - 0.25);
    if (!inner.length) { shots.push(c); continue; }
    let a = c.finalStart;
    for (const t of [...inner, c.finalEnd]) {
      const rs = rawAt(c, a);
      shots.push({ ...c, finalStart: a, finalEnd: t, rawStart: rs, offset: rs - a });
      a = t;
    }
  }
  const verify = shots.map((s, i) => i).filter((i) => shots[i].raw !== null && !shots[i].filled && !withAudio[shots[i].raw]?.audioOnly);
  let vi = 0, nCut = 0;
  const vworker = async () => {
    while (vi < verify.length) {
      const s = shots[verify[vi++]], r = withAudio[s.raw];
      const mid = (s.finalStart + s.finalEnd) / 2;
      try {
        const q = await checkWindow({ ...geo, rawFile: r.file, rawW: r.width, rawH: r.height, finalTime: mid, rawTime: rawAt(s, mid), window: s.align?.window });
        if (q >= 0.45) continue;
        // maybe a different punch-in on this shot: align it on its own
        const len = s.finalEnd - s.finalStart;
        const al = len >= 0.4 ? await alignCut({ ...geo, rawFile: r.file, rawW: r.width, rawH: r.height, finalTimes: [s.finalStart + len * 0.5], rawOffset: rawAt(s, mid) - mid }) : null;
        if (al?.window) s.align = al;
        else { s.cutaway = true; nCut++; }
      } catch {}
    }
  };
  await Promise.all([vworker(), vworker()]);
  // join neighbours that are the same raw take with the same framing again
  const merged = [];
  for (const s of shots) {
    const l = merged[merged.length - 1];
    const same = l && l.raw === s.raw && s.raw !== null && (l.speed || 1) === (s.speed || 1) && Math.abs(rawAt(l, s.finalStart) - s.rawStart) < 0.5 / fps && !!l.filled === !!s.filled && !!l.cutaway === !!s.cutaway &&
      JSON.stringify(l.align?.window || null) === JSON.stringify(s.align?.window || null);
    if (same) l.finalEnd = s.finalEnd;
    else merged.push({ ...s });
  }
  cuts.length = 0;
  cuts.push(...merged);

  // ── framing sanity: a big punch-in needs strong picture evidence; b-roll / unsure pieces keep the framing of
  // the same take instead of jumping to full frame ──
  const trusted = (a) => a?.window && !a.inherited && (a.score >= 0.85 || (a.score >= 0.75 && a.zoom < 2.55) || (a.score >= 0.6 && a.zoom <= 1.3));
  for (const c of cuts) if (c.align?.window && !c.align.inherited && !trusted(c.align)) c.align = { ...c.align, window: null, rejected: true };
  const near = (c) => {
    let best = null, bd = Infinity;
    for (const o of cuts) {
      if (o === c || o.raw !== c.raw || !trusted(o.align)) continue;
      const d = Math.abs(o.rawStart - c.rawStart);
      if (d < bd && d <= 30) { bd = d; best = o; }
    }
    return best;
  };
  for (const c of cuts) {
    if (c.align?.window || c.raw === null || withAudio[c.raw]?.audioOnly) continue;
    const o = near(c); // same take, within 30 s of raw: same framing
    if (o) c.align = { ...o.align, inherited: true };
  }
  // very short pieces take their neighbour's framing (no one-frame flashes)
  for (let i = 1; i < cuts.length; i++) {
    const c = cuts[i], p = cuts[i - 1];
    if (c.finalEnd - c.finalStart < 0.8 && p.raw === c.raw && p.align?.window && JSON.stringify(p.align.window) !== JSON.stringify(c.align?.window)) c.align = { ...p.align, inherited: true };
  }

  // ── voice-over or not, per piece ──
  //  · no source at all, or matched to a sound-only file (VOICE.wav…) → voice-over
  //  · no match, ≥ 1 s → voice-over
  //  · a weak audio match (same speaker, other words) whose picture doesn't match either → voice-over
  //  · b-roll over a strong match of the speaker's own voice → not voice-over (cutaway)
  //  · a picture-less piece whose sound jumps somewhere unrelated in the raw (it doesn't continue the take next to it)
  //    and isn't a near-certain match → voice-over: real b-roll over the speaker sits inside a talking take
  const continuesTake = (c, i) => [cuts[i - 1], cuts[i + 1]].some((o) => o && o.raw !== null && o.raw === c.raw && !o.cutaway && !o.filled && Math.abs(rawAt(o, c.finalStart) - c.rawStart) <= 8);
  cuts.forEach((c, i) => {
    const len = c.finalEnd - c.finalStart;
    c.audioOnly = c.raw !== null && !!withAudio[c.raw]?.audioOnly;
    c.vo = !!(c.raw === null || c.audioOnly || (c.filled && len >= VO_MIN) || (c.cutaway && (c.conf < 0.6 || (c.conf < 0.85 && !continuesTake(c, i)))));
  });
  // no flicker: a short piece (< 1 s) next to voice-over that isn't a solid match becomes voice-over too
  for (let pass = 0; pass < 2; pass++)
    for (let i = 0; i < cuts.length; i++) {
      const c = cuts[i], len = c.finalEnd - c.finalStart;
      if (c.vo || len >= VO_MIN || (!c.filled && c.conf >= 0.6 && !c.cutaway)) continue;
      if (cuts[i - 1]?.vo || cuts[i + 1]?.vo) c.vo = true;
    }
  // voice-over pieces have no picture source: drop chance sound matches and join neighbours
  // (a match inside a separately recorded voice-over FILE is real and is kept)
  const tidy = [];
  for (const c of cuts) {
    if (c.vo && !c.audioOnly) Object.assign(c, { raw: null, rawStart: null, offset: null, align: null, cutaway: false, filled: false, conf: 0 });
    const l = tidy[tidy.length - 1];
    if (l && l.vo && c.vo && l.raw === null && c.raw === null) l.finalEnd = c.finalEnd;
    else tidy.push(c);
  }
  cuts.length = 0;
  cuts.push(...tidy);
  const voSec = cuts.filter((c) => c.vo).reduce((s, c) => s + c.finalEnd - c.finalStart, 0);
  if (voSec) log(`Voice-over: ${voSec.toFixed(1)} s of the final has no matching sound in the raw`);
  if (nCut) log(`${nCut} shot(s) are b-roll laid over the speaker's voice`);

  const matched = cuts.filter((c) => !c.filled && c.raw !== null).reduce((s, c) => s + (c.finalEnd - c.finalStart), 0);
  const coverage = matched / fin.duration;
  const conf = cuts.filter((c) => !c.filled && c.raw !== null).reduce((s, c) => s + c.conf * (c.finalEnd - c.finalStart), 0) / (matched || 1);
  const r3 = (x) => Math.round(x * 1000) / 1000;
  const analysis = {
    tool: "unedit",
    version: 1,
    final: fin,
    raws: withAudio,
    fps,
    duration: fin.duration,
    cuts: cuts.map((c) => ({
      finalStart: r3(c.finalStart),
      finalEnd: r3(c.finalEnd),
      raw: c.raw,
      rawFile: c.raw === null ? null : withAudio[c.raw].file,
      rawStart: c.raw === null ? null : r3(c.rawStart),
      speed: c.speed || 1,
      confidence: c.conf,
      window: c.align?.window || null,
      zoom: c.align?.window ? c.align.zoom : null,
      colorDiff: c.align?.colorDiff ?? null,
      filled: !!c.filled,
      cutaway: !!c.cutaway,
      voiceOver: !!c.vo,
    })),
    coverage: Math.round(coverage * 100),
    confidence: Math.round(conf * 100),
    aligned: nAligned,
    editCuts: scenes.length + 1,
    verdict: coverage > 0.85 && conf > 0.6 ? "good" : coverage > 0.6 ? "check" : "weak",
  };
  log(`Matched ${analysis.coverage}% of the final · ${analysis.cuts.length} piece(s) · confidence ${analysis.confidence}%`);
  return analysis;
}
