import { readFile } from 'node:fs/promises';
import { renderVideo } from './render.js';

// Contoh:
// node src/cli.js --concept examples/concept.example.json --clip c1=samples/video-1.mp4 --clip c2=samples/video-2.mp4 --out out/hasil.mp4
function parseArgs(argv) {
  const opts = { clips: {} };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--concept') opts.concept = argv[++i];
    else if (a === '--out') opts.out = argv[++i];
    else if (a === '--clip') {
      const [id, ...rest] = argv[++i].split('=');
      opts.clips[id] = rest.join('=');
    }
  }
  return opts;
}

const opts = parseArgs(process.argv.slice(2));
if (!opts.concept || !opts.out || Object.keys(opts.clips).length === 0) {
  console.error('Pemakaian: node src/cli.js --concept <konsep.json> --clip c1=<video> [--clip c2=<video>] --out <hasil.mp4>');
  process.exit(1);
}

const raw = JSON.parse(await readFile(opts.concept, 'utf8'));
const concept = raw.editingConcept ?? raw; // boleh seluruh respons API atau hanya editingConcept

const started = Date.now();
const result = await renderVideo({ concept, clipFiles: opts.clips, outPath: opts.out });
console.log(`Selesai dalam ${((Date.now() - started) / 1000).toFixed(1)} detik:`, result);
