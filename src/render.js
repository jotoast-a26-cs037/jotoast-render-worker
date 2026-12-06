import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { existsSync, readdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const WIDTH = 720;
export const HEIGHT = 1280;
const FPS = 30;
const FADE_SECONDS = 0.25;
const FLASH_SECONDS = 0.12;
const MIN_SEGMENT_SECONDS = 0.5;
const OUTRO_SECONDS = 2.4;
const ACCENT = '0xFFD23F'; // kuning toast
const DARK = '0x1B1B1B';
const RED = '0xE63946';
const SAFE_BOTTOM = 0.72; // teks utama tidak boleh melewati 72% tinggi layar (area bawah tertutup UI TikTok/IG)
const BAR_H = 8; // tinggi bar progres di bawah
const SLIDE_SECONDS = 0.28;

// Tingkat render per potongan, dari paling lengkap ke paling sederhana.
// full    : semua efek (logo, bar, whoosh, slide/flash, gerak kamera)
// safe    : tanpa logo, bar, whoosh, dan slide/flash (teks merek biasa)
// minimal : tanpa gerak kamera dan koreksi warna, teks tetap ada
// bare    : hanya potong dan skala, tanpa teks (supaya video tetap jadi)
const MODES = ['full', 'safe', 'minimal', 'bare'];

// Dipakai kalau clip tidak menyebut efek: gerak bergantian supaya tiap potongan terasa beda.
const AUTO_EFFECTS = ['punch', 'zoom_in', 'pan', 'zoom_out'];

// Bisa ditimpa lewat concept.outro. Cek ulang isinya sebelum dipakai pemilik.
export const BRAND = {
  tag: 'JO TOAST',
  title: 'JO TOAST',
  slogan: 'Rasanya JO TOAST Banget di Mulut',
  address: 'Jl. Raya Telang, Barat Medan Cafe',
  contact: 'WA 0896-7575-5295  |  @Jotoast',
};

// Logo: bawaan assets/logo.png di folder render worker, bisa diganti lewat env LOGO_PATH.
// Kalau file tidak ada, tampilan kembali memakai teks "JO TOAST".
const DEFAULT_MUSIC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'assets', 'music.mp3');
const DEFAULT_LOGO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'assets', 'logo.png');
const LOGO_CORNER = { w: 190, h: 120, x: 36, y: 100 }; // kotak maksimum logo kecil di pojok atas
const LOGO_OUTRO = { w: 460, h: 420, top: 128 }; // kotak logo besar di kartu penutup

// Musik: kalau ada folder assets/music berisi lagu, satu lagu dipilih acak tiap render.
// Kalau folder itu tidak ada atau kosong, dipakai assets/music.mp3.
const MUSIC_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'assets', 'music');

function pickMusic() {
  try {
    const files = readdirSync(MUSIC_DIR).filter((f) => /\.(mp3|m4a|wav)$/i.test(f));
    if (files.length) return path.join(MUSIC_DIR, files[Math.floor(Math.random() * files.length)]);
  } catch {
    // folder tidak ada: pakai musik tunggal
  }
  return DEFAULT_MUSIC;
}

export function defaultLogoPath() {
  return process.env.LOGO_PATH || DEFAULT_LOGO;
}

// Logo dipakai hanya kalau file ada dan bisa dibaca sebagai gambar. File rusak bisa membuat FFmpeg menggantung.
async function resolveLogo(p) {
  if (!p || !existsSync(p)) return null;
  try {
    const { stdout } = await run(
      'ffprobe',
      ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height', '-of', 'csv=p=0', p],
      { timeoutMs: 15000 },
    );
    const [w, h] = stdout.trim().split(',').map(Number);
    if (!(w > 0 && h > 0)) throw new Error('bukan file gambar yang valid');
    return path.resolve(p);
  } catch (err) {
    console.warn(`[render] logo tidak bisa dibaca, dipakai teks merek: ${err.message}`);
    return null;
  }
}

// ---------- utilitas ----------

// Mengambil baris yang kemungkinan besar menjelaskan penyebab gagal dari keluaran FFmpeg.
function summarizeError(stderr) {
  const lines = String(stderr)
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const key = lines.filter((l) =>
    /(error|invalid|unable|cannot|could not|no such|not found|failed|unknown|missing|unsupported|mismatch)/i.test(l),
  );
  const picked = (key.length ? key : lines).slice(0, 6).concat(key.length ? [] : []);
  const tail = lines.slice(-3);
  return [...new Set([...picked, ...tail])].join(' | ').slice(0, 900);
}

