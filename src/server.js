import http from 'node:http';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderVideo } from './render.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.PORT) || 3001;
const SOURCE_DIR = path.resolve(ROOT, process.env.SOURCE_DIR || '../jotoast-ai-service/samples');
const OUT_DIR = path.join(ROOT, 'out');

let queue = Promise.resolve(); // render satu per satu

function send(res, code, body) {
  res.writeHead(code, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

async function handleRender(req, res) {
  let data = '';
  for await (const chunk of req) data += chunk;
  const { concept } = JSON.parse(data);
  const clips = concept?.clips ?? [];
  if (!clips.length) return send(res, 400, { error: 'Konsep tidak punya klip.' });

  const clipFiles = {};
  for (const c of clips) {
    if (!c.sourceKey) return send(res, 400, { error: 'sourceKey kosong.' });
    clipFiles[c.clipId] = path.join(SOURCE_DIR, path.basename(c.sourceKey));
  }

  const name = `${randomUUID()}.mp4`;
  const job = queue.then(() =>
    renderVideo({ concept, clipFiles, outPath: path.join(OUT_DIR, name) }),
  );
  queue = job.catch(() => {});
  const result = await job;
  send(res, 200, {
    videoUrl: `http://localhost:${PORT}/results/${name}`,
    durationSeconds: result.durationSeconds,
  });
}

async function handleResult(name, res) {
  const file = path.join(OUT_DIR, name);
  const info = await stat(file).catch(() => null);
  if (!info) return send(res, 404, { error: 'Video tidak ditemukan.' });
  res.writeHead(200, {
    'Content-Type': 'video/mp4',
    'Content-Length': info.size,
    'Content-Disposition': 'attachment; filename="jotoast.mp4"',
  });
  createReadStream(file).pipe(res);
}

http
  .createServer(async (req, res) => {
    try {
      const match = req.url.match(/^\/results\/([\w-]+\.mp4)$/);
      if (req.method === 'GET' && req.url === '/health') return send(res, 200, { status: 'ok' });
      if (req.method === 'POST' && req.url === '/render') return await handleRender(req, res);
      if (req.method === 'GET' && match) return await handleResult(match[1], res);
      send(res, 404, { error: 'Alamat tidak ditemukan.' });
    } catch (err) {
      console.error(err.message);
      send(res, 500, { error: err.message });
    }
  })
  .listen(PORT, '127.0.0.1', () => console.log(`Render worker di http://localhost:${PORT}`));