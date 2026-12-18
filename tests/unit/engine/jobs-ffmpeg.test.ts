import { execFile } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import type { PcmSource } from '@/core/audio';
import { EngineError } from '@/engine/errors';
import { containerName } from '@/engine/audio-file';
import { FFMPEG_ENV, findFfmpeg } from '@/engine/ffmpeg';
import { analyzeFile, removeSilenceFile } from '@/engine/jobs';
import type { ProgressEvent } from '@/engine/context';
import { ffmpegLookup, hasFfmpeg, listAll, sha256, transcode, useTempDirs } from '../../helpers/env';
import { buildMono, stereoFrom } from '../../helpers/signals';
import { writeWav } from '../../helpers/wavfile';

const tmp = useTempDirs();
const run = promisify(execFile);

const talk = (sampleRate = 44100): PcmSource =>
  buildMono(sampleRate, [
    { kind: 'tone', seconds: 1 },
    { kind: 'silence', seconds: 1.5 },
    { kind: 'tone', seconds: 1 },
  ]);

const stereoTalk = (sampleRate = 44100): PcmSource => {
  const mono = talk(sampleRate);
  return stereoFrom(
    mono.channels[0]!,
    mono.channels[0]!.map((x) => x * 0.5),
    sampleRate,
  );
};

async function failure(promise: Promise<unknown>): Promise<EngineError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(EngineError);
    return error as EngineError;
  }
  throw new Error('expected a failure');
}

