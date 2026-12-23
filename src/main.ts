import './style.css';
// Pinned @colorhythm/exiftool-wasm 1.0.15: Vite cannot see the package's
// variable `new URL(wasm)` reference, so import the .wasm explicitly and
// hand it to ExifTool through its custom-fetch option.
import wasmUrl from '@colorhythm/exiftool-wasm/dist/esm/zeroperl-0ezxh8mh.wasm?url';
const exifFetch = () => fetch(wasmUrl);

type TagRow = { group: string; tag: string; value: string; raw: string; category: string };
type FileEntry = {
  id: number; file: File; status: 'queued' | 'working' | 'done' | 'error';
  error?: string; rows: TagRow[]; json: unknown; sha256?: string;
  previewUrl?: string; thumbUrl?: string; elapsedMs?: number;
};

const $ = <T extends HTMLElement = HTMLElement>(sel: string, root: ParentNode = document) =>
  root.querySelector<T>(sel);
const esc = (s: unknown) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));

let nextId = 1;
const entries: FileEntry[] = [];
let activeId = 0;
let search = '';
let category = 'All';
let numericMode = false;
let rawMode = false;
let deepScan = false;
let geoLookup = true;
let validate = true;
let busy = false;
let statusMsg = '';

type ExifModule = typeof import('@colorhythm/exiftool-wasm');
let exifMod: ExifModule | null = null;
async function loadExif(): Promise<ExifModule> {
  if (!exifMod) {
    setStatus('Loading the ExifTool engine (WebAssembly, ~8 MB compressed, first time only)…');
    exifMod = await import('@colorhythm/exiftool-wasm');
  }
  return exifMod;
}

function categoryOf(group: string): string {
  const g = group.replace(/^Embedded\d+:/, '');
  if (/^(IFD\d+|ExifIFD|InteropIFD|GPS|SubIFD\d*|MakerNotes)$/.test(g)) return 'EXIF';
  if (g.startsWith('XMP')) return 'XMP';
  if (g === 'IPTC' || g === 'Photoshop' || g === 'JFIF' || g === 'AFCP') return 'IPTC';
  if (/^(Canon|Nikon|Sony|Apple|FujiFilm|Olympus|Pentax|Panasonic|Samsung|GoPro|DJI|Casio|Minolta|Sigma|Ricoh|Leica|Hasselblad|PhaseOne|FLIR|Kodak|Reconyx|Motorola|GE|HP|JVC|Sanyo|Sharp|Kyocera|Nintendo|Parrot|Autel|Insta360)/.test(g)) return 'MakerNotes';
  if (/^(File|System)$/.test(g)) return 'File';
  if (g === 'Composite') return 'Composite';
  if (g === 'ExifTool') return 'ExifTool';
  if (/^(ICC_Profile|ICC-header|ICC_.*)$/.test(g)) return 'ICC';
  return 'Other';
}

function flatten(obj: Record<string, unknown>, prefixGroup: string, out: Map<string, string>) {
  for (const [key, val] of Object.entries(obj)) {
    if (key === 'SourceFile') continue;
    const full = prefixGroup ? `${prefixGroup}${key}` : key;
    if (val !== null && typeof val === 'object' && !Array.isArray(val)) {
      // XMP struct: flatten one level with dot path on the tag side
      const [group, ...rest] = full.split(':');
      for (const [sk, sv] of Object.entries(val as Record<string, unknown>)) {
        out.set(`${group}:${rest.join(':')}.${sk}`, stringifyVal(sv));
      }
    } else {
      out.set(full, stringifyVal(val));
    }
  }
}
function stringifyVal(v: unknown): string {
  if (Array.isArray(v)) return v.map(stringifyVal).join(', ');
  if (v !== null && typeof v === 'object') return JSON.stringify(v);
  return String(v ?? '');
}

function fmtBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let v = n / 1024, i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return `${v.toFixed(v >= 100 ? 0 : v >= 10 ? 1 : 2)} ${units[i]}`;
}

function toast(msg: string) {
  const t = $('#toast')!;
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout((toast as unknown as { h: number }).h);
  (toast as unknown as { h: number }).h = window.setTimeout(() => t.classList.remove('show'), 2600);
}
async function copyText(text: string, label = 'Copied') {
  try { await navigator.clipboard.writeText(text); toast(label); }
  catch { toast('Copy failed — your browser blocked it'); }
}
function download(blob: Blob, name: string) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
}
function setStatus(msg: string) {
  statusMsg = msg;
  const el = $('#statusbar');
  if (el) el.innerHTML = msg ? `<span class="spin"></span>${esc(msg)}` : '';
}

