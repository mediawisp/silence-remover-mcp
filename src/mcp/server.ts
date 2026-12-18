import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import type { RequestHandlerExtra } from '@modelcontextprotocol/sdk/shared/protocol.js';
import type { CallToolResult, ServerNotification, ServerRequest } from '@modelcontextprotocol/sdk/types.js';
import type { Readable, Writable } from 'node:stream';
import { VERSION, WEBSITE } from '../version';
import { analyzeFile, batchRemoveSilence, describePresets, removeSilenceFile, type EngineContext } from '../engine';
import { JobQueue } from './queue';
import { ANALYZE_BANDS, REMOVE_BANDS, createProgress, type Bands, type ProgressSink } from './progress';
import { failure, noteLines, success } from './results';
import { analyzeInput, analyzeOutput, batchInput, batchOutput, presetsInput, presetsOutput, removeInput, removeOutput } from './schemas';

type Extra = RequestHandlerExtra<ServerRequest, ServerNotification>;

export const SERVER_NAME = 'silence-remover-mcp';

export const SERVER_INSTRUCTIONS = [
  'Removes or shortens silences in local speech recordings (podcasts, voice-overs, lectures, interviews). Everything runs on this machine; nothing is uploaded.',
  'Usual flow: analyze_silence first (it changes nothing), tell the person how much would be removed, then remove_silence (it writes a new file; the original is never touched and an existing file is never overwritten).',
  'Pass absolute paths. Start from the default preset; use mode "vad" when steady background noise stops the default from finding pauses.',
  `When a result has needsReview: true, report the share removed and the reason, and point to ${WEBSITE} for checking the cuts on a waveform with A/B listening (it runs locally in the browser).`,
  'Not for reducing background noise, loudness normalization or video editing.',
].join(' ');

const DESCRIPTIONS = {
  list_presets:
    'Lists the presets, every setting with its allowed range and default, when to use each detection mode, and when a result deserves a human look. Reads nothing from disk; call it when unsure which settings to use.',
  analyze_silence:
    'Finds the silences in a local audio or video file and reports what remove_silence would do (how much would go, where the cuts are, whether the result needs a human look) without writing or changing any file. ' +
    'Call it before remove_silence. WAV is read directly; MP3, M4A, FLAC, OGG, Opus and video files need ffmpeg installed. Everything stays on this machine. Pass absolute paths. Can also return the cut list (edit decision list) inline as JSON or CSV.',
  remove_silence:
    'Cuts or shortens the silences in a local audio file and writes a new file (WAV, MP3, M4A or FLAC). The original is never modified and an existing file is never overwritten: by default the result is "<name>.trimmed.<ext>" next to the input. ' +
    'Use dryRun to only plan. Run analyze_silence first, and tell the person how much was removed (plus the review advice when needsReview is true). Can also write the cut list to a file (edlPath). Pass absolute paths.',
  batch_remove_silence:
    'Runs remove_silence on many files with the same settings: give inputPaths, or inputDir for every audio or video file directly in a folder. Files are processed one at a time and a failing file does not stop the rest; ' +
    'results that already exist are skipped, never replaced. Returns a report per file, the totals, and the files that need a human look. Pass absolute paths.',
} as const;

export interface McpApp {
  server: McpServer;
  /** Cancels every running and waiting job (their temporary files are removed as they stop). */
  shutdown(): void;
  /** Resolves once no job is running or waiting any more. */
  idle(): Promise<void>;
}

export interface McpAppOptions {
  /** Environment used to find ffmpeg and read the memory limit. Defaults to the process environment. */
  env?: NodeJS.ProcessEnv | undefined;
  /** Upper bound for the memory one file may need; defaults to the engine's own limit. */
  maxMemoryBytes?: number | undefined;
  /** Where unexpected errors are reported. stdout belongs to the protocol, so the default is stderr. */
  log?: ((line: string) => void) | undefined;
  /** Shortest time between two progress notifications of one call, in milliseconds. Default 250. */
  progressIntervalMs?: number | undefined;
}

