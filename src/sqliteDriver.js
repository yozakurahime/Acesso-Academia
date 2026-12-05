import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

let cachedNodeSqlite = undefined;

export async function loadNodeSqlite() {
  if (cachedNodeSqlite !== undefined) return cachedNodeSqlite;
  try {
    const mod = await import('node:sqlite');
    if (mod && typeof mod.DatabaseSync === 'function') {
      cachedNodeSqlite = mod;
      return mod;
    }
  } catch {}
  cachedNodeSqlite = null;
  return null;
}

export function normalizeSqlParam(value) {
  if (value === undefined || value === null) return null;
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (typeof value === 'number' || typeof value === 'string' || typeof value === 'bigint') {
    return value;
  }
  if (Buffer.isBuffer(value) || ArrayBuffer.isView(value)) {
    return value;
  }
  throw new TypeError(`Parâmetro SQLite inválido (${typeof value}).`);
}

export function normalizeSqlParams(params = []) {
  if (params === undefined || params === null) return [];
  if (!Array.isArray(params)) {
    throw new TypeError('Parâmetros SQLite devem ser um array posicional.');
  }
  const out = new Array(params.length);
  for (let i = 0; i < params.length; i += 1) {
    out[i] = normalizeSqlParam(params[i]);
  }
  return out;
}

function toPlainRow(row) {
  if (!row || typeof row !== 'object') return row;
  return { ...row };
}

class NativeStatementAdapter {
  constructor(nativeStmt) {
    this._stmt = nativeStmt;
    this._boundParams = [];
    this._rows = null;
    this._index = -1;
  }

  bind(params = []) {
    this._boundParams = normalizeSqlParams(params);
    this._rows = null;
    this._index = -1;
    return true;
  }

  step() {
    if (this._rows === null) {
      this._rows = this._stmt.all(...this._boundParams);
      this._index = -1;
    }
    this._index += 1;
    return this._index < this._rows.length;
  }

  getAsObject() {
    if (!this._rows || this._index < 0 || this._index >= this._rows.length) return {};
    return toPlainRow(this._rows[this._index]);
  }

  run(params = []) {
    const norm = normalizeSqlParams(params);
    const res = this._stmt.run(...norm);
    return {
      lastInsertRowid: res?.lastInsertRowid !== undefined ? Number(res.lastInsertRowid) : null,
      changes: res?.changes !== undefined ? Number(res.changes) : 0,
    };
  }

  free() {
    this._rows = null;
    this._boundParams = [];
  }
}

/**
 * Adapter sobre `node:sqlite` (`DatabaseSync`) compatível com a interface usada pelo DatabaseStore e BackupService.
 * Em banco em arquivo, opera em modo WAL (`PRAGMA journal_mode = WAL`) com gravações incrementais duráveis.
 */
export class NativeSqliteAdapter {
  constructor(DatabaseSync, filePath = null) {
    this._raw = new DatabaseSync(filePath || ':memory:');
    this.filePath = filePath || null;
    this.isNative = true;
    this.isWal = Boolean(filePath);
    if (filePath) {
      this._raw.exec('PRAGMA journal_mode = WAL;');
      this._raw.exec('PRAGMA synchronous = NORMAL;');
      this._raw.exec('PRAGMA busy_timeout = 5000;');
      this._raw.exec('PRAGMA wal_autocheckpoint = 1000;');
    }
    this._raw.exec('PRAGMA foreign_keys = ON;');
  }

  run(sql, params = []) {
    const hasParams = Array.isArray(params) && params.length > 0;
    if (!hasParams) {
      this._raw.exec(sql);
      return { lastInsertRowid: null, changes: 0 };
    }
    const norm = normalizeSqlParams(params);
    const res = this._raw.prepare(sql).run(...norm);
    return {
      lastInsertRowid: res?.lastInsertRowid !== undefined ? Number(res.lastInsertRowid) : null,
      changes: res?.changes !== undefined ? Number(res.changes) : 0,
    };
  }

  exec(sql) {
    const trimmed = String(sql || '').trim();
    if (/^PRAGMA\s+/i.test(trimmed) || /^SELECT\s+/i.test(trimmed)) {
      const rows = this._raw.prepare(trimmed).all();
      if (!rows.length) return [];
      const columns = Object.keys(rows[0]);
      const values = rows.map((r) => columns.map((c) => r[c]));
      return [{ columns, values }];
    }
    this._raw.exec(sql);
    return [];
  }

  prepare(sql) {
    return new NativeStatementAdapter(this._raw.prepare(sql));
  }

  allRows(sql, params = []) {
    const norm = normalizeSqlParams(params);
    const rows = this._raw.prepare(sql).all(...norm);
    return rows.map(toPlainRow);
  }

  execRun(sql, params = []) {
    const norm = normalizeSqlParams(params);
    const res = this._raw.prepare(sql).run(...norm);
    return {
      lastInsertRowid: res?.lastInsertRowid !== undefined ? Number(res.lastInsertRowid) : null,
      changes: res?.changes !== undefined ? Number(res.changes) : 0,
    };
  }

  checkpoint(mode = 'PASSIVE') {
    if (!this.filePath) return null;
    const safeMode = ['PASSIVE', 'FULL', 'RESTART', 'TRUNCATE'].includes(mode) ? mode : 'PASSIVE';
    try {
      return toPlainRow(this._raw.prepare(`PRAGMA wal_checkpoint(${safeMode})`).get());
    } catch {
      return null;
    }
  }

  export() {
    const tmpName = `oxigenio-export-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.sqlite`;
    const tmpPath = path.join(os.tmpdir(), tmpName);
    try {
      this._raw.prepare('VACUUM INTO ?').run(tmpPath);
      return fs.readFileSync(tmpPath);
    } finally {
      try { fs.rmSync(tmpPath, { force: true }); } catch {}
    }
  }

  close() {
    try {
      if (this.filePath) this.checkpoint('TRUNCATE');
    } catch {}
    try {
      this._raw.close();
    } catch {}
  }
}