async function parseEntry(entry: FileEntry) {
  entry.status = 'working';
  renderQueue();
  const t0 = performance.now();
  try {
    const { parseMetadata } = await loadExif();
    const base = ['-json', '-G1', '-a', '-u', '-all'];
    if (validate) base.push('-validate');
    if (geoLookup) base.push('-api', 'Geolocation=1');
    if (deepScan) base.push('-ee');
    setStatus(`Reading ${entry.file.name} with ExifTool…`);
    const human = await parseMetadata(entry.file, {
      args: base, fetch: exifFetch,
      transform: (d: string) => JSON.parse(d) as Record<string, unknown>[],
    });
    if (!human.success) throw new Error(human.error || 'ExifTool failed on this file');
    setStatus(`Reading raw numeric values from ${entry.file.name}…`);
    const numeric = await parseMetadata(entry.file, {
      args: [...base, '-n'], fetch: exifFetch,
      transform: (d: string) => JSON.parse(d) as Record<string, unknown>[],
    });
    const humanMap = new Map<string, string>();
    const numericMap = new Map<string, string>();
    human.data.forEach((doc, i) => flatten(doc, i ? `Embedded${i}:` : '', humanMap));
    if (numeric.success) numeric.data.forEach((doc, i) => flatten(doc, i ? `Embedded${i}:` : '', numericMap));
    entry.rows = [...humanMap.entries()]
      .filter(([k]) => k !== 'System:Directory')
      .map(([k, value]) => {
        const idx = k.indexOf(':');
        const group = idx > 0 ? k.slice(0, idx) : 'File';
        const tag = idx > 0 ? k.slice(idx + 1) : k;
        const shown = tag === 'ExifToolVersion' && /^\d+(\.\d+)?$/.test(value) ? Number(value).toFixed(2) : value;
        return { group, tag, value: shown, raw: numericMap.get(k) ?? value, category: categoryOf(k.slice(0, k.lastIndexOf(':') > idx ? k.lastIndexOf(':') : idx)) };
      });
    entry.json = human.data;
    entry.elapsedMs = Math.round(performance.now() - t0);
    entry.status = 'done';
    // SHA-256 (skip huge files to avoid loading them whole into memory)
    if (entry.file.size <= 128 * 1024 * 1024 && crypto?.subtle) {
      try {
        const buf = await entry.file.arrayBuffer();
        const hash = await crypto.subtle.digest('SHA-256', buf);
        entry.sha256 = [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, '0')).join('');
      } catch { /* hash is a bonus, never a blocker */ }
    }
    // Embedded thumbnail / preview extraction (byte-exact, magic-checked)
    const thumbRow = entry.rows.find((r) => /^(ThumbnailImage|PreviewImage|JpgFromRaw)$/.test(r.tag) && r.value.startsWith('(Binary data'));
    if (thumbRow) {
      try {
        const bin = await parseMetadata(entry.file, { args: ['-b', `-${thumbRow.tag}`, '-m', '-q'], binary: true, fetch: exifFetch });
        if (bin.success && bin.data.byteLength > 100) {
          const d = bin.data;
          const isJpeg = d[0] === 0xff && d[1] === 0xd8;
          const isPng = d[0] === 0x89 && d[1] === 0x50;
          if (isJpeg || isPng) {
            entry.thumbUrl = URL.createObjectURL(new Blob([d as BlobPart], { type: isJpeg ? 'image/jpeg' : 'image/png' }));
          }
        }
      } catch { /* no thumbnail, no drama */ }
    }
  } catch (err) {
    entry.status = 'error';
    entry.error = err instanceof Error ? err.message : String(err);
  }
  setStatus('');
  renderAll();
}

async function processQueue() {
  if (busy) return;
  busy = true;
  for (const e of entries) {
    if (e.status === 'queued') await parseEntry(e);
  }
  busy = false;
}

function addFiles(files: FileList | File[]) {
  const list = [...files];
  if (!list.length) return;
  for (const file of list) {
    const entry: FileEntry = { id: nextId++, file, status: 'queued', rows: [], json: null };
    if (/^(image|video|audio)\//.test(file.type) || file.type === 'application/pdf') {
      entry.previewUrl = URL.createObjectURL(file);
    }
    entries.push(entry);
    activeId = entry.id;
  }
  category = 'All'; search = '';
  renderAll();
  void processQueue();
}