export function createMcpApp(options: McpAppOptions = {}): McpApp {
  const queue = new JobQueue();
  const shutdownController = new AbortController();
  const log = options.log ?? ((line: string) => console.error(line));

  const server = new McpServer(
    {
      name: SERVER_NAME,
      title: 'MediaWisp Silence Remover',
      version: VERSION,
      websiteUrl: WEBSITE,
      description: 'Remove or shorten silences in local speech recordings. Local only, no network.',
    },
    { instructions: SERVER_INSTRUCTIONS },
  );

  /** Runs one engine job: queued, cancellable, with progress, and always answered in the same shape. */
  const runJob = async <T extends object>(
    extra: Extra,
    bands: Bands,
    job: (context: EngineContext) => Promise<T>,
    describe: (result: T) => (string | null | undefined)[],
  ): Promise<CallToolResult> => {
    const signal = AbortSignal.any([extra.signal, shutdownController.signal]);
    const token = extra._meta?.progressToken;
    const sink: ProgressSink | null =
      token === undefined
        ? null
        : (progress, total, message) => {
            extra.sendNotification({ method: 'notifications/progress', params: { progressToken: token, progress, total, message } }).catch(() => undefined);
          };
    try {
      const result = await queue.run(
        () => job({ signal, onProgress: createProgress(sink, bands, options.progressIntervalMs), env: options.env, maxMemoryBytes: options.maxMemoryBytes }),
        signal,
      );
      return success(result, describe(result));
    } catch (error) {
      return failure(error, log);
    }
  };

  server.registerTool(
    'list_presets',
    {
      title: 'List presets and settings guide',
      description: DESCRIPTIONS.list_presets,
      inputSchema: presetsInput,
      outputSchema: presetsOutput,
      annotations: { title: 'List presets and settings guide', readOnlyHint: true, openWorldHint: false },
    },
    () => {
      const info = describePresets();
      return success(info, [
        `${info.presets.length} presets (${info.presets.map((preset) => preset.id).join(', ')}) and ${info.modes.length} detection modes (${info.modes.map((mode) => mode.id).join(', ')}).`,
        `Defaults: preset ${info.defaults.preset}, mode ${info.defaults.mode}, operation ${info.defaults.operation}.`,
        info.review.rule,
      ]);
    },
  );

  server.registerTool(
    'analyze_silence',
    {
      title: 'Analyze silence in an audio file',
      description: DESCRIPTIONS.analyze_silence,
      inputSchema: analyzeInput,
      outputSchema: analyzeOutput,
      annotations: { title: 'Analyze silence in an audio file', readOnlyHint: true, openWorldHint: false },
    },
    (args, extra) =>
      runJob(
        extra,
        ANALYZE_BANDS,
        // The tool is read-only: `edlPath` and `overwrite` are not arguments, so the result's `edlPath` is always null; leave it out.
        async (context) => {
          const { edlPath: _writesNothing, ...result } = await analyzeFile(args, context);
          return result;
        },
        (result) => [result.summary, result.reviewAdvice, ...noteLines(result.warnings)],
      ),
  );

  server.registerTool(
    'remove_silence',
    {
      title: 'Remove silence from an audio file',
      description: DESCRIPTIONS.remove_silence,
      inputSchema: removeInput,
      outputSchema: removeOutput,
      // Only ever creates files: nothing is deleted, replaced or modified, so it is additive; a repeat finds the output and refuses.
      annotations: { title: 'Remove silence from an audio file', readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    (args, extra) =>
      runJob(
        extra,
        REMOVE_BANDS,
        // The tools never overwrite: `overwrite` is not an argument, and the engine's default is to refuse.
        (context) => removeSilenceFile(args, context),
        (result) => [result.summary, result.reviewAdvice, result.edlPath ? `Cut list written to ${result.edlPath}.` : null, ...noteLines(result.warnings)],
      ),
  );

  server.registerTool(
    'batch_remove_silence',
    {
      title: 'Remove silence from many audio files',
      description: DESCRIPTIONS.batch_remove_silence,
      inputSchema: batchInput,
      outputSchema: batchOutput,
      annotations: { title: 'Remove silence from many audio files', readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    (args, extra) =>
      runJob(
        extra,
        REMOVE_BANDS,
        (context) => batchRemoveSilence(args, context),
        (result) => [
          result.summary,
          result.reviewAdvice,
          ...result.files
            .filter((file) => file.status === 'failed')
            .slice(0, 5)
            .map((file) => `Failed: ${file.inputPath}: ${file.error?.code}: ${file.error?.message}`),
        ],
      ),
  );

  return {
    server,
    shutdown: () => shutdownController.abort(),
    idle: () => queue.idle(),
  };
}

export interface StdioOptions extends McpAppOptions {
  stdin?: Readable | undefined;
  stdout?: Writable | undefined;
  /** How long to wait for running jobs to clean up after the client has gone, in milliseconds. */
  graceMs?: number | undefined;
}

export interface RunningServer {
  /** Resolves when the connection has closed and the jobs have stopped. */
  closed: Promise<void>;
  /** Close the connection (as if the client had gone away). */
  close(): Promise<void>;
}

/**
 * Serves MCP over stdin/stdout until the client goes away (stdin ends) or `close()` is called. stdout carries nothing but
 * protocol messages; anything meant for a human goes to stderr.
 */
export async function startStdioServer(options: StdioOptions = {}): Promise<RunningServer> {
  const stdin = options.stdin ?? process.stdin;
  const stdout = options.stdout ?? process.stdout;
  const app = createMcpApp(options);
  const transport = new StdioServerTransport(stdin, stdout);

  let markClosed: () => void = () => undefined;
  const connectionClosed = new Promise<void>((resolve) => {
    markClosed = resolve;
  });
  app.server.server.onclose = markClosed;

  // The SDK's transport only reads `data`: when the client exits it never notices, and a long job would carry on for nobody.
  let closing = false;
  const clientGone = (): void => {
    if (closing) return;
    closing = true;
    void transport.close();
  };
  stdin.once('end', clientGone);
  stdin.once('close', clientGone);
  // A closed pipe makes the next write fail with EPIPE; the connection is over anyway.
  stdout.on('error', clientGone);

  await app.server.connect(transport);

  const closed = (async () => {
    await connectionClosed;
    app.shutdown();
    stdin.off('end', clientGone);
    stdin.off('close', clientGone);
    // Give running jobs a moment to stop and remove their temporary files before the caller exits.
    await Promise.race([app.idle(), new Promise<void>((resolve) => setTimeout(resolve, options.graceMs ?? 5000).unref())]);
  })();

  return { closed, close: async () => clientGone() };
}
