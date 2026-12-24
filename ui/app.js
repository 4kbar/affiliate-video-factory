const state = { snapshot: null, activeView: 'overview', outputQuery: '', busy: new Set() };
const byId = (id) => document.getElementById(id);
const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (character) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]);
const bytes = (value) => {
  if (!Number.isFinite(value)) return '—';
  if (value < 1024) return `${value} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let size = value / 1024;
  let unit = 0;
  while (size >= 1024 && unit < units.length - 1) { size /= 1024; unit += 1; }
  return `${size.toFixed(size >= 100 ? 0 : 1)} ${units[unit]}`;
};
const timeAgo = (value) => {
  if (!value) return '—';
  const seconds = Math.max(0, Math.floor((Date.now() - new Date(value).getTime()) / 1000));
  if (seconds < 60) return `${seconds} dtk lalu`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)} mnt lalu`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)} jam lalu`;
  return new Date(value).toLocaleDateString('id-ID');
};
const statusLabel = (status) => ({ queued: 'MENUNGGU', rendering: 'AKTIF', completed: 'QA LULUS', failed: 'GAGAL' })[status] ?? status ?? '—';
const stageLabel = (stage) => ({
  queued: 'Siap diantrekan', claimed: 'Job dimulai', analyzing: 'Analisis footage', planning: 'Menyusun editing plan',
  rendering: 'Rendering video', grading: 'Color grading foto', qa: 'Pemeriksaan QA', 'retry-wait': 'Menunggu retry', 'recovered-after-restart': 'Dipulihkan setelah restart',
  completed: 'Selesai', failed: 'Gagal', 'manual-retry': 'Retry manual', 'awaiting-reference-profile': 'Menunggu profil referensi',
})[stage] ?? stage ?? '—';
const progressPercent = (job) => {
  if (job.status === 'completed') return 100;
  const value = Number(job.progress_percent);
  return Number.isFinite(value) ? Math.max(0, Math.min(100, Math.round(value))) : 0;
};
const progressMarkup = (job, compact = false) => {
  const percent = progressPercent(job);
  return `<div class="job-progress${compact ? ' compact' : ''} ${esc(job.status)}"><div class="job-progress-meta"><span>${esc(stageLabel(job.stage))}</span><strong>${percent}%</strong></div><div class="job-progress-track" role="progressbar" aria-label="Progress ${esc(String(job.source_path ?? 'video'))}" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${percent}"><span style="width:${percent}%"></span></div></div>`;
};

async function api(path, options = {}) {
  const response = await fetch(path, { cache: 'no-store', ...options });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(payload.error || `Request gagal (${response.status}).`);
  return payload;
}

function toast(message, type = '') {
  const item = document.createElement('div');
  item.className = `toast ${type}`;
  item.textContent = message;
  byId('toast-stack').append(item);
  setTimeout(() => item.remove(), 4500);
}

function setBusy(key, busy) {
  if (busy) state.busy.add(key);
  else state.busy.delete(key);
  updateButtons();
}

function updateButtons() {
  const watcher = Boolean(state.snapshot?.watcherRunning);
  const queueWorker = Boolean(state.snapshot?.queueWorkerRunning);
  const referenceWorker = Boolean(state.snapshot?.referenceWorkerRunning);
  const watchLabel = watcher ? 'Hentikan watcher' : 'Mulai watcher';
  byId('watch-button-label').textContent = watchLabel;
  byId('watch-button').classList.toggle('button-primary', !watcher);
  byId('watch-button').classList.toggle('button-outline', watcher);
  byId('sidebar-watch-button').textContent = watcher ? 'Hentikan watcher' : 'Mulai watcher';
  byId('sidebar-worker-state').textContent = watcher ? 'BERJALAN' : queueWorker ? 'MEMPROSES' : 'BERHENTI';
  byId('sidebar-worker-state').className = `status-pill ${watcher || queueWorker ? 'running' : 'idle'}`;
  byId('sidebar-worker-text').textContent = watcher ? 'File baru akan diproses otomatis.' : queueWorker ? 'Worker sedang memproses antrean.' : 'Watcher belum dijalankan.';
  byId('worker-note').textContent = watcher ? 'Watcher aktif memantau folder raw.' : 'Pilih watcher untuk memproses file baru otomatis.';
  byId('process-queue-button').disabled = watcher || queueWorker || state.busy.has('queue');
  byId('queue-view-run').disabled = watcher || queueWorker || state.busy.has('queue');
  byId('watch-button').disabled = queueWorker || state.busy.has('watch');
  byId('sidebar-watch-button').disabled = queueWorker || state.busy.has('watch');
  byId('clear-workspace-button').disabled = watcher || queueWorker || referenceWorker || state.busy.has('clear');
  byId('clear-workspace-button').title = watcher || queueWorker || referenceWorker
    ? 'Hentikan watcher dan tunggu worker selesai sebelum mengosongkan workspace.'
    : 'Hapus riwayat dan artefak produksi; projects/reference tetap disimpan.';
  byId('queue-live-text').textContent = watcher ? 'Watcher berjalan · antrean live' : queueWorker ? 'Worker memproses antrean' : 'Antrean tersinkronisasi';
  byId('queue-live-text').previousElementSibling?.classList.toggle('pulse-dot', watcher || queueWorker);
}

