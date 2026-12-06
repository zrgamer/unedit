# Changelog

## 0.1.0 (2026-12-06)

First public release.

- Sound matching of a final against any number of raw files, with jump-cut and speed (0.85x–1.3x) detection
- Framing recovery: crop / punch-in window per piece, for any aspect ratio
- Voice-over and b-roll-over-voice detection
- Exports: `cuts.json`, CMX3600 EDL, FCP7 XML
- Renders: BEFORE (raw rebuilt like the final) and BEFORE | FINAL side by side, GPU encoders when available
- Synthetic end-to-end test suite with a known answer