function run(cmd, args, options = {}) {
  return new Promise((resolve, reject) => {
    const finalArgs = cmd === 'ffmpeg' ? ['-hide_banner', '-nostats', ...args] : args;
    if (process.env.RENDER_DEBUG === 'on') console.log(`[render] ${cmd} ${finalArgs.join(' ')}`);
    const { timeoutMs = Number(process.env.FFMPEG_TIMEOUT_MS) || 240000, ...spawnOptions } = options;
    const child = spawn(cmd, finalArgs, { ...spawnOptions, stdio: ['ignore', 'pipe', 'pipe'] });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, timeoutMs);
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    // simpan bagian awal (biasanya berisi penyebab) dan bagian akhir
    let head = '';
    child.stderr.on('data', (d) => {
      if (head.length < 3000) head += d;
      stderr = (stderr + d).slice(-4000);
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      if (err.code === 'ENOENT') {
        reject(new Error(`Perintah "${cmd}" tidak ditemukan. Pasang FFmpeg dan pastikan ada di PATH.`));
      } else {
        reject(err);
      }
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (timedOut) reject(new Error(`${cmd} dihentikan karena lebih dari ${Math.round(timeoutMs / 1000)} detik tanpa selesai (file input mungkin rusak).`));
      else if (code === 0) resolve({ stdout, stderr });
      else reject(new Error(`${cmd} gagal (kode ${code}): ${summarizeError(head + '\n' + stderr)}`));
    });
  });
}

export function defaultFontPath() {
  if (process.env.FONT_PATH) return process.env.FONT_PATH;
  if (process.platform === 'win32') {
    // Impact lebih "pendek dan tebal", cocok untuk teks video. Kalau tidak ada, pakai Arial Bold.
    return existsSync('C:/Windows/Fonts/impact.ttf')
      ? 'C:/Windows/Fonts/impact.ttf'
      : 'C:/Windows/Fonts/arialbd.ttf';
  }
  if (process.platform === 'darwin') return '/System/Library/Fonts/Supplemental/Arial Bold.ttf';
  return '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf';
}

// Path untuk dipakai di dalam string filter FFmpeg (titik dua harus di-escape).
function filterPath(p) {
  return p.replace(/\\/g, '/').replace(/:/g, '\\:');
}

// Memecah teks overlay jadi beberapa baris pendek.
export function wrapText(text, maxChars = 18) {
  const words = String(text || '').trim().split(/\s+/).filter(Boolean);
  const lines = [];
  let line = '';
  for (const w of words) {
    if (line && (line + ' ' + w).length > maxChars) {
      lines.push(line);
      line = w;
    } else {
      line = line ? `${line} ${w}` : w;
    }
  }
  if (line) lines.push(line);
  return lines.join('\n');
}

// Maksimal 3 baris: kalau terlalu panjang, lebarkan batas karakter per baris.
function wrapMax3(text, startChars) {
  for (const mc of [startChars, startChars + 4, startChars + 8, startChars + 14, 60]) {
    const lines = wrapText(text, mc).split('\n').filter(Boolean);
    if (lines.length <= 3) return lines;
  }
  return wrapText(text, 60).split('\n').filter(Boolean).slice(0, 3);
}

async function probe(file) {
  const dur = await run('ffprobe', [
    '-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file,
  ]);
  const aud = await run('ffprobe', [
    '-v', 'error', '-select_streams', 'a', '-show_entries', 'stream=index', '-of', 'csv=p=0', file,
  ]);
  return {
    duration: Number.parseFloat(dur.stdout.trim()) || 0,
    hasAudio: aud.stdout.trim().length > 0,
  };
}

const num = (n) => Number(n).toFixed(3);

// ---------- gerak kamera (zoom, pan, getar) ----------

/**
 * Mengembalikan daftar filter yang mengubah frame WIDTH x HEIGHT menjadi frame yang bergerak.
 * Semua ekspresi memakai t (detik sejak awal potongan) dan diberi tanda kutip tunggal
 * supaya koma di dalamnya tidak dianggap pemisah filter.
 */
