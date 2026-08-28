#!/usr/bin/env node

/**
 * Atlas Cloud Kling Image-to-Video Provider
 *
 * Uploads a local character image, submits one Kling generation request,
 * polls the prediction with bounded GET retries, and downloads the MP4.
 */

import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { basename, dirname, extname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const MODELS = {
  std: 'kwaivgi/kling-v3.0-std/image-to-video',
  pro: 'kwaivgi/kling-v3.0-pro/image-to-video'
};

const TRANSIENT_STATUS = new Set([408, 429, 500, 502, 503, 504]);

export function parseArgs(argv) {
  const args = {};
  for (const arg of argv.slice(2)) {
    const match = arg.match(/^--([^=]+)=(.*)$/);
    if (match) args[match[1]] = match[2];
    else if (arg.startsWith('--')) args[arg.slice(2)] = true;
  }
  return args;
}

export function atlasApiBase(env = process.env) {
  const raw = env.ATLASCLOUD_API_BASE_URL
    || env.ATLASCLOUD_API_BASE
    || env.ATLAS_CLOUD_API_BASE
    || 'https://api.atlascloud.ai';
  const url = new URL(raw);
  const path = url.pathname.replace(/\/$/, '');
  if (path === '' || path === '/v1' || path === '/api/v1') {
    return `${url.origin}/api/v1`;
  }
  return `${url.origin}${path}/api/v1`;
}

function sleep(ms) {
  return new Promise(resolvePromise => setTimeout(resolvePromise, ms));
}

async function readJsonResponse(response) {
  const text = await response.text();
  let payload;
  try {
    payload = JSON.parse(text);
  } catch {
    throw new Error(`Atlas Cloud returned non-JSON (${response.status})`);
  }
  if (!response.ok || ![undefined, 0, 200].includes(payload.code)) {
    const message = payload.msg || payload.message || response.statusText;
    throw new Error(`Atlas Cloud API error (${response.status}): ${message}`);
  }
  return payload.data ?? payload;
}

async function atlasRequest(url, apiKey, options = {}, getRetries = 0) {
  const method = options.method || 'GET';
  const attempts = method === 'GET' ? getRetries + 1 : 1;
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      const response = await fetch(url, {
        ...options,
        headers: {
          Accept: 'application/json',
          Authorization: `Bearer ${apiKey}`,
          ...options.headers
        }
      });
      if (!response.ok && method === 'GET' && TRANSIENT_STATUS.has(response.status)
          && attempt + 1 < attempts) {
        await sleep(2 ** attempt * 1000);
        continue;
      }
      return await readJsonResponse(response);
    } catch (error) {
      if (method !== 'GET' || attempt + 1 >= attempts) throw error;
      await sleep(2 ** attempt * 1000);
    }
  }
  throw new Error('Atlas Cloud request failed');
}

function mimeType(path) {
  const types = {
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.png': 'image/png'
  };
  return types[extname(path).toLowerCase()] || 'application/octet-stream';
}

async function uploadImage(imagePath, apiBase, apiKey) {
  const content = await readFile(imagePath);
  if (content.length > 10 * 1024 * 1024) {
    throw new Error('Atlas Cloud input images must be 10MB or smaller');
  }
  const form = new FormData();
  form.append('file', new Blob([content], { type: mimeType(imagePath) }), basename(imagePath));
  const result = await atlasRequest(
    `${apiBase}/model/uploadMedia`,
    apiKey,
    { method: 'POST', body: form }
  );
  const imageUrl = result.download_url;
  if (typeof imageUrl !== 'string' || !imageUrl.startsWith('https://')) {
    throw new Error('Atlas Cloud upload did not return an HTTPS download URL');
  }
  return imageUrl;
}

