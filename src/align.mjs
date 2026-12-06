// Framing alignment: for a piece of the final, find WHERE and HOW BIG the final frame sits inside the raw
// (editors punch in / reframe / crop to vertical per shot), by multi-scale normalized cross-correlation.
import { spawn } from "node:child_process";
import { FFMPEG } from "./ffmpeg.mjs";

const RAW_H = 480; // raw analysis height (px)

function grab(file, t, vf, w, h) {
  return new Promise((resolve, reject) => {
    const p = spawn(FFMPEG, ["-v", "error", "-ss", Math.max(0, t).toFixed(3), "-i", file, "-frames:v", "1", "-an", "-vf", `${vf},format=rgb24`, "-f", "rawvideo", "-"]);
    const chunks = [];
    p.stdout.on("data", (c) => chunks.push(c));
    p.on("error", reject);
    p.on("close", () => {
      const b = Buffer.concat(chunks);
      if (b.length < w * h * 3) return resolve(null);
      resolve(b.subarray(0, w * h * 3));
    });
  });
}

const gray = (rgb, n) => {
  const g = new Float32Array(n);
  for (let i = 0; i < n; i++) g[i] = 0.299 * rgb[3 * i] + 0.587 * rgb[3 * i + 1] + 0.114 * rgb[3 * i + 2];
  return g;
};

// exact area (box) resample of a single-channel image; source rect (sx,sy,sw,sh) -> ow x oh
function resample(src, W, H, sx, sy, sw, sh, ow, oh) {
  const kx = sw / ow, ky = sh / oh;
  const tmp = new Float32Array(ow * H);
  const yA = Math.max(0, Math.floor(sy)), yB = Math.min(H - 1, Math.ceil(sy + sh));
  for (let ox = 0; ox < ow; ox++) {
    const a = sx + ox * kx, b = a + kx;
    const i0 = Math.max(0, Math.floor(a)), i1 = Math.min(W - 1, Math.ceil(b) - 1);
    for (let y = yA; y <= yB; y++) {
      let s = 0, wsum = 0;
      for (let i = i0; i <= i1; i++) {
        const wgt = Math.min(b, i + 1) - Math.max(a, i);
        if (wgt <= 0) continue;
        s += src[y * W + i] * wgt; wsum += wgt;
      }
      tmp[y * ow + ox] = wsum ? s / wsum : 0;
    }
  }
  const out = new Float32Array(ow * oh);
  for (let oy = 0; oy < oh; oy++) {
    const a = sy + oy * ky, b = a + ky;
    const j0 = Math.max(0, Math.floor(a)), j1 = Math.min(H - 1, Math.ceil(b) - 1);
    for (let x = 0; x < ow; x++) {
      let s = 0, wsum = 0;
      for (let j = j0; j <= j1; j++) {
        const wgt = Math.min(b, j + 1) - Math.max(a, j);
        if (wgt <= 0) continue;
        s += tmp[j * ow + x] * wgt; wsum += wgt;
      }
      out[oy * ow + x] = wsum ? s / wsum : 0;
    }
  }
  return out;
}

const normalize = (t) => {
  let m = 0;
  for (const v of t) m += v;
  m /= t.length;
  let s = 0;
  const o = new Float32Array(t.length);
  for (let i = 0; i < t.length; i++) { o[i] = t[i] - m; s += o[i] * o[i]; }
  s = Math.sqrt(s) || 1;
  for (let i = 0; i < o.length; i++) o[i] /= s;
  return o;
};

// NCC of a (normalized) template tw x th against image img (iw x ih) at (x, y)
function nccAt(tpl, tw, th, img, iw, x, y) {
  let s = 0, s2 = 0, d = 0;
  const n = tw * th;
  for (let j = 0; j < th; j++) {
    const row = (y + j) * iw + x, tr = j * tw;
    for (let i = 0; i < tw; i++) {
      const v = img[row + i];
      s += v; s2 += v * v; d += v * tpl[tr + i];
    }
  }
  const varr = s2 - (s * s) / n;
  return varr > 1e-6 ? d / Math.sqrt(varr) : 0;
}