function motionFilters(effect, dur, index) {
  const W = WIDTH;
  const H = HEIGHT;
  const prog = `min(t/${num(dur)},1)`;
  const zoom = (z) =>
    `scale=w='trunc(${W}*(${z})/2)*2':h='trunc(${H}*(${z})/2)*2':eval=frame,crop=${W}:${H}`;

  switch (effect) {
    case 'zoom_in':
      return [zoom(`1+0.12*${prog}`)];
    case 'zoom_out':
      return [zoom(`1.12-0.12*${prog}`)];
    case 'punch': // mulai agak besar lalu "mendarat", disambung zoom pelan
      return [zoom(`1.03+0.14*pow(1-min(t/0.4,1),2)+0.05*${prog}`)];
    case 'pan': {
      const x = index % 2 === 0 ? prog : `1-${prog}`;
      return [
        `scale=${Math.round((W * 1.18) / 2) * 2}:${Math.round((H * 1.18) / 2) * 2}`,
        `crop=${W}:${H}:x='(iw-ow)*(${x})':y='(ih-oh)/2'`,
      ];
    }
    case 'shake':
      return [
        `scale=${Math.round((W * 1.08) / 2) * 2}:${Math.round((H * 1.08) / 2) * 2}`,
        `crop=${W}:${H}:x='(iw-ow)/2+14*sin(t*40)':y='(ih-oh)/2+14*cos(t*47)'`,
      ];
    default:
      return [];
  }
}

// ---------- teks beranimasi ----------

/**
 * Satu drawtext per baris. Tiap baris muncul meluncur dari bawah sambil memudar masuk,
 * berurutan (selisih 0,08 detik), lalu memudar keluar sebelum potongan habis.
 * style 'sticker' = kotak kuning dengan teks gelap, 'outline' = teks putih berkontur.
 */
async function textFilters({ lines, style, size, dur, workDir, fontPath, y0, name, delay = 0.1 }) {
  const filters = [];
  const lineHeight = Math.round(size * (style === 'sticker' ? 1.5 : 1.22));
  const d = num(dur);
  for (let i = 0; i < lines.length; i += 1) {
    const file = `${name}_${i}.txt`;
    await writeFile(path.join(workDir, file), lines[i], 'utf8');
    const t0 = num(delay + 0.08 * i);
    const inP = `min(max((t-${t0})/0.35,0),1)`;
    const alpha = `min(max((t-${t0})/0.2,0),1)*min(max((${d}-0.2-t)/0.2,0),1)`;
    const y = `${y0 + i * lineHeight}+70*pow(1-${inP},3)`;
    const look =
      style === 'sticker'
        ? `fontcolor=${DARK}:box=1:boxcolor=${ACCENT}:boxborderw=16`
        : 'fontcolor=white:borderw=7:bordercolor=black:shadowx=4:shadowy=4:shadowcolor=black@0.5';
    filters.push(
      `drawtext=fontfile='${filterPath(fontPath)}':textfile='${file}':expansion=none` +
        `:fontsize=${size}:${look}:x=(w-text_w)/2:y='${y}':alpha='${alpha}'`,
    );
  }
  return filters;
}

// ---------- satu potongan ----------

// Menghitung bagian klip yang dipakai dan durasinya. Dipisah supaya total durasi diketahui
// sebelum render (dibutuhkan bar progres).
async function planClip(clip, file) {
  const { duration: fileDuration, hasAudio } = await probe(file);
  if (!fileDuration) throw new Error(`Durasi klip ${clip.clipId} tidak terbaca.`);
  const start = Math.min(
    Math.max(Number(clip.startSeconds) || 0, 0),
    Math.max(fileDuration - MIN_SEGMENT_SECONDS, 0),
  );
  const end = Math.min(Number(clip.endSeconds) || fileDuration, fileDuration);
  const dur = Math.max(end - start, MIN_SEGMENT_SECONDS);
  return { start, dur, hasAudio };
}

