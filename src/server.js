import http from 'node:http';
import { createReadStream, existsSync, readFileSync } from 'node:fs';
import { stat, mkdtemp, rm } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// Membaca .env sederhana (tanpa paket tambahan). Variabel yang sudah ada tidak ditimpa.
try {
  const envFile = path.join(ROOT, '.env');
  if (existsSync(envFile)) {
    for (const line of readFileSync(envFile, 'utf8').split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
      if (m && !line.trim().startsWith('#') && process.env[m[1]] === undefined) {
        process.env[m[1]] = m[2].replace(/^['"]|['"]$/g, '');
      }
    }
  }
} catch (err) {
  console.error('Gagal membaca .env:', err.message);
}

const { renderVideo } = await import('./render.js');
const { synthesizeVoiceover } = await import('./tts.js');
const storage = await import('./storage.js');

const PORT = Number(process.env.PORT) || 3001;
const SOURCE_DIR = path.resolve(ROOT, process.env.SOURCE_DIR || '../jotoast-ai-service/samples');
const OUT_DIR = path.join(ROOT, 'out');

let queue = Promise.resolve(); // render satu per satu

function send(res, code, body) {
  res.writeHead(code, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

// Mengambil klip dari Supabase bila aktif; kalau gagal, jatuh ke folder lokal.
async function resolveClipFile(sourceKey, tmpDir) {
  const base = path.basename(sourceKey);
  const local = path.join(SOURCE_DIR, base);
  if (storage.storageEnabled()) {
    const dest = path.join(tmpDir, base);
    try {
      await storage.downloadTo(storage.uploadObjectPath(base), dest);
      return dest;
    } catch {
      try {
        await storage.downloadTo(`uploads/${base}`, dest); // lokasi lama (tanpa folder tanggal)
        return dest;
      } catch (err) {
        console.warn(`[storage] ${err.message} Mencoba folder lokal.`);
      }
    }
  }
  if (!existsSync(local)) throw new Error(`Klip "${base}" tidak ditemukan.`);
  return local;
}

// Teks narasi boleh dikirim sebagai voiceoverText, script, di dalam concept, atau di dalam meta.
function pickVoiceText(body) {
  const { concept, meta = {} } = body;
  const raw = body.voiceoverText ?? body.script ?? concept?.script ?? concept?.voiceoverScript ?? meta.script ?? meta.voiceoverText;
  return typeof raw === 'string' ? raw.trim() : '';
}

// Membuat suara narasi. Kalau gagal atau dimatikan, video tetap dirender tanpa narasi.
async function makeVoiceover(text, tmpDir) {
  if (process.env.VOICEOVER === 'off') return null;
  if (!text) {
    console.warn('[voiceover] tidak ada naskah di permintaan, video tanpa narasi.');
    return null;
  }
  try {
    const started = Date.now();
    const file = await synthesizeVoiceover(text, path.join(tmpDir, 'voiceover.wav'));
    console.log(`[voiceover] selesai dalam ${((Date.now() - started) / 1000).toFixed(1)} detik`);
    return file;
  } catch (err) {
    console.warn(`[voiceover] dilewati: ${err.message}`);
    return null;
  }
}

async function handleRender(req, res) {
  let data = '';
  for await (const chunk of req) data += chunk;
  const body = JSON.parse(data);
  const { concept, meta = {} } = body;
  const clips = concept?.clips ?? [];
  if (!clips.length) return send(res, 400, { error: 'Konsep tidak punya klip.' });
  if (clips.some((c) => !c.sourceKey)) return send(res, 400, { error: 'sourceKey kosong.' });
  const voiceText = pickVoiceText(body);

  const name = `${randomUUID()}.mp4`;
  const outPath = path.join(OUT_DIR, name);
  const job = queue.then(async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'jotoast-src-'));
    try {
      const clipFiles = {};
      for (const c of clips) clipFiles[c.clipId] = await resolveClipFile(c.sourceKey, tmpDir);
      const voiceoverPath = await makeVoiceover(voiceText, tmpDir);
      const result = await renderVideo({ concept, clipFiles, outPath, voiceoverPath });
      let videoUrl = `http://localhost:${PORT}/results/${name}`;
      if (storage.storageEnabled()) {
        videoUrl = await storage.uploadFile(storage.resultObjectPath(meta, name), outPath, 'video/mp4');
      }
      return { videoUrl, durationSeconds: result.durationSeconds, voiceover: Boolean(voiceoverPath) };
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
  queue = job.catch(() => {});
  send(res, 200, await job);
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
  .listen(PORT, '127.0.0.1', () => {
    console.log(`Render worker di http://localhost:${PORT}`);
    console.log(storage.storageEnabled() ? '[storage] Supabase aktif.' : '[storage] Supabase mati, memakai folder lokal.');
    console.log(process.env.VOICEOVER === 'off' ? '[voiceover] mati.' : '[voiceover] aktif (butuh GEMINI_API_KEY).');
  });
