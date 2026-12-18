# Performance and memory

Everything on this page was measured with the commands shown, on one machine. Your numbers will differ with the CPU, the disk
and the file format. The shape of them will not: the threshold scan is fast and limited by reading the file, voice detection is
limited by the CPU and takes time proportional to the length of the recording, and memory grows with the length of the audio once
it is decoded.

## Speed

The table below is written by `scripts/bench-cli.mjs`, which runs the built command line (`dist/cli.js`) the way you would, one
command per process.

<!-- prettier-ignore-start -->
<!-- bench:start -->

Measured 2026-12-19 with @mediawisp/silence-remover-mcp 0.1.0 on Apple M2 Pro, 10 cores, 16 GB RAM, darwin/arm64, Node v26.7.0.
Each figure is the median of 3 runs, one command per process, wall-clock time from start to exit. The one-minute load average was 8.1 at the start and 4.8 at the end: other programs were running, so an idle machine may be a little faster.

### WAV files (read directly, no other program involved)

| Recording | Command | Wall time | Speed | Removed |
|---|---|---:|---:|---:|
| 60 min mono, 16 kHz WAV | `analyze` | 0.26 s | 13754x real time | 34 % |
| 60 min mono, 16 kHz WAV | `analyze --mode vad` | 40.2 s | 90x real time | 34 % |
| 60 min mono, 16 kHz WAV | `remove` | 0.47 s | 7714x real time | 34 % |
| 60 min mono, 16 kHz WAV | `remove --mode vad` | 40.3 s | 89x real time | 34 % |
| 60 min stereo, 44.1 kHz WAV | `analyze` | 0.99 s | 3653x real time | 35 % |
| 60 min stereo, 44.1 kHz WAV | `analyze --mode vad` | 49.9 s | 72x real time | 34 % |
| 60 min stereo, 44.1 kHz WAV | `remove` | 2.33 s | 1546x real time | 35 % |
| 60 min stereo, 44.1 kHz WAV | `remove --mode vad` | 48.4 s | 74x real time | 34 % |

### MP3 through ffmpeg 8.1.2 (decoded to a temporary file first; "remove" also encodes an MP3 at 192 kbit/s)

| Recording | Command | Wall time | Speed | Removed |
|---|---|---:|---:|---:|
| 30 min stereo 44.1 kHz MP3 | `analyze` | 2.51 s | 717x real time | 35 % |
| 30 min stereo 44.1 kHz MP3 | `analyze --mode vad` | 26.1 s | 69x real time | 34 % |
| 30 min stereo 44.1 kHz MP3 | `remove` | 12.6 s | 142x real time | 35 % |
| 30 min stereo 44.1 kHz MP3 | `remove --mode vad` | 34.2 s | 53x real time | 34 % |

<!-- bench:end -->
<!-- prettier-ignore-end -->

How to read it:

- **Speed** is the length of the recording divided by the wall-clock time of the whole command: starting Node, reading or
  decoding the file, detecting, and (for `remove`) writing the result. `80x real time` means an hour of audio takes 45 seconds.
- **`analyze`** reads and detects but writes nothing. **`remove`** also writes the shortened file.
- **Threshold mode** (the default) looks at the level of every sample. **`--mode vad`** first mixes the recording down to mono and
  resamples it to 16 kHz, then runs the Silero voice-detection network over every 32 ms window. The network costs the same per minute
  of audio whatever the original sample rate; the mixing and resampling are why 44.1 kHz stereo takes longer than 16 kHz mono.
- **Removed** is the share of the recording that was cut. The recordings are the same 16-second clip of synthesized speech with
  three pauses, repeated to the length shown, so both modes find about the same third to cut. They are not a claim about your
  recordings: how much gets cut depends on how much silence there is.
