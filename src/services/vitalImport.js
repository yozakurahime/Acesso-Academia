import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MAP_PATH = path.resolve(__dirname, '..', 'config', 'vitalAnimationsMap.json');
const MOVEKIT_MAP_PATH = path.resolve(__dirname, '..', 'config', 'movekitMap.json');
const VIDEO_EXTS = new Set(['.mp4', '.webm', '.mov']);

function normalizeText(value) {
  return String(value || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function walkFiles(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(full, out);
    else out.push(full);
  }
  return out;
}

export function loadVitalAnimationsMap() {
  return JSON.parse(fs.readFileSync(MAP_PATH, 'utf8'));
}

function buildVideoIndex(sourceDir) {
  const files = walkFiles(sourceDir);
  const byVitalId = new Map();
  const byNormName = new Map();
  let videoCount = 0;

  const jsonEntries = [];
  const videosByDirAndBase = new Map();
  for (const file of files) {
    const ext = path.extname(file).toLowerCase();
    if (!VIDEO_EXTS.has(ext)) continue;
    videoCount += 1;
    const base = path.basename(file, ext);
    const idMatch = base.match(/(?:^|[^A-Za-z0-9])(EX-\d{3,4})(?:[^A-Za-z0-9]|$)/i);
    if (idMatch) {
      byVitalId.set(idMatch[1].toUpperCase(), file);
    }
    const cleanBase = normalizeText(base.replace(/(?:^|[^A-Za-z0-9])EX-\d{3,4}(?:[^A-Za-z0-9]|$)/gi, ' '));
    if (cleanBase) byNormName.set(cleanBase, file);
    const dir = path.dirname(file);
    if (!videosByDirAndBase.has(dir)) videosByDirAndBase.set(dir, new Map());
    videosByDirAndBase.get(dir).set(base.toLowerCase(), file);
  }

  for (const file of files) {
    if (path.extname(file).toLowerCase() !== '.json') continue;
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      const arr = Array.isArray(parsed)
        ? parsed
        : (Array.isArray(parsed?.exercises) ? parsed.exercises : []);
      const jsonDir = path.dirname(file);
      for (const item of arr) {
        if (item && typeof item === 'object') jsonEntries.push({ item, jsonDir });
      }
    } catch {
      // Ignore unrelated JSON files
    }
  }

  // Link JSON entries (e.g. { id: "0001" | "EX-041", name: "...", video: "bench.mp4" })
  for (const { item, jsonDir } of jsonEntries) {
    const id = String(item.id || item.exercise_id || '').trim();
    const idUpper = id.toUpperCase();
    const idLower = id.toLowerCase();
    const rawVideo = String(item.video || item.video_url || item.file || item.filename || '');
    const videoBase = normalizeText(path.basename(rawVideo, path.extname(rawVideo)));
    const itemName = normalizeText(item.name || item.title || '');
    let matchedFile = null;
    if (idLower) {
      for (const [dir, map] of videosByDirAndBase.entries()) {
        if (dir === jsonDir || dir.startsWith(jsonDir + path.sep)) {
          if (map.has(idLower)) {
            matchedFile = map.get(idLower);
            break;
          }
        }
      }
    }
    matchedFile = matchedFile
      || (videoBase && byNormName.get(videoBase))
      || (itemName && byNormName.get(itemName))
      || (idLower && byNormName.get(normalizeText(idLower)));
    if (matchedFile) {
      if (idUpper) byVitalId.set(idUpper, matchedFile);
      if (itemName) byNormName.set(itemName, matchedFile);
    }
  }

  return { videoCount, byVitalId, byNormName };
}

const cachedIndices = new Map();
function getCachedVideoIndex(sourceDir) {
  const resolved = path.resolve(sourceDir);
  if (!fs.existsSync(resolved)) return null;
  if (!cachedIndices.has(resolved)) {
    cachedIndices.set(resolved, buildVideoIndex(resolved));
  }
  return cachedIndices.get(resolved);
}

let cachedMap = null;
function getCachedMap() {
  if (!cachedMap) cachedMap = loadVitalAnimationsMap();
  return cachedMap;
}

