// Synthetic test material with a known answer: raw clips with speech-like sound, and a final cut from them
// with punch-ins, a vertical crop, short jump cuts, a colour grade, a music bed and a voice-over piece.
// Usage as a script: node test/synth.mjs <folder>   (writes raw1.mp4, raw2.mp4, final.mp4, truth.json)
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { run } from "../src/ffmpeg.mjs";

const SR = 16000;

function rng(seed) {
  let s = seed >>> 0;
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296);
}

/** Speech-like audio: voiced "syllables" (harmonics shaped by two moving formants), fricative bursts, pauses. */
export function speech(seconds, seed) {
  const r = rng(seed), out = new Float32Array(Math.round(seconds * SR));
  let t = 0;
  while (t < out.length) {
    t += Math.round((0.03 + r() * 0.17) * SR); // pause
    const len = Math.round((0.08 + r() * 0.22) * SR);
    const f0 = 95 + r() * 130, F1 = 300 + r() * 600, F2 = 900 + r() * 1600, amp = 0.25 + r() * 0.5;
    const fric = r() < 0.2;
    for (let i = 0; i < len && t + i < out.length; i++) {
      const env = Math.sin((Math.PI * i) / len) ** 2;
      let v = 0;
      if (fric) v = (r() * 2 - 1) * 0.5;
      else
        for (let h = 1; h * f0 < 3800; h++) {
          const f = h * f0, w = Math.exp(-((f - F1) ** 2) / 8e4) + 0.6 * Math.exp(-((f - F2) ** 2) / 1.8e5) + 0.03;
          v += w * Math.sin((2 * Math.PI * f * (t + i)) / SR);
        }
      out[t + i] += amp * env * v * 0.4;
    }
    t += len;
  }
  return out;
}

function wav(file, pcm) {
  const b = Buffer.alloc(44 + pcm.length * 2);
  b.write("RIFF", 0); b.writeUInt32LE(36 + pcm.length * 2, 4); b.write("WAVEfmt ", 8);
  b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(SR, 24);
  b.writeUInt32LE(SR * 2, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34); b.write("data", 36); b.writeUInt32LE(pcm.length * 2, 40);
  for (let i = 0; i < pcm.length; i++) b.writeInt16LE(Math.max(-32767, Math.min(32767, Math.round(pcm[i] * 32767))), 44 + 2 * i);
  fs.writeFileSync(file, b);
}

const RAW_W = 1280, RAW_H = 720, FW = 540, FH = 960;
const win = (x, y, h) => ({ x, y, w: Math.round((h * 9) / 16), h });
const COVER = win(438, 0, 720);

/** The edit: pieces of the raw (or voice-over) in order. */
export const PLAN = [
  { raw: 0, from: 4.0, to: 8.0, window: win(560, 100, 540) },
  { raw: 1, from: 12.0, to: 15.5, window: COVER },
  { raw: 0, from: 20.0, to: 20.7, window: COVER },
  { raw: 0, from: 21.5, to: 22.3, window: COVER },
  { raw: 0, from: 30.0, to: 36.0, window: win(300, 60, 640) },
  { raw: 1, from: 25.0, to: 29.0, window: win(700, 200, 470) },
  { vo: true, len: 2.5 },
];

// A textured "scene" (a still, rich in detail at every scale) the camera slowly drifts over, plus a small moving
// object: close to handheld footage, and unlike test patterns it has no big flat areas.
function texture(seed) {
  const a = 23 + seed * 7, b = 37 + seed * 11, c = 53 + seed * 5;
  return `color=s=1600x1000,format=rgb24,geq=r='128+55*sin(X/${a}+Y/${c})+45*sin(X*Y/${40000 + seed * 9000})':` +
    `g='128+55*cos(Y/${b}-X/${c + 18})+35*sin((X-Y)/${17 + seed})':b='128+50*sin(hypot(X-${700 + seed * 90},Y-${450 + seed * 40})/${21 + seed * 3})+30*cos(X/${b + 40})'`;
}

