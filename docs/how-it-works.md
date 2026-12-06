# How unedit works

The question: given a finished video (the **final**) and the files it was cut from (the **raw**), which piece of
which raw file is on screen at every moment of the final, and how was it framed?

## 1. A fingerprint of the sound

Every file's audio is decoded to 8 kHz mono and turned into a 100-frames-a-second fingerprint
(`src/features.mjs`): a 256-point FFT every 10 ms, and the log energy in 16 log-spaced bands between 150 Hz and
3.8 kHz (the speech range). Each band then has its own one-second moving average subtracted.

That last step matters. A music bed, a different mic gain, a compressor or a room tone shift the band energies
by a slowly changing amount; subtracting the local average cancels them. What is left is the rhythm and spectral
movement of the speech itself, which survives the edit.

## 2. Search

`src/match.mjs`:

- **Coarse global search.** The fingerprints are pooled to 25 fps. Windows of 1.6 s of the final, every 0.2 s,
  are compared with every position of every raw file by normalised cross-correlation (NCC). The best positions
  are refined at the full 100 fps. Each hit is a candidate *(raw file, offset)*.
- **Clustering.** Hits that agree on file and offset (±30 ms) are merged; the strongest 80 candidates are kept.
- **Close-up search.** Talking-head edits are full of jump cuts of 0.3–1 s, which a 1.6 s window blurs over. A
  second pass slides 0.4 s windows over the final and searches only ±3 s around the takes already found nearby.

## 3. Decide: Viterbi over the candidates

For every 10 ms frame of the final and every candidate, a local similarity score is computed (NCC over a short
window). A Viterbi pass then chooses one candidate, or "no match", per frame, paying a fixed penalty for every
switch, so the result is a few clean segments instead of frame-by-frame flicker. Tiny segments are merged away,
and each cut point is moved to the split that best explains the frames on both sides.

## 4. Speed

Editors often speed up talking heads (1.05x–1.15x) to tighten them. After the first pass, windows of the final
are re-timed at a grid of speeds and compared around the takes already found. If a speed other than 1x fits
clearly better, it is refined with longer (2.5 s) windows, where a few percent of drift adds up to a visible
loss, and the search runs again on the re-timed fingerprint.

## 5. Cut list

The segments become a cut list covering the whole final (`buildCutList`): cut points snap to the final's real
picture cuts (ffmpeg scene detection) within 0.3 s, pieces with no match borrow the neighbouring take, and every
piece is clamped inside its raw file.

## 6. Framing

`src/align.mjs`: for each piece, two frames of the final are compared with the raw at the matching time. The
final frame is searched inside the raw over zoom (1x–2.6x of the largest window with the final's aspect ratio)
and position: first with a tiny template over the whole range, then refined twice on bigger templates. The result
is the crop window in the raw's own pixels, a score, and how different the colours are after alignment (how
strong the grade is).

## 7. B-roll and voice-over

Each piece is split at the final's picture cuts, and every shot's picture is checked against the raw at its
window. If the sound matches but the picture doesn't, it is b-roll laid over the speaker. If the sound is nowhere
in the raw, or only matches weakly somewhere unrelated to the neighbouring take, it is voice-over. A sound-only
file (for example `VOICE.wav`) passed as raw is matched like any other, and its pieces are voice-over with a
real source.
