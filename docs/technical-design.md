# Affiliate Video Factory — Dokumen Teknis

> **Jenis dokumen:** Solution Architecture dan System Analysis
> **Status:** As-built, berdasarkan implementasi repo
> **Tanggal:** 3 Desember 2026

## 1. Ringkasan

Affiliate Video Factory adalah aplikasi lokal untuk mengubah video mentah produk menjadi video vertikal 9:16 yang siap ditinjau. Pipeline mengekstrak metadata, audio, frame sampel, transkripsi lokal, dan editing plan; lalu merender video dengan subtitle per kata, memproses audio, melakukan pemeriksaan teknis, dan memindahkan hasil yang lulus ke folder projects/done.

Aplikasi menggunakan Node.js/TypeScript, SQLite, FFmpeg/FFprobe, Remotion, dan faster-whisper lokal. Implementasi tidak memanggil layanan LLM atau API AI eksternal. Nama produk ditentukan melalui aturan teks pada transkripsi. Sampel frame diekstrak untuk inspeksi; tidak ada computer vision otomatis yang menilai kualitas visual produk.

## 2. Tujuan dan batas sistem

### Tujuan

- Mengotomatisasi ingest, analisis, perencanaan, rendering, retry, dan QA video.
- Menjaga file sumber read-only selama pipeline berjalan.
- Menyediakan dashboard lokal untuk memantau antrean dan meninjau hasil.
- Menyimpan status job serta laporan QA agar proses dapat dipulihkan setelah restart.

### Batas implementasi saat ini

- Single-machine/local-first; dashboard hanya bind ke 127.0.0.1.
- Tidak ada autentikasi, multi-tenant, worker remote, atau kontrol GPU cluster.
- Fitur cover video sudah tidak ada.
- Tidak ada integrasi publikasi ke marketplace atau media sosial.
- Gaya render referensi dibuat semi-otomatis: warna diukur lokal dari frame sampel, sedangkan caption, judul, dan color grade dikonfirmasi operator di dashboard. Tidak ada analisis vision/AI otomatis.

## 3. Pengguna dan kebutuhan

| Peran | Kebutuhan utama |
| --- | --- |
| Operator produksi | Menambahkan raw video, menjalankan watcher/antrean, melihat progres, retry kegagalan, dan mengambil hasil. |
| Reviewer konten | Memeriksa hasil video, subtitle, dan catatan confidence transkripsi rendah. |
| Administrator komputer | Menyiapkan runtime, FFmpeg, model transkripsi, storage, serta backup lokal. |

## 4. Arsitektur solusi

```mermaid
flowchart LR
    Operator[Operator lokal] --> UI[Dashboard HTML / CSS / JS]
    UI --> API[HTTP server Node.js<br/>127.0.0.1:4173]
    API --> DB[(SQLite<br/>video_jobs)]
    API --> Worker[Automation worker]
    Raw[(projects/raw)] --> Worker
    Worker --> Analyzer[FFmpeg / FFprobe<br/>faster-whisper lokal]
    Analyzer --> Analysis[(footage_analysis JSON<br/>WAV + frame sampel)]
    Worker --> Planner[Editing plan<br/>validasi Zod]
    Ref[(projects/reference)] --> Planner
    Planner --> Plan[(editing_plan.json)]
    Worker --> Renderer[FFmpeg + Remotion]
    Plan --> Renderer
    Renderer --> Stage[(output/queue-staging)]
    Stage --> QA[FFprobe + decode<br/>audio metrics]
    QA -->|lulus| Done[(projects/done)]
    QA -->|gagal| DB
    Worker --> QAReport[(projects/qa)]
    Worker --> Logs[(logs/*.jsonl)]
    UI --> Done
```