function renderRawFiles(files = []) {
  byId('stat-raw').textContent = String(files.length);
  byId('raw-total-label').textContent = `${files.length} FILE`;
  if (!files.length) {
    byId('raw-file-list').innerHTML = '<div class="empty-state small-empty">Belum ada video atau foto di folder raw.</div>';
    return;
  }
  byId('raw-file-list').innerHTML = files.map((file) => `
    <div class="raw-row">
      <span class="file-type-icon${file.kind === 'image' ? ' image' : ''}">${esc(file.name.split('.').at(-1)?.toUpperCase().slice(0, 4))}</span>
      <div class="row-main"><div class="row-title" title="${esc(file.name)}">${esc(file.name)}</div><div class="row-subtitle">${file.kind === 'image' ? 'Foto · color grade · ' : ''}${bytes(file.sizeBytes)} · ${timeAgo(file.modifiedAt)}</div></div>
      <div class="row-end"><span class="mini-status ${esc(file.status)}">${esc(file.status === 'new' ? 'RAW' : statusLabel(file.status))}</span></div>
    </div>`).join('');
}

function jobMarkup(job) {
  const source = String(job.source_path ?? 'Raw video');
  const outputName = String(job.output_path ?? '').split('/').at(-1);
  const errorAction = job.status === 'failed' ? `<button class="error-detail-button" type="button" data-error-job="${esc(job.id)}">Lihat penyebab</button>` : '';
  return `<article class="job-card status-${esc(job.status)}">
    <div class="job-top"><span class="job-source-icon">▣</span><div class="job-ident"><div class="job-title" title="${esc(source)}">${esc(source.split('/').at(-1))}</div><div class="job-meta">${esc(statusLabel(job.status))} · percobaan ${Number(job.attempt_count)}/${Number(job.max_attempts)}</div></div><span class="status-pill ${job.status === 'completed' ? 'running' : job.status === 'failed' ? 'failed' : job.status === 'rendering' ? 'running' : 'idle'}">${esc(statusLabel(job.status))}</span></div>
    ${progressMarkup(job)}
    <div class="job-bottom"><span class="job-stage"><i class="stage-dot"></i>${esc(stageLabel(job.stage))}</span><span class="job-right">${job.output_path ? `<a class="job-output-link" href="/media/output/${encodeURIComponent(outputName)}" target="_blank">Buka hasil ↗</a>` : job.status === 'failed' ? errorAction : job.error_message ? `<span title="${esc(job.error_message)}">${esc(job.error_message.slice(0, 42))}${job.error_message.length > 42 ? '…' : ''}</span>` : 'Sedang diproses'}</span></div>
  </article>`;
}

function renderJobs(jobs = []) {
  const counts = state.snapshot?.counts ?? { queued: 0, active: 0, completed: 0, failed: 0 };
  byId('stat-active').textContent = String(counts.queued + counts.active);
  byId('stat-complete').textContent = String(counts.completed);
  byId('stat-failed').textContent = String(counts.failed);
  byId('nav-queue-count').textContent = String(counts.queued + counts.active);
  const recent = jobs.slice(0, 4);
  byId('queue-preview-list').innerHTML = recent.length ? recent.map(jobMarkup).join('') : '<div class="empty-state">Belum ada pekerjaan. Unggah video lalu tekan <strong>Proses antrean</strong>.</div>';
  byId('full-queue-body').innerHTML = jobs.length ? jobs.map((job) => {
    const outputName = String(job.output_path ?? '').split('/').at(-1);
    return `<tr><td title="${esc(job.source_path)}">${esc(String(job.source_path ?? '').split('/').at(-1))}</td><td><span class="mini-status ${esc(job.status)}">${esc(statusLabel(job.status))}</span></td><td>${esc(stageLabel(job.stage))}</td><td>${progressMarkup(job, true)}</td><td>${Number(job.attempt_count)}/${Number(job.max_attempts)}</td><td>${outputName ? `<a class="job-output-link" href="/media/output/${encodeURIComponent(outputName)}" target="_blank">${esc(outputName.split('.').at(-1).toUpperCase())} ↗</a>` : job.status === 'failed' ? `<button class="error-detail-button" type="button" data-error-job="${esc(job.id)}">Penyebab gagal</button>` : job.qa_report_path ? 'QA tersimpan' : '—'}</td><td>${timeAgo(job.updated_at)}</td></tr>`;
  }).join('') : '<tr><td colspan="7" class="table-empty">Antrean masih kosong.</td></tr>';
  byId('queue-full-stats').innerHTML = [
    ['MENUNGGU', counts.queued], ['SEDANG DIPROSES', counts.active], ['QA LULUS', counts.completed], ['GAGAL', counts.failed],
  ].map(([label, count]) => `<div class="queue-full-stat"><span>${label}</span><strong>${count}</strong></div>`).join('');
  const retryButton = byId('retry-failed-button');
  retryButton.disabled = counts.failed === 0 || state.busy.has('retry') || state.snapshot?.watcherRunning;
  byId('nav-output-count').textContent = String(state.snapshot?.outputs?.length ?? 0);
}

function outputMarkup(output) {
  const qaBadge = output.qaPassed ? '<span class="pass-check">✓ QA</span>' : '<span class="output-details">Belum QA</span>';
  return `<div class="recent-output-row"><button class="output-play" data-play-output="${esc(output.name)}" aria-label="Preview ${output.kind === 'image' ? 'foto' : 'video'}">${output.kind === 'image' ? '◩' : '▶'}</button><div class="row-main"><div class="output-name" title="${esc(output.name)}">${esc(output.name)}</div><div class="output-details">${bytes(output.sizeBytes)} · ${timeAgo(output.modifiedAt)}</div></div>${qaBadge}</div>`;
}

