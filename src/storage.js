import { readFile, writeFile } from 'node:fs/promises';

const url = (process.env.SUPABASE_URL || '').replace(/\/+$/, '');
const key = process.env.SUPABASE_SERVICE_KEY || '';
const bucket = process.env.SUPABASE_BUCKET || 'jotoast-videos';

export const storageEnabled = () => Boolean(url && key);

export function publicUrl(objectPath) {
  return `${url}/storage/v1/object/public/${bucket}/${objectPath}`;
}

function authHeaders() {
  return key.startsWith('sb_')
    ? { apikey: key }
    : { apikey: key, Authorization: `Bearer ${key}` };
}

// Bucket publik, jadi unduh tidak butuh kunci.
export async function downloadTo(objectPath, destFile) {
  const res = await fetch(publicUrl(objectPath));
  if (!res.ok) throw new Error(`Unduh ${objectPath} gagal (${res.status}).`);
  await writeFile(destFile, Buffer.from(await res.arrayBuffer()));
}

export async function uploadFile(objectPath, filePath, contentType) {
  const res = await fetch(`${url}/storage/v1/object/${bucket}/${objectPath}`, {
    method: 'POST',
    headers: { ...authHeaders(), 'Content-Type': contentType, 'x-upsert': 'true' },
    body: await readFile(filePath),
  });
  if (!res.ok) {
    throw new Error(`Supabase membalas ${res.status}: ${(await res.text()).slice(0, 200)}`);
  }
  return publicUrl(objectPath);
}

// ---------- penataan folder ----------
const WIB_MS = 7 * 3600 * 1000; // WIB (UTC+7)
const pad = (n) => String(n).padStart(2, '0');

export function dateParts(ms = Date.now()) {
  const d = new Date(ms + WIB_MS);
  return { yyyy: String(d.getUTCFullYear()), mm: pad(d.getUTCMonth() + 1), dd: pad(d.getUTCDate()) };
}

export function slugify(text, fallback = 'lainnya') {
  const s = String(text || '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  return s || fallback;
}

// uploads/2026/12/05/<fileKey>. Tanggal diambil dari awalan waktu pada fileKey,
// jadi API dan render worker menghasilkan lokasi yang sama tanpa saling berkirim data.
export function uploadObjectPath(fileKey) {
  const ts = Number(String(fileKey).split('_')[0]);
  const { yyyy, mm, dd } = dateParts(Number.isFinite(ts) && ts > 1e12 ? ts : Date.now());
  return `uploads/${yyyy}/${mm}/${dd}/${fileKey}`;
}

// results/2026/12/<kategori>/2026-12-05_<produk>_<kode>.mp4
export function resultObjectPath(meta = {}, uuidName = 'video.mp4') {
  const { yyyy, mm, dd } = dateParts();
  const short = uuidName.replace(/\.mp4$/, '').slice(0, 6);
  const file = `${yyyy}-${mm}-${dd}_${slugify(meta.productName, 'konten')}_${short}.mp4`;
  return `results/${yyyy}/${mm}/${slugify(meta.category)}/${file}`;
}