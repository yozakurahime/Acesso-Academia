import { randomUUID } from 'node:crypto';
import { printReceiptToWindowsPrinter } from './receiptPrinterService.js';
import { fitnessToday } from './fitnessProgress.js';
import { readMemberProfilePhotoDataUrl, saveMemberProfilePhoto } from '../photoStorage.js';

const EDGE_SAFE_SETTINGS = [
  'tolerance_days',
  'day_pass_price_cents',
  'antipassback_minutes',
  'max_capacity',
  'require_daily_checkin',
  'wellhub_enabled',
  'wellhub_require_checkin',
  'totalpass_enabled',
  'totalpass_require_checkin',
  'ranking_holidays',
  'turnstile_theme_mode',
  'turnstile_theme_manual_id',
  'turnstile_holiday_custom_json',
];

export const SYNCABLE_OUTBOX_PREFIX = /^\/(members|payments|sales|partners|partner-checkins|partner-requests|cash|expenses|classes|workouts|plans|modalities|products|enrollments)(\/|$|\?)/;

export function isSyncableOutboxRequest(method, apiPath) {
  const upper = String(method || '').toUpperCase();
  if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(upper)) return false;
  const clean = String(apiPath || '').trim();
  if (!clean.startsWith('/') || clean.includes('..')) return false;
  return SYNCABLE_OUTBOX_PREFIX.test(clean);
}

export function enqueueOfflineOperation(store, { method, path, body = null, opId = null } = {}) {
  if (!store || !isSyncableOutboxRequest(method, path)) return null;
  const id = String(opId || randomUUID());
  const bodyJson = body !== undefined && body !== null ? JSON.stringify(body) : null;
  store.run(
    `INSERT OR IGNORE INTO edge_outbox (op_id, method, path, body_json)
     VALUES (?, ?, ?, ?)`,
    [id, String(method).toUpperCase(), String(path), bodyJson],
  );
  return id;
}

export class EdgeCloudHub {
  constructor(store) {
    this.store = store;
    this.accessService = null;
    this._listeners = new Set();
    this._pendingCommands = [];
    this._lastEdgeSeenAt = null;
    this._edgeHardwareHealth = null;
  }

  setAccessService(accessService) {
    this.accessService = accessService || null;
  }

  ingestHardwareHealth(report) {
    this.markEdgeSeen();
    if (!report || typeof report !== 'object') return { ok: false };
    this._edgeHardwareHealth = {
      ...report,
      reportedAt: new Date().toISOString(),
    };
    this.accessService?.emitHardwareAlert?.('hardware_health', this._edgeHardwareHealth);
    if (Array.isArray(this._edgeHardwareHealth.alerts) && this._edgeHardwareHealth.alerts.length > 0) {
      this.accessService?.emitHardwareAlert?.('hardware_alert', this._edgeHardwareHealth);
    }
    return { ok: true };
  }

  getHardwareHealth() {
    return this._edgeHardwareHealth;
  }

  getStatus() {
    return {
      connectedClients: this._listeners.size,
      pendingCommands: this._pendingCommands.length,
      lastEdgeSeenAt: this._lastEdgeSeenAt,
      hardwareHealth: this._edgeHardwareHealth,
    };
  }

  markEdgeSeen() {
    this._lastEdgeSeenAt = new Date().toISOString();
  }

  getSnapshot({ since = null, knownCount = null, knownIdSum = null } = {}) {
    this.markEdgeSeen();
    const today = fitnessToday();
    const stats = this.store.get(
      'SELECT COUNT(*) AS count, COALESCE(SUM(id), 0) AS idSum, MAX(updated_at) AS maxUpdatedAt FROM members',
    ) || { count: 0, idSum: 0, maxUpdatedAt: null };
    const totalCount = Number(stats.count || 0);
    const idSum = Number(stats.idSum || 0);
    const sinceStr = typeof since === 'string' && /^\d{4}-\d{2}-\d{2}/.test(since.trim()) ? since.trim() : null;
    const parsedKnownCount = knownCount !== null && knownCount !== undefined && knownCount !== '' ? Number(knownCount) : NaN;
    const parsedKnownIdSum = knownIdSum !== null && knownIdSum !== undefined && knownIdSum !== '' ? Number(knownIdSum) : NaN;
    const canDelta = Boolean(
      sinceStr
      && Number.isFinite(parsedKnownCount)
      && Number.isFinite(parsedKnownIdSum)
      && parsedKnownCount === totalCount
      && parsedKnownIdSum === idSum,
    );

    const plans = this.store.all(
      `SELECT id, name, duration_days, price_cents, allowed_start_time, allowed_end_time, weekly_limit, active
       FROM plans ORDER BY id ASC`,
    );
    const membersSql = `SELECT id, name, document, manual_access, access_role,
              plan_id, status, valid_until, controlid_user_id, face_registered,
              partner_provider, wellhub_id, frozen_until, frozen_started_at,
              is_visitor, visitor_expires_at, profile_photo_updated_at, updated_at,
              CASE WHEN COALESCE(profile_photo, '') <> '' THEN 1 ELSE 0 END AS cloud_has_photo
       FROM members${canDelta ? ' WHERE updated_at >= ?' : ''} ORDER BY id ASC`;
    const members = this.store.all(membersSql, canDelta ? [sinceStr] : []).map((m) => {
      if (m.partner_provider !== 'totalpass') {
        const { document: _omit, ...rest } = m;
        return rest;
      }
      return m;
    });
    const partnerCheckins = this.store.all(
      `SELECT provider, member_id, identifier, checkin_date, source, status, external_id, created_at
       FROM partner_checkins
       WHERE checkin_date = ?
       ORDER BY id ASC`,
      [today],
    );
    const allSettings = this.store.getSettings();
    const settings = {};
    for (const key of EDGE_SAFE_SETTINGS) {
      if (allSettings[key] !== undefined) settings[key] = allSettings[key];
    }
    return {
      serverTime: new Date().toISOString(),
      today,
      delta: canDelta,
      memberStats: {
        count: totalCount,
        idSum,
        maxUpdatedAt: stats.maxUpdatedAt || null,
      },
      plans,
      members,
      partnerCheckins,
      settings,
    };
  }

