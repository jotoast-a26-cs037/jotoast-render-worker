import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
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
const DEFAULT_LOGO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'assets', 'logo.png');
const LOGO_CORNER = { w: 190, h: 120, x: 36, y: 48 }; // kotak maksimum logo kecil di pojok atas
const LOGO_OUTRO = { w: 460, h: 420, top: 128 }; // kotak logo besar di kartu penutup

export function defaultLogoPath() {
  return process.env.LOGO_PATH || DEFAULT_LOGO;
}

function resolveLogo(p) {
  return p && existsSync(p) ? path.resolve(p) : null;
}

// ---------- utilitas ----------

function run(cmd, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { ...options, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr = (stderr + d).slice(-4000)));
    child.on('error', (err) => {
      if (err.code === 'ENOENT') {
        reject(new Error(`Perintah "${cmd}" tidak ditemukan. Pasang FFmpeg dan pastikan ada di PATH.`));
      } else {
        reject(err);
      }
    });
    child.on('close', (code) => {
      if (code === 0) resolve({ stdout, stderr });
      else reject(new Error(`${cmd} gagal (kode ${code}): ${stderr.slice(-600)}`));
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

async function renderSegment({ clip, file, index, workDir, fontPath, logoPath }) {
  const { duration: fileDuration, hasAudio } = await probe(file);
  if (!fileDuration) throw new Error(`Durasi klip ${clip.clipId} tidak terbaca.`);

  const start = Math.min(
    Math.max(Number(clip.startSeconds) || 0, 0),
    Math.max(fileDuration - MIN_SEGMENT_SECONDS, 0),
  );
  const end = Math.min(Number(clip.endSeconds) || fileDuration, fileDuration);
  const dur = Math.max(end - start, MIN_SEGMENT_SECONDS);

  const knownEffects = ['zoom_in', 'zoom_out', 'punch', 'pan', 'shake', 'none'];
  const effect = knownEffects.includes(clip.effect)
    ? clip.effect
    : AUTO_EFFECTS[index % AUTO_EFFECTS.length];

  const filters = [
    `fps=${FPS}`,
    `scale=${WIDTH}:${HEIGHT}:force_original_aspect_ratio=increase`,
    `crop=${WIDTH}:${HEIGHT}`,
    ...motionFilters(effect, dur, index),
    // warna lebih hangat dan hidup supaya makanan menggugah
    'eq=contrast=1.08:saturation=1.3:brightness=0.02',
    'colorbalance=rs=0.04:bs=-0.04:rm=0.03:bm=-0.03',
    'vignette=PI/6',
    'setsar=1',
  ];
  const audioFilters = ['aformat=sample_rates=44100:channel_layouts=stereo'];

  if (clip.transition === 'flash') {
    filters.push(`fade=t=in:st=0:d=${FLASH_SECONDS}:color=white`);
  } else if (clip.transition === 'fade' && dur >= 1) {
    const fadeOutAt = (dur - FADE_SECONDS).toFixed(3);
    filters.push(`fade=t=in:st=0:d=${FADE_SECONDS}`, `fade=t=out:st=${fadeOutAt}:d=${FADE_SECONDS}`);
    audioFilters.push(`afade=t=in:st=0:d=${FADE_SECONDS}`, `afade=t=out:st=${fadeOutAt}:d=${FADE_SECONDS}`);
  }

  // Filter yang digambar di atas logo (teks, lencana). Logo ditempel sebelum bagian ini.
  const post = [];

  // label merek di pojok atas: logo kalau ada, kalau tidak teks "JO TOAST"
  if (!logoPath) {
    await writeFile(path.join(workDir, `brand${index}.txt`), BRAND.tag, 'utf8');
    post.push(
      `drawtext=fontfile='${filterPath(fontPath)}':textfile='brand${index}.txt':expansion=none` +
        ':fontsize=26:fontcolor=white@0.85:borderw=3:bordercolor=black@0.6:x=36:y=60',
    );
  }

  // teks utama: potongan pertama jadi "hook" yang lebih besar dan berkotak kuning
  const isHook = index === 0;
  const lines = wrapMax3(clip.overlayText, isHook ? 14 : 16);
  if (lines.length) {
    post.push(
      ...(await textFilters({
        lines,
        style: isHook ? 'sticker' : 'outline',
        size: isHook ? 66 : 62,
        dur,
        workDir,
        fontPath,
        y0: Math.round(HEIGHT * 0.6),
        name: `text${index}`,
      })),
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
        `:x='w-text_w-40-80*pow(1-${inP},3)':y=${Math.round(HEIGHT * 0.14)}` +
        `:alpha='${inP}*min(max((${d}-0.2-t)/0.2,0),1)'`,
    );
  }

  const out = `seg${index}.mp4`;
  const args = ['-y', '-ss', start.toFixed(3), '-t', dur.toFixed(3), '-i', file];
  if (!hasAudio) args.push('-f', 'lavfi', '-t', dur.toFixed(3), '-i', 'anullsrc=r=44100:cl=stereo');

  let videoArgs;
  if (logoPath) {
    const logoIdx = hasAudio ? 1 : 2;
    args.push('-loop', '1', '-i', logoPath);
    const graph =
      `[0:v]${filters.join(',')}[base];` +
      `[${logoIdx}:v]scale=w=${LOGO_CORNER.w}:h=${LOGO_CORNER.h}:force_original_aspect_ratio=decrease,format=rgba[lg];` +
      `[base][lg]overlay=x=${LOGO_CORNER.x}:y=${LOGO_CORNER.y}:format=auto,${[...post, 'null'].join(',')}[vout]`;
    videoArgs = ['-filter_complex', graph, '-map', '[vout]'];
  } else {
    videoArgs = ['-map', '0:v:0', '-vf', [...filters, ...post].join(',')];
  }

  args.push(
    ...videoArgs, '-map', hasAudio ? '0:a:0' : '1:a:0',
    '-af', audioFilters.join(','),
    '-t', dur.toFixed(3),
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '24', '-pix_fmt', 'yuv420p', '-r', String(FPS),
    '-threads', '2',
    '-c:a', 'aac', '-b:a', '128k', '-ar', '44100', '-ac', '2',
    out,
  );
  await run('ffmpeg', args, { cwd: workDir });
  return { file: out, duration: dur };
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

// ---------- musik latar (opsional) ----------

async function addMusic({ videoPath, musicPath, totalSeconds, workDir }) {
  const mixed = 'mixed.mp4';
  const fadeOutAt = Math.max(totalSeconds - 1.2, 0).toFixed(2);
  await run(
    'ffmpeg',
    [
      '-y', '-i', videoPath, '-stream_loop', '-1', '-i', musicPath,
      '-filter_complex',
      `[1:a]volume=0.22,afade=t=in:d=0.8,afade=t=out:st=${fadeOutAt}:d=1.2[m];` +
        '[0:a][m]amix=inputs=2:duration=first:dropout_transition=0[mix];[mix]volume=2[a]',
      '-map', '0:v:0', '-map', '[a]',
      '-c:v', 'copy', '-c:a', 'aac', '-b:a', '160k', '-t', num(totalSeconds),
      '-movflags', '+faststart', mixed,
    ],
    { cwd: workDir },
  );
  return path.join(workDir, mixed);
}

// ---------- fungsi utama ----------

/**
 * @param {object} opts
 * @param {{clips: Array, outro?: object|false}} opts.concept  EditingConcept.
 *   Tiap clip: clipId, startSeconds, endSeconds, overlayText, transition ('cut'|'fade'|'flash'),
 *   dan yang opsional: effect ('zoom_in'|'zoom_out'|'punch'|'pan'|'shake'|'none'), badge (teks lencana).
 * @param {Record<string,string>} opts.clipFiles  peta clipId -> path file video
 * @param {string} opts.outPath  path MP4 hasil
 * @param {string} [opts.musicPath]  file musik latar (default: env MUSIC_PATH). Kosong = tanpa musik.
 * @param {string} [opts.logoPath]  file logo PNG transparan (default: env LOGO_PATH atau assets/logo.png).
 *   Kalau file tidak ada, dipakai teks "JO TOAST".
 * @returns {Promise<{outPath: string, durationSeconds: number, segments: number}>}
 */
export async function renderVideo({
  concept,
  clipFiles,
  outPath,
  fontPath = defaultFontPath(),
  musicPath = process.env.MUSIC_PATH,
  logoPath = defaultLogoPath(),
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
  const logo = resolveLogo(logoPath);

  const workDir = await mkdtemp(path.join(os.tmpdir(), 'jotoast-render-'));
  try {
    const segments = [];
    for (let i = 0; i < clips.length; i += 1) {
      // satu per satu supaya pemakaian RAM tetap rendah
      segments.push(
        await renderSegment({
          clip: clips[i],
          file: path.resolve(clipFiles[clips[i].clipId]),
          index: i,
          workDir,
          fontPath,
          logoPath: logo,
        }),
      );
    }
    if (concept.outro !== false && process.env.OUTRO !== 'off') {
      segments.push(
        await renderOutro({ outro: concept.outro, index: clips.length, workDir, fontPath, logoPath: logo }),
      );
    }

    const listBody = segments.map((s) => `file '${s.file}'`).join('\n');
    await writeFile(path.join(workDir, 'list.txt'), listBody, 'utf8');

    const totalSeconds = segments.reduce((sum, s) => sum + s.duration, 0);
    const finalPath = path.resolve(outPath);
    await mkdir(path.dirname(finalPath), { recursive: true });

    const joined = useMusic ? 'joined.mp4' : finalPath;
    await run(
      'ffmpeg',
      ['-y', '-f', 'concat', '-safe', '0', '-i', 'list.txt', '-c', 'copy', '-movflags', '+faststart', joined],
      { cwd: workDir },
    );
    if (useMusic) {
      const mixed = await addMusic({
        videoPath: path.join(workDir, joined),
        musicPath: path.resolve(musicPath),
        totalSeconds,
        workDir,
      });
      await run('ffmpeg', ['-y', '-i', mixed, '-c', 'copy', '-movflags', '+faststart', finalPath], { cwd: workDir });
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