function renderOutputs(outputs = []) {
  byId('nav-output-count').textContent = String(outputs.length);
  const filtered = outputs.filter((output) => output.name.toLowerCase().includes(state.outputQuery));
  byId('recent-output-list').innerHTML = outputs.length ? outputs.slice(0, 3).map(outputMarkup).join('') : '<div class="empty-state small-empty">Belum ada hasil render.</div>';
  byId('output-grid').innerHTML = filtered.length ? filtered.map((output) => `
    <article class="output-card"><div class="output-card-top">${output.kind === 'image' ? `<img class="output-thumb" src="/media/output/${encodeURIComponent(output.name)}" alt="" loading="lazy">` : '<span class="film-glyph">▶</span>'}</div><div class="output-card-body"><div class="output-card-title" title="${esc(output.name)}">${esc(output.name)}</div><div class="output-card-meta"><span>${bytes(output.sizeBytes)}</span><span>${output.qaPassed ? '✓ QA lulus' : 'Belum QA'}</span></div><div class="output-card-actions"><button class="button button-outline button-small" data-play-output="${esc(output.name)}">▶ Preview</button><a class="button button-primary button-small" href="/media/output/${encodeURIComponent(output.name)}" download="${esc(output.name)}">Unduh</a></div></div></article>`).join('') : '<div class="empty-state">Tidak ada hasil yang cocok.</div>';
  document.querySelectorAll('[data-play-output]').forEach((button) => button.addEventListener('click', () => openMedia(`/media/output/${encodeURIComponent(button.dataset.playOutput)}`, button.dataset.playOutput)));
}

const referenceStateText = {
  missing: ['BELUM ADA VIDEO', 'failed'],
  multiple: ['LEBIH DARI SATU VIDEO', 'failed'],
  'needs-assets': ['MENGANALISIS', 'idle'],
  'needs-profile': ['PERLU KONFIRMASI', 'failed'],
  ready: ['PROFIL AKTIF', 'running'],
};

function referenceBanner(reference) {
  const waiting = reference.waitingJobs ? ` ${reference.waitingJobs} job menunggu.` : '';
  switch (reference.state) {
    case 'missing': return ['error', 'Belum ada video referensi. Letakkan satu video di projects/reference.' + waiting];
    case 'multiple': return ['error', `Ada ${reference.candidates?.length ?? 'beberapa'} video di projects/reference. Sisakan satu video referensi aktif.${waiting}`];
    case 'needs-assets': return ['warn', 'Video referensi baru terdeteksi. Frame dan warnanya sedang diekstrak oleh watcher (atau klik Ekstrak ulang aset).' + waiting];
    case 'needs-profile': return ['warn', 'Referensi baru siap. Periksa gaya render di bawah, lalu klik "Simpan & konfirmasi gaya" agar antrean berjalan lagi.' + waiting];
    default: return ['ok', `Profil gaya aktif${reference.confirmedAt ? `, dikonfirmasi ${new Date(reference.confirmedAt).toLocaleString('id-ID')}` : ''}. Video berikutnya memakai gaya ini.`];
  }
}

function renderReference(reference) {
  const mini = byId('reference-mini-content');
  const name = reference.sourcePath?.split('/').at(-1) ?? 'Belum ada referensi';
  const [pillText, pillClass] = referenceStateText[reference.state] ?? ['MEMERIKSA', 'idle'];
  const mediaKey = reference.sourceExists ? `${reference.sourcePath}:${reference.hash}` : '';
  const mediaUrl = `/media/reference?v=${encodeURIComponent(String(reference.hash ?? '').slice(0, 12))}`;
  // Video hanya dimuat ulang bila referensinya berganti, supaya pemutaran tidak terputus setiap refresh.
  if (state.referenceMediaKey !== mediaKey) {
    state.referenceMediaKey = mediaKey;
    mini.innerHTML = reference.sourceExists
      ? `<div class="reference-mini-card"><div class="reference-mini-preview"><video src="${mediaUrl}" muted playsinline preload="metadata"></video></div><div class="reference-mini-info"><strong title="${esc(name)}">${esc(name)}</strong><span id="reference-mini-duration"></span><span class="reference-state" id="reference-mini-state"></span></div></div>`
      : '<div class="empty-state small-empty">Video referensi belum ditemukan.</div>';
    byId('reference-video-wrap').innerHTML = reference.sourceExists ? `<video src="${mediaUrl}" controls playsinline preload="metadata"></video>` : '<div class="video-placeholder">Video referensi belum tersedia</div>';
  }
  if (byId('reference-mini-duration')) byId('reference-mini-duration').textContent = reference.durationSeconds ? `${Number(reference.durationSeconds).toFixed(1)} dtk` : 'Video terdaftar';
  if (byId('reference-mini-state')) byId('reference-mini-state').textContent = reference.state === 'ready' ? '✓ Profil gaya aktif' : `! ${pillText.toLowerCase()}`;
  byId('reference-file-name').textContent = name;
  const profileStatus = byId('reference-profile-status');
  profileStatus.textContent = pillText;
  profileStatus.className = `status-pill ${pillClass}`;
  byId('reference-guidance').textContent = reference.styleSummary ?? 'Profil gaya untuk video referensi ini belum dikonfirmasi.';
  byId('reference-meta').innerHTML = [
    reference.durationSeconds ? `Durasi ${Number(reference.durationSeconds).toFixed(1)} dtk` : null,
    reference.hash ? `SHA ${String(reference.hash).slice(0, 10)}…` : null,
    reference.waitingJobs ? `${reference.waitingJobs} job menunggu` : null,
  ].filter(Boolean).map((value) => `<span class="meta-chip">${esc(value)}</span>`).join('');
  byId('reference-specs').innerHTML = [
    ['Subtitle', reference.captionStyle], ['Judul pembuka', reference.titleStyle],
  ].filter(([, value]) => value).map(([label, value]) => `<div class="style-spec"><span>${esc(label)}</span><strong>${esc(value)}</strong></div>`).join('') || '<div class="style-spec"><span>Style profile</span><strong>Belum dikonfirmasi</strong></div>';
  byId('reference-extract-button').disabled = !reference.sourceExists || state.snapshot?.referenceWorkerRunning || state.busy.has('reference');
  byId('reference-extract-button').textContent = state.snapshot?.referenceWorkerRunning ? '⏳ Mengekstrak aset…' : '⟳ Ekstrak ulang aset';
  byId('reference-upload-button').disabled = state.snapshot?.referenceWorkerRunning || state.busy.has('reference-upload');
  byId('reference-extract-status').textContent = state.snapshot?.referenceWorkerRunning ? 'Ekstraksi sedang berjalan…' : '';
  const [bannerClass, bannerText] = referenceBanner(reference);
  const banner = byId('reference-banner');
  banner.hidden = false;
  banner.className = `reference-banner ${bannerClass}`;
  banner.textContent = bannerText;
  // Muat ulang form hanya saat status/hash referensi berubah, agar isian yang sedang diedit tidak tertimpa.
  const formKey = `${reference.state}:${reference.hash}`;
  if (state.styleFormKey !== formKey && !state.styleDirty) {
    state.styleFormKey = formKey;
    void loadStyleForm();
  }
}

