import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MAP_PATH = path.resolve(__dirname, '..', 'config', 'exerciseGifMap.json');
const REMOTE_BASE = 'https://raw.githubusercontent.com/hasaneyldrm/exercises-dataset/main/videos';

let cachedMap = null;
function loadGifMap() {
  if (cachedMap) return cachedMap;
  try {
    const raw = JSON.parse(fs.readFileSync(MAP_PATH, 'utf8'));
    cachedMap = raw && typeof raw === 'object' ? raw : {};
  } catch {
    cachedMap = {};
  }
  return cachedMap;
}

export function getExerciseGifFilename(key) {
  const cleanKey = String(key || '').trim();
  if (!cleanKey) return null;
  const file = loadGifMap()[cleanKey];
  if (!file || !/^[A-Za-z0-9._-]+\.gif$/i.test(file)) return null;
  return file;
}

export async function serveExerciseGif(res, key, { cacheDir = path.resolve(process.env.DATA_DIR || './data', 'exercise-gifs'), fetchFn = globalThis.fetch } = {}) {
  const file = getExerciseGifFilename(key);
  if (!file) return res.sendStatus(404);

  const localPath = path.join(cacheDir, file);
  if (fs.existsSync(localPath)) {
    res.set('Cache-Control', 'public, max-age=604800');
    res.type('image/gif');
    return res.sendFile(localPath);
  }

  try {
    const upstream = await fetchFn(`${REMOTE_BASE}/${encodeURIComponent(file)}`, {
      signal: AbortSignal.timeout(8000),
    });
    if (!upstream.ok) return res.sendStatus(404);
    const buf = Buffer.from(await upstream.arrayBuffer());
    if (!buf.length) return res.sendStatus(404);
    fs.mkdirSync(cacheDir, { recursive: true });
    fs.writeFileSync(localPath, buf);
    res.set('Cache-Control', 'public, max-age=604800');
    res.type('image/gif');
    return res.send(buf);
  } catch {
    return res.sendStatus(404);
  }
}
