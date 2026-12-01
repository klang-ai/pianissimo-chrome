import { test, expect } from '@playwright/test';
import { resolve } from 'node:path';
import { createServer } from 'node:http';
import { createReadStream, statSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
// Checks a Norwegian ONNX export before release: NO_MODELS is a folder with the files as named
// on Hugging Face, NO_CLIPS a folder with 16 kHz mono PCM16 WAVs, clips.jsonl and long-180s.wav.
// Norwegian must be pinned in src/core/model.ts to those files' sizes and hashes.
const models = process.env.NO_MODELS!;
const quantization = process.env.NO_QUANTIZATION === 'int4' ? 'int4' : 'int8';
const clips = process.env.NO_CLIPS!;
test.skip(!models || !clips, 'Set NO_MODELS and NO_CLIPS.');
test('Norwegian Bokmål and Nynorsk through the real export', async ({ page }) => {
  test.setTimeout(1800000);
  const requested: string[] = [];
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => m.type() === 'error' && console.log('BROWSER', m.text()));
  const server = createServer((req, res) => {
    const name = req.url!.slice(1);
    if (!/^[a-zA-Z0-9_.-]+$/u.test(name)) return void res.writeHead(404).end();
    requested.push(name);
    const path = resolve(models, name);
    res.writeHead(200, {
      'content-length': statSync(path).size,
      'access-control-allow-origin': '*',
      'cross-origin-resource-policy': 'cross-origin',
    });
    createReadStream(path).pipe(res);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/`;
  const rows = (await readFile(resolve(clips, 'clips.jsonl'), 'utf8'))
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l) as { id: string; standard: string; ref: string; audio: string });
  const files = [...rows.map((r) => r.audio.split('/').at(-1)!), 'long-180s.wav'];
  const audio = await Promise.all(
    files.map(async (f) => Array.from(await readFile(resolve(clips, f)))),
  );
  try {
    await page.goto('/');
    const options = await page.locator('#language option').allTextContents();
    expect(options).toEqual(expect.arrayContaining(['Norwegian Bokmål', 'Norwegian Nynorsk']));
    const downloads: Record<string, string[]> = {};
    const results: Record<string, unknown> = {};
    for (const modelId of ['pianissimo-nb', 'pianissimo-nn']) {
      const before = requested.length;
      results[modelId] = await page.evaluate(
        async ({ modelId, base, files, audio, quantization }) => {
          const modulePath = '/sdk/pianissimo.js';
          const { Pianissimo } = await import(modulePath);
          const client = new Pianissimo();
          const out: Record<string, { text: string; seconds: number; duration: number }> = {};
          try {
            await client.load({ modelId, quantization, threads: 4, modelBaseUrl: base });
            for (const [i, name] of files.entries()) {
              const view = new DataView(new Uint8Array(audio[i]!).buffer);
              const pcm = new Float32Array((audio[i]!.length - 44) / 2);
              for (let j = 0; j < pcm.length; j++) pcm[j] = view.getInt16(44 + j * 2, true) / 32768;
              const t = await client.transcribe(pcm);
              out[name] = { text: t.text, seconds: t.processingSeconds, duration: t.duration };
            }
            return out;
          } finally {
            client.dispose();
          }
        },
        { modelId, base, files, audio, quantization },
      );
      downloads[modelId] = requested.slice(before);
    }
    await writeFile(
      test.info().outputPath(`norwegian-${quantization}.json`),
      JSON.stringify({ results, requested, rows }, null, 2),
    );
    console.log('RESULTS', JSON.stringify(results, null, 1));
    expect(downloads['pianissimo-nb']!.sort()).toEqual([
      `decoder_joint-model.${quantization}.onnx`,
      `encoder-model.${quantization}.onnx`,
      'nemo128.onnx',
      'vocab.txt',
    ]);
    expect(downloads['pianissimo-nn']).toEqual(['prompt.onnx']);
    const text = (id: string) =>
      Object.values(results[id] as Record<string, { text: string }>).map((r) => r.text);
    expect(text('pianissimo-nb').every((t) => t.length > 0)).toBe(true);
    expect(text('pianissimo-nn')).not.toEqual(text('pianissimo-nb'));
    expect(errors).toEqual([]);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  }
});
