import { LIMITS } from '../core/audio';
import { BITRATES, DEFAULT_BITRATE_KBPS, DEFAULT_MAX_CUTS, MAX_CUTS_LIMIT, MEMORY_ENV } from '../engine';
import { VERSION, WEBSITE } from '../version';

export const BIN = 'silence-remover-mcp';

const range = (key: keyof typeof LIMITS): string => `${LIMITS[key].min} to ${LIMITS[key].max}`;

const DETECTION_HELP = `Settings (every one is optional; the default preset is natural-podcast):
  --preset <name>          natural-podcast | tight-narration | gentle-interview
  --mode <mode>            threshold (default) | auto-noise-floor | vad
                           vad uses a local speech model: for steady background noise; slower
  --operation <op>         shorten (default) | remove | trim-ends
  --threshold <dBFS>       level below which audio counts as silence, ${range('thresholdDbfs')} (mode threshold)
  --min-silence <ms>       shortest pause that is cut, ${range('minSilenceMs')}
  --keep-pause <ms>        how much of a pause "shorten" keeps, ${range('retainedPauseMs')}
  --padding <ms>           audio kept on each side of a cut, ${range('paddingMs')}
  --fade <ms>              fade that smooths each cut, ${range('fadeMs')}
  --vad-sensitivity <0-1>  mode vad: higher keeps more soft speech, default 0.6
  --no-trim-head           keep the silence at the start of the file
  --no-trim-tail           keep the silence at the end of the file
Run "${BIN} presets" for what the presets and modes mean.`;

const COMMON_HELP = `Other options:
  --json                   print the result as JSON (the same fields the MCP tools return) and nothing else on stdout
  -q, --quiet              no progress line
  --max-memory-mb <n>      refuse a file that needs more memory than this (default: 40% of the RAM, ${MEMORY_ENV} also works)
  -h, --help               this help`;

const FOOTER = `Nothing is uploaded: this program makes no network requests. ${WEBSITE} is the browser version, for checking cuts on a waveform.`;

export const TOP_HELP = `${BIN} ${VERSION}
Remove or shorten silences in local speech recordings. Everything runs on this machine.

Usage:
  ${BIN} <command> [options]

Commands:
  analyze <file>         Find the silences and report what removing them would do. Changes nothing.
  remove <file>          Write a new file with the silences removed or shortened. Never replaces a file.
  batch <folder|files>   Run remove on many files, one after another.
  presets                Show the presets, detection modes and allowed ranges.
  doctor                 Check this installation: Node, ffmpeg, voice model, memory.
  mcp                    Start the MCP server on stdin/stdout (what AI tools launch).

Without a command, the MCP server starts when stdin is a pipe (as an AI tool launches it); in a terminal this help is shown.

Examples:
  ${BIN} analyze episode.wav
  ${BIN} remove episode.wav --preset tight-narration
  ${BIN} remove interview.mp3 --mode vad -o interview-clean.mp3
  ${BIN} batch ./raw --out-dir ./clean --mode auto-noise-floor

WAV is read directly; MP3, M4A, FLAC, OGG, Opus, AAC and video files need ffmpeg installed.
Run "${BIN} <command> --help" for the options of a command.
${FOOTER}
`;

const HELP: Record<string, string> = {
  analyze: `Usage: ${BIN} analyze <file> [settings] [options]

Finds the silences and reports what "remove" would do: how much goes, where the cuts are, whether the result deserves a look.
Writes and changes nothing (except the cut list, when you ask for one).

${DETECTION_HELP}

Options:
  --edl <path>             also write the cut list (edit decision list) to this file, .json or .csv; never replaces a file
  --edl-format <json|csv>  inline cut list on the screen, or the format when the file has another extension
  --include-file-name      put the source file name into a JSON cut list (off by default: cut lists get shared)
  --max-cuts <n>           how many cuts to list, 0 to ${MAX_CUTS_LIMIT} (default ${DEFAULT_MAX_CUTS})
  --force                  with --edl: replace an existing cut list

${COMMON_HELP}
${FOOTER}
`,
  remove: `Usage: ${BIN} remove <file> [-o <output>] [settings] [options]

Writes a new file with the silences removed or shortened. The original is never touched.
By default the result is "<name>.trimmed.<ext>" next to the input; a file that already exists is never replaced
(unless you pass --force; the input itself is never replaced, whatever you pass).

Output:
  -o, --output <path>      where to write; the extension picks the format: .wav, .mp3, .m4a, .flac (the last three need ffmpeg)
  --format <fmt>           format for the default name: wav, mp3, m4a or flac (default: the input's own when it can be written)
  --bitrate <kbps>         MP3 and M4A bit rate: ${BITRATES.join(', ')} (default ${DEFAULT_BITRATE_KBPS})
  --edl <path>             also write the cut list, .json or .csv
  --edl-format <json|csv>  format of the cut list when its file name has another extension
  --include-file-name      put the source file name into a JSON cut list
  --dry-run                plan only: show what would happen and write no audio
  --force                  replace existing output files
  --max-cuts <n>           how many cuts to list on the screen, 0 to ${MAX_CUTS_LIMIT} (default ${DEFAULT_MAX_CUTS})

${DETECTION_HELP}

${COMMON_HELP}
${FOOTER}
`,
  batch: `Usage: ${BIN} batch <folder | file...> [--out-dir <folder>] [settings] [options]

Runs "remove" on many files with the same settings, one after another. A file that fails does not stop the rest.
Given a folder, every audio or video file directly inside it is processed (sub-folders are not searched; files whose name ends
in ".trimmed" are skipped). A result that already exists is skipped, not replaced.

Options:
  --out-dir <folder>       where the results go (created when needed); default: next to each input as "<name>.trimmed.<ext>"
  --ext <list>             with a folder: only these extensions, comma separated, for example wav,mp3
  --format <fmt>           format of the results: wav, mp3, m4a or flac (default: each input's own when it can be written)
  --bitrate <kbps>         MP3 and M4A bit rate: ${BITRATES.join(', ')} (default ${DEFAULT_BITRATE_KBPS})
  --stop-on-error          stop at the first file that fails
  --force                  replace existing results instead of skipping them

${DETECTION_HELP}

${COMMON_HELP}
${FOOTER}
`,
  presets: `Usage: ${BIN} presets [--json]

Shows the presets, what each detection mode is for, and the allowed range of every setting.
`,
  doctor: `Usage: ${BIN} doctor [--json]

Checks this installation: the Node version, ffmpeg and ffprobe (needed for MP3, M4A, FLAC, OGG, Opus and video; WAV works without them),
the bundled voice model (checksum), and the memory limit for one file. Exits with 1 only when something that is always needed is broken.
`,
  mcp: `Usage: ${BIN} mcp

Starts the MCP server on stdin and stdout. This is what an AI tool (Claude Desktop, Claude Code, Cursor, Codex, ...) runs;
it is not meant to be used by hand. Add it to the tool's MCP configuration as:

  { "command": "npx", "args": ["-y", "@mediawisp/silence-remover-mcp"] }

Tools: list_presets, analyze_silence, remove_silence, batch_remove_silence.
`,
};

export function helpFor(command: string): string | undefined {
  return HELP[command];
}
