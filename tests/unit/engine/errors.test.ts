import { describe, expect, it } from 'vitest';
import { CoreError } from '@/core/audio';
import { EngineError, isAbortError, toEngineError } from '@/engine/errors';

const errno = (code: string): NodeJS.ErrnoException => Object.assign(new Error(`${code}: something`), { code });

describe('toEngineError', () => {
  it('passes an EngineError through untouched', () => {
    const original = new EngineError('output-exists', 'x');
    expect(toEngineError(original)).toBe(original);
  });

  it('turns every kind of abort into "cancelled"', () => {
    const domAbort = new DOMException('aborted', 'AbortError');
    const nodeAbort = Object.assign(new Error('The operation was aborted'), { code: 'ABORT_ERR', name: 'AbortError' });
    const controller = new AbortController();
    controller.abort();
    for (const error of [domAbort, nodeAbort, controller.signal.reason]) {
      expect(isAbortError(error)).toBe(true);
      expect(toEngineError(error).code).toBe('cancelled');
    }
  });

  it('maps audio-core failures to something a caller can act on', () => {
    expect(toEngineError(new CoreError('wav-too-large', 'x')).code).toBe('too-large');
    expect(toEngineError(new CoreError('wav-too-large', 'x')).hint).toMatch(/mp3|m4a|flac/);
    expect(toEngineError(new CoreError('empty-result', 'x')).code).toBe('empty-result');
    const damaged = toEngineError(new CoreError('wav-no-data', 'No audio data chunk was found.'));
    expect(damaged.code).toBe('invalid-audio');
    expect(damaged.message).toBe('The audio file could not be read: No audio data chunk was found.');
  });

  it('maps an allocation failure to "too-large" with advice, not to a crash', () => {
    for (const message of ['Array buffer allocation failed', 'Invalid typed array length: 9999999999']) {
      const error = toEngineError(new RangeError(message));
      expect(error.code).toBe('too-large');
      expect(error.hint).toMatch(/ffmpeg -i input\.wav -f segment/);
    }
  });

  it.each([
    ['ENOENT', 'read', 'input-not-found', /File not found: "\/a\/b\.wav"/],
    ['EACCES', 'read', 'input-unreadable', /Permission denied reading "\/a\/b\.wav"/],
    ['EPERM', 'read', 'input-unreadable', /Permission denied/],
    ['EISDIR', 'read', 'input-not-a-file', /is a folder/],
    ['ENOTDIR', 'read', 'input-not-found', /not a folder/],
    ['ENOENT', 'write', 'output-unwritable', /Cannot write "\/a\/b\.wav": the folder does not exist/],
    ['EACCES', 'write', 'output-unwritable', /Permission denied writing/],
    ['ENOSPC', 'write', 'output-unwritable', /disk is full/],
    ['EROFS', 'write', 'output-unwritable', /read-only/],
    ['EEXIST', 'write', 'output-exists', /never overwritten/],
    ['EMFILE', 'read', 'internal', /Too many files/],
  ] as const)('maps %s while %sing to %s', (code, access, expected, message) => {
    const error = toEngineError(errno(code), { path: '/a/b.wav', access });
    expect(error.code).toBe(expected);
    expect(error.message).toMatch(message);
  });

  it("explains a refusal by Node's permission model, and which folder to allow", () => {
    const denied = (permission: string, resource: string) =>
      Object.assign(new Error('Access to this API has been restricted.'), { code: 'ERR_ACCESS_DENIED', permission, resource });
    const read = toEngineError(denied('FileSystemRead', '/data/in'), { path: '/data/in/a.wav', access: 'read' });
    expect(read.code).toBe('input-unreadable');
    expect(read.message).toBe('Node\'s permission model does not allow reading "/data/in".');
    expect(read.hint).toContain('--allow-fs-read=');
    const write = toEngineError(denied('FileSystemWrite', '/data/out'), { path: '/data/out/a.wav', access: 'write' });
    expect(write.code).toBe('output-unwritable');
    expect(write.hint).toContain('--allow-fs-write=');
    // A read that is refused while the output is being prepared is still a read: the error's own word counts, not the step.
    expect(toEngineError(denied('FileSystemRead', '/data/out'), { path: '/data/out/a.wav', access: 'write' }).code).toBe('input-unreadable');
  });

  it('tells the reader to use absolute paths when a file is not found', () => {
    expect(toEngineError(errno('ENOENT'), { path: 'x.wav', access: 'read' }).hint).toMatch(/absolute path/);
  });

  it('keeps the cause, and reports anything unknown as "internal" with its message', () => {
    const cause = errno('EWHATEVER');
    const error = toEngineError(cause);
    expect(error.code).toBe('internal');
    expect(error.message).toContain('EWHATEVER: something');
    expect(error.cause).toBe(cause);
    expect(toEngineError('plain string').message).toBe('Unexpected error: plain string');
  });
});

describe('EngineError.describe', () => {
  it('joins the message and the hint, and copes with no hint', () => {
    expect(new EngineError('internal', 'It broke.', { hint: 'Try again.' }).describe()).toBe('It broke. Try again.');
    expect(new EngineError('internal', 'It broke.').describe()).toBe('It broke.');
  });
});
