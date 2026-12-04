import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const WIDTH = 720;
export const HEIGHT = 1280;
const FPS = 30;
const FADE_SECONDS = 0.25;
const MIN_SEGMENT_SECONDS = 0.5;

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
  if (process.platform === 'win32') return 'C:/Windows/Fonts/arialbd.ttf';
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

// ---------- satu potongan ----------

async function renderSegment({ clip, file, index, workDir, fontPath }) {
  const { duration: fileDuration, hasAudio } = await probe(file);
  if (!fileDuration) throw new Error(`Durasi klip ${clip.clipId} tidak terbaca.`);

  const start = Math.min(
    Math.max(Number(clip.startSeconds) || 0, 0),
    Math.max(fileDuration - MIN_SEGMENT_SECONDS, 0),
  );
  const end = Math.min(Number(clip.endSeconds) || fileDuration, fileDuration);
  const dur = Math.max(end - start, MIN_SEGMENT_SECONDS);

  const filters = [
    `scale=${WIDTH}:${HEIGHT}:force_original_aspect_ratio=increase`,
    `crop=${WIDTH}:${HEIGHT}`,
    'setsar=1',
    `fps=${FPS}`,
  ];
  const audioFilters = ['aformat=sample_rates=44100:channel_layouts=stereo'];

  if (clip.transition === 'fade' && dur >= 1) {
    const fadeOutAt = (dur - FADE_SECONDS).toFixed(3);
    filters.push(`fade=t=in:st=0:d=${FADE_SECONDS}`, `fade=t=out:st=${fadeOutAt}:d=${FADE_SECONDS}`);
    audioFilters.push(`afade=t=in:st=0:d=${FADE_SECONDS}`, `afade=t=out:st=${fadeOutAt}:d=${FADE_SECONDS}`);
  }

  const text = wrapText(clip.overlayText);
  if (text) {
    const textName = `text${index}.txt`;
    await writeFile(path.join(workDir, textName), text, 'utf8');
    filters.push(
      `drawtext=fontfile='${filterPath(fontPath)}':textfile='${textName}':expansion=none` +
        ':fontsize=54:fontcolor=white:box=1:boxcolor=black@0.55:boxborderw=18' +
        ':line_spacing=10:x=(w-text_w)/2:y=h*0.72',
    );
  }

  const out = `seg${index}.mp4`;
  const args = ['-y', '-ss', start.toFixed(3), '-t', dur.toFixed(3), '-i', file];
  if (!hasAudio) args.push('-f', 'lavfi', '-t', dur.toFixed(3), '-i', 'anullsrc=r=44100:cl=stereo');
  args.push(
    '-map', '0:v:0', '-map', hasAudio ? '0:a:0' : '1:a:0',
    '-vf', filters.join(','), '-af', audioFilters.join(','),
    '-t', dur.toFixed(3),
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '26', '-pix_fmt', 'yuv420p', '-r', String(FPS),
    '-threads', '2',
    '-c:a', 'aac', '-b:a', '128k', '-ar', '44100', '-ac', '2',
    out,
  );
  await run('ffmpeg', args, { cwd: workDir });
  return { file: out, duration: dur };
}

// ---------- fungsi utama ----------

/**
 * @param {object} opts
 * @param {{clips: Array}} opts.concept  EditingConcept (clipId, startSeconds, endSeconds, overlayText, transition)
 * @param {Record<string,string>} opts.clipFiles  peta clipId -> path file video
 * @param {string} opts.outPath  path MP4 hasil
 * @returns {Promise<{outPath: string, durationSeconds: number, segments: number}>}
 */
export async function renderVideo({ concept, clipFiles, outPath, fontPath = defaultFontPath() }) {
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
        }),
      );
    }

    const listBody = segments.map((s) => `file '${s.file}'`).join('\n');
    await writeFile(path.join(workDir, 'list.txt'), listBody, 'utf8');

    await mkdir(path.dirname(path.resolve(outPath)), { recursive: true });
    await run(
      'ffmpeg',
      ['-y', '-f', 'concat', '-safe', '0', '-i', 'list.txt', '-c', 'copy', '-movflags', '+faststart', path.resolve(outPath)],
      { cwd: workDir },
    );

    return {
      outPath: path.resolve(outPath),
      durationSeconds: Math.round(segments.reduce((sum, s) => sum + s.duration, 0) * 10) / 10,
      segments: segments.length,
    };
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}