  ingestLogs(logs = []) {
    this.markEdgeSeen();
    if (!Array.isArray(logs) || logs.length === 0) return { inserted: 0 };
    let inserted = 0;
    let latestItem = null;
    const today = this.store.get("SELECT date('now', 'localtime') AS today").today;
    const partnerMemberIds = new Set();
    this.store.transaction(() => {
      for (const item of logs) {
        const edgeEventId = String(item?.edge_event_id || '').trim();
        if (!edgeEventId) continue;
        const exists = this.store.get(
          'SELECT id FROM access_logs WHERE edge_event_id = ?',
          [edgeEventId],
        );
        if (exists) continue;
        if (item.controlid_log_id != null) {
          const dupCid = this.store.get(
            'SELECT id FROM access_logs WHERE controlid_log_id = ?',
            [Number(item.controlid_log_id)],
          );
          if (dupCid) continue;
        }
        const rawMemberId = item.member_id != null ? Number(item.member_id) : null;
        const safeMemberId = rawMemberId && this.store.get('SELECT 1 FROM members WHERE id = ?', [rawMemberId])
          ? rawMemberId
          : null;
        const ins = this.store.run(
          `INSERT OR IGNORE INTO access_logs (
            controlid_log_id, controlid_user_id, member_id, member_name,
            event_code, event_label, occurred_at, edge_event_id, edge_synced
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1)`,
          [
            item.controlid_log_id != null ? Number(item.controlid_log_id) : null,
            item.controlid_user_id != null ? Number(item.controlid_user_id) : null,
            safeMemberId,
            item.member_name || null,
            item.event_code != null ? Number(item.event_code) : null,
            String(item.event_label || 'Acesso'),
            String(item.occurred_at || new Date().toISOString()),
            edgeEventId,
          ],
        );
        if (ins.changes > 0) {
          inserted += 1;
          latestItem = {
            member_id: safeMemberId,
            member_name: item.member_name || null,
            event_code: item.event_code != null ? Number(item.event_code) : null,
            event_label: String(item.event_label || 'Acesso'),
            occurred_at: String(item.occurred_at || new Date().toISOString()),
          };
          if (
            safeMemberId &&
            latestItem.occurred_at.slice(0, 10) === today &&
            /^Acesso negado \(Aguarde a liberação na recepção/.test(latestItem.event_label)
          ) {
            partnerMemberIds.add(safeMemberId);
          }
        }
      }
    });
    if (inserted > 0) {
      this.accessService?.emitAccessLog?.({ inserted, latest: latestItem });
      for (const memberId of partnerMemberIds) {
        const member = this.accessService?.getMember?.(memberId);
        if (member?.partner_provider) {
          this.accessService.createOrTouchPartnerRequest(member);
        }
      }
    }
    return { inserted };
  }

  ingestControlIdLinks(links = []) {
    this.markEdgeSeen();
    if (!Array.isArray(links) || links.length === 0) return { updated: 0 };
    let updated = 0;
    this.store.transaction(() => {
      for (const item of links) {
        const id = Number(item?.id);
        if (!Number.isInteger(id) || id <= 0) continue;
        this.store.run(
          `UPDATE members
           SET controlid_user_id = ?, face_registered = ?, updated_at = datetime('now', 'localtime')
           WHERE id = ?`,
          [
            item.controlid_user_id != null ? Number(item.controlid_user_id) : null,
            Number(item.face_registered || 0),
            id,
          ],
        );
        updated += 1;
      }
    });
    return { updated };
  }

  exportMemberPhotos(ids = []) {
    this.markEdgeSeen();
    const cleanIds = [...new Set(
      (Array.isArray(ids) ? ids : [])
        .map((n) => Number(n))
        .filter((n) => Number.isInteger(n) && n > 0),
    )].slice(0, 30);
    if (cleanIds.length === 0) return { photos: [] };
    const placeholders = cleanIds.map(() => '?').join(', ');
    const rows = this.store.all(
      `SELECT id, profile_photo, profile_photo_updated_at FROM members WHERE id IN (${placeholders}) AND COALESCE(profile_photo, '') <> ''`,
      cleanIds,
    );
    const photos = [];
    for (const r of rows) {
      const dataUrl = readMemberProfilePhotoDataUrl(this.store, r.id, r.profile_photo);
      if (dataUrl && dataUrl.startsWith('data:image/') && dataUrl.length <= 1_500_000) {
        photos.push({ id: r.id, profile_photo: dataUrl, profile_photo_updated_at: r.profile_photo_updated_at || null });
      }
    }
    return { photos };
  }

  ingestMemberPhotos(photos = []) {
    this.markEdgeSeen();
    if (!Array.isArray(photos) || photos.length === 0) return { updated: 0 };
    let updated = 0;
    this.store.transaction(() => {
      for (const item of photos) {
        const id = Number(item?.id);
        const photo = typeof item?.profile_photo === 'string' ? item.profile_photo : '';
        if (!Number.isInteger(id) || id <= 0) continue;
        if (!photo.startsWith('data:image/') || photo.length > 1_500_000) continue;
        const storedRef = saveMemberProfilePhoto(this.store, id, photo) || photo;
        const res = this.store.run(
          `UPDATE members
           SET profile_photo = ?, updated_at = datetime('now', 'localtime')
           WHERE id = ? AND (profile_photo IS NULL OR profile_photo = '')`,
          [storedRef, id],
        );
        if (res.changes > 0) updated += 1;
      }
    });
    return { updated };
  }

  async ingestOutbox(operations = [], replayFn = null) {
    this.markEdgeSeen();
    if (!Array.isArray(operations) || operations.length === 0) return { results: [] };
    if (typeof replayFn !== 'function') {
      throw new Error('Função de replay da fila offline não configurada.');
    }
    const results = [];
    for (const op of operations.slice(0, 50)) {
      const opId = String(op?.op_id || '').trim();
      const method = String(op?.method || '').toUpperCase();
      const opPath = String(op?.path || '').trim();
      if (!opId || !isSyncableOutboxRequest(method, opPath)) {
        results.push({ op_id: opId, ok: false, status: 400, error: 'Operação offline inválida.' });
        continue;
      }
      const already = this.store.get('SELECT status_code FROM edge_applied_ops WHERE op_id = ?', [opId]);
      if (already) {
        results.push({ op_id: opId, ok: true, status: Number(already.status_code || 200), duplicate: true });
        continue;
      }
      try {
        const res = await replayFn({
          op_id: opId,
          method,
          path: opPath,
          body: op.body_json ? JSON.parse(op.body_json) : null,
        });
        const status = Number(res?.status || 200);
        const ok = Boolean(res?.ok) || (status >= 200 && status < 300) || status === 409;
        if (ok) {
          this.store.run(
            `INSERT OR IGNORE INTO edge_applied_ops (op_id, method, path, status_code)
             VALUES (?, ?, ?, ?)`,
            [opId, method, opPath, status],
          );
        }
        results.push({ op_id: opId, ok, status, error: ok ? null : String(res?.error || `HTTP ${status}`) });
      } catch (err) {
        results.push({ op_id: opId, ok: false, status: 500, error: err?.message || 'Erro ao aplicar operação offline.' });
      }
    }
    return { results };
  }

  enqueueCommand(type, payload = {}) {
    const cmd = {
      id: randomUUID(),
      type,
      payload,
      createdAt: new Date().toISOString(),
    };
    if (['release', 'apply_reader_distance', 'sync_all_readers'].includes(type)) {
      this._pendingCommands.push(cmd);
      if (this._pendingCommands.length > 50) {
        this._pendingCommands.shift();
      }
    }
    for (const listener of this._listeners) {
      try {
        listener(cmd);
      } catch {
        // ignore broken SSE listener
      }
    }
    return cmd;
  }

  ackCommand(commandId) {
    if (!commandId) return false;
    const before = this._pendingCommands.length;
    this._pendingCommands = this._pendingCommands.filter((c) => c.id !== commandId);
    return this._pendingCommands.length < before;
  }

  hasConnectedEdge() {
    return this._listeners.size > 0;
  }

  subscribeCommands(listener) {
    this.markEdgeSeen();
    this._listeners.add(listener);
    for (const cmd of this._pendingCommands) {
      try {
        listener(cmd);
      } catch {
        // ignore
      }
    }
    return () => {
      this._listeners.delete(listener);
    };
  }
}

export class EdgeSyncClient {
  constructor({
    store,
    accessService,
    importService = null,
    cloudUrl,
    token,
    fetchFn = fetch,
    syncIntervalMs = 30000,
    reconnectDelayMs = 5000,
  }) {
    this.store = store;
    this.accessService = accessService;
    this.importService = importService;
    this.cloudUrl = String(cloudUrl || '').replace(/\/+$/, '');
    this.token = String(token || '').trim();
    this.fetchFn = fetchFn;
    this.syncIntervalMs = syncIntervalMs;
    this.logSyncIntervalMs = 5000;
    this.deviceLogPollIntervalMs = 5 * 60 * 1000;
    this._lastDeviceLogPollAt = 0;
    this.reconnectDelayMs = reconnectDelayMs;
    this._stopped = false;
    this._syncTimer = null;
    this._logSyncTimer = null;
    this._reconnectTimer = null;
    this._abortController = null;
    this._syncing = false;
    this.lastSyncAt = null;
    this.lastError = null;
    this._lastMemberUpdatedAt = null;
    this._lastMemberCount = null;
    this._lastMemberIdSum = null;
    this._deltaPollCount = 0;
    this._lastPlansJson = null;
    this._lastPartnerCheckinsKey = null;
    this._pendingDownloadPhotoIds = new Set();
    this._knownMembersWithoutCloudPhoto = new Set();
    this._photoPullMisses = new Map();
  }