| Komponen | Implementasi | Tanggung jawab |
| --- | --- | --- |
| Dashboard | ui/index.html, ui/app.js, ui/styles.css | Menampilkan raw, job, status, detail kegagalan, dan video hasil. |
| HTTP API | src/ui/server.ts | Status, upload, worker control, laporan QA, dan streaming file. |
| Automation | src/orchestrator/automation.ts | Watch folder, validasi stabilitas, buat job, retry, panggil pipeline, dan commit output setelah QA. |
| Job store | src/storage/job-store.ts | Antrean, klaim transaksional, pemulihan job, retry, dan history. |
| SQLite | src/storage/database.ts | Penyimpanan lokal dengan WAL dan migrasi saat startup. |
| Footage analyzer | src/orchestrator/analyze-footage.ts, transcribe-audio.py | Metadata, WAV, sampel frame, transkripsi lokal, dan rekomendasi trim. |
| Editing planner | src/orchestrator/plan-edit.ts | Subtitle per kata, review flags, scene plan, hash sumber/referensi, dan validasi Zod. |
| Renderer | src/orchestrator/render-footage.ts, remotion/src/ | Render video vertikal, caption, pemrosesan audio, dan mux. |
| QA | src/orchestrator/render-qa.ts | Validasi teknis output, decode video, dan metrik audio. |
| Logging | src/utils/logger.ts | Log Pino di terminal dan file JSONL lokal. |

## 5. Alur kerja

### 5.1 Pemrosesan otomatis

1. Operator menaruh video di projects/raw atau mengunggahnya lewat dashboard.
2. Watcher mengenali ekstensi .mov, .mp4, .m4v, .mkv, .webm, dan .avi.
3. File harus stabil dari sisi ukuran dan waktu modifikasi selama beberapa sampel. Default: jeda 2 detik, 3 sampel stabil.
4. Worker menghitung SHA-256 lalu mendaftarkan job. Identitas diturunkan dari path relatif dan hash sumber; indeks unik mencegah ingest ulang file identik di path yang sama.
5. Analisis lama digunakan ulang hanya jika path dan hash cocok; selain itu analyzer dijalankan kembali.
6. Editing plan dibuat dan divalidasi. Hash footage serta video referensi diperiksa sebelum render.
7. Video dirender ke output/queue-staging/<job-id>.mp4.
8. QA memeriksa file staging. Laporan percobaan ditulis; bila semua check lulus, file dipindahkan ke projects/done dan status menjadi completed.
9. Kegagalan disimpan di DB dan dijadwalkan ulang dengan exponential backoff hingga batas percobaan.

```mermaid
sequenceDiagram
    actor O as Operator
    participant UI as Dashboard/API
    participant W as Queue worker
    participant DB as SQLite
    participant A as Analyzer/Planner
    participant R as Renderer
    participant Q as QA
    O->>UI: Upload raw atau start watcher
    UI->>W: Start worker lokal
    W->>W: Tunggu file stabil + hitung SHA-256
    W->>DB: Enqueue dan claim job
    W->>A: Analisis/cache dan buat editing plan
    A-->>W: footage_analysis.json + editing_plan.json
    W->>R: Render ke staging
    R-->>W: MP4 staging
    W->>Q: FFprobe, decode, audio checks
    Q-->>W: Laporan pass/fail
    alt QA lulus
        W->>DB: Tandai completed
        W->>W: Pindahkan output ke projects/done
    else Tahap pipeline gagal
        W->>DB: Simpan error dan retry atau failed final
    end
    UI->>DB: Poll status dan baca QA
    UI-->>O: Status dan link hasil
```

### 5.2 Analisis footage

- FFprobe membaca durasi, stream, codec, dimensi, frame rate, orientasi, ukuran, dan metadata audio/video.
- Tidak adanya audio adalah error karena transkripsi diperlukan pipeline.
- FFmpeg mengekstrak audio mono 16 kHz dan frame JPEG kira-kira setiap 2 detik. Frame diambil sebelum batas akhir aman untuk menghindari kegagalan seek dekat EOF.
- faster-whisper berjalan pada CPU int8, dengan VAD, word timestamps, dan deteksi bahasa otomatis. Audio tidak dikirim ke layanan eksternal.
- Segmen diberi catatan confidence rendah bila averageLogProbability < -0.65 atau noSpeechProbability > 0.8. Kata dengan probability < 0.25 juga ditandai di editing plan.
- Trim dimulai sedikit sebelum ujaran pertama dan berakhir 0,35 detik setelah ujaran terakhir.
- Status sceneReview awal needs_visual_review. Sampel frame tersedia untuk inspeksi manusia; tidak ada vision model yang memberi label otomatis.

### 5.3 Editing plan dan subtitle