async function renderSegment({ clip, file, plan, index, offset, total, workDir, fontPath, logoPath, mode = 'full' }) {
  const { start, dur, hasAudio } = plan;
  const durS = dur.toFixed(3);
  const isFull = mode === 'full';
  const hasMotion = mode === 'full' || mode === 'safe';
  const hasText = mode !== 'bare';
  const useLogo = isFull && Boolean(logoPath);

  const knownEffects = ['zoom_in', 'zoom_out', 'punch', 'pan', 'shake', 'none'];
  const effect = !hasMotion
    ? 'none'
    : knownEffects.includes(clip.effect)
      ? clip.effect
      : AUTO_EFFECTS[index % AUTO_EFFECTS.length];

  const filters = [
    `fps=${FPS}`,
    `scale=${WIDTH}:${HEIGHT}:force_original_aspect_ratio=increase`,
    `crop=${WIDTH}:${HEIGHT}`,
    // rekaman ponsel bisa 10-bit atau HDR: samakan ke 8-bit dulu supaya filter di bawah aman
    'format=yuv420p',
    ...motionFilters(effect, dur, index),
  ];
  if (hasMotion) {
    // warna lebih hangat dan hidup supaya makanan menggugah
    filters.push(
      'eq=contrast=1.08:saturation=1.3:brightness=0.02',
      'colorbalance=rs=0.04:bs=-0.04:rm=0.03:bm=-0.03',
      'vignette=PI/6',
    );
  }
  filters.push('setsar=1');
  const audioFilters = ['aformat=sample_rates=44100:channel_layouts=stereo'];

  // Potongan pertama tidak diberi transisi masuk, karena tidak ada potongan sebelumnya.
  let transition = index === 0 ? 'cut' : clip.transition;
  if (!isFull && (transition === 'slide' || transition === 'flash')) transition = 'cut';
  if (mode === 'minimal' || mode === 'bare') transition = 'cut';
  if (transition === 'flash') {
    filters.push(`fade=t=in:st=0:d=${FLASH_SECONDS}:color=white`);
  } else if (transition === 'slide') {
    // video meluncur masuk dari kanan: kanvas 2x lebar [gelap | video], jendela crop bergeser ke kanan
    filters.push(
      `pad=w=iw*2:h=ih:x=iw:y=0:color=${DARK}`,
      `crop=w=iw/2:h=ih:x='(iw/2)*(1-pow(1-min(t/${SLIDE_SECONDS},1),3))':y=0`,
      'setsar=1',
    );
  } else if (transition === 'fade' && dur >= 1) {
    const fadeOutAt = (dur - FADE_SECONDS).toFixed(3);
    filters.push(`fade=t=in:st=0:d=${FADE_SECONDS}`, `fade=t=out:st=${fadeOutAt}:d=${FADE_SECONDS}`);
    audioFilters.push(`afade=t=in:st=0:d=${FADE_SECONDS}`, `afade=t=out:st=${fadeOutAt}:d=${FADE_SECONDS}`);
  }

  // Filter yang digambar di atas logo dan bar (teks, lencana).
  const post = [];

  if (hasText) {
    // label merek di pojok atas: logo kalau ada, kalau tidak teks "JO TOAST"
    if (!useLogo) {
      await writeFile(path.join(workDir, `brand${index}.txt`), BRAND.tag, 'utf8');
      post.push(
        `drawtext=fontfile='${filterPath(fontPath)}':textfile='brand${index}.txt':expansion=none` +
          `:fontsize=26:fontcolor=white@0.85:borderw=3:bordercolor=black@0.6:x=36:y=${LOGO_CORNER.y + 12}`,
      );
    }

    // teks utama: potongan pertama jadi "hook" yang lebih besar dan berkotak kuning.
    // Blok teks diberi jangkar di zona aman: bagian bawahnya tidak melewati SAFE_BOTTOM.
    const isHook = index === 0;
    const lines = wrapMax3(clip.overlayText, isHook ? 13 : 15);
    if (lines.length) {
      const size = isHook ? 66 : 62;
      const style = isHook ? 'sticker' : 'outline';
      const lh = Math.round(size * (style === 'sticker' ? 1.5 : 1.22));
      const blockH = (lines.length - 1) * lh + Math.round(size * 1.25);
      const y0 = Math.max(Math.round(HEIGHT * SAFE_BOTTOM - blockH), Math.round(HEIGHT * 0.4));
      post.push(
        ...(await textFilters({ lines, style, size, dur, workDir, fontPath, y0, name: `text${index}` })),
      );
    }

    // lencana harga atau label khusus (opsional), misalnya "Rp8.000"
    if (clip.badge) {
      const [badgeLine] = wrapMax3(clip.badge, 16);
      await writeFile(path.join(workDir, `badge${index}.txt`), badgeLine, 'utf8');
      const d = num(dur);
      const inP = 'min(max((t-0.5)/0.3,0),1)';
      post.push(
        `drawtext=fontfile='${filterPath(fontPath)}':textfile='badge${index}.txt':expansion=none` +
          `:fontsize=46:fontcolor=white:box=1:boxcolor=${RED}:boxborderw=14` +
          `:x='w-text_w-40-80*pow(1-${inP},3)':y=${Math.round(HEIGHT * 0.17)}` +
          `:alpha='${inP}*min(max((${d}-0.2-t)/0.2,0),1)'`,
      );
    }
  }

  // ----- susun input dan graf filter -----
  const args = ['-y', '-ss', start.toFixed(3), '-t', durS, '-i', file];
  let audioIn = '0:a';
  let nextIdx = 1;
  if (!hasAudio) {
    args.push('-f', 'lavfi', '-t', durS, '-i', 'anullsrc=r=44100:cl=stereo');
    audioIn = '1:a';
    nextIdx = 2;
  }
  let logoIdx = null;
  if (useLogo) {
    args.push('-loop', '1', '-i', logoPath);
    logoIdx = nextIdx;
  }

  const g = [`[0:v]${filters.join(',')}[base]`];
  let cur = 'base';
  if (useLogo) {
    g.push(
      `[${logoIdx}:v]scale=w=${LOGO_CORNER.w}:h=${LOGO_CORNER.h}:force_original_aspect_ratio=decrease,format=rgba[lg]`,
      `[${cur}][lg]overlay=x=${LOGO_CORNER.x}:y=${LOGO_CORNER.y}:format=auto[vlogo]`,
    );
    cur = 'vlogo';
  }
  if (isFull && process.env.PROGRESS_BAR !== 'off' && total > 0) {
    g.push(
      `color=c=${ACCENT}:s=${WIDTH}x${BAR_H}:r=${FPS}:d=${durS}[bar]`,
      `[${cur}][bar]overlay=x='w*((${num(offset)}+t)/${num(total)}-1)':y=${HEIGHT - BAR_H}:format=auto[vbar]`,
    );
    cur = 'vbar';
  }
  g.push(`[${cur}]${[...post, 'null'].join(',')}[vout]`);

  // suara: efek "whoosh" pendek di awal potongan yang memakai transisi slide atau flash
  g.push(`[${audioIn}]${audioFilters.join(',')}[a0]`);
  const useSfx = isFull && process.env.SFX !== 'off' && (transition === 'slide' || transition === 'flash');
  if (useSfx) {
    g.push(
      'anoisesrc=d=0.3:c=pink:r=44100:a=0.7,aformat=sample_rates=44100:channel_layouts=stereo,' +
        `highpass=f=300,afade=t=in:d=0.1,afade=t=out:st=0.1:d=0.2,volume=0.5,apad=whole_dur=${durS}[sfx]`,
      '[a0][sfx]amix=inputs=2:duration=first:dropout_transition=0,volume=2[aout]',
    );
  } else {
    g.push('[a0]anull[aout]');
  }

  const out = `seg${index}.mp4`;
  args.push(
    '-filter_complex', g.join(';'),
    '-map', '[vout]', '-map', '[aout]',
    '-t', durS,
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '24', '-pix_fmt', 'yuv420p', '-r', String(FPS),
    '-threads', '2',
    '-c:a', 'aac', '-b:a', '128k', '-ar', '44100', '-ac', '2',
    out,
  );
  await run('ffmpeg', args, { cwd: workDir });
  return { file: out, duration: dur };
}

