// Find where every piece of the FINAL came from inside the RAW file(s).
// 1) coarse global search (25 fps features) of short final windows across every raw file
// 2) refine each hit at 100 fps -> a pool of candidate offsets (raw file + time shift)
// 3) per-frame similarity of the final against every candidate
// 4) Viterbi: pick one candidate per frame, paying a penalty for every cut -> clean segments
import { BANDS, FPS, pool } from "./features.mjs";

const COARSE = 4; // 100 fps -> 25 fps
const CW = 40; // coarse window: 1.6 s
const CHOP = 5; // coarse hop: 0.2 s
const TOPK = 3;
const FINE_HALF = 25; // per-frame score window: +-0.25 s
const SWITCH_PENALTY = 6; // cost of a cut, in score-frames
const NULL_SCORE = 0.22; // below this a frame is "no match" (music only, VO, silence)
const MIN_SEG = 12; // frames (0.12 s): shorter pieces are merged away

function prefix(f) {
  const s = new Float64Array(f.T + 1), q = new Float64Array(f.T + 1);
  for (let t = 0; t < f.T; t++) {
    let a = 0, b = 0;
    for (let k = 0; k < BANDS; k++) { const v = f.data[t * BANDS + k]; a += v; b += v * v; }
    s[t + 1] = s[t] + a; q[t + 1] = q[t] + b;
  }
  return { s, q };
}

/** normalized window (zero mean, unit norm) of f starting at t, length L */
function normWin(f, t, L) {
  const n = L * BANDS, w = new Float32Array(n);
  let m = 0;
  for (let i = 0; i < n; i++) m += f.data[t * BANDS + i];
  m /= n;
  let q = 0;
  for (let i = 0; i < n; i++) { const v = f.data[t * BANDS + i] - m; w[i] = v; q += v * v; }
  const nq = Math.sqrt(q) || 1;
  for (let i = 0; i < n; i++) w[i] /= nq;
  return { w, energy: q / n };
}

function nccAt(w, L, r, rp, p) {
  const n = L * BANDS, base = p * BANDS;
  let num = 0;
  for (let i = 0; i < n; i++) num += w[i] * r.data[base + i];
  const s = rp.s[p + L] - rp.s[p], q = rp.q[p + L] - rp.q[p];
  const v = q - (s * s) / n;
  return v > 1e-9 ? num / Math.sqrt(v) : 0;
}

function cluster(cands, max) {
  const cs = cands.slice().sort((a, b) => a.k - b.k || a.off - b.off);
  const out = [];
  for (const c of cs) {
    const last = out[out.length - 1];
    if (last && last.k === c.k && Math.abs(c.off - last.off) <= 3) {
      last.n++;
      if (c.v > last.v) { last.v = c.v; last.off = c.off; }
    } else out.push({ k: c.k, off: c.off, v: c.v, n: 1 });
  }
  return out.sort((a, b) => b.n * b.v - a.n * a.v).slice(0, max);
}

/** coarse global search: short final windows against every raw file → [{k, off, v, t}] (100 fps) */
function globalCands(finalF, raws, rc, rcp, rfp, log) {
  const fc = pool(finalF, COARSE);
  const cands = [];
  const nWin = Math.max(0, Math.floor((fc.T - CW) / CHOP) + 1);
  for (let wi = 0; wi < nWin; wi++) {
    const t0 = wi * CHOP;
    const { w, energy } = normWin(fc, t0, CW);
    if (energy < 1e-4) continue; // silence
    const hits = [];
    rc.forEach((r, k) => {
      const P = r.T - CW;
      const sc = new Float32Array(Math.max(0, P + 1));
      for (let p = 0; p <= P; p++) sc[p] = nccAt(w, CW, r, rcp[k], p);
      for (let n = 0; n < TOPK; n++) {
        let bi = -1, bv = 0.25;
        for (let p = 0; p <= P; p++) if (sc[p] > bv) { bv = sc[p]; bi = p; }
        if (bi < 0) break;
        hits.push({ k, p: bi, v: bv });
        for (let p = Math.max(0, bi - 25); p <= Math.min(P, bi + 25); p++) sc[p] = -1;
      }
    });
    hits.sort((a, b) => b.v - a.v);
    for (const h of hits.slice(0, TOPK)) {
      const ft = t0 * COARSE, L = CW * COARSE;
      if (ft + L > finalF.T) continue;
      const { w: wf } = normWin(finalF, ft, L);
      let best = -1, bo = 0;
      for (let d = -8; d <= 8; d++) {
        const p = h.p * COARSE + d;
        if (p < 0 || p + L > raws[h.k].T) continue;
        const v = nccAt(wf, L, raws[h.k], rfp[h.k], p);
        if (v > best) { best = v; bo = p - ft; }
      }
      if (best > 0.3) cands.push({ k: h.k, off: bo, v: best, t: ft });
    }
    if (wi % 50 === 0) log(`search ${Math.round((100 * wi) / nWin)}%`);
  }
  return cands;
}