const styleFieldSpecs = {
  caption: [
    { key: 'fontFamily', label: 'Font', type: 'select', options: () => state.styleForm?.fonts ?? [] },
    { key: 'fontSizePx', label: 'Ukuran (px)', type: 'number', min: 24, max: 120, step: 1 },
    { key: 'fontWeight', label: 'Ketebalan', type: 'select', options: () => [400, 600, 700, 800, 900], numeric: true },
    { key: 'fillColor', label: 'Warna teks', type: 'color' },
    { key: 'strokeColor', label: 'Warna garis tepi', type: 'color' },
    { key: 'strokeWidthPx', label: 'Tebal garis tepi', type: 'range', min: 0, max: 12, step: 0.5 },
    { key: 'topPercent', label: 'Posisi vertikal (%)', type: 'range', min: 40, max: 90, step: 1 },
    { key: 'shadow', label: 'Bayangan', type: 'checkbox' },
    { key: 'uppercase', label: 'Huruf kapital', type: 'checkbox' },
  ],
  title: [
    { key: 'enabled', label: 'Tampilkan judul produk di awal', type: 'checkbox' },
    { key: 'color', label: 'Warna judul', type: 'color' },
    { key: 'fontSizePx', label: 'Ukuran (px)', type: 'number', min: 32, max: 160, step: 1 },
    { key: 'topPercent', label: 'Posisi vertikal (%)', type: 'range', min: 5, max: 60, step: 1 },
    { key: 'durationSeconds', label: 'Durasi (detik)', type: 'range', min: 0.5, max: 10, step: 0.5 },
  ],
  grade: [
    { key: 'contrast', label: 'Kontras', type: 'range', min: 0.8, max: 1.4, step: 0.01 },
    { key: 'saturation', label: 'Saturasi', type: 'range', min: 0.6, max: 1.6, step: 0.01 },
    { key: 'brightness', label: 'Kecerahan', type: 'range', min: 0.8, max: 1.2, step: 0.01 },
    { key: 'shadeTop', label: 'Gelap atas', type: 'range', min: 0, max: 0.7, step: 0.01 },
    { key: 'shadeBottom', label: 'Gelap bawah', type: 'range', min: 0, max: 0.7, step: 0.01 },
  ],
};
const defaultStyle = {
  caption: { fontFamily: 'Arial Narrow', fontSizePx: 48, fontWeight: 900, fillColor: '#ffffff', strokeColor: '#090909', strokeWidthPx: 2, shadow: true, topPercent: 71, uppercase: true },
  title: { enabled: false, color: '#ffe12b', fontSizePx: 88, topPercent: 14, durationSeconds: 3 },
  grade: { contrast: 1.08, saturation: 1.1, brightness: 1, shadeTop: 0.28, shadeBottom: 0.16 },
};