export async function makeSynth(dir, { speed = 1 } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  const raws = [
    { file: path.join(dir, "raw1.mp4"), dur: 45, seed: 1 },
    { file: path.join(dir, "raw2.mp4"), dur: 35, seed: 2 },
  ];
  for (const r of raws) {
    const a = path.join(dir, `raw${r.seed}.wav`), tex = path.join(dir, `tex${r.seed}.png`);
    wav(a, speech(r.dur, r.seed));
    await run(["-f", "lavfi", "-i", texture(r.seed), "-frames:v", "1", tex]);
    await run([
      "-loop", "1", "-framerate", "30", "-i", tex, "-f", "lavfi", "-i", "testsrc2=s=240x135:r=30", "-i", a,
      "-filter_complex", `[0:v]crop=${RAW_W}:${RAW_H}:x='160+140*sin(t/6+${r.seed})':y='140+90*cos(t/4.5+${r.seed})'[bg];[bg][1:v]overlay=x=${200 * r.seed}:y=520,format=yuv420p[v]`,
      "-map", "[v]", "-map", "2:a", "-t", String(r.dur), "-c:v", "libx264", "-preset", "ultrafast", "-crf", "20", "-g", "30", "-c:a", "aac", r.file,
    ]);
    fs.rmSync(a); fs.rmSync(tex);
  }
  const vo = path.join(dir, "vo.wav");
  wav(vo, speech(5, 99));
  // The final, cut sample-exactly in one filter graph: trim each piece, frame it, grade it, concat.
  const grade = "eq=saturation=1.35:contrast=1.08:gamma=0.95";
  const inputs = ["-i", raws[0].file, "-i", raws[1].file, "-f", "lavfi", "-i", `cellauto=s=${FW}x${FH}:rate=30:rule=110:random_seed=5`, "-i", vo];
  const graph = [], truth = [];
  let at = 0;
  for (const [i, p] of PLAN.entries()) {
    const len = p.vo ? p.len : p.to - p.from;
    if (p.vo) {
      graph.push(`[2:v]trim=end=${p.len},setpts=PTS-STARTPTS,${grade},format=yuv420p[v${i}]`);
      graph.push(`[3:a]atrim=end=${p.len},asetpts=PTS-STARTPTS,aresample=48000[a${i}]`);
    } else {
      const w = p.window;
      graph.push(`[${p.raw}:v]trim=start=${p.from}:end=${p.to},setpts=PTS-STARTPTS,crop=${w.w}:${w.h}:${w.x}:${w.y},scale=${FW}:${FH},setsar=1,${grade},format=yuv420p[v${i}]`);
      graph.push(`[${p.raw}:a]atrim=start=${p.from}:end=${p.to},asetpts=PTS-STARTPTS,aresample=48000[a${i}]`);
    }
    truth.push({ ...p, finalStart: at / speed, finalEnd: (at + len) / speed, rawFile: p.vo ? null : path.basename(raws[p.raw].file) });
    at += len;
  }
  const n = PLAN.length;
  graph.push(`${PLAN.map((_, i) => `[v${i}][a${i}]`).join("")}concat=n=${n}:v=1:a=1[cv][ca]`);
  // re-time (if any), and a quiet music bed under everything
  graph.push(speed === 1 ? `[cv]null[v]` : `[cv]setpts=PTS/${speed},fps=30[v]`);
  graph.push(`[ca]${speed === 1 ? "anull" : `atempo=${speed}`}[s]`);
  graph.push(`sine=f=196:sample_rate=48000,volume=0.06[m]`, `[s][m]amix=inputs=2:duration=first:normalize=0[a]`);
  const final = path.join(dir, speed === 1 ? "final.mp4" : "final_fast.mp4");
  await run([...inputs, "-filter_complex", graph.join(";"), "-map", "[v]", "-map", "[a]", "-c:v", "libx264", "-preset", "ultrafast", "-crf", "18", "-c:a", "aac", final]);
  fs.rmSync(vo);
  const t = { final: path.basename(final), speed, raws: raws.map((r) => path.basename(r.file)), pieces: truth };
  fs.writeFileSync(path.join(dir, speed === 1 ? "truth.json" : "truth_fast.json"), JSON.stringify(t, null, 2));
  return { final, raws: raws.map((r) => r.file), truth: t };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const dir = process.argv[2] || "synth";
  await makeSynth(dir);
  console.log(`written to ${path.resolve(dir)}`);
}