/** per-frame similarity of the final against every candidate offset, then Viterbi → segments */
function scores(finalF, raws, rfp, states, fineHalf) {
  const T = finalF.T, S = states.length;
  const fp = prefix(finalF);
  return states.map((c) => {
    const r = raws[c.k], rp = rfp[c.k];
    const d = new Float64Array(T + 1);
    for (let t = 0; t < T; t++) {
      const u = t + c.off;
      let v = 0;
      if (u >= 0 && u < r.T) for (let b = 0; b < BANDS; b++) v += finalF.data[t * BANDS + b] * r.data[u * BANDS + b];
      d[t + 1] = d[t] + v;
    }
    const out = new Float32Array(T).fill(-1);
    for (let t = 0; t < T; t++) {
      const a = Math.max(0, t - fineHalf), z = Math.min(T, t + fineHalf + 1);
      if (a + c.off < 0 || z + c.off > r.T) continue;
      const n = (z - a) * BANDS;
      const fs = fp.s[z] - fp.s[a], fq = fp.q[z] - fp.q[a];
      const rs = rp.s[z + c.off] - rp.s[a + c.off], rq = rp.q[z + c.off] - rp.q[a + c.off];
      const vf = fq - (fs * fs) / n, vr = rq - (rs * rs) / n;
      if (vf < 1e-6 || vr < 1e-6) { out[t] = 0; continue; }
      out[t] = (d[z] - d[a] - (fs * rs) / n) / Math.sqrt(vf * vr);
    }
    return out;
  });
}

function decode(finalF, raws, rfp, states, fineHalf = FINE_HALF) {
  const T = finalF.T, S = states.length;
  const score = scores(finalF, raws, rfp, states, fineHalf);
  const back = new Int16Array(T * (S + 1));
  let prev = new Float64Array(S + 1), cur = new Float64Array(S + 1);
  for (let s = 0; s <= S; s++) prev[s] = s === S ? NULL_SCORE : score[s][0];
  for (let t = 1; t < T; t++) {
    let bm = -Infinity, bs = 0;
    for (let s = 0; s <= S; s++) if (prev[s] > bm) { bm = prev[s]; bs = s; }
    for (let s = 0; s <= S; s++) {
      const e = s === S ? NULL_SCORE : score[s][t] < -0.5 ? -5 : score[s][t];
      const stay = prev[s], jump = bm - SWITCH_PENALTY;
      if (stay >= jump) { cur[s] = stay + e; back[t * (S + 1) + s] = s; }
      else { cur[s] = jump + e; back[t * (S + 1) + s] = bs; }
    }
    [prev, cur] = [cur, prev];
  }
  let s = 0;
  for (let i = 1; i <= S; i++) if (prev[i] > prev[s]) s = i;
  const total = prev[s];
  const path = new Int16Array(T);
  for (let t = T - 1; t >= 0; t--) { path[t] = s; s = back[t * (S + 1) + s]; }

  let segs = [];
  for (let t = 0; t < T; ) {
    let e = t;
    while (e < T && path[e] === path[t]) e++;
    const st = path[t];
    let m = 0;
    if (st !== S) { for (let i = t; i < e; i++) m += score[st][i]; m /= e - t; }
    segs.push({ a: t, b: e, s: st === S ? null : st, conf: st === S ? 0 : m });
    t = e;
  }
  const merged = [];
  for (const g of segs) {
    const last = merged[merged.length - 1];
    if (last && (g.b - g.a < MIN_SEG || last.s === g.s)) { last.b = g.b; continue; }
    merged.push({ ...g });
  }
  if (merged.length > 1 && merged[0].b - merged[0].a < MIN_SEG) { merged[1].a = 0; merged.shift(); }
  for (const g of merged) if (g.s !== null && g.conf < 0.5 && g.b - g.a < FPS * 0.3) { g.s = null; g.conf = 0; }
  segs = [];
  for (const g of merged) {
    const last = segs[segs.length - 1];
    if (last && last.s === g.s) last.b = g.b;
    else segs.push(g);
  }
  return { segs, total };
}