/** Score one window (in raw-analysis px) against the final template(s) at a given template size. */
function scoreWindow(rawG, RW, RH, tpls, tw, th, wx, wy, ww, wh) {
  if (wx < -0.01 || wy < -0.01 || wx + ww > RW + 0.01 || wy + wh > RH + 0.01) return -2;
  const win = resample(rawG, RW, RH, Math.max(0, wx), Math.max(0, wy), ww, wh, tw, th);
  const nw = normalize(win);
  let tot = 0;
  for (const t of tpls) { let d = 0; for (let i = 0; i < t.length; i++) d += t[i] * nw[i]; tot += d; }
  return tot / tpls.length;
}


/** Template size with the final's aspect ratio, `long` px on its longer side. */
const dims = (aspect, long) => (aspect >= 1 ? [long, Math.max(2, Math.round(long / aspect))] : [Math.max(2, Math.round(long * aspect)), long]);

/** The largest window with the final's aspect ratio inside a W x H frame, centred. */
export function coverWindow(W, H, aspect) {
  if (W / H > aspect) { const w = Math.round(H * aspect); return { x: Math.round((W - w) / 2), y: 0, w, h: H }; }
  const h = Math.round(W / aspect);
  return { x: 0, y: Math.round((H - h) / 2), w: W, h };
}

/**
 * Align one piece of the final with its raw.
 * finalTimes: moments of the final to compare; rawOffset: raw time = final time + rawOffset.
 * Returns { score, zoom, colorDiff, window: {x,y,w,h} | null } with the window in the raw's own pixels.
 */