function fieldMarkup(group, spec, value) {
  const id = `style-${group}-${spec.key}`;
  const name = `${group}.${spec.key}`;
  if (spec.type === 'checkbox') return `<label class="style-field checkbox"><input type="checkbox" id="${id}" name="${name}" ${value ? 'checked' : ''}><span>${esc(spec.label)}</span></label>`;
  if (spec.type === 'select') return `<label class="style-field"><span>${esc(spec.label)}</span><select id="${id}" name="${name}">${spec.options().map((option) => `<option value="${esc(option)}" ${String(option) === String(value) ? 'selected' : ''}>${esc(option)}</option>`).join('')}</select></label>`;
  if (spec.type === 'range') return `<label class="style-field"><span>${esc(spec.label)}<output id="${id}-out">${esc(value)}</output></span><input type="range" id="${id}" name="${name}" min="${spec.min}" max="${spec.max}" step="${spec.step}" value="${esc(value)}"></label>`;
  return `<label class="style-field"><span>${esc(spec.label)}</span><input type="${spec.type}" id="${id}" name="${name}" ${spec.type === 'number' ? `min="${spec.min}" max="${spec.max}" step="${spec.step}"` : ''} value="${esc(value)}"></label>`;
}

function fillStyleForm(style) {
  for (const [group, specs] of Object.entries(styleFieldSpecs)) {
    byId(`style-fields-${group}`).innerHTML = specs.map((spec) => fieldMarkup(group, spec, style[group]?.[spec.key] ?? defaultStyle[group][spec.key])).join('');
  }
  updateStylePreview();
}

function readStyleForm() {
  const style = { caption: {}, title: {}, grade: {} };
  for (const [group, specs] of Object.entries(styleFieldSpecs)) {
    for (const spec of specs) {
      const input = byId(`style-${group}-${spec.key}`);
      if (!input) continue;
      if (spec.type === 'checkbox') style[group][spec.key] = input.checked;
      else if (spec.type === 'number' || spec.type === 'range' || spec.numeric) style[group][spec.key] = Number(input.value);
      else style[group][spec.key] = input.value;
    }
  }
  return style;
}

function updateStylePreview() {
  const style = readStyleForm();
  const preview = byId('style-preview');
  const scale = preview.clientWidth ? preview.clientWidth / 1080 : 0.25;
  preview.style.setProperty('--scale', String(scale));
  const { caption, title, grade } = style;
  byId('style-preview-frame').style.filter = `contrast(${grade.contrast}) saturate(${grade.saturation})${grade.brightness === 1 ? '' : ` brightness(${grade.brightness})`}`;
  byId('style-preview-shade').style.background = `linear-gradient(180deg, rgba(8,7,5,${grade.shadeTop}) 0%, transparent 18%, transparent 61%, rgba(5,4,3,${grade.shadeBottom}) 100%)`;
  const captionNode = byId('style-preview-caption');
  Object.assign(captionNode.style, {
    top: `${caption.topPercent}%`, fontFamily: `${caption.fontFamily}, "Arial Narrow", Arial, sans-serif`, fontSize: `${caption.fontSizePx * scale}px`,
    fontWeight: String(caption.fontWeight), color: caption.fillColor, webkitTextStroke: `${caption.strokeWidthPx * scale}px ${caption.strokeColor}`,
    textShadow: caption.shadow ? `0 ${3 * scale}px ${7 * scale}px rgba(0,0,0,0.95)` : 'none',
  });
  captionNode.textContent = caption.uppercase ? 'CONTOH CAPTION' : 'contoh caption';
  const titleNode = byId('style-preview-title');
  titleNode.hidden = !title.enabled;
  Object.assign(titleNode.style, { top: `${title.topPercent}%`, fontSize: `${title.fontSizePx * scale}px`, color: title.color, webkitTextStroke: `${3 * scale}px #090909` });
  for (const [group, specs] of Object.entries(styleFieldSpecs)) {
    for (const spec of specs) if (spec.type === 'range') {
      const output = byId(`style-${group}-${spec.key}-out`);
      if (output) output.textContent = String(style[group][spec.key]);
    }
  }
}

function showPreviewFrame(index) {
  const frames = state.styleForm?.frames ?? [];
  const image = byId('style-preview-frame');
  const frame = frames[index];
  image.hidden = !frame;
  byId('style-preview-empty').hidden = Boolean(frame);
  if (frame) image.src = frame.url;
  document.querySelectorAll('#style-frame-strip button').forEach((button, buttonIndex) => button.classList.toggle('active', buttonIndex === index));
}

async function loadStyleForm() {
  try {
    const form = await api('/api/reference/style');
    state.styleForm = form;
    state.styleDirty = false;
    fillStyleForm(form.renderStyle);
    const frames = form.frames ?? [];
    byId('style-frame-strip').innerHTML = frames.map((frame, index) => `<button type="button" data-frame-index="${index}" title="${esc(frame.timeSeconds)} dtk"><img src="${esc(frame.url)}" alt="" loading="lazy"></button>`).join('');
    showPreviewFrame(Math.min(1, frames.length - 1));
    const stats = form.colorStats;
    byId('style-suggestion').textContent = form.suggestion
      ? `Saran dari ${stats.frameCount} frame (kecerahan ${stats.meanLuma}, kontras ${stats.lumaStdDev}, saturasi ${stats.meanSaturation}): kontras ${form.suggestion.contrast}, saturasi ${form.suggestion.saturation}, kecerahan ${form.suggestion.brightness}.`
      : 'Saran warna tersedia setelah aset referensi diekstrak.';
    byId('style-apply-suggestion').disabled = !form.suggestion;
    const canSave = form.state === 'needs-profile' || form.state === 'ready';
    byId('style-save-button').disabled = !canSave;
    byId('reference-form-status').textContent = form.state === 'ready'
      ? 'Profil aktif · ubah lalu simpan untuk video berikutnya'
      : form.state === 'needs-profile' ? 'Nilai awal dari profil sebelumnya · perlu konfirmasi' : 'Menunggu aset referensi';
  } catch (error) {
    byId('reference-form-status').textContent = error.message;
  }
}

