// Audio fingerprint: 16 log-spaced speech bands at 100 frames/s, each band high-passed
// (minus its 1 s moving average) so steady music beds / room tone / level changes cancel out
// and the speech rhythm is what gets matched.
export const RATE = 8000;
export const HOP = 80; // 10 ms -> 100 fps
export const FPS = RATE / HOP;
export const BANDS = 16;
const N = 256;

function fftMag(re, im) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      [re[i], re[j]] = [re[j], re[i]];
      [im[i], im[j]] = [im[j], im[i]];
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (-2 * Math.PI) / len;
    const wr = Math.cos(ang), wi = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let cr = 1, ci = 0;
      for (let k = 0; k < len / 2; k++) {
        const a = i + k, b = a + len / 2;
        const tr = re[b] * cr - im[b] * ci, ti = re[b] * ci + im[b] * cr;
        re[b] = re[a] - tr; im[b] = im[a] - ti;
        re[a] += tr; im[a] += ti;
        const ncr = cr * wr - ci * wi;
        ci = cr * wi + ci * wr;
        cr = ncr;
      }
    }
  }
}

const EDGES = (() => {
  const lo = 150, hi = 3800, e = [];
  for (let b = 0; b <= BANDS; b++) e.push(Math.round(((lo * Math.pow(hi / lo, b / BANDS)) / RATE) * N));
  for (let b = 1; b <= BANDS; b++) if (e[b] <= e[b - 1]) e[b] = e[b - 1] + 1;
  return e;
})();
const WIN = Float64Array.from({ length: N }, (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / N));

/** Returns { T, data: Float32Array(T*BANDS) } */
export function features(pcm) {
  const T = Math.max(0, Math.floor((pcm.length - N) / HOP) + 1);
  const data = new Float32Array(T * BANDS);
  const re = new Float64Array(N), im = new Float64Array(N);
  for (let t = 0; t < T; t++) {
    const o = t * HOP;
    for (let i = 0; i < N; i++) { re[i] = pcm[o + i] * WIN[i]; im[i] = 0; }
    fftMag(re, im);
    for (let b = 0; b < BANDS; b++) {
      let e = 1e-9;
      for (let k = EDGES[b]; k < EDGES[b + 1]; k++) e += re[k] * re[k] + im[k] * im[k];
      data[t * BANDS + b] = Math.log(e);
    }
  }
  // high-pass each band: x - moving average (1 s)
  const H = 50, out = new Float32Array(T * BANDS);
  for (let b = 0; b < BANDS; b++) {
    let s = 0, lo = 0, hi = 0;
    for (let t = 0; t < T; t++) {
      const a = Math.max(0, t - H), z = Math.min(T - 1, t + H);
      while (hi <= z) s += data[hi++ * BANDS + b];
      while (lo < a) s -= data[lo++ * BANDS + b];
      out[t * BANDS + b] = data[t * BANDS + b] - s / (hi - lo);
    }
  }
  return { T, data: out };
}

/** Average-pool frames by k (for the coarse global search). */
export function pool(f, k) {
  const T = Math.floor(f.T / k), data = new Float32Array(T * BANDS);
  for (let t = 0; t < T; t++)
    for (let b = 0; b < BANDS; b++) {
      let s = 0;
      for (let i = 0; i < k; i++) s += f.data[(t * k + i) * BANDS + b];
      data[t * BANDS + b] = s / k;
    }
  return { T, data };
}