// Mencoba tiap tingkat render sampai ada yang berhasil. Mengembalikan null kalau semuanya gagal.
async function renderSegmentSafely(params) {
  const forced = process.env.RENDER_MODE;
  const startAt = Math.max(MODES.indexOf(forced), 0);
  let lastError;
  for (const mode of MODES.slice(startAt)) {
    try {
      const seg = await renderSegment({ ...params, mode });
      if (mode !== 'full') {
        console.warn(`[render] potongan ${params.index + 1} dirender dengan mode "${mode}"`);
      }
      return { seg, mode };
    } catch (err) {
      lastError = err;
      console.warn(`[render] potongan ${params.index + 1} gagal di mode "${mode}": ${err.message}`);
    }
  }
  return { seg: null, error: lastError };
}

// ---------- kartu penutup (logo, slogan, alamat) ----------

async function renderOutro({ outro, index, workDir, fontPath, logoPath }) {
  const o = { ...BRAND, ...(typeof outro === 'object' && outro ? outro : {}) };
  const dur = OUTRO_SECONDS;
  const d = num(dur);
  const ff = filterPath(fontPath);
  const parts = [
    // judul teks hanya dipakai kalau tidak ada logo
    { key: 'title', text: logoPath ? '' : o.title, size: 96, color: ACCENT, y: 0.36, at: 0.1 },
    { key: 'slogan', text: o.slogan, size: 38, color: 'white', y: 0.48, at: 0.35 },
    { key: 'addr', text: o.address, size: 32, color: 'white@0.9', y: 0.62, at: 0.6 },
    { key: 'contact', text: o.contact, size: 32, color: ACCENT, y: 0.68, at: 0.8 },
  ].filter((p) => p.text);

  const filters = [`drawbox=x='(iw-320)/2':y=ih*0.445:w=320:h=6:color=${ACCENT}:t=fill`];
  for (const p of parts) {
    const lines = p.key === 'slogan' ? wrapMax3(p.text, 24) : [String(p.text)];
    for (let i = 0; i < lines.length; i += 1) {
      const file = `outro_${p.key}_${i}.txt`;
      await writeFile(path.join(workDir, file), lines[i], 'utf8');
      const inP = `min(max((t-${num(p.at)})/0.4,0),1)`;
      const y = `${Math.round(HEIGHT * p.y) + i * Math.round(p.size * 1.3)}+50*pow(1-${inP},3)`;
      filters.push(
        `drawtext=fontfile='${ff}':textfile='${file}':expansion=none:fontsize=${p.size}` +
          `:fontcolor=${p.color}:x=(w-text_w)/2:y='${y}':alpha='${inP}*min(max((${d}-0.15-t)/0.15,0),1)'`,
      );
    }
  }

  const out = `seg${index}.mp4`;
  const args = [
    '-y',
    '-f', 'lavfi', '-t', d, '-i', `color=c=${DARK}:s=${WIDTH}x${HEIGHT}:r=${FPS}`,
    '-f', 'lavfi', '-t', d, '-i', 'anullsrc=r=44100:cl=stereo',
  ];
  let videoArgs;
  if (logoPath) {
    args.push('-loop', '1', '-i', logoPath);
    const { w, h, top } = LOGO_OUTRO;
    const inP = 'min(max((t-0.1)/0.4,0),1)';
    const graph =
      `[2:v]scale=w=${w}:h=${h}:force_original_aspect_ratio=decrease,format=rgba,` +
      `fade=t=in:st=0.1:d=0.4:alpha=1,fade=t=out:st=${num(dur - 0.15)}:d=0.15:alpha=1[lg];` +
      `[0:v][lg]overlay=x='(W-w)/2':y='${top}+(${h}-h)/2+40*pow(1-${inP},3)':format=auto,` +
      `${filters.join(',')},setsar=1[vout]`;
    videoArgs = ['-filter_complex', graph, '-map', '[vout]'];
  } else {
    videoArgs = ['-vf', `${filters.join(',')},setsar=1`];
  }
  await run(
    'ffmpeg',
    [
      ...args,
      ...videoArgs,
      ...(logoPath ? ['-map', '1:a:0'] : []),
      '-t', d,
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '24', '-pix_fmt', 'yuv420p', '-r', String(FPS),
      '-threads', '2',
      '-c:a', 'aac', '-b:a', '128k', '-ar', '44100', '-ac', '2',
      out,
    ],
    { cwd: workDir },
  );
  return { file: out, duration: dur };
}