async function makeSample() {
  try {
    setStatus('Generating a synthetic sample photo with GPS + EXIF + XMP + IPTC…');
    const canvas = document.createElement('canvas');
    canvas.width = 1200; canvas.height = 800;
    const c = canvas.getContext('2d')!;
    const sky = c.createLinearGradient(0, 0, 0, 800);
    sky.addColorStop(0, '#1b3a5c'); sky.addColorStop(0.6, '#e8873a'); sky.addColorStop(1, '#f7c873');
    c.fillStyle = sky; c.fillRect(0, 0, 1200, 800);
    c.fillStyle = '#fff3d6'; c.beginPath(); c.arc(880, 300, 90, 0, Math.PI * 2); c.fill();
    c.fillStyle = '#14202e';
    const heights = [260, 380, 300, 460, 340, 520, 290, 410, 360, 480, 310, 400];
    heights.forEach((h, i) => c.fillRect(i * 102 + 6, 800 - h, 88, h));
    c.fillStyle = 'rgba(255,220,150,.9)';
    for (let i = 0; i < 260; i++) c.fillRect(Math.random() * 1200, 420 + Math.random() * 360, 5, 7);
    c.fillStyle = '#ffffff'; c.font = '700 44px system-ui';
    c.fillText('Jakarta — synthetic sample', 48, 84);
    c.font = '400 26px system-ui'; c.fillStyle = 'rgba(255,255,255,.85)';
    c.fillText('Generated in your browser. Metadata written by ExifTool.', 48, 126);
    const blob = await new Promise<Blob>((res, rej) =>
      canvas.toBlob((b) => (b ? res(b) : rej(new Error('canvas failed'))), 'image/jpeg', 0.92));
    const { writeMetadata } = await loadExif();
    const now = new Date();
    const pad = (n: number) => String(n).padStart(2, '0');
    const dt = `${now.getFullYear()}:${pad(now.getMonth() + 1)}:${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
    const written = await writeMetadata(
      { name: 'sample-jakarta.jpg', data: blob },
      {
        'EXIF:Make': 'ExifScope', 'EXIF:Model': 'DemoCam X100',
        'EXIF:LensModel': '23mm f/2 WR', 'EXIF:DateTimeOriginal': dt,
        'EXIF:ExifImageWidth': 1200, 'EXIF:ExifImageHeight': 800,
        'EXIF:ISO': 200, 'EXIF:FNumber': 2.8, 'EXIF:ExposureTime': '1/250',
        'EXIF:FocalLength': 23, 'EXIF:Artist': 'ExifScope Demo',
        'EXIF:Copyright': 'Demo — no rights reserved',
        'EXIF:GPSLatitude': -6.2088, 'EXIF:GPSLongitude': 106.8456,
        'EXIF:GPSLatitudeRef': 'S', 'EXIF:GPSLongitudeRef': 'E',
        'EXIF:GPSAltitude': 8,
        'XMP:Creator': 'ExifScope Demo', 'XMP:Title': 'Jakarta skyline (synthetic)',
        'XMP:Description': 'A synthetic sample generated locally to demo complete metadata extraction.',
        'IPTC:Caption-Abstract': 'Synthetic Jakarta skyline generated in the browser',
        'IPTC:Keywords': ['jakarta', 'sample', 'exifscope'],
        'IPTC:City': 'Jakarta', 'IPTC:Country-PrimaryLocationName': 'Indonesia',
      },
      { fetch: exifFetch },
    );
    if (!written.success) throw new Error(written.error);
    const file = new File([written.data], 'sample-jakarta.jpg', { type: 'image/jpeg' });
    setStatus('');
    addFiles([file]);
  } catch (err) {
    setStatus('');
    toast(err instanceof Error ? err.message : 'Sample generation failed');
  }
}

async function stripMetadata(entry: FileEntry, mode: 'all' | 'gps' | 'exif') {
  const labels = { all: 'all metadata', gps: 'GPS location', exif: 'EXIF + XMP + IPTC' } as const;
  const tags: Record<string, string> =
    mode === 'all' ? { all: '' }
    : mode === 'gps' ? { 'GPS:all': '' }
    : { 'EXIF:all': '', 'XMP:all': '', 'IPTC:all': '' };
  try {
    setStatus(`Removing ${labels[mode]} from ${entry.file.name}…`);
    const { writeMetadata } = await loadExif();
    const result = await writeMetadata(entry.file, tags, { fetch: exifFetch });
    setStatus('');
    if (!result.success) throw new Error(result.error || 'ExifTool could not rewrite this file type');
    const dot = entry.file.name.lastIndexOf('.');
    const base = dot > 0 ? entry.file.name.slice(0, dot) : entry.file.name;
    const ext = dot > 0 ? entry.file.name.slice(dot) : '';
    const cleanName = `${base}-clean${ext}`;
    const cleanFile = new File([result.data], cleanName, { type: entry.file.type });
    download(cleanFile, cleanName);
    toast(`Cleaned copy downloaded (${fmtBytes(result.data.byteLength)}). Scanning it to prove what is left…`);
    addFiles([cleanFile]);
  } catch (err) {
    setStatus('');
    toast(err instanceof Error ? err.message : 'Strip failed');
  }
}

const active = () => entries.find((e) => e.id === activeId);
function findRow(e: FileEntry, tags: string[], groups?: string[]): TagRow | undefined {
  return e.rows.find((r) => tags.includes(r.tag) && (!groups || groups.includes(r.group)));
}
function val(e: FileEntry, tags: string[], groups?: string[]): string | undefined {
  return findRow(e, tags, groups)?.value;
}

function summaryHtml(e: FileEntry): string {
  const rows: [string, string][] = [];
  const push = (k: string, v?: string) => { if (v) rows.push([k, v]); };
  push('Type', [val(e, ['FileType']), val(e, ['MIMEType'])].filter(Boolean).join(' · ') || e.file.type);
  push('Size', fmtBytes(e.file.size));
  const dim = val(e, ['ImageSize'], ['Composite']) || (
    val(e, ['ImageWidth']) && val(e, ['ImageHeight']) ? `${val(e, ['ImageWidth'])} × ${val(e, ['ImageHeight'])}` : undefined);
  push('Dimensions', dim ? dim.replace('x', ' × ') + (val(e, ['Megapixels']) ? ` · ${val(e, ['Megapixels'])} MP` : '') : undefined);
  push('Duration', val(e, ['Duration'], ['Composite', 'QuickTime', 'Matroska']));
  push('Pages', val(e, ['PageCount']));
  const make = val(e, ['Make']), model = val(e, ['Model']);
  push('Camera', model ? (make && !model.toLowerCase().includes(make.toLowerCase().split(' ')[0]) ? `${make} ${model}` : model) : make);
  push('Lens', val(e, ['LensModel', 'LensID', 'LensInfo', 'Lens']));
  const exposure = [
    val(e, ['FNumber']) ? `f/${val(e, ['FNumber'])}` : '',
    val(e, ['ExposureTime', 'ShutterSpeed']) || '',
    val(e, ['ISO']) ? `ISO ${val(e, ['ISO'])}` : '',
    val(e, ['FocalLength']) || '',
  ].filter(Boolean).join(' · ');
  push('Exposure', exposure || undefined);
  push('Taken', val(e, ['DateTimeOriginal', 'CreateDate', 'CreationDate']));
  push('Modified', val(e, ['ModifyDate', 'FileModifyDate']));
  push('Author', val(e, ['Artist', 'Author', 'Creator', 'By-line', 'OwnerName', 'CameraOwnerName']));
  push('Title', val(e, ['Title', 'Headline', 'ObjectName', 'ImageDescription']));
  push('Software', val(e, ['Software', 'ProcessingSoftware', 'CreatorTool', 'Producer']));
  push('Copyright', val(e, ['Copyright', 'Rights']));
  push('Keywords', val(e, ['Keywords', 'Subject', 'HierarchicalSubject']));
  push('Rating', val(e, ['Rating']));
  if (!rows.length) return '';
  return `<div class="card"><h3>Summary</h3><dl class="kv">${rows
    .map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join('')}</dl></div>`;
}

function gpsHtml(e: FileEntry): string {
  const latRow = findRow(e, ['GPSLatitude'], ['Composite']);
  const lonRow = findRow(e, ['GPSLongitude'], ['Composite']);
  const lat = latRow ? parseFloat(latRow.raw) : NaN;
  const lon = lonRow ? parseFloat(lonRow.raw) : NaN;
  const city = val(e, ['GeolocationCity']);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) {
    if (!e.rows.some((r) => r.group === 'GPS')) return '';
    return `<div class="card"><h3>Location</h3><p style="margin:0;color:var(--muted)">GPS tags exist but no usable coordinates. Check the GPS group below.</p></div>`;
  }
  const place = [city, val(e, ['GeolocationRegion']), val(e, ['GeolocationCountry'])].filter(Boolean).join(', ');
  const alt = val(e, ['GPSAltitude']);
  const dist = val(e, ['GeolocationDistance']);
  const tz = val(e, ['GeolocationTimeZone']);
  return `<div class="card"><h3>Location — GPS</h3>
    ${place ? `<div class="gpsplace">${esc(place)}</div>` : ''}
    <div class="fmeta" style="margin-top:4px">${lat.toFixed(6)}, ${lon.toFixed(6)}${alt ? ` · altitude ${esc(alt)}` : ''}</div>
    ${city && dist ? `<div class="fmeta">nearest place ${esc(dist)} away${tz ? ` · ${esc(tz)}` : ''} (offline lookup, no server)</div>` : ''}
    <div class="maplinks">
      <a class="btn small" target="_blank" rel="noopener" href="https://www.openstreetmap.org/?mlat=${lat}&mlon=${lon}#map=15/${lat}/${lon}">OpenStreetMap</a>
      <a class="btn small" target="_blank" rel="noopener" href="https://www.google.com/maps?q=${lat},${lon}">Google Maps</a>
      <button class="btn small" data-copy="${lat.toFixed(6)}, ${lon.toFixed(6)}">Copy coords</button>
    </div></div>`;
}

function privacyHtml(e: FileEntry): string {
  const checks: { level: 'high' | 'med' | 'low'; what: string; rows: TagRow[] }[] = [];
  const grab = (pred: (r: TagRow) => boolean) => e.rows.filter(pred);
  const gps = grab((r) => r.group === 'GPS' && /Latitude|Longitude/.test(r.tag));
  if (gps.length) checks.push({ level: 'high', what: 'Exact GPS location', rows: gps.slice(0, 2) });
  const serials = grab((r) => /SerialNumber|BodySerial|InternalSerial/.test(r.tag));
  if (serials.length) checks.push({ level: 'high', what: 'Device serial number', rows: serials.slice(0, 2) });
  const ids = grab((r) => /ImageUniqueID|DocumentID|InstanceID|OriginalDocumentID|MediaDataOffset/.test(r.tag));
  if (ids.length) checks.push({ level: 'med', what: 'Unique document / image ID', rows: ids.slice(0, 2) });
  const who = grab((r) => /^(Artist|Author|Creator|By-line|OwnerName|CameraOwnerName|HostComputer|UserComment|XPComment|Owner)$/.test(r.tag));
  if (who.length) checks.push({ level: 'med', what: 'Identity clues (author / owner / computer)', rows: who.slice(0, 3) });
  const when = grab((r) => r.tag === 'DateTimeOriginal');
  if (when.length) checks.push({ level: 'low', what: 'Original capture timestamp', rows: when });
  const soft = grab((r) => /^(Software|ProcessingSoftware|CreatorTool)$/.test(r.tag));
  if (soft.length) checks.push({ level: 'low', what: 'Editing software fingerprint', rows: soft.slice(0, 1) });
  const thumb = grab((r) => r.tag === 'ThumbnailImage' && r.value.startsWith('(Binary data'));
  if (thumb.length) checks.push({ level: 'med', what: 'Embedded thumbnail (may show the uncropped original)', rows: thumb });
  if (!checks.length) {
    return `<div class="card"><h3>Privacy exposure</h3><p class="clean" style="margin:0">No GPS, serials, identity tags or embedded thumbnail found. Still check the full list below before sharing.</p></div>`;
  }
  return `<div class="card"><h3>Privacy exposure — ${checks.length} thing${checks.length > 1 ? 's' : ''} to know before sharing</h3>
    ${checks.map((ch) => `<div class="risk"><span class="dot ${ch.level}"></span><div>
      <div class="what">${esc(ch.what)}</div>
      ${ch.rows.map((r) => `<div class="val">${esc(r.group)}:${esc(r.tag)} = ${esc(r.value.slice(0, 90))}</div>`).join('')}
    </div></div>`).join('')}
    <p style="margin:12px 0 0;color:var(--muted);font-size:13px">Use “Remove all metadata” below to get a cleaned copy. The original on your device is never touched.</p></div>`;
}

function warningsHtml(e: FileEntry): string {
  const warns = e.rows.filter((r) => r.group === 'ExifTool' && /^(Warning|Error|Validate)$/.test(r.tag));
  if (!warns.length) return '';
  return `<div class="warn"><b>ExifTool validation:</b> ${warns.map((r) => esc(`${r.tag}: ${r.value}`)).join(' · ')}</div>`;
}

function renderQueue() {
  const q = $('#queue');
  if (!q) return;
  q.innerHTML = entries.map((e) => `
    <div class="qitem ${e.id === activeId ? 'active' : ''}">
      <button class="main" data-open="${e.id}">
        ${e.status === 'working' || e.status === 'queued' ? '<span class="spin"></span>' : ''}
        <span class="nm">${esc(e.file.name)}</span>
        <span class="meta">${e.status === 'done' ? `${e.rows.length} tags · ${e.elapsedMs}ms`
          : e.status === 'error' ? 'failed' : e.status}</span>
      </button>
      <button class="x" data-remove="${e.id}" title="Remove" aria-label="Remove ${esc(e.file.name)}">×</button>
    </div>`).join('') +
    (entries.length > 1 ? `<button class="btn small danger" id="clearAll">Clear all</button>` : '');
  q.querySelectorAll<HTMLElement>('[data-open]').forEach((b) =>
    b.addEventListener('click', () => { activeId = Number(b.dataset.open); category = 'All'; renderAll(); }));
  q.querySelectorAll<HTMLElement>('[data-remove]').forEach((b) =>
    b.addEventListener('click', () => {
      const id = Number(b.dataset.remove);
      const idx = entries.findIndex((x) => x.id === id);
      if (idx >= 0) {
        if (entries[idx].previewUrl) URL.revokeObjectURL(entries[idx].previewUrl!);
        entries.splice(idx, 1);
      }
      if (activeId === id) activeId = entries[entries.length - 1]?.id ?? 0;
      renderAll();
    }));
  $('#clearAll')?.addEventListener('click', () => { entries.length = 0; activeId = 0; renderAll(); });
}

function filteredRows(e: FileEntry): TagRow[] {
  const q = search.trim().toLowerCase();
  return e.rows.filter((r) =>
    (category === 'All' || r.category === category) &&
    (!q || `${r.group}:${r.tag} ${r.value}`.toLowerCase().includes(q)));
}

function tableHtml(e: FileEntry): string {
  const rows = filteredRows(e);
  if (!rows.length) return `<div class="card"><p style="margin:0;color:var(--muted)">No tags match. Clear the search or pick another group.</p></div>`;
  const groups = new Map<string, TagRow[]>();
  for (const r of rows) {
    if (!groups.has(r.group)) groups.set(r.group, []);
    groups.get(r.group)!.push(r);
  }
  return [...groups.entries()].map(([group, grs]) => `
    <details class="group" open>
      <summary><span class="gname">${esc(group)}</span><span class="count">${grs.length}</span>
      <span class="cat">${esc(grs[0].category)}</span></summary>
      <table class="tags"><tbody>
      ${grs.map((r) => {
        const v = numericMode ? r.raw : r.value;
        const isBin = v.startsWith('(Binary data');
        return `<tr><td class="tag">${esc(r.tag)}</td>
          <td class="val">${isBin ? `<span class="bin">${esc(v)} — binary, not shown as text</span>` : esc(v)}</td>
          <td class="copy"><button data-copy="${esc(v)}" title="Copy value" aria-label="Copy ${esc(r.tag)}">⧉</button></td></tr>`;
      }).join('')}
      </tbody></table>
    </details>`).join('');
}

function rawHtml(e: FileEntry): string {
  const rows = filteredRows(e);
  const lines = rows.map((r) => {
    const v = numericMode ? r.raw : r.value;
    return `[${r.group}]`.padEnd(18) + r.tag.padEnd(34) + ': ' + v;
  });
  return `<pre class="raw">${esc(`$ exiftool -G1 -a -u -all${validate ? ' -validate' : ''}${geoLookup ? ' -api Geolocation=1' : ''}${deepScan ? ' -ee' : ''}${numericMode ? ' -n' : ''} ${e.file.name}\n\n` + lines.join('\n'))}</pre>`;
}

function previewHtml(e: FileEntry): string {
  const t = e.file.type;
  if (e.previewUrl && t.startsWith('image/')) return `<div class="preview"><img src="${e.previewUrl}" alt="Preview of ${esc(e.file.name)}"></div>`;
  if (e.previewUrl && t.startsWith('video/')) return `<div class="preview"><video src="${e.previewUrl}" controls preload="metadata"></video></div>`;
  if (e.previewUrl && t.startsWith('audio/')) return `<div class="preview"><audio src="${e.previewUrl}" controls></audio></div>`;
  const ext = (e.file.name.split('.').pop() || 'FILE').toUpperCase().slice(0, 8);
  return `<div class="preview"><div class="noimg"><div class="ext">${esc(ext)}</div>no visual preview — metadata below is the real deal</div></div>`;
}

function renderResult() {
  const host = $('#result');
  if (!host) return;
  const e = active();
  if (!e) { host.innerHTML = ''; return; }
  if (e.status === 'error') {
    host.innerHTML = `<div class="errbox"><b>ExifTool choked on ${esc(e.file.name)}:</b> ${esc(e.error)}<br>
      <span style="color:var(--muted)">Try another file. If the terminal version reads it, the difference is a WASM limit — say so and it gets investigated, not hand-waved.</span></div>`;
    return;
  }
  if (e.status !== 'done') {
    host.innerHTML = `<div class="statusbar"><span class="spin"></span>${e.status === 'working' ? 'ExifTool is reading…' : 'Queued…'}</div>`;
    return;
  }
  const cats = ['All', ...new Set(e.rows.map((r) => r.category))];
  const catCount = (c: string) => c === 'All' ? e.rows.length : e.rows.filter((r) => r.category === c).length;
  const shown = filteredRows(e).length;
  host.innerHTML = `
  <div class="result">
    <div>
      <div class="card">
        ${previewHtml(e)}
        <div class="fname">${esc(e.file.name)}</div>
        <div class="fmeta">${fmtBytes(e.file.size)} · ${e.rows.length} tags · read in ${e.elapsedMs} ms · never uploaded</div>
        ${e.sha256 ? `<div class="fmeta" style="margin-top:6px">SHA-256 <span title="${e.sha256}">${e.sha256.slice(0, 24)}…</span>
          <button class="btn small" data-copy="${e.sha256}" style="margin-left:6px">Copy</button></div>` : ''}
        ${e.thumbUrl ? `<div style="margin-top:14px"><h3 style="margin:0 0 8px;font-size:12px;letter-spacing:.14em;text-transform:uppercase;color:var(--faint)">Embedded thumbnail</h3>
          <img src="${e.thumbUrl}" alt="Embedded thumbnail" style="max-width:100%;border-radius:8px;border:1px solid var(--line)">
          <div style="margin-top:8px"><a class="btn small" href="${e.thumbUrl}" download="embedded-thumbnail.jpg">Download thumbnail</a></div></div>` : ''}
      </div>
      ${summaryHtml(e)}
      ${gpsHtml(e)}
      ${privacyHtml(e)}
      <div class="card"><h3>Clean this file</h3><div class="actions">
        <button class="btn primary" data-strip="all">Remove ALL metadata <span class="sub">-all= · safest</span></button>
        <button class="btn" data-strip="gps">Remove GPS only <span class="sub">keep camera data</span></button>
        <button class="btn" data-strip="exif">Remove EXIF + XMP + IPTC <span class="sub">keep file structure</span></button>
      </div>
      <p style="margin:12px 0 0;color:var(--muted);font-size:13px">Downloads a cleaned copy, then scans it here so you can verify what survived. Some formats (PDF, video containers) cannot be rewritten by ExifTool — it will say so instead of faking success.</p></div>
    </div>
    <div>
      ${warningsHtml(e)}
      <div class="toolbar">
        <div class="search"><input id="search" type="search" placeholder="Search tags and values… (gps, serial, lens)" value="${esc(search)}" autocomplete="off"><kbd>/</kbd></div>
        <button class="btn small" id="toggleNumeric">${numericMode ? 'Human values' : 'Raw numeric (-n)'}</button>
        <button class="btn small" id="toggleRaw">${rawMode ? 'Grouped table' : 'Terminal output'}</button>
      </div>
      <div class="chips">${cats.map((c) =>
        `<button class="chip ${c === category ? 'on' : ''}" data-cat="${esc(c)}">${esc(c)}<span class="n">${catCount(c)}</span></button>`).join('')}
      </div>
      <div class="toolbar">
        <p class="countline" style="margin:0">Showing ${shown} of ${e.rows.length} tags${search ? ` matching “${esc(search)}”` : ''}</p>
        <span style="flex:1"></span>
        <button class="btn small" data-export="json">Download JSON</button>
        <button class="btn small" data-export="csv">CSV</button>
        <button class="btn small" data-export="txt">TXT</button>
        <button class="btn small" data-export="copyjson">Copy JSON</button>
      </div>
      <div id="tagArea">${rawMode ? rawHtml(e) : tableHtml(e)}</div>
    </div>
  </div>`;
  // wire events
  const searchInput = $<HTMLInputElement>('#search');
  searchInput?.addEventListener('input', () => {
    search = searchInput.value;
    const area = $('#tagArea');
    if (area) area.innerHTML = rawMode ? rawHtml(e) : tableHtml(e);
    wireCopyButtons();
    const cl = $('.countline');
    if (cl) cl.textContent = `Showing ${filteredRows(e).length} of ${e.rows.length} tags${search ? ` matching “${search}”` : ''}`;
  });
  host.querySelectorAll<HTMLElement>('[data-cat]').forEach((b) =>
    b.addEventListener('click', () => { category = b.dataset.cat!; renderResult(); }));
  $('#toggleNumeric')?.addEventListener('click', () => { numericMode = !numericMode; renderResult(); });
  $('#toggleRaw')?.addEventListener('click', () => { rawMode = !rawMode; renderResult(); });
  host.querySelectorAll<HTMLElement>('[data-strip]').forEach((b) =>
    b.addEventListener('click', () => void stripMetadata(e, b.dataset.strip as 'all' | 'gps' | 'exif')));
  host.querySelectorAll<HTMLElement>('[data-export]').forEach((b) =>
    b.addEventListener('click', () => exportData(e, b.dataset.export!)));
  wireCopyButtons();
}

function wireCopyButtons() {
  document.querySelectorAll<HTMLElement>('[data-copy]').forEach((b) => {
    if ((b as unknown as { wired?: boolean }).wired) return;
    (b as unknown as { wired?: boolean }).wired = true;
    b.addEventListener('click', () => void copyText(b.dataset.copy!, 'Copied to clipboard'));
  });
}

function exportData(e: FileEntry, kind: string) {
  const base = e.file.name.replace(/\.[^.]+$/, '') || 'metadata';
  if (kind === 'json' || kind === 'copyjson') {
    const text = JSON.stringify(e.json, null, 2);
    if (kind === 'json') download(new Blob([text], { type: 'application/json' }), `${base}-metadata.json`);
    else void copyText(text, 'Full JSON copied');
  } else if (kind === 'csv') {
    const q = (s: string) => `"${s.replace(/"/g, '""')}"`;
    const csv = ['group,tag,category,value,raw_numeric',
      ...e.rows.map((r) => [r.group, r.tag, r.category, r.value, r.raw].map(q).join(','))].join('\n');
    download(new Blob([csv], { type: 'text/csv' }), `${base}-metadata.csv`);
  } else if (kind === 'txt') {
    const txt = e.rows.map((r) => `[${r.group}]`.padEnd(18) + r.tag.padEnd(34) + ': ' + r.value).join('\n');
    download(new Blob([txt], { type: 'text/plain' }), `${base}-metadata.txt`);
  }
  toast('Export ready');
}

