import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import initSqlJs from 'sql.js';
import { seedExerciseCatalog, seedDefaultWorkoutTemplates } from './services/exerciseCatalog.js';
import { migrateMemberProfilePhotosToDisk, syncPhotosBackupDir } from './photoStorage.js';
import { NativeSqliteAdapter, loadNodeSqlite } from './sqliteDriver.js';

const SQLITE_MAGIC = 'SQLite format 3\0';
const ROLLING_BACKUP_INTERVAL_MS = 30 * 60 * 1000;

function isValidSqliteBuffer(buf) {
  return Boolean(
    buf &&
    buf.length >= 100 &&
    buf.subarray(0, 16).toString('utf8') === SQLITE_MAGIC,
  );
}

function writeFileAtomicSync(targetPath, buffer, suffix = '.tmp') {
  if (!isValidSqliteBuffer(buffer)) {
    throw new Error('Abortando gravação SQLite: buffer inválido ou truncado.');
  }
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });
  const tempPath = `${targetPath}${suffix}`;
  const fd = fs.openSync(tempPath, 'w');
  try {
    let offset = 0;
    while (offset < buffer.length) {
      offset += fs.writeSync(fd, buffer, offset, buffer.length - offset);
    }
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tempPath, targetPath);
}

async function writeFileAtomicAsync(targetPath, buffer, suffix = '.async.tmp', shouldCommit = null) {
  if (!isValidSqliteBuffer(buffer)) {
    throw new Error('Abortando gravação SQLite assíncrona: buffer inválido ou truncado.');
  }
  const dir = path.dirname(targetPath);
  await fs.promises.mkdir(dir, { recursive: true });
  const tempPath = `${targetPath}${suffix}`;
  const fh = await fs.promises.open(tempPath, 'w');
  try {
    await fh.writeFile(buffer);
    await fh.sync();
  } catch (err) {
    try { await fh.close(); } catch {}
    await fs.promises.rm(tempPath, { force: true }).catch(() => {});
    throw err;
  }
  await fh.close();
  if (typeof shouldCommit === 'function' && !shouldCommit()) {
    await fs.promises.rm(tempPath, { force: true }).catch(() => {});
    return false;
  }
  fs.renameSync(tempPath, targetPath);
  return true;
}

/**
 * Wrapper unificado sobre node:sqlite (nativo com WAL em Node >= 22.5) e sql.js (fallback WebAssembly)
 * com persistencia segura em disco e migracoes idempotentes.
 */
export class DatabaseStore {
  constructor(db, filePath = null) {
    this.db = db;
    this.filePath = filePath;
    this.isNative = Boolean(db?.isNative);
    this.driverName = this.isNative ? 'node:sqlite' : 'sql.js';
    this.inTransaction = false;
    this._savepointSeq = 0;
    this._writeSeq = 0;
    this._saveSeq = 0;
    this._asyncSaveQueue = Promise.resolve();
    this._lastRollingBackupAt = 0;
    this.recoveredFromBackup = null;
  }

  static _assertIntegrity(db, label) {
    const check = db.exec('PRAGMA integrity_check');
    const status = check?.[0]?.values?.[0]?.[0];
    if (status !== 'ok') {
      throw new Error(`Falha de integridade (${status || 'desconhecida'}) em ${label}`);
    }
  }

  static _tryOpenSqlite(SQL, candidatePath, nodeSqlite = null) {
    const buffer = fs.readFileSync(candidatePath);
    if (!isValidSqliteBuffer(buffer)) {
      throw new Error(`Cabeçalho SQLite inválido (${candidatePath})`);
    }
    const db = nodeSqlite?.DatabaseSync
      ? new NativeSqliteAdapter(nodeSqlite.DatabaseSync, candidatePath)
      : new SQL.Database(buffer);
    try {
      DatabaseStore._assertIntegrity(db, candidatePath);
      return { db, buffer };
    } catch (err) {
      try { db.close(); } catch {}
      throw err;
    }
  }

  static _recoverCorruptedDatabase(SQL, filePath, originalErr, nodeSqlite = null) {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const quarantinePath = `${filePath}.corrupted-${stamp}`;
    try {
      for (const sidecar of ['', '-wal', '-shm']) {
        if (fs.existsSync(`${filePath}${sidecar}`)) {
          fs.renameSync(`${filePath}${sidecar}`, `${quarantinePath}${sidecar}`);
        }
      }
      console.error(`[DB RECOVERY] Banco corrompido movido para ${quarantinePath} (${originalErr.message})`);
    } catch (moveErr) {
      console.error(`[DB RECOVERY] Falha ao mover banco corrompido: ${moveErr.message}`);
    }

    const backupsDir = path.join(path.dirname(filePath), 'backups');
    if (fs.existsSync(backupsDir)) {
      const candidates = fs
        .readdirSync(backupsDir)
        .filter((f) => f.endsWith('.sqlite'))
        .map((name) => {
          const full = path.join(backupsDir, name);
          let mtimeMs = 0;
          try { mtimeMs = fs.statSync(full).mtimeMs; } catch {}
          return { name, full, mtimeMs };
        })
        .sort((a, b) => b.mtimeMs - a.mtimeMs);

      for (const candidate of candidates) {
        let verified = null;
        try {
          verified = DatabaseStore._tryOpenSqlite(SQL, candidate.full, null);
          const buffer = verified.buffer;
          try { verified.db.close(); } catch {}
          writeFileAtomicSync(filePath, buffer, '.recover.tmp');
          const { db } = DatabaseStore._tryOpenSqlite(SQL, filePath, nodeSqlite);
          console.warn(`[DB RECOVERY] Banco restaurado automaticamente a partir de ${candidate.name}`);
          return { db, recoveredFrom: candidate.full };
        } catch (candErr) {
          try { verified?.db?.close(); } catch {}
          console.warn(`[DB RECOVERY] Backup ${candidate.name} ignorado: ${candErr.message}`);
        }
      }
    }

    if (String(process.env.EDGE_ROLE || '').trim().toLowerCase() === 'edge') {
      console.warn('[DB RECOVERY] Nenhum backup válido encontrado no Edge; iniciando banco limpo para ressincronizar da nuvem.');
      const freshDb = nodeSqlite?.DatabaseSync
        ? new NativeSqliteAdapter(nodeSqlite.DatabaseSync, filePath)
        : new SQL.Database();
      return { db: freshDb, recoveredFrom: 'edge-fresh' };
    }

    throw new Error(`Banco de dados corrompido (${filePath}) e nenhum backup válido disponível: ${originalErr.message}`);
  }

  static async create(filePath = null, options = {}) {
    const requestedDriver = String(options?.driver || process.env.DB_DRIVER || '').trim().toLowerCase();
    const useNative = requestedDriver !== 'sql.js';
    const nodeSqlite = useNative ? await loadNodeSqlite() : null;
    const SQL = await initSqlJs();
    let db;
    let recoveredFrom = null;

    if (filePath) {
      fs.mkdirSync(path.dirname(path.resolve(filePath)), { recursive: true });
      for (const stale of [`${filePath}.tmp`, `${filePath}.async.tmp`, `${filePath}.recover.tmp`]) {
        try {
          if (fs.existsSync(stale)) fs.rmSync(stale, { force: true });
        } catch {}
      }
    }

    if (filePath && fs.existsSync(filePath)) {
      try {
        ({ db } = DatabaseStore._tryOpenSqlite(SQL, filePath, nodeSqlite));
        if (db?.isNative) db.checkpoint('TRUNCATE');
        DatabaseStore.createDailyBackup(filePath);
      } catch (err) {
        const recovered = DatabaseStore._recoverCorruptedDatabase(SQL, filePath, err, nodeSqlite);
        db = recovered.db;
        recoveredFrom = recovered.recoveredFrom;
      }
    } else if (nodeSqlite?.DatabaseSync) {
      db = new NativeSqliteAdapter(nodeSqlite.DatabaseSync, filePath || null);
    } else {
      db = new SQL.Database();
    }

    db.run('PRAGMA foreign_keys = ON');
    const store = new DatabaseStore(db, filePath);
    store.recoveredFromBackup = recoveredFrom;
    store.migrate();
    store.seedDefaults();
    seedExerciseCatalog(store);
    if (filePath) seedDefaultWorkoutTemplates(store);
    return store;
  }