// Kartu penutup: coba dengan logo, lalu tanpa logo. Kalau tetap gagal, dilewati dan video tetap jadi.
async function renderOutroSafely(params) {
  const attempts = params.logoPath ? [params.logoPath, null] : [null];
  for (const logoPath of attempts) {
    try {
      return await renderOutro({ ...params, logoPath });
    } catch (err) {
      console.warn(`[render] kartu penutup gagal${logoPath ? ' (dengan logo)' : ''}: ${err.message}`);
    }
  }
  return null;
}

// ---------- musik latar (opsional) ----------

async function addMusic({ videoPath, musicPath, totalSeconds, workDir, musicVolume = 0.22 }) {
  const mixed = 'mixed.mp4';
  const fadeOutAt = Math.max(totalSeconds - 1.2, 0).toFixed(2);
  await run(
    'ffmpeg',
    [
      '-y', '-i', videoPath, '-stream_loop', '-1', '-i', musicPath,
      '-filter_complex',
      `[1:a]volume=${musicVolume},afade=t=in:d=0.8,afade=t=out:st=${fadeOutAt}:d=1.2[m];` +
        '[0:a][m]amix=inputs=2:duration=first:dropout_transition=0[mix];[mix]volume=2[a]',
      '-map', '0:v:0', '-map', '[a]',
      '-c:v', 'copy', '-c:a', 'aac', '-b:a', '160k', '-t', num(totalSeconds),
      '-movflags', '+faststart', mixed,
    ],
    { cwd: workDir },
  );
  return path.join(workDir, mixed);
}

