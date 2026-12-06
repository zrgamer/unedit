# Changelog

## 0.1.1 (2026-12-06)

- Speed detection: the 2.5 s windows now always check the whole speed grid, so a sped-up final is found on every ffmpeg build (it was missed on macOS)
- The speed evidence is printed in the log
- CI on Linux and macOS, Node 20 and 22

## 0.1.0 (2026-12-06)

First public release.

- Sound matching of a final against any number of raw files, with jump-cut and speed (0.85x–1.3x) detection
- Framing recovery: crop / punch-in window per piece, for any aspect ratio
- Voice-over and b-roll-over-voice detection
- Exports: `cuts.json`, CMX3600 EDL, FCP7 XML
- Renders: BEFORE (raw rebuilt like the final) and BEFORE | FINAL side by side, GPU encoders when available
- Synthetic end-to-end test suite with a known answer