- Editing plan ditulis ke projects/editing_plans/<slug>/editing_plan.json dan divalidasi dengan schema versi 1.
- Spesifikasi output: 1080×1920, 30 FPS, rasio 9:16.
- Subtitle dibuat satu kata per kartu berdasarkan word timestamps.
- Confidence rendah menjadi review flag, tetapi caption tetap dirender agar subtitle tidak hilang.
- Nama produk berasal dari pencocokan kata/regex transkripsi. Bila tidak dikenali, sistem memakai label PRODUK; ini bukan pengenalan visual.
- reference_profile.json menyediakan panduan gaya/warna/caption dan blok renderStyle terstruktur (caption, title, grade). Planner menyalin renderStyle ke field style di editing plan, sehingga render memakai gaya saat plan dibuat walau referensi diganti kemudian. Profil lama tanpa renderStyle memakai nilai default yang sama dengan tampilan sebelumnya.

### 5.3a Mengganti video referensi

- Video referensi aktif adalah satu-satunya file video langsung di projects/reference/ (nama bebas). Bila kosong atau lebih dari satu, antrean ditahan.
- Cara termudah mengganti: tombol "Ganti video referensi" di halaman Video Referensi. File diunggah ke analysis/incoming/ (diabaikan watcher), video lama dipindah ke projects/reference/previous/<waktu>_<nama>, lalu file baru dipindah masuk. Bila watcher tidak berjalan, dashboard langsung menjalankan analyze:reference dan memulihkan gaya yang pernah dikonfirmasi.
- Watcher memantau projects/reference/. Setelah file stabil (FILE_STABILITY_MS × FILE_STABLE_SAMPLES), watcher menjalankan analyze:reference: frame sampel, audio, dan statistik warna (luma rata-rata, sebaran luma, saturasi) ditulis ke reference_assets.json. Hash video di-cache di reference_fingerprint.json berdasarkan ukuran dan mtime.
- Selama hash profil tidak cocok dengan video aktif, job antre tidak diambil dan diberi stage awaiting-reference-profile. Percobaan job tidak berkurang.
- Operator membuka Video Referensi di dashboard, menyesuaikan gaya dengan pratinjau frame referensi (tersedia tombol saran warna terukur), lalu menyimpan. Antrean berjalan lagi pada siklus watcher berikutnya.
- Setiap profil yang dikonfirmasi diarsipkan di analysis/history/<sha256>/. Bila referensi lama dipakai lagi, profilnya dipulihkan otomatis tanpa konfirmasi ulang.
- Mode run dan retry-failed berhenti dengan peringatan bila referensi belum siap.

### 5.4 Render dan audio

- FFmpeg menyiapkan video vertikal 1080×1920, H.264, 30 FPS tanpa audio.
- Remotion mengomposisikan video dengan subtitle kata, termasuk style teks, outline, dan bayangan. Tidak ada proses pembuatan cover.
- Audio sumber dipotong mengikuti plan, dikonversi menjadi PCM 48 kHz stereo, diberi target gain +8 dB dengan peak compression/ceiling internal -8 dBFS, lalu dikodekan AAC 192 kbps.
- Audio dan video digabung ke MP4 staging/final.

### 5.5 QA

Job dianggap selesai hanya jika seluruh pemeriksaan berikut lulus:

| Check | Kriteria |
| --- | --- |
| File | Ada dan lebih besar dari 1 MB |
| Video codec | H.264 |
| Dimensi | 1080×1920 |
| Frame rate | Sesuai plan (30 FPS), toleransi < 0,01 |
| Durasi | Sesuai plan, toleransi maksimum 0,12 detik |
| Audio codec | AAC |
| Audio format | 48 kHz stereo |
| Video decode | Seluruh frame terbaca dan jumlah frame sesuai |
| Audio peak setelah decode AAC | ≤ -1 dBFS |
| Audio RMS | > -50 dBFS |

Confidence rendah pada subtitle merupakan warning, bukan kegagalan QA. Laporan disimpan di projects/qa/<slug>/qa_report.json dan laporan tiap percobaan di qa_report.attempt-<n>.json.

## 6. Status dan retry job

| Status | Arti |
| --- | --- |
| queued | Menunggu diproses; bisa memiliki jadwal retry next_attempt_at. |
| rendering | Sudah diklaim worker dan sedang melewati tahap pipeline. Tahap spesifik ada di kolom stage. |
| completed | Seluruh pipeline dan QA lulus; output dan QA report tersedia. |
| failed | Batas percobaan tercapai; error akhir tersimpan. |