// ---------- suara narasi (opsional) ----------

// Mencampur narasi ke suara video. Suara asli (dapur) otomatis mengecil saat narasi bicara.
// Kalau narasi lebih panjang dari video, dipercepat sedikit (maksimal 1,3x), sisanya dipotong.
async function addVoiceover({ videoPath, voicePath, totalSeconds, workDir }) {
  const { duration: voiceDuration } = await probe(voicePath);
  if (!voiceDuration) throw new Error('Durasi file narasi tidak terbaca.');
  const delay = 0.35;
  const room = Math.max(totalSeconds - delay - OUTRO_SECONDS * 0.5, 1);
  const tempo = voiceDuration > room ? Math.min(voiceDuration / room, 1.3) : 1;
  const mixed = 'voiced.mp4';
  const tempoFilter = tempo > 1.001 ? `atempo=${tempo.toFixed(3)},` : '';
  await run(
    'ffmpeg',
    [
      '-y', '-i', videoPath, '-i', voicePath,
      '-filter_complex',
      `[1:a]${tempoFilter}aformat=sample_rates=44100:channel_layouts=stereo,` +
        `adelay=${Math.round(delay * 1000)}|${Math.round(delay * 1000)},volume=1.6,` +
        `apad=whole_dur=${num(totalSeconds)},atrim=0:${num(totalSeconds)},asplit=2[v1][v2];` +
        '[0:a][v1]sidechaincompress=threshold=0.02:ratio=10:attack=10:release=400[bed];' +
        '[bed][v2]amix=inputs=2:duration=first:dropout_transition=0,volume=2[a]',
      '-map', '0:v:0', '-map', '[a]',
      '-c:v', 'copy', '-c:a', 'aac', '-b:a', '160k', '-t', num(totalSeconds),
      mixed,
    ],
    { cwd: workDir },
  );
  // Pastikan suara hasil campuran sepanjang video. Kalau lebih pendek, narasi dibatalkan supaya video tidak sunyi.
  const mixedPath = path.join(workDir, mixed);
  const check = await run('ffprobe', [
    '-v', 'error', '-select_streams', 'a:0', '-show_entries', 'stream=duration', '-of', 'csv=p=0', mixedPath,
  ]);
  const audioSeconds = Number.parseFloat(check.stdout.trim()) || 0;
  if (audioSeconds < totalSeconds - 0.5) {
    throw new Error(`suara hasil campuran hanya ${audioSeconds.toFixed(1)} dari ${totalSeconds.toFixed(1)} detik`);
  }
  return mixedPath;
}

// ---------- fungsi utama ----------

/**
 * @param {object} opts
 * @param {{clips: Array, outro?: object|false}} opts.concept  EditingConcept.
 *   Tiap clip: clipId, startSeconds, endSeconds, overlayText, transition ('cut'|'fade'|'flash'|'slide'),
 *   dan yang opsional: effect ('zoom_in'|'zoom_out'|'punch'|'pan'|'shake'|'none'), badge (teks lencana).
 * @param {Record<string,string>} opts.clipFiles  peta clipId -> path file video
 * @param {string} opts.outPath  path MP4 hasil
 * @param {string} [opts.musicPath]  file musik latar (default: env MUSIC_PATH atau assets/music.mp3). Tidak ada file = tanpa musik.
 * @param {string} [opts.logoPath]  file logo PNG transparan (default: env LOGO_PATH atau assets/logo.png).
 *   Kalau file tidak ada, dipakai teks "JO TOAST".
 * @param {string} [opts.voiceoverPath]  file suara narasi (wav/mp3). Kosong atau gagal diproses = video tanpa narasi.
 * Env untuk diagnosis: RENDER_MODE (full|safe|minimal|bare) memaksa tingkat awal, RENDER_DEBUG=on mencetak perintah FFmpeg.
 * @returns {Promise<{outPath: string, durationSeconds: number, segments: number}>}
 */
