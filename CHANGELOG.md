# Changelog

All notable changes to this project are written here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/)
and the version numbers follow [Semantic Versioning](https://semver.org/).

## [0.1.0] - Unreleased

First release.

### Added

- **MCP server** (stdio) with four tools: `list_presets`, `analyze_silence`, `remove_silence` and `batch_remove_silence`.
  Read-only tools are marked as such, no tool talks to the network, and every result carries a plain-language summary next to
  the numbers.
- **Command line** with the same engine: `analyze`, `remove`, `batch`, `presets`, `doctor` and `mcp`. Installed as
  `silence-remover-mcp` and as the short `mediawisp-silence`. `--json` prints the fields the MCP tools return. Exit codes: 0 done,
  1 failed, 2 wrong usage, 130 interrupted.
- **Agent Skill** at `skills/audio-silence-remover/SKILL.md`: when to use the tools, how to choose between the detection modes,
  what to do when a result is flagged for review, and what the tools are not for.
- **Three detection modes**: volume threshold, automatic noise floor, and voice detection with Silero VAD v6 ported to pure
  TypeScript (no Python, no ONNX runtime; the 1.2 MB model ships in the package).
- **Three presets** (`natural-podcast`, `tight-narration`, `gentle-interview`) and three operations (`shorten`, `remove`,
  `trim-ends`), with every setting range-checked.
- **Cut lists**: the edit decision list as JSON or CSV, written to a file or returned inline. File names are left out unless asked for.
- **Formats**: WAV is read and written directly. MP3, M4A, FLAC, OGG, Opus, AAC and video files are read, and MP3, M4A and FLAC
  are written, through the `ffmpeg` already installed on the machine. It is run with an argument list, never through a shell.
- **Review flag**: a result is marked `needsReview` when more than 40 % of the recording would be removed or the noise floor
  estimate is not confident, so an agent can tell the person to check the cuts.
- **Safety**: the input is never modified, and an existing output is never replaced (only the command line can be told to, with
  `--force`; the MCP tools cannot). Results are written to a temporary file and moved into place, so a half-written file never
  takes the place of an output. A file that would not fit in memory is refused up front, with the numbers and a way to split it.
- **Privacy**: no network requests and no telemetry, checked by an audit of the source and by running the built package with the
  network blocked and with Node's permission model.
- **No dependencies to install**: the MCP SDK and its helpers are bundled into the package, so installing it fetches one package.
  The licenses of everything bundled are in `THIRD-PARTY-NOTICES.md`.