Nilai stage yang digunakan mencakup queued, claimed, analyzing, planning, rendering, qa, retry-wait, manual-retry, recovered-after-restart, completed, dan failed.

Worker memproses satu job pada satu waktu. Klaim menggunakan transaksi BEGIN IMMEDIATE. Saat startup, job yang tertinggal dengan status rendering dikembalikan ke antrean kecuali attempt count sudah mencapai batas.

Default: maksimum 3 percobaan, delay dasar 10 detik dan berlipat dua untuk setiap retry berikutnya. Perintah queue:retry-failed mengatur ulang semua job failed, bukan hanya satu.

## 7. Antarmuka aplikasi

### API lokal

| Method dan path | Fungsi |
| --- | --- |
| GET /api/status | Snapshot watcher, worker, jumlah/daftar job, raw/output, dan referensi. |
| GET /api/activity | Aktivitas terbaru untuk dashboard. |
| GET /api/qa/:jobId | Laporan QA job bila path laporan valid. |
| POST /api/upload/reference?name=<filename> | Mengganti video referensi aktif; video lama dipindah ke projects/reference/previous. Ditolak (409) saat ekstraksi referensi berjalan. |
| POST /api/upload/raw?name=<filename> | Menerima bytes request ke raw. Maksimum 8 GB, ekstensi dibatasi, nama bentrok mendapat suffix. |
| POST /api/pipeline/watch/start | Menjalankan watcher. |
| POST /api/pipeline/watch/stop | Menghentikan watcher secara teratur setelah job aktif. |
| POST /api/queue/run | Scan raw dan jalankan antrean, termasuk menunggu retry terjadwal. |
| POST /api/queue/retry-failed | Reset semua job failed dan proses ulang; ditolak bila watcher berjalan. |
| POST /api/reference/extract-assets | Ekstraksi metadata, frame, audio, dan statistik warna video referensi aktif. |
| GET /api/reference/style | Nilai awal form gaya, saran color grade terukur, daftar frame sampel, dan font yang tersedia. |
| POST /api/reference/profile | Menyimpan gaya render yang dikonfirmasi (divalidasi zod); mengarsipkan profil sebelumnya. Ditolak bila aset referensi belum cocok. |
| GET /media/reference-frame/:name | Frame sampel referensi (frame-NNNs.jpg) untuk pratinjau. |
| POST /api/workspace/clear | Menghapus data produksi dan history jika worker berhenti; mempertahankan projects/reference. |
| GET /media/reference | Streaming video referensi dengan dukungan byte range. |
| GET /media/output/:filename | Streaming output dengan validasi filename dan dukungan byte range. |

API ditujukan untuk dashboard lokal. Belum ada autentikasi, authorization, atau kontrak API publik.

### Perintah npm

| Perintah | Fungsi |
| --- | --- |
| npm run ui | Dashboard di http://127.0.0.1:4173. |
| npm run watch | Memantau raw secara kontinu. |
| npm run queue:run | Menjalankan antrean sampai job/retry tertunda selesai. |
| npm run queue:status | Mencetak status antrean dari SQLite. |
| npm run queue:retry-failed | Reset semua job failed dan menjalankan antrean. |
| npm run analyze:reference | Mengekstrak aset video referensi aktif (atau path argumen), termasuk statistik warna. |
| npm run analyze:footage | Analisis satu raw berargumen atau semua raw bila tanpa argumen. |
| npm run plan:edit -- <slug> | Membuat plan dari analisis dan profil referensi. |
| npm run render:planned | Render plan pilihan secara manual. |
| npm run render:planned:audio | Perbarui mix audio dari render video sebelumnya. |
| npm run db:init | Buat DB dan jalankan migrasi. |
| npm run setup:footage-analyzer | Siapkan Python environment faster-whisper lokal. |
| npm run typecheck / npm test | Type check dan unit/integration test. |

## 8. Data dan penyimpanan

### Database

Database default berada di projects/affiliate-video-factory.sqlite dan memakai SQLite WAL.