  static createDailyBackup(filePath, retainCount = 7) {
    try {
      const resolved = path.resolve(filePath);
      if (resolved.startsWith(path.resolve(os.tmpdir()))) return;
      const dir = path.join(path.dirname(filePath), 'backups');
      fs.mkdirSync(dir, { recursive: true });
      const d = new Date();
      const stamp = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
      const base = path.basename(filePath, path.extname(filePath));
      const ext = path.extname(filePath) || '.sqlite';
      const backupPath = path.join(dir, `${base}-${stamp}${ext}`);
      if (!fs.existsSync(backupPath)) {
        const photos = path.join(path.dirname(filePath), 'photos');
        if (fs.existsSync(photos)) syncPhotosBackupDir(photos, `${backupPath}.photos`);
        fs.copyFileSync(filePath, backupPath);
      }
      const files = fs
        .readdirSync(dir)
        .filter((f) => f.startsWith(`${base}-`) && f.endsWith(ext) && !f.includes('-latest-good'))
        .sort();
      while (files.length > retainCount) {
        const oldest = files.shift();
        fs.rmSync(path.join(dir, oldest), { force: true });
        fs.rmSync(path.join(dir, `${oldest}.photos`), { recursive: true, force: true });
      }
    } catch (err) {
      console.warn('[BACKUP] Falha ao criar cópia local:', err.message);
    }
  }

  _maybeWriteRollingBackupAsync(data = null) {
    if (!this.filePath) return;
    const now = Date.now();
    if (now - this._lastRollingBackupAt < ROLLING_BACKUP_INTERVAL_MS) return;
    try {
      const resolved = path.resolve(this.filePath);
      if (resolved.startsWith(path.resolve(os.tmpdir()))) return;
      this._lastRollingBackupAt = now;
      const payload = data || Buffer.from(this.db.export());
      const base = path.basename(this.filePath, path.extname(this.filePath));
      const ext = path.extname(this.filePath) || '.sqlite';
      const rollingPath = path.join(path.dirname(this.filePath), 'backups', `${base}-latest-good${ext}`);
      writeFileAtomicAsync(rollingPath, payload, '.rolling.tmp').catch(() => {});
    } catch {}
  }

  save() {
    if (this._saveTimer) {
      clearTimeout(this._saveTimer);
      this._saveTimer = null;
    }
    if (!this.filePath) return;
    this._saveSeq = ++this._writeSeq;
    if (this.isNative) {
      if (Date.now() - this._lastRollingBackupAt >= ROLLING_BACKUP_INTERVAL_MS) {
        this.db.checkpoint('PASSIVE');
        this._maybeWriteRollingBackupAsync();
      }
      return;
    }
    const data = Buffer.from(this.db.export());
    writeFileAtomicSync(this.filePath, data, '.tmp');
    this._maybeWriteRollingBackupAsync(data);
  }

  saveAsync() {
    if (this._saveTimer) {
      clearTimeout(this._saveTimer);
      this._saveTimer = null;
    }
    if (!this.filePath) return Promise.resolve();
    const seq = ++this._writeSeq;
    if (this.isNative) {
      this._asyncSaveQueue = this._asyncSaveQueue
        .catch(() => {})
        .then(async () => {
          if (this._saveSeq > seq) return;
          this._saveSeq = Math.max(this._saveSeq, seq);
          if (Date.now() - this._lastRollingBackupAt >= ROLLING_BACKUP_INTERVAL_MS) {
            this.db.checkpoint('PASSIVE');
            this._maybeWriteRollingBackupAsync();
          }
        });
      return this._asyncSaveQueue;
    }
    const data = Buffer.from(this.db.export());
    const filePath = this.filePath;
    this._asyncSaveQueue = this._asyncSaveQueue
      .catch(() => {})
      .then(async () => {
        if (this._saveSeq > seq) return;
        const committed = await writeFileAtomicAsync(
          filePath,
          data,
          '.async.tmp',
          () => this._saveSeq <= seq,
        );
        if (!committed) return;
        this._saveSeq = Math.max(this._saveSeq, seq);
        this._maybeWriteRollingBackupAsync(data);
      });
    return this._asyncSaveQueue;
  }

  flush() {
    if (this._saveTimer) {
      this.save();
      return true;
    }
    return false;
  }

  close() {
    if (this._saveTimer) {
      clearTimeout(this._saveTimer);
      this._saveTimer = null;
    }
    try {
      this.db?.close?.();
    } catch {}
  }

  scheduleSave(delayMs = 300) {
    if (!this.filePath || this._saveTimer) return;
    this._saveTimer = setTimeout(() => {
      this._saveTimer = null;
      this.saveAsync().catch((err) => {
        console.warn('[DB] Falha ao salvar em background:', err.message);
      });
    }, Math.max(10, Number(delayMs) || 300));
    this._saveTimer.unref?.();
  }

  all(sql, params = []) {
    if (this.isNative) {
      return this.db.allRows(sql, params);
    }
    const stmt = this.db.prepare(sql);
    const rows = [];
    try {
      stmt.bind(params);
      while (stmt.step()) {
        rows.push(stmt.getAsObject());
      }
    } finally {
      stmt.free();
    }
    return rows;
  }

  get(sql, params = []) {
    const rows = this.all(sql, params);
    return rows[0] ?? null;
  }

  run(sql, params = []) {
    if (!this.isNative && this.filePath && !this.inTransaction) {
      return this.transaction(() => this.run(sql, params));
    }
    return this._execRun(sql, params);
  }

  runDeferred(sql, params = [], delayMs = 300) {
    const res = this._execRun(sql, params);
    if (this.filePath && !this.inTransaction) {
      this.scheduleSave(delayMs);
    }
    return res;
  }

  _execRun(sql, params = []) {
    if (this.isNative) {
      const res = this.db.execRun(sql, params);
      this._writeSeq += 1;
      if (/\bsettings\b/i.test(sql)) this._settingsCache = null;
      return res;
    }
    const stmt = this.db.prepare(sql);
    try { stmt.run(params); } finally { stmt.free(); }
    this._writeSeq += 1;
    if (/\bsettings\b/i.test(sql)) this._settingsCache = null;
    const lastIdRow = this.get('SELECT last_insert_rowid() AS id');
    const changesRow = this.get('SELECT changes() AS changes');
    return {
      lastInsertRowid: lastIdRow?.id ?? null,
      changes: changesRow?.changes ?? 0,
    };
  }

  transaction(work) {
    if (this.inTransaction) {
      const sp = `sp_${++this._savepointSeq}`;
      this.db.run(`SAVEPOINT ${sp}`);
      try {
        const result = work();
        this.db.run(`RELEASE SAVEPOINT ${sp}`);
        return result;
      } catch (err) {
        try {
          this.db.run(`ROLLBACK TO SAVEPOINT ${sp}`);
          this.db.run(`RELEASE SAVEPOINT ${sp}`);
        } catch {}
        throw err;
      }
    }

    this.db.run('BEGIN');
    this.inTransaction = true;
    let result;
    try {
      result = work();
      this.db.run('COMMIT');
    } catch (err) {
      try {
        this.db.run('ROLLBACK');
      } catch {}
      throw err;
    } finally {
      this.inTransaction = false;
    }
    try {
      this.save();
    } catch (err) {
      // No sql.js o arquivo anterior permanece intacto até a troca atômica.
      if (!this.isNative && this.filePath && fs.existsSync(this.filePath)) {
        try {
          const restored = new this.db.constructor(fs.readFileSync(this.filePath));
          restored.run('PRAGMA foreign_keys = ON');
          this.db.close();
          this.db = restored;
        } catch {}
      }
      throw err;
    }
    return result;
  }

  ensureColumns(tableName, columns) {
    const existing = new Set(this.all(`PRAGMA table_info(${tableName})`).map((c) => c.name));
    for (const [col, definition] of Object.entries(columns)) {
      if (!existing.has(col)) {
        this.db.run(`ALTER TABLE ${tableName} ADD COLUMN ${col} ${definition}`);
      }
    }
  }