/**
 * Second look, close up: short final windows (0.4 s) searched only within ±3 s of the takes already found nearby.
 * Finds the short jump-cut pieces (0.3–1 s) the 1.6 s global windows blur over.
 */
function localCands(finalF, raws, rfp, states, segs) {
  const L = 40, H = 10, R = 300, out = [];
  for (let t = 0; t + L <= finalF.T; t += H) {
    const { w, energy } = normWin(finalF, t, L);
    if (energy < 1e-4) continue;
    const near = new Map();
    for (const g of segs) {
      if (g.s === null || g.b < t - R || g.a > t + L + R) continue;
      const c = states[g.s];
      const lo = Math.max(0, t + c.off - R), hi = Math.min(raws[c.k].T - L, t + c.off + R);
      const iv = near.get(c.k) || [];
      iv.push([lo, hi]);
      near.set(c.k, iv);
    }
    const hits = [];
    for (const [k, ivs] of near) {
      const seen = new Set();
      for (const [lo, hi] of ivs) for (let p = lo; p <= hi; p++) {
        if (seen.has(p)) continue;
        seen.add(p);
        const v = nccAt(w, L, raws[k], rfp[k], p);
        if (v > 0.45) hits.push({ k, p, v });
      }
    }
    hits.sort((a, b) => b.v - a.v);
    const took = [];
    for (const h of hits) {
      if (took.some((x) => x.k === h.k && Math.abs(x.p - h.p) < 15)) continue;
      took.push(h);
      out.push({ k: h.k, off: h.p - t, v: h.v, t });
      if (took.length >= 2) break;
    }
  }
  return out;
}

/**
 * Final sped up / slowed down in the edit? For windows where a take was found, re-time 1 s of the final at each
 * speed and look for it right around that take in the raw. The speed that fits best wins. → 1 or e.g. 1.08
 */
function detectSpeed(F, raws, rfp, states, segs, grid, L = 100) {
  const R = 100, n = L * BANDS;
  const long = L > 100; // long windows (fine passes): any window that starts inside a found take
  const res = new Map(grid.map((s) => [s, 0]));
  let windows = 0;
  for (const g of segs) {
    if (g.s === null || g.conf < 0.45) continue;
    const c = states[g.s], r = raws[c.k];
    for (let t = g.a; long ? t < g.b && t + L * 1.3 < F.T : t + L * 1.3 < Math.min(F.T, g.b + 60); t += 50) {
      windows++;
      for (const s of grid) {
        const w = new Float32Array(n);
        let m = 0;
        for (let j = 0; j < L; j++) {
          const x = t + j / s, i = Math.min(F.T - 2, Math.floor(x)), u = x - i;
          for (let b = 0; b < BANDS; b++) { const v = F.data[i * BANDS + b] * (1 - u) + F.data[(i + 1) * BANDS + b] * u; w[j * BANDS + b] = v; m += v; }
        }
        m /= n;
        let q = 0;
        for (let i = 0; i < n; i++) { w[i] -= m; q += w[i] * w[i]; }
        const nq = Math.sqrt(q) || 1;
        for (let i = 0; i < n; i++) w[i] /= nq;
        let best = 0;
        const p0 = t + c.off;
        for (let p = Math.max(0, p0 - R); p <= Math.min(r.T - L, p0 + R); p++) { const v = nccAt(w, L, r, rfp[c.k], p); if (v > best) best = v; }
        res.set(s, res.get(s) + best);
      }
    }
  }
  if (windows < 6) return { speed: 1, gain: 0 };
  let bs = 1, bv = -1;
  for (const [s, v] of res) if (v > bv) { bv = v; bs = s; }
  return { speed: bs, gain: (bv - res.get(1)) / windows };
}

/** final features re-timed to the raw's clock (final played at `speed` x) */
function stretch(f, speed) {
  const T = Math.floor(f.T * speed), data = new Float32Array(T * BANDS);
  for (let j = 0; j < T; j++) {
    const x = j / speed, i = Math.min(f.T - 2, Math.floor(x)), u = x - i;
    for (let b = 0; b < BANDS; b++) data[j * BANDS + b] = f.data[i * BANDS + b] * (1 - u) + f.data[(i + 1) * BANDS + b] * u;
  }
  return { T, data };
}