  _headers(extra = {}) {
    return {
      'X-Edge-Token': this.token,
      ...extra,
    };
  }

  applySnapshot(snapshot) {
    if (!snapshot || !Array.isArray(snapshot.members)) return;

    const plans = Array.isArray(snapshot.plans) ? snapshot.plans : [];
    const plansJson = JSON.stringify(plans);
    const plansChanged = !snapshot.delta || this._lastPlansJson !== plansJson;

    const hasCheckins = Boolean(snapshot.today && Array.isArray(snapshot.partnerCheckins));
    const checkinsKey = hasCheckins ? `${snapshot.today}:${JSON.stringify(snapshot.partnerCheckins)}` : null;
    const checkinsChanged = hasCheckins && (!snapshot.delta || this._lastPartnerCheckinsKey !== checkinsKey);

    const currentSettings = this.store.getSettings() || {};
    const safePatch = {};
    if (snapshot.settings && typeof snapshot.settings === 'object') {
      for (const key of EDGE_SAFE_SETTINGS) {
        if (snapshot.settings[key] !== undefined) {
          const valStr = String(snapshot.settings[key]);
          if (String(currentSettings[key] ?? '') !== valStr) {
            safePatch[key] = valStr;
          }
        }
      }
    }
    const settingsChanged = Object.keys(safePatch).length > 0;
    const rawMembers = Array.isArray(snapshot.members) ? snapshot.members : [];
    const localPhotoState = new Map();
    for (const r of this.store.all('SELECT id, profile_photo, profile_photo_updated_at FROM members')) {
      localPhotoState.set(Number(r.id), {
        hasPhoto: Boolean(r.profile_photo && String(r.profile_photo).trim()),
        updatedAt: r.profile_photo_updated_at || null,
      });
    }
    const now = Date.now();
    if (!snapshot.delta) {
      this._knownMembersWithoutCloudPhoto.clear();
    }
    const clearedPhotoMemberIds = [];
    for (const m of rawMembers) {
      const id = Number(m.id);
      if (!Number.isInteger(id) || id <= 0 || m.cloud_has_photo === undefined) continue;
      const cloudHas = Number(m.cloud_has_photo || 0) === 1;
      const localInfo = localPhotoState.get(id) || { hasPhoto: false, updatedAt: null };
      const cloudPhotoUpdatedAt = m.profile_photo_updated_at || null;
      const cloudIsNewer = Boolean(cloudPhotoUpdatedAt && (!localInfo.updatedAt || cloudPhotoUpdatedAt > localInfo.updatedAt));
      if (cloudHas) {
        this._knownMembersWithoutCloudPhoto.delete(id);
        if ((!localInfo.hasPhoto || cloudIsNewer) && now >= (this._photoPullMisses.get(id) || 0)) {
          this._pendingDownloadPhotoIds.add(id);
        } else if (localInfo.hasPhoto && !cloudIsNewer) {
          this._pendingDownloadPhotoIds.delete(id);
        }
      } else {
        if (localInfo.hasPhoto && cloudIsNewer) {
          clearedPhotoMemberIds.push({ id, updatedAt: cloudPhotoUpdatedAt });
        }
        this._knownMembersWithoutCloudPhoto.add(id);
        this._pendingDownloadPhotoIds.delete(id);
      }
    }
    if (clearedPhotoMemberIds.length > 0) {
      this.store.transaction(() => {
        for (const item of clearedPhotoMemberIds) {
          saveMemberProfilePhoto(this.store, item.id, null);
          this.store.run(
            'UPDATE members SET profile_photo = NULL, profile_photo_updated_at = ? WHERE id = ?',
            [item.updatedAt, item.id],
          );
        }
      });
    }
    let effectiveMembers = rawMembers;
    if (snapshot.delta && rawMembers.length > 0 && rawMembers.length <= 50) {
      effectiveMembers = rawMembers.filter((m) => {
        const cur = this.store.get(
          `SELECT name, document, phone, birth_date, manual_access, access_role,
                  plan_id, status, valid_until, controlid_user_id, face_registered,
                  partner_provider, wellhub_id, frozen_until, frozen_started_at,
                  is_visitor, visitor_expires_at, profile_photo_updated_at, updated_at
           FROM members WHERE id = ?`,
          [Number(m.id)],
        );
        if (!cur) return true;
        return (
          cur.name !== String(m.name || 'Aluno')
          || (m.document && cur.document !== m.document)
          || (m.phone && cur.phone !== m.phone)
          || (m.birth_date && cur.birth_date !== m.birth_date)
          || Number(cur.manual_access || 0) !== Number(m.manual_access || 0)
          || cur.access_role !== String(m.access_role || 'student')
          || (cur.plan_id ?? null) !== (m.plan_id != null ? Number(m.plan_id) : null)
          || cur.status !== String(m.status || 'inactive')
          || (cur.valid_until || null) !== (m.valid_until || null)
          || (cur.controlid_user_id ?? null) !== (m.controlid_user_id != null ? Number(m.controlid_user_id) : null)
          || Number(cur.face_registered || 0) !== Number(m.face_registered || 0)
          || (cur.partner_provider || null) !== (m.partner_provider || null)
          || (cur.wellhub_id || null) !== (m.wellhub_id || null)
          || (cur.frozen_until || null) !== (m.frozen_until || null)
          || (cur.frozen_started_at || null) !== (m.frozen_started_at || null)
          || Number(cur.is_visitor || 0) !== Number(m.is_visitor || 0)
          || (cur.visitor_expires_at || null) !== (m.visitor_expires_at || null)
          || (m.profile_photo_updated_at || null) !== (cur.profile_photo_updated_at || null)
          || (m.updated_at && cur.updated_at !== m.updated_at)
        );
      });
    }
    const membersChanged = effectiveMembers.length > 0;

    if (!plansChanged && !membersChanged && !checkinsChanged && !settingsChanged) {
      this._lastPlansJson = plansJson;
      if (checkinsKey) this._lastPartnerCheckinsKey = checkinsKey;
      return;
    }

    this.store.transaction(() => {
      if (plansChanged) {
        for (const p of plans) {
          this.store.run(
            `INSERT INTO plans (id, name, duration_days, price_cents, allowed_start_time, allowed_end_time, weekly_limit, active)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(id) DO UPDATE SET
               name = excluded.name,
               duration_days = excluded.duration_days,
               price_cents = excluded.price_cents,
               allowed_start_time = excluded.allowed_start_time,
               allowed_end_time = excluded.allowed_end_time,
               weekly_limit = excluded.weekly_limit,
               active = excluded.active`,
            [
              Number(p.id),
              String(p.name || 'Plano'),
              Number(p.duration_days || 30),
              Number(p.price_cents || 0),
              p.allowed_start_time || null,
              p.allowed_end_time || null,
              p.weekly_limit != null ? Number(p.weekly_limit) : null,
              p.active != null ? Number(p.active) : 1,
            ],
          );
        }
      }

      for (const m of effectiveMembers) {
        const id = Number(m.id);
        const cid = m.controlid_user_id != null ? Number(m.controlid_user_id) : null;
        if (cid != null) {
          this.store.run(
            'UPDATE members SET controlid_user_id = NULL WHERE controlid_user_id = ? AND id <> ?',
            [cid, id],
          );
        }
        this.store.run(
          `INSERT INTO members (
            id, name, document, phone, birth_date, manual_access, access_role,
            plan_id, status, valid_until, controlid_user_id, face_registered,
            partner_provider, wellhub_id, frozen_until, frozen_started_at,
            is_visitor, visitor_expires_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, COALESCE(?, datetime('now', 'localtime')))
          ON CONFLICT(id) DO UPDATE SET
            name = excluded.name,
            document = COALESCE(excluded.document, members.document),
            phone = COALESCE(excluded.phone, members.phone),
            birth_date = COALESCE(excluded.birth_date, members.birth_date),
            manual_access = excluded.manual_access,
            access_role = excluded.access_role,
            plan_id = excluded.plan_id,
            status = excluded.status,
            valid_until = excluded.valid_until,
            controlid_user_id = excluded.controlid_user_id,
            face_registered = excluded.face_registered,
            partner_provider = excluded.partner_provider,
            wellhub_id = excluded.wellhub_id,
            frozen_until = excluded.frozen_until,
            frozen_started_at = excluded.frozen_started_at,
            is_visitor = excluded.is_visitor,
            visitor_expires_at = excluded.visitor_expires_at,
            updated_at = excluded.updated_at`,
          [
            id,
            String(m.name || 'Aluno'),
            m.document || null,
            m.phone || null,
            m.birth_date || null,
            Number(m.manual_access || 0),
            String(m.access_role || 'student'),
            m.plan_id != null ? Number(m.plan_id) : null,
            String(m.status || 'inactive'),
            m.valid_until || null,
            m.controlid_user_id != null ? Number(m.controlid_user_id) : null,
            Number(m.face_registered || 0),
            m.partner_provider || null,
            m.wellhub_id || null,
            m.frozen_until || null,
            m.frozen_started_at || null,
            Number(m.is_visitor || 0),
            m.visitor_expires_at || null,
            m.updated_at || null,
          ],
        );
      }

      if (checkinsChanged) {
        for (const c of snapshot.partnerCheckins) {
          const provider = String(c.provider || '').trim();
          const checkinDate = String(c.checkin_date || snapshot.today).trim();
          if (!provider || !checkinDate) continue;
          const memberId = c.member_id != null ? Number(c.member_id) : null;
          const identifier = String(c.identifier || '').trim();
          const source = String(c.source || 'sync');
          const status = String(c.status || 'validated');
          const externalId = c.external_id ? String(c.external_id).trim() : null;

          let existing = null;
          if (externalId) {
            existing = this.store.get(
              'SELECT id, member_id, identifier, source, status, external_id FROM partner_checkins WHERE provider = ? AND external_id = ? LIMIT 1',
              [provider, externalId],
            );
          }
          if (!existing && memberId != null) {
            existing = this.store.get(
              'SELECT id, member_id, identifier, source, status, external_id FROM partner_checkins WHERE provider = ? AND member_id = ? AND checkin_date = ? LIMIT 1',
              [provider, memberId, checkinDate],
            );
          }
          if (!existing && identifier) {
            if (memberId != null) {
              existing = this.store.get(
                'SELECT id, member_id, identifier, source, status, external_id FROM partner_checkins WHERE provider = ? AND member_id IS NULL AND lower(trim(identifier)) = lower(?) AND checkin_date = ? LIMIT 1',
                [provider, identifier, checkinDate],
              );
            } else {
              existing = this.store.get(
                'SELECT id, member_id, identifier, source, status, external_id FROM partner_checkins WHERE provider = ? AND lower(trim(identifier)) = lower(?) AND checkin_date = ? ORDER BY CASE WHEN member_id IS NOT NULL THEN 0 ELSE 1 END, id ASC LIMIT 1',
                [provider, identifier, checkinDate],
              );
            }
          }

          if (existing) {
            const changed =
              (memberId != null && existing.member_id !== memberId) ||
              existing.status !== status ||
              existing.source !== source ||
              (identifier && existing.identifier !== identifier) ||
              (externalId && existing.external_id !== externalId);
            if (changed) {
              this.store.run(
                `UPDATE partner_checkins
                 SET member_id = COALESCE(?, member_id),
                     identifier = COALESCE(NULLIF(?, ''), identifier),
                     source = ?,
                     status = ?,
                     external_id = COALESCE(?, external_id)
                 WHERE id = ?`,
                [memberId, identifier, source, status, externalId, existing.id],
              );
            }
          } else {
            this.store.run(
              `INSERT INTO partner_checkins (provider, member_id, identifier, checkin_date, source, status, external_id, created_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, COALESCE(?, datetime('now', 'localtime')))`,
              [
                provider,
                memberId,
                identifier,
                checkinDate,
                source,
                status,
                externalId,
                c.created_at || null,
              ],
            );
          }
        }
      }

      if (settingsChanged) {
        this.store.updateSettings(safePatch);
      }
    });

    this._lastPlansJson = plansJson;
    if (checkinsKey) this._lastPartnerCheckinsKey = checkinsKey;
  }