  migrate() {
    this.db.run(`
      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS plans (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        duration_days INTEGER NOT NULL,
        price_cents INTEGER NOT NULL,
        allowed_start_time TEXT,
        allowed_end_time TEXT,
        weekly_limit INTEGER,
        online_available INTEGER NOT NULL DEFAULT 1,
        active INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
      );

      CREATE TABLE IF NOT EXISTS payment_methods (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        code TEXT UNIQUE NOT NULL,
        name TEXT NOT NULL,
        active INTEGER NOT NULL DEFAULT 1
      );

      CREATE TABLE IF NOT EXISTS staff (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        role TEXT NOT NULL DEFAULT 'Atendente',
        phone TEXT,
        active INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
      );

      CREATE TABLE IF NOT EXISTS modalities (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        description TEXT,
        active INTEGER NOT NULL DEFAULT 1
      );

      CREATE TABLE IF NOT EXISTS instructors (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        phone TEXT,
        specialty TEXT,
        active INTEGER NOT NULL DEFAULT 1
      );

      CREATE TABLE IF NOT EXISTS classes (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        modality_id INTEGER REFERENCES modalities(id),
        instructor_id INTEGER REFERENCES instructors(id),
        schedule TEXT NOT NULL,
        capacity INTEGER NOT NULL DEFAULT 20,
        active INTEGER NOT NULL DEFAULT 1
      );

      CREATE TABLE IF NOT EXISTS members (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        document TEXT,
        phone TEXT,
        email TEXT,
        birth_date TEXT,
        sex TEXT,
        manual_access INTEGER NOT NULL DEFAULT 0,
        access_role TEXT NOT NULL DEFAULT 'student',
        address TEXT,
        emergency_contact TEXT,
        notes TEXT,
        modality_id INTEGER REFERENCES modalities(id),
        plan_id INTEGER REFERENCES plans(id),
        status TEXT NOT NULL DEFAULT 'pending',
        valid_until TEXT,
        controlid_user_id INTEGER,
        face_registered INTEGER NOT NULL DEFAULT 0,
        last_sync_error TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
      );

      CREATE TABLE IF NOT EXISTS class_enrollments (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        class_id INTEGER NOT NULL REFERENCES classes(id),
        member_id INTEGER NOT NULL REFERENCES members(id),
        enrolled_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
        UNIQUE(class_id, member_id)
      );

      CREATE TABLE IF NOT EXISTS member_modalities (
        member_id INTEGER NOT NULL REFERENCES members(id),
        modality_id INTEGER NOT NULL REFERENCES modalities(id),
        PRIMARY KEY (member_id, modality_id)
      );

      CREATE TABLE IF NOT EXISTS plan_enrollments (
        member_id INTEGER PRIMARY KEY REFERENCES members(id),
        plan_id INTEGER REFERENCES plans(id),
        starts_on TEXT,
        ends_on TEXT
      );

      CREATE TABLE IF NOT EXISTS payments (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        member_id INTEGER NOT NULL REFERENCES members(id),
        plan_id INTEGER REFERENCES plans(id),
        amount_cents INTEGER NOT NULL,
        method TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'paid',
        staff_id INTEGER REFERENCES staff(id),
        external_id TEXT,
        notes TEXT,
        paid_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
      );

      CREATE TABLE IF NOT EXISTS products (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        category TEXT DEFAULT 'Geral',
        price_cents INTEGER NOT NULL,
        stock INTEGER NOT NULL DEFAULT 0,
        active INTEGER NOT NULL DEFAULT 1
      );

      CREATE TABLE IF NOT EXISTS membership_charges (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        member_id INTEGER NOT NULL REFERENCES members(id),
        due TEXT NOT NULL,
        amount INTEGER NOT NULL CHECK (amount > 0),
        payment_id INTEGER UNIQUE REFERENCES payments(id),
        UNIQUE (member_id, due)
      );

      CREATE TABLE IF NOT EXISTS whatsapp_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        member_id INTEGER REFERENCES members(id),
        phone TEXT NOT NULL,
        kind TEXT NOT NULL,
        ref_key TEXT,
        message TEXT NOT NULL,
        template_name TEXT,
        template_params TEXT,
        status TEXT NOT NULL DEFAULT 'queued',
        error TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
        sent_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_whatsapp_logs_member_kind ON whatsapp_logs(member_id, kind, created_at);

      CREATE TABLE IF NOT EXISTS payment_receipts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        member_id INTEGER REFERENCES members(id),
        plan_id INTEGER REFERENCES plans(id),
        sender_phone TEXT,
        source TEXT NOT NULL DEFAULT 'whatsapp',
        mime_type TEXT,
        amount_cents INTEGER,
        paid_date TEXT,
        payer_name TEXT,
        payer_document TEXT,
        recipient_name TEXT,
        recipient_key TEXT,
        transaction_id TEXT,
        confidence INTEGER DEFAULT 0,
        is_receipt INTEGER DEFAULT 1,
        raw_summary TEXT,
        image_data TEXT,
        status TEXT NOT NULL DEFAULT 'pending',
        reject_reason TEXT,
        payment_id INTEGER REFERENCES payments(id),
        created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
        processed_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_payment_receipts_status ON payment_receipts(status, id);
      CREATE INDEX IF NOT EXISTS idx_payment_receipts_tx ON payment_receipts(transaction_id);

      CREATE TABLE IF NOT EXISTS gateway_charges (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        provider TEXT NOT NULL,
        external_id TEXT NOT NULL,
        member_id INTEGER NOT NULL REFERENCES members(id),
        plan_id INTEGER REFERENCES plans(id),
        amount_cents INTEGER NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        qr_code TEXT,
        qr_base64 TEXT,
        payment_url TEXT,
        payment_id INTEGER REFERENCES payments(id),
        created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
        paid_at TEXT,
        UNIQUE (provider, external_id)
      );
      CREATE INDEX IF NOT EXISTS idx_gateway_charges_status ON gateway_charges(status, id);

      CREATE TABLE IF NOT EXISTS mp_subscriptions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        preapproval_id TEXT NOT NULL UNIQUE,
        external_ref TEXT NOT NULL,
        member_id INTEGER NOT NULL REFERENCES members(id),
        plan_id INTEGER REFERENCES plans(id),
        amount_cents INTEGER NOT NULL,
        frequency INTEGER NOT NULL DEFAULT 1,
        frequency_type TEXT NOT NULL DEFAULT 'months',
        payer_email TEXT,
        init_point TEXT,
        next_payment_date TEXT,
        status TEXT NOT NULL DEFAULT 'pending',
        created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
        updated_at TEXT,
        canceled_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_mp_subscriptions_member ON mp_subscriptions(member_id, status);

      CREATE TABLE IF NOT EXISTS point_orders (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        order_id TEXT NOT NULL UNIQUE,
        terminal_id TEXT NOT NULL,
        member_id INTEGER REFERENCES members(id),
        plan_id INTEGER REFERENCES plans(id),
        amount_cents INTEGER NOT NULL,
        payment_method TEXT NOT NULL DEFAULT 'credit',
        status TEXT NOT NULL DEFAULT 'pending',
        payment_id INTEGER REFERENCES payments(id),
        created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
        paid_at TEXT,
        order_kind TEXT NOT NULL DEFAULT 'membership',
        customer_name TEXT,
        sale_id INTEGER REFERENCES sales(id)
      );
      CREATE INDEX IF NOT EXISTS idx_point_orders_status ON point_orders(status, id);

      CREATE TABLE IF NOT EXISTS enrollment_cancellations (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        member_id INTEGER NOT NULL REFERENCES members(id),
        plan_id INTEGER REFERENCES plans(id),
        reason TEXT NOT NULL,
        notes TEXT,
        canceled_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
      );
      CREATE INDEX IF NOT EXISTS idx_cancellations_date ON enrollment_cancellations(canceled_at);

      CREATE TABLE IF NOT EXISTS retention_offers (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        member_id INTEGER NOT NULL REFERENCES members(id),
        membership_charge_id INTEGER,
        percent INTEGER NOT NULL,
        original_cents INTEGER NOT NULL,
        discounted_cents INTEGER NOT NULL,
        accepted_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
      );
      CREATE INDEX IF NOT EXISTS idx_retention_offers_member ON retention_offers(member_id, accepted_at);

      CREATE TABLE IF NOT EXISTS sales (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        product_id INTEGER NOT NULL REFERENCES products(id),
        member_id INTEGER REFERENCES members(id),
        quantity INTEGER NOT NULL DEFAULT 1,
        total_cents INTEGER NOT NULL,
        method TEXT NOT NULL,
        staff_id INTEGER REFERENCES staff(id),
        sold_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
      );

      CREATE TABLE IF NOT EXISTS cash_sessions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        staff_id INTEGER REFERENCES staff(id),
        staff_name TEXT,
        opening_cents INTEGER NOT NULL DEFAULT 0,
        closing_cents INTEGER,
        expected_cents INTEGER,
        status TEXT NOT NULL DEFAULT 'open',
        notes TEXT,
        opened_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
        closed_at TEXT
      );

      CREATE TABLE IF NOT EXISTS cash_movements (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id INTEGER NOT NULL REFERENCES cash_sessions(id),
        type TEXT NOT NULL, -- in | out | sale | payment
        amount_cents INTEGER NOT NULL,
        method TEXT NOT NULL DEFAULT 'cash',
        description TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
      );

      CREATE TABLE IF NOT EXISTS access_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        controlid_log_id INTEGER UNIQUE,
        controlid_user_id INTEGER,
        member_id INTEGER REFERENCES members(id),
        member_name TEXT,
        event_code INTEGER,
        event_label TEXT NOT NULL,
        occurred_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS workout_templates (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        title TEXT NOT NULL,
        goal TEXT,
        notes TEXT,
        exercises TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS workouts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        member_id INTEGER NOT NULL REFERENCES members(id),
        template_id INTEGER REFERENCES workout_templates(id) ON DELETE SET NULL,
        title TEXT NOT NULL,
        goal TEXT,
        instructor_id INTEGER REFERENCES instructors(id),
        notes TEXT,
        active INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
      );

      CREATE TABLE IF NOT EXISTS exercise_catalog (
        key TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        muscle_group TEXT NOT NULL,
        equipment TEXT NOT NULL,
        tips TEXT NOT NULL DEFAULT '',
        uses_equipment INTEGER NOT NULL CHECK (uses_equipment IN (0, 1)),
        video_file TEXT
      );

      CREATE TABLE IF NOT EXISTS workout_exercises (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        workout_id INTEGER NOT NULL REFERENCES workouts(id) ON DELETE CASCADE,
        exercise_key TEXT NOT NULL,
        exercise_name TEXT NOT NULL,
        muscle_group TEXT,
        sets INTEGER NOT NULL DEFAULT 3,
        reps TEXT NOT NULL DEFAULT '12',
        rest_seconds INTEGER NOT NULL DEFAULT 60,
        load_kg TEXT,
        notes TEXT,
        sort_order INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS student_fitness_preferences (
        member_id INTEGER PRIMARY KEY REFERENCES members(id) ON DELETE CASCADE,
        weekly_goal INTEGER NOT NULL DEFAULT 3 CHECK (weekly_goal BETWEEN 1 AND 7),
        ranking_alias TEXT
      );

      CREATE TABLE IF NOT EXISTS student_workout_completions (
        member_id INTEGER NOT NULL REFERENCES members(id) ON DELETE CASCADE,
        workout_id INTEGER NOT NULL,
        completed_on TEXT NOT NULL,
        PRIMARY KEY (member_id, workout_id, completed_on)
      );

      CREATE TABLE IF NOT EXISTS member_credit_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        member_id INTEGER NOT NULL REFERENCES members(id),
        delta_cents INTEGER NOT NULL,
        balance_after_cents INTEGER NOT NULL,
        reason TEXT,
        payment_id INTEGER REFERENCES payments(id),
        created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
      );

      CREATE TABLE IF NOT EXISTS partner_checkins (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        provider TEXT NOT NULL,
        member_id INTEGER REFERENCES members(id) ON DELETE SET NULL,
        identifier TEXT NOT NULL,
        checkin_date TEXT NOT NULL DEFAULT (date('now', 'localtime')),
        source TEXT NOT NULL DEFAULT 'manual',
        status TEXT NOT NULL DEFAULT 'validated',
        external_id TEXT,
        raw_payload TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
      );

      CREATE TABLE IF NOT EXISTS whatsapp_chats (
        phone TEXT PRIMARY KEY,
        contact_name TEXT,
        member_id INTEGER REFERENCES members(id) ON DELETE SET NULL,
        bot_paused INTEGER NOT NULL DEFAULT 0,
        bot_paused_until INTEGER,
        needs_human INTEGER NOT NULL DEFAULT 0,
        handoff_summary TEXT,
        internal_note TEXT,
        opt_out INTEGER NOT NULL DEFAULT 0,
        unread_count INTEGER NOT NULL DEFAULT 0,
        last_message TEXT,
        last_message_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
      );

      CREATE TABLE IF NOT EXISTS whatsapp_chat_messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        phone TEXT NOT NULL,
        direction TEXT NOT NULL,
        sender_type TEXT NOT NULL,
        body TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
      );
      CREATE INDEX IF NOT EXISTS idx_wa_chat_msgs_phone ON whatsapp_chat_messages(phone, id);

      CREATE TABLE IF NOT EXISTS turnstiles (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        driver TEXT NOT NULL DEFAULT 'toletus',
        ip TEXT NOT NULL,
        port INTEGER NOT NULL DEFAULT 7878,
        release_seconds INTEGER NOT NULL DEFAULT 5,
        default_direction TEXT NOT NULL DEFAULT 'entry',
        free_side TEXT NOT NULL DEFAULT 'none',
        active INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
      );

      CREATE TABLE IF NOT EXISTS readers (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        brand TEXT NOT NULL DEFAULT 'controlid',
        ip TEXT NOT NULL,
        port INTEGER NOT NULL DEFAULT 80,
        username TEXT NOT NULL DEFAULT 'admin',
        password TEXT NOT NULL DEFAULT 'admin',
        action_mode TEXT NOT NULL DEFAULT 'sec_box',
        secbox_id INTEGER NOT NULL DEFAULT 65793,
        group_id INTEGER NOT NULL DEFAULT 1,
        direction TEXT NOT NULL DEFAULT 'entry',
        max_distance_cm INTEGER NOT NULL DEFAULT 100,
        turnstile_id INTEGER REFERENCES turnstiles(id) ON DELETE SET NULL,
        active INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
      );

      CREATE TABLE IF NOT EXISTS expenses (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        description TEXT NOT NULL,
        category TEXT NOT NULL DEFAULT 'geral',
        amount_cents INTEGER NOT NULL,
        due_date TEXT NOT NULL,
        paid_at TEXT,
        payment_method TEXT,
        status TEXT NOT NULL DEFAULT 'pending',
        notes TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
      );

      CREATE TABLE IF NOT EXISTS commissions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        staff_id INTEGER,
        staff_name TEXT NOT NULL,
        source_type TEXT NOT NULL,
        source_id INTEGER,
        description TEXT,
        amount_cents INTEGER NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        paid_at TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
      );

      CREATE TABLE IF NOT EXISTS body_assessments (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        member_id INTEGER NOT NULL,
        assessed_at TEXT NOT NULL DEFAULT (date('now','localtime')),
        weight_kg REAL,
        height_cm REAL,
        body_fat_pct REAL,
        muscle_mass_kg REAL,
        chest_cm REAL,
        waist_cm REAL,
        hip_cm REAL,
        arm_cm REAL,
        thigh_cm REAL,
        notes TEXT,
        assessed_by TEXT
      );

      CREATE TABLE IF NOT EXISTS class_bookings (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        class_id INTEGER NOT NULL,
        member_id INTEGER NOT NULL,
        booking_date TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'confirmed',
        created_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
      );

      CREATE TABLE IF NOT EXISTS audit_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        actor_user TEXT,
        actor_role TEXT,
        action TEXT NOT NULL,
        entity TEXT,
        entity_id TEXT,
        details TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
      );

      CREATE TABLE IF NOT EXISTS app_users (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        username TEXT NOT NULL UNIQUE,
        password_hash TEXT NOT NULL,
        role TEXT NOT NULL DEFAULT 'reception',
        staff_id INTEGER,
        active INTEGER NOT NULL DEFAULT 1,
        token_version INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
      );

      CREATE INDEX IF NOT EXISTS idx_members_controlid ON members(controlid_user_id);
      CREATE INDEX IF NOT EXISTS idx_members_document ON members(document);
      CREATE INDEX IF NOT EXISTS idx_members_status ON members(status);
      CREATE INDEX IF NOT EXISTS idx_members_status_valid ON members(status, valid_until);
      CREATE INDEX IF NOT EXISTS idx_access_logs_member ON access_logs(member_id);
      CREATE INDEX IF NOT EXISTS idx_access_logs_occurred_at ON access_logs(occurred_at);
      CREATE INDEX IF NOT EXISTS idx_access_logs_member_event_time ON access_logs(member_id, event_code, occurred_at);
      CREATE INDEX IF NOT EXISTS idx_payments_member ON payments(member_id);
      CREATE INDEX IF NOT EXISTS idx_payments_paid_at ON payments(paid_at);
      CREATE INDEX IF NOT EXISTS idx_workouts_member ON workouts(member_id);
      CREATE INDEX IF NOT EXISTS idx_workout_exercises_workout ON workout_exercises(workout_id);
      CREATE INDEX IF NOT EXISTS idx_partner_checkins_member_date ON partner_checkins(member_id, checkin_date);
      CREATE INDEX IF NOT EXISTS idx_partner_checkins_provider_date ON partner_checkins(provider, checkin_date);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_payments_external_id ON payments(external_id) WHERE external_id IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_expenses_due_date ON expenses(due_date);
      CREATE INDEX IF NOT EXISTS idx_commissions_staff ON commissions(staff_id);
      CREATE INDEX IF NOT EXISTS idx_body_assessments_member ON body_assessments(member_id);
      CREATE INDEX IF NOT EXISTS idx_class_bookings_class_date ON class_bookings(class_id, booking_date);
      CREATE INDEX IF NOT EXISTS idx_audit_logs_created_at ON audit_logs(created_at);

      CREATE TABLE IF NOT EXISTS member_debts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        member_id INTEGER NOT NULL REFERENCES members(id),
        origin_payment_id INTEGER REFERENCES payments(id),
        plan_id INTEGER REFERENCES plans(id),
        amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
        paid_cents INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'open',
        due_date TEXT,
        notes TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
        paid_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_member_debts_member_status ON member_debts(member_id, status);
      CREATE INDEX IF NOT EXISTS idx_member_debts_status_member ON member_debts(status, member_id);
      CREATE INDEX IF NOT EXISTS idx_sales_sold_at ON sales(sold_at);

      CREATE TABLE IF NOT EXISTS partner_access_requests (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        member_id INTEGER NOT NULL REFERENCES members(id),
        provider TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        request_date TEXT NOT NULL DEFAULT (date('now', 'localtime')),
        created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
        resolved_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_partner_access_req_date_status ON partner_access_requests(request_date, status, member_id);
      CREATE INDEX IF NOT EXISTS idx_membership_charges_payment_due ON membership_charges(payment_id, due);
      CREATE INDEX IF NOT EXISTS idx_members_role_status ON members(access_role, status);
      CREATE INDEX IF NOT EXISTS idx_class_enrollments_member ON class_enrollments(member_id);

      CREATE TABLE IF NOT EXISTS member_freezes (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        member_id INTEGER NOT NULL REFERENCES members(id),
        started_at TEXT NOT NULL,
        planned_until TEXT,
        unfrozen_at TEXT,
        extended_days INTEGER NOT NULL DEFAULT 0,
        reason TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
      );
      CREATE INDEX IF NOT EXISTS idx_member_freezes_member_started ON member_freezes(member_id, started_at);
      CREATE INDEX IF NOT EXISTS idx_whatsapp_logs_status_created ON whatsapp_logs(status, created_at);
      CREATE INDEX IF NOT EXISTS idx_class_bookings_member ON class_bookings(member_id);

      CREATE TABLE IF NOT EXISTS error_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        source TEXT NOT NULL DEFAULT 'api',
        category TEXT NOT NULL DEFAULT 'sistema',
        method TEXT,
        path TEXT,
        status_code INTEGER,
        actor TEXT,
        message TEXT NOT NULL,
        explanation TEXT,
        context_json TEXT,
        stack TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
      );
      CREATE INDEX IF NOT EXISTS idx_error_logs_category_created ON error_logs(category, created_at);
      CREATE TABLE IF NOT EXISTS used_single_use_tokens (
        token_hash TEXT PRIMARY KEY,
        purpose TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        used_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
      );
      CREATE INDEX IF NOT EXISTS idx_cash_movements_session ON cash_movements(session_id);
      CREATE INDEX IF NOT EXISTS idx_plan_enrollments_ends_on ON plan_enrollments(ends_on);
      CREATE INDEX IF NOT EXISTS idx_payment_receipts_member ON payment_receipts(member_id);
      CREATE INDEX IF NOT EXISTS idx_gateway_charges_member ON gateway_charges(member_id);
      CREATE INDEX IF NOT EXISTS idx_members_email ON members(email);
    `);

    this.ensureColumns('classes', {
      allow_new_enrollments: 'INTEGER NOT NULL DEFAULT 1',
      online_enrollment_mode: "TEXT NOT NULL DEFAULT 'auto'",
    });
    this.db.run(`
      CREATE TABLE IF NOT EXISTS online_enrollment_requests (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        phone TEXT NOT NULL,
        document TEXT,
        birth_date TEXT,
        modality_id INTEGER REFERENCES modalities(id),
        modality_name TEXT,
        class_id INTEGER REFERENCES classes(id),
        plan_id INTEGER REFERENCES plans(id),
        child_age TEXT,
        preferred_schedule TEXT,
        notes TEXT,
        source TEXT NOT NULL DEFAULT 'site',
        status TEXT NOT NULL DEFAULT 'pending',
        member_id INTEGER REFERENCES members(id),
        created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
      );
    `);

    const classRulesApplied = this.get("SELECT value FROM settings WHERE key = 'class_rules_v1_applied'")?.value;
    if (!classRulesApplied) {
      this.db.run(`
        UPDATE classes
        SET allow_new_enrollments = 0
        WHERE lower(name) LIKE '%pilates%'
          AND (schedule LIKE '%18%' OR lower(name) LIKE '%18%')
      `);
      this.db.run(`
        UPDATE classes
        SET capacity = 15
        WHERE lower(name) LIKE '%hidro%'
          AND capacity > 15
      `);
      this.db.run(`
        UPDATE classes
        SET capacity = 6
        WHERE lower(name) LIKE '%nata%'
          AND lower(name) LIKE '%adult%'
          AND capacity > 6
      `);
      this.db.run(`
        UPDATE classes
        SET online_enrollment_mode = 'reception_only'
        WHERE (lower(name) LIKE '%nata%' OR lower(name) LIKE '%baby%')
          AND (lower(name) LIKE '%infantil%' OR lower(name) LIKE '%baby%' OR lower(name) LIKE '%crian%')
      `);
      this.db.run("INSERT OR REPLACE INTO settings (key, value) VALUES ('class_rules_v1_applied', '1')");
    }

    this.ensureColumns('plans', {
      allowed_start_time: 'TEXT',
      allowed_end_time: 'TEXT',
      weekly_limit: 'INTEGER',
      online_available: 'INTEGER NOT NULL DEFAULT 1',
    });
    this.ensureColumns('app_users', {
      token_version: 'INTEGER NOT NULL DEFAULT 1',
    });
    this.ensureColumns('members', {
      birth_date: 'TEXT',
      sex: 'TEXT',
      manual_access: 'INTEGER NOT NULL DEFAULT 0',
      access_role: "TEXT NOT NULL DEFAULT 'student'",
      address: 'TEXT',
      emergency_contact: 'TEXT',
      notes: 'TEXT',
      modality_id: 'INTEGER',
      profile_photo: 'TEXT',
      portal_password_hash: 'TEXT',
      portal_access_code: 'TEXT',
      portal_invite_hash: 'TEXT',
      portal_invite_expires_at: 'INTEGER',
      portal_invite_attempts: 'INTEGER NOT NULL DEFAULT 0',
      portal_token_version: 'INTEGER NOT NULL DEFAULT 1',
      credit_cents: 'INTEGER NOT NULL DEFAULT 0',
      cancel_effective_on: 'TEXT',
      partner_provider: 'TEXT',
      wellhub_id: 'TEXT',
      frozen_until: 'TEXT',
      frozen_started_at: 'TEXT',
      frozen_reason: 'TEXT',
      parq_signed_at: 'TEXT',
      contract_signed_at: 'TEXT',
      contract_signature: 'TEXT',
      is_visitor: 'INTEGER NOT NULL DEFAULT 0',
      visitor_expires_at: 'TEXT',
      whatsapp_opt_out: 'INTEGER NOT NULL DEFAULT 0',
      guardian_name: 'TEXT',
      guardian_cpf: 'TEXT',
      guardian_phone: 'TEXT',
      guardian_relationship: 'TEXT',
      referral_code: 'TEXT',
      referred_by_member_id: 'INTEGER',
      parq_risk_flag: 'INTEGER NOT NULL DEFAULT 0',
      parq_answers_json: 'TEXT',
      discount_percent: 'INTEGER NOT NULL DEFAULT 0',
      discount_label: 'TEXT',
      profile_photo_updated_at: 'TEXT',
    });
    this.ensureColumns('body_assessments', {
      abdomen_cm: 'REAL',
      calf_cm: 'REAL',
      arm_right_cm: 'REAL',
      arm_left_cm: 'REAL',
      thigh_right_cm: 'REAL',
      thigh_left_cm: 'REAL',
      bmi: 'REAL',
      lean_mass_kg: 'REAL',
      fat_mass_kg: 'REAL',
    });
    this.ensureColumns('online_enrollment_requests', {
      guardian_name: 'TEXT',
      guardian_cpf: 'TEXT',
      guardian_phone: 'TEXT',
      guardian_relationship: 'TEXT',
      referral_code: 'TEXT',
      referred_by_member_id: 'INTEGER',
      parq_risk_flag: 'INTEGER NOT NULL DEFAULT 0',
      parq_answers_json: 'TEXT',
      discount_percent: 'INTEGER NOT NULL DEFAULT 0',
      discount_label: 'TEXT',
      profile_photo_updated_at: 'TEXT',
    });
    this.ensureColumns('body_assessments', {
      abdomen_cm: 'REAL',
      calf_cm: 'REAL',
      arm_right_cm: 'REAL',
      arm_left_cm: 'REAL',
      thigh_right_cm: 'REAL',
      thigh_left_cm: 'REAL',
      bmi: 'REAL',
      lean_mass_kg: 'REAL',
      fat_mass_kg: 'REAL',
    });
    this.ensureColumns('payments', {
      staff_id: 'INTEGER',
      enrollment_ends_on: 'TEXT',
    });
    this.ensureColumns('whatsapp_logs', {
      template_name: 'TEXT',
      template_params: 'TEXT',
    });
    this.ensureColumns('gateway_charges', {
      membership_charge_id: 'INTEGER REFERENCES membership_charges(id)',
      checkout_ref: 'TEXT',
      batch_items_json: 'TEXT',
    });
    this.ensureColumns('point_orders', {
      membership_charge_id: 'INTEGER REFERENCES membership_charges(id)',
      provider: "TEXT NOT NULL DEFAULT 'mercadopago'",
      batch_items_json: 'TEXT',
      order_kind: "TEXT NOT NULL DEFAULT 'membership'",
      customer_name: 'TEXT',
      sale_id: 'INTEGER REFERENCES sales(id)',
      lower_mode: 'TEXT',
      debt_due_date: 'TEXT',
    });
    const pointOrdersMemberCol = this.all('PRAGMA table_info(point_orders)').find((c) => c.name === 'member_id');
    if (pointOrdersMemberCol?.notnull) {
      this.db.run('PRAGMA foreign_keys = OFF');
      try {
        this.transaction(() => {
          this.db.run(`
            CREATE TABLE point_orders_v2 (
              id INTEGER PRIMARY KEY AUTOINCREMENT,
              order_id TEXT NOT NULL UNIQUE,
              terminal_id TEXT NOT NULL,
              member_id INTEGER REFERENCES members(id),
              plan_id INTEGER REFERENCES plans(id),
              amount_cents INTEGER NOT NULL,
              payment_method TEXT NOT NULL DEFAULT 'credit',
              status TEXT NOT NULL DEFAULT 'pending',
              payment_id INTEGER REFERENCES payments(id),
              created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
              paid_at TEXT,
              membership_charge_id INTEGER REFERENCES membership_charges(id),
              provider TEXT NOT NULL DEFAULT 'mercadopago',
              batch_items_json TEXT,
              order_kind TEXT NOT NULL DEFAULT 'membership',
              customer_name TEXT,
              sale_id INTEGER REFERENCES sales(id)
            );
            INSERT INTO point_orders_v2 (
              id, order_id, terminal_id, member_id, plan_id, amount_cents, payment_method, status,
              payment_id, created_at, paid_at, membership_charge_id, provider, batch_items_json,
              order_kind, customer_name, sale_id
            )
            SELECT
              id, order_id, terminal_id, member_id, plan_id, amount_cents, payment_method, status,
              payment_id, created_at, paid_at, membership_charge_id, provider, batch_items_json,
              COALESCE(order_kind, 'membership'), customer_name, sale_id
            FROM point_orders;
            DROP TABLE point_orders;
            ALTER TABLE point_orders_v2 RENAME TO point_orders;
            CREATE INDEX IF NOT EXISTS idx_point_orders_status ON point_orders(status, id);
          `);
        });
      } finally {
        this.db.run('PRAGMA foreign_keys = ON');
      }
    }
    this.ensureColumns('sales', {
      customer_name: 'TEXT',
      notes: 'TEXT',
    });
    this.ensureColumns('access_logs', {
      edge_event_id: 'TEXT',
      edge_synced: 'INTEGER NOT NULL DEFAULT 0',
    });
    this.ensureColumns('membership_charges', {
      source: "TEXT NOT NULL DEFAULT 'auto'",
    });
    this.ensureColumns('whatsapp_chats', {
      bot_paused_until: 'INTEGER',
      handoff_summary: 'TEXT',
      internal_note: 'TEXT',
      opt_out: 'INTEGER NOT NULL DEFAULT 0',
    });
    this.ensureColumns('whatsapp_chat_messages', {
      media_type: 'TEXT',
      media_url: 'TEXT',
    });
    this.ensureColumns('readers', {
      max_distance_cm: 'INTEGER NOT NULL DEFAULT 100',
    });
    this.ensureColumns('workouts', {
      template_id: 'INTEGER',
    });
    this.db.run('CREATE UNIQUE INDEX IF NOT EXISTS idx_access_logs_edge_event_id ON access_logs(edge_event_id)');
    this.db.run(`
      CREATE TABLE IF NOT EXISTS edge_outbox (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        op_id TEXT NOT NULL UNIQUE,
        method TEXT NOT NULL,
        path TEXT NOT NULL,
        body_json TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
        synced_at TEXT,
        attempts INTEGER NOT NULL DEFAULT 0,
        last_error TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_edge_outbox_pending ON edge_outbox(synced_at, id);
      CREATE TABLE IF NOT EXISTS edge_applied_ops (
        op_id TEXT PRIMARY KEY,
        method TEXT NOT NULL,
        path TEXT NOT NULL,
        status_code INTEGER NOT NULL DEFAULT 200,
        applied_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
      );
      CREATE TABLE IF NOT EXISTS push_subscriptions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        role TEXT NOT NULL DEFAULT 'student',
        subject_id INTEGER NOT NULL,
        endpoint TEXT NOT NULL UNIQUE,
        p256dh TEXT NOT NULL,
        auth TEXT NOT NULL,
        user_agent TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
      );
      CREATE INDEX IF NOT EXISTS idx_push_subs_subject ON push_subscriptions(role, subject_id);
      CREATE INDEX IF NOT EXISTS idx_access_logs_event_occurred ON access_logs(event_code, occurred_at);
      CREATE INDEX IF NOT EXISTS idx_members_phone ON members(phone);
      CREATE INDEX IF NOT EXISTS idx_payments_status_paid_at ON payments(status, paid_at);
      CREATE INDEX IF NOT EXISTS idx_membership_charges_member_payment_due ON membership_charges(member_id, payment_id, due);
      CREATE INDEX IF NOT EXISTS idx_student_workout_completions_member_date ON student_workout_completions(member_id, completed_on);
      CREATE INDEX IF NOT EXISTS idx_gateway_charges_checkout_ref ON gateway_charges(checkout_ref);
      CREATE INDEX IF NOT EXISTS idx_gateway_charges_membership_charge ON gateway_charges(membership_charge_id);
      CREATE INDEX IF NOT EXISTS idx_mp_subscriptions_external_ref ON mp_subscriptions(external_ref);
      CREATE INDEX IF NOT EXISTS idx_whatsapp_logs_status_id ON whatsapp_logs(status, id);
      CREATE INDEX IF NOT EXISTS idx_whatsapp_logs_status_sent_at ON whatsapp_logs(status, sent_at);
      CREATE INDEX IF NOT EXISTS idx_whatsapp_logs_phone_ref ON whatsapp_logs(phone, ref_key);

      CREATE TABLE IF NOT EXISTS exercise_load_history (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        member_id INTEGER NOT NULL REFERENCES members(id) ON DELETE CASCADE,
        workout_id INTEGER,
        workout_exercise_id INTEGER,
        exercise_key TEXT NOT NULL,
        exercise_name TEXT,
        weight_kg REAL,
        raw_load TEXT,
        reps TEXT,
        recorded_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
      );
      CREATE INDEX IF NOT EXISTS idx_load_history_member_ex ON exercise_load_history(member_id, exercise_key, recorded_at);

      CREATE TABLE IF NOT EXISTS workout_requests (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        member_id INTEGER NOT NULL REFERENCES members(id) ON DELETE CASCADE,
        workout_id INTEGER,
        reason TEXT NOT NULL DEFAULT 'trocar_ficha',
        notes TEXT,
        status TEXT NOT NULL DEFAULT 'pending',
        resolved_by TEXT,
        resolved_notes TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
        resolved_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_workout_requests_status_member ON workout_requests(status, member_id);

      CREATE TABLE IF NOT EXISTS satisfaction_surveys (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        member_id INTEGER REFERENCES members(id) ON DELETE SET NULL,
        rating INTEGER NOT NULL CHECK (rating BETWEEN 1 AND 5),
        comment TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
      );
      CREATE INDEX IF NOT EXISTS idx_satisfaction_surveys_member ON satisfaction_surveys(member_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_satisfaction_surveys_created ON satisfaction_surveys(created_at);

      CREATE TABLE IF NOT EXISTS member_referrals (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        referrer_member_id INTEGER NOT NULL REFERENCES members(id) ON DELETE CASCADE,
        referred_member_id INTEGER REFERENCES members(id) ON DELETE SET NULL,
        referral_code TEXT NOT NULL,
        referred_name TEXT,
        referred_phone TEXT,
        status TEXT NOT NULL DEFAULT 'pending',
        reward_note TEXT,
        converted_at TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
      );
      CREATE INDEX IF NOT EXISTS idx_member_referrals_referrer ON member_referrals(referrer_member_id, status);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_members_referral_code ON members(referral_code);
      UPDATE members
      SET controlid_user_id = NULL,
          face_registered = 0,
          last_sync_error = 'Vínculo facial desvinculado por colisão de ID com outro aluno; recadastrar FaceID.'
      WHERE controlid_user_id IS NOT NULL
        AND id NOT IN (
          SELECT MIN(id) FROM members WHERE controlid_user_id IS NOT NULL GROUP BY controlid_user_id
        );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_members_controlid_user_id_unique
        ON members(controlid_user_id) WHERE controlid_user_id IS NOT NULL;
    `);

    // Mantém os importadores e chamadas legadas de plano em compatibilidade.
    this.db.run(`
      INSERT OR IGNORE INTO plan_enrollments (member_id, plan_id, ends_on)
      SELECT id, plan_id, valid_until FROM members WHERE plan_id IS NOT NULL OR valid_until IS NOT NULL;
      CREATE TRIGGER IF NOT EXISTS members_plan_insert AFTER INSERT ON members
      WHEN NEW.plan_id IS NOT NULL OR NEW.valid_until IS NOT NULL
      BEGIN
        INSERT INTO plan_enrollments (member_id, plan_id, ends_on)
        VALUES (NEW.id, NEW.plan_id, NEW.valid_until);
      END;
      CREATE TRIGGER IF NOT EXISTS members_plan_update AFTER UPDATE OF plan_id, valid_until ON members
      WHEN NEW.plan_id IS NOT OLD.plan_id OR NEW.valid_until IS NOT OLD.valid_until
      BEGIN
        INSERT INTO plan_enrollments (member_id, plan_id, ends_on)
        VALUES (NEW.id, NEW.plan_id, NEW.valid_until)
        ON CONFLICT (member_id) DO UPDATE SET plan_id = NEW.plan_id, ends_on = NEW.valid_until, starts_on = NULL;
      END;
      CREATE TRIGGER IF NOT EXISTS members_plan_delete AFTER DELETE ON members
      BEGIN
        DELETE FROM plan_enrollments WHERE member_id = OLD.id;
      END;
    `);

    this.db.run(`INSERT OR IGNORE INTO member_modalities (member_id, modality_id)
      SELECT m.id, mo.id FROM members m JOIN modalities mo ON mo.id = m.modality_id
      UNION SELECT ce.member_id, c.modality_id FROM class_enrollments ce
        JOIN members m ON m.id = ce.member_id JOIN classes c ON c.id = ce.class_id
        JOIN modalities mo ON mo.id = c.modality_id`);

    migrateMemberProfilePhotosToDisk(this);
    this.save();
  }