function solve(F, raws, rc, rcp, rfp, log, cands0) {
  const cands = cands0 || globalCands(F, raws, rc, rcp, rfp, log);
  let states = cluster(cands, 80);
  log(`${cands.length} hits -> ${states.length} candidate offsets`);
  let { segs } = decode(F, raws, rfp, states);
  // close-up pass for short jump cuts, then decide again with the extra offsets
  const more = localCands(F, raws, rfp, states, segs);
  states = cluster(cands.concat(more), 160);
  const r = decode(F, raws, rfp, states, 10); // sharper per-frame window: short pieces stand out
  segs = r.segs;

  // refine each cut: per-frame cosine similarity, pick the split that best explains both sides
  const cos = (st, t) => {
    const c = states[st], rr = raws[c.k], u = t + c.off;
    if (u < 0 || u >= rr.T) return -1;
    let d = 0, a = 0, b = 0;
    for (let k = 0; k < BANDS; k++) {
      const x = F.data[t * BANDS + k], y = rr.data[u * BANDS + k];
      d += x * y; a += x * x; b += y * y;
    }
    return a > 1e-9 && b > 1e-9 ? d / Math.sqrt(a * b) : 0;
  };
  for (let i = 1; i < segs.length; i++) {
    const A = segs[i - 1], B = segs[i];
    if (A.s === null || B.s === null) continue;
    const lo = Math.max(A.a + 1, B.a - 40), hi = Math.min(B.b - 1, B.a + 40);
    let best = B.a, bv = -Infinity;
    const simA = [], simB = [];
    for (let t = lo; t < hi; t++) { simA.push(cos(A.s, t)); simB.push(cos(B.s, t)); }
    for (let cut = lo; cut <= hi; cut++) {
      let v = 0;
      for (let t = lo; t < hi; t++) v += t < cut ? simA[t - lo] : simB[t - lo];
      if (v > bv) { bv = v; best = cut; }
    }
    A.b = B.a = best;
  }
  // confidence on the usual ±0.25 s scale (the sharp window scores unrelated speech higher too)
  const used = [...new Set(segs.filter((g) => g.s !== null).map((g) => g.s))];
  const sc = scores(F, raws, rfp, used.map((i) => states[i]), FINE_HALF);
  for (const g of segs) {
    if (g.s === null) continue;
    const row = sc[used.indexOf(g.s)];
    let m = 0;
    for (let t = g.a; t < g.b; t++) m += Math.max(-1, row[t]);
    g.conf = m / Math.max(1, g.b - g.a);
  }
  let good = 0;
  for (const g of segs) if (g.s !== null) good += (g.b - g.a) * g.conf;
  return { segs, states, cands, quality: good / F.T };
}

export function matchAll(finalF, raws, log = () => {}) {
  const rc = raws.map((r) => pool(r, COARSE));
  const rcp = rc.map(prefix);
  const rfp = raws.map(prefix);
  let best = solve(finalF, raws, rc, rcp, rfp, log), speed = 1;
  // was the final sped up / slowed down in the edit (a very common "tighten the talking" trick)?
  const G = [0.85, 0.9, 0.94, 1, 1.04, 1.07, 1.1, 1.13, 1.16, 1.2, 1.25, 1.3];
  // 1 s windows give a hint; 2.5 s windows decide, because over a longer window a few percent of drift adds up
  // to a clear loss (they tell 1.04x from 1.08x). The long windows always look at the whole grid: the 1 s hint
  // alone is too weak on some audio codecs.
  const around = (c, step, k) => [...Array(2 * k + 1).keys()].map((i) => Math.round((c + (i - k) * step) * 1000) / 1000).filter((x) => x >= 0.8 && x <= 1.35);
  const d = detectSpeed(finalF, raws, rfp, best.states, best.segs, G);
  const d1 = detectSpeed(finalF, raws, rfp, best.states, best.segs, [...new Set([...G, ...(d.speed !== 1 ? around(d.speed, 0.01, 6) : [])])], 250);
  log(`speed hint ${d.speed}x (+${d.gain.toFixed(3)}), long windows ${d1.speed}x (+${d1.gain.toFixed(3)})`);
  if (d1.speed !== 1 && d1.gain > 0.02) {
    const d2 = detectSpeed(finalF, raws, rfp, best.states, best.segs, [...new Set([1, ...around(d1.speed, 0.01, 3), ...around(d1.speed, 0.0025, 4)])], 250);
    const s = d2.speed;
    if (s !== 1) {
      // candidates from the first pass moved onto the re-timed final's clock, plus a fresh global search at that
      // speed (the first pass finds few good hits when the whole final is re-timed)
      const SF = stretch(finalF, s);
      const moved = best.cands.map((c) => ({ ...c, off: Math.round(c.t + c.off - c.t * s), t: Math.round(c.t * s) }));
      const alt = solve(SF, raws, rc, rcp, rfp, () => {}, moved.concat(globalCands(SF, raws, rc, rcp, rfp, () => {})));
      // accept when the re-timed match is clearly better, or when the long windows clearly prefer that speed
      // and the re-timed match is at least as good (the long-window test is the sharper of the two)
      log(`speed check: ${s}x (window gain ${d2.gain.toFixed(3)}, match quality ${alt.quality.toFixed(3)} vs ${best.quality.toFixed(3)} at 1x)`);
      if (alt.quality > best.quality * 1.06 || (d2.gain >= 0.05 && alt.quality >= best.quality)) { best = alt; speed = s; log(`the final plays at ${s}x of the raw: matched at that speed`); }
    }
  }
  return best.segs.map((g) => {
    const c = g.s === null ? null : best.states[g.s];
    const finalStart = g.a / FPS / speed, finalEnd = g.b / FPS / speed;
    return {
      finalStart,
      finalEnd,
      raw: c ? c.k : null,
      offset: c ? (g.a + c.off) / FPS - finalStart : null, // raw time at the piece's start = finalStart + offset
      speed,
      conf: Math.round(g.conf * 100) / 100,
    };
  });
}