export async function alignCut({ finalFile, finalW, finalH, rawFile, rawW, rawH, finalTimes, rawOffset }) {
  const aspect = finalW / finalH;
  const RH = RAW_H, RW = Math.round((rawW / rawH) * RH);
  const [FW, FH] = dims(aspect, 256);
  const [CW, CH] = dims(aspect, 48);
  const [MW, MH] = dims(aspect, 128);
  const pairs = [];
  const grabs = await Promise.all(
    finalTimes.map((t) => Promise.all([
      grab(finalFile, t, `scale=${FW}:${FH}:flags=area`, FW, FH),
      grab(rawFile, t + rawOffset, `scale=${RW}:${RH}:flags=area`, RW, RH),
    ])),
  );
  for (const [f, r] of grabs) if (f && r) pairs.push({ f, r, fg: gray(f, FW * FH), rg: gray(r, RW * RH) });
  if (!pairs.length) return null;

  // the largest window with the final's aspect ratio, in analysis px (zoom 1)
  let cw, ch;
  if (RW / RH > aspect) { ch = RH; cw = RH * aspect; } else { cw = RW; ch = RW / aspect; }

  // ── coarse: small template, full search over zoom and position (first frame) ──
  const P0 = pairs[0];
  const cT = normalize(resample(P0.fg, FW, FH, 0, 0, FW, FH, CW, CH));
  let best = { v: -2 };
  for (let z = 1; z <= 2.6; z *= 1.035) {
    const ww = cw / z, k = CW / ww;
    const iw = Math.max(CW, Math.round(RW * k)), ih = Math.max(CH, Math.round(RH * k));
    const img = resample(P0.rg, RW, RH, 0, 0, RW, RH, iw, ih);
    for (let y = 0; y + CH <= ih; y++)
      for (let x = 0; x + CW <= iw; x++) {
        const v = nccAt(cT, CW, CH, img, iw, x, y);
        if (v > best.v) best = { v, z, cx: (x + CW / 2) / k, cy: (y + CH / 2) / k };
      }
  }
  if (best.v < 0.3) return { score: Math.round(best.v * 100) / 100, window: null };

  // ── refine on bigger templates, all frames ──
  const refine = (tw, th, zSpan, zStep, pSpan, pStep, b) => {
    const tpls = pairs.map((p) => normalize(tw === FW && th === FH ? p.fg : resample(p.fg, FW, FH, 0, 0, FW, FH, tw, th)));
    let out = { ...b, v: -2 };
    for (let z = b.z * (1 - zSpan); z <= b.z * (1 + zSpan) + 1e-9; z += b.z * zStep) {
      if (z < 0.98) continue;
      const ww = cw / z, wh = ch / z, px = ww / tw; // one template px in analysis px
      for (let dy = -pSpan; dy <= pSpan; dy += pStep)
        for (let dx = -pSpan; dx <= pSpan; dx += pStep) {
          const cx = b.cx + dx * px, cy = b.cy + dy * px;
          let v = 0;
          for (let i = 0; i < pairs.length; i++) v += scoreWindow(pairs[i].rg, RW, RH, [tpls[i]], tw, th, cx - ww / 2, cy - wh / 2, ww, wh);
          v /= pairs.length;
          if (v > out.v) out = { v, z, cx, cy };
        }
    }
    return out;
  };
  let b = refine(MW, MH, 0.05, 0.015, 3, 1, best);
  b = refine(FW, FH, 0.012, 0.004, 2, 1, b);
  b = refine(FW, FH, 0.004, 0.002, 0.5, 0.5, b);

  const ww = cw / b.z, wh = ch / b.z;
  const sx = rawW / RW, sy = rawH / RH;
  // colour difference after alignment (how visible the grade is): mean |ΔRGB| over the aligned window
  let diff = 0;
  for (const p of pairs) {
    let d = 0;
    const ch3 = [0, 1, 2].map((c) => {
      const plane = new Float32Array(RW * RH);
      for (let i = 0; i < plane.length; i++) plane[i] = p.r[3 * i + c];
      return resample(plane, RW, RH, Math.max(0, b.cx - ww / 2), Math.max(0, b.cy - wh / 2), ww, wh, FW, FH);
    });
    for (let i = 0; i < FW * FH; i++) for (let c = 0; c < 3; c++) d += Math.abs(p.f[3 * i + c] - ch3[c][i]);
    diff += d / (FW * FH * 3);
  }
  diff /= pairs.length;

  const w = Math.round(ww * sx), h = Math.round(wh * sy);
  const x = Math.min(rawW - w, Math.max(0, Math.round((b.cx - ww / 2) * sx)));
  const y = Math.min(rawH - h, Math.max(0, Math.round((b.cy - wh / 2) * sy)));
  return {
    score: Math.round(b.v * 100) / 100,
    zoom: Math.round(b.z * 1000) / 1000,
    colorDiff: Math.round(diff * 10) / 10,
    window: b.v >= 0.5 ? { x, y, w, h } : null,
  };
}

/**
 * Quick check: does the raw at `rawTime`, cut to `window`, show the same picture as the final at `finalTime`?
 * Returns the NCC score (1 = same picture). Used to find b-roll cutaways laid over the speaker's audio.
 */
export async function checkWindow({ finalFile, finalW, finalH, rawFile, rawW, rawH, finalTime, rawTime, window }) {
  const [FW, FH] = dims(finalW / finalH, 128);
  const w = window || coverWindow(rawW, rawH, finalW / finalH);
  const [f, r] = await Promise.all([
    grab(finalFile, finalTime, `scale=${FW}:${FH}:flags=area`, FW, FH),
    grab(rawFile, rawTime, `crop=${w.w}:${w.h}:${w.x}:${w.y},scale=${FW}:${FH}:flags=area`, FW, FH),
  ]);
  if (!f || !r) return 0;
  const a = normalize(gray(f, FW * FH)), b = normalize(gray(r, FW * FH));
  let d = 0;
  for (let i = 0; i < a.length; i++) d += a[i] * b[i];
  return d;
}