function renderAll() { renderQueue(); renderResult(); }

const logoSvg = `<svg width="34" height="34" viewBox="0 0 48 48" fill="none" aria-hidden="true">
  <circle cx="24" cy="24" r="21" stroke="#ffb224" stroke-width="3"/>
  <circle cx="24" cy="24" r="7" fill="#ffb224"/>
  <path d="M24 3v10M24 35v10M3 24h10M35 24h10M9 9l7 7M32 32l7 7M39 9l-7 7M16 32l-7 7" stroke="#3fd9c0" stroke-width="3" stroke-linecap="round"/>
</svg>`;

function shell() {
  $('#app')!.innerHTML = `
  <div class="wrap">
    <header class="top">
      <a class="logo" href="./">${logoSvg}Exif<span class="scope">Scope</span></a>
      <div class="badges">
        <span class="badge hot">ExifTool 13.70 · WebAssembly</span>
        <span class="badge">100% local — zero uploads</span>
        <span class="badge">no terminal, no install</span>
      </div>
      <nav>
        <a class="btn small" href="https://github.com/exiftool/exiftool" target="_blank" rel="noopener">Upstream ExifTool</a>
        <button class="btn small" id="themeBtn" title="Toggle light/dark">◐ Theme</button>
      </nav>
    </header>

    <section class="hero">
      <h1>Every tag. <em>No terminal.</em><br>No upload.</h1>
      <p>Drop a photo, video, song or document and get its <strong>complete metadata</strong> — EXIF, GPS with real place names,
      XMP, IPTC, MakerNotes, ICC profiles, embedded thumbnails and validation warnings — read by
      <strong>Phil Harvey's actual ExifTool 13.70</strong> running inside your browser. Your file never leaves this device.</p>
    </section>

    <div class="drop" id="drop">
      <div style="font-size:34px" aria-hidden="true">◎</div>
      <div class="big">Drop files here</div>
      <p class="sub">Multiple files at once is fine. You can also paste from the clipboard (Ctrl/Cmd+V).</p>
      <div class="row">
        <button class="btn primary" id="browse">Browse files</button>
        <button class="btn" id="sample">Try the Jakarta sample</button>
      </div>
      <input type="file" id="fileInput" multiple hidden>
      <div class="formats">
        <span>JPEG</span><span>HEIC</span><span>RAW (CR3/NEF/ARW/DNG)</span><span>PNG</span><span>TIFF</span>
        <span>MP4/MOV</span><span>MP3/FLAC</span><span>PDF</span><span>DOCX</span><span>+ hundreds more</span>
      </div>
    </div>

    <div class="options">
      <label><input type="checkbox" id="optGeo" checked> Offline place lookup for GPS <span class="hint">-api Geolocation=1</span></label>
      <label><input type="checkbox" id="optValidate" checked> Validation warnings <span class="hint">-validate</span></label>
      <label><input type="checkbox" id="optDeep"> Deep scan embedded documents <span class="hint">-ee · slower on video</span></label>
      <span class="hint">always on: -G1 -a -u -all (every group, duplicates, unknown tags)</span>
    </div>

    <div id="statusbar" class="statusbar" role="status"></div>
    <div id="queue" class="queue"></div>
    <main id="result"></main>

    <section class="how">
      <div class="card"><h3>Why not just clone ExifTool to a server?</h3>
        <p>ExifTool is Perl. Vercel has no Perl runtime, and uploading your private photos to some server to read their GPS
        coordinates is exactly backwards. So this site ships the real ExifTool 13.70 compiled to WebAssembly
        (<code>zeroperl</code>) and runs it on your device. Same engine, same tags — verified tag-for-tag against the terminal build.</p></div>
      <div class="card"><h3>More complete than a basic EXIF viewer</h3>
        <p>Most web viewers show a dozen friendly fields. ExifScope asks ExifTool for <code>-G1 -a -u -all -validate</code>:
        every group (IFD0, ExifIFD, GPS, XMP-*, IPTC, MakerNotes, ICC, Composite), duplicate tags, unknown tags,
        human <em>and</em> raw numeric values, plus offline reverse-geocoding of GPS into city, region, country and timezone.</p></div>
      <div class="card"><h3>Privacy, honestly</h3>
        <p>Files are read locally; nothing is uploaded, stored or tracked. The only network traffic is loading this page and,
        on first use, the ~8 MB (compressed) ExifTool engine — cached by your browser afterwards. Map links only open
        if you click them. Cleaning a file downloads a copy; your original is never modified.</p></div>
    </section>

    <footer>
      <div>ExifScope is an independent front-end. ExifTool © Phil Harvey, licensed under the GNU GPL / Artistic License —
      source at <a href="https://github.com/exiftool/exiftool" target="_blank" rel="noopener">github.com/exiftool/exiftool</a> and
      <a href="https://exiftool.org" target="_blank" rel="noopener">exiftool.org</a>.
      Browser WebAssembly packaging: <a href="https://github.com/colorhythm/exiftool-wasm" target="_blank" rel="noopener">@colorhythm/exiftool-wasm</a>,
      forked from <a href="https://github.com/6over3/exiftool" target="_blank" rel="noopener">6over3/exiftool</a> (zeroperl by Andrew Sampson).</div>
      <div>Not affiliated with Phil Harvey. Metadata can lie — timestamps and GPS are whatever the file claims, not proof.</div>
    </footer>
  </div>
  <div id="toast" class="toast" role="status"></div>`;

  const drop = $('#drop')!;
  const input = $<HTMLInputElement>('#fileInput')!;
  $('#browse')!.addEventListener('click', () => input.click());
  input.addEventListener('change', () => { if (input.files) addFiles(input.files); input.value = ''; });
  $('#sample')!.addEventListener('click', () => void makeSample());
  ['dragenter', 'dragover'].forEach((ev) =>
    window.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.add('over'); }));
  ['dragleave', 'drop'].forEach((ev) =>
    window.addEventListener(ev, (e) => { e.preventDefault(); if (ev === 'drop' || e.target === document.documentElement) drop.classList.remove('over'); }));
  window.addEventListener('drop', (e) => {
    const files = (e as DragEvent).dataTransfer?.files;
    if (files?.length) addFiles(files);
  });
  window.addEventListener('paste', (e) => {
    const files = (e as ClipboardEvent).clipboardData?.files;
    if (files?.length) addFiles(files);
  });
  window.addEventListener('keydown', (e) => {
    if (e.key === '/' && !(e.target instanceof HTMLInputElement) && !(e.target instanceof HTMLTextAreaElement)) {
      const s = $<HTMLInputElement>('#search');
      if (s) { e.preventDefault(); s.focus(); }
    }
  });
  const reparseAll = () => {
    for (const e of entries) if (e.status === 'done' || e.status === 'error') e.status = 'queued';
    renderAll(); void processQueue();
  };
  $<HTMLInputElement>('#optGeo')!.addEventListener('change', (e) => { geoLookup = (e.target as HTMLInputElement).checked; reparseAll(); });
  $<HTMLInputElement>('#optValidate')!.addEventListener('change', (e) => { validate = (e.target as HTMLInputElement).checked; reparseAll(); });
  $<HTMLInputElement>('#optDeep')!.addEventListener('change', (e) => { deepScan = (e.target as HTMLInputElement).checked; reparseAll(); });

  const savedTheme = localStorage.getItem('exifscope-theme');
  if (savedTheme) document.documentElement.dataset.theme = savedTheme;
  $('#themeBtn')!.addEventListener('click', () => {
    const next = document.documentElement.dataset.theme === 'light' ? 'dark' : 'light';
    document.documentElement.dataset.theme = next;
    localStorage.setItem('exifscope-theme', next);
  });
}

shell();
