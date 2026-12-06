// Rendering: rebuild the edit from the raw ("BEFORE": the untouched footage, cut, framed and timed exactly like
// the final) and an optional side-by-side BEFORE | FINAL video. Plain ffmpeg, no other dependencies.
import fs from "node:fs";
import path from "node:path";
import { run, videoEncoder } from "./ffmpeg.mjs";

const even = (n) => Math.max(2, Math.round(n / 2) * 2);

async function runDec(args, gpu) {
  if (gpu !== "off") {
    try { return await run(["-hwaccel", "auto", ...args]); } catch {}
  }
  return run(args);
}

/**
 * Build the BEFORE video: every piece of the final replaced by the raw it came from, with the same framing and
 * speed, and the final's soundtrack. Voice-over pieces (no picture source) show the final's waveform.
 * @param {object} analysis  result of analyze()
 * @param {string} outFile   .mp4 to write
 * @param {object} [o] { gpu: "auto"|"off", log, onProgress(0..1), workDir }
 */
export async function renderBefore(analysis, outFile, { gpu = "auto", log = () => {}, onProgress = () => {}, workDir } = {}) {
  const fin = analysis.final;
  const W = even(fin.width), H = even(fin.height);
  const [num, den] = fin.fpsFrac;
  const fps = num / den, R = `${num}/${den}`;
  const total = Math.round(fin.duration * fps);
  const [encName, ENC] = videoEncoder(gpu);
  log(`Encoder: ${encName === "cpu" ? "CPU (x264)" : encName.toUpperCase() + " (GPU)"}`);
  const work = workDir || fs.mkdtempSync(path.join(path.dirname(path.resolve(outFile)), ".unedit-"));
  fs.mkdirSync(work, { recursive: true });
  const fit = `scale=${W}:${H}:force_original_aspect_ratio=increase:flags=lanczos,crop=${W}:${H},setsar=1`;
  const win = (w) => `crop=${w.w}:${w.h}:${w.x}:${w.y},scale=${W}:${H}:flags=lanczos,setsar=1`;

  const tasks = [];
  analysis.cuts.forEach((c, i) => {
    const f0 = Math.round(c.finalStart * fps), f1 = i === analysis.cuts.length - 1 ? total : Math.round(c.finalEnd * fps);
    const n = f1 - f0;
    if (n <= 0) return;
    const part = path.join(work, `part_${String(i).padStart(4, "0")}.mp4`);
    const args = c.voiceOver || c.rawFile === null
      ? [ // no picture source: draw the final's own sound for this stretch
          "-ss", c.finalStart.toFixed(4), "-i", fin.file,
          "-filter_complex", `[0:a]aformat=channel_layouts=mono,dynaudnorm=f=75:g=5,showwaves=s=${W}x${even(H / 3)}:mode=cline:draw=full:rate=${R}:colors=0xE6E6E6,pad=${W}:${H}:0:(oh-ih)/2:color=black,setsar=1,format=yuv420p[v]`,
          "-map", "[v]", "-frames:v", String(n), "-r", R, ...ENC, part,
        ]
      : [
          "-ss", c.rawStart.toFixed(4), "-i", c.rawFile,
          "-frames:v", String(n), "-an",
          "-vf", (c.speed !== 1 ? `setpts=(PTS-STARTPTS)/${c.speed},` : "") + (c.window ? win(c.window) : fit),
          "-r", R, ...ENC, part,
        ];
    tasks.push({ part, n, args, vo: c.voiceOver || c.rawFile === null });
  });
  let next = 0, done = 0;
  const worker = async () => {
    while (next < tasks.length) {
      const t = tasks[next++];
      await (t.vo ? run(t.args) : runDec(t.args, gpu));
      done += t.n;
      onProgress((0.95 * done) / total);
    }
  };
  await Promise.all([worker(), worker(), worker()]);
  const list = path.join(work, "parts.txt");
  fs.writeFileSync(list, tasks.map((t) => `file '${t.part.replace(/\\/g, "/").replace(/'/g, "'\\''")}'`).join("\n"));
  await run(["-f", "concat", "-safe", "0", "-i", list, "-i", fin.file, "-map", "0:v", "-map", "1:a?", "-c:v", "copy", "-c:a", "aac", "-b:a", "192k", "-shortest", "-movflags", "+faststart", outFile]);
  if (!workDir) fs.rmSync(work, { recursive: true, force: true });
  else for (const t of tasks) fs.rmSync(t.part, { force: true });
  onProgress(1);
  log(`BEFORE → ${outFile}`);
  return outFile;
}

/** BEFORE | FINAL next to each other, with the final's sound. */
export async function renderSideBySide(analysis, beforeFile, outFile, { gpu = "auto", log = () => {} } = {}) {
  const fin = analysis.final;
  const h = even(Math.min(fin.height, 1080));
  const [, ENC] = videoEncoder(gpu);
  const gap = Math.max(4, Math.round(h / 240) * 2);
  await run([
    "-i", beforeFile, "-i", fin.file,
    "-filter_complex", `[0:v]scale=-2:${h},setsar=1,pad=iw+${gap}:ih:0:0:white[a];[1:v]scale=-2:${h},setsar=1[b];[a][b]hstack=inputs=2:shortest=1[v]`,
    "-map", "[v]", "-map", "1:a?", ...ENC, "-c:a", "aac", "-b:a", "192k", "-shortest", "-movflags", "+faststart", outFile,
  ]);
  log(`Side by side → ${outFile}`);
  return outFile;
}
