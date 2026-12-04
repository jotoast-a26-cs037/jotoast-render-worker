# jotoast-render-worker

Mengubah konsep editing (`editingConcept` dari `jotoast-api`) menjadi video vertikal 9:16 (720x1280) memakai FFmpeg.

## Syarat

- Node.js 18 atau lebih baru
- FFmpeg dan ffprobe ada di PATH (cek: `ffmpeg -version`)
- Font TrueType untuk teks overlay. Bawaan: `C:/Windows/Fonts/arialbd.ttf` (Windows), DejaVu Sans Bold (Linux). Ganti lewat variabel `FONT_PATH`.

## Uji dari terminal

```powershell
node src/cli.js --concept examples/concept.example.json --clip c1=../jotoast-ai-service/samples/video-1.mp4 --clip c2=../jotoast-ai-service/samples/video-2.mp4 --out out/hasil.mp4
```

`--concept` boleh berisi seluruh respons `GET /contents/:id` atau hanya `editingConcept`.

## Yang sudah ada

- Potong tiap klip sesuai `startSeconds` dan `endSeconds`, ubah ke 720x1280 (isi penuh, bagian sisi dipotong), 30 fps.
- Teks overlay (`overlayText`) di bagian bawah layar.
- Transisi `fade` (masuk dan keluar 0,25 detik). `cut` dan `slide` untuk sementara dianggap `cut`.
- Audio asli klip dipertahankan. Klip tanpa audio diberi audio senyap.
- Satu proses FFmpeg pada satu waktu dan `-threads 2`, supaya muat di RAM 512 MB.

## Belum ada

- Voice-over dan musik latar
- Transisi `slide` sungguhan
- Layanan HTTP (`POST /render`) dan penyimpanan hasil
