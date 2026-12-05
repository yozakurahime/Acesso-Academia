import fs from 'node:fs';
import path from 'node:path';

export const DISK_PHOTO_PREFIX = 'file:';
const SAFE_PHOTO_FILENAME_RE = /^profile_\d+\.(jpg|jpeg|png|webp)$/i;
const DATA_URL_RE = /^data:image\/(jpeg|jpg|png|webp);base64,([A-Za-z0-9+/=\s]+)$/i;

const EXT_TO_MIME = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
};

export function getPhotosDir(store) {
  const fp = store?.filePath;
  if (!fp || fp === ':memory:') return null;
  return path.join(path.dirname(fp), 'photos');
}

export function isDiskPhotoRef(value) {
  return typeof value === 'string' && value.startsWith(DISK_PHOTO_PREFIX);
}

export function parseDataUrlImage(dataUrl) {
  if (typeof dataUrl !== 'string') return null;
  const trimmed = dataUrl.trim();
  const match = trimmed.match(DATA_URL_RE);
  if (!match) return null;
  const rawExt = match[1].toLowerCase();
  const ext = rawExt === 'jpeg' ? 'jpg' : rawExt;
  const cleanB64 = match[2].replace(/\s+/g, '');
  const buffer = Buffer.from(cleanB64, 'base64');
  if (!buffer.length) return null;
  return {
    ext,
    mime: EXT_TO_MIME[ext] || 'image/jpeg',
    buffer,
    normalizedDataUrl: `data:${EXT_TO_MIME[ext] || 'image/jpeg'};base64,${cleanB64}`,
  };
}

function resolveSafePhotoPath(photosDir, ref) {
  if (!photosDir || !isDiskPhotoRef(ref)) return null;
  const base = path.basename(ref.slice(DISK_PHOTO_PREFIX.length).trim());
  if (!SAFE_PHOTO_FILENAME_RE.test(base)) return null;
  return path.join(photosDir, base);
}

function removeMemberProfileFiles(photosDir, memberId, keepFileName = null) {
  if (!photosDir || !fs.existsSync(photosDir)) return;
  const id = Number(memberId);
  if (!Number.isInteger(id) || id <= 0) return;
  for (const ext of ['jpg', 'jpeg', 'png', 'webp']) {
    const fileName = `profile_${id}.${ext}`;
    if (keepFileName && fileName === keepFileName) continue;
    const p = path.join(photosDir, fileName);
    try {
      if (fs.existsSync(p)) fs.unlinkSync(p);
    } catch {}
  }
}

function writeBufferAtomicSync(targetPath, buffer) {
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });
  const tempPath = `${targetPath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tempPath, buffer);
  fs.renameSync(tempPath, targetPath);
}

/**
 * Persists a member's profile photo to `data/photos/profile_<id>.<ext>` when the store is file-backed,
 * returning `'file:profile_<id>.<ext>'` to store in SQLite instead of a large base64 blob.
 * For in-memory databases (`store.filePath == null`), returns the normalized data URL unchanged.
 */
export function saveMemberProfilePhoto(store, memberId, dataUrlOrBuffer, { mimeExt = 'jpg' } = {}) {
  const id = Number(memberId);
  const photosDir = getPhotosDir(store);

  if (!dataUrlOrBuffer) {
    if (photosDir) removeMemberProfileFiles(photosDir, id);
    return null;
  }

  let ext = mimeExt === 'jpeg' ? 'jpg' : String(mimeExt || 'jpg').toLowerCase();
  if (!EXT_TO_MIME[ext]) ext = 'jpg';
  let buffer;
  let dataUrl;

  if (Buffer.isBuffer(dataUrlOrBuffer)) {
    if (!dataUrlOrBuffer.length) return null;
    buffer = dataUrlOrBuffer;
    dataUrl = `data:${EXT_TO_MIME[ext]};base64,${buffer.toString('base64')}`;
  } else {
    const parsed = parseDataUrlImage(dataUrlOrBuffer);
    if (!parsed) return null;
    ext = parsed.ext;
    buffer = parsed.buffer;
    dataUrl = parsed.normalizedDataUrl;
  }

  if (!photosDir || !Number.isInteger(id) || id <= 0) {
    return dataUrl;
  }

  const fileName = `profile_${id}.${ext}`;
  const targetPath = path.join(photosDir, fileName);
  writeBufferAtomicSync(targetPath, buffer);
  removeMemberProfileFiles(photosDir, id, fileName);
  return `${DISK_PHOTO_PREFIX}${fileName}`;
}

export function readMemberProfilePhotoBuffer(store, memberId, storedValue) {
  let raw = storedValue;
  if (raw === undefined && store && memberId) {
    raw = store.get('SELECT profile_photo FROM members WHERE id = ?', [Number(memberId)])?.profile_photo || null;
  }
  if (!raw) return null;

  if (typeof raw === 'string' && raw.startsWith('data:image/')) {
    const parsed = parseDataUrlImage(raw);
    if (!parsed) return null;
    return { buffer: parsed.buffer, mime: parsed.mime, dataUrl: parsed.normalizedDataUrl };
  }

  const filePath = resolveSafePhotoPath(getPhotosDir(store), raw);
  if (!filePath || !fs.existsSync(filePath)) return null;
  try {
    const buffer = fs.readFileSync(filePath);
    if (!buffer.length) return null;
    const ext = path.extname(filePath).slice(1).toLowerCase();
    const mime = EXT_TO_MIME[ext] || 'image/jpeg';
    return {
      buffer,
      mime,
      dataUrl: `data:${mime};base64,${buffer.toString('base64')}`,
    };
  } catch {
    return null;
  }
}

export function readMemberProfilePhotoDataUrl(store, memberId, storedValue) {
  const loaded = readMemberProfilePhotoBuffer(store, memberId, storedValue);
  return loaded ? loaded.dataUrl : null;
}

/**
 * One-time migration on startup for file-backed SQLite stores:
 * extracts inline `data:image/...` strings in `members.profile_photo` to `data/photos/`
 * and compacts the database with VACUUM.
 */
export function migrateMemberProfilePhotosToDisk(store) {
  const photosDir = getPhotosDir(store);
  if (!photosDir || !store?.db) return { migrated: 0, clearedInvalid: 0, vacuumed: false };

  const rows = store.all("SELECT id, profile_photo FROM members WHERE profile_photo LIKE 'data:image/%'");
  if (!rows.length) return { migrated: 0, clearedInvalid: 0, vacuumed: false };

  let migrated = 0;
  let clearedInvalid = 0;
  const updates = [];
  for (const row of rows) {
    const parsed = parseDataUrlImage(row.profile_photo);
    if (!parsed) {
      updates.push({ id: row.id, ref: null });
      clearedInvalid += 1;
      continue;
    }
    const fileName = `profile_${Number(row.id)}.${parsed.ext}`;
    const targetPath = path.join(photosDir, fileName);
    writeBufferAtomicSync(targetPath, parsed.buffer);
    updates.push({ id: row.id, ref: `${DISK_PHOTO_PREFIX}${fileName}` });
    migrated += 1;
  }

  store.db.run('BEGIN');
  try {
    const stmt = store.db.prepare('UPDATE members SET profile_photo = ? WHERE id = ?');
    try {
      for (const item of updates) {
        stmt.run([item.ref, item.id]);
      }
    } finally {
      stmt.free();
    }
    store.db.run('COMMIT');
  } catch (err) {
    try { store.db.run('ROLLBACK'); } catch {}
    throw err;
  }

  store.db.run('VACUUM');
  return { migrated, clearedInvalid, vacuumed: true };
}