byId('style-form').addEventListener('input', () => { state.styleDirty = true; updateStylePreview(); });
byId('style-frame-strip').addEventListener('click', (event) => {
  const button = event.target.closest('[data-frame-index]');
  if (button) showPreviewFrame(Number(button.dataset.frameIndex));
});
byId('style-apply-suggestion').addEventListener('click', () => {
  const suggestion = state.styleForm?.suggestion;
  if (!suggestion) return;
  fillStyleForm({ ...readStyleForm(), grade: { ...readStyleForm().grade, ...suggestion } });
  state.styleDirty = true;
});
byId('style-reset-default').addEventListener('click', () => { fillStyleForm(defaultStyle); state.styleDirty = true; });
byId('style-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  setBusy('style', true);
  byId('style-save-button').disabled = true;
  try {
    await api('/api/reference/profile', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ renderStyle: readStyleForm() }) });
    state.styleDirty = false;
    state.styleFormKey = '';
    toast('Gaya referensi dikonfirmasi. Video berikutnya memakai gaya ini.', 'success');
    await refreshDashboard();
  } catch (error) {
    toast(error.message, 'error');
    byId('style-save-button').disabled = false;
  } finally { setBusy('style', false); }
});
window.addEventListener('resize', updateStylePreview);

function renderActivity(items = []) {
  const unique = new Map();
  for (const item of items) {
    const key = `${item.timestamp}-${item.message}`;
    if (!unique.has(key)) unique.set(key, item);
  }
  const rows = [...unique.values()].slice(0, 100);
  byId('activity-list').innerHTML = rows.length ? rows.map((item) => `<div class="activity-row"><span class="activity-time">${item.timestamp ? new Date(item.timestamp).toLocaleTimeString('id-ID') : '—'}</span><span class="activity-level ${esc(item.level)}">${esc(item.level)}</span><span class="activity-message">${esc(item.message)}</span></div>`).join('') : '<div class="empty-state">Belum ada aktivitas.</div>';
}

async function renderLatestQa(jobs = []) {
  const candidate = jobs.find((job) => job.status === 'completed' && job.qa_report_path);
  if (!candidate) {
    byId('latest-qa-content').innerHTML = '<div class="empty-state small-empty">Belum ada laporan QA.</div>';
    return;
  }
  try {
    const report = await api(`/api/qa/${encodeURIComponent(candidate.id)}`);
    const checks = report.checks ?? [];
    byId('latest-qa-content').innerHTML = `<div class="qa-summary">${report.passed ? '✓ Semua pemeriksaan lulus' : '! Ada pemeriksaan yang gagal'} · ${esc(report.outputPath)}</div>${checks.map((check) => `<div class="qa-check-row"><span>${esc(check.name)}</span><span class="${check.passed ? 'ok' : 'not-ok'}">${check.passed ? '✓' : '✕'} ${esc(check.actual)}</span></div>`).join('')}${(report.warnings ?? []).map((warning) => `<div class="qa-check-row"><span>Perhatian</span><span>${esc(warning)}</span></div>`).join('')}`;
  } catch {
    byId('latest-qa-content').innerHTML = '<div class="empty-state small-empty">Laporan QA terakhir tidak tersedia.</div>';
  }
}

async function refreshDashboard() {
  try {
    const [snapshot, activity] = await Promise.all([api('/api/status'), api('/api/activity')]);
    state.snapshot = snapshot;
    renderRawFiles(snapshot.rawFiles);
    renderJobs(snapshot.jobs);
    renderOutputs(snapshot.outputs);
    renderReference(snapshot.reference);
    renderActivity(activity);
    await renderLatestQa(snapshot.jobs);
    updateButtons();
    byId('last-updated-label').textContent = `Update ${new Date(snapshot.updatedAt).toLocaleTimeString('id-ID')}`;
    byId('footer-time').textContent = `Diperbarui ${new Date(snapshot.updatedAt).toLocaleTimeString('id-ID')}`;
  } catch (error) {
    byId('queue-live-text').textContent = 'Dashboard kehilangan koneksi ke server lokal';
    toast(error.message, 'error');
  }
}

const isImageName = (name) => /\.(jpe?g|png)$/i.test(String(name));

/** Satu dialog untuk preview hasil: video diputar, foto ditampilkan apa adanya. */
function openMedia(src, caption) {
  const dialog = byId('video-dialog');
  const video = byId('dialog-video');
  const image = byId('dialog-image');
  const showImage = isImageName(caption);
  video.hidden = showImage;
  image.hidden = !showImage;
  if (showImage) {
    video.removeAttribute('src');
    image.src = src;
    image.alt = caption;
  } else {
    image.removeAttribute('src');
    video.src = src;
  }
  byId('dialog-caption').textContent = caption;
  dialog.showModal();
  if (!showImage) video.play().catch(() => undefined);
}

