import { existsSync } from 'node:fs';
import { VERSION } from '../version';
import { UsageError } from './args';
import { EXIT_USAGE, analyzeCommand, batchCommand, doctorCommand, mcpCommand, presetsCommand, removeCommand, type CliIo } from './commands';
import { BIN, TOP_HELP, helpFor } from './help';

const COMMANDS = ['analyze', 'remove', 'batch', 'presets', 'doctor', 'mcp'] as const;

/**
 * Runs the program and returns its exit code: 0 done, 1 failed, 2 wrong usage, 130 cancelled. It never calls `process.exit`
 * itself and writes only to the streams it is given, so it can be driven from tests.
 */
export async function runCli(argv: readonly string[], io: CliIo): Promise<number> {
  const [first, ...rest] = argv;
  let command = first ?? '';
  try {
    switch (first) {
      case undefined:
        // An AI tool starts the server with no arguments and pipes on stdin; a person in a terminal wants to know what this is.
        if (io.stdin.isTTY) {
          io.stdout.write(TOP_HELP);
          return 0;
        }
        command = 'mcp';
        return await mcpCommand([], io);
      case '-h':
      case '--help':
        io.stdout.write(TOP_HELP);
        return 0;
      case 'help': {
        const topic = rest[0];
        if (topic === undefined) {
          io.stdout.write(TOP_HELP);
          return 0;
        }
        const text = helpFor(topic);
        if (!text) throw new UsageError(`No help for "${topic}". Commands: ${COMMANDS.join(', ')}.`);
        io.stdout.write(text);
        return 0;
      }
      case '-v':
      case '--version':
      case 'version':
        io.stdout.write(`${BIN} ${VERSION}\n`);
        return 0;
      case 'analyze':
        return await analyzeCommand(rest, io);
      case 'remove':
        return await removeCommand(rest, io);
      case 'batch':
        return await batchCommand(rest, io);
      case 'presets':
        return presetsCommand(rest, io);
      case 'doctor':
        return await doctorCommand(rest, io);
      case 'mcp':
        return await mcpCommand(rest, io);
      default: {
        const looksLikeFile = !first.startsWith('-') && existsSync(first);
        throw new UsageError(
          looksLikeFile
            ? `Unknown command "${first}". Did you mean: ${BIN} remove ${first}   (or: ${BIN} analyze ${first})`
            : `Unknown ${first.startsWith('-') ? 'option' : 'command'} "${first}". Commands: ${COMMANDS.join(', ')}.`,
        );
      }
    }
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    io.stderr.write(`Error: ${error.message}\n`);
    io.stderr.write(command && (COMMANDS as readonly string[]).includes(command) ? `Run "${BIN} ${command} --help" for the options.\n` : `Run "${BIN} --help" for usage.\n`);
    return EXIT_USAGE;
  }
}