export async function renderVideo({
  concept,
  clipFiles,
  outPath,
  fontPath = defaultFontPath(),
  musicPath = process.env.MUSIC_PATH || pickMusic(),
  logoPath = defaultLogoPath(),
  voiceoverPath = null,
}) {
  const clips = concept?.clips ?? [];
  if (clips.length === 0) throw new Error('Konsep editing tidak punya potongan klip.');
  if (!existsSync(fontPath)) {
    throw new Error(`Font tidak ditemukan: ${fontPath}. Atur FONT_PATH ke file .ttf yang ada.`);
  }
  for (const c of clips) {
    const f = clipFiles[c.clipId];
    if (!f) throw new Error(`Tidak ada file untuk clipId "${c.clipId}".`);
    if (!existsSync(f)) throw new Error(`File tidak ditemukan: ${f}`);
  }
  const useMusic = Boolean(musicPath) && existsSync(musicPath);
  if (useMusic) console.log(`[render] musik: ${path.basename(musicPath)}`);
  const logo = await resolveLogo(logoPath);

  const workDir = await mkdtemp(path.join(os.tmpdir(), 'jotoast-render-'));
  try {
    // rencanakan semua potongan dulu supaya total durasi diketahui (untuk bar progres)
    const plans = [];
    for (const c of clips) plans.push(await planClip(c, path.resolve(clipFiles[c.clipId])));
    const total = plans.reduce((sum, p) => sum + p.dur, 0);

    const segments = [];
    let offset = 0;
    let lastError;
    for (let i = 0; i < clips.length; i += 1) {
      // satu per satu supaya pemakaian RAM tetap rendah
      const { seg, error } = await renderSegmentSafely({
        clip: clips[i],
        file: path.resolve(clipFiles[clips[i].clipId]),
        plan: plans[i],
        index: i,
        offset,
        total,
        workDir,
        fontPath,
        logoPath: logo,
      });
      if (seg) {
        segments.push(seg);
        offset += plans[i].dur;
      } else {
        lastError = error;
        console.warn(`[render] potongan ${i + 1} dilewati karena semua mode gagal`);
      }
    }
    if (segments.length === 0) {
      throw new Error(`Semua potongan gagal dirender. ${lastError ? lastError.message : ''}`);
    }
    if (concept.outro !== false && process.env.OUTRO !== 'off') {
      const outroSeg = await renderOutroSafely({
        outro: concept.outro,
        index: clips.length,
        workDir,
        fontPath,
        logoPath: logo,
      });
      if (outroSeg) segments.push(outroSeg);
    }

    const listBody = segments.map((s) => `file '${s.file}'`).join('\n');
    await writeFile(path.join(workDir, 'list.txt'), listBody, 'utf8');

    const totalSeconds = segments.reduce((sum, s) => sum + s.duration, 0);
    const finalPath = path.resolve(outPath);
    await mkdir(path.dirname(finalPath), { recursive: true });

    await run(
      'ffmpeg',
      ['-y', '-f', 'concat', '-safe', '0', '-i', 'list.txt', '-c', 'copy', 'joined.mp4'],
      { cwd: workDir },
    );
    let source = path.join(workDir, 'joined.mp4');
    let voiced = false;
    if (voiceoverPath && existsSync(voiceoverPath)) {
      try {
        source = await addVoiceover({
          videoPath: source,
          voicePath: path.resolve(voiceoverPath),
          totalSeconds,
          workDir,
        });
        voiced = true;
      } catch (err) {
        console.warn(`[render] narasi dilewati: ${err.message}`);
      }
    }
    if (useMusic) {
      try {
        source = await addMusic({
          videoPath: source,
          musicPath: path.resolve(musicPath),
          totalSeconds,
          workDir,
          musicVolume: voiced ? 0.12 : 0.22,
        });
      } catch (err) {
        console.warn(`[render] musik dilewati: ${err.message}`);
      }
    }
    const copyOnly = () =>
      run('ffmpeg', ['-y', '-i', source, '-c', 'copy', '-movflags', '+faststart', finalPath], { cwd: workDir });
    if (process.env.AUDIO_NORMALIZE === 'off') {
      await copyOnly();
    } else {
      try {
        // samakan kerasnya suara (standar media sosial sekitar -14 LUFS), supaya antarpotongan tidak timpang
        await run(
          'ffmpeg',
          [
            '-y', '-i', source, '-c:v', 'copy',
            '-af', 'loudnorm=I=-14:TP=-1.5:LRA=9',
            '-c:a', 'aac', '-b:a', '160k', '-ar', '44100', '-ac', '2',
            '-movflags', '+faststart', finalPath,
          ],
          { cwd: workDir },
        );
      } catch (err) {
        console.warn(`[render] normalisasi suara dilewati: ${err.message}`);
        await copyOnly();
      }
    }

    return {
      outPath: finalPath,
      durationSeconds: Math.round(totalSeconds * 10) / 10,
      segments: segments.length,
    };
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}
