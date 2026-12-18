# Silence Remover MCP: remove silence from local audio with your AI tool or the command line

[![npm](https://img.shields.io/npm/v/@mediawisp/silence-remover-mcp)](https://www.npmjs.com/package/@mediawisp/silence-remover-mcp)
[![CI](https://github.com/mediawisp/silence-remover-mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/mediawisp/silence-remover-mcp/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

**Cut the dead air out of podcasts, narration, interviews and lectures, on your own machine.** One package, three ways to use it:

- an **MCP server** that lets Claude, Cursor, Codex, VS Code and other AI tools analyze and trim your local recordings,
- a **command line** (`mediawisp-silence`) for scripts, pipelines and whole folders,
- an **Agent Skill** that tells an agent which settings to pick and what to say about the result.

Nothing is uploaded: there are no network requests and no telemetry. Speech is found by [Silero VAD](https://github.com/snakers4/silero-vad)
v6 ported to plain TypeScript (no Python, no ONNX runtime), the 1.2 MB model is in the package, and there is nothing else to install.
The original file is never touched, and an existing file is never overwritten. MIT licensed.

It is the engine of the browser audio silence remover at [MediaWisp](https://mediawisp.com/), packaged for automation.

- [Quick start](#quick-start)
- [Add it to your AI tool](#add-it-to-your-ai-tool)
- [Tools](#tools)
- [Command line](#command-line)
- [Settings](#settings)
- [Formats and ffmpeg](#formats-and-ffmpeg)
- [Speed and memory](#speed-and-memory)
- [Browser version or this package?](#browser-version-or-this-package)
- [Privacy and security](#privacy-and-security)
- [Troubleshooting](#troubleshooting)
- [Development](#development) and [License](#license)

## Quick start

You need [Node.js](https://nodejs.org/) 22 or newer. No install step: `npx` fetches the package the first time.

```bash
# What can it do?
npx -y @mediawisp/silence-remover-mcp presets

# Shorten the long pauses in a recording. Writes episode.trimmed.wav next to it; episode.wav is not touched.
npx -y @mediawisp/silence-remover-mcp remove episode.wav
```

```text
/Users/you/Recordings/episode.wav
Input      15.8 s, wav, 22050 Hz, mono
Settings   preset natural-podcast; volume threshold -40 dBFS; pauses of 700 ms or more are shortened to 300 ms
Result     10.4 s instead of 15.8 s: 5.4 s removed (34.2%) in 3 cuts, the longest 2.1 s

Cuts:
  1  0:01.230 - 0:02.750  1.5 s
  2  0:07.030 - 0:09.130  2.1 s
  3  0:12.830 - 0:14.610  1.8 s

Wrote /Users/you/Recordings/episode.trimmed.wav (447 KB, wav)

Took 12 ms (1327.9x real time).
```

That is a real run on a short synthesized-speech clip (only the two paths are changed). To look first and write nothing, use
`analyze` instead of `remove`. To have it installed as a command: `npm install -g @mediawisp/silence-remover-mcp`, which gives you
`silence-remover-mcp` and the shorter `mediawisp-silence`.

## Add it to your AI tool

The server speaks MCP over stdio. Every MCP client takes the same three facts, a command, its arguments and a name:

```json
{
  "mcpServers": {
    "silence-remover": {
      "command": "npx",
      "args": ["-y", "@mediawisp/silence-remover-mcp"]
    }
  }
}
```

| Tool           | Where it goes                                                                                                                                       |
| -------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| Claude Desktop | Settings → Developer → Edit Config opens `claude_desktop_config.json`; add the entry under `mcpServers` and restart.                                |
| Claude Code    | `claude mcp add silence-remover -- npx -y @mediawisp/silence-remover-mcp`                                                                           |
| Cursor         | `.cursor/mcp.json` in a project, or `~/.cursor/mcp.json` for every project: the JSON above.                                                         |
| Codex          | `~/.codex/config.toml`: `[mcp_servers.silence-remover]`, then `command = "npx"` and `args = ["-y", "@mediawisp/silence-remover-mcp"]`.              |
| VS Code        | `.vscode/mcp.json`: `{ "servers": { "silence-remover": { "type": "stdio", "command": "npx", "args": ["-y", "@mediawisp/silence-remover-mcp"] } } }` |
| Anything else  | Any MCP client that can start a stdio server: the command is `npx`, the arguments are `-y @mediawisp/silence-remover-mcp`.                          |

The menus move around between versions of these tools; their MCP documentation has the current steps. Then ask in plain words:

- "Analyze `~/Recordings/episode-42.wav` and tell me how much silence it has."
- "Shorten the long pauses in that file, keep it natural, and save the cut list as JSON."
- "Clean every WAV in `~/Recordings/raw` into `~/Recordings/clean` with the tight-narration preset."
- "This interview has a fan humming under it. Remove the silence using voice detection."

The agent calls `analyze_silence` first, which changes nothing, then `remove_silence` or `batch_remove_silence`, and reports the numbers.

### Agent Skill

The tools work without it. The skill makes agents better at using them: when to pick which mode, how to read `needsReview`, what is
and is not the job of a silence remover (noise reduction and loudness are not), and how to report the result.

```bash
npx skills add mediawisp/silence-remover-mcp
```

Or copy [`skills/audio-silence-remover`](skills/audio-silence-remover/SKILL.md) into your agent's skills folder, for example
`~/.claude/skills/`, `~/.codex/skills/` or `~/.cursor/skills/`.

## Tools

| Tool                   | What it does                                                                                                                                                                                   | Writes                           |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------- |
| `list_presets`         | The presets, the three detection modes with advice on when to use each, and the allowed range of every setting.                                                                                | nothing                          |
| `analyze_silence`      | Finds the silences and reports what removing them would do: seconds and percent removed, the cuts, the noise floor, whether the result is worth a look. Can return or save the cut list (EDL). | only the cut list, when asked    |
| `remove_silence`       | Writes a new file with the silences removed or shortened. `dryRun` plans it without writing audio.                                                                                             | a new file, never over another   |
| `batch_remove_silence` | The same for a folder or a list of files, one after another. A file that fails does not stop the rest; the report lists what was done, skipped and failed.                                     | new files, never over other ones |

Every result has a one-sentence `summary` to quote and the numbers behind it. Settings and result fields are in
[`reference.md`](skills/audio-silence-remover/reference.md), and `list_presets` returns the same as data.

**When is a result "worth a look"?** `needsReview` is true when more than 40% of the recording would be removed, or when the
automatic noise-floor estimate is uncertain. A person should listen to those cuts. The agent is told to say so, once, and to point to a
waveform where they can be checked and heard: the [MediaWisp online audio silence remover](https://mediawisp.com/) runs in the
browser, locally, with A/B listening and per-cut keep and protect.

## Command line

The same engine, for people and for scripts. Replace `npx -y @mediawisp/silence-remover-mcp` by `mediawisp-silence` if you installed it.

```bash
# See what would happen. Nothing is written except the cut list you ask for.
npx -y @mediawisp/silence-remover-mcp analyze episode.wav
npx -y @mediawisp/silence-remover-mcp analyze episode.wav --mode vad --edl cuts.json

# Write a new file: episode.trimmed.wav by default, or the name and format you give.
npx -y @mediawisp/silence-remover-mcp remove episode.wav --preset tight-narration
npx -y @mediawisp/silence-remover-mcp remove interview.mp3 --mode vad -o interview-clean.mp3

# A whole folder, one file after another.
npx -y @mediawisp/silence-remover-mcp batch ./raw --out-dir ./clean --mode auto-noise-floor

# Check the installation, or start the MCP server by hand.
npx -y @mediawisp/silence-remover-mcp doctor
npx -y @mediawisp/silence-remover-mcp mcp
```

| Command          | Does                                                                                                                                                         |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `analyze <file>` | Reports the silences and what removing them would do. Changes nothing.                                                                                       |
| `remove <file>`  | Writes a new file with the silences removed or shortened. Never replaces a file.                                                                             |
| `batch <folder>` | Runs `remove` on every audio or video file in a folder (sub-folders are not searched), or on the files you list.                                             |
| `presets`        | Shows the presets, the detection modes and the allowed ranges.                                                                                               |
| `doctor`         | Checks Node, ffmpeg, the bundled voice model and the memory limit.                                                                                           |
| `mcp`            | Starts the MCP server on stdin and stdout. With no command at all, it starts when stdin is a pipe (how AI tools launch it) and shows the help in a terminal. |

- `--json` prints the result as JSON, with the same fields the MCP tools return, and nothing else on stdout. `-q` removes the progress line.
- Exit codes: `0` done, `1` failed (the message says why, with a hint), `2` wrong usage, `130` interrupted.
- Numbers that start with a minus sign work as you would hope: `--threshold -40`.
- Cut lists: `--edl cuts.json` or `--edl cuts.csv`. The source file name is left out unless you add `--include-file-name`.
- An output that already exists is an error, not an overwrite. `--force` replaces an earlier result (never the input).
- Environment: `MEDIAWISP_FFMPEG` and `MEDIAWISP_FFPROBE` (paths, when they are not on the `PATH`), `MEDIAWISP_MAX_MEMORY_MB`
  (the most memory one file may need), `MEDIAWISP_DEBUG=1` (stack traces for bug reports).

## Settings

Start with the defaults: preset `natural-podcast`, mode `threshold`, operation `shorten`. Every setting is optional and range-checked.

| Preset                      | Threshold | Pauses of at least | Are shortened to | Padding | Fade | For                                                      |
| --------------------------- | --------: | -----------------: | ---------------: | ------: | ---: | -------------------------------------------------------- |
| `natural-podcast` (default) |  -40 dBFS |             700 ms |           300 ms |   80 ms | 5 ms | Podcasts and interviews: keeps breath and natural pauses |
| `tight-narration`           |  -35 dBFS |             350 ms |           160 ms |   40 ms | 5 ms | Voice-overs and tutorials: crisp pacing                  |
| `gentle-interview`          |  -45 dBFS |            1000 ms |           450 ms |  120 ms | 5 ms | Quiet speakers: keeps the longer pauses                  |

| Mode               | How pauses are found                                                                              | Use it for                                                     | Speed   |
| ------------------ | ------------------------------------------------------------------------------------------------- | -------------------------------------------------------------- | ------- |
| `threshold`        | Anything quieter than `--threshold` for at least `--min-silence`.                                 | Clean recordings in a quiet room.                              | fastest |
| `auto-noise-floor` | Measures the recording's own noise floor and sets the threshold just above it, with a confidence. | Unknown level or quality, and batches of mixed recordings.     | fast    |
| `vad`              | Silero VAD v6: anything that is not speech is a pause. Tune it with `--vad-sensitivity` (0 to 1). | Steady background noise, hiss or quiet music under the speech. | slower  |

Do not use `vad` on music, singing or sound effects you want to keep: they are not speech, so they would be cut.

Operations: `shorten` (default) leaves a short natural pause where a long one was, `remove` cuts pauses out completely (abrupt, use it
on purpose), `trim-ends` only trims the start and the end. Ranges: threshold -70 to -15 dBFS, minimum pause 100 to 5000 ms, kept pause
0 to 1000 ms, padding 0 to 300 ms, fade 0 to 20 ms. `npx -y @mediawisp/silence-remover-mcp presets` prints all of it.

Not what this is for: reducing background noise, loudness normalization, compression or EQ, and editing a video timeline. Denoise
first, then trim the silence, then normalize.

## Formats and ffmpeg

- **WAV** (8, 16, 24 and 32-bit PCM, 32 and 64-bit float, mono or stereo) is read and written directly. Output is 16-bit PCM.
- **MP3, M4A, FLAC, OGG, Opus, AAC and video files** are read, and **MP3, M4A and FLAC** are written, through the `ffmpeg` that is
  already on your machine. The package does not ship it and does not download anything. It finds `ffmpeg` and `ffprobe` on the
  `PATH`, or where `MEDIAWISP_FFMPEG` and `MEDIAWISP_FFPROBE` point.

Install ffmpeg with `brew install ffmpeg` (macOS), `sudo apt install ffmpeg` (Debian, Ubuntu) or `winget install Gyan.FFmpeg`
(Windows). Without it, WAV still works, and any other file gets an error that says how to fix it. `doctor` shows what was found.

The file is decoded to a temporary WAV in a private folder that is removed afterwards. ffmpeg is started with an argument list (never
through a shell), with the network switched off, and under a time limit.

## Speed and memory

All of it is measured, with `scripts/bench-cli.mjs`, on one machine (Apple M2 Pro, 10 cores, 16 GB, Node 26): the built command
line, one command per process, the median of three runs, on recordings of synthesized speech with pauses, while the usual desktop
programs were running. **Speed** is the length of the recording divided by the time the whole command took, so 80x means an hour in
45 seconds.

| Recording                   | Command              | Wall time |           Speed | Removed |
| --------------------------- | -------------------- | --------: | --------------: | ------: |
| 60 min stereo, 44.1 kHz WAV | `analyze`            |    0.99 s | 3653x real time |    35 % |
| 60 min stereo, 44.1 kHz WAV | `analyze --mode vad` |    49.9 s |   72x real time |    34 % |
| 60 min stereo, 44.1 kHz WAV | `remove`             |    2.33 s | 1546x real time |    35 % |
| 60 min stereo, 44.1 kHz WAV | `remove --mode vad`  |    48.4 s |   74x real time |    34 % |
| 30 min stereo 44.1 kHz MP3  | `analyze`            |    2.51 s |  717x real time |    35 % |
| 30 min stereo 44.1 kHz MP3  | `analyze --mode vad` |    26.1 s |   69x real time |    34 % |
| 30 min stereo 44.1 kHz MP3  | `remove`             |    12.6 s |  142x real time |    35 % |
| 30 min stereo 44.1 kHz MP3  | `remove --mode vad`  |    34.2 s |   53x real time |    34 % |

Threshold mode is limited by reading the file. Voice detection mixes the audio down, resamples it to 16 kHz and runs a neural network
over every 32 ms of it, so on this machine it takes roughly a minute per hour of recording. The details, the method and how to repeat
it on your machine are in [`docs/performance.md`](docs/performance.md).

Audio is held in memory as 32-bit samples. Before reading a file, the program estimates what it needs (the decoded audio plus a
little under 300 MiB). If that would not fit in the limit, by default 40% of the RAM (between 1 and 8 GB), it refuses with the
numbers and a way to split the file. An hour of stereo 44.1 kHz audio needs about 1.4 GB. `MEDIAWISP_MAX_MEMORY_MB` changes the limit.

## Browser version or this package?

They run the same detection code and the same presets. They are good at different things, and neither uploads your audio.

|               | [MediaWisp in the browser](https://mediawisp.com/)                                                                           | This package                                                                            |
| ------------- | ---------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| Where it runs | In a browser tab, on your device                                                                                             | On your machine, from a terminal or an AI tool                                          |
| Setup         | None                                                                                                                         | Node.js 22 or newer; ffmpeg for formats other than WAV                                  |
| Best for      | Looking and listening: waveform, A/B listening between original and result, keep or protect single cuts, drag the boundaries | Automation: scripts, pipelines, batches, and AI agents that do the work and report back |
| Several files | A batch queue with ZIP export                                                                                                | A folder or a list of files from the command line, or from an agent                     |
| Input formats | MP3, WAV, M4A / AAC, FLAC, Ogg Vorbis, Opus                                                                                  | WAV directly; MP3, M4A, FLAC, OGG, Opus, AAC and video files through ffmpeg             |
| Output        | WAV, MP3, cut lists (JSON, CSV), ZIP                                                                                         | WAV, MP3, M4A, FLAC, cut lists (JSON, CSV)                                              |
| Detection     | Volume threshold, automatic noise floor, voice detection                                                                     | The same three, with the same presets                                                   |
| Cost          | Free, no account                                                                                                             | Free, MIT licensed                                                                      |

A sensible split: let the agent or the script do the bulk, and open a result that is flagged `needsReview` in the browser to check it
by ear. There are guides on the site for [removing silence from a podcast](https://mediawisp.com/guides/remove-silence-from-podcast)
and for [choosing between silence removers](https://mediawisp.com/guides/silence-remover-comparison), and a
[batch silence remover](https://mediawisp.com/batch-silence-remover) for many files at once without installing anything.

## Privacy and security

- **No network.** The package makes no requests and sends no telemetry: no file names, no paths, no audio, no usage counts. It
  does not look for updates. The only other program it ever starts is `ffmpeg`, and ffmpeg is told not to use the network either.
- **Your files are safe.** The input is only read. Results go to a new name, or the one you give, and an existing file is never
  replaced (only the command line can be told to replace an earlier result, with `--force`). A result is written to a hidden temporary
  file next to its destination and moved into place, so the final name only ever holds a complete file.
- **No shell.** ffmpeg is started with an argument list, absolute paths and a time limit. Nothing is ever built as a command string.
- **Nothing to install but this.** The MCP SDK and its helpers are built into the package, so installing it fetches one package.
  Their licenses are in [`THIRD-PARTY-NOTICES.md`](THIRD-PARTY-NOTICES.md).
- **Limits.** The program can read any file its user can read and create files anywhere its user can write, like any command line
  tool, and an AI tool that calls it can ask for that. It does not delete or overwrite. To confine it, see below, and
  [`SECURITY.md`](SECURITY.md) for what it can and cannot protect you from.

You do not have to take this on trust. The test suite checks it on the built package, and you can repeat the checks.

```bash
# Install it once, so that the command is on your PATH.
npm install -g @mediawisp/silence-remover-mcp

# macOS: run it with every network call refused by the operating system.
sandbox-exec -p '(version 1)(allow default)(deny network*)' mediawisp-silence remove episode.wav

# Linux: the same, in an empty network namespace (needs unprivileged user namespaces).
unshare --map-root-user --net mediawisp-silence remove episode.wav

# Node's permission model (--experimental-permission before Node 22.13): the program may read its own package and this folder,
# may write to this folder, and may start no other program (so WAV only). pwd -P gives real paths, which the model needs
# where a folder such as /tmp is a symbolic link.
PKG="$(cd "$(npm root -g)/@mediawisp/silence-remover-mcp" && pwd -P)"
HERE="$(pwd -P)"
node --permission --allow-fs-read="$PKG" --allow-fs-read="$HERE" --allow-fs-write="$HERE" "$PKG/dist/cli.js" remove episode.wav
```

## Troubleshooting

| You see                                   | Do                                                                                                                                                                |
| ----------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Error (ffmpeg-missing)`                  | The file is not a WAV, and ffmpeg was not found. Install it (see [Formats and ffmpeg](#formats-and-ffmpeg)) or convert the file to WAV.                           |
| `Error (output-exists)`                   | A result with that name is already there. Choose another `-o`, remove the old one yourself, or pass `--force`.                                                    |
| `Error (too-large)`                       | The recording needs more memory than allowed. Split it (the message has the ffmpeg command), or raise `MEDIAWISP_MAX_MEMORY_MB`.                                  |
| Too much is cut                           | Look at `analyze` first. Raise `--min-silence` or `--keep-pause`, lower `--threshold` (for example to `-45`), or use the `gentle-interview` preset.               |
| Too little is cut                         | Lower `--min-silence`, raise `--threshold` (for example to `-35`), or use `tight-narration`. With steady background noise try `--mode auto-noise-floor` or `vad`. |
| Music or sound effects disappear          | Do not use `--mode vad` on them: anything that is not speech is treated as a pause.                                                                               |
| The AI tool says the server did not start | Run `npx -y @mediawisp/silence-remover-mcp doctor` in a terminal. The tool needs `node` and `npx` on the PATH it starts programs with.                            |

## Development

```bash
git clone https://github.com/mediawisp/silence-remover-mcp
cd silence-remover-mcp
npm ci
npm run check       # lint, types, formatting, unit tests
npm run test:e2e    # builds the package, installs the packed tarball into a clean folder, drives it over MCP and the CLI,
                    # and checks that the license notices match what is bundled
```

`src/core` is the audio engine shared with the browser version: pure TypeScript, no browser and no Node APIs, copied from the web app
byte for byte (`npm run verify-core` fails if anyone edits those files by hand). `src/engine` adds files, ffmpeg and memory limits,
and `src/cli` and `src/mcp` are the two front ends. [`RELEASING.md`](RELEASING.md) describes how a release is made, and
[`CHANGELOG.md`](CHANGELOG.md) what changed.

## License

[MIT](LICENSE). The voice model is [Silero VAD](https://github.com/snakers4/silero-vad) by the Silero Team, also MIT
([`assets/SILERO-LICENSE.txt`](assets/SILERO-LICENSE.txt)); everything bundled into the package is listed in
[`THIRD-PARTY-NOTICES.md`](THIRD-PARTY-NOTICES.md).

Made by the team behind [MediaWisp's free local media tools](https://mediawisp.com/).
