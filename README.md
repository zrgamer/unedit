# unedit

[![CI](https://github.com/zrgamer/unedit/actions/workflows/ci.yml/badge.svg)](https://github.com/zrgamer/unedit/actions/workflows/ci.yml)

**Recover the edit from a finished video and its raw footage.**

You have the exported final and the camera files it was cut from, but no project file: it was lost, it came
from another editor, or it lives in a tool you don't use. `unedit` listens to the final, finds where every piece
came from in the raw footage, and gives you the edit back:

- **which raw file** and **which second** each piece of the final came from
- **how it was framed**: the crop / punch-in window inside the raw (vertical crops from 16:9 included)
- **whether it was sped up**: a final re-timed to 0.85x–1.3x is detected and matched at that speed
- **what isn't in the raw**: voice-over recorded separately, and b-roll laid over the speaker's voice

It exports an **EDL** and an **FCP7 XML** that open in Premiere Pro, DaVinci Resolve, Final Cut (via XML) or
Avid, pointing at your original full-quality files. It can also render a **BEFORE** video: the untouched raw,
cut, framed and timed exactly like the final, and a **side-by-side** BEFORE | FINAL.

![Rebuilt BEFORE (left of each pair) next to the FINAL, on the synthetic test footage](docs/demo.jpg)
<sub>Three moments from the test suite's synthetic edit. In each pair, the BEFORE rebuilt from the raw (left) sits next to the
final (right): a punch-in, a vertical crop, and a voice-over piece with no picture source (drawn as its waveform).</sub>

## Install

Needs [Node.js](https://nodejs.org) 18.3+ and [ffmpeg](https://ffmpeg.org/download.html) (with ffprobe) on your `PATH`.
There are no npm dependencies.

```sh
npm install -g github:zrgamer/unedit
```

## Use

```sh
unedit final.mp4 A001.mov A002.mov VOICE.wav
```

```
  #    final (s)            raw (s)  source
  1     0.00 →    4.00      4.00  A001.mov  conf 0.91  [crop 304x540@560,100]
  2     4.00 →    7.50     12.00  A002.mov  conf 0.89  [crop 404x719@438,1]
  3     7.50 →    8.27     20.00  A001.mov  conf 0.70  [crop 404x719@438,1]
  4     8.27 →    9.00     21.57  A001.mov  conf 0.77  [crop 404x719@438,1]
  5     9.00 →   15.00     30.00  A001.mov  conf 0.89  [crop 360x639@300,61]
  6    15.00 →   19.00     25.00  A002.mov  conf 0.89  [crop 264x470@700,200]
  7    19.00 →   21.50            —  conf 0.00  [voice-over]

Matched 88% of the final · confidence 88% · verdict: good
```

The output folder (`./unedit-final` here; set it with `-o`) gets:

| File | What |
|---|---|
| `cuts.json` | Every piece of the final: source file, source time, speed, crop window, confidence, flags |
| `edit.edl` | CMX3600 EDL. Crop and confidence are in `*` comment lines |
| `edit.xml` | FCP7 XML: the rebuilt edit on V1, the final on V2 (disabled, for reference), the final's sound on A1/A2 |
| `before.mp4` | With `--before`: the raw footage cut, framed and timed like the final, under the final's sound |
| `side-by-side.mp4` | With `--side-by-side`: BEFORE \| FINAL |

Or point it at a folder; the final is the video with *final*, *export*, *after* or *master* in its name:

```sh
unedit --dir ./shoot-2026-11-03 --side-by-side
```

Options: `-o <folder>`, `--before`, `--side-by-side`, `--cpu` (no GPU encoder), `--json` (print the analysis),
`-q` (quiet). Run `unedit --help` for the full list.

### As a library

```js
import { analyze, renderBefore, toEDL } from "unedit";

const a = await analyze({ final: "final.mp4", raws: ["A001.mov", "A002.mov"], log: console.log });
for (const c of a.cuts) console.log(c.finalStart, c.rawFile, c.rawStart, c.speed, c.window);
```

## How it works

1. **Sound.** Every file's audio becomes a fingerprint: 16 log-spaced speech bands at 100 frames a second, each
   high-passed so music beds, room tone and level changes cancel out and the rhythm of the speech is what's left.
2. **Search.** Short windows of the final are searched across all the raw files (coarse, then refined), giving a
   pool of candidate *(file, time offset)* pairs. A second, close-up pass looks for the short jump-cut pieces
   (0.3–1 s) that the long windows blur over.
3. **Decide.** A Viterbi pass picks one candidate per 10 ms of the final, paying a penalty for every cut, so
   the result is clean segments instead of flicker. Each cut is then moved to the split that best explains both sides.
4. **Speed.** If the final fits the raw better re-timed, the speed is found (coarse grid, then 2.5 s windows to
   tell 1.04x from 1.08x) and the whole search runs again at that speed.
5. **Picture.** Cut points snap to the final's real picture cuts. For each piece, the final frame is searched
   inside the raw over zoom and position (normalised cross-correlation, coarse to fine), which recovers
   punch-ins, reframes and vertical crops. Pieces whose sound matches but whose picture doesn't are b-roll over
   the speaker; pieces whose sound is nowhere in the raw are voice-over.

More detail: [docs/how-it-works.md](docs/how-it-works.md).

## Accuracy

The test suite builds an edit with a known answer (two raw clips with speech-like sound, a final with punch-ins,
a 9:16 crop from 16:9, jump cuts of 0.7 and 0.8 s, a colour grade, a music bed and a voice-over piece) and checks it:

| Case | Source file + source time right (±0.1 s) | Picture cuts | Crop windows |
|---|---|---|---|
| Final at normal speed | 99.7% of the final | exact to the frame (the jump cut with no picture change: 2 frames off) | within 2 px |
| Whole final sped up 1.08x | 89.3% (±0.15 s); speed found as 1.075x (1.065x with the macOS ffmpeg build) | — | — |

Real footage is messier than this test, and also easier in one way: real speech is more distinctive than synthetic
syllables. Bug reports with numbers are very welcome.

## Limits

- Matching needs **sound**: the final and the raw files must share the speaker's audio (camera or lav). Silent
  b-roll can't be placed by sound; it is reported as b-roll / voice-over instead.
- One speed for the whole final. Per-clip speed ramps aren't modelled yet.
- The XML carries cuts and sources only; crop windows and speed are in `cuts.json` and the EDL comments.
- EDL source timecode counts from 00:00:00:00 at the start of each file; embedded camera timecode is ignored.

## Roadmap

- Crop and speed as motion / time-remap effects in the XML
- OpenTimelineIO export
- Per-piece speed (ramps)
- Picture-only matching for silent b-roll

## Contributing

Issues and pull requests are welcome; see [CONTRIBUTING.md](CONTRIBUTING.md). `npm test` runs everything
(needs ffmpeg; about a minute).

## License

[MIT](LICENSE)