function openJobError(jobId) {
  const job = state.snapshot?.jobs?.find((item) => String(item.id) === String(jobId));
  if (!job) return;
  const errorText = String(job.error_message ?? '');
  const inferredStage = job.stage !== 'failed' ? job.stage
    : /footage analysis|analisis footage/i.test(errorText) ? 'analyzing'
      : /editing plan|plan generation|editing plan schema/i.test(errorText) ? 'planning'
        : /render qa|qa gagal/i.test(errorText) ? 'qa'
          : /planned render|cover/i.test(errorText) ? 'rendering' : 'failed';
  const likelyCauses = {
    analyzing: 'Analisis footage gagal. Periksa file video (utuh dan dapat dibaca), FFmpeg/FFprobe, serta konfigurasi/model analisis yang digunakan.',
    planning: 'Pembuatan editing plan gagal. Periksa hasil analisis footage, format plan, dan kesesuaian data referensi proyek.',
    rendering: 'Rendering video gagal. Periksa detail proses di bawah, ketersediaan FFmpeg/codec, serta ruang/temp folder.',
    qa: 'Pemeriksaan QA menemukan output yang tidak memenuhi syarat. Detail nilai yang gagal ditampilkan di bawah.',
  };
  byId('error-dialog-title').textContent = String(job.source_path ?? 'Video gagal diproses').split(/[\\/]/).at(-1);
  byId('error-dialog-meta').textContent = `${stageLabel(job.stage)}${inferredStage !== 'failed' ? ` · tahap ${stageLabel(inferredStage)}` : ''} · percobaan ${Number(job.attempt_count)}/${Number(job.max_attempts)}`;
  byId('error-dialog-cause').textContent = likelyCauses[inferredStage] ?? 'Proses berhenti karena kendala pada salah satu tahap pipeline. Detail error di bawah menunjukkan penyebab yang tercatat.';
  byId('error-dialog-message').textContent = errorText || 'Tidak ada pesan error yang tersimpan untuk job ini.';
  byId('error-dialog').showModal();
}

async function toggleWatcher() {
  const currentlyRunning = Boolean(state.snapshot?.watcherRunning);
  setBusy('watch', true);
  try {
    await api(`/api/pipeline/watch/${currentlyRunning ? 'stop' : 'start'}`, { method: 'POST' });
    toast(currentlyRunning ? 'Watcher dihentikan.' : 'Watcher berjalan dan memantau projects/raw.', 'success');
    await refreshDashboard();
  } catch (error) { toast(error.message, 'error'); }
  finally { setBusy('watch', false); }
}

async function runQueue(retry = false) {
  setBusy(retry ? 'retry' : 'queue', true);
  try {
    await api(retry ? '/api/queue/retry-failed' : '/api/queue/run', { method: 'POST' });
    toast(retry ? 'Job gagal dimasukkan kembali ke antrean.' : 'Antrean mulai diproses.', 'success');
    await refreshDashboard();
  } catch (error) { toast(error.message, 'error'); }
  finally { setBusy(retry ? 'retry' : 'queue', false); }
}

async function clearWorkspace() {
  const confirmed = window.confirm(
    'Kosongkan workspace produksi? Riwayat job, log, video raw/done, hasil QA, editing plan, footage analysis, dan semua isi output akan dihapus. Isi projects/reference akan dipertahankan.'
  );
  if (!confirmed) return;
  setBusy('clear', true);
  try {
    await api('/api/workspace/clear', { method: 'POST' });
    toast('Riwayat dan artefak produksi sudah dibersihkan. Data projects/reference tetap tersimpan.', 'success');
    await refreshDashboard();
  } catch (error) { toast(error.message, 'error'); }
  finally { setBusy('clear', false); }
}

async function uploadFiles(files) {
  const selected = [...files];
  if (!selected.length) return;
  const progress = byId('upload-progress');
  progress.classList.remove('hidden');
  const bar = byId('upload-progress-bar');
  let uploadedBytes = 0;
  const totalBytes = selected.reduce((sum, file) => sum + file.size, 0);
  try {
    for (let index = 0; index < selected.length; index += 1) {
      const file = selected[index];
      byId('upload-progress-label').textContent = `Mengunggah ${index + 1}/${selected.length}: ${file.name}`;
      const response = await fetch(`/api/upload/raw?name=${encodeURIComponent(file.name)}`, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: file });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(payload.error || `Gagal mengunggah ${file.name}.`);
      uploadedBytes += file.size;
      const percentage = totalBytes ? Math.round((uploadedBytes / totalBytes) * 100) : Math.round(((index + 1) / selected.length) * 100);
      bar.style.width = `${percentage}%`;
      byId('upload-progress-value').textContent = `${percentage}%`;
    }
    toast(`${selected.length} file ditambahkan ke projects/raw.`, 'success');
    await refreshDashboard();
  } catch (error) {
    toast(error.message, 'error');
    await refreshDashboard();
  } finally {
    setTimeout(() => progress.classList.add('hidden'), 800);
    byId('raw-file-input').value = '';
  }
}

