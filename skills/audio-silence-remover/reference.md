# Reference

Details for [SKILL.md](SKILL.md). Every setting is optional.

## Settings

| Tool argument          | CLI flag                           | Allowed                                                  | What it does                                                                            |
| ---------------------- | ---------------------------------- | -------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| `preset`               | `--preset`                         | `natural-podcast`, `tight-narration`, `gentle-interview` | Starting values for the settings below. Changing any of them makes the result `custom`. |
| `mode`                 | `--mode`                           | `threshold`, `auto-noise-floor`, `vad`                   | How pauses are found.                                                                   |
| `operation`            | `--operation`                      | `shorten`, `remove`, `trim-ends`                         | What is done with a pause.                                                              |
| `thresholdDbfs`        | `--threshold`                      | -70 to -15                                               | Level below which audio counts as silence (mode `threshold`). Higher finds more.        |
| `minSilenceMs`         | `--min-silence`                    | 100 to 5000                                              | Shortest pause that is touched.                                                         |
| `retainedPauseMs`      | `--keep-pause`                     | 0 to 1000                                                | How much of a pause `shorten` keeps.                                                    |
| `paddingMs`            | `--padding`                        | 0 to 300                                                 | Audio kept on each side of a cut.                                                       |
| `fadeMs`               | `--fade`                           | 0 to 20                                                  | Fade that smooths each cut.                                                             |
| `vadSensitivity`       | `--vad-sensitivity`                | 0 to 1 (default 0.6)                                     | Mode `vad`: higher keeps more soft speech.                                              |
| `trimHead`, `trimTail` | `--no-trim-head`, `--no-trim-tail` | true or false                                            | Whether the silence at the start or end is trimmed.                                     |

Presets, as `thresholdDbfs` / `minSilenceMs` / `retainedPauseMs` / `paddingMs`: `natural-podcast` -40 / 700 / 300 / 80, `tight-narration` -35 / 350 / 160 / 40, `gentle-interview` -45 / 1000 / 450 / 120. A value outside its range is rejected with `invalid-argument`, not silently corrected.

Other arguments: `remove_silence` takes `outputPath` (the extension picks WAV, MP3, M4A or FLAC), `outputFormat`, `bitrateKbps` (MP3 and M4A), `edlPath`, `edlFormat`, `includeFileName`, `dryRun`, `maxCuts`. `batch_remove_silence` takes `inputPaths` or `inputDir` (one of the two), `extensions`, `outputDir`, `outputFormat`, `bitrateKbps`, `continueOnError`. `analyze_silence` takes `edlFormat`, `includeFileName`, `maxCuts`. Call `list_presets` for the authoritative list.

## Result fields worth reading

| Field                                         | Meaning                                                                                                                                                      |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `summary`                                     | One sentence to quote.                                                                                                                                       |
| `input`                                       | Duration, sample rate, channels, container, and whether ffmpeg decoded it.                                                                                   |
| `result`                                      | `originalSeconds`, `resultSeconds`, `removedSeconds`, `removedPercent`, `cutCount`, `longestCutSeconds`.                                                     |
| `cuts`                                        | `total`, `shown` and `items` (`startSeconds`, `endSeconds`, `durationSeconds`, `position`); `maxCuts` limits the list, `total` is always complete.           |
| `noiseFloor`                                  | `lowConfidence` and its `reason`. Only decides the cuts in mode `auto-noise-floor`; otherwise it is advice.                                                  |
| `speechPercent`                               | Share of the recording that is speech (mode `vad` only).                                                                                                     |
| `needsReview`, `reviewReason`, `reviewAdvice` | True when more than 40% would be removed, or the noise floor estimate is uncertain (mode `auto-noise-floor`). `reviewAdvice` is a sentence ready to pass on. |
| `warnings`                                    | Settings with no effect, a recording that is silent from start to end (nothing is cut), a cut list too large to return inline.                               |
| `outputPath`, `outputBytes`                   | `remove_silence` only: the file written (`null` on a dry run, then see `wouldWritePath`).                                                                    |

## Errors

Failures come back as a tool error with a `code`, a message and usually a hint. What to do:

| Code                                   | Do                                                                                                                                                                                                                                                                       |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `input-not-found`, `input-not-a-file`  | Check the path; use an absolute one. A folder goes to `batch_remove_silence` as `inputDir`.                                                                                                                                                                              |
| `input-unreadable`                     | No permission to read the file. Tell the user.                                                                                                                                                                                                                           |
| `input-empty`, `invalid-audio`         | The file is empty, damaged or not audio. Tell the user; do not retry.                                                                                                                                                                                                    |
| `unsupported-format`                   | The input is not an audio or video format the tools read, or `outputPath` does not end in `.wav`, `.mp3`, `.m4a` or `.flac`.                                                                                                                                             |
| `ffmpeg-missing`                       | WAV works without ffmpeg. For the other formats tell the user to install it (macOS `brew install ffmpeg`, Debian or Ubuntu `sudo apt install ffmpeg`, Windows `winget install Gyan.FFmpeg`), or to set `MEDIAWISP_FFMPEG` to the binary, or offer to work on a WAV copy. |
| `ffmpeg-failed`                        | ffmpeg could not decode or encode the file; show the message.                                                                                                                                                                                                            |
| `too-large`                            | The recording needs more memory than allowed. Split it into parts (the hint has the ffmpeg command). By default one file may use 40% of the RAM (between 1 and 8 GB); `MEDIAWISP_MAX_MEMORY_MB` changes the limit.                                                       |
| `output-exists`                        | Choose another `outputPath`. Never delete the user's file to make room.                                                                                                                                                                                                  |
| `output-is-input`, `output-unwritable` | Choose a different `outputPath` in a folder that can be written to, with enough free disk space.                                                                                                                                                                         |
| `invalid-argument`                     | A setting is out of range or misspelled; the message names it and the allowed values.                                                                                                                                                                                    |
| `empty-result`                         | Everything would be removed. Use a lower `thresholdDbfs`, a larger `minSilenceMs`, or `trim-ends`.                                                                                                                                                                       |
| `cancelled`                            | The user cancelled; nothing was written.                                                                                                                                                                                                                                 |
| `vad-model-invalid`                    | The installation is damaged (the bundled voice model is missing or altered). Only mode `vad` is affected; other modes still work. Tell the user to reinstall: `npx -y @mediawisp/silence-remover-mcp@latest doctor` checks it.                                           |
| `internal`                             | An unexpected bug. Show the message to the user and suggest reporting it at https://github.com/mediawisp/silence-remover-mcp/issues.                                                                                                                                     |

## Cut list formats

- JSON: `timebase` (the sample rate; ranges are half-open frame intervals `[startFrame, endFrame)`), `source` (frames, channels, duration), `config` (the settings used), `removeRanges` (each with `startFrame`, `endFrame`, `startSeconds`, `endSeconds`, `durationSeconds`) and `result`. The source file name is only included with `includeFileName`.
- CSV: header `index,start_frame,end_frame,start_seconds,end_seconds,duration_seconds,sample_rate`, one row per cut.

Ranges are what is removed from the original, in frames (samples per channel) of the original recording.