  seedDefaults() {
    const defaults = {
      gym_name: 'Academia Oxigênio',
      gym_phone: '',
      controlid_ip: process.env.CONTROLID_IP || '192.168.0.129',
      controlid_port: process.env.CONTROLID_PORT || '81',
      controlid_user: process.env.CONTROLID_USER || 'admin',
      controlid_password: process.env.CONTROLID_PASSWORD || 'admin',
      controlid_action_mode: process.env.CONTROLID_ACTION_MODE || 'sec_box',
      controlid_secbox_id: process.env.CONTROLID_SECBOX_ID || '65793',
      controlid_group_id: process.env.CONTROLID_GROUP_ID || '1',
      controlid_mock_mode: process.env.CONTROLID_MOCK_MODE || 'false',
      toletus_ip: process.env.TOLETUS_IP || '192.168.100.242',
      toletus_port: process.env.TOLETUS_PORT || '7878',
      toletus_enabled: process.env.TOLETUS_ENABLED || 'true',
      turnstile_release_seconds: '5',
      turnstile_direction: 'entry',
      turnstile_free_side: 'none',
      tolerance_days: process.env.TOLERANCE_DAYS || '3',
      whatsapp_enabled: '0',
      whatsapp_notify_payment: '1',
      whatsapp_notify_due: '1',
      whatsapp_due_days_before: '1',
      whatsapp_notify_inactive: '1',
      whatsapp_inactive_days: '10',
      whatsapp_notify_welcome: '1',
      whatsapp_notify_workout_review: '1',
      whatsapp_notify_winback: '1',
      whatsapp_notify_class_reminder: '1',
      whatsapp_notify_waitlist: '1',
      whatsapp_daily_limit: '0',
      whatsapp_min_delay_sec: '15',
      whatsapp_window_start: '08:00',
      whatsapp_window_end: '22:00',
      whatsapp_tpl_payment:
        '{saudacao} {primeiro_nome}! Pagamento de {valor} ({plano}) confirmado na {academia}. Acesso liberado até {vencimento}. Bom treino!',
      whatsapp_tpl_due:
        '{saudacao} {primeiro_nome}! Passando para lembrar que seu plano {plano} na {academia} vence em {vencimento}. Qualquer dúvida estamos à disposição!',
      whatsapp_tpl_inactive:
        '{saudacao} {primeiro_nome}! Sentimos sua falta na {academia} — já faz {dias_sem_vir} dias desde seu último treino. Bora retomar o ritmo hoje?',
      gemini_api_key: process.env.GEMINI_API_KEY || '',
      gemini_model: 'gemini-3.8-flash',
      gemini_transcribe_model: 'gemini-3.5-transcribe',
      pix_recipient_name: '',
      pix_recipient_key: '',
      whatsapp_receipt_enabled: '1',
      whatsapp_receipt_auto_approve: '0',
      whatsapp_provider: 'baileys',
      whatsapp_meta_phone_number_id: '',
      whatsapp_meta_access_token: '',
      whatsapp_meta_verify_token: '',
      whatsapp_meta_app_secret: '',
      whatsapp_meta_api_version: 'v21.0',
      mp_access_token: process.env.MP_ACCESS_TOKEN || '',
      mp_public_key: process.env.MP_PUBLIC_KEY || '',
      mp_point_access_token: process.env.MP_POINT_ACCESS_TOKEN || '',
      mp_point_terminal_id: process.env.MP_POINT_TERMINAL_ID || '',
      mp_point_terminals_json: '[]',
      fee_point_debit_pct: '0.74',
      fee_point_credit_pct: '0.74',
      fee_point_pix_pct: '0',
      fee_online_pix_pct: '0.99',
      fee_online_credit_pct: '4.98',
      fee_checkout_pix_pct: '0.99',
      fee_checkout_credit_pct: '4.98',
      fee_checkout_debit_pct: '3.99',
      fee_subscription_credit_pct: '4.98',
      wellhub_enabled: '1',
      wellhub_require_checkin: '1',
      wellhub_api_key: '',
      wellhub_gym_id: '',
      wellhub_webhook_secret: '',
      totalpass_enabled: '1',
      totalpass_require_checkin: '1',
      totalpass_api_token: '',
      totalpass_gym_id: '',
      totalpass_webhook_secret: '',
      auth_enabled: '0',
      auth_username: 'admin',
      auth_password_hash: '',
      auth_session_secret: '',
      antipassback_minutes: '0',
      max_capacity: '0',
      auto_collection_enabled: '0',
      backup_last_at: '',
      workout_expiry_days: '45',
      referral_reward_note: 'Desconto/brinde na próxima renovação para indicação convertida',
    };

    for (const [key, value] of Object.entries(defaults)) {
      const existing = this.get('SELECT value FROM settings WHERE key = ?', [key]);
      if (!existing) {
        this.db.run('INSERT INTO settings (key, value) VALUES (?, ?)', [key, String(value)]);
      }
    }

    if (!this.get("SELECT value FROM settings WHERE key = 'partner_daily_control_v1'")) {
      this.db.run("INSERT OR REPLACE INTO settings (key, value) VALUES ('wellhub_require_checkin', '1')");
      this.db.run("INSERT OR REPLACE INTO settings (key, value) VALUES ('totalpass_require_checkin', '1')");
      this.db.run("INSERT OR REPLACE INTO settings (key, value) VALUES ('partner_daily_control_v1', '1')");
    }
    this.db.run(`UPDATE settings SET value = 'gemini-3.8-flash' WHERE key = 'gemini_model' AND value = 'gemini-2.5-flash'`);

    if ((this.get('SELECT COUNT(*) AS c FROM plans')?.c ?? 0) === 0) {
      this.db.run(
        'INSERT INTO plans (name, duration_days, price_cents) VALUES (?, ?, ?), (?, ?, ?), (?, ?, ?)',
        ['Diária', 1, 2500, 'Mensal', 30, 12000, 'Trimestral', 90, 32000],
      );
    }

    if ((this.get('SELECT COUNT(*) AS c FROM payment_methods')?.c ?? 0) === 0) {
      this.db.run(
        'INSERT INTO payment_methods (code, name) VALUES (?, ?), (?, ?), (?, ?), (?, ?)',
        ['pix', 'Pix', 'cash', 'Dinheiro', 'credit', 'Cartão de Crédito', 'debit', 'Cartão de Débito'],
      );
    }

    if ((this.get('SELECT COUNT(*) AS c FROM staff')?.c ?? 0) === 0) {
      this.db.run('INSERT INTO staff (name, role) VALUES (?, ?)', ['Recepção Padrão', 'Atendente']);
    }

    if ((this.get('SELECT COUNT(*) AS c FROM modalities')?.c ?? 0) === 0) {
      this.db.run(
        'INSERT INTO modalities (name, description) VALUES (?, ?), (?, ?), (?, ?)',
        ['Musculação', 'Treino livre de musculação', 'Funcional', 'Treino funcional em grupo', 'Spinning', 'Aulas de bike indoor'],
      );
    }

    const s = this.getSettings();
    if ((this.get('SELECT COUNT(*) AS c FROM turnstiles')?.c ?? 0) === 0) {
      this.db.run(
        `INSERT INTO turnstiles (name, driver, ip, port, release_seconds, default_direction, free_side, active)
         VALUES (?, ?, ?, ?, ?, ?, ?, 1)`,
        [
          'Catraca Principal',
          s.toletus_enabled === 'false' ? 'controlid' : 'toletus',
          s.toletus_ip || '192.168.100.242',
          Number(s.toletus_port || 7878),
          Math.max(1, Number(s.turnstile_release_seconds || 5)),
          s.turnstile_direction || 'entry',
          s.turnstile_free_side || 'none',
        ],
      );
    }

    if ((this.get('SELECT COUNT(*) AS c FROM readers')?.c ?? 0) === 0) {
      const mainTurnstile = this.get('SELECT id FROM turnstiles ORDER BY id ASC LIMIT 1');
      this.db.run(
        `INSERT INTO readers (name, brand, ip, port, username, password, action_mode, secbox_id, group_id, direction, turnstile_id, active)
         VALUES (?, 'controlid', ?, ?, ?, ?, ?, ?, ?, 'entry', ?, 1)`,
        [
          'Leitor Principal',
          s.controlid_ip || '192.168.0.129',
          Number(s.controlid_port || 81),
          s.controlid_user || 'admin',
          s.controlid_password || 'admin',
          s.controlid_action_mode || 'sec_box',
          Number(s.controlid_secbox_id || 65793),
          Number(s.controlid_group_id || 1),
          mainTurnstile?.id || null,
        ],
      );
    }

    if ((this.get('SELECT COUNT(*) AS c FROM products')?.c ?? 0) === 0) {
      this.db.run(
        'INSERT INTO products (name, category, price_cents, stock) VALUES (?, ?, ?, ?), (?, ?, ?, ?)',
        ['Água Mineral 500ml', 'Bebidas', 400, 30, 'Whey Dose', 'Suplementos', 1200, 20],
      );
    }

    this.save();
  }

  getSettings() {
    if (!this._settingsCache) {
      const rows = this.all('SELECT key, value FROM settings');
      this._settingsCache = Object.fromEntries(rows.map((r) => [r.key, r.value]));
    }
    return { ...this._settingsCache };
  }

  updateSettings(entries) {
    return this.transaction(() => {
      for (const [key, value] of Object.entries(entries)) {
        if (value === undefined || value === null) continue;
        this.run(
          'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
          [key, String(value)],
        );
      }
      this._settingsCache = null;
      return this.getSettings();
    });
  }
}
