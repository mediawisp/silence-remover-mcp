import { CoreError } from '../core/audio';

/** Every code a failure can carry. The Agent Skill documents each one; a test keeps the two lists together. */
export const ENGINE_ERROR_CODES = [
  'invalid-argument',
  'input-not-found',
  'input-not-a-file',
  'input-unreadable',
  'input-empty',
  'invalid-audio',
  'unsupported-format',
  'ffmpeg-missing',
  'ffmpeg-failed',
  'too-large',
  'output-exists',
  'output-is-input',
  'output-unwritable',
  'empty-result',
  'vad-model-invalid',
  'cancelled',
  'internal',
] as const;

export type EngineErrorCode = (typeof ENGINE_ERROR_CODES)[number];

/**
 * Every failure a caller can see. `message` says what went wrong; `hint` says what to do next, because the reader of these
 * messages is often an AI agent that has to decide its next step without asking anyone.
 */
export class EngineError extends Error {
  readonly code: EngineErrorCode;
  readonly hint: string | undefined;

  constructor(code: EngineErrorCode, message: string, options: { hint?: string; cause?: unknown } = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'EngineError';
    this.code = code;
    this.hint = options.hint;
  }

  /** `message` and `hint` as one paragraph, for a terminal or a tool result. */
  describe(): string {
    return this.hint ? `${this.message} ${this.hint}` : this.message;
  }
}

interface Errno {
  code?: unknown;
  message?: unknown;
  name?: unknown;
}

const isErrno = (error: unknown): error is Errno => typeof error === 'object' && error !== null;

export function isAbortError(error: unknown): boolean {
  return isErrno(error) && (error.name === 'AbortError' || error.code === 'ABORT_ERR');
}

export interface ErrorContext {
  /** What was being touched, to name it in the message. */
  path?: string;
  /** Whether the file was being read or written. */
  access?: 'read' | 'write';
}

const SPLIT_HINT = 'Split the recording into shorter parts first, for example: ffmpeg -i input.wav -f segment -segment_time 3600 -c copy part%03d.wav';

/** Turn anything thrown below this layer (core, file system, abort) into an `EngineError`. */
export function toEngineError(error: unknown, context: ErrorContext = {}): EngineError {
  if (error instanceof EngineError) return error;
  if (isAbortError(error)) return new EngineError('cancelled', 'The operation was cancelled.', { cause: error });

  if (error instanceof CoreError) {
    switch (error.code) {
      case 'wav-too-large':
        return new EngineError('too-large', 'The result would be larger than the 4 GB limit of a WAV file.', {
          hint: 'Choose an .mp3, .m4a or .flac output (needs ffmpeg), or split the recording into shorter parts first.',
          cause: error,
        });
      case 'empty-result':
        return new EngineError('empty-result', 'Everything would be removed, so there would be nothing left to write.', {
          hint: 'Use a lower thresholdDbfs, a larger minSilenceMs, or the operation "trim-ends".',
          cause: error,
        });
      default:
        return new EngineError('invalid-audio', `The audio file could not be read: ${error.message}`, { cause: error });
    }
  }

  if (error instanceof RangeError && /allocation failed|Invalid typed array length|Array buffer allocation/i.test(error.message)) {
    return new EngineError('too-large', 'There is not enough free memory to hold this recording.', {
      hint: `Close other programs or ${SPLIT_HINT}`,
      cause: error,
    });
  }

  if (isErrno(error) && typeof error.code === 'string') {
    const where = context.path ? ` "${context.path}"` : '';
    const writing = context.access === 'write';
    switch (error.code) {
      case 'ENOENT':
        return writing
          ? new EngineError('output-unwritable', `Cannot write${where}: the folder does not exist.`, { cause: error })
          : new EngineError('input-not-found', `File not found:${where || ' (no path)'}.`, {
              hint: 'Use an absolute path: relative paths are resolved against the working directory of this process, which is often not the project folder.',
              cause: error,
            });
      case 'EACCES':
      case 'EPERM':
        return writing
          ? new EngineError('output-unwritable', `Permission denied writing${where}.`, { hint: 'Choose a location you can write to.', cause: error })
          : new EngineError('input-unreadable', `Permission denied reading${where}.`, {
              hint: 'On macOS, an app may need access to the folder (System Settings > Privacy & Security > Files and Folders).',
              cause: error,
            });
      case 'ERR_ACCESS_DENIED': {
        // Node's permission model (node --permission) refused the call. The error says which kind of access and for which path.
        const denied = error as Errno & { permission?: string; resource?: string };
        const target = denied.resource ? ` "${denied.resource}"` : where;
        return denied.permission === 'FileSystemWrite' || (denied.permission === undefined && writing)
          ? new EngineError('output-unwritable', `Node's permission model does not allow writing${target}.`, {
              hint: 'Start node with --allow-fs-write=<folder> for the folder the result goes to.',
              cause: error,
            })
          : new EngineError('input-unreadable', `Node's permission model does not allow reading${target}.`, {
              hint: 'Start node with --allow-fs-read=<folder> for the folder the file is in.',
              cause: error,
            });
      }
      case 'EISDIR':
        return new EngineError(writing ? 'output-unwritable' : 'input-not-a-file', `${where.trim() || 'The path'} is a folder, not a file.`, { cause: error });
      case 'ENOTDIR':
        return new EngineError(writing ? 'output-unwritable' : 'input-not-found', `A part of the path${where} is not a folder.`, { cause: error });
      case 'ENOSPC':
        return new EngineError('output-unwritable', 'The disk is full.', { hint: 'Free some space or choose another output location.', cause: error });
      case 'EROFS':
        return new EngineError('output-unwritable', `The location${where} is read-only.`, { cause: error });
      case 'EEXIST':
        return new EngineError('output-exists', `The output file${where} already exists, and existing files are never overwritten.`, { cause: error });
      case 'EMFILE':
      case 'ENFILE':
        return new EngineError('internal', 'Too many files are open at the same time.', { cause: error });
      default:
        break;
    }
  }

  const message = error instanceof Error ? error.message : String(error);
  return new EngineError('internal', `Unexpected error: ${message}`, { cause: error });
}
