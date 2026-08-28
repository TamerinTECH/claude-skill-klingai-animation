import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { atlasApiBase, generateWithAtlas } from './atlas-cloud.mjs';

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json' }
  });
}

test('normalizes chat-style and media-style Atlas base URLs', () => {
  assert.equal(
    atlasApiBase({ ATLASCLOUD_API_BASE: 'https://api.atlascloud.ai/v1' }),
    'https://api.atlascloud.ai/api/v1'
  );
  assert.equal(
    atlasApiBase({ ATLASCLOUD_API_BASE_URL: 'https://api.atlascloud.ai/api/v1' }),
    'https://api.atlascloud.ai/api/v1'
  );
});

test('uploads once, submits one generation POST, polls, and downloads', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'atlas-provider-'));
  const image = join(directory, 'character.png');
  const output = join(directory, 'animation.mp4');
  await writeFile(image, Buffer.from('image'));

  const calls = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, options = {}) => {
    calls.push({ url: String(url), method: options.method || 'GET', body: options.body });
    if (String(url).endsWith('/uploadMedia')) {
      assert.ok(options.body instanceof FormData);
      return jsonResponse({ code: 200, data: { download_url: 'https://cdn.test/input.png' } });
    }
    if (String(url).endsWith('/generateVideo')) {
      const body = JSON.parse(options.body);
      assert.equal(body.model, 'kwaivgi/kling-v3.0-std/image-to-video');
      assert.equal(body.image, 'https://cdn.test/input.png');
      assert.equal(body.duration, 5);
      assert.equal(body.sound, false);
      return jsonResponse({ code: 200, data: { id: 'prediction-1', status: 'starting' } });
    }
    if (String(url).includes('/prediction/')) {
      return jsonResponse({
        code: 200,
        data: { id: 'prediction-1', status: 'completed', outputs: ['https://cdn.test/video.mp4'] }
      });
    }
    if (String(url) === 'https://cdn.test/video.mp4') {
      return new Response(Buffer.from('video-bytes'), { status: 200 });
    }
    throw new Error(`Unexpected URL: ${url}`);
  };

  try {
    const result = await generateWithAtlas(
      {
        image,
        prompt: 'A character waving on a green background',
        duration: '5',
        output,
        mode: 'std',
        timeout: '1',
        'poll-interval': '0.001'
      },
      { ATLASCLOUD_API_KEY: 'test-key' }
    );

    assert.equal(result.success, true);
    assert.equal(result.provider, 'atlas');
    assert.deepEqual(await readFile(output), Buffer.from('video-bytes'));
    assert.equal(calls.filter(call => call.url.endsWith('/uploadMedia')).length, 1);
    assert.equal(calls.filter(call => call.url.endsWith('/generateVideo')).length, 1);
    assert.equal(calls.filter(call => call.url.includes('/prediction/')).length, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('rejects unsupported mode before any network call', async () => {
  let called = false;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    called = true;
    throw new Error('network should not be called');
  };
  try {
    await assert.rejects(
      generateWithAtlas(
        { image: '/tmp/not-used.png', mode: 'turbo' },
        { ATLASCLOUD_API_KEY: 'test-key' }
      ),
      /--mode must be std or pro/
    );
    assert.equal(called, false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