function uploadReference(file) {
  if (!file) return;
  const current = state.snapshot?.reference?.sourcePath;
  const currentName = current ? current.split(/[\\/]/).pop() : null;
  const question = currentName
    ? `Ganti video referensi "${currentName}" dengan "${file.name}"? Video lama dipindah ke projects/reference/previous, dan antrean menunggu sampai gaya baru dikonfirmasi.`
    : `Pasang "${file.name}" sebagai video referensi?`;
  if (!window.confirm(question)) { byId('reference-file-input').value = ''; return; }
  const progress = byId('reference-upload-progress');
  const bar = byId('reference-upload-bar');
  const setPercent = (value) => { bar.style.width = `${value}%`; byId('reference-upload-value').textContent = `${value}%`; };
  byId('reference-upload-label').textContent = `Mengunggah ${file.name}`;
  setPercent(0);
  progress.classList.remove('hidden');
  state.busy.add('reference-upload');
  byId('reference-upload-button').disabled = true;
  const request = new XMLHttpRequest();
  request.open('POST', `/api/upload/reference?name=${encodeURIComponent(file.name)}`);
  request.setRequestHeader('Content-Type', 'application/octet-stream');
  request.upload.addEventListener('progress', (event) => { if (event.lengthComputable) setPercent(Math.round((event.loaded / event.total) * 100)); });
  const finish = async (message, type) => {
    toast(message, type);
    state.busy.delete('reference-upload');
    byId('reference-file-input').value = '';
    setTimeout(() => progress.classList.add('hidden'), 800);
    await refreshDashboard();
  };
  request.addEventListener('load', () => {
    let payload = {};
    try { payload = JSON.parse(request.responseText); } catch { /* respons bukan JSON */ }
    if (request.status >= 200 && request.status < 300) {
      setPercent(100);
      state.styleDirty = false;
      const next = payload.extracting || state.snapshot?.watcherRunning ? 'Frame dan warna sedang disiapkan; konfirmasi gaya di form di bawah.' : 'Jalankan watcher atau klik "Ekstrak ulang aset" untuk menyiapkan frame.';
      void finish(`Video referensi diganti dengan ${payload.name ?? file.name}. ${next}`, 'success');
    } else {
      void finish(payload.error || `Gagal mengunggah ${file.name} (${request.status}).`, 'error');
    }
  });
  request.addEventListener('error', () => { void finish(`Koneksi terputus saat mengunggah ${file.name}.`, 'error'); });
  request.send(file);
}

function showView(name) {
  state.activeView = name;
  document.querySelectorAll('.view').forEach((view) => view.classList.toggle('active', view.id === `view-${name}`));
  document.querySelectorAll('.nav-item').forEach((item) => item.classList.toggle('active', item.dataset.view === name));
  const labels = { overview: 'Batch & Pipeline', queue: 'Antrean & Proses', outputs: 'Hasil Selesai', reference: 'Video Referensi', activity: 'Aktivitas & QA' };
  byId('breadcrumb-current').textContent = labels[name] ?? name;
}

byId('choose-files-button').addEventListener('click', (event) => { event.stopPropagation(); byId('raw-file-input').click(); });
byId('drop-zone').addEventListener('click', (event) => { if (event.target.id !== 'choose-files-button') byId('raw-file-input').click(); });
byId('drop-zone').addEventListener('keydown', (event) => { if (event.key === 'Enter' || event.key === ' ') byId('raw-file-input').click(); });
byId('raw-file-input').addEventListener('change', (event) => uploadFiles(event.target.files));
byId('drop-zone').addEventListener('dragover', (event) => { event.preventDefault(); byId('drop-zone').classList.add('dragover'); });
byId('drop-zone').addEventListener('dragleave', () => byId('drop-zone').classList.remove('dragover'));
byId('drop-zone').addEventListener('drop', (event) => { event.preventDefault(); byId('drop-zone').classList.remove('dragover'); uploadFiles(event.dataTransfer.files); });
byId('watch-button').addEventListener('click', toggleWatcher);
byId('sidebar-watch-button').addEventListener('click', toggleWatcher);
byId('process-queue-button').addEventListener('click', () => runQueue(false));
byId('queue-view-run').addEventListener('click', () => runQueue(false));
byId('retry-failed-button').addEventListener('click', () => runQueue(true));
byId('queue-refresh-button').addEventListener('click', refreshDashboard);
byId('queue-view-refresh').addEventListener('click', refreshDashboard);
byId('refresh-button').addEventListener('click', refreshDashboard);
byId('clear-workspace-button').addEventListener('click', clearWorkspace);
byId('activity-refresh').addEventListener('click', refreshDashboard);
byId('output-search').addEventListener('input', (event) => { state.outputQuery = event.target.value.trim().toLowerCase(); renderOutputs(state.snapshot?.outputs ?? []); });
byId('reference-upload-button').addEventListener('click', () => byId('reference-file-input').click());
byId('reference-file-input').addEventListener('change', (event) => uploadReference(event.target.files[0]));
byId('reference-extract-button').addEventListener('click', async () => {
  setBusy('reference', true);
  try {
    await api('/api/reference/extract-assets', { method: 'POST' });
    toast('Ekstraksi frame, audio, dan statistik warna referensi dimulai.', 'success');
    await refreshDashboard();
  } catch (error) { toast(error.message, 'error'); }
  finally { setBusy('reference', false); }
});
document.querySelectorAll('.nav-item').forEach((item) => item.addEventListener('click', () => showView(item.dataset.view)));
document.querySelectorAll('[data-open-view]').forEach((item) => item.addEventListener('click', () => showView(item.dataset.openView)));
document.addEventListener('click', (event) => {
  const errorButton = event.target.closest('[data-error-job]');
  if (errorButton) openJobError(errorButton.dataset.errorJob);
  const button = event.target.closest('[data-play-output]');
  if (button && !button.classList.contains('output-play')) openMedia(`/media/output/${encodeURIComponent(button.dataset.playOutput)}`, button.dataset.playOutput);
});
byId('video-dialog').addEventListener('close', () => { byId('dialog-video').pause(); byId('dialog-video').removeAttribute('src'); byId('dialog-image').removeAttribute('src'); });

await refreshDashboard();
setInterval(refreshDashboard, 3000);
