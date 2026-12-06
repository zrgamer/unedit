// ffmpeg / ffprobe helpers. Uses UNEDIT_FFMPEG / UNEDIT_FFPROBE if set, then the ones on PATH
// (on Windows also the usual winget / C:\ffmpeg locations).
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const EXE = process.platform === "win32" ? ".exe" : "";

function works(bin) {
  try {
    return spawnSync(bin, ["-version"]).status === 0;
  } catch {
    return false;
  }
}

function findBin(name) {
  const tries = [name];
  if (process.platform === "win32") {
    const la = process.env.LOCALAPPDATA || "";
    tries.push(path.join(la, "Microsoft", "WinGet", "Links", name + EXE), path.join("C:\\ffmpeg", "bin", name + EXE));
    const pk = path.join(la, "Microsoft", "WinGet", "Packages");
    if (fs.existsSync(pk))
      for (const d of fs.readdirSync(pk).filter((d) => d.startsWith("Gyan.FFmpeg")))
        for (const sub of fs.readdirSync(path.join(pk, d))) tries.push(path.join(pk, d, sub, "bin", name + EXE));
  }
  for (const t of tries) if (works(t)) return t;
  return name;
}

export const FFMPEG = process.env.UNEDIT_FFMPEG || findBin("ffmpeg");
export const FFPROBE = process.env.UNEDIT_FFPROBE || findBin("ffprobe");

/** Basic facts about a media file. Sound-only files (a separately recorded voice-over) get audioOnly: true. */
export function probe(file) {
  const r = spawnSync(FFPROBE, ["-v", "error", "-show_streams", "-show_format", "-of", "json", file], { maxBuffer: 32 << 20 });
  if (r.error) throw new Error(`ffprobe not found (${r.error.message}). Install ffmpeg or set UNEDIT_FFPROBE.`);
  if (r.status !== 0) throw new Error(`ffprobe failed on ${path.basename(file)}: ${r.stderr}`);
  const j = JSON.parse(r.stdout.toString());
  const v = j.streams.find((s) => s.codec_type === "video" && !(s.disposition && s.disposition.attached_pic));
  const a = j.streams.find((s) => s.codec_type === "audio");
  if (!v) {
    if (!a) throw new Error(`${path.basename(file)} has no video or audio stream`);
    return { file, duration: Number(j.format.duration || a.duration), fps: 30, fpsFrac: [30, 1], width: 0, height: 0, hasAudio: true, audioOnly: true };
  }
  const [n, d] = (v.avg_frame_rate && v.avg_frame_rate !== "0/0" ? v.avg_frame_rate : v.r_frame_rate).split("/").map(Number);
  let rot = 0;
  const sd = (v.side_data_list || []).find((s) => s.rotation !== undefined);
  if (sd) rot = Math.abs(Number(sd.rotation)) % 360;
  else if (v.tags && v.tags.rotate) rot = Math.abs(Number(v.tags.rotate)) % 360;
  let w = v.width, h = v.height;
  if (rot === 90 || rot === 270) [w, h] = [h, w];
  return {
    file,
    duration: Number(j.format.duration || v.duration),
    fps: d ? n / d : 30,
    fpsFrac: [n, d || 1],
    width: w,
    height: h,
    hasAudio: !!a,
    audioOnly: false,
  };
}

/** Decode the audio track to mono float32 at `rate` Hz. */
export function decodeAudio(file, rate = 8000) {
  return new Promise((resolve, reject) => {
    const p = spawn(FFMPEG, ["-v", "error", "-i", file, "-vn", "-ac", "1", "-ar", String(rate), "-c:a", "pcm_s16le", "-f", "wav", "-"]);
    const chunks = [];
    let err = "";
    p.stdout.on("data", (c) => chunks.push(c));
    p.stderr.on("data", (c) => (err += c));
    p.on("error", reject);
    p.on("close", (code) => {
      if (code !== 0) return reject(new Error(`ffmpeg audio decode failed (${path.basename(file)}): ${err.slice(-400)}`));
      const buf = Buffer.concat(chunks);
      let o = 12; // skip the RIFF header, find the "data" chunk
      while (o + 8 <= buf.length && buf.toString("ascii", o, o + 4) !== "data") o += 8 + buf.readUInt32LE(o + 4);
      o += 8;
      const n = Math.floor((buf.length - o) / 2), out = new Float32Array(n);
      for (let i = 0; i < n; i++) out[i] = buf.readInt16LE(o + 2 * i) / 32768;
      resolve(out);
    });
  });
}

/** Picture-cut times (s) of a video, from a low-res decode. */
export function sceneCuts(file, threshold = 0.3) {
  return new Promise((resolve) => {
    const p = spawn(FFMPEG, ["-v", "info", "-i", file, "-an", "-vf", `scale=160:-2,select='gt(scene,${threshold})',showinfo`, "-f", "null", "-"]);
    let err = "";
    p.stderr.on("data", (c) => (err += c));
    p.on("close", () => resolve([...err.matchAll(/pts_time:([\d.]+)/g)].map((m) => Number(m[1]))));
    p.on("error", () => resolve([]));
  });
}

/** Run ffmpeg; resolves on success, rejects with the stderr tail. onProgress(seconds) is optional. */
export function run(args, onProgress) {
  return new Promise((resolve, reject) => {
    const p = spawn(FFMPEG, ["-hide_banner", "-y", ...args]);
    let err = "";
    p.stderr.on("data", (c) => {
      const s = c.toString();
      err = (err + s).slice(-4000);
      const m = s.match(/time=(\d+):(\d+):([\d.]+)/);
      if (m && onProgress) onProgress(+m[1] * 3600 + +m[2] * 60 + +m[3]);
    });
    p.on("error", reject);
    p.on("close", (code) => (code === 0 ? resolve() : reject(new Error("ffmpeg: " + err.slice(-800)))));
  });
}

// ── H.264 encoder: the first hardware encoder that works on this machine, else x264 ──
// Pieces get a keyframe every second and no B-frames so they concatenate and seek cleanly.
const GOP = ["-g", "30", "-bf", "0"];
const ENCODERS = [
  ["nvenc", ["-c:v", "h264_nvenc", "-preset", "p4", "-rc", "vbr", "-cq", "19", "-b:v", "0", ...GOP, "-pix_fmt", "yuv420p"]],
  ["qsv", ["-c:v", "h264_qsv", "-preset", "faster", "-global_quality", "21", ...GOP, "-pix_fmt", "nv12"]],
  ["amf", ["-c:v", "h264_amf", "-quality", "speed", "-rc", "cqp", "-qp_i", "19", "-qp_p", "19", ...GOP, "-pix_fmt", "yuv420p"]],
];
const CPU_ENC = ["cpu", ["-c:v", "libx264", "-preset", "veryfast", "-crf", "18", ...GOP, "-pix_fmt", "yuv420p"]];
let enc = null;
/** [name, args] of the H.264 encoder to use. mode: "auto" (try the GPU) | "off" (always x264). */
export function videoEncoder(mode = "auto") {
  if (mode === "off") return CPU_ENC;
  if (enc) return enc;
  enc = CPU_ENC;
  for (const [name, args] of ENCODERS) {
    const r = spawnSync(FFMPEG, ["-v", "error", "-f", "lavfi", "-i", "color=c=gray:s=1280x720:d=0.3", ...args, "-f", "null", "-"], { timeout: 20000 });
    if (r.status === 0) { enc = [name, args]; break; }
  }
  return enc;
}
