// Exports: CMX3600 EDL and FCP7 XML (xmeml v4), so the recovered edit opens in Premiere Pro, DaVinci Resolve,
// Final Cut Pro (via XML) or Avid, pointing at the ORIGINAL raw files at full quality.
import path from "node:path";

/** frames → HH:MM:SS:FF (non-drop) */
export function timecode(frames, fps) {
  const tb = Math.round(fps);
  const f = Math.max(0, Math.round(frames));
  const ff = f % tb, s = Math.floor(f / tb);
  const p = (n) => String(n).padStart(2, "0");
  return `${p(Math.floor(s / 3600))}:${p(Math.floor(s / 60) % 60)}:${p(s % 60)}:${p(ff)}`;
}

/** Edit decision list (CMX3600). Source timecode counts from 00:00:00:00 at the start of each raw file. */
export function toEDL(analysis, title = path.parse(analysis.final.file).name) {
  const tb = Math.round(analysis.fps);
  const reel = (k) => `RAW${String(k + 1).padStart(3, "0")}`;
  const lines = [`TITLE: ${title.replace(/[\r\n]/g, " ").slice(0, 70)}`, "FCM: NON-DROP FRAME", ""];
  let n = 0;
  for (const c of analysis.cuts) {
    if (c.rawFile === null || c.voiceOver) continue;
    n++;
    const recIn = Math.round(c.finalStart * tb), recOut = Math.round(c.finalEnd * tb);
    const srcIn = Math.round(c.rawStart * tb), srcOut = srcIn + Math.round((recOut - recIn) * c.speed);
    const ev = String(n).padStart(3, "0");
    lines.push(`${ev}  ${reel(c.raw).padEnd(8)} V     C        ${timecode(srcIn, tb)} ${timecode(srcOut, tb)} ${timecode(recIn, tb)} ${timecode(recOut, tb)}`);
    if (c.speed !== 1) lines.push(`M2   ${reel(c.raw).padEnd(8)} ${(c.speed * tb).toFixed(1).padStart(5, "0")}      ${timecode(srcIn, tb)}`);
    lines.push(`* FROM CLIP NAME: ${path.basename(c.rawFile)}`);
    if (c.window) lines.push(`* UNEDIT CROP: x=${c.window.x} y=${c.window.y} w=${c.window.w} h=${c.window.h} zoom=${c.zoom}`);
    if (c.cutaway) lines.push("* UNEDIT: b-roll was laid over this piece in the final");
    lines.push(`* UNEDIT CONFIDENCE: ${c.confidence}`, "");
  }
  return lines.join("\r\n");
}

const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

function fileUrl(p) {
  const abs = path.resolve(p).replace(/\\/g, "/");
  const withSlash = abs.startsWith("/") ? abs : "/" + abs; // C:/x -> /C:/x
  return "file://localhost" + withSlash.split("/").map((s, i) => (i === 1 && /^[A-Za-z]:$/.test(s) ? s : encodeURIComponent(s))).join("/");
}

/**
 * FCP7 XML sequence: V1 = the edit rebuilt from the raw files (cut points and sources; voice-over pieces are gaps),
 * V2 = the final (disabled, for reference), A1/A2 = the final's sound.
 * Crop windows and speed changes are in the JSON / EDL comments; the XML carries cuts and sources only.
 */
export function toXML(analysis, title = path.parse(analysis.final.file).name) {
  const fin = analysis.final;
  const tb = Math.round(analysis.fps);
  const ntsc = Math.abs(analysis.fps - tb) > 0.01 ? "TRUE" : "FALSE";
  const RATE = `<rate><timebase>${tb}</timebase><ntsc>${ntsc}</ntsc></rate>`;
  const total = Math.round(fin.duration * tb);
  const sc = (w, h) => `<samplecharacteristics>${RATE}<width>${w}</width><height>${h}</height><anamorphic>FALSE</anamorphic><pixelaspectratio>square</pixelaspectratio><fielddominance>none</fielddominance></samplecharacteristics>`;
  const seen = new Set();
  const fileEl = (id, f, w, h, dur, audio) => {
    if (seen.has(id)) return `<file id="${id}"/>`;
    seen.add(id);
    const aud = audio ? `<audio><samplecharacteristics><depth>16</depth><samplerate>48000</samplerate></samplecharacteristics><channelcount>2</channelcount></audio>` : "";
    return `<file id="${id}"><name>${esc(path.basename(f))}</name><pathurl>${fileUrl(f)}</pathurl>${RATE}<duration>${Math.round(dur * tb)}</duration><media><video>${sc(w, h)}</video>${aud}</media></file>`;
  };
  let ci = 0;
  const v1 = analysis.cuts
    .filter((c) => c.rawFile !== null && !c.voiceOver)
    .map((c) => {
      const r = analysis.raws[c.raw];
      const start = Math.round(c.finalStart * tb), end = Math.round(c.finalEnd * tb);
      const inF = Math.round(c.rawStart * tb), outF = inF + (end - start);
      return `<clipitem id="clipitem-${++ci}"><name>${esc(path.basename(c.rawFile))}</name><enabled>TRUE</enabled><duration>${Math.round(r.duration * tb)}</duration>${RATE}<start>${start}</start><end>${end}</end><in>${inF}</in><out>${outF}</out>${fileEl(`raw-${c.raw}`, c.rawFile, r.width, r.height, r.duration, r.hasAudio)}</clipitem>`;
    })
    .join("");
  const finFile = fileEl("final", fin.file, fin.width, fin.height, fin.duration, true);
  const v2 = `<clipitem id="clipitem-final-v"><name>${esc(path.basename(fin.file))}</name><enabled>FALSE</enabled><duration>${total}</duration>${RATE}<start>0</start><end>${total}</end><in>0</in><out>${total}</out>${finFile}</clipitem>`;
  const aClip = (ch) => `<clipitem id="clipitem-final-a${ch}"><name>${esc(path.basename(fin.file))}</name><enabled>TRUE</enabled><duration>${total}</duration>${RATE}<start>0</start><end>${total}</end><in>0</in><out>${total}</out><file id="final"/><sourcetrack><mediatype>audio</mediatype><trackindex>${ch}</trackindex></sourcetrack></clipitem>`;
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE xmeml>
<xmeml version="4"><sequence id="unedit-sequence"><name>${esc(title)} (unedit)</name><duration>${total}</duration>${RATE}<media><video><format>${sc(fin.width, fin.height)}</format><track>${v1}</track><track>${v2}</track></video><audio><track>${aClip(1)}</track><track>${aClip(2)}</track></audio></media></sequence></xmeml>
`;
}

/** Human-readable table of the cuts. */
export function toTable(analysis) {
  const t = (s) => s.toFixed(2).padStart(7);
  const rows = analysis.cuts.map((c, i) => {
    const src = c.rawFile === null ? "—" : path.basename(c.rawFile);
    const tags = [c.voiceOver && "voice-over", c.cutaway && "b-roll", c.filled && "filled", c.speed !== 1 && `${c.speed}x`, c.window && `crop ${c.window.w}x${c.window.h}@${c.window.x},${c.window.y}`].filter(Boolean).join(", ");
    return `${String(i + 1).padStart(3)}  ${t(c.finalStart)} → ${t(c.finalEnd)}   ${c.voiceOver ? " ".repeat(7) : t(c.rawStart)}  ${src}  conf ${c.confidence.toFixed(2)}${tags ? "  [" + tags + "]" : ""}`;
  });
  return ["  #    final (s)            raw (s)  source", ...rows].join("\n");
}