/**
 * Turn matches into a playable cut list covering the whole final:
 * snap cuts to scene changes / frames, and fill "no match" pieces by letting the neighbouring raw keep rolling.
 */
export function buildCutList(matches, { finalDur, fps, rawDurs, sceneCuts = [] }) {
  // every piece keeps an anchor (final time ↔ raw time) and a speed, so moving its edges keeps it in sync
  const segs = matches.map((m) => ({ ...m, speed: m.speed || 1, aF: m.finalStart, aR: m.raw === null ? null : m.finalStart + m.offset }));
  const rawAt = (s, t) => s.aR + (t - s.aF) * s.speed;
  // snap boundaries to a nearby picture cut
  for (let i = 1; i < segs.length; i++) {
    const t = segs[i].finalStart;
    let best = null;
    for (const c of sceneCuts) if (Math.abs(c - t) <= 0.3 && (best === null || Math.abs(c - t) < Math.abs(best - t))) best = c;
    const snapped = Math.round((best ?? t) * fps) / fps;
    segs[i].finalStart = segs[i - 1].finalEnd = snapped;
  }
  segs[0].finalStart = 0;
  segs[segs.length - 1].finalEnd = finalDur;
  // fill unmatched
  for (let i = 0; i < segs.length; i++) {
    if (segs[i].raw !== null) continue;
    const prev = segs.slice(0, i).reverse().find((s) => s.raw !== null && !s.filled);
    const next = segs.slice(i + 1).find((s) => s.raw !== null);
    const fits = (s) => s && rawAt(s, segs[i].finalStart) >= 0 && rawAt(s, segs[i].finalEnd) <= rawDurs[s.raw];
    const src = fits(prev) ? prev : fits(next) ? next : prev || next;
    if (!src) continue;
    Object.assign(segs[i], { raw: src.raw, aF: src.aF, aR: src.aR, speed: src.speed, filled: true });
  }
  // clamp to raw length
  for (const s of segs) {
    if (s.raw === null) continue;
    const rd = rawDurs[s.raw];
    let a = rawAt(s, s.finalStart);
    const len = (s.finalEnd - s.finalStart) * s.speed;
    if (a < 0) a = 0;
    if (a + len > rd) a = Math.max(0, rd - len);
    s.rawStart = a;
    s.offset = a - s.finalStart;
  }
  // merge neighbours that continue the same source
  const out = [];
  for (const s of segs) {
    const l = out[out.length - 1];
    if (l && l.raw === s.raw && s.raw !== null && l.speed === s.speed && Math.abs(l.rawStart + (s.finalStart - l.finalStart) * l.speed - s.rawStart) < 0.5 / fps && !!l.filled === !!s.filled) { l.finalEnd = s.finalEnd; continue; }
    if (l && l.raw === null && s.raw === null) { l.finalEnd = s.finalEnd; continue; }
    out.push(s);
  }
  for (const s of out) { delete s.aF; delete s.aR; }
  return out;
}
