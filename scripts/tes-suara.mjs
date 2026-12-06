// Uji suara narasi ke Gemini TTS. Jalankan: node --env-file=.env scripts/tes-suara.mjs
import { synthesizeVoiceover } from '../src/tts.js';

const teks = 'Pasti bikin laper kan? Rice bowl chicken pop lada hitam dari Jo Toast siap nemenin makan siangmu. Yuk mampir ke Jo Toast!';
const hasil = await synthesizeVoiceover(teks, 'out/tes-suara.wav');
console.log('Selesai:', hasil);