async function downloadVideo(url, outputPath) {
  if (typeof url !== 'string' || !url.startsWith('https://')) {
    throw new Error('Atlas Cloud returned an invalid video URL');
  }
  const response = await fetch(url, { headers: { Accept: 'video/*' } });
  if (!response.ok) {
    throw new Error(`Video download failed: ${response.status} ${response.statusText}`);
  }
  const target = resolve(outputPath);
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, Buffer.from(await response.arrayBuffer()));
  return target;
}

export async function generateWithAtlas(options, env = process.env) {
  const apiKey = env.ATLASCLOUD_API_KEY || env.ATLAS_CLOUD_API_KEY;
  if (!apiKey) throw new Error('ATLASCLOUD_API_KEY is required');
  if (!options.image) throw new Error('--image=<path> is required');

  const mode = options.mode || 'std';
  if (!MODELS[mode]) throw new Error('--mode must be std or pro');
  const duration = Number(options.duration || 5);
  if (!Number.isInteger(duration) || duration < 3 || duration > 15) {
    throw new Error('--duration must be an integer from 3 to 15');
  }
  const prompt = options.prompt || '';
  if (prompt.length > 2500) throw new Error('--prompt must be 2500 characters or fewer');

  const timeoutSeconds = Number(options.timeout || 600);
  const pollIntervalMs = Number(options['poll-interval'] || 10) * 1000;
  if (!(timeoutSeconds > 0) || !(pollIntervalMs > 0)) {
    throw new Error('--timeout and --poll-interval must be greater than zero');
  }

  const apiBase = atlasApiBase(env);
  const imageUrl = await uploadImage(resolve(options.image), apiBase, apiKey);
  const model = MODELS[mode];
  const payload = {
    model,
    image: imageUrl,
    prompt,
    duration,
    sound: false,
    resolution: mode === 'pro' ? '1080P' : '720P'
  };
  if (options['negative-prompt']) payload.negative_prompt = options['negative-prompt'];

  console.log('=== Atlas Cloud Kling Image-to-Video ===');
  console.log(`Image: ${options.image}`);
  console.log(`Model: ${model} | Duration: ${duration}s | Mode: ${mode}`);
  console.log(`Output: ${options.output || './animation.mp4'}`);
  console.log('Submitting generation request...');

  // This generation request may be billable and is intentionally sent once.
  const created = await atlasRequest(
    `${apiBase}/model/generateVideo`,
    apiKey,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    }
  );
  const predictionId = created.id;
  if (typeof predictionId !== 'string' || !predictionId) {
    throw new Error('Atlas Cloud did not return a prediction id');
  }

  const deadline = Date.now() + timeoutSeconds * 1000;
  let prediction = created;
  while (true) {
    const status = String(prediction.status || '').toLowerCase();
    if (status === 'completed' || status === 'succeeded') {
      const videoUrl = prediction.outputs?.find(value => typeof value === 'string');
      if (!videoUrl) throw new Error('Atlas Cloud completed without a video URL');
      const outputPath = await downloadVideo(videoUrl, options.output || './animation.mp4');
      return {
        success: true,
        provider: 'atlas',
        predictionId,
        videoUrl,
        outputPath,
        duration: String(duration),
        model,
        mode
      };
    }
    if (['failed', 'canceled', 'cancelled'].includes(status)) {
      throw new Error(`Atlas Cloud generation failed: ${prediction.error || status}`);
    }
    if (Date.now() >= deadline) throw new Error('Atlas Cloud generation timed out');
    await sleep(pollIntervalMs);
    prediction = await atlasRequest(
      `${apiBase}/model/prediction/${encodeURIComponent(predictionId)}`,
      apiKey,
      {},
      2
    );
    console.log(`  Status: ${prediction.status || 'unknown'}`);
  }
}

async function main() {
  try {
    const result = await generateWithAtlas(parseArgs(process.argv));
    console.log('\n=== RESULT ===');
    console.log(JSON.stringify(result, null, 2));
  } catch (error) {
    console.error(`Fatal error: ${error.message}`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await main();
}