| Kolom | Keterangan |
| --- | --- |
| id | Primary key job deterministik dari fingerprint sumber. |
| status, stage | Status workflow dan tahap rincinya. |
| config_json | Snapshot path, hash, dan slug proyek. |
| source_path, source_hash | Path relatif dan SHA-256 video raw. |
| project_slug | Slug direktori artefak. |
| attempt_count, max_attempts | Penghitungan percobaan. |
| next_attempt_at | Jadwal retry. |
| started_at, completed_at | Timestamp lifecycle. |
| output_path, qa_report_path | Path output final dan laporan QA. |
| error_message | Error terakhir, termasuk ekor log proses anak. |
| created_at, updated_at | Timestamp UTC ISO-8601. |

Indeks unik menggunakan pasangan source_path dan source_hash. Indeks antrean mencakup status, jadwal retry, dan waktu pembuatan.

### Folder utama

| Folder | Data |
| --- | --- |
| projects/raw/ | File sumber, read-only selama pipeline. |
| projects/reference/ | Data referensi; dipertahankan oleh clear workspace. |
| projects/reference/analysis/reference_assets.json | Metadata fingerprint, media, hasil ekstraksi, dan statistik warna. |
| projects/reference/analysis/reference_profile.json | Profil referensi yang dibaca planner, termasuk renderStyle hasil konfirmasi dashboard. |
| projects/reference/analysis/reference_fingerprint.json | Cache hash video referensi aktif (ukuran + mtime). |
| projects/reference/analysis/history/<sha256>/ | Arsip profil per video referensi untuk pemulihan otomatis. |
| projects/reference/previous/ | Video referensi lama yang diganti lewat dashboard; boleh dihapus manual. |
| projects/footage_analysis/<slug>/ | footage_analysis.json, WAV, dan frame JPEG. |
| projects/editing_plans/<slug>/ | Editing plan tervalidasi. |
| output/ | Render intermediate, staging, temp, dan WAV QA sementara. |
| projects/qa/<slug>/ | Laporan QA final dan per percobaan. |
| projects/done/ | Hasil final lulus QA. |
| logs/affiliate-video-factory.jsonl | Log Pino lokal. |
| .phase3/ | Python virtualenv, cache/model Whisper, dan dependensi lokal. |

### Clear workspace

Endpoint clear mengosongkan projects/raw, projects/done, projects/qa, projects/footage_analysis, projects/editing_plans, dan output; menghapus semua baris history job; serta mengosongkan file log utama. File .gitkeep dibiarkan. projects/reference dipertahankan. Aksi ditolak saat watcher/worker aktif atau masih ada job berstatus rendering.

## 9. Konfigurasi

| Variabel | Default | Keterangan |
| --- | --- | --- |
| NODE_ENV | development | development, test, atau production. |
| LOG_LEVEL | info | Level logging Pino. |
| DATABASE_PATH | ./projects/affiliate-video-factory.sqlite | Lokasi database. |
| FFMPEG_PATH / FFPROBE_PATH | ffmpeg / ffprobe | Path tool; beberapa tahap dapat memakai binary Remotion yang dibundel. |
| WHISPER_MODEL | small | Model lokal: base, small, atau medium. |
| QUEUE_MAX_ATTEMPTS | 3 | Batas job, nilai valid 1–10. |
| QUEUE_POLL_INTERVAL_MS | 2000 | Polling 500–60000 ms. |
| FILE_STABILITY_MS | 2000 | Jeda sampel 500–30000 ms. |
| FILE_STABLE_SAMPLES | 3 | Jumlah sampel stabil, 2–10. |
| QUEUE_RETRY_BASE_MS | 10000 | Delay dasar retry 1000–300000 ms. |
| UI_PORT | 4173 | Port dashboard, 1024–65535. |

Nilai dimuat dari .env bila ada dan divalidasi dengan Zod. File .env tidak boleh di-commit.

## 10. Teknologi dan runtime

- Windows sebagai platform operasional utama; setup analyzer memakai PowerShell.
- Node.js 24.x dan npm; package engine membatasi versi Node ke >=24 <25.
- TypeScript 5.9, tsx, dan SQLite bawaan Node (node:sqlite).
- React/Remotion 4.0.409.
- FFmpeg/FFprobe untuk ekstraksi, encode, mux, dan QA.
- Python 3.12 direkomendasikan; faster-whisper 1.2.1 dan PyAV dipasang di .phase3.
- Transkripsi berjalan pada CPU int8; model lokal dapat diunduh saat pemakaian pertama.

