# Security

## Reporting a vulnerability

Please do not open a public issue for a security problem. Report it privately instead:

- on GitHub, use **Security → Report a vulnerability** on this repository, or
- write to [hello@mediawisp.com](mailto:hello@mediawisp.com) with "silence-remover-mcp security" in the subject.

Say what you found, how to reproduce it (a command line, or a file and the settings used), and which version
(`silence-remover-mcp --version`) you ran it with. We will confirm that we received it, work on a fix, and credit you in the release
notes if you want that. Only the latest release is supported.

## What this program does and does not do

It reads audio files that you name and writes new audio files and cut lists that you name (or the default name next to the input).

- **It makes no network requests and sends no telemetry.** If you ever see it do so, that is a bug, and a security bug.
- **It never changes or deletes an input file**, and never replaces an existing output file. Only the command line can be told to
  replace an earlier result, with `--force`; the MCP tools cannot, and the input itself is never replaced, whatever you pass.
  Results are written to a temporary file next to the destination and moved into place.
- **It starts no other program than `ffmpeg` and `ffprobe`**, and only to read or write MP3, M4A, FLAC, OGG, Opus, AAC and video
  files. They are started with an argument list and never through a shell, with absolute paths, with their network protocols turned
  off, with a time limit, and with the output of ffprobe checked against a list of formats before anything is decoded.
- **It refuses a file that would not fit in memory** instead of running out of it. This is judged from the file's header, or from
  what ffprobe reports, before any audio is read or decoded; when ffprobe does not know the length, ffmpeg's output is capped.
- **It has no dependencies to install.** The MCP SDK and its helpers are bundled into the package at build time, pinned to exact
  versions, and listed with their licenses in `THIRD-PARTY-NOTICES.md`.

The test suite checks these properties on the built package rather than only on the source (`tests/unit/security-static.test.ts`,
`tests/e2e/security.e2e.test.ts`): an audit of the source with the TypeScript compiler, a run with the network switched off for the
whole process, a run under Node's permission model with access to nothing but the files involved, and a look inside the packed
tarball. The README shows how to repeat the network and permission checks on your own machine.

## What it cannot protect you from

- **It can read any file its user can read, and create files anywhere its user can write.** An AI tool that calls it can therefore
  ask it to read or create files anywhere that user can. It will not overwrite or delete anything, but a new file can still fill a
  disk or land where you did not expect it. To confine it, run the MCP server in a container, under a separate user, or under
  Node's permission model (see the README).
- **Audio files are untrusted input.** WAV files are parsed by this program. Every other format is decoded by the `ffmpeg` on your
  machine, so a flaw in that ffmpeg is a flaw you already have. Keep it up to date.
- **A very long recording needs a lot of memory.** The limit is 40 % of the machine's RAM unless you change it
  (`MEDIAWISP_MAX_MEMORY_MB`). Other programs on the machine are not counted.

If you think something here is a weakness that should be closed, that is worth a report even if it is not on this list.
