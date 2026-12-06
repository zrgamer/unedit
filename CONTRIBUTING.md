# Contributing

Thanks for helping. A few things make it easy to say yes to a change:

1. **Open an issue first** for anything bigger than a small fix, so we can agree on the approach.
2. **Keep it dependency-free.** unedit only needs Node.js and ffmpeg; please don't add npm dependencies to the
   core (`src/`). Optional integrations can live behind a separate entry point.
3. **Run `npm test`** before you push. It needs ffmpeg and takes about a minute. If you change matching or
   alignment, say in the PR how the accuracy numbers moved.
4. **Bug reports about wrong matches** are most useful with: the command you ran, `cuts.json`, and what the right
   answer was (which file, which second). If you can share short clips that reproduce it, even better.

## Layout

| Path | What |
|---|---|
| `src/features.mjs` | Audio fingerprint (16 speech bands, 100 fps, high-passed) |
| `src/match.mjs` | Global + close-up search, Viterbi decode, cut refinement, speed detection, cut list |
| `src/align.mjs` | Framing: where the final frame sits inside the raw (zoom + position) |
| `src/analyze.mjs` | The pipeline: sound → cut list → framing → b-roll / voice-over → analysis object |
| `src/render.mjs` | BEFORE and side-by-side renders (ffmpeg) |
| `src/export.mjs` | EDL, FCP7 XML, text table |
| `bin/unedit.mjs` | Command line |
| `test/synth.mjs` | Builds synthetic footage and a final with a known answer |

## Good first issues

- OpenTimelineIO (`.otio`) export
- Crop windows as Basic Motion (scale / position) in the XML
- Speed as a time-remap effect in the XML
- A `--from` / `--to` option to analyse only part of a long final