- **MP3 through ffmpeg**: formats other than WAV need [ffmpeg](https://ffmpeg.org/) on the `PATH`. It decodes the file to a
  temporary WAV, which is the extra time compared with reading a WAV directly. For `remove`, the output is encoded again as MP3.

### Reproduce it

```bash
git clone https://github.com/mediawisp/silence-remover-mcp && cd silence-remover-mcp
npm ci && npm run build
node scripts/bench-cli.mjs --say                  # macOS: speech from the system voice, needs ffmpeg
node scripts/bench-cli.mjs --speech clip.wav      # any short recording of speech with a few pauses, needs ffmpeg
node scripts/bench-cli.mjs --wav episode.wav      # time one file of your own
node scripts/bench-cli.mjs --say --write          # also rewrite the table above
```

Without `--say` or `--speech` the recordings are synthetic tones shaped like syllables. The speeds are still right (every stage
costs the same whatever the audio is) but voice detection does not take them for speech, so the "Removed" column means nothing.

### Voice detection on its own

The voice-detection network is a pure-TypeScript port of Silero VAD v6 (no ONNX runtime, no Python). Its speed without file
reading, resampling or writing is measured by `scripts/bench-vad.mjs`:

<!-- prettier-ignore-start -->
<!-- vad:start -->
Measured 2026-12-19 on the same machine, with the same other programs running (one-minute load average 4.4 before and 4.6 after):

```text
$ node scripts/bench-vad.mjs 600 5
18750 windows of 512 samples, 5 run(s): 107.3, 108.2, 108.6, 109.0, 109.9x real time
600 s of audio, median 108.6x real time, one hour in 33 s (node v26.7.0, darwin/arm64)
```

<!-- vad:end -->
<!-- prettier-ignore-end -->

That is the network alone, on 16 kHz mono. The command line is slower than this because it also reads the file, mixes it down and
resamples it to 16 kHz (stereo at 44.1 kHz or 48 kHz costs the most), cuts, and writes: the gap between this number and the table
above.

## Memory

A recording is decoded to 32-bit float samples and held in memory, so the memory needed is the decoded size plus a roughly
constant amount for the program itself. Before it starts, the tool estimates what a file needs and refuses with a clear message
instead of running out of memory halfway:

```
estimated peak = decoded audio x 1.05 + 288 MiB        (decoded audio = frames x channels x 4 bytes)
default limit  = 40 % of the machine's RAM, between 1 and 8 GB
```

Raise or lower the limit with `MEDIAWISP_MAX_MEMORY_MB` (or `--max-memory-mb`). The estimate is deliberately on the safe side. These
are the peaks measured on the same machine for whole `remove` runs, read from `/usr/bin/time -l` as the larger of "maximum resident
set size" and "peak memory footprint":

| Recording                                   | Decoded audio | Measured peak, threshold | Measured peak, voice detection | Estimate used for the limit |
| ------------------------------------------- | ------------: | -----------------------: | -----------------------------: | --------------------------: |
| 10 min stereo 44.1 kHz WAV                  |       202 MiB |                  344 MiB |                        408 MiB |                     500 MiB |
| 30 min stereo 44.1 kHz WAV                  |       606 MiB |                  755 MiB |                        817 MiB |                     924 MiB |
| 60 min stereo 44.1 kHz WAV                  |      1210 MiB |                 1322 MiB |                       1378 MiB |                    1558 MiB |
| 60 min mono 16 kHz WAV                      |       219 MiB |                  319 MiB |                        319 MiB |                     518 MiB |
| 60 min mono 48 kHz WAV                      |       658 MiB |                  803 MiB |                        822 MiB |                     979 MiB |
| 30 min stereo 44.1 kHz MP3 (through ffmpeg) |       606 MiB |                  688 MiB |                        772 MiB |                     924 MiB |

`tests/unit/engine/memory.test.ts` holds these measurements and fails if the estimate ever drops below any of them (with a 10 %
margin) or becomes more than twice as pessimistic as any of them.

With the default limit, a machine with 16 GB of RAM (6.4 GB limit) takes up to about 295 minutes of stereo 44.1 kHz audio in one
file. `mediawisp-silence doctor` shows the limit on your machine. A file that does not fit is refused with the number of minutes
that would, plus an `ffmpeg -f segment` command to split it.