let cachedMovekitMap = null;
function getMovekitMap() {
  if (cachedMovekitMap) return cachedMovekitMap;
  try {
    cachedMovekitMap = JSON.parse(fs.readFileSync(MOVEKIT_MAP_PATH, 'utf8'));
  } catch {
    cachedMovekitMap = {};
  }
  return cachedMovekitMap;
}

export function resolveMovekitVideoSource(key, movekitDir = path.resolve(process.env.DATA_DIR || './data', 'movekit-pack', 'videos')) {
  const filename = getMovekitMap()[String(key || '').trim()];
  if (!filename) return null;
  const full = path.join(movekitDir, filename);
  return fs.existsSync(full) ? full : null;
}

export function resolveVitalVideoSource(key, sourceDir = path.resolve(process.env.DATA_DIR || './data', 'vital-pack')) {
  const mkFile = resolveMovekitVideoSource(key);
  if (mkFile) return mkFile;
  const entry = getCachedMap()[String(key || '').trim()];
  if (!entry) return null;
  const idx = getCachedVideoIndex(sourceDir);
  if (!idx) return null;
  const vitalId = String(entry.vitalId || '').toUpperCase();
  const vitalNorm = normalizeText(entry.vitalName || '');
  return (vitalId && idx.byVitalId.get(vitalId)) || (vitalNorm && idx.byNormName.get(vitalNorm)) || null;
}

export function hasVitalVideo(key, sourceDir = path.resolve(process.env.DATA_DIR || './data', 'vital-pack')) {
  return Boolean(resolveVitalVideoSource(key, sourceDir));
}

export function ensureVitalVideo(store, key, {
  sourceDir = path.resolve(process.env.DATA_DIR || './data', 'vital-pack'),
  videoDir = path.resolve(process.env.DATA_DIR || './data', 'exercise-videos'),
} = {}) {
  const sourceFile = resolveVitalVideoSource(key, sourceDir);
  if (!sourceFile) return null;
  fs.mkdirSync(videoDir, { recursive: true });
  const ext = path.extname(sourceFile).toLowerCase() || '.mp4';
  const destName = `${randomUUID()}${ext}`;
  fs.copyFileSync(sourceFile, path.join(videoDir, destName));
  store.run('UPDATE exercise_catalog SET video_file = ? WHERE key = ?', [destName, key]);
  return destName;
}

export function importVitalPack(store, sourceDir, {
  videoDir = path.resolve(process.env.DATA_DIR || './data', 'exercise-videos'),
  force = false,
} = {}) {
  if (!fs.existsSync(sourceDir)) {
    throw new Error(`Pasta não encontrada: ${sourceDir}`);
  }

  const vitalMap = loadVitalAnimationsMap();
  const { videoCount, byVitalId, byNormName } = buildVideoIndex(sourceDir);
  fs.mkdirSync(videoDir, { recursive: true });

  let imported = 0;
  let skippedExisting = 0;
  const unmatched = [];

  for (const [key, entry] of Object.entries(vitalMap)) {
    const row = store.get('SELECT key, video_file FROM exercise_catalog WHERE key = ?', [key]);
    if (!row) continue;
    if (row.video_file && !force) {
      skippedExisting += 1;
      continue;
    }

    const vitalId = String(entry?.vitalId || '').toUpperCase();
    const vitalNorm = normalizeText(entry?.vitalName || '');
    const sourceFile = (vitalId && byVitalId.get(vitalId)) || (vitalNorm && byNormName.get(vitalNorm));
    if (!sourceFile) {
      unmatched.push({ key, vitalId, vitalName: entry?.vitalName || '' });
      continue;
    }

    const ext = path.extname(sourceFile).toLowerCase() || '.mp4';
    const destName = `${randomUUID()}${ext}`;
    fs.copyFileSync(sourceFile, path.join(videoDir, destName));
    store.run('UPDATE exercise_catalog SET video_file = ? WHERE key = ?', [destName, key]);
    if (row.video_file && row.video_file !== destName) {
      try { fs.unlinkSync(path.join(videoDir, row.video_file)); } catch {}
    }
    imported += 1;
  }

  return {
    scannedFiles: videoCount,
    mappedCount: Object.keys(vitalMap).length,
    imported,
    skippedExisting,
    unmatchedCount: unmatched.length,
    unmatched,
  };
}