  async pullSnapshot() {
    if (!this.cloudUrl || !this.token) return false;
    const useDelta = Boolean(
      this._lastMemberUpdatedAt
      && this._lastMemberCount !== null
      && this._lastMemberIdSum !== null
      && this._deltaPollCount < 20,
    );
    const qs = useDelta
      ? `?since=${encodeURIComponent(this._lastMemberUpdatedAt)}&knownCount=${this._lastMemberCount}&knownIdSum=${this._lastMemberIdSum}`
      : '';
    const res = await this.fetchFn(`${this.cloudUrl}/api/edge/snapshot${qs}`, {
      method: 'GET',
      headers: this._headers(),
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) {
      throw new Error(`Falha ao baixar snapshot (${res.status})`);
    }
    const snapshot = await res.json();
    this.applySnapshot(snapshot);
    if (snapshot?.memberStats) {
      this._lastMemberCount = Number(snapshot.memberStats.count ?? 0);
      this._lastMemberIdSum = Number(snapshot.memberStats.idSum ?? 0);
      if (snapshot.memberStats.maxUpdatedAt) {
        this._lastMemberUpdatedAt = snapshot.memberStats.maxUpdatedAt;
      }
      this._deltaPollCount = snapshot.delta ? (this._deltaPollCount + 1) : 0;
    } else if (!snapshot?.delta) {
      this._lastMemberCount = null;
      this._lastMemberIdSum = null;
      this._lastMemberUpdatedAt = null;
      this._deltaPollCount = 0;
    }
    this.lastSyncAt = new Date().toISOString();
    this.lastError = null;
    return true;
  }

  getPendingOutboxCount() {
    const row = this.store.get('SELECT COUNT(*) AS c FROM edge_outbox WHERE synced_at IS NULL');
    return Number(row?.c || 0);
  }

  getPendingLogsCount() {
    const row = this.store.get('SELECT COUNT(*) AS c FROM access_logs WHERE COALESCE(edge_synced, 0) = 0');
    return Number(row?.c || 0);
  }

  async pushPendingOutbox() {
    if (!this.cloudUrl || !this.token) return { pushed: 0, remaining: this.getPendingOutboxCount() };
    let totalPushed = 0;
    for (let round = 0; round < 10; round += 1) {
      const pending = this.store.all(
        `SELECT id, op_id, method, path, body_json, attempts
         FROM edge_outbox
         WHERE synced_at IS NULL
         ORDER BY id ASC
         LIMIT 50`,
      );
      if (pending.length === 0) break;

      const res = await this.fetchFn(`${this.cloudUrl}/api/edge/outbox`, {
        method: 'POST',
        headers: this._headers({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ operations: pending }),
        signal: AbortSignal.timeout(20000),
      });
      if (!res.ok) {
        throw new Error(`Falha ao enviar fila offline (${res.status})`);
      }
      const data = await res.json();
      const byOpId = new Map((data?.results || []).map((r) => [String(r.op_id), r]));
      let transientError = null;

      for (const row of pending) {
        const result = byOpId.get(String(row.op_id));
        if (!result) {
          transientError = 'Resposta incompleta da nuvem para fila offline.';
          continue;
        }
        const status = Number(result.status || 0);
        if (result.ok || (status >= 200 && status < 300) || status === 409) {
          this.store.run(
            "UPDATE edge_outbox SET synced_at = datetime('now', 'localtime'), last_error = NULL WHERE id = ?",
            [row.id],
          );
          totalPushed += 1;
        } else if (status >= 400 && status < 500 && status !== 408 && status !== 429) {
          const nextAttempts = Number(row.attempts || 0) + 1;
          const finalize = nextAttempts >= 3;
          this.store.run(
            `UPDATE edge_outbox
             SET attempts = ?, last_error = ?, synced_at = CASE WHEN ? THEN datetime('now', 'localtime') ELSE NULL END
             WHERE id = ?`,
            [nextAttempts, String(result.error || `HTTP ${status}`).slice(0, 500), finalize ? 1 : 0, row.id],
          );
        } else {
          this.store.run(
            'UPDATE edge_outbox SET attempts = attempts + 1, last_error = ? WHERE id = ?',
            [String(result.error || `HTTP ${status || 500}`).slice(0, 500), row.id],
          );
          transientError = result.error || `Erro temporário (${status || 500})`;
        }
      }

      if (transientError) {
        throw new Error(transientError);
      }
      if (pending.length < 50) break;
    }
    this.pruneSyncedOutbox();
    return { pushed: totalPushed, remaining: this.getPendingOutboxCount() };
  }

  pruneSyncedOutbox(retentionDays = 7) {
    const days = Math.max(1, Math.floor(Number(retentionDays) || 7));
    try {
      const hasOld = this.store.get(
        `SELECT 1 AS found FROM edge_outbox
         WHERE synced_at IS NOT NULL
           AND synced_at < datetime('now', 'localtime', ?)
         LIMIT 1`,
        [`-${days} days`],
      );
      if (!hasOld) return 0;
      const runDelete = typeof this.store.runDeferred === 'function'
        ? (sql, params) => this.store.runDeferred(sql, params)
        : (sql, params) => this.store.run(sql, params);
      const res = runDelete(
        `DELETE FROM edge_outbox
         WHERE synced_at IS NOT NULL
           AND synced_at < datetime('now', 'localtime', ?)`,
        [`-${days} days`],
      );
      return Number(res?.changes || 0);
    } catch {
      return 0;
    }
  }

  async pushPendingLogs() {
    if (!this.cloudUrl || !this.token) return { pushed: 0 };
    let totalPushed = 0;
    for (let round = 0; round < 10; round += 1) {
      const pending = this.store.all(
        `SELECT id, controlid_log_id, controlid_user_id, member_id, member_name,
                event_code, event_label, occurred_at, edge_event_id
         FROM access_logs
         WHERE COALESCE(edge_synced, 0) = 0
         ORDER BY id ASC
         LIMIT 100`,
      );
      if (pending.length === 0) break;

      const payloadLogs = pending.map((row) => {
        const eventId = row.edge_event_id || `edge-${row.id}-${row.occurred_at}`;
        if (!row.edge_event_id) {
          this.store.run('UPDATE access_logs SET edge_event_id = ? WHERE id = ?', [eventId, row.id]);
        }
        return {
          ...row,
          edge_event_id: eventId,
        };
      });

      const res = await this.fetchFn(`${this.cloudUrl}/api/edge/logs`, {
        method: 'POST',
        headers: this._headers({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ logs: payloadLogs }),
        signal: AbortSignal.timeout(15000),
      });
      if (!res.ok) {
        throw new Error(`Falha ao enviar logs (${res.status})`);
      }
      const ids = pending.map((r) => r.id);
      const placeholders = ids.map(() => '?').join(', ');
      this.store.run(`UPDATE access_logs SET edge_synced = 1 WHERE id IN (${placeholders})`, ids);
      totalPushed += pending.length;
      if (pending.length < 100) break;
    }
    return { pushed: totalPushed };
  }

  async pullMissingMemberPhotos({ batchSize = 15 } = {}) {
    if (!this.cloudUrl || !this.token || this._pendingDownloadPhotoIds.size === 0) return { pulled: 0 };
    const ids = [...this._pendingDownloadPhotoIds].slice(0, batchSize);
    for (const id of ids) this._pendingDownloadPhotoIds.delete(id);

    const res = await this.fetchFn(
      `${this.cloudUrl}/api/edge/member-photos?ids=${encodeURIComponent(ids.join(','))}`,
      {
        method: 'GET',
        headers: this._headers(),
        signal: AbortSignal.timeout(20000),
      },
    );
    if (!res.ok) {
      for (const id of ids) this._pendingDownloadPhotoIds.add(id);
      throw new Error(`Falha ao baixar fotos (${res.status})`);
    }
    const data = await res.json();
    const photos = Array.isArray(data?.photos) ? data.photos : [];
    const receivedIds = new Set();
    let pulled = 0;
    this.store.transaction(() => {
      for (const item of photos) {
        const id = Number(item?.id);
        const photo = typeof item?.profile_photo === 'string' ? item.profile_photo : '';
        if (!Number.isInteger(id) || id <= 0 || !photo.startsWith('data:image/')) continue;
        receivedIds.add(id);
        const photoUpdatedAt = typeof item?.profile_photo_updated_at === 'string' && item.profile_photo_updated_at.trim()
          ? item.profile_photo_updated_at.trim()
          : null;
        const storedRef = saveMemberProfilePhoto(this.store, id, photo) || photo;
        const upd = this.store.run(
          `UPDATE members
           SET profile_photo = ?,
               profile_photo_updated_at = COALESCE(?, profile_photo_updated_at, datetime('now', 'localtime'))
           WHERE id = ?
             AND (
               profile_photo IS NULL
               OR profile_photo = ''
               OR (? IS NOT NULL AND COALESCE(profile_photo_updated_at, '') < ?)
             )`,
          [storedRef, photoUpdatedAt, id, photoUpdatedAt, photoUpdatedAt],
        );
        if (upd.changes > 0) pulled += 1;
      }
    });
    const backoffUntil = Date.now() + 10 * 60 * 1000;
    for (const id of ids) {
      if (!receivedIds.has(id)) this._photoPullMisses.set(id, backoffUntil);
    }
    return { pulled };
  }

  async pushMissingMemberPhotos() {
    if (!this.cloudUrl || !this.token) return { pushed: 0 };
    const byId = new Map();
    if (this._knownMembersWithoutCloudPhoto.size > 0) {
      const localRows = this.store.all("SELECT id, profile_photo FROM members WHERE COALESCE(profile_photo, '') <> ''");
      for (const row of localRows) {
        if (byId.size >= 10) break;
        const id = Number(row.id);
        if (!this._knownMembersWithoutCloudPhoto.has(id)) continue;
        const dataUrl = readMemberProfilePhotoDataUrl(this.store, id, row.profile_photo);
        if (dataUrl && dataUrl.startsWith('data:image/') && dataUrl.length <= 1_500_000) {
          byId.set(id, { id, profile_photo: dataUrl });
        }
      }
    }
    if (typeof this.accessService?.collectMissingMemberPhotos === 'function') {
      const fromDevice = await this.accessService.collectMissingMemberPhotos({ limit: 5 });
      for (const p of fromDevice) {
        if (p?.id && p?.profile_photo && !byId.has(Number(p.id))) {
          byId.set(Number(p.id), p);
        }
      }
    }
    const photos = [...byId.values()];
    if (photos.length === 0) return { pushed: 0 };

    const res = await this.fetchFn(`${this.cloudUrl}/api/edge/member-photos`, {
      method: 'POST',
      headers: this._headers({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ photos }),
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) {
      throw new Error(`Falha ao enviar fotos (${res.status})`);
    }
    for (const p of photos) {
      this._knownMembersWithoutCloudPhoto.delete(Number(p.id));
    }
    return { pushed: photos.length };
  }

  async pushHardwareHealth(report) {
    if (!this.cloudUrl || !this.token || !report) return { ok: false };
    try {
      const res = await this.fetchFn(`${this.cloudUrl}/api/edge/hardware-health`, {
        method: 'POST',
        headers: this._headers({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(report),
        signal: AbortSignal.timeout(8000),
      });
      return { ok: res.ok };
    } catch {
      return { ok: false };
    }
  }

  async syncLogsOnly() {
    if (this._syncing) return;
    try {
      await this.pushPendingLogs().catch(() => {});
    } catch {
      // ignore transient log sync errors
    }
  }

  async syncOnce() {
    if (this._syncing) return;
    this._syncing = true;
    try {
      const now = Date.now();
      const syncLogsFn = this.accessService?.syncAccessLogs || this.accessService?.syncLogsFromControlId;
      if (typeof syncLogsFn === 'function' && now - this._lastDeviceLogPollAt >= this.deviceLogPollIntervalMs) {
        this._lastDeviceLogPollAt = now;
        await syncLogsFn.call(this.accessService).catch(() => {});
      }
      await this.pushPendingOutbox();
      await this.pushPendingLogs();
      // Só baixa snapshot da nuvem quando não restam alterações locais pendentes de envio
      if (this.getPendingOutboxCount() === 0) {
        await this.pullSnapshot();
      }
      await this.pullMissingMemberPhotos().catch(() => {});
      await this.pushMissingMemberPhotos().catch(() => {});
    } catch (err) {
      this.lastError = err.message;
    } finally {
      this._syncing = false;
    }
  }

  async _ackCommand(commandId) {
    if (!commandId || !this.cloudUrl || !this.token) return;
    await this.fetchFn(`${this.cloudUrl}/api/edge/commands/ack`, {
      method: 'POST',
      headers: this._headers({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ id: commandId }),
      signal: AbortSignal.timeout(5000),
    }).catch(() => {});
  }

  async _handleCommand(cmd) {
    if (!cmd || !cmd.type) return;
    if (cmd.type === 'release') {
      const direction = cmd.payload?.direction || null;
      const turnstileId = cmd.payload?.turnstileId || null;
      try {
        await this.accessService.releaseTurnstile(direction, 'LIBERADO', { turnstileId });
        await this._ackCommand(cmd.id);
      } catch (err) {
        this.lastError = `Erro ao executar liberação remota: ${err.message}`;
      }
      return;
    }
    if (cmd.type === 'sync_needed') {
      await this.syncOnce();
      if (cmd.payload?.memberId && typeof this.accessService?.getMember === 'function') {
        const m = this.accessService.getMember(cmd.payload.memberId);
        if (m) {
          await this.accessService.trySyncMemberToDevice(m, {
            forceIdentityUpdate: Boolean(cmd.payload?.forceIdentityUpdate),
          }).catch(() => {});
        }
      }
      return;
    }
    if (cmd.type === 'sync_all_readers') {
      await this.syncOnce();
      if (typeof this.accessService?.syncAllReaders === 'function') {
        await this.accessService.syncAllReaders().catch(() => {});
      }
      await this._ackCommand(cmd.id);
      return;
    }
    if (cmd.type === 'print_receipt') {
      try {
        await printReceiptToWindowsPrinter(
          cmd.payload || {},
          cmd.payload?.printerName ? { printerName: cmd.payload.printerName } : undefined,
        );
      } catch (err) {
        this.lastError = `Erro ao imprimir recibo na MP-4200 TH: ${err.message}`;
      }
      return;
    }
    if (cmd.type === 'register_face') {
      if (cmd.payload?.memberId && cmd.payload?.imageBase64 && typeof this.accessService?.registerFace === 'function') {
        await this.syncOnce();
        await this.accessService.registerFace(cmd.payload.memberId, cmd.payload.imageBase64).catch((err) => {
          this.lastError = `Erro ao cadastrar face local: ${err.message}`;
        });
      }
      return;
    }
    if (cmd.type === 'delete_controlid_user') {
      const uid = Number(cmd.payload?.controlIdUserId || 0);
      if (uid > 0 && typeof this.accessService?.controlId?.deleteUser === 'function') {
        const secondary = typeof this.accessService?._getSecondaryControlIdClients === 'function'
          ? this.accessService._getSecondaryControlIdClients()
          : [];
        await Promise.allSettled([
          this.accessService.controlId.deleteUser(uid),
          ...secondary.map(({ client }) => client.deleteUser(uid)),
        ]).catch(() => {});
      }
      return;
    }
    if (cmd.type === 'apply_reader_distance') {
      const cm = Math.max(30, Math.min(200, Math.round(Number(cmd.payload?.distanceCm || 100))));
      const readerId = cmd.payload?.readerId ? Number(cmd.payload.readerId) : null;
      const targets = readerId
        ? this.store.all('SELECT * FROM readers WHERE id = ? AND active = 1', [readerId])
        : this.store.all('SELECT * FROM readers WHERE active = 1 ORDER BY id ASC');
      for (const r of targets) {
        this.store.run(
          "UPDATE readers SET max_distance_cm = ?, updated_at = datetime('now', 'localtime') WHERE id = ?",
          [cm, r.id],
        );
        if (typeof this.accessService?.controlId?.setFaceDetectionDistanceCm === 'function') {
          await this.accessService.controlId.setFaceDetectionDistanceCm(cm, r).catch((err) => {
            this.lastError = `Erro ao aplicar distância no leitor ${r.name}: ${err.message}`;
          });
        }
      }
      await this._ackCommand(cmd.id);
      return;
    }
    if (cmd.type === 'import_controlid') {
      if (typeof this.importService?.syncUsersFromControlId === 'function') {
        try {
          await this.importService.syncUsersFromControlId();
          const links = this.store.all(
            'SELECT id, controlid_user_id, face_registered FROM members WHERE controlid_user_id IS NOT NULL OR face_registered = 1',
          );
          await this.fetchFn(`${this.cloudUrl}/api/edge/controlid-users`, {
            method: 'POST',
            headers: this._headers({ 'Content-Type': 'application/json' }),
            body: JSON.stringify({ links }),
            signal: AbortSignal.timeout(15000),
          });
        } catch (err) {
          this.lastError = `Erro ao importar Control iD: ${err.message}`;
        }
      }
    }
  }

  async _connectCommandStream() {
    if (this._stopped || !this.cloudUrl || !this.token) return;
    this._abortController = new AbortController();
    try {
      const res = await this.fetchFn(`${this.cloudUrl}/api/edge/commands`, {
        method: 'GET',
        headers: this._headers({ Accept: 'text/event-stream' }),
        signal: this._abortController.signal,
      });
      if (!res.ok || !res.body) {
        throw new Error(`Stream de comandos indisponível (${res.status})`);
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      while (!this._stopped) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let idx;
        while ((idx = buffer.indexOf('\n\n')) !== -1) {
          const frame = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          const dataLine = frame
            .split('\n')
            .find((l) => l.startsWith('data:'));
          if (dataLine) {
            let cmd;
            try {
              cmd = JSON.parse(dataLine.slice(5).trim());
            } catch {
              continue; // ignore malformed SSE frame
            }
            try {
              await this._handleCommand(cmd);
            } catch (err) {
              this.lastError = `Erro ao processar comando (${cmd?.type || 'desconhecido'}): ${err.message}`;
            }
          }
        }
      }
    } catch (err) {
      if (!this._stopped && err?.name !== 'AbortError') {
        this.lastError = err.message;
      }
    } finally {
      this._abortController = null;
      if (!this._stopped) {
        this._reconnectTimer = setTimeout(() => {
          this._reconnectTimer = null;
          this._connectCommandStream();
        }, this.reconnectDelayMs);
        this._reconnectTimer.unref?.();
      }
    }
  }

  start() {
    if (!this.cloudUrl || !this.token) return;
    this.stop();
    this._stopped = false;
    this.syncOnce();
    this._syncTimer = setInterval(() => {
      this.syncOnce();
    }, this.syncIntervalMs);
    this._syncTimer.unref?.();
    this._logSyncTimer = setInterval(() => {
      this.syncLogsOnly();
    }, this.logSyncIntervalMs);
    this._logSyncTimer.unref?.();
    this._connectCommandStream();
  }

  stop() {
    this._stopped = true;
    if (this._syncTimer) {
      clearInterval(this._syncTimer);
      this._syncTimer = null;
    }
    if (this._logSyncTimer) {
      clearInterval(this._logSyncTimer);
      this._logSyncTimer = null;
    }
    if (this._reconnectTimer) {
      clearTimeout(this._reconnectTimer);
      this._reconnectTimer = null;
    }
    if (this._abortController) {
      try {
        this._abortController.abort();
      } catch {}
      this._abortController = null;
    }
  }
}