/** ffprobe, for checking what ended up in a file independently of this package's own reader. */
async function probe(path: string): Promise<{ format: string; codec: string; sampleRate: number; channels: number; seconds: number }> {
  if (!ffmpegLookup.ok) throw new Error('no ffmpeg');
  const { stdout } = await run(ffmpegLookup.tools.ffprobe, ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', path]);
  const json = JSON.parse(stdout) as {
    format: { format_name: string; duration: string };
    streams: { codec_type: string; codec_name: string; sample_rate: string; channels: number }[];
  };
  const audio = json.streams.find((stream) => stream.codec_type === 'audio')!;
  return { format: json.format.format_name, codec: audio.codec_name, sampleRate: Number(audio.sample_rate), channels: audio.channels, seconds: Number(json.format.duration) };
}

describe('containerName', () => {
  it('prefers the family member that matches the file extension', () => {
    const mp4Family = ['mov', 'mp4', 'm4a', '3gp', '3g2', 'mj2'];
    expect(containerName(mp4Family, '/x/clip.mp4')).toBe('mp4');
    expect(containerName(mp4Family, '/x/clip.MOV')).toBe('mov');
    expect(containerName(mp4Family, '/x/voice.m4a')).toBe('m4a');
    expect(containerName(mp4Family, '/x/clip.bin')).toBe('mov');
    expect(containerName(['matroska', 'webm'], '/x/a.webm')).toBe('webm');
    expect(containerName(['matroska', 'webm'], '/x/a.mkv')).toBe('matroska');
    expect(containerName(['mp3'], '/x/a.mp3')).toBe('mp3');
    expect(containerName([], '/x/a.mp3')).toBe('unknown');
  });
});

describe.skipIf(!hasFfmpeg)('reading other formats through ffmpeg', () => {
  it('reads MP3, M4A and FLAC the same way it reads WAV: one pause found, about the same length', async () => {
    const dir = await tmp.make();
    const wav = await writeWav(join(dir, 'talk.wav'), stereoTalk());
    const native = await analyzeFile({ inputPath: wav });
    expect(native.result.cutCount).toBe(1);

    for (const [name, container, codec] of [
      ['talk.mp3', 'mp3', 'mp3'],
      ['talk.m4a', 'm4a', 'aac'],
      ['talk.flac', 'flac', 'flac'],
    ] as const) {
      const path = join(dir, name);
      await transcode(wav, path);
      const result = await analyzeFile({ inputPath: path });
      expect(result.input, name).toMatchObject({ container, codec, decoder: 'ffmpeg', sampleRate: 44100, channels: 2, sourceChannels: 2 });
      expect(result.input.durationSeconds).toBeGreaterThan(3.4);
      expect(result.input.durationSeconds).toBeLessThan(3.7);
      expect(result.result.cutCount, name).toBe(1);
      expect(Math.abs(result.result.removedSeconds - native.result.removedSeconds), name).toBeLessThan(0.1);
      expect(await listAll(dir)).not.toContain('decoded.wav');
    }
  });

  it('mixes more than two channels down to stereo, and says how many the file had', async () => {
    const dir = await tmp.make();
    const mono = talk(48000);
    const six: PcmSource = { sampleRate: 48000, channels: Array.from({ length: 6 }, () => mono.channels[0]!), frames: mono.frames };
    const path = await writeWav(join(dir, 'surround.wav'), six, { bits: 24, extensible: true });
    const result = await analyzeFile({ inputPath: path });
    expect(result.input).toMatchObject({ container: 'wav', decoder: 'ffmpeg', channels: 2, sourceChannels: 6 });
    expect(result.result.cutCount).toBe(1);
  });

  it('reads WAV flavours it does not decode itself (A-law)', async () => {
    const dir = await tmp.make();
    const wav = await writeWav(join(dir, 'talk.wav'), talk(8000));
    const alaw = join(dir, 'alaw.wav');
    await transcode(wav, alaw, ['-c:a', 'pcm_alaw']);
    const result = await analyzeFile({ inputPath: alaw });
    expect(result.input).toMatchObject({ decoder: 'ffmpeg', codec: 'pcm_alaw', sampleRate: 8000 });
    expect(result.result.cutCount).toBe(1);
  });

  it('takes the audio of a video file, and names the real container', async () => {
    const dir = await tmp.make();
    const wav = await writeWav(join(dir, 'talk.wav'), stereoTalk());
    const video = join(dir, 'clip.mp4');
    await run(ffmpegLookup.ok ? ffmpegLookup.tools.ffmpeg : 'ffmpeg', [
      '-nostdin',
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      'color=c=black:s=64x64:r=10:d=3.5',
      '-i',
      wav,
      '-c:v',
      'mpeg4',
      '-c:a',
      'aac',
      '-shortest',
      video,
    ]);
    const result = await analyzeFile({ inputPath: video });
    expect(result.input).toMatchObject({ container: 'mp4', codec: 'aac', decoder: 'ffmpeg' });
    expect(result.result.cutCount).toBe(1);
    const out = await removeSilenceFile({ inputPath: video });
    expect(out.outputFormat).toBe('wav'); // a video container cannot be written; the audio goes to WAV
    expect(out.outputPath).toBe(join(dir, 'clip.trimmed.wav'));
  });

  it('says so when a video has no audio', async () => {
    const dir = await tmp.make();
    const video = join(dir, 'silent.mp4');
    await run(ffmpegLookup.ok ? ffmpegLookup.tools.ffmpeg : 'ffmpeg', ['-nostdin', '-v', 'error', '-f', 'lavfi', '-i', 'color=c=black:s=64x64:r=10:d=2', '-c:v', 'mpeg4', video]);
    const error = await failure(analyzeFile({ inputPath: video }));
    expect(error.code).toBe('invalid-audio');
    expect(error.message).toBe('This file has no audio stream.');
  });

  it('refuses a file that is not audio, with a clear reason', async () => {
    const dir = await tmp.make();
    await writeFile(join(dir, 'notes.mp3'), 'These are just some words in a text file, nothing else.');
    const error = await failure(analyzeFile({ inputPath: join(dir, 'notes.mp3') }));
    expect(['invalid-audio', 'unsupported-format']).toContain(error.code);
    expect(error.message.length).toBeGreaterThan(10);
    expect(error.message).not.toMatch(/ @ 0x[0-9a-f]+/); // no memory addresses from ffmpeg's log prefixes
  });

  it('warns that a damaged file may only have been partly read, and still analyses what it could decode', async () => {
    const dir = await tmp.make();
    const wav = await writeWav(join(dir, 'talk.wav'), stereoTalk());
    const mp3 = join(dir, 'damaged.mp3');
    await transcode(wav, mp3);
    const bytes = await readFile(mp3);
    const mid = bytes.length >> 1;
    for (let i = mid; i < mid + 600; i += 1) bytes[i] = i % 3 ? 0xff : 0x00;
    await writeFile(mp3, bytes);
    const result = await analyzeFile({ inputPath: mp3 });
    expect(result.warnings.some((warning) => /ffmpeg reported problems while decoding.*may be damaged/.test(warning))).toBe(true);
    expect(result.input.durationSeconds).toBeGreaterThan(1);
  });
});

describe.skipIf(!hasFfmpeg)('writing MP3, M4A and FLAC', () => {
  it.each([
    ['mp3', 'mp3', 'mp3'],
    ['m4a', 'mov,mp4,m4a,3gp,3g2,mj2', 'aac'],
    ['flac', 'flac', 'flac'],
  ] as const)('writes a valid .%s with the planned length', async (extension, format, codec) => {
    const dir = await tmp.make();
    const wav = await writeWav(join(dir, 'talk.wav'), stereoTalk());
    const result = await removeSilenceFile({ inputPath: wav, outputPath: join(dir, `out.${extension}`) });
    expect(result.outputFormat).toBe(extension);
    expect(result.outputBytes).toBeGreaterThan(1000);
    const facts = await probe(result.outputPath!);
    expect(facts.format).toBe(format);
    expect(facts.codec).toBe(codec);
    expect(facts.channels).toBe(2);
    expect(facts.sampleRate).toBe(44100);
    // Encoders add priming/padding: within a frame or two of what was planned.
    expect(Math.abs(facts.seconds - result.result.resultSeconds)).toBeLessThan(0.1);
    expect(await listAll(dir)).toEqual([`out.${extension}`, 'talk.wav']);
  });

  it('defaults the format to the input container when it can be written', async () => {
    const dir = await tmp.make();
    const wav = await writeWav(join(dir, 'talk.wav'), talk());
    const mp3 = join(dir, 'talk.mp3');
    await transcode(wav, mp3);
    const result = await removeSilenceFile({ inputPath: mp3 });
    expect(result.outputPath).toBe(join(dir, 'talk.trimmed.mp3'));
    expect(result.outputFormat).toBe('mp3');
    expect(await listAll(dir)).toEqual(['talk.mp3', 'talk.trimmed.mp3', 'talk.wav']);
  });

  it('honours the bit rate for MP3', async () => {
    const dir = await tmp.make();
    const noisy = buildMono(44100, [{ kind: 'noise', seconds: 4, amp: 0.1 }]);
    const wav = await writeWav(join(dir, 'noise.wav'), noisy);
    const low = await removeSilenceFile({ inputPath: wav, outputPath: join(dir, 'low.mp3'), bitrateKbps: 128 });
    const high = await removeSilenceFile({ inputPath: wav, outputPath: join(dir, 'high.mp3'), bitrateKbps: 320 });
    expect(high.outputBytes!).toBeGreaterThan(low.outputBytes! * 2);
  });

  it('writes MP3 at a sample rate the format allows', async () => {
    const dir = await tmp.make();
    const wav = await writeWav(join(dir, 'hi.wav'), talk(96000));
    const result = await removeSilenceFile({ inputPath: wav, outputPath: join(dir, 'hi.mp3') });
    expect((await probe(result.outputPath!)).sampleRate).toBe(48000);
  });

  it('produces the same bytes every time for the same job (no timestamps, no encoder tags)', async () => {
    const dir = await tmp.make();
    const wav = await writeWav(join(dir, 'talk.wav'), stereoTalk());
    for (const extension of ['wav', 'mp3', 'm4a', 'flac']) {
      const first = await removeSilenceFile({ inputPath: wav, outputPath: join(dir, `a.${extension}`) });
      const second = await removeSilenceFile({ inputPath: wav, outputPath: join(dir, `b.${extension}`) });
      expect(await sha256(second.outputPath!), extension).toBe(await sha256(first.outputPath!));
    }
  });

  it('can be cancelled while ffmpeg encodes, leaving nothing behind', async () => {
    const dir = await tmp.make();
    const long = buildMono(44100, [{ kind: 'noise', seconds: 120, amp: 0.1 }]);
    const wav = await writeWav(join(dir, 'long.wav'), long);
    const scratch = await tmp.scratch();
    const controller = new AbortController();
    const error = await failure(
      removeSilenceFile(
        { inputPath: wav, outputPath: join(dir, 'out.flac') },
        {
          signal: controller.signal,
          onProgress: (event) => {
            if (event.stage === 'encoding') controller.abort();
          },
        },
      ),
    );
    expect(error.code).toBe('cancelled');
    expect(await listAll(dir)).toEqual(['long.wav']);
    expect(await listAll(scratch)).toEqual([]);
  });
});

describe('without ffmpeg', () => {
  const noFfmpeg = (): NodeJS.ProcessEnv => ({ ...process.env, [FFMPEG_ENV]: '/definitely/not/installed/ffmpeg' });

  it('still works for everything WAV: reading, cutting and writing', async () => {
    const dir = await tmp.make();
    const wav = await writeWav(join(dir, 'talk.wav'), talk());
    const analysis = await analyzeFile({ inputPath: wav }, { env: noFfmpeg() });
    expect(analysis.result.cutCount).toBe(1);
    const result = await removeSilenceFile({ inputPath: wav }, { env: noFfmpeg() });
    expect(result.outputFormat).toBe('wav');
  });

  it('says exactly what is missing and the ways out when another format is needed', async () => {
    const dir = await tmp.make();
    await writeFile(join(dir, 'song.mp3'), Buffer.alloc(2048, 3));
    const error = await failure(analyzeFile({ inputPath: join(dir, 'song.mp3') }, { env: noFfmpeg() }));
    expect(error.code).toBe('ffmpeg-missing');
    expect(error.message).toContain('Reading files other than PCM WAV needs ffmpeg, which is not available');
    expect(error.message).toContain(FFMPEG_ENV);
    expect(error.hint).toContain('brew install ffmpeg');
    expect(error.hint).toContain('apt install ffmpeg');
    expect(error.hint).toContain('winget install');
    expect(error.hint).toContain('convert the file to a 16/24-bit WAV');
    expect(error.hint).toContain('https://mediawisp.com/');
  });

  it('refuses a WAV it cannot decode itself with the reason, not a mysterious failure', async () => {
    const dir = await tmp.make();
    const mono = talk(16000);
    const six: PcmSource = { sampleRate: 16000, channels: Array.from({ length: 6 }, () => mono.channels[0]!), frames: mono.frames };
    const path = await writeWav(join(dir, 'six.wav'), six, { bits: 24 });
    const error = await failure(analyzeFile({ inputPath: path }, { env: noFfmpeg() }));
    expect(error.code).toBe('ffmpeg-missing');
    expect(error.message).toContain('Reading this WAV file (6 channels: only mono and stereo are read natively) needs ffmpeg');
  });

  it('fails fast, before any work, when the requested output format needs it', async () => {
    const dir = await tmp.make();
    const wav = await writeWav(join(dir, 'talk.wav'), talk());
    const events: ProgressEvent[] = [];
    for (const extension of ['mp3', 'm4a', 'flac']) {
      const error = await failure(removeSilenceFile({ inputPath: wav, outputPath: join(dir, `out.${extension}`) }, { env: noFfmpeg(), onProgress: (event) => events.push(event) }));
      expect(error.code).toBe('ffmpeg-missing');
      expect(error.message).toContain(`Writing .${extension} files needs ffmpeg`);
    }
    expect(events).toEqual([]);
    expect(await listAll(dir)).toEqual(['talk.wav']);
  });

  it('reports a dry run on a file that needs ffmpeg as an ffmpeg problem too (the plan needs the audio)', async () => {
    const dir = await tmp.make();
    await writeFile(join(dir, 'song.m4a'), Buffer.alloc(2048, 3));
    expect((await failure(removeSilenceFile({ inputPath: join(dir, 'song.m4a'), dryRun: true }, { env: noFfmpeg() }))).code).toBe('ffmpeg-missing');
  });
});

describe.skipIf(!hasFfmpeg)('files that try to make ffmpeg do something else', () => {
  let server: Server | undefined;
  const requests: string[] = [];

  async function listen(): Promise<number> {
    server = createServer((request, response) => {
      requests.push(`${request.method} ${request.url}`);
      response.writeHead(200, { 'content-type': 'audio/mpeg' });
      response.end(Buffer.alloc(1024));
    });
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    return typeof address === 'object' && address ? address.port : 0;
  }

  it('never opens a connection for a playlist that points at a web address, and rejects the file', async () => {
    requests.length = 0;
    const port = await listen();
    try {
      const dir = await tmp.make();
      const playlists: Record<string, string> = {
        'hls.mp3': `#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:2\n#EXTINF:2.0,\nhttp://127.0.0.1:${port}/segment0.ts\n#EXT-X-ENDLIST\n`,
        'plain.m3u': `#EXTM3U\n#EXTINF:2,x\nhttp://127.0.0.1:${port}/a.mp3\n`,
        'concat.wav': `ffconcat version 1.0\nfile 'http://127.0.0.1:${port}/a.mp3'\n`,
        'sdp.mp3': `v=0\no=- 0 0 IN IP4 127.0.0.1\ns=x\nc=IN IP4 127.0.0.1\nt=0 0\nm=audio ${port} RTP/AVP 0\n`,
      };
      for (const [name, content] of Object.entries(playlists)) {
        await writeFile(join(dir, name), content);
        const error = await failure(analyzeFile({ inputPath: join(dir, name) }));
        expect(['unsupported-format', 'invalid-audio'], name).toContain(error.code);
      }
      expect(requests).toEqual([]);
    } finally {
      await new Promise((resolve) => server!.close(resolve));
    }
  });

  it('does not read another local file named inside a playlist, and does not repeat its contents', async () => {
    const dir = await tmp.make();
    const secret = join(dir, 'secret.txt');
    await writeFile(secret, 'TOP-SECRET-CONTENT-12345');
    await writeFile(join(dir, 'concat.mp3'), `ffconcat version 1.0\nfile '${secret}'\n`);
    await writeFile(join(dir, 'list.m3u8'), `#EXTM3U\n#EXTINF:1,x\n${secret}\n`);
    for (const name of ['concat.mp3', 'list.m3u8']) {
      const error = await failure(analyzeFile({ inputPath: join(dir, name) }));
      expect(['unsupported-format', 'invalid-audio']).toContain(error.code);
      expect(error.describe()).not.toContain('TOP-SECRET');
    }
  });

  it('finds the ffmpeg that the tests are using', async () => {
    expect((await findFfmpeg()).ok).toBe(true);
  });
});
