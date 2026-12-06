import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

const DEFAULT_MODEL = 'gemini-3.8-flash-lite-tts';
const DEFAULT_VOICE = 'Kore';

// Membersihkan naskah supaya yang dibacakan hanya kalimatnya (tanpa emoji, hashtag, atau tanda aneh).
export function cleanScript(text) {
  return String(text || '')
    .replace(/#[\p{L}\p{N}_]+/gu, '')
    .replace(/[\p{Extended_Pictographic}\uFE0F]/gu, '')
    .replace(/["“”*_`]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 700);
}

// Membungkus PCM 16-bit mono menjadi file WAV.
function pcmToWav(pcm, sampleRate = 24000) {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVEfmt ', 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

/**
 * Membuat suara narasi dari teks lewat Gemini TTS dan menyimpannya sebagai WAV.
 * Mengembalikan path file, atau melempar error (pemanggil sebaiknya menangkapnya dan lanjut tanpa narasi).
 * Env: GEMINI_API_KEY (wajib), TTS_MODEL, TTS_VOICE, TTS_BASE_URL (untuk uji).
 */
export async function synthesizeVoiceover(text, outPath, options = {}) {
  const {
    apiKey = process.env.GEMINI_API_KEY,
    model = process.env.TTS_MODEL || DEFAULT_MODEL,
    voice = process.env.TTS_VOICE || DEFAULT_VOICE,
    baseUrl = process.env.TTS_BASE_URL || 'https://generativelanguage.googleapis.com',
    timeoutMs = 60000,
    retries = 2,
  } = options;

  const script = cleanScript(text);
  if (!script) throw new Error('Naskah kosong, tidak ada yang dibacakan.');
  if (!apiKey) throw new Error('GEMINI_API_KEY belum diatur di render worker.');

  const url = `${baseUrl}/v1beta/models/${model}:generateContent`;
  const body = JSON.stringify({
    contents: [{ parts: [{ text: script }] }],
    generationConfig: {
      responseModalities: ['AUDIO'],
      speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: voice } } },
    },
  });

  let lastError;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
        body,
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) {
        const detail = (await res.text()).replace(/\s+/g, ' ').slice(0, 300);
        const err = new Error(`TTS gagal (HTTP ${res.status}): ${detail}`);
        err.retryable = res.status === 429 || res.status >= 500;
        throw err;
      }
      const json = await res.json();
      const part = json?.candidates?.[0]?.content?.parts?.find((p) => p.inlineData?.data);
      if (!part) throw new Error('TTS tidak mengembalikan audio.');
      const bytes = Buffer.from(part.inlineData.data, 'base64');
      const mime = String(part.inlineData.mimeType || '').toLowerCase();
      let wav = bytes;
      if (!bytes.subarray(0, 4).equals(Buffer.from('RIFF'))) {
        // PCM mentah (model lama): bungkus dengan header WAV
        const rate = Number(/rate=(\d+)/.exec(mime)?.[1]) || 24000;
        wav = pcmToWav(bytes, rate);
      }
      await mkdir(path.dirname(path.resolve(outPath)), { recursive: true });
      await writeFile(outPath, wav);
      return outPath;
    } catch (err) {
      lastError = err;
      const retryable = err.retryable || err.name === 'TimeoutError' || err.name === 'TypeError';
      if (!retryable || attempt === retries) break;
      await new Promise((r) => setTimeout(r, 1500 * (attempt + 1)));
    }
  }
  throw lastError;
}