## 11. Keamanan, privasi, dan integritas

- Server hanya bind 127.0.0.1. Tidak ada autentikasi; perlindungan ini membatasi akses jaringan tetapi tidak memisahkan user lokal.
- Path upload dan streaming dibatasi ke nama file/direktori yang diizinkan; upload maksimum 8 GB.
- Raw dan referensi diverifikasi SHA-256 agar perubahan setelah ingest/plan terdeteksi.
- Pipeline tidak menulis ulang raw source.
- Transkripsi berjalan lokal dan tidak memanggil API eksternal.
- Pino menyamarkan field bernama apiKey/token/secret/password; log operasional lain tetap tersimpan lokal.
- DB, log, model, dan media produksi diabaikan Git. Backup perlu dilakukan lokal sesuai kebijakan operator.

## 12. Operasi

### Setup awal

```powershell
npm install
Copy-Item .env.example .env
npm run db:init
npm run setup:footage-analyzer
```

Pastikan FFmpeg/FFprobe ada di PATH atau konfigurasi path yang tepat. Letakkan satu video referensi di projects/reference/, konfirmasi gayanya di halaman Video Referensi, kemudian letakkan raw video di projects/raw/.

### Menjalankan aplikasi

```powershell
npm run ui
```

Buka http://127.0.0.1:4173. Mulai watcher untuk pemrosesan kontinu atau jalankan antrean sekali. Sediakan ruang disk untuk intermediate render, WAV, model Whisper, dan MP4 final.

### Triage kegagalan

1. Buka detail job gagal dan baca tahap serta pesan error.
2. Untuk kegagalan QA, lihat projects/qa/<slug>/qa_report.attempt-<n>.json.
3. Periksa logs/affiliate-video-factory.jsonl, footage_analysis.json, dan hash sumber.
4. Pastikan disk, FFmpeg/FFprobe, Python/model, raw source, dan profil referensi tersedia.
5. Setelah masalah diperbaiki, jalankan retry. CLI retry mengulang semua job failed.

## 13. Batasan yang diketahui

- Subtitle confidence rendah tetap dirender; warning QA meminta reviewer memeriksanya. UI belum memiliki editor koreksi transkrip.
- Product title ditentukan oleh heuristic transkrip; fallback-nya PRODUK.
- Scene review tidak dibuat otomatis oleh model vision.
- Profil referensi bergantung pada file JSON eksternal/manual.
- QA memverifikasi aspek teknis file, bukan kebenaran subtitle, framing, fokus produk, klaim marketing, atau kesesuaian konten.
- Retry CLI menarget semua job failed; retry satu job belum tersedia sebagai perintah khusus.
- Database dan worker dirancang untuk mesin lokal, bukan multi-host/replikasi.

## 14. Rekomendasi pengembangan

Rekomendasi berikut bukan kapabilitas yang telah tersedia:

1. Editor transkrip/subtitle dengan persetujuan manual per kata/segmen.
2. Retry satu job dan pembatalan job antre secara eksplisit.
3. Metrik waktu tiap tahap dan ukuran artefak untuk perencanaan kapasitas.
4. Mekanisme backup/restore DB dan metadata referensi.
5. Jika dashboard perlu diakses dari komputer lain, rancang autentikasi, TLS, authorization, dan limit upload sebelum membuka bind ke jaringan.
7. Integrasi vision/LLM hanya jika kebutuhan, privasi data, biaya, dan fallback sudah ditentukan.

## 15. Referensi kode

- Konfigurasi: src/config/env.ts, .env.example
- API/dashboard: src/ui/server.ts, ui/
- Database/job store: src/storage/database.ts, src/storage/job-store.ts
- Queue: src/orchestrator/automation.ts
- Analisis: src/orchestrator/analyze-footage.ts, src/orchestrator/transcribe-audio.py, src/orchestrator/reference-analyzer.ts
- Editing plan: src/orchestrator/plan-edit.ts, src/orchestrator/editing-plan-schema.ts
- Render/QA: src/orchestrator/render-footage.ts, src/orchestrator/render-qa.ts, remotion/src/
- Logging/audio: src/utils/logger.ts, src/utils/pcm-gain-compressor.ts
- Setup/runtime: README.md, package.json, scripts/setup-footage-analyzer.ps1
