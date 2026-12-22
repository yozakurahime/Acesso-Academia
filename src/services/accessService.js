import fs from 'node:fs';
import path from 'node:path';
import { GymService } from './gymService.js';
import { PartnerService, normalizePartnerInput } from './partnerService.js';
import { buildPaymentReceiptPayload, printReceiptToWindowsPrinter } from './receiptPrinterService.js';
import { DeviceService } from './deviceService.js';
import { matchesDeviceIdentity } from './controlIdClient.js';
import { fitnessToday, memberStreak, monthlyVisits, receptionFitnessSummary, weeklyGoal, weeklyVisits } from './fitnessProgress.js';
import { calculatePaymentFee, resolvePaymentChannel } from './feeUtils.js';
import { readMemberProfilePhotoBuffer, readMemberProfilePhotoDataUrl, saveMemberProfilePhoto } from '../photoStorage.js';
import { autoEnrollTotalpassAquaticClass } from './aquaticClassMatcher.js';

function withoutPortalCredentials(member) {
  if (!member) return member;
  const { portal_password_hash, portal_invite_hash, portal_invite_expires_at, ...safe } = member;
  return safe;
}

const ACCESS_ROLES = ['student', 'user', 'instructor', 'staff'];
export const ALLOWED_FREEZE_DAYS = [7, 14, 30, 60, 90];
export const MAX_FREEZES_PER_MONTH = 2;

const RECEPTION_EXIT_LABEL = 'Saída registrada (Recepção)';
const RECEPTION_ENTRY_LABEL = 'Entrada registrada (Recepção)';
// A liberação manual (código 12) já conta como passagem; o registro de quem entrou não pode contar de novo.
const NOT_RECEPTION_ENTRY = `COALESCE(event_label, '') <> '${RECEPTION_ENTRY_LABEL}'`;

const EVENT_LABELS = {
  1: 'Equipamento inválido',
  2: 'Parâmetros inválidos',
  3: 'Não identificado',
  4: 'Identificação pendente',
  5: 'Tempo esgotado',
  6: 'Acesso negado',
  7: 'Acesso autorizado',
  8: 'Acesso pendente',
  11: 'Acesso por botoeira',
  12: 'Acesso por interface web',
  13: 'Desistência de passagem',
};

function addDays(isoDate, days) {
  const base = new Date(`${isoDate}T12:00:00Z`);
  base.setUTCDate(base.getUTCDate() + days);
  return base.toISOString().slice(0, 10);
}

export class AccessService {
  constructor(store, controlId, toletus = null) {
    this.store = store;
    this.controlId = controlId;
    this.toletus = toletus;
    this.turnstileDisplay = null;
    this.turnstileDisplayId = 0;
    this.faceMirrorState = null;
    this._turnstileListeners = new Set();
    this._turnstileDeniedListeners = new Set();
    this._accessLogListeners = new Set();
    this._partnerRequestListeners = new Set();
    this._hardwareListeners = new Set();
    this._faceInFlight = new Map();
    this._verifiedDeviceUsers = new Map();
    this._capacityLock = Promise.resolve();
  }

  async _withCapacityLock(fn) {
    const prev = this._capacityLock;
    let release;
    this._capacityLock = new Promise((resolve) => {
      release = resolve;
    });
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  _invalidateDeviceUserCache(deviceId = null) {
    if (deviceId != null) {
      const numericId = Number(deviceId);
      this._verifiedDeviceUsers.delete(numericId);
      const suffix = `:${numericId}`;
      for (const key of this._verifiedDeviceUsers.keys()) {
        if (typeof key === 'string' && key.endsWith(suffix)) {
          this._verifiedDeviceUsers.delete(key);
        }
      }
      return;
    }
    this._verifiedDeviceUsers.clear();
  }

  _getSecondaryControlIdClients() {
    if (typeof this.controlId?.forDevice !== 'function') return [];
    const primaryCfg = this.controlId.getConfig?.() || {};
    const settings = this.store.getSettings?.() || {};
    const primaryIp = String(primaryCfg.ip || settings.controlid_ip || '').trim();
    const primaryPort = Number(primaryCfg.port || settings.controlid_port || 80);
    const rows = this.store.all("SELECT * FROM readers WHERE active = 1 AND COALESCE(brand, 'controlid') = 'controlid' ORDER BY id ASC");
    if (rows.length <= 1) return [];
    return rows
      .slice(1)
      .filter((r) => !(String(r.ip || '').trim() === primaryIp && Number(r.port || 80) === primaryPort))
      .map((r) => ({ reader: r, client: this.controlId.forDevice(r) }));
  }

  getTurnstileDisplay() {
    const event = this.turnstileDisplay;
    const remainingMs = event ? event.expiresAt - Date.now() : 0;
    if (remainingMs <= 0) return null;
    const { expiresAt, ...display } = event;
    return { ...display, remainingMs };
  }

  setFaceMirror({ active = false, memberName = null, frame = null, captured = false } = {}) {
    if (!active) {
      this.faceMirrorState = null;
      return null;
    }
    const safeFrame = typeof frame === 'string' &&
      /^data:image\/(jpeg|jpg|png|webp);base64,[A-Za-z0-9+/=]+$/i.test(frame) &&
      frame.length <= 250_000
      ? frame
      : null;
    if (!safeFrame) return this.faceMirrorState;
    this.faceMirrorState = {
      active: true,
      memberName: memberName ? String(memberName).trim().slice(0, 80) : null,
      frame: safeFrame,
      captured: Boolean(captured),
      updatedAt: Date.now(),
    };
    return this.faceMirrorState;
  }

  getFaceMirror() {
    if (!this.faceMirrorState) return null;
    if (Date.now() - this.faceMirrorState.updatedAt > 15000) {
      this.faceMirrorState = null;
      return null;
    }
    return this.faceMirrorState;
  }

  getTurnstileKioskDisplay() {
    const base = this.getTurnstileDisplay();
    if (!base) {
      const mirror = this.getFaceMirror();
      return mirror ? { outcome: 'face_mirror', ...mirror } : null;
    }
    const extra = this.turnstileDisplayKioskExtra?.id === base.id ? this.turnstileDisplayKioskExtra : {};
    return { ...base, ...extra };
  }

  _buildKioskExtra(id, outcome, { member = null, today = fitnessToday(), preview = false, direction = null, totalMs = null } = {}) {
    const occ = this.getCurrentOccupancy();
    const extra = {
      id,
      totalMs: Number.isFinite(Number(totalMs)) && Number(totalMs) > 0
        ? Number(totalMs)
        : (outcome === 'allowed' && !preview ? 8000 : 6000),
      occupancyInfo: { count: occ.count, maxCapacity: occ.maxCapacity },
    };
    if (direction) extra.direction = direction;
    if (!member) return extra;

    const firstName = String(member.name || '').trim().split(/\s+/, 1)[0] || null;
    extra.firstName = firstName;
    extra.fullName = member.name || null;
    extra.photo = readMemberProfilePhotoDataUrl(this.store, member.id, member.profile_photo) || null;
    extra.accessRole = member.access_role || 'student';
    extra.isVisitor = Boolean(member.is_visitor);

    if (preview && outcome === 'allowed') {
      extra.planName = 'Plano Mensal';
      extra.daysRemaining = 4;
      extra.validUntil = addDays(today, 4);
      extra.inGrace = false;
      extra.streak = 5;
      extra.monthlyVisits = 12;
      extra.returning = false;
      extra.nearGoal = false;
      extra.workoutSummary = { title: 'Treino A — Superiores', goal: 'Hipertrofia', exerciseCount: 6 };
      return extra;
    }

    if (member.id) {
      if (!extra.photo && !('profile_photo' in member)) {
        const stored = this.store.get('SELECT profile_photo FROM members WHERE id = ?', [member.id])?.profile_photo || null;
        extra.photo = readMemberProfilePhotoDataUrl(this.store, member.id, stored);
      }
      if (!extra.photo) {
        try {
          const photoPath = this.getPhotoPath(member.id, member);
          if (photoPath && fs.existsSync(photoPath)) {
            const buf = fs.readFileSync(photoPath);
            if (buf.length > 0 && buf.length <= 1024 * 1024) {
              extra.photo = `data:image/jpeg;base64,${buf.toString('base64')}`;
            }
          }
        } catch {}
      }
      const enrollment = this.getPlanEnrollment(member.id);
      const validUntil = enrollment?.ends_on || member.valid_until || null;
      const planName = enrollment?.plan_name || member.plan_name || null;
      extra.planName = planName;
      extra.validUntil = validUntil;
      if (validUntil && /^\d{4}-\d{2}-\d{2}/.test(validUntil)) {
        const d1 = new Date(`${today}T12:00:00Z`);
        const d2 = new Date(`${validUntil.slice(0, 10)}T12:00:00Z`);
        const diffDays = Math.round((d2 - d1) / 86400000);
        extra.daysRemaining = diffDays;
        extra.inGrace = Boolean(diffDays < 0 && outcome === 'allowed');
      }
      const wk = this.store.get(
        'SELECT id, title, goal FROM workouts WHERE member_id = ? AND active = 1 ORDER BY id DESC LIMIT 1',
        [member.id],
      );
      if (wk) {
        const exCount = this.store.get('SELECT COUNT(*) AS c FROM workout_exercises WHERE workout_id = ?', [wk.id])?.c || 0;
        extra.workoutSummary = { title: wk.title, goal: wk.goal || null, exerciseCount: exCount };
      }
      if (outcome === 'allowed' && (member.access_role || 'student') === 'student' && !member.is_visitor) {
        const streak = memberStreak(this.store, member.id, today);
        const monthVisits = monthlyVisits(this.store, member.id, today);
        const weekVisits = weeklyVisits(this.store, member.id, today);
        const goal = weeklyGoal(this.store, member.id);
        const lastVisitBeforeToday = this.store.get(
          `SELECT substr(MAX(occurred_at), 1, 10) AS last_day
           FROM access_logs
           WHERE member_id = ? AND event_code = 7
             AND event_label IN ('Acesso autorizado (FaceID)', 'Entrada autorizada (FaceID)', 'Saída autorizada (FaceID)', 'Entrada/Saída autorizada (FaceID)')
             AND occurred_at < ?`,
          [member.id, today],
        )?.last_day;
        const returningCutoff = addDays(today, -14);
        extra.streak = streak;
        extra.monthlyVisits = monthVisits.length;
        extra.returning = Boolean(lastVisitBeforeToday && lastVisitBeforeToday <= returningCutoff);
        extra.nearGoal = Boolean(goal > 1 && weekVisits.length === goal - 1);
      }
    }
    return extra;
  }

  getCurrentOccupancy() {
    const today = fitnessToday();
    const settings = this.store.getSettings() || {};
    const devices = new DeviceService(this.store, this.controlId, this.toletus);
    const turnstile = typeof devices.getPrimaryTurnstile === 'function' ? devices.getPrimaryTurnstile() : null;
    const freeSide = settings.turnstile_free_side && settings.turnstile_free_side !== 'none'
      ? settings.turnstile_free_side
      : (turnstile?.free_side || settings.turnstile_free_side || 'none');
    const maxCap = Number(settings.max_capacity || 0) || 0;

    if (freeSide === 'exit') {
      const logs = this.store.all(
        `SELECT l.member_id, m.name, l.event_label, l.occurred_at
         FROM access_logs l
         JOIN members m ON m.id = l.member_id
         WHERE l.event_code = 7 AND l.member_id IS NOT NULL
           AND substr(l.occurred_at, 1, 10) = ?
           AND l.occurred_at >= datetime('now', 'localtime', '-90 minutes')
         ORDER BY l.occurred_at ASC, l.id ASC`,
        [today],
      );
      const byMember = new Map();
      for (const row of logs) {
        let entry = byMember.get(row.member_id);
        if (!entry) {
          entry = { id: row.member_id, name: row.name, enteredAt: row.occurred_at, lastLabel: '' };
          byMember.set(row.member_id, entry);
        }
        entry.lastLabel = String(row.event_label || '');
        if (!/^Sa[ií]da\b/i.test(entry.lastLabel)) {
          entry.enteredAt = row.occurred_at;
        }
      }
      const members = Array.from(byMember.values())
        .filter((entry) => !/^Sa[ií]da\b/i.test(entry.lastLabel || ''))
        .sort((a, b) => String(a.name || '').localeCompare(String(b.name || ''), 'pt-BR'))
        .map((entry) => ({ id: entry.id, name: entry.name, enteredAt: entry.enteredAt }));
      return {
        count: members.length,
        maxCapacity: maxCap > 0 ? maxCap : null,
        members,
      };
    }

    const logs = this.store.all(
      `SELECT l.member_id, m.name, l.event_label, l.occurred_at
       FROM access_logs l
       JOIN members m ON m.id = l.member_id
       WHERE l.event_code = 7 AND l.member_id IS NOT NULL
         AND substr(l.occurred_at, 1, 10) = ?
       ORDER BY l.occurred_at ASC, l.id ASC`,
      [today],
    );
    const byMember = new Map();
    for (const row of logs) {
      let entry = byMember.get(row.member_id);
      if (!entry) {
        entry = { id: row.member_id, name: row.name, inside: false, enteredAt: row.occurred_at };
        byMember.set(row.member_id, entry);
      }
      const label = String(row.event_label || '');
      if (/^Sa[ií]da\b/i.test(label)) {
        entry.inside = false;
      } else if (/^Entrada\b(?!\s*\/\s*Sa[ií]da)/i.test(label)) {
        if (!entry.inside) entry.enteredAt = row.occurred_at;
        entry.inside = true;
      } else {
        entry.inside = !entry.inside;
        if (entry.inside) entry.enteredAt = row.occurred_at;
      }
    }
    const members = Array.from(byMember.values())
      .filter((entry) => entry.inside)
      .sort((a, b) => String(a.name || '').localeCompare(String(b.name || ''), 'pt-BR'))
      .map((entry) => ({ id: entry.id, name: entry.name, enteredAt: entry.enteredAt }));
    return {
      count: members.length,
      maxCapacity: maxCap > 0 ? maxCap : null,
      members,
    };
  }

  markMemberExited(memberId) {
    return this._recordReceptionPassage(memberId, RECEPTION_EXIT_LABEL);
  }

  /** Identifica quem passou depois de uma liberação manual, que por si só fica anônima no histórico. */
  markMemberEntered(memberId) {
    return this._recordReceptionPassage(memberId, RECEPTION_ENTRY_LABEL);
  }

  _recordReceptionPassage(memberId, label) {
    const member = this.getMember(memberId);
    if (!member) {
      throw Object.assign(new Error('Aluno não encontrado.'), { statusCode: 404 });
    }
    this.store.run(
      `INSERT INTO access_logs (controlid_user_id, member_id, member_name, event_code, event_label, occurred_at)
       VALUES (?, ?, ?, 7, ?, datetime('now', 'localtime'))`,
      [member.controlid_user_id || null, member.id, member.name, label],
    );
    const latest = this.store.get(
      'SELECT member_id, member_name, event_code, event_label, occurred_at FROM access_logs WHERE member_id = ? ORDER BY id DESC LIMIT 1',
      [member.id],
    );
    this.emitAccessLog({ latest });
    return {
      ok: true,
      memberId: member.id,
      occupancy: this.getCurrentOccupancy(),
    };
  }

  onTurnstileRelease(listener) {
    if (typeof listener !== 'function') return () => {};
    this._turnstileListeners.add(listener);
    return () => this._turnstileListeners.delete(listener);
  }

  onTurnstileDenied(listener) {
    if (typeof listener !== 'function') return () => {};
    this._turnstileDeniedListeners.add(listener);
    return () => this._turnstileDeniedListeners.delete(listener);
  }

  onAccessLog(listener) {
    if (typeof listener !== 'function') return () => {};
    this._accessLogListeners.add(listener);
    return () => this._accessLogListeners.delete(listener);
  }

  emitAccessLog(payload = {}) {
    for (const listener of this._accessLogListeners) {
      try {
        listener(payload);
      } catch {
        // Ignora falha de cliente SSE desconectado.
      }
    }
  }

  onHardwareAlert(listener) {
    if (typeof listener !== 'function') return () => {};
    this._hardwareListeners.add(listener);
    return () => this._hardwareListeners.delete(listener);
  }

  emitHardwareAlert(type, payload = {}) {
    for (const listener of this._hardwareListeners) {
      try {
        listener(type, payload);
      } catch {
        // Ignora falha de cliente SSE desconectado.
      }
    }
  }

  onPartnerRequest(listener) {
    if (typeof listener !== 'function') return () => {};
    this._partnerRequestListeners.add(listener);
    return () => this._partnerRequestListeners.delete(listener);
  }

  _emitPartnerRequest(type, payload) {
    for (const listener of this._partnerRequestListeners) {
      try {
        listener(type, payload);
      } catch {
        // Ignora falha de cliente SSE desconectado.
      }
    }
  }

  createOrTouchPartnerRequest(member) {
    if (!member?.id || !member?.partner_provider) return null;
    const today = this.store.get("SELECT date('now', 'localtime') AS today").today;
    const existing = this.store.get(
      `SELECT id FROM partner_access_requests
       WHERE member_id = ? AND provider = ? AND request_date = ? AND status = 'pending'
       ORDER BY id DESC LIMIT 1`,
      [member.id, member.partner_provider, today],
    );
    let reqId = existing?.id || null;
    if (reqId) {
      this.store.run(
        "UPDATE partner_access_requests SET created_at = datetime('now', 'localtime') WHERE id = ?",
        [reqId],
      );
    } else {
      const res = this.store.run(
        `INSERT INTO partner_access_requests (member_id, provider, status, request_date, created_at)
         VALUES (?, ?, 'pending', ?, datetime('now', 'localtime'))`,
        [member.id, member.partner_provider, today],
      );
      reqId = Number(res.lastInsertRowid);
    }
    const row = this.store.get(
      `SELECT r.*, m.name AS member_name, m.document AS member_document, m.wellhub_id, m.phone AS member_phone
       FROM partner_access_requests r
       JOIN members m ON m.id = r.member_id
       WHERE r.id = ?`,
      [reqId],
    );
    if (row) this._emitPartnerRequest('partner_request', row);
    return row;
  }

  /**
   * Alunos identificados na catraca (ou no check-in do convênio) nos últimos minutos e que
   * ainda estão sem telefone, CPF ou FaceID, para a recepção completar enquanto estão na academia.
   */
  listRecentIncompleteRegistrations({ minutes = 90 } = {}) {
    // O edge não recebe telefone nem CPF da nuvem: lá todos pareceriam incompletos.
    if (String(process.env.EDGE_ROLE || '').trim().toLowerCase() === 'edge') return [];
    const since = `-${Math.max(1, Math.floor(Number(minutes) || 90))} minutes`;
    const rows = this.store.all(
      `SELECT m.id, m.name, m.phone, m.document, m.face_registered, m.partner_provider, MAX(v.at) AS passed_at
       FROM (
         SELECT member_id, occurred_at AS at FROM access_logs
         WHERE event_code = 7 AND member_id IS NOT NULL
           AND occurred_at >= datetime('now', 'localtime', ?)
           AND event_label NOT LIKE 'Saída%'
         UNION ALL
         SELECT member_id, created_at AS at FROM partner_checkins
         WHERE member_id IS NOT NULL AND status = 'validated'
           AND created_at >= datetime('now', 'localtime', ?)
       ) v
       JOIN members m ON m.id = v.member_id
       WHERE COALESCE(m.access_role, 'student') = 'student' AND COALESCE(m.is_visitor, 0) = 0
       GROUP BY m.id
       ORDER BY passed_at DESC, m.id DESC`,
      [since, since],
    );
    return rows
      .map((m) => {
        const missing = [];
        if (String(m.phone || '').replace(/\D+/g, '').length < 10) missing.push('phone');
        if (m.partner_provider !== 'wellhub' && !String(m.document || '').trim()) missing.push('document');
        if (!m.face_registered) missing.push('face');
        return { id: m.id, name: m.name, passed_at: m.passed_at, missing };
      })
      .filter((m) => m.missing.length > 0);
  }

  listPendingPartnerRequests() {
    const today = this.store.get("SELECT date('now', 'localtime') AS today").today;
    return this.store.all(
      `SELECT r.*, m.name AS member_name, m.document AS member_document, m.wellhub_id, m.phone AS member_phone
       FROM partner_access_requests r
       JOIN members m ON m.id = r.member_id
       WHERE r.request_date = ? AND r.status = 'pending'
       ORDER BY r.id DESC`,
      [today],
    );
  }

  async approvePartnerRequest(requestId) {
    const id = Number(requestId);
    const req = this.store.get(
      `SELECT r.*, m.name AS member_name, m.document AS member_document, m.wellhub_id
       FROM partner_access_requests r
       JOIN members m ON m.id = r.member_id
       WHERE r.id = ?`,
      [id],
    );
    if (!req) {
      const err = new Error('Solicitação de convênio não encontrada.');
      err.statusCode = 404;
      throw err;
    }
    this.store.run(
      "UPDATE partner_access_requests SET status = 'approved', resolved_at = datetime('now', 'localtime') WHERE id = ?",
      [id],
    );
    const identifier = req.provider === 'wellhub' ? req.wellhub_id : req.member_document;
    const checkin = new PartnerService(this.store).recordCheckin({
      provider: req.provider,
      memberId: req.member_id,
      identifier: identifier || String(req.member_id),
      source: 'reception',
    });
    const isCloudRole = String(process.env.EDGE_ROLE || '').trim().toLowerCase() === 'cloud';
    if (isCloudRole && this.edgeCloudHub) {
      this.edgeCloudHub.enqueueCommand('sync_needed', { memberId: req.member_id });
    } else {
      const updatedMember = this.getMember(req.member_id);
      if (updatedMember) {
        await this.trySyncMemberToDevice(updatedMember).catch(() => {});
      }
    }
    this._emitPartnerRequest('partner_request_resolved', { id, member_id: req.member_id, status: 'approved' });
    return { approved: true, requestId: id, checkin, releaseError: null };
  }

  async syncWellhubExtensionCheckins(items = [], provider = 'wellhub') {
    const targetProvider = String(provider || 'wellhub').trim().toLowerCase() === 'totalpass' ? 'totalpass' : 'wellhub';
    const list = Array.isArray(items) ? items : [];
    const partnerService = new PartnerService(this.store);
    const normalizeName = (v) =>
      String(v || '')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .replace(/\s+/g, ' ')
        .trim();
    const normalizePhonetic = (v) =>
      normalizeName(v)
        .replace(/\b(da|de|do|das|dos|e)\b/g, ' ')
        .replace(/ph/g, 'f')
        .replace(/y/g, 'i')
        .replace(/z/g, 's')
        .replace(/([a-z])\1+/g, '$1')
        .replace(/\s+/g, ' ')
        .trim();

    const candidates = this.store.all(
      `SELECT id, name, document, partner_provider, wellhub_id, modality_id, status, access_role
       FROM members
       WHERE access_role = 'student' AND status <> 'blocked'
       ORDER BY CASE WHEN partner_provider = ? THEN 0 ELSE 1 END, id ASC`,
      [targetProvider],
    );
    const modalitiesList = this.store.all('SELECT id, name FROM modalities');
    const resolveModalityId = (rawModality) => {
      const targetMod = normalizeName(rawModality);
      if (!targetMod) return null;
      const exact = modalitiesList.find((m) => normalizeName(m.name) === targetMod);
      if (exact) return exact.id;
      const partial = modalitiesList.find((m) => {
        const normMod = normalizeName(m.name);
        return normMod && (targetMod.includes(normMod) || normMod.includes(targetMod));
      });
      return partial ? partial.id : null;
    };

    const matched = [];
    const unmatched = [];
    const createdMembers = [];
    const seenMemberIds = new Set();

    const uiLabelRegex = /^(?:tempo restante.*|restante para confirmar|expira em.*|check-ins?\s+(?:confirmados?|validados?|pendentes?|para\s+(?:confirmar|validar))|validados hoje|aguardando\s+(?:confirmacao|validacao)|confirmar\s+check-?in|validar\s+check-?in|nenhum check-?in.*)$/i;

    for (const rawItem of list) {
      const name = String(rawItem?.name || '').trim();
      const wellhubId = String(rawItem?.wellhub_id || '').trim() || null;
      const cpfRaw = String(rawItem?.cpf || rawItem?.document || '').replace(/\D/g, '');
      if (!name && !wellhubId && !cpfRaw) continue;
      if (name && uiLabelRegex.test(normalizeName(name))) continue;

      let member = targetProvider === 'wellhub' && wellhubId
        ? partnerService.findMemberByPartner('wellhub', wellhubId)
        : null;
      if (!member && targetProvider === 'totalpass' && cpfRaw.length === 11) {
        member = partnerService.findMemberByPartner('totalpass', cpfRaw);
      }
      if (!member && name) {
        const target = normalizeName(name);
        member = candidates.find((c) => normalizeName(c.name) === target) || null;
        if (!member) {
          const targetPh = normalizePhonetic(name);
          if (targetPh.includes(' ')) {
            const phProviderMatches = candidates.filter((c) => c.partner_provider === targetProvider && normalizePhonetic(c.name) === targetPh);
            if (phProviderMatches.length === 1) {
              member = phProviderMatches[0];
            } else if (phProviderMatches.length === 0) {
              const phAllMatches = candidates.filter((c) => normalizePhonetic(c.name) === targetPh);
              if (phAllMatches.length === 1) member = phAllMatches[0];
            }
          }
        }
        if (!member) {
          const targetTokens = target.split(' ').filter((t) => t.length >= 2);
          if (targetTokens.length >= 2) {
            const matchesTokensInOrder = (fullName) => {
              const norm = normalizeName(fullName);
              if (norm.startsWith(`${target} `)) return true;
              const fullTokens = norm.split(' ');
              let idx = 0;
              for (const tok of targetTokens) {
                while (idx < fullTokens.length && fullTokens[idx] !== tok) idx += 1;
                if (idx >= fullTokens.length) return false;
                idx += 1;
              }
              return true;
            };
            const providerMatches = candidates.filter((c) => c.partner_provider === targetProvider && matchesTokensInOrder(c.name));
            if (providerMatches.length === 1) {
              member = providerMatches[0];
            } else if (providerMatches.length === 0) {
              const allMatches = candidates.filter((c) => matchesTokensInOrder(c.name));
              if (allMatches.length === 1) member = allMatches[0];
            }
          }
        }
      }

      const matchedModalityId = resolveModalityId(rawItem?.modality);
      let createdNow = false;
      let backfilledCpf = false;
      if (member && targetProvider === 'totalpass' && cpfRaw.length === 11 && !String(member.document || '').trim()) {
        try {
          const gym = new GymService(this.store);
          const formattedCpf = gym.assertValidAndUniqueCpf(cpfRaw, member.id);
          this.store.run(
            "UPDATE members SET document = ?, updated_at = datetime('now', 'localtime') WHERE id = ?",
            [formattedCpf, member.id],
          );
          member.document = formattedCpf;
          backfilledCpf = true;
        } catch {
          // Ignora se CPF inválido ou já vinculado a outro aluno
        }
      }
      if (!member) {
        const cleanTokens = normalizeName(name).split(' ').filter((t) => t.length >= 2);
        const canAutoCreate = Boolean(name && (cleanTokens.length >= 2 || (targetProvider === 'totalpass' && cpfRaw.length === 11)));
        if (canAutoCreate) {
          try {
            const providerLabel = targetProvider === 'wellhub' ? 'Wellhub' : 'TotalPass';
            const created = await this.createMember({
              name,
              document: cpfRaw.length === 11 ? cpfRaw : null,
              partner_provider: targetProvider,
              wellhub_id: targetProvider === 'wellhub' ? wellhubId : null,
              modality_id: matchedModalityId,
              access_role: 'student',
              notes: `Cadastro automático via check-in ${providerLabel} (solicitar foto facial).`,
            });
            member = created;
            candidates.push({
              id: created.id,
              name: created.name,
              document: created.document,
              partner_provider: created.partner_provider,
              wellhub_id: created.wellhub_id,
              modality_id: created.modality_id || null,
              status: created.status,
              access_role: created.access_role,
            });
            createdNow = true;
            createdMembers.push({
              member_id: created.id,
              name: created.name,
              document: created.document || null,
              provider: targetProvider,
            });
            this._emitPartnerRequest('partner_new_member_photo', {
              member_id: created.id,
              member_name: created.name,
              document: created.document || null,
              provider: targetProvider,
              created_at: new Date().toISOString(),
            });
          } catch {
            // Se falhar (ex. documento inválido/colisão), cai em unmatched normalmente
          }
        }
      }

      if (!member) {
        unmatched.push({ name: name || wellhubId || cpfRaw, wellhub_id: wellhubId });
        continue;
      }
      if (!createdNow) {
        if (targetProvider === 'wellhub' && wellhubId && !member.wellhub_id) {
          try {
            this.store.run(
              "UPDATE members SET wellhub_id = ? WHERE id = ? AND (wellhub_id IS NULL OR wellhub_id = '')",
              [wellhubId, member.id],
            );
            member.wellhub_id = wellhubId;
          } catch {}
        }
        if (matchedModalityId && !member.modality_id) {
          try {
            this.store.run('UPDATE members SET modality_id = ? WHERE id = ? AND modality_id IS NULL', [matchedModalityId, member.id]);
            member.modality_id = matchedModalityId;
          } catch {}
        }
      }
      if (seenMemberIds.has(member.id)) continue;
      seenMemberIds.add(member.id);

      const alreadyChecked = partnerService.hasCheckinToday(member.id, targetProvider);
      const checkin = partnerService.recordCheckin({
        provider: targetProvider,
        memberId: member.id,
        identifier: targetProvider === 'wellhub'
          ? (member.wellhub_id || wellhubId || member.name)
          : (member.document || cpfRaw || member.name),
        source: 'extension',
        externalId: rawItem?.external_id || null,
        rawPayload: rawItem,
      });

      const pendingReq = this.store.get(
        `SELECT id FROM partner_access_requests
         WHERE member_id = ? AND provider = ? AND request_date = date('now', 'localtime') AND status = 'pending'
         ORDER BY id DESC LIMIT 1`,
        [member.id, targetProvider],
      );
      if (pendingReq) {
        this.store.run(
          "UPDATE partner_access_requests SET status = 'approved', resolved_at = datetime('now', 'localtime') WHERE id = ?",
          [pendingReq.id],
        );
        this._emitPartnerRequest('partner_request_resolved', {
          id: pendingReq.id,
          member_id: member.id,
          status: 'approved',
        });
      }

      if (!alreadyChecked || pendingReq || backfilledCpf) {
        const fullMember = this.getMember(member.id);
        if (fullMember) {
          this.scheduleMemberSync(fullMember);
        }
      }

      let aquaticEnrollment = null;
      if (targetProvider === 'totalpass') {
        aquaticEnrollment = autoEnrollTotalpassAquaticClass(this.store, {
          memberId: member.id,
          modalityText: rawItem?.modality || '',
          timeText: rawItem?.time_text || '',
          checkinDate: checkin?.checkin_date || null,
        });
        if (aquaticEnrollment?.enrolled && aquaticEnrollment.overCapacity) {
          console.warn(
            `[TOTALPASS AQUÁTICAS] Aluno #${member.id} (${member.name}) incluído em ${aquaticEnrollment.className} com vaga excedente (${aquaticEnrollment.enrolledCount}/${aquaticEnrollment.capacity}).`,
          );
        }
      }

      matched.push({
        member_id: member.id,
        name: member.name,
        already_checked: alreadyChecked,
        approved_request: Boolean(pendingReq),
        created_member: createdNow,
        checkin_id: checkin?.id || null,
        aquatic_enrollment: aquaticEnrollment?.enrolled ? aquaticEnrollment : null,
      });
    }

    return {
      ok: true,
      syncedCount: matched.filter((m) => !m.already_checked || m.approved_request).length,
      createdCount: createdMembers.length,
      createdMembers,
      matched,
      unmatched,
    };
  }

  cancelPartnerRequest(requestId) {
    const id = Number(requestId);
    const req = this.store.get('SELECT * FROM partner_access_requests WHERE id = ?', [id]);
    if (!req) {
      const err = new Error('Solicitação de convênio não encontrada.');
      err.statusCode = 404;
      throw err;
    }
    this.store.run(
      "UPDATE partner_access_requests SET status = 'cancelled', resolved_at = datetime('now', 'localtime') WHERE id = ?",
      [id],
    );
    this._emitPartnerRequest('partner_request_resolved', { id, member_id: req.member_id, status: 'cancelled' });
    return { cancelled: true, requestId: id };
  }

  resolveMemberPlanLabel(member) {
    if (!member) return null;
    if (member.partner_provider === 'wellhub') return 'Wellhub';
    if (member.partner_provider === 'totalpass') return 'TotalPass';
    if (Number(member.is_visitor) === 1 || member.is_visitor === true) return 'Visitante';
    if (member.access_role && member.access_role !== 'student') return 'Equipe';
    if (member.plan_name) return String(member.plan_name).trim() || null;
    if (member.id) {
      const enrollment = this.getPlanEnrollment(member.id);
      if (enrollment?.plan_name) return enrollment.plan_name;
    }
    if (member.plan_id) {
      const plan = this.store.get('SELECT name FROM plans WHERE id = ?', [member.plan_id]);
      if (plan?.name) return plan.name;
    }
    return null;
  }

  _selectAccessLogs(limit = 50) {
    return this.store.all(
      `SELECT l.*,
        CASE
          WHEN m.partner_provider = 'wellhub' THEN 'Wellhub'
          WHEN m.partner_provider = 'totalpass' THEN 'TotalPass'
          WHEN m.is_visitor = 1 THEN 'Visitante'
          WHEN m.access_role IS NOT NULL AND m.access_role <> 'student' THEN 'Equipe'
          ELSE COALESCE(ep.name, p.name)
        END AS plan_label,
        m.partner_provider AS partner_provider
       FROM access_logs l
       LEFT JOIN members m ON m.id = l.member_id
       LEFT JOIN plan_enrollments e ON e.member_id = m.id
       LEFT JOIN plans ep ON ep.id = e.plan_id
       LEFT JOIN plans p ON p.id = m.plan_id
       ORDER BY l.id DESC
       LIMIT ?`,
      [limit],
    );
  }

  publishTurnstileDisplay(outcome, { member = null, reason = null, preview = false, progress = null, occupancy = null, source = null, direction = null, releaseSeconds = null } = {}) {
    if (String(direction || '').trim().toLowerCase() === 'exit') return;
    const today = fitnessToday();
    const settings = this.store.getSettings() || {};
    const maxCap = Number(settings.max_capacity || 0);
    let totalMs = 6000;
    if (outcome === 'allowed' && !preview) {
      const activeTurnstileSeconds = Number(
        this.store.get('SELECT release_seconds FROM turnstiles WHERE active = 1 ORDER BY id ASC LIMIT 1')?.release_seconds || 0,
      );
      const configuredSeconds = Number(releaseSeconds) > 0
        ? Number(releaseSeconds)
        : Number(settings.turnstile_release_seconds) > 0
          ? Number(settings.turnstile_release_seconds)
          : (activeTurnstileSeconds > 0 ? activeTurnstileSeconds : 8);
      totalMs = Math.max(1000, Math.round(configuredSeconds * 1000));
    }
    const display = {
      id: ++this.turnstileDisplayId,
      outcome,
      expiresAt: Date.now() + totalMs,
    };
    if (occupancy != null || maxCap > 0) {
      display.occupancy = occupancy ?? this.getCurrentOccupancy().count;
    }

    if (outcome === 'allowed' && member) {
      display.firstName = member.name.trim().split(/\s+/, 1)[0];
      display.planLabel = this.resolveMemberPlanLabel(member);
      display.partnerProvider = member.partner_provider || null;
      if (typeof member.birth_date === 'string' && member.birth_date.length >= 10 && member.birth_date.slice(5, 10) === today.slice(5, 10)) {
        display.isBirthday = true;
      }
    }
    if (outcome === 'denied' && reason) display.reason = reason;
    if (progress) display.progress = progress;
    if (preview) display.preview = true;

    this.turnstileDisplay = display;
    this.turnstileDisplayKioskExtra = this._buildKioskExtra(display.id, outcome, { member, today, preview, direction, totalMs });

    if (outcome === 'allowed' && !preview && this._turnstileListeners.size > 0) {
      const releaseEvent = {
        id: display.id,
        memberId: member?.id || null,
        memberName: member?.name || 'Recepção (liberação manual)',
        accessRole: member?.access_role || (member ? 'student' : 'manual'),
        planLabel: display.planLabel ?? this.resolveMemberPlanLabel(member),
        partnerProvider: member?.partner_provider || null,
        source: source || (member ? 'FaceID' : 'Liberação manual'),
        occurredAt: new Date().toISOString(),
        isBirthday: Boolean(display.isBirthday),
      };
      for (const listener of this._turnstileListeners) {
        try {
          listener(releaseEvent);
        } catch {
          // Listener failure must not break turnstile release.
        }
      }
    }

    if (outcome === 'denied' && !preview && this._turnstileDeniedListeners.size > 0) {
      const deniedEvent = {
        id: display.id,
        memberId: member?.id || null,
        memberName: member?.name || 'Não identificado',
        reason: reason || 'Acesso negado',
        source: source || 'FaceID',
        occurredAt: new Date().toISOString(),
      };
      for (const listener of this._turnstileDeniedListeners) {
        try {
          listener(deniedEvent);
        } catch {
          // Listener failure must not break turnstile denial.
        }
      }
    }
  }

  previewTurnstileDisplay(outcome) {
    if (!['idle', 'allowed', 'denied', 'unrecognized', 'error', 'offline'].includes(outcome)) {
      throw new Error('Selecione um estado para testar.');
    }
    if (this.getTurnstileDisplay() && !this.turnstileDisplay.preview) {
      throw Object.assign(new Error('Aguarde a mensagem da passagem atual terminar.'), { statusCode: 409 });
    }
    this.publishTurnstileDisplay(outcome, {
      member: { name: 'João' },
      reason: 'Matrícula vencida',
      preview: true,
    });
  }

  getDashboardSummary() {
    const today = this.store.get("SELECT date('now', 'localtime') AS today").today;
    const monthStart = `${today.slice(0, 7)}-01`;
    const nextMonthStart = this.store.get("SELECT date(?, '+1 month') AS nextMonth", [monthStart]).nextMonth;
    const tomorrow = this.store.get("SELECT date(?, '+1 day') AS tomorrow", [today]).tomorrow;

    const counts = new Map(this.store.all(`SELECT CASE
      WHEN m.access_role <> 'student' THEN 'team'
      WHEN m.partner_provider IN ('wellhub', 'totalpass') THEN CASE WHEN m.status = 'blocked' THEN 'blocked' ELSE 'active' END
      WHEN m.status = 'blocked' OR e.ends_on < ? THEN 'blocked'
      WHEN p.id IS NULL OR e.ends_on IS NULL THEN 'pending' ELSE m.status END AS status, COUNT(*) AS count
      FROM members m LEFT JOIN plan_enrollments e ON e.member_id = m.id LEFT JOIN plans p ON p.id = e.plan_id
      GROUP BY 1`, [this.enrollmentCutoff(today)]).map((row) => [row.status, row.count]));

    const settings = this.store.getSettings();
    const sumPaymentsWithFees = (startDate, endDate) => {
      const rows = this.store.all(
        "SELECT amount_cents, method, external_id, notes FROM payments WHERE status = 'paid' AND paid_at >= ? AND paid_at < ?",
        [startDate, endDate],
      );
      let gross = 0;
      let fee = 0;
      const byChannel = { point: { gross: 0, fee: 0 }, online: { gross: 0, fee: 0 }, checkout: { gross: 0, fee: 0 }, subscription: { gross: 0, fee: 0 } };
      for (const row of rows) {
        const channel = resolvePaymentChannel(row);
        const info = calculatePaymentFee(row.amount_cents, row.method, settings, { channel });
        gross += info.gross_cents;
        fee += info.fee_cents;
        if (byChannel[channel]) {
          byChannel[channel].gross += info.gross_cents;
          byChannel[channel].fee += info.fee_cents;
        }
      }
      return { gross, fee, net: Math.max(0, gross - fee), byChannel };
    };
    const revToday = sumPaymentsWithFees(today, tomorrow);
    const revMonth = sumPaymentsWithFees(monthStart, nextMonthStart);
    const revenueToday = revToday.gross;
    const revenueMonth = revMonth.gross;

    const recentLogs = this._selectAccessLogs(10);
    const operation = this.store.get(`SELECT
      (SELECT COUNT(*) FROM members m JOIN plan_enrollments e ON e.member_id = m.id
        WHERE m.access_role = 'student' AND (m.partner_provider IS NULL OR m.partner_provider NOT IN ('wellhub', 'totalpass')) AND e.ends_on < ?) AS expiredEnrollments,
      (SELECT COUNT(*) FROM membership_charges c JOIN members m ON m.id = c.member_id
        WHERE m.access_role = 'student' AND (m.partner_provider IS NULL OR m.partner_provider NOT IN ('wellhub', 'totalpass')) AND c.payment_id IS NULL AND c.due < ?) AS overdueCharges,
      (SELECT COUNT(*) FROM products WHERE active = 1 AND stock <= 5) AS lowStock,
      (SELECT COUNT(*) FROM classes) AS classes,
      (SELECT COUNT(*) FROM access_logs WHERE event_code IN (7, 11, 12) AND ${NOT_RECEPTION_ENTRY} AND occurred_at >= ? AND occurred_at < ?) AS allowedToday,
      (SELECT COUNT(*) FROM access_logs WHERE event_code IN (3, 6) AND occurred_at >= ? AND occurred_at < ?) AS deniedToday,
      (SELECT COALESCE(SUM(total_cents), 0) FROM sales WHERE sold_at >= ? AND sold_at < ?) AS salesTodayCents,
      (SELECT COALESCE(SUM(total_cents), 0) FROM sales WHERE sold_at >= ? AND sold_at < ?) AS salesMonthCents`,
    [today, today, today, tomorrow, today, tomorrow, today, tomorrow, monthStart, nextMonthStart]);

    const partnerRow = this.store.get(
      `SELECT
        SUM(CASE WHEN partner_provider = 'wellhub' THEN 1 ELSE 0 END) AS wellhubActive,
        SUM(CASE WHEN partner_provider = 'totalpass' THEN 1 ELSE 0 END) AS totalpassActive
       FROM members
       WHERE access_role = 'student' AND status <> 'blocked' AND partner_provider IN ('wellhub', 'totalpass')`,
    );
    const wellhubActiveMembers = Number(partnerRow?.wellhubActive || 0);
    const totalpassActiveMembers = Number(partnerRow?.totalpassActive || 0);
    const activePartnerMembers = wellhubActiveMembers + totalpassActiveMembers;
    const activeMembersTotal = counts.get('active') ?? 0;
    const activeDirectMembers = Math.max(0, activeMembersTotal - activePartnerMembers);

    return {
      activeMembers: activeMembersTotal,
      activeDirectMembers,
      activePartnerMembers,
      wellhubActiveMembers,
      totalpassActiveMembers,
      blockedMembers: counts.get('blocked') ?? 0,
      pendingMembers: counts.get('pending') ?? 0,
      teamMembers: counts.get('team') ?? 0,
      revenueTodayCents: revenueToday,
      revenueTodayFeeCents: revToday.fee,
      revenueTodayNetCents: revToday.net,
      revenueMonthCents: revenueMonth,
      revenueMonthFeeCents: revMonth.fee,
      revenueMonthNetCents: revMonth.net,
      recentLogs,
      ...operation,
      fitness: receptionFitnessSummary(this.store),
    };
  }

  listPlans() {
    return this.store.all('SELECT * FROM plans ORDER BY duration_days ASC');
  }

  _normalizePlanRules({ allowed_start_time, allowed_end_time, weekly_limit, online_available } = {}) {
    const timeOrNull = (val) => {
      if (val == null || String(val).trim() === '') return null;
      const clean = String(val).trim();
      if (!/^\d{2}:\d{2}$/.test(clean)) throw new Error('Horário permitido inválido. Use o formato HH:MM.');
      const [hh, mm] = clean.split(':').map(Number);
      if (hh < 0 || hh > 23 || mm < 0 || mm > 59) throw new Error('Horário permitido inválido.');
      return clean;
    };
    const startTime = timeOrNull(allowed_start_time);
    const endTime = timeOrNull(allowed_end_time);
    let limit = null;
    if (weekly_limit != null && weekly_limit !== '') {
      const parsed = Number(weekly_limit);
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > 7) {
        throw new Error('Limite semanal deve ser entre 1 e 7.');
      }
      limit = parsed;
    }
    const onlineAvailable = online_available === undefined || online_available === null
      ? 1
      : (Number(online_available) ? 1 : 0);
    return {
      allowed_start_time: startTime,
      allowed_end_time: endTime,
      weekly_limit: limit,
      online_available: onlineAvailable,
    };
  }

  createPlan({
    name,
    duration_days,
    price_cents,
    allowed_start_time = null,
    allowed_end_time = null,
    weekly_limit = null,
    online_available = 1,
  }) {
    if (!name || !duration_days || price_cents === undefined) {
      throw new Error('Nome, duracao e valor do plano sao obrigatorios.');
    }
    const rules = this._normalizePlanRules({ allowed_start_time, allowed_end_time, weekly_limit, online_available });
    const res = this.store.run(
      'INSERT INTO plans (name, duration_days, price_cents, allowed_start_time, allowed_end_time, weekly_limit, online_available) VALUES (?, ?, ?, ?, ?, ?, ?)',
      [name.trim(), Number(duration_days), Number(price_cents), rules.allowed_start_time, rules.allowed_end_time, rules.weekly_limit, rules.online_available],
    );
    return this.store.get('SELECT * FROM plans WHERE id = ?', [res.lastInsertRowid]);
  }

  updatePlan(id, { name, duration_days, price_cents, allowed_start_time, allowed_end_time, weekly_limit, online_available }) {
    const existing = this.store.get('SELECT * FROM plans WHERE id = ?', [Number(id)]);
    if (!existing) throw new Error('Plano nao encontrado.');
    const trimmedName = String(name || '').trim();
    const days = Number(duration_days);
    const cents = Number(price_cents);
    if (!trimmedName || !Number.isFinite(days) || days <= 0 || !Number.isFinite(cents) || cents <= 0) {
      throw new Error('Nome, duracao (> 0) e valor (> 0) do plano sao obrigatorios.');
    }
    const rules = this._normalizePlanRules({
      allowed_start_time: allowed_start_time !== undefined ? allowed_start_time : existing.allowed_start_time,
      allowed_end_time: allowed_end_time !== undefined ? allowed_end_time : existing.allowed_end_time,
      weekly_limit: weekly_limit !== undefined ? weekly_limit : existing.weekly_limit,
      online_available: online_available !== undefined ? online_available : existing.online_available,
    });
    this.store.run(
      'UPDATE plans SET name = ?, duration_days = ?, price_cents = ?, allowed_start_time = ?, allowed_end_time = ?, weekly_limit = ?, online_available = ? WHERE id = ?',
      [trimmedName, days, cents, rules.allowed_start_time, rules.allowed_end_time, rules.weekly_limit, rules.online_available, Number(id)],
    );
    return this.store.get('SELECT * FROM plans WHERE id = ?', [Number(id)]);
  }

  deletePlan(id) {
    const planId = Number(id);
    const existing = this.store.get('SELECT * FROM plans WHERE id = ?', [planId]);
    if (!existing) throw new Error('Plano nao encontrado.');

    const checks = [
      'SELECT 1 AS used FROM members WHERE plan_id = ? LIMIT 1',
      'SELECT 1 AS used FROM plan_enrollments WHERE plan_id = ? LIMIT 1',
      'SELECT 1 AS used FROM payments WHERE plan_id = ? LIMIT 1',
      'SELECT 1 AS used FROM gateway_charges WHERE plan_id = ? LIMIT 1',
      'SELECT 1 AS used FROM mp_subscriptions WHERE plan_id = ? LIMIT 1',
      'SELECT 1 AS used FROM point_orders WHERE plan_id = ? LIMIT 1',
      'SELECT 1 AS used FROM enrollment_cancellations WHERE plan_id = ? LIMIT 1',
    ];
    for (const sql of checks) {
      const hit = this.store.get(sql, [planId]);
      if (hit) {
        throw new Error('Plano em uso por alunos ou pagamentos. Edite o plano ou desvincule antes de excluir.');
      }
    }

    this.store.run('DELETE FROM plans WHERE id = ?', [planId]);
    return { deleted: true, id: planId };
  }

  listMembers(search = '', { summary = false } = {}) {
    const trimmed = search.trim();
    const q = `%${trimmed}%`;
    const today = this.store.get("SELECT date('now', 'localtime') AS today").today;
    const fields = summary
      ? `m.id, m.name, m.document, m.phone, m.access_role, m.partner_provider, m.wellhub_id, m.portal_access_code,
        COALESCE(m.discount_percent, 0) AS discount_percent, m.discount_label,
        CASE WHEN m.access_role = 'student' THEN e.plan_id END AS plan_id, m.status,
        CASE WHEN m.access_role = 'student' THEN e.ends_on END AS valid_until,
        CASE WHEN m.access_role <> 'student' THEN 'active'
             WHEN m.partner_provider IN ('wellhub', 'totalpass') THEN CASE WHEN m.status = 'blocked' THEN 'blocked' ELSE 'active' END
             WHEN m.status = 'blocked' OR e.ends_on < ? THEN 'blocked'
             WHEN p.id IS NULL OR e.ends_on IS NULL THEN 'pending'
             ELSE m.status END AS access_status,
        CASE WHEN m.access_role = 'student' AND m.status = 'active' AND p.id IS NOT NULL
             AND e.ends_on BETWEEN ? AND date(?, '-1 day') THEN 1 ELSE 0 END AS in_grace,
        m.modality_id, m.face_registered, m.last_sync_error, mod.name AS modality_name, p.name AS plan_name,
        CASE WHEN COALESCE(m.profile_photo, '') <> '' THEN 1 ELSE 0 END AS has_photo,
        CASE WHEN COALESCE(m.parq_signed_at, '') <> '' THEN 1 ELSE 0 END AS parq_ok,
        CASE WHEN COALESCE(m.contract_signed_at, '') <> '' THEN 1 ELSE 0 END AS contract_ok,
        COALESCE(m.parq_risk_flag, 0) AS parq_risk_flag`
      : 'm.*, p.name AS plan_name, p.price_cents AS plan_price_cents, p.duration_days AS plan_duration_days';
    const cleanId = trimmed.replace(/^#/, '');
    const whereClause = trimmed
      ? `WHERE m.name LIKE ? OR COALESCE(m.document, '') LIKE ? OR COALESCE(m.phone, '') LIKE ? OR COALESCE(m.wellhub_id, '') LIKE ? OR COALESCE(m.portal_access_code, '') LIKE ? OR CAST(m.id AS TEXT) = ?`
      : '';
    const params = [
      ...(summary ? [this.enrollmentCutoff(today), this.enrollmentCutoff(today), today] : []),
      ...(trimmed ? [q, q, q, q, q, cleanId] : []),
    ];
    const members = this.store.all(
      `SELECT ${fields}
       FROM members m
       ${summary
         ? 'LEFT JOIN plan_enrollments e ON e.member_id = m.id LEFT JOIN plans p ON p.id = e.plan_id LEFT JOIN modalities mod ON mod.id = m.modality_id'
         : 'LEFT JOIN plans p ON p.id = m.plan_id'}
       ${whereClause}
       ORDER BY m.id DESC`,
      params,
    );
    if (!summary) return members.map(withoutPortalCredentials);
    const nextCharges = new Map();
    for (const charge of this.store.all('SELECT id, member_id, due, amount, source FROM membership_charges WHERE payment_id IS NULL ORDER BY due, id')) {
      if (!nextCharges.has(charge.member_id)) nextCharges.set(charge.member_id, charge);
    }
    const openDebts = new Map();
    for (const row of this.store.all("SELECT member_id, SUM(amount_cents - paid_cents) AS total FROM member_debts WHERE status = 'open' GROUP BY member_id")) {
      openDebts.set(row.member_id, Number(row.total || 0));
    }
    const lastAccessByMember = new Map();
    for (const row of this.store.all('SELECT member_id, MAX(occurred_at) AS last_access_at FROM access_logs WHERE event_code IN (7, 11, 12) AND member_id IS NOT NULL GROUP BY member_id')) {
      lastAccessByMember.set(row.member_id, row.last_access_at || null);
    }
    const classesByMember = new Map();
    for (const row of this.store.all('SELECT ce.member_id, c.id AS class_id, c.name AS class_name FROM class_enrollments ce JOIN classes c ON c.id = ce.class_id ORDER BY ce.id ASC')) {
      if (!classesByMember.has(row.member_id)) classesByMember.set(row.member_id, []);
      classesByMember.get(row.member_id).push({ id: Number(row.class_id), name: row.class_name });
    }
    const modalitiesByMember = new Map();
    for (const row of this.store.all('SELECT mm.member_id, mm.modality_id, mod.name AS modality_name FROM member_modalities mm JOIN modalities mod ON mod.id = mm.modality_id ORDER BY mod.name ASC')) {
      if (!modalitiesByMember.has(row.member_id)) modalitiesByMember.set(row.member_id, []);
      modalitiesByMember.get(row.member_id).push({ id: Number(row.modality_id), name: row.modality_name });
    }
    const EMPTY_LIST = [];
    for (const member of members) {
      const next = nextCharges.get(member.id);
      if (next) member.next_charge = next;
      member.open_debt_cents = openDebts.get(member.id) || 0;
      member.last_access_at = lastAccessByMember.get(member.id) || null;
      const cls = classesByMember.get(member.id);
      if (cls && cls.length > 0) {
        member.class_ids = cls.map((c) => c.id);
        member.class_names = cls.map((c) => c.name);
      } else {
        member.class_ids = EMPTY_LIST;
        member.class_names = EMPTY_LIST;
      }
      const extraMods = modalitiesByMember.get(member.id);
      if (!extraMods || extraMods.length === 0) {
        member.modality_ids = member.modality_id ? [Number(member.modality_id)] : EMPTY_LIST;
        member.modality_names = member.modality_name ? [member.modality_name] : EMPTY_LIST;
      } else {
        const modIds = [];
        const modNames = [];
        if (member.modality_id) modIds.push(Number(member.modality_id));
        if (member.modality_name) modNames.push(member.modality_name);
        for (const x of extraMods) {
          if (!modIds.includes(x.id)) modIds.push(x.id);
          if (!modNames.includes(x.name)) modNames.push(x.name);
        }
        member.modality_ids = modIds;
        member.modality_names = modNames;
      }
    }
    return members;
  }

  getMember(id) {
    return withoutPortalCredentials(this.store.get(
      `SELECT m.*, p.name AS plan_name, p.price_cents AS plan_price_cents, p.duration_days AS plan_duration_days,
              COALESCE((SELECT SUM(amount_cents - paid_cents) FROM member_debts WHERE member_id = m.id AND status = 'open'), 0) AS open_debt_cents
       FROM members m
       LEFT JOIN plans p ON p.id = m.plan_id
       WHERE m.id = ?`,
      [Number(id)],
    ));
  }

  getMemberSummary(id) {
    const today = this.store.get("SELECT date('now', 'localtime') AS today").today;
    const cutoff = this.enrollmentCutoff(today);
    const member = this.store.get(
      `SELECT m.*,
              CASE WHEN m.access_role = 'student' THEN e.plan_id ELSE m.plan_id END AS plan_id,
              CASE WHEN m.access_role = 'student' THEN e.ends_on ELSE m.valid_until END AS valid_until,
              CASE WHEN m.access_role <> 'student' THEN 'active'
                   WHEN m.partner_provider IN ('wellhub', 'totalpass') THEN CASE WHEN m.status = 'blocked' THEN 'blocked' ELSE 'active' END
                   WHEN m.status = 'blocked' OR e.ends_on < ? THEN 'blocked'
                   WHEN p.id IS NULL OR e.ends_on IS NULL THEN 'pending'
                   ELSE m.status END AS access_status,
              CASE WHEN m.access_role = 'student' AND m.status = 'active' AND p.id IS NOT NULL
                   AND e.ends_on BETWEEN ? AND date(?, '-1 day') THEN 1 ELSE 0 END AS in_grace,
              mod.name AS modality_name,
              p.name AS plan_name, p.price_cents AS plan_price_cents, p.duration_days AS plan_duration_days,
              COALESCE((SELECT SUM(amount_cents - paid_cents) FROM member_debts WHERE member_id = m.id AND status = 'open'), 0) AS open_debt_cents
       FROM members m
       LEFT JOIN plan_enrollments e ON e.member_id = m.id
       LEFT JOIN plans p ON p.id = COALESCE(e.plan_id, m.plan_id)
       LEFT JOIN modalities mod ON mod.id = m.modality_id
       WHERE m.id = ?`,
      [cutoff, cutoff, today, Number(id)],
    );
    if (!member) return null;
    const nextCharge = this.store.get(
      'SELECT id, member_id, due, amount, source FROM membership_charges WHERE member_id = ? AND payment_id IS NULL ORDER BY due, id LIMIT 1',
      [member.id],
    );
    member.next_charge = nextCharge || null;
    return withoutPortalCredentials(member);
  }

  normalizeMemberDiscount(discountPercent, discountLabel = null) {
    const pct = Math.max(0, Math.min(100, Math.round(Number(discountPercent || 0))));
    const cleanLabel = pct > 0
      ? (String(discountLabel || '').trim().slice(0, 60) || null)
      : null;
    return { discount_percent: pct, discount_label: cleanLabel };
  }

  applyMemberDiscount(priceCents, memberOrPercent = null) {
    const base = Number(priceCents || 0);
    if (!Number.isFinite(base) || base <= 0) return 0;
    const pct = typeof memberOrPercent === 'object' && memberOrPercent !== null
      ? Number(memberOrPercent.discount_percent || 0)
      : Number(memberOrPercent || 0);
    if (!Number.isFinite(pct) || pct <= 0) return Math.round(base);
    const clamped = Math.min(100, Math.max(0, pct));
    return Math.max(1, Math.round((base * (100 - clamped)) / 100));
  }

  async createMember({ name, document, phone, email, plan_id, modality_id, class_id, birth_date, sex, address, emergency_contact, notes, guardian_name = null, guardian_cpf = null, guardian_phone = null, guardian_relationship = null, access_role = 'student', partner_provider = null, wellhub_id = null, allow_over_capacity = false, discount_percent = 0, discount_label = null }, { backgroundSync = false, allowOverCapacity = false } = {}) {
    if (!name?.trim()) {
      throw new Error('Nome do aluno e obrigatorio.');
    }
    if (!ACCESS_ROLES.includes(access_role)) throw new Error('Tipo de acesso inválido.');

    const memberId = this.store.transaction(() => {
      const gym = new GymService(this.store);
      gym.assertUniqueMemberName(name);
      const partner = access_role === 'student'
        ? normalizePartnerInput({ partner_provider, wellhub_id })
        : { partner_provider: null, wellhub_id: null };
      if (partner.partner_provider === 'wellhub') {
        gym.assertUniqueWellhubId(partner.wellhub_id);
      }
      const guardianCheck = gym.assertValidGuardianData({
        birth_date,
        guardian_name,
        guardian_cpf,
        guardian_phone,
        guardian_relationship,
        phone,
        document,
        allowEmptyLegacyCpf: Boolean(partner.partner_provider) && !String(document || '').trim(),
      });
      const modalityId = modality_id ? Number(modality_id) : null;
      let classId = class_id ? Number(class_id) : null;
      if (modalityId !== null && classId === null) {
        const singleClass = gym.resolveSingleClassForModality(modalityId);
        if (singleClass && singleClass.allow_new_enrollments !== 0) {
          classId = singleClass.id;
        }
      }
      if (modalityId !== null || classId !== null) {
        gym.validateEnrollment(0, modalityId, classId, {
          allowOverCapacity: Boolean(allowOverCapacity || allow_over_capacity),
        });
      }
      const discount = this.normalizeMemberDiscount(discount_percent, discount_label);
      const res = this.store.run(
        `INSERT INTO members (name, document, phone, email, plan_id, modality_id, birth_date, sex, address, emergency_contact, notes, guardian_name, guardian_cpf, guardian_phone, guardian_relationship, access_role, partner_provider, wellhub_id, discount_percent, discount_label, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          name.trim(),
          guardianCheck.document,
          guardianCheck.phone,
          email?.trim() || null,
          partner.partner_provider ? null : (plan_id ? Number(plan_id) : null),
          modalityId,
          birth_date || null,
          sex || null,
          address?.trim() || null,
          emergency_contact?.trim() || null,
          notes?.trim() || null,
          guardianCheck.guardian_name,
          guardianCheck.guardian_cpf,
          guardianCheck.guardian_phone,
          guardianCheck.guardian_relationship,
          access_role,
          partner.partner_provider,
          partner.wellhub_id,
          discount.discount_percent,
          discount.discount_label,
          access_role === 'student' && !partner.partner_provider ? 'pending' : 'active',
        ],
      );
      const id = res.lastInsertRowid;
      if (modalityId !== null) this.store.run('INSERT OR IGNORE INTO member_modalities (member_id, modality_id) VALUES (?, ?)', [id, modalityId]);
      if (classId !== null) this.store.run('INSERT OR IGNORE INTO class_enrollments (class_id, member_id) VALUES (?, ?)', [classId, id]);
      const freeDeviceId = this._allocateFreeControlIdUserId(id, id);
      this.store.run('UPDATE members SET controlid_user_id = ? WHERE id = ?', [freeDeviceId, id]);
      const chosenPlanId = partner.partner_provider ? null : (plan_id ? Number(plan_id) : null);
      if (access_role === 'student' && !partner.partner_provider && chosenPlanId) {
        const plan = this.store.get('SELECT id, price_cents FROM plans WHERE id = ?', [chosenPlanId]);
        if (plan && Number(plan.price_cents) > 0) {
          const discountedCents = this.applyMemberDiscount(plan.price_cents, discount);
          const today = this.store.get("SELECT date('now', 'localtime') AS today").today;
          this.store.run(
            "INSERT OR IGNORE INTO membership_charges (member_id, due, amount, source) VALUES (?, ?, ?, 'enrollment')",
            [id, today, discountedCents],
          );
        }
      }
      return id;
    });

    const member = this.getMember(memberId);
    if (backgroundSync) {
      this.scheduleMemberSync(member);
    } else {
      await this.trySyncMemberToDevice(member);
    }
    return this.getMemberSummary(memberId);
  }

  _allocateFreeControlIdUserId(preferredId, excludeMemberId = null) {
    const start = Number(preferredId) > 0 ? Math.floor(Number(preferredId)) : 1;
    const exclude = Number(excludeMemberId || 0);
    const conflict = this.store.get(
      'SELECT id FROM members WHERE controlid_user_id = ? AND id <> ? LIMIT 1',
      [start, exclude],
    );
    if (!conflict) return start;
    const row = this.store.get(
      'SELECT MAX(COALESCE(controlid_user_id, 0)) AS max_cid, MAX(id) AS max_id FROM members',
    );
    let candidate = Math.max(start, Number(row?.max_cid || 0), Number(row?.max_id || 0)) + 1;
    while (this.store.get('SELECT id FROM members WHERE controlid_user_id = ? AND id <> ? LIMIT 1', [candidate, exclude])) {
      candidate += 1;
    }
    return candidate;
  }

  scheduleMemberSync(member, options = {}) {
    if (!member?.id) return { synced: true, queued: false };
    if (String(process.env.EDGE_ROLE || '').trim().toLowerCase() === 'cloud') {
      this.edgeCloudHub?.enqueueCommand('sync_needed', {
        memberId: member?.id || null,
        forceIdentityUpdate: Boolean(options?.forceIdentityUpdate),
      });
      return { synced: true, deferredToEdge: true };
    }
    const snapshot = { ...member };
    Promise.resolve()
      .then(() => this.trySyncMemberToDevice(snapshot, options))
      .catch(() => {});
    return { synced: true, queued: true };
  }

  setEdgeCloudHub(hub) {
    this.edgeCloudHub = hub || null;
    if (hub && typeof hub.setAccessService === 'function') {
      hub.setAccessService(this);
    }
  }

  async trySyncMemberToDevice(member, options = {}) {
    if (String(process.env.EDGE_ROLE || '').trim().toLowerCase() === 'cloud') {
      this.edgeCloudHub?.enqueueCommand('sync_needed', {
        memberId: member?.id || null,
        forceIdentityUpdate: Boolean(options?.forceIdentityUpdate),
      });
      return { synced: true, deferredToEdge: true };
    }
    const allowed = !this.getAccessDenial(member);
    try {
      const deviceId = member.controlid_user_id || this._allocateFreeControlIdUserId(member.id, member.id);
      this._invalidateDeviceUserCache(deviceId);
      if (this.store.get('SELECT id FROM members WHERE controlid_user_id = ? AND id <> ?', [deviceId, member.id])) {
        throw new Error('ID facial vinculado a outro cadastro. Confira o vínculo no perfil.');
      }
      const result = await this.controlId.syncMember(member, allowed, options);
      const syncedDeviceId = result?.controlIdUserId ?? deviceId;
      const runFn = typeof this.store.runDeferred === 'function' ? this.store.runDeferred.bind(this.store) : this.store.run.bind(this.store);
      runFn(
        "UPDATE members SET controlid_user_id = COALESCE(controlid_user_id, ?), last_sync_error = NULL, updated_at = datetime('now', 'localtime') WHERE id = ?",
        [syncedDeviceId, member.id],
      );
      const secondaryClients = this._getSecondaryControlIdClients();
      if (secondaryClients.length) {
        const secondaryMember = { ...member, controlid_user_id: syncedDeviceId };
        // Leitores secundários são sincronizados em regime best-effort em segundo plano
        Promise.allSettled(secondaryClients.map(({ client }) => client.syncMember(secondaryMember, allowed, options))).catch(() => {});
      }
      return { synced: true };
    } catch (err) {
      const runFn = typeof this.store.runDeferred === 'function' ? this.store.runDeferred.bind(this.store) : this.store.run.bind(this.store);
      runFn(
        "UPDATE members SET last_sync_error = ?, updated_at = datetime('now', 'localtime') WHERE id = ?",
        [err.message, member.id],
      );
      return { synced: false, error: err.message };
    }
  }

  async syncMemberById(memberId) {
    const member = this.getMember(memberId);
    if (!member) {
      throw new Error('Aluno não encontrado.');
    }
    const sync = await this.trySyncMemberToDevice(member, { forceIdentityUpdate: true });
    const updated = this.getMemberSummary ? this.getMemberSummary(member.id) : this.getMember(member.id);
    if (updated) {
      updated.has_photo = Boolean(updated.profile_photo) ? 1 : 0;
    }
    return {
      ...sync,
      member: updated,
    };
  }

  async registerFace(memberId, imageBase64) {
    const member = this.getMember(memberId);
    if (!member) {
      throw new Error('Cliente nao encontrado.');
    }
    if (!imageBase64) {
      throw new Error('Imagem facial nao enviada.');
    }

    const cleanBase64 = imageBase64.replace(/^data:image\/\w+;base64,/, '');
    const buffer = Buffer.from(cleanBase64, 'base64');

    if (buffer.length === 0) {
      throw new Error('Imagem invalida.');
    }
    if (buffer.length > 1024 * 1024) {
      throw new Error('A foto facial deve ter no maximo 1 MB.');
    }

    if (String(process.env.EDGE_ROLE || '').trim().toLowerCase() === 'cloud') {
      const deviceUserId = member.controlid_user_id || this._allocateFreeControlIdUserId(member.id, member.id);
      this.saveLocalPhoto(member.id, buffer);
      this._saveProfilePhotoIfMissing(member.id, buffer);
      this.store.run(
        "UPDATE members SET controlid_user_id = COALESCE(controlid_user_id, ?), face_registered = 1, last_sync_error = NULL, updated_at = datetime('now', 'localtime') WHERE id = ?",
        [deviceUserId, member.id],
      );
      this.edgeCloudHub?.enqueueCommand('register_face', { memberId: member.id, imageBase64 });
      return this.getMember(member.id);
    }

    const allocatedMember = member.controlid_user_id
      ? member
      : { ...member, controlid_user_id: this._allocateFreeControlIdUserId(member.id, member.id) };
    const syncResult = await this.trySyncMemberToDevice(allocatedMember);
    if (!syncResult.synced) {
      throw new Error(`Nao foi possivel sincronizar usuario com a catraca: ${syncResult.error}`);
    }

    const refreshed = this.getMember(member.id);
    const deviceUserId = refreshed?.controlid_user_id || allocatedMember.controlid_user_id;
    this._invalidateDeviceUserCache(deviceUserId);
    try {
      await this.controlId.uploadUserFace(deviceUserId, buffer);
    } catch (err) {
      if (err?.matchUserId && Number(err.matchUserId) !== Number(deviceUserId)) {
        const owner = this.store.get(
          'SELECT id, name FROM members WHERE controlid_user_id = ? OR id = ? ORDER BY id LIMIT 1',
          [Number(err.matchUserId), Number(err.matchUserId)],
        );
        const dupErr = new Error(
          `Esse rosto já está cadastrado no leitor (ID ${err.matchUserId}${owner ? ` — ${owner.name}, cadastro #${owner.id}` : ''}).`,
        );
        dupErr.statusCode = 409;
        dupErr.matchUserId = Number(err.matchUserId);
        this.store.run(
          "UPDATE members SET face_registered = 0, last_sync_error = ?, updated_at = datetime('now', 'localtime') WHERE id = ?",
          [dupErr.message, member.id],
        );
        throw dupErr;
      }
      throw err;
    }

    const secondaryClients = this._getSecondaryControlIdClients();
    if (secondaryClients.length) {
      const allowed = !this.getAccessDenial(member);
      const secondaryMember = { ...member, controlid_user_id: deviceUserId };
      await Promise.allSettled(
        secondaryClients.map(async ({ client }) => {
          await client.syncMember(secondaryMember, allowed);
          await client.uploadUserFace(deviceUserId, buffer);
        }),
      );
    }

    this.saveLocalPhoto(member.id, buffer);
    this._saveProfilePhotoIfMissing(member.id, buffer);

    this.store.run(
      "UPDATE members SET face_registered = 1, last_sync_error = NULL, updated_at = datetime('now', 'localtime') WHERE id = ?",
      [member.id],
    );

    return this.getMember(member.id);
  }

  async inspectDeviceLink(deviceId) {
    if (!Number.isSafeInteger(deviceId) || deviceId <= 0) throw new Error('Informe o ID do usuário no Control iD.');
    if (this.controlId.getConfig?.().mockMode) throw new Error('O vínculo facial requer conexão com o leitor.');
    const user = await this.controlId.getDeviceUser(deviceId);
    if (!user) throw new Error('Usuário não encontrado no Control iD.');
    const linked = this.store.all('SELECT id, name FROM members WHERE controlid_user_id = ? ORDER BY id', [deviceId]);
    return { id: deviceId, name: user.name, linked };
  }

  async relinkDevice(memberId, { device_id, expected_name, previous_ids }) {
    const id = Number(device_id);
    const reader = await this.inspectDeviceLink(id);
    if (reader.name !== expected_name || !Array.isArray(previous_ids) ||
        JSON.stringify(reader.linked.map((entry) => entry.id)) !== JSON.stringify(previous_ids)) {
      throw new Error('O vínculo mudou. Consulte o ID novamente.');
    }
    const member = this.getMember(memberId);
    if (!member) throw new Error('Cadastro não encontrado.');
    const user = await this.controlId.getDeviceUser(id);
    if (!user || user.name !== reader.name || !matchesDeviceIdentity(member, user)) {
      throw new Error('Nome ou CPF incompatível com o cadastro escolhido. Confira a identidade no leitor.');
    }
    this.store.transaction(() => {
      const current = this.store.all('SELECT id FROM members WHERE controlid_user_id = ? ORDER BY id', [id]);
      if (JSON.stringify(current.map((row) => row.id)) !== JSON.stringify(previous_ids)) throw new Error('O vínculo mudou. Consulte o ID novamente.');
      this.store.run(`UPDATE members SET controlid_user_id = NULL, face_registered = 0,
        last_sync_error = 'Vínculo facial removido para corrigir uma divergência' WHERE controlid_user_id = ? AND id <> ?`, [id, member.id]);
      this.store.run('UPDATE members SET controlid_user_id = ?, face_registered = 1, last_sync_error = NULL WHERE id = ?', [id, member.id]);
    });
    this._invalidateDeviceUserCache(id);
    return this.getMember(member.id);
  }

  async deleteMember(memberId, { backgroundSync = false } = {}) {
    const id = Number(memberId);
    if (!Number.isInteger(id) || id <= 0) {
      throw new Error('ID de cadastro inválido.');
    }
    const member = this.getMember(id);
    if (!member) {
      throw new Error('Cadastro não encontrado.');
    }

    const paymentCount = Number(this.store.get('SELECT COUNT(*) AS c FROM payments WHERE member_id = ?', [id])?.c || 0);
    const saleCount = Number(this.store.get('SELECT COUNT(*) AS c FROM sales WHERE member_id = ?', [id])?.c || 0);
    const paidGateway = Number(
      this.store.get("SELECT COUNT(*) AS c FROM gateway_charges WHERE member_id = ? AND status = 'paid'", [id])?.c || 0,
    );
    const paidPoint = Number(
      this.store.get("SELECT COUNT(*) AS c FROM point_orders WHERE member_id = ? AND status = 'paid'", [id])?.c || 0,
    );
    if (paymentCount > 0 || saleCount > 0 || paidGateway > 0 || paidPoint > 0) {
      throw new Error('Não é possível excluir aluno com pagamentos ou vendas registradas. Bloqueie ou inative o cadastro.');
    }

    const nullableLogTables = [
      'access_logs',
      'whatsapp_logs',
      'whatsapp_chats',
      'online_enrollment_requests',
      'payment_receipts',
    ];
    const childTables = [
      'class_enrollments',
      'member_modalities',
      'plan_enrollments',
      'gateway_charges',
      'point_orders',
      'membership_charges',
      'mp_subscriptions',
      'enrollment_cancellations',
      'retention_offers',
      'workouts',
      'member_credit_logs',
      'student_fitness_preferences',
      'student_workout_completions',
      'partner_checkins',
      'partner_access_requests',
      'body_assessments',
      'class_bookings',
      'member_debts',
      'member_freezes',
    ];

    this.store.transaction(() => {
      for (const table of nullableLogTables) {
        this.store.run(`UPDATE ${table} SET member_id = NULL WHERE member_id = ?`, [id]);
      }
      for (const table of childTables) {
        this.store.run(`DELETE FROM ${table} WHERE member_id = ?`, [id]);
      }
      this.store.run('DELETE FROM members WHERE id = ?', [id]);
    });

    const localPhotoPath = this.getPhotoPath(id, member);
    if (localPhotoPath) {
      try {
        fs.rmSync(localPhotoPath, { force: true });
      } catch {
        // ignore local photo cleanup failure
      }
    }

    if (member.controlid_user_id && typeof this.controlId?.deleteUser === 'function') {
      const stillUsed = this.store.get(
        'SELECT id FROM members WHERE controlid_user_id = ? LIMIT 1',
        [member.controlid_user_id],
      );
      if (!stillUsed) {
        if (String(process.env.EDGE_ROLE || '').trim().toLowerCase() === 'cloud') {
          this.edgeCloudHub?.enqueueCommand('delete_controlid_user', { controlIdUserId: member.controlid_user_id });
        } else {
          const deleteFromAll = () => Promise.allSettled([
            this.controlId.deleteUser(member.controlid_user_id),
            ...this._getSecondaryControlIdClients().map(({ client }) => client.deleteUser(member.controlid_user_id)),
          ]);
          if (backgroundSync) {
            deleteFromAll().catch(() => {});
          } else {
            await deleteFromAll().catch(() => {});
          }
        }
      }
    }

    return { ok: true, id, name: member.name };
  }

  getPhotoPath(memberId, member = null) {
    if (!this.store.filePath) return null;
    const target = member && 'controlid_user_id' in member ? member : this.getMember(memberId);
    const deviceId = target?.controlid_user_id;
    if (!deviceId) return null;
    return path.join(path.dirname(this.store.filePath), 'photos', `${memberId}-${deviceId}.jpg`);
  }

  saveLocalPhoto(memberId, buffer) {
    const filePath = this.getPhotoPath(memberId);
    if (!filePath || !buffer?.length) return;
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, buffer);
  }

  _saveProfilePhotoIfMissing(memberId, buffer) {
    if (!buffer || buffer.length === 0 || buffer.length > 1024 * 1024) return false;
    const row = this.store.get('SELECT profile_photo FROM members WHERE id = ?', [memberId]);
    if (!row || row.profile_photo) return false;
    const storedRef = saveMemberProfilePhoto(this.store, memberId, buffer, { mimeExt: 'jpg' });
    if (!storedRef) return false;
    this.store.run(
      "UPDATE members SET profile_photo = ?, updated_at = datetime('now', 'localtime') WHERE id = ? AND (profile_photo IS NULL OR profile_photo = '')",
      [storedRef, memberId],
    );
    return true;
  }

  async getMemberPhoto(memberId) {
    const member = this.getMember(memberId);
    if (!member) return null;

    const stored = readMemberProfilePhotoBuffer(this.store, member.id, member.profile_photo);
    if (stored?.buffer?.length) return stored.buffer;

    const filePath = this.getPhotoPath(member.id, member);
    if (filePath && fs.existsSync(filePath)) {
      const buf = fs.readFileSync(filePath);
      this._saveProfilePhotoIfMissing(member.id, buf);
      return buf;
    }

    if (member.face_registered && member.controlid_user_id && typeof this.controlId?.getUserImage === 'function') {
      try {
        if (this.controlId.getDeviceUser && !this.controlId.getConfig?.().mockMode) {
          const user = await this.controlId.getDeviceUser(member.controlid_user_id);
          if (!user || !matchesDeviceIdentity(member, user)) return null;
        }
        const buf = await this.controlId.getUserImage(member.controlid_user_id);
        if (buf) {
          this.saveLocalPhoto(member.id, buf);
          this._saveProfilePhotoIfMissing(member.id, buf);
          return buf;
        }
      } catch {
        return null;
      }
    }

    return null;
  }

  async collectMissingMemberPhotos({ limit = 5 } = {}) {
    if (!this._photoSyncAttempted || this._photoSyncAttempted instanceof Set) {
      this._photoSyncAttempted = new Map();
    }
    const now = Date.now();
    const candidates = this.store.all(
      `SELECT id FROM members
       WHERE face_registered = 1
         AND controlid_user_id IS NOT NULL
         AND (profile_photo IS NULL OR profile_photo = '')
       ORDER BY id ASC`,
    );
    const collected = [];
    for (const row of candidates) {
      if (collected.length >= limit) break;
      const retryAfter = this._photoSyncAttempted.get(row.id) || 0;
      if (now < retryAfter) continue;
      this._photoSyncAttempted.set(row.id, now + 10 * 60 * 1000);
      try {
        await this.getMemberPhoto(row.id);
        const updated = this.store.get('SELECT profile_photo FROM members WHERE id = ?', [row.id]);
        const dataUrl = readMemberProfilePhotoDataUrl(this.store, row.id, updated?.profile_photo);
        if (dataUrl) {
          collected.push({ id: row.id, profile_photo: dataUrl });
        }
      } catch {
        // Ignora falha individual para continuar o lote
      }
    }
    return collected;
  }

  getPlanEnrollment(memberId) {
    return this.store.get(`SELECT e.*, p.name AS plan_name FROM plan_enrollments e
      LEFT JOIN plans p ON p.id = e.plan_id WHERE e.member_id = ?`, [memberId]);
  }

  enrollmentCutoff(today) {
    return addDays(today, -Math.max(0, Math.floor(Number(this.store.getSettings()?.tolerance_days) || 0)));
  }

  getEnrollmentDenial(enrollment, today = this.store.get("SELECT date('now', 'localtime') AS today").today) {
    if (!enrollment?.plan_name || !enrollment.ends_on) return 'Matrícula sem vigência';
    if (enrollment.ends_on < this.enrollmentCutoff(today)) return 'Matrícula vencida';
    return null;
  }

  getAccessDenial(member) {
    if (member.access_role !== 'student') return null;
    const today = this.store.get("SELECT date('now', 'localtime') AS today").today;
    if (member.frozen_until && member.frozen_until >= today) {
      return 'Matrícula trancada';
    }
    if (member.is_visitor) {
      if (member.status === 'blocked') return 'Acesso suspenso';
      if (!member.visitor_expires_at || member.visitor_expires_at.slice(0, 10) < today) {
        return 'Passe de visitante expirado';
      }
      return null;
    }
    if (member.partner_provider === 'wellhub' || member.partner_provider === 'totalpass') {
      if (member.status === 'blocked') return 'Acesso suspenso';
      const settings = this.store.getSettings();
      if (member.partner_provider === 'wellhub') {
        if (settings.wellhub_enabled === 'false') return 'Wellhub desativado';
        if (settings.wellhub_require_checkin === '1' && !new PartnerService(this.store).hasCheckinToday(member.id, 'wellhub')) {
          return 'Aguarde a liberação na recepção (Wellhub)';
        }
        return null;
      }
      if (settings.totalpass_enabled === 'false') return 'TotalPass desativado';
      if (!member.document?.trim()) return 'CPF TotalPass não informado';
      if (settings.totalpass_require_checkin === '1' && !new PartnerService(this.store).hasCheckinToday(member.id, 'totalpass')) {
        return 'Aguarde a liberação na recepção (TotalPass)';
      }
      return null;
    }
    const enrollment = this.getPlanEnrollment(member.id);
    const baseDenial = this.getEnrollmentDenial(enrollment, today)
      || (member.status === 'active' ? null : member.status === 'pending' ? 'Cadastro pendente' : 'Acesso suspenso');
    if (baseDenial) return baseDenial;

    const planId = enrollment?.plan_id || member.plan_id;
    const plan = planId ? this.store.get('SELECT allowed_start_time, allowed_end_time, weekly_limit FROM plans WHERE id = ?', [planId]) : null;
    if (plan?.allowed_start_time && plan?.allowed_end_time) {
      const hhmm = this.store.get("SELECT strftime('%H:%M', 'now', 'localtime') AS hhmm").hhmm;
      const inWindow = plan.allowed_start_time <= plan.allowed_end_time
        ? (hhmm >= plan.allowed_start_time && hhmm <= plan.allowed_end_time)
        : (hhmm >= plan.allowed_start_time || hhmm <= plan.allowed_end_time);
      if (!inWindow) return 'Fora do horário permitido pelo plano';
    }
    if (plan?.weekly_limit && plan.weekly_limit > 0) {
      const date = fitnessToday();
      const visits = weeklyVisits(this.store, member.id, date);
      if (!visits.includes(date) && visits.length >= plan.weekly_limit) {
        return 'Limite semanal de treinos atingido';
      }
    }
    return null;
  }

  async setAccessRole(memberId, role, { backgroundSync = false } = {}) {
    if (!ACCESS_ROLES.includes(role)) throw new Error('Tipo de acesso inválido.');
    const member = this.getMember(memberId);
    if (!member) throw new Error('Aluno não encontrado.');
    if (member.access_role !== role) {
      const status = role !== 'student' ? 'active'
        : this.getEnrollmentDenial(this.getPlanEnrollment(member.id)) ? 'pending' : 'active';
      this.store.run('UPDATE members SET access_role = ?, status = ?, manual_access = 0 WHERE id = ?', [role, status, member.id]);
    }
    const updated = this.getMember(member.id);
    const sync = backgroundSync ? this.scheduleMemberSync(updated) : await this.trySyncMemberToDevice(updated);
    return { member: this.getMemberSummary(member.id), sync };
  }

  async savePlanEnrollment(memberId, { plan_id, starts_on, ends_on = null }, { backgroundSync = false } = {}) {
    const member = this.getMember(memberId);
    if (!member) throw new Error('Aluno não encontrado.');
    if (member.access_role !== 'student') throw new Error('A equipe tem acesso permanente sem matrícula.');
    if (plan_id == null || plan_id === '') {
      this.store.transaction(() => {
        this.store.run(
          `UPDATE members SET plan_id = NULL, valid_until = NULL, status = 'pending', manual_access = 0, cancel_effective_on = NULL,
           updated_at = datetime('now', 'localtime') WHERE id = ?`,
          [member.id],
        );
        this.store.run('DELETE FROM plan_enrollments WHERE member_id = ?', [member.id]);
        this.store.run('DELETE FROM membership_charges WHERE member_id = ? AND payment_id IS NULL', [member.id]);
      });
      const updatedMember = this.getMember(member.id);
      const sync = backgroundSync ? this.scheduleMemberSync(updatedMember) : await this.trySyncMemberToDevice(updatedMember);
      return { enrollment: null, charge: null, sync, member: this.getMemberSummary(member.id) };
    }
    const plan = this.store.get('SELECT id, duration_days, price_cents FROM plans WHERE id = ?', [Number(plan_id)]);
    if (!plan || !Number.isInteger(plan.duration_days) || plan.duration_days <= 0) throw new Error('Selecione um plano válido.');
    const start = typeof starts_on === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(starts_on) ? new Date(starts_on + 'T12:00:00Z') : null;
    if (!start || !Number.isFinite(+start) || start.toISOString().slice(0, 10) !== starts_on) throw new Error('Informe a data de início da matrícula.');
    const today = this.store.get("SELECT date('now', 'localtime') AS today").today;
    if (starts_on > today) throw new Error('Informe uma data de início até hoje.');
    let endsOn = addDays(starts_on, plan.duration_days - 1);
    if (ends_on != null && String(ends_on).trim() !== '') {
      const endStr = String(ends_on).trim();
      const endDate = /^\d{4}-\d{2}-\d{2}$/.test(endStr) ? new Date(endStr + 'T12:00:00Z') : null;
      if (!endDate || !Number.isFinite(+endDate) || endDate.toISOString().slice(0, 10) !== endStr) {
        throw new Error('Informe uma data de vencimento válida.');
      }
      if (endStr < starts_on) {
        throw new Error('A data de vencimento não pode ser anterior à data da matrícula.');
      }
      endsOn = endStr;
    }
    const existingEnrollment = this.store.get(
      'SELECT plan_id, starts_on, ends_on FROM plan_enrollments WHERE member_id = ?',
      [member.id],
    );
    const isNewEnrollment = !existingEnrollment;
    const defaultEndsOn = addDays(starts_on, Math.max(0, Number(plan.duration_days) - 1));
    const hasCustomEndsOn = Boolean(ends_on && endsOn !== defaultEndsOn);
    const desiredEnrollmentChargeSource = hasCustomEndsOn ? 'enrollment_fixed' : 'enrollment';
    const chargeDue = starts_on >= addDays(today, -2) ? starts_on : today;
    const expireBefore = addDays(today, -2);
    const generateUntil = addDays(today, 10);
    let createdCharge = null;
    this.store.transaction(() => {
      this.store.run(`UPDATE members SET plan_id = ?, valid_until = ?, status = ?, manual_access = 0, cancel_effective_on = NULL,
        updated_at = datetime('now', 'localtime') WHERE id = ?`, [plan.id, endsOn, endsOn >= this.enrollmentCutoff(today) ? 'active' : 'blocked', member.id]);
      this.store.run(`INSERT INTO plan_enrollments (member_id, plan_id, starts_on, ends_on)
        VALUES (?, ?, ?, ?) ON CONFLICT(member_id) DO UPDATE SET starts_on = excluded.starts_on, ends_on = excluded.ends_on, plan_id = excluded.plan_id`,
      [member.id, plan.id, starts_on, endsOn]);

      const effectivePlanAmount = this.applyMemberDiscount(plan.price_cents, member);
      if (!member.partner_provider && Number(plan.duration_days) > 1 && effectivePlanAmount > 0) {
        const openCharge = this.store.get(
          'SELECT id, due, amount, source FROM membership_charges WHERE member_id = ? AND payment_id IS NULL ORDER BY due, id LIMIT 1',
          [member.id],
        );
        const isInitialEnrollmentCharge = openCharge
          && (openCharge.source === 'enrollment' || openCharge.source === 'enrollment_fixed');

        if (isNewEnrollment) {
          if (openCharge) {
            const nextSource = hasCustomEndsOn
              ? 'enrollment_fixed'
              : (openCharge.source === 'enrollment_fixed' ? 'enrollment' : openCharge.source);
            if (openCharge.amount !== effectivePlanAmount || nextSource !== openCharge.source) {
              this.store.run(
                'UPDATE membership_charges SET amount = ?, source = COALESCE(?, source) WHERE id = ?',
                [effectivePlanAmount, nextSource, openCharge.id],
              );
            }
            createdCharge = {
              id: openCharge.id,
              member_id: member.id,
              due: openCharge.due,
              amount: effectivePlanAmount,
              source: nextSource || 'enrollment',
            };
          } else if (!this.store.get('SELECT id FROM membership_charges WHERE member_id = ? AND due = ?', [member.id, chargeDue])) {
            const ins = this.store.run(
              'INSERT INTO membership_charges (member_id, due, amount, source) VALUES (?, ?, ?, ?)',
              [member.id, chargeDue, effectivePlanAmount, desiredEnrollmentChargeSource],
            );
            createdCharge = {
              id: ins.lastInsertRowid,
              member_id: member.id,
              due: chargeDue,
              amount: effectivePlanAmount,
              source: desiredEnrollmentChargeSource,
            };
          }
        } else if (openCharge) {
          if (isInitialEnrollmentCharge) {
            // Matrícula nova ainda não paga: mantém a cobrança inicial em aberto para recebimento imediato
            const nextSource = hasCustomEndsOn ? 'enrollment_fixed' : 'enrollment';
            if (openCharge.amount !== effectivePlanAmount || nextSource !== openCharge.source) {
              this.store.run(
                'UPDATE membership_charges SET amount = ?, source = ? WHERE id = ?',
                [effectivePlanAmount, nextSource, openCharge.id],
              );
            }
            createdCharge = {
              id: openCharge.id,
              member_id: member.id,
              due: openCharge.due,
              amount: effectivePlanAmount,
              source: nextSource,
            };
          } else if (endsOn > generateUntil) {
            // Cobrança de renovação em aberto com novo vencimento > 10 dias: remove (será gerada 10 dias antes)
            this.store.run('UPDATE gateway_charges SET membership_charge_id = NULL WHERE membership_charge_id = ?', [openCharge.id]);
            this.store.run('UPDATE point_orders SET membership_charge_id = NULL WHERE membership_charge_id = ?', [openCharge.id]);
            this.store.run('DELETE FROM membership_charges WHERE id = ? AND payment_id IS NULL', [openCharge.id]);
          } else {
            // Cobrança de renovação em aberto dentro da janela de 10 dias: sincroniza valor e vencimento
            const targetDue = endsOn >= expireBefore ? endsOn : openCharge.due;
            const duplicateOnTargetDue = targetDue !== openCharge.due
              && this.store.get(
                'SELECT id FROM membership_charges WHERE member_id = ? AND due = ? AND id <> ?',
                [member.id, targetDue, openCharge.id],
              );
            if (duplicateOnTargetDue) {
              this.store.run('UPDATE gateway_charges SET membership_charge_id = NULL WHERE membership_charge_id = ?', [openCharge.id]);
              this.store.run('UPDATE point_orders SET membership_charge_id = NULL WHERE membership_charge_id = ?', [openCharge.id]);
              this.store.run('DELETE FROM membership_charges WHERE id = ? AND payment_id IS NULL', [openCharge.id]);
            } else {
              if (openCharge.amount !== effectivePlanAmount || targetDue !== openCharge.due) {
                this.store.run(
                  'UPDATE membership_charges SET due = ?, amount = ? WHERE id = ?',
                  [targetDue, effectivePlanAmount, openCharge.id],
                );
              }
              createdCharge = {
                id: openCharge.id,
                member_id: member.id,
                due: targetDue,
                amount: effectivePlanAmount,
                source: openCharge.source || 'auto',
              };
            }
          }
        } else if (endsOn >= expireBefore && endsOn <= generateUntil) {
          // Aluno já pago sem cobrança em aberto: só gera se o novo vencimento estiver dentro dos próximos 10 dias (com vencimento na nova data)
          if (!this.store.get('SELECT id FROM membership_charges WHERE member_id = ? AND due = ?', [member.id, endsOn])) {
            const ins = this.store.run(
              "INSERT INTO membership_charges (member_id, due, amount, source) VALUES (?, ?, ?, 'auto')",
              [member.id, endsOn, effectivePlanAmount],
            );
            createdCharge = {
              id: ins.lastInsertRowid,
              member_id: member.id,
              due: endsOn,
              amount: effectivePlanAmount,
              source: 'auto',
            };
          }
        }
      }
    });
    const updatedMember = this.getMember(member.id);
    const sync = backgroundSync ? this.scheduleMemberSync(updatedMember) : await this.trySyncMemberToDevice(updatedMember);
    return { enrollment: this.getPlanEnrollment(member.id), charge: createdCharge, sync, member: this.getMemberSummary(member.id) };
  }

  deleteMembershipCharge(chargeId) {
    const id = Number(chargeId);
    if (!Number.isInteger(id) || id <= 0) {
      throw new Error('ID de cobrança inválido.');
    }
    const charge = this.store.get('SELECT id, member_id, due, amount, payment_id FROM membership_charges WHERE id = ?', [id]);
    if (!charge) {
      throw new Error('Cobrança não encontrada.');
    }
    if (charge.payment_id != null) {
      throw new Error('Esta cobrança já foi paga e não pode ser removida.');
    }
    this.store.transaction(() => {
      this.store.run('UPDATE gateway_charges SET membership_charge_id = NULL WHERE membership_charge_id = ?', [id]);
      this.store.run('UPDATE point_orders SET membership_charge_id = NULL WHERE membership_charge_id = ?', [id]);
      this.store.run('DELETE FROM membership_charges WHERE id = ? AND payment_id IS NULL', [id]);
    });
    return { ok: true, id, member_id: charge.member_id, due: charge.due, amount: charge.amount };
  }

  async setMemberStatus(memberId, status, { backgroundSync = false } = {}) {
    if (!['active', 'blocked', 'pending'].includes(status)) {
      throw new Error('Status invalido.');
    }
    const member = this.getMember(memberId);
    if (!member) {
      throw new Error('Cliente nao encontrado.');
    }
    if (member.access_role !== 'student') throw new Error('Altere o tipo de acesso para remover a permissão permanente da equipe.');

    const denial = status === 'active' && this.getEnrollmentDenial(this.getPlanEnrollment(member.id));
    if (denial) {
      throw new Error(`${denial}. Atualize o plano e a vigência da matrícula.`);
    }
    this.store.run(
      "UPDATE members SET status = ?, manual_access = ?, cancel_effective_on = CASE WHEN ? = 'active' THEN NULL ELSE cancel_effective_on END, updated_at = datetime('now', 'localtime') WHERE id = ?",
      [status, status === 'blocked' ? 1 : 0, status, member.id],
    );

    const updated = this.getMember(member.id);
    const sync = backgroundSync ? this.scheduleMemberSync(updated) : await this.trySyncMemberToDevice(updated);
    return { member: this.getMemberSummary(member.id), sync };
  }

  listPayments(options = 100) {
    const opts = typeof options === 'number' ? { limit: options, q: '' } : (options || {});
    const limit = Math.min(300, Math.max(1, Number(opts.limit || 100)));
    const q = String(opts.q || '').trim();
    const params = [];
    let where = '';
    if (q) {
      where = 'WHERE m.name LIKE ? OR COALESCE(m.document, "") LIKE ?';
      params.push(`%${q}%`, `%${q}%`);
    }
    params.push(limit);
    return this.store.all(
      `SELECT pay.*, m.name AS member_name, m.document AS member_document, m.valid_until AS member_valid_until, p.name AS plan_name
       FROM payments pay
       JOIN members m ON m.id = pay.member_id
       LEFT JOIN plans p ON p.id = pay.plan_id
       ${where}
       ORDER BY pay.paid_at DESC, pay.id DESC
       LIMIT ?`,
      params,
    );
  }

  createMembershipCharge(memberId, { due, amount }) {
    const member = this.getMember(memberId);
    if (!member) throw new Error('Aluno não encontrado.');
    if (typeof due !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(due)) throw new Error('Informe um vencimento válido.');
    const parsed = new Date(due + 'T12:00:00Z');
    if (!Number.isFinite(+parsed) || parsed.toISOString().slice(0, 10) !== due) throw new Error('Informe um vencimento válido.');
    if (!Number.isSafeInteger(amount) || amount <= 0) throw new Error('Informe um valor maior que zero.');
    if (this.store.get('SELECT id FROM membership_charges WHERE member_id = ? AND due = ?', [member.id, due])) {
      throw new Error('Já existe uma mensalidade para esse vencimento.');
    }
    const { lastInsertRowid } = this.store.run(
      'INSERT INTO membership_charges (member_id, due, amount) VALUES (?, ?, ?)', [member.id, due, amount],
    );
    return { id: lastInsertRowid, member_id: member.id, due, amount };
  }

  normalizeSplitPayments(splitPayments) {
    if (!Array.isArray(splitPayments)) return null;
    const parts = [];
    for (const item of splitPayments) {
      const amount = Math.round(Number(item?.amount_cents ?? 0));
      if (!Number.isFinite(amount) || amount < 0) {
        throw Object.assign(new Error('Valor inválido nas formas de pagamento.'), { statusCode: 400 });
      }
      if (amount === 0) continue;
      const method = String(item?.method || '').trim();
      if (!method) {
        throw Object.assign(new Error('Selecione a forma de pagamento para cada valor informado.'), { statusCode: 400 });
      }
      parts.push({ method, amount_cents: amount });
    }
    return parts;
  }

  dispatchReceiptPrint(payment, member = null) {
    if (!payment) return false;
    const settings = this.store.getSettings();
    if (settings.receipt_direct_print === '0') return false;
    const printerName = String(settings.receipt_printer_name || '').trim() || process.env.EDGE_PRINTER_NAME || 'MP-4200 TH';
    const payload = { ...buildPaymentReceiptPayload(this.store, payment, member), printerName };
    if (this.edgeCloudHub?.hasConnectedEdge?.()) {
      this.edgeCloudHub.enqueueCommand('print_receipt', payload);
      return true;
    }
    const isCloudRole = String(process.env.EDGE_ROLE || '').trim().toLowerCase() === 'cloud';
    if (!isCloudRole && process.platform === 'win32') {
      printReceiptToWindowsPrinter(payload, { printerName }).catch(() => {});
      return true;
    }
    return false;
  }

  async recordPayment(payload, options = {}) {
    const { backgroundSync = false, autoPrint = false } = options;
    const { _updatedMember, ...result } = this.recordPaymentSync(payload, options);
    const sync = _updatedMember
      ? (backgroundSync ? this.scheduleMemberSync(_updatedMember) : await this.trySyncMemberToDevice(_updatedMember))
      : null;
    const directPrinted = Boolean(
      autoPrint &&
      result?.payment &&
      !result.alreadyRecorded &&
      Number(result.payment.amount_cents || 0) > 0 &&
      this.dispatchReceiptPrint(result.payment, result.member),
    );
    return { ...result, sync, directPrinted };
  }

  recordPaymentSync({ member_id, plan_id, amount_cents, method = 'pix', external_id = null, notes = null, charge_id = null, use_credit = false, credit_excess_cents = 0, staff_id = null, commission_cents = 0, split_payments = null, debt_cents = 0, debt_due_date = null, debt_notes = null } = {},
    { requireOpenCash = false, reconcileOpenCharge = false, exactCharge = false, allowDiscount = false, onRecorded = null, separateOnlineCash = false } = {}) {
    const existing = external_id && this.store.get('SELECT * FROM payments WHERE external_id = ?', [external_id]);
    if (existing) {
      const creditUsed = this.store.get(
        'SELECT COALESCE(SUM(-delta_cents), 0) AS used FROM member_credit_logs WHERE payment_id = ?',
        [existing.id],
      )?.used || 0;
      const recordedGross = existing.amount_cents + creditUsed;
      if (existing.member_id !== Number(member_id) ||
          (amount_cents != null && existing.amount_cents !== Number(amount_cents) && recordedGross !== Number(amount_cents))) {
        throw Object.assign(new Error('Transação já registrada para outro cadastro ou valor.'), { statusCode: 409 });
      }
      if (onRecorded) this.store.transaction(() => onRecorded(existing.id));
      return { payment: existing, member: this.getMember(member_id), sync: null, alreadyRecorded: true };
    }
    const openCash = this.store.get("SELECT id FROM cash_sessions WHERE status = 'open' ORDER BY id DESC LIMIT 1");
    if (requireOpenCash && !openCash) {
      throw Object.assign(new Error('Caixa fechado. Abra o caixa para registrar o recebimento.'), {
        statusCode: 409, code: 'CASH_CLOSED',
      });
    }
    const member = this.getMember(member_id);
    if (!member) {
      throw new Error('Cliente nao encontrado.');
    }
    if (member.access_role !== 'student') throw new Error('Acesso da equipe não exige mensalidade.');

    const charge = this.store.get(
      'SELECT * FROM membership_charges WHERE member_id = ? AND payment_id IS NULL ORDER BY due, id LIMIT 1',
      [member.id],
    );
    const matchesOpen = reconcileOpenCharge && !exactCharge && charge && charge_id == null &&
      (Number(amount_cents) === charge.amount || (allowDiscount && Number(amount_cents) > 0)) &&
      (!plan_id || Number(plan_id) === member.plan_id);
    const matchesEnrollment = !exactCharge && charge && charge_id == null &&
      (charge.source === 'enrollment' || charge.source === 'enrollment_fixed') &&
      (!plan_id || Number(plan_id) === member.plan_id);
    if ((charge || charge_id) && Number(charge_id) !== charge?.id && !matchesOpen && !matchesEnrollment) {
      const err = new Error('Selecione a primeira mensalidade em aberto e atualize a tela se necessário.');
      err.statusCode = 409;
      throw err;
    }
    const planChangedOnReconcile = Boolean(
      reconcileOpenCharge && plan_id && Number(plan_id) !== Number(member.plan_id),
    );
    if (reconcileOpenCharge && charge && !planChangedOnReconcile && !allowDiscount && Number(amount_cents) !== charge.amount) {
      throw Object.assign(new Error('Valor confirmado difere da mensalidade. Confira a cobrança.'), { statusCode: 409 });
    }
    const chosenPlanId = planChangedOnReconcile
      ? Number(plan_id)
      : (charge && (reconcileOpenCharge || exactCharge))
        ? member.plan_id
        : (plan_id ? Number(plan_id) : member.plan_id);
    const plan = chosenPlanId ? this.store.get('SELECT * FROM plans WHERE id = ?', [chosenPlanId]) : null;
    if (!plan) throw new Error('Selecione um plano para registrar a mensalidade.');
    const hasExplicitAmount = amount_cents !== undefined && amount_cents !== null;
    const finalAmount = planChangedOnReconcile
      ? (hasExplicitAmount ? Number(amount_cents) : plan?.price_cents)
      : ((exactCharge || reconcileOpenCharge) && !(allowDiscount && hasExplicitAmount && Number(amount_cents) > 0)
          ? (charge?.amount ?? (hasExplicitAmount ? Number(amount_cents) : plan?.price_cents))
          : (hasExplicitAmount ? Number(amount_cents) : (charge?.amount ?? plan?.price_cents)));

    if (!Number.isSafeInteger(finalAmount) || finalAmount <= 0) {
      throw new Error('Valor do pagamento invalido.');
    }

    const hasSplitsOrDebt = (Array.isArray(split_payments) && split_payments.length > 0) || Number(debt_cents || 0) > 0;
    if ((reconcileOpenCharge || requireOpenCash) && !hasSplitsOrDebt) {
      const recentSame = this.store.get(
        `SELECT * FROM payments
         WHERE member_id = ? AND status = 'paid' AND amount_cents = ?
           AND COALESCE(notes, '') NOT LIKE '%Débito restante%'
           AND paid_at >= datetime('now', 'localtime', '-3 minutes')
           ${reconcileOpenCharge ? 'AND external_id IS NULL' : ''}
         ORDER BY id DESC LIMIT 1`,
        [member.id, finalAmount],
      );
      if (recentSame) {
        if (reconcileOpenCharge) {
          if (onRecorded) this.store.transaction(() => onRecorded(recentSame.id));
          return { payment: recentSame, member: this.getMember(member.id), sync: null, alreadyRecorded: true };
        }
        throw Object.assign(
          new Error('Já existe um pagamento igual registrado para este aluno nos últimos 3 minutos. Confira o histórico antes de lançar novamente.'),
          { statusCode: 409 },
        );
      }
    }

    const today = this.store.get("SELECT date('now', 'localtime') AS today").today;
    const enrollment = this.getPlanEnrollment(member.id);
    const isInitialEnrollmentCharge = !planChangedOnReconcile && (
      charge?.source === 'enrollment_fixed'
      || (
        charge?.source === 'enrollment'
        && Number(plan.duration_days) > 1
        && Boolean(enrollment?.ends_on)
        && enrollment.ends_on > today
        && enrollment.starts_on >= addDays(today, -3)
      )
    );
    const currentDue = [enrollment?.ends_on, member.valid_until]
      .filter((d) => typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d))
      .sort()
      .pop() || null;
    const chargeDue = charge?.source !== 'enrollment' && !isInitialEnrollmentCharge && charge?.due && /^\d{4}-\d{2}-\d{2}$/.test(charge.due)
      ? charge.due
      : null;
    const baseDue = chargeDue || currentDue;
    const extendsCurrent = Boolean(baseDue && baseDue >= today);
    const newValidUntil = isInitialEnrollmentCharge && currentDue && currentDue >= today
      ? currentDue
      : (extendsCurrent
          ? addDays(baseDue, plan.duration_days)
          : addDays(today, plan.duration_days > 1 ? plan.duration_days : 0));

    const availableCredit = Number(member.credit_cents || 0);
    const creditUsedCents = use_credit && availableCredit > 0 ? Math.min(availableCredit, finalAmount) : 0;
    const netAmountCents = Math.max(0, finalAmount - creditUsedCents);

    const parsedSplits = this.normalizeSplitPayments(split_payments);
    const parsedDebtCents = Math.round(Number(debt_cents || 0));
    const parsedExcessCreditCents = Math.round(Number(credit_excess_cents || 0));
    if (!Number.isSafeInteger(parsedDebtCents) || parsedDebtCents < 0) {
      throw Object.assign(new Error('Valor de débito inválido.'), { statusCode: 400 });
    }
    if (!Number.isSafeInteger(parsedExcessCreditCents) || parsedExcessCreditCents < 0) {
      throw Object.assign(new Error('Valor de crédito excedente inválido.'), { statusCode: 400 });
    }
    if (parsedDebtCents > 0 && parsedExcessCreditCents > 0) {
      throw Object.assign(new Error('Não é possível registrar débito e crédito excedente simultaneamente.'), { statusCode: 400 });
    }
    if (parsedSplits !== null && parsedExcessCreditCents > 0) {
      throw Object.assign(new Error('Não é possível registrar pagamento dividido e crédito excedente simultaneamente.'), { statusCode: 400 });
    }
    if (reconcileOpenCharge && (parsedSplits !== null || parsedDebtCents > 0 || parsedExcessCreditCents > 0)) {
      throw Object.assign(new Error('Conciliação automática não suporta pagamento dividido, débito ou crédito excedente.'), { statusCode: 400 });
    }

    const usesSplitOrDebt = parsedSplits !== null || parsedDebtCents > 0;
    let paidParts;
    if (usesSplitOrDebt) {
      paidParts = parsedSplits !== null
        ? parsedSplits
        : (netAmountCents - parsedDebtCents > 0 ? [{ method, amount_cents: netAmountCents - parsedDebtCents }] : []);
      const sumPaid = paidParts.reduce((acc, p) => acc + p.amount_cents, 0);
      if (sumPaid + parsedDebtCents !== netAmountCents) {
        throw Object.assign(
          new Error(`Soma das formas de pagamento + débito (${((sumPaid + parsedDebtCents) / 100).toFixed(2)}) difere do total a cobrar (${(netAmountCents / 100).toFixed(2)}).`),
          { statusCode: 400 },
        );
      }
      if (paidParts.length === 0 && parsedDebtCents === 0 && creditUsedCents > 0) {
        paidParts = [{ method, amount_cents: 0 }];
      }
    } else {
      paidParts = [{ method, amount_cents: netAmountCents + parsedExcessCreditCents }];
    }

    const dueDateNorm = debt_due_date && /^\d{4}-\d{2}-\d{2}$/.test(String(debt_due_date).trim())
      ? String(debt_due_date).trim()
      : null;

    const txResult = this.store.transaction(() => {
      const insertedPaymentIds = [];
      let primaryPaymentId = null;

      for (let i = 0; i < paidParts.length; i++) {
        const part = paidParts[i];
        const partNotesList = [notes];
        if (i === 0 && creditUsedCents > 0) {
          partNotesList.push(`Crédito utilizado: R$ ${(creditUsedCents / 100).toFixed(2).replace('.', ',')}`);
        }
        if (paidParts.length > 1) {
          partNotesList.push(`Pagamento misto (${i + 1}/${paidParts.length})`);
        }
        if (i === 0 && parsedDebtCents > 0) {
          partNotesList.push(`Débito restante: R$ ${(parsedDebtCents / 100).toFixed(2).replace('.', ',')}`);
        }
        if (i === 0 && parsedExcessCreditCents > 0) {
          partNotesList.push(`Crédito gerado: R$ ${(parsedExcessCreditCents / 100).toFixed(2).replace('.', ',')}`);
        }
        const partNotes = partNotesList.filter(Boolean).join(' · ') || null;

        const payment = this.store.run(
          `INSERT INTO payments (member_id, plan_id, amount_cents, method, status, external_id, notes)
           VALUES (?, ?, ?, ?, 'paid', ?, ?)`,
          [member.id, plan?.id || null, part.amount_cents, part.method, i === 0 ? external_id : null, partNotes],
        );
        const pid = payment.lastInsertRowid;
        insertedPaymentIds.push(pid);
        if (primaryPaymentId == null) primaryPaymentId = pid;

        if (!separateOnlineCash && openCash && part.amount_cents > 0) {
          this.store.run(
            'INSERT INTO cash_movements (session_id, type, amount_cents, method, description) VALUES (?, ?, ?, ?, ?)',
            [openCash.id, 'payment', part.amount_cents, part.method, `Mensalidade: ${member.name}${plan ? ` (${plan.name})` : ''}`],
          );
        }
      }

      if (creditUsedCents > 0 || parsedExcessCreditCents > 0) {
        let runningCredit = availableCredit;
        if (creditUsedCents > 0) {
          runningCredit = Math.max(0, runningCredit - creditUsedCents);
          this.store.run(
            `INSERT INTO member_credit_logs (member_id, delta_cents, balance_after_cents, reason, payment_id)
             VALUES (?, ?, ?, ?, ?)`,
            [member.id, -creditUsedCents, runningCredit, `Abatido no pagamento (${plan.name})`, primaryPaymentId],
          );
        }
        if (parsedExcessCreditCents > 0) {
          runningCredit += parsedExcessCreditCents;
          this.store.run(
            `INSERT INTO member_credit_logs (member_id, delta_cents, balance_after_cents, reason, payment_id)
             VALUES (?, ?, ?, ?, ?)`,
            [member.id, parsedExcessCreditCents, runningCredit, `Excedente em crédito (${plan.name})`, primaryPaymentId],
          );
        }
        this.store.run(
          "UPDATE members SET credit_cents = ?, updated_at = datetime('now', 'localtime') WHERE id = ?",
          [runningCredit, member.id],
        );
      }

      let createdDebtId = null;
      if (parsedDebtCents > 0) {
        const debtNoteFinal = String(debt_notes || notes || `Saldo pendente (${plan.name})`).trim();
        const debtRes = this.store.run(
          `INSERT INTO member_debts (member_id, origin_payment_id, plan_id, amount_cents, status, due_date, notes)
           VALUES (?, ?, ?, ?, 'open', ?, ?)`,
          [member.id, primaryPaymentId, plan.id, parsedDebtCents, dueDateNorm, debtNoteFinal],
        );
        createdDebtId = debtRes.lastInsertRowid;
      }

      if (charge && primaryPaymentId != null) {
        this.store.run(
          'UPDATE membership_charges SET payment_id = ?, amount = ? WHERE id = ?',
          [primaryPaymentId, finalAmount, charge.id],
        );
      } else if (charge && primaryPaymentId == null && parsedDebtCents > 0) {
        this.store.run('DELETE FROM membership_charges WHERE id = ? AND payment_id IS NULL', [charge.id]);
      }
      const overdue = charge && this.store.get(
        'SELECT id FROM membership_charges WHERE member_id = ? AND payment_id IS NULL AND due < ? LIMIT 1', [member.id, today],
      );
      this.store.run(
        `UPDATE members SET status = ?, manual_access = 0, cancel_effective_on = NULL, plan_id = COALESCE(?, plan_id), valid_until = ?,
         updated_at = datetime('now', 'localtime') WHERE id = ?`,
        [overdue ? 'blocked' : 'active', plan.id, overdue ? member.valid_until : newValidUntil, member.id],
      );
      if (!overdue) {
        const startsOn = extendsCurrent ? (enrollment?.starts_on || today) : today;
        this.store.run(
          `INSERT INTO plan_enrollments (member_id, plan_id, starts_on, ends_on)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(member_id) DO UPDATE SET plan_id = excluded.plan_id, starts_on = excluded.starts_on, ends_on = excluded.ends_on`,
          [member.id, plan.id, startsOn, newValidUntil],
        );
      }
      for (const pid of insertedPaymentIds) {
        this.store.run('UPDATE payments SET enrollment_ends_on = ? WHERE id = ?', [overdue ? null : newValidUntil, pid]);
      }
      const commCents = Math.round(Number(commission_cents || 0));
      if (staff_id && primaryPaymentId != null && Number.isSafeInteger(commCents) && commCents > 0) {
        const staff = this.store.get('SELECT id, name FROM staff WHERE id = ?', [Number(staff_id)]);
        if (staff) {
          this.store.run(
            `INSERT INTO commissions (staff_id, staff_name, source_type, source_id, description, amount_cents)
             VALUES (?, ?, 'payment', ?, ?, ?)`,
            [staff.id, staff.name, primaryPaymentId, `Mensalidade: ${member.name} (${plan.name})`, commCents],
          );
        }
      }
      if (onRecorded && (primaryPaymentId != null || createdDebtId != null)) onRecorded(primaryPaymentId);
      if (primaryPaymentId != null || createdDebtId != null) {
        this.store.run(
          `UPDATE member_referrals
           SET status = 'converted',
               converted_at = COALESCE(converted_at, datetime('now', 'localtime'))
           WHERE referred_member_id = ? AND status = 'pending'`,
          [member.id],
        );
      }
      return { insertedPaymentIds, createdDebtId };
    });

    const updatedMember = this.getMember(member.id);
    const payments = txResult.insertedPaymentIds.map((pid) => this.store.get('SELECT * FROM payments WHERE id = ?', [pid]));
    const debt = txResult.createdDebtId ? this.store.get('SELECT * FROM member_debts WHERE id = ?', [txResult.createdDebtId]) : null;

    return {
      payment: payments[0] || null,
      payments,
      debt,
      member: this.getMemberSummary(member.id),
      sync: null,
      credit_used_cents: creditUsedCents,
      _updatedMember: updatedMember,
    };
  }

  listMemberDebts(memberId = null, { status = 'open' } = {}) {
    const clauses = [];
    const params = [];
    if (memberId != null) {
      clauses.push('d.member_id = ?');
      params.push(Number(memberId));
    }
    if (status && status !== 'all') {
      clauses.push('d.status = ?');
      params.push(status);
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    return this.store.all(
      `SELECT d.*, m.name AS member_name, m.document AS member_document, p.name AS plan_name,
              (d.amount_cents - d.paid_cents) AS remaining_cents
       FROM member_debts d
       JOIN members m ON m.id = d.member_id
       LEFT JOIN plans p ON p.id = d.plan_id
       ${where}
       ORDER BY CASE WHEN d.status = 'open' THEN 0 ELSE 1 END, COALESCE(d.due_date, '9999-12-31') ASC, d.id DESC`,
      params,
    );
  }

  async deletePayment(paymentId, { backgroundSync = false } = {}) {
    const id = Number(paymentId);
    if (!Number.isInteger(id) || id <= 0) {
      throw Object.assign(new Error('Pagamento inválido.'), { statusCode: 400 });
    }
    const payment = this.store.get('SELECT * FROM payments WHERE id = ?', [id]);
    if (!payment) {
      throw Object.assign(new Error('Pagamento não encontrado.'), { statusCode: 404 });
    }
    const member = this.getMember(payment.member_id);

    this.store.transaction(() => {
      this.store.run('UPDATE membership_charges SET payment_id = NULL WHERE payment_id = ?', [id]);
      this.store.run('UPDATE payment_receipts SET payment_id = NULL WHERE payment_id = ?', [id]);
      this.store.run('UPDATE gateway_charges SET payment_id = NULL WHERE payment_id = ?', [id]);
      this.store.run('UPDATE point_orders SET payment_id = NULL WHERE payment_id = ?', [id]);

      const creditDelta = this.store.get(
        'SELECT COALESCE(SUM(delta_cents), 0) AS total FROM member_credit_logs WHERE payment_id = ?',
        [id],
      )?.total || 0;
      if (creditDelta !== 0 && member) {
        const nextCredit = Math.max(0, Number(member.credit_cents || 0) - creditDelta);
        this.store.run(
          "UPDATE members SET credit_cents = ?, updated_at = datetime('now', 'localtime') WHERE id = ?",
          [nextCredit, member.id],
        );
      }
      this.store.run('DELETE FROM member_credit_logs WHERE payment_id = ?', [id]);
      this.store.run("DELETE FROM member_debts WHERE origin_payment_id = ? AND status = 'open'", [id]);
      this.store.run('UPDATE member_debts SET origin_payment_id = NULL WHERE origin_payment_id = ?', [id]);
      this.store.run("DELETE FROM commissions WHERE source_type = 'payment' AND source_id = ?", [id]);

      const openSession = this.store.get(
        "SELECT id FROM cash_sessions WHERE status = 'open' ORDER BY id DESC LIMIT 1",
      );
      if (openSession && Number(payment.amount_cents) > 0) {
        this.store.run(
          `DELETE FROM cash_movements WHERE id IN (
            SELECT id FROM cash_movements
            WHERE session_id = ? AND type = 'payment' AND amount_cents = ? AND method = ?
              AND (? IS NULL OR description LIKE ?)
            ORDER BY id DESC LIMIT 1
          )`,
          [
            openSession.id,
            payment.amount_cents,
            payment.method,
            member?.name || null,
            member?.name ? `Mensalidade: ${member.name}%` : null,
          ],
        );
      }

      this.store.run('DELETE FROM payments WHERE id = ?', [id]);

      if (member && member.access_role === 'student') {
        const today = this.store.get("SELECT date('now', 'localtime') AS today").today;
        const remainingPaid = this.store.all(
          `SELECT p.*, pl.duration_days AS plan_duration_days
           FROM payments p
           LEFT JOIN plans pl ON pl.id = p.plan_id
           WHERE p.member_id = ? AND COALESCE(p.status, 'paid') = 'paid' AND p.enrollment_ends_on IS NOT NULL
           ORDER BY p.paid_at ASC, p.id ASC`,
          [member.id],
        );
        if (remainingPaid.length > 0) {
          let runningValidUntil = null;
          let lastPlanId = member.plan_id;
          for (const p of remainingPaid) {
            const paidDate = String(p.paid_at || today).slice(0, 10);
            const durationDays = Number(p.plan_duration_days || 30);
            const notesStr = String(p.notes || '');
            const isFollowupSplit =
              /Pagamento misto \(\d+\/\d+\)/.test(notesStr) && !/Pagamento misto \(1\/\d+\)/.test(notesStr);
            if (!isFollowupSplit) {
              const baseDate = runningValidUntil && runningValidUntil >= paidDate ? runningValidUntil : paidDate;
              runningValidUntil = addDays(baseDate, durationDays);
            }
            if (runningValidUntil) {
              this.store.run('UPDATE payments SET enrollment_ends_on = ? WHERE id = ?', [runningValidUntil, p.id]);
            }
            if (p.plan_id) lastPlanId = p.plan_id;
          }
          const nextEndsOn = runningValidUntil;
          const nextPlanId = lastPlanId || member.plan_id;
          const nextStatus = nextEndsOn >= this.enrollmentCutoff(today) ? 'active' : 'blocked';
          this.store.run(
            `UPDATE members SET valid_until = ?, plan_id = COALESCE(?, plan_id), status = ?,
             updated_at = datetime('now', 'localtime') WHERE id = ?`,
            [nextEndsOn, nextPlanId, nextStatus, member.id],
          );
          if (nextPlanId) {
            this.store.run(
              `INSERT INTO plan_enrollments (member_id, plan_id, starts_on, ends_on)
               VALUES (?, ?, ?, ?)
               ON CONFLICT(member_id) DO UPDATE SET plan_id = excluded.plan_id, ends_on = excluded.ends_on`,
              [member.id, nextPlanId, today, nextEndsOn],
            );
          }
        } else {
          this.store.run(
            `UPDATE members SET valid_until = NULL, status = 'pending', manual_access = 0,
             updated_at = datetime('now', 'localtime') WHERE id = ?`,
            [member.id],
          );
          this.store.run('DELETE FROM plan_enrollments WHERE member_id = ?', [member.id]);
        }
      }
    });

    const updatedMember = member ? this.getMember(member.id) : null;
    const sync = updatedMember
      ? (backgroundSync ? this.scheduleMemberSync(updatedMember) : await this.trySyncMemberToDevice(updatedMember))
      : null;
    return { ok: true, id, member: updatedMember ? this.getMemberSummary(updatedMember.id) : null, sync };
  }

  payMemberDebt(debtId, { amount_cents = null, method = 'pix', split_payments = null, notes = null } = {}, { requireOpenCash = true } = {}) {
    const openCash = this.store.get("SELECT id FROM cash_sessions WHERE status = 'open' ORDER BY id DESC LIMIT 1");
    if (requireOpenCash && !openCash) {
      throw Object.assign(new Error('Caixa fechado. Abra o caixa para registrar o recebimento.'), {
        statusCode: 409, code: 'CASH_CLOSED',
      });
    }
    const debt = this.store.get('SELECT * FROM member_debts WHERE id = ?', [Number(debtId)]);
    if (!debt) throw Object.assign(new Error('Débito não encontrado.'), { statusCode: 404 });
    if (debt.status !== 'open') throw Object.assign(new Error('Este débito já foi encerrado.'), { statusCode: 409 });

    const remaining = Number(debt.amount_cents) - Number(debt.paid_cents || 0);
    const parsedSplits = this.normalizeSplitPayments(split_payments);
    const parts = parsedSplits !== null
      ? parsedSplits
      : [{ method: String(method || 'pix').trim(), amount_cents: amount_cents != null ? Math.round(Number(amount_cents)) : remaining }];

    if (!parts.length) {
      throw Object.assign(new Error('Informe ao menos um valor para receber o débito.'), { statusCode: 400 });
    }
    const totalPay = parts.reduce((acc, p) => acc + p.amount_cents, 0);
    if (!Number.isSafeInteger(totalPay) || totalPay <= 0 || totalPay > remaining) {
      throw Object.assign(new Error(`Valor deve ser maior que zero e até R$ ${(remaining / 100).toFixed(2)}.`), { statusCode: 400 });
    }

    const member = this.getMember(debt.member_id);
    const tx = this.store.transaction(() => {
      const paymentIds = [];
      for (let i = 0; i < parts.length; i++) {
        const part = parts[i];
        const noteStr = [
          `Quitação de débito #${debt.id}`,
          parts.length > 1 ? `Pagamento misto (${i + 1}/${parts.length})` : null,
          notes,
        ].filter(Boolean).join(' · ');
        const res = this.store.run(
          `INSERT INTO payments (member_id, plan_id, amount_cents, method, status, notes)
           VALUES (?, ?, ?, ?, 'paid', ?)`,
          [debt.member_id, debt.plan_id, part.amount_cents, part.method, noteStr],
        );
        paymentIds.push(res.lastInsertRowid);
        if (openCash) {
          this.store.run(
            'INSERT INTO cash_movements (session_id, type, amount_cents, method, description) VALUES (?, ?, ?, ?, ?)',
            [openCash.id, 'payment', part.amount_cents, part.method, `Quitação de débito: ${member?.name || `#${debt.member_id}`}`],
          );
        }
      }
      const nextPaid = Number(debt.paid_cents || 0) + totalPay;
      const fullyPaid = nextPaid >= Number(debt.amount_cents);
      this.store.run(
        `UPDATE member_debts
         SET paid_cents = ?, status = ?, paid_at = CASE WHEN ? THEN datetime('now', 'localtime') ELSE paid_at END
         WHERE id = ?`,
        [nextPaid, fullyPaid ? 'paid' : 'open', fullyPaid ? 1 : 0, debt.id],
      );
      return paymentIds;
    });

    return {
      debt: this.store.get('SELECT *, (amount_cents - paid_cents) AS remaining_cents FROM member_debts WHERE id = ?', [debt.id]),
      payments: tx.map((pid) => this.store.get('SELECT * FROM payments WHERE id = ?', [pid])),
      member: this.getMemberSummary(debt.member_id),
    };
  }

  cancelMemberDebt(debtId, { reason = null } = {}) {
    const debt = this.store.get('SELECT * FROM member_debts WHERE id = ?', [Number(debtId)]);
    if (!debt) throw Object.assign(new Error('Débito não encontrado.'), { statusCode: 404 });
    if (debt.status !== 'open') throw Object.assign(new Error('Somente débitos em aberto podem ser cancelados.'), { statusCode: 409 });
    const nextNotes = [debt.notes, reason ? `Cancelado: ${String(reason).trim()}` : 'Cancelado pela recepção'].filter(Boolean).join(' · ');
    this.store.run(
      "UPDATE member_debts SET status = 'cancelled', notes = ?, paid_at = datetime('now', 'localtime') WHERE id = ?",
      [nextNotes, debt.id],
    );
    return {
      debt: this.store.get('SELECT * FROM member_debts WHERE id = ?', [debt.id]),
      member: this.getMemberSummary(debt.member_id),
    };
  }

  listMemberCreditLogs(memberId, limit = 20) {
    return this.store.all(
      'SELECT * FROM member_credit_logs WHERE member_id = ? ORDER BY id DESC LIMIT ?',
      [Number(memberId), Number(limit)],
    );
  }

  adjustMemberCredit(memberId, { amount_cents, type = 'add', reason = '' } = {}) {
    const member = this.getMember(memberId);
    if (!member) throw new Error('Aluno não encontrado.');
    const cents = Math.round(Number(amount_cents || 0));
    if (!Number.isFinite(cents) || cents <= 0) {
      throw new Error('Informe um valor de crédito maior que zero.');
    }
    const current = Number(member.credit_cents || 0);
    const delta = type === 'remove' ? -cents : cents;
    const nextBalance = current + delta;
    if (nextBalance < 0) {
      throw new Error('Saldo de crédito insuficiente para remover esse valor.');
    }

    this.store.transaction(() => {
      this.store.run(
        "UPDATE members SET credit_cents = ?, updated_at = datetime('now', 'localtime') WHERE id = ?",
        [nextBalance, member.id],
      );
      this.store.run(
        `INSERT INTO member_credit_logs (member_id, delta_cents, balance_after_cents, reason)
         VALUES (?, ?, ?, ?)`,
        [member.id, delta, nextBalance, String(reason || '').trim() || (delta > 0 ? 'Crédito adicionado' : 'Crédito removido')],
      );
    });

    return {
      member: this.getMember(member.id),
      credit_cents: nextBalance,
      logs: this.listMemberCreditLogs(member.id),
    };
  }

  syncMembershipCharges(refToday = null) {
    const today = refToday || this.store.get("SELECT date('now', 'localtime') AS today").today;
    const expireBefore = addDays(today, -2);
    const staleBefore = addDays(today, -90);
    const generateUntil = addDays(today, 10);

    const expiredChargeIdsQuery = `
      SELECT id FROM membership_charges
      WHERE payment_id IS NULL
        AND ((COALESCE(source, 'auto') = 'auto' AND due < ?) OR due < ?)
    `;
    this.store.run(`UPDATE gateway_charges SET membership_charge_id = NULL WHERE membership_charge_id IN (${expiredChargeIdsQuery})`, [expireBefore, staleBefore]);
    this.store.run(`UPDATE point_orders SET membership_charge_id = NULL WHERE membership_charge_id IN (${expiredChargeIdsQuery})`, [expireBefore, staleBefore]);

    const expiredResult = this.store.run(
      "DELETE FROM membership_charges WHERE payment_id IS NULL AND COALESCE(source, 'auto') = 'auto' AND due < ?",
      [expireBefore],
    );
    const staleChargesResult = this.store.run(
      'DELETE FROM membership_charges WHERE payment_id IS NULL AND due < ?',
      [staleBefore],
    );
    this.store.run(
      `DELETE FROM plan_enrollments
       WHERE ends_on IS NOT NULL
         AND ends_on < ?
         AND member_id IN (
           SELECT id FROM members
           WHERE access_role = 'student' AND partner_provider IS NULL
             AND (frozen_until IS NULL OR frozen_until < ?)
         )`,
      [staleBefore, today],
    );
    this.store.run(
      `UPDATE members
       SET valid_until = NULL,
           updated_at = datetime('now', 'localtime')
       WHERE access_role = 'student'
         AND partner_provider IS NULL
         AND (frozen_until IS NULL OR frozen_until < ?)
         AND valid_until IS NOT NULL
         AND valid_until < ?`,
      [today, staleBefore],
    );

    const candidates = this.store.all(
      `SELECT m.id AS member_id,
              COALESCE(e.ends_on, m.valid_until) AS due,
              CASE
                WHEN COALESCE(m.discount_percent, 0) > 0 AND COALESCE(m.discount_percent, 0) <= 100
                  THEN MAX(1, CAST(ROUND(p.price_cents * (100 - m.discount_percent) / 100.0) AS INTEGER))
                ELSE p.price_cents
              END AS amount
       FROM members m
       JOIN plan_enrollments e ON e.member_id = m.id
       JOIN plans p ON p.id = e.plan_id
       WHERE m.access_role = 'student'
         AND m.partner_provider IS NULL
         AND m.cancel_effective_on IS NULL
         AND m.status IN ('active', 'blocked')
         AND (m.frozen_until IS NULL OR m.frozen_until < ?)
         AND p.duration_days > 1
         AND p.price_cents > 0
         AND COALESCE(e.ends_on, m.valid_until) BETWEEN ? AND ?
         AND NOT EXISTS (
           SELECT 1 FROM membership_charges c
           WHERE c.member_id = m.id AND (c.due = COALESCE(e.ends_on, m.valid_until) OR c.payment_id IS NULL)
         )`,
      [today, expireBefore, generateUntil],
    );

    let generated = 0;
    if (candidates.length) {
      this.store.transaction(() => {
        for (const row of candidates) {
          this.store.run(
            'INSERT OR IGNORE INTO membership_charges (member_id, due, amount) VALUES (?, ?, ?)',
            [row.member_id, row.due, row.amount],
          );
          generated += 1;
        }
      });
    }

    return {
      today,
      deleted: (expiredResult?.changes || 0) + (staleChargesResult?.changes || 0),
      generated,
    };
  }

  async checkExpiredMembers() {
    const today = this.store.get("SELECT date('now', 'localtime') AS today").today;
    this.syncMembershipCharges(today);
    const cutoff = this.enrollmentCutoff(today);
    const overdue = this.store.all(
      `SELECT m.id, m.name, m.document, m.controlid_user_id, m.access_role, m.partner_provider, m.wellhub_id, m.status
       FROM members m LEFT JOIN plan_enrollments e ON e.member_id = m.id
       LEFT JOIN plans p ON p.id = e.plan_id
       WHERE m.access_role = 'student' AND m.status = 'active'
         AND (m.frozen_until IS NULL OR m.frozen_until < ?)
         AND (m.partner_provider IS NULL OR m.partner_provider NOT IN ('wellhub', 'totalpass'))
         AND (p.id IS NULL OR e.ends_on IS NULL OR e.ends_on < ? OR m.cancel_effective_on < ?)`,
      [today, cutoff, today],
    );
    const shouldBeActive = this.store.all(
      `SELECT m.id, m.name, m.document, m.controlid_user_id, m.access_role, m.partner_provider, m.wellhub_id, m.status
       FROM members m JOIN plan_enrollments e ON e.member_id = m.id
       JOIN plans p ON p.id = e.plan_id
       WHERE m.access_role = 'student' AND m.status <> 'active'
         AND (m.frozen_until IS NULL OR m.frozen_until < ?)
         AND COALESCE(m.manual_access, 0) = 0
         AND m.cancel_effective_on IS NULL
         AND e.ends_on >= ?`,
      [today, cutoff],
    );
    if (!overdue.length && !shouldBeActive.length) return [];

    if (shouldBeActive.length) {
      this.store.transaction(() => {
        for (const member of shouldBeActive) {
          this.store.run(
            "UPDATE members SET status = 'active', updated_at = datetime('now', 'localtime') WHERE id = ?",
            [member.id],
          );
        }
      });
      for (const member of shouldBeActive) {
        await this.trySyncMemberToDevice({ ...member, status: 'active' }).catch(() => {});
      }
    }
    if (!overdue.length) return [];

    this.store.transaction(() => {
      for (const member of overdue) {
        this.store.run(
          "UPDATE members SET status = 'blocked', manual_access = 0, updated_at = datetime('now', 'localtime') WHERE id = ?",
          [member.id],
        );
      }
    });

    const syncUpdates = [];
    const results = [];
    const secondaryClients = this._getSecondaryControlIdClients();
    for (const member of overdue) {
      const blockedMember = { ...member, status: 'blocked' };
      try {
        const deviceId = blockedMember.controlid_user_id || blockedMember.id;
        if (this.store.get('SELECT id FROM members WHERE controlid_user_id = ? AND id <> ?', [deviceId, blockedMember.id])) {
          throw new Error('ID facial vinculado a outro cadastro. Confira o vínculo no perfil.');
        }
        const result = await this.controlId.syncMember(blockedMember, false);
        const syncedDeviceId = result?.controlIdUserId ?? deviceId;
        for (const { client } of secondaryClients) {
          try {
            await client.syncMember({ ...blockedMember, controlid_user_id: syncedDeviceId }, false);
          } catch {
            // Leitores secundários sincronizados em regime best-effort
          }
        }
        syncUpdates.push({ id: blockedMember.id, deviceId: syncedDeviceId, error: null });
        results.push({ id: blockedMember.id, name: blockedMember.name, synced: true });
      } catch (err) {
        syncUpdates.push({ id: blockedMember.id, deviceId: null, error: err.message });
        results.push({ id: blockedMember.id, name: blockedMember.name, synced: false });
      }
    }

    this.store.transaction(() => {
      for (const upd of syncUpdates) {
        if (upd.error) {
          this.store.run(
            "UPDATE members SET last_sync_error = ?, updated_at = datetime('now', 'localtime') WHERE id = ?",
            [upd.error, upd.id],
          );
        } else {
          this.store.run(
            "UPDATE members SET controlid_user_id = COALESCE(controlid_user_id, ?), last_sync_error = NULL, updated_at = datetime('now', 'localtime') WHERE id = ?",
            [upd.deviceId, upd.id],
          );
        }
      }
    });

    return results;
  }

  /**
   * Remove da(s) turma(s) alunos cujo vencimento passou há mais de `graceDays` dias (padrão: 5 dias de tolerância).
   * Retorna os alunos afetados junto com as turmas liberadas para notificação.
   */
  removeOverdueClassEnrollments(graceDays = 10, now = new Date()) {
    const todayIso = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
    const days = Math.max(0, Number(graceDays ?? 10));
    const cutoffIso = addDays(todayIso, -days);
    const recentAccessCutoff = `${cutoffIso} 00:00:00`;

    const candidates = this.store.all(
      `SELECT DISTINCT m.id, m.name, m.phone, COALESCE(e.ends_on, m.valid_until) AS valid_until
       FROM members m
       JOIN class_enrollments ce ON ce.member_id = m.id
       LEFT JOIN plan_enrollments e ON e.member_id = m.id
       WHERE m.access_role = 'student'
         AND COALESCE(m.manual_access, 0) = 0
         AND (m.frozen_until IS NULL OR m.frozen_until < ?)
         AND (m.partner_provider IS NULL OR m.partner_provider NOT IN ('wellhub', 'totalpass'))
         AND COALESCE(e.ends_on, m.valid_until) IS NOT NULL
         AND COALESCE(e.ends_on, m.valid_until) < ?
         AND NOT EXISTS (
           SELECT 1 FROM access_logs al
           WHERE al.member_id = m.id
             AND al.event_code IN (7, 11, 12)
             AND al.occurred_at >= ?
         )`,
      [todayIso, cutoffIso, recentAccessCutoff],
    );

    if (!candidates.length) return [];

    return this.store.transaction(() => {
      const removed = [];
      for (const member of candidates) {
        const classes = this.store.all(
          `SELECT c.id, c.name, c.schedule
           FROM class_enrollments ce
           JOIN classes c ON c.id = ce.class_id
           WHERE ce.member_id = ?
           ORDER BY c.name ASC`,
          [member.id],
        );
        if (!classes.length) continue;
        this.store.run('DELETE FROM class_enrollments WHERE member_id = ?', [member.id]);
        removed.push({
          id: member.id,
          name: member.name,
          phone: member.phone,
          valid_until: member.valid_until,
          removedClasses: classes,
        });
      }
      return removed;
    });
  }

  async syncAccessLogs() {
    const logs = await this.controlId.fetchAccessLogs(50);
    const toLocalDateTime = (d) =>
      `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`;

    const inserted = this.store.transaction(() => {
      if (!logs.length) return 0;
      const logIds = [...new Set(logs.map((l) => l.id).filter((id) => id != null))];
      const existingIds = new Set(
        logIds.length
          ? this.store.all(`SELECT controlid_log_id FROM access_logs WHERE controlid_log_id IN (${logIds.map(() => '?').join(',')})`, logIds).map((r) => r.controlid_log_id)
          : [],
      );
      const userIds = [...new Set(logs.map((l) => l.user_id).filter(Boolean))];
      const memberByDeviceId = new Map(
        userIds.length
          ? this.store.all(`SELECT id, name, controlid_user_id FROM members WHERE controlid_user_id IN (${userIds.map(() => '?').join(',')})`, userIds).map((m) => [m.controlid_user_id, m])
          : [],
      );

      let count = 0;
      for (const log of logs) {
        if (existingIds.has(log.id)) continue;
        existingIds.add(log.id);

        const member = log.user_id ? memberByDeviceId.get(log.user_id) || null : null;

        const occurredAt = log.time
          ? toLocalDateTime(new Date(Number(log.time) * 1000))
          : toLocalDateTime(new Date());

        if (log.user_id) {
          const dupRecent = this.store.get(
            `SELECT id FROM access_logs
             WHERE controlid_user_id = ?
               AND ABS(strftime('%s', occurred_at) - strftime('%s', ?)) <= 10
             LIMIT 1`,
            [log.user_id, occurredAt],
          );
          if (dupRecent) continue;
        }

        this.store.run(
          `INSERT INTO access_logs (controlid_log_id, controlid_user_id, member_id, member_name, event_code, event_label, occurred_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          [
            log.id,
            log.user_id || null,
            member?.id || null,
            member?.name || (log.user_id ? `ID ${log.user_id}` : 'Desconhecido'),
            log.event ?? null,
            EVENT_LABELS[log.event] || `Evento ${log.event ?? '-'}`,
            occurredAt,
          ],
        );
        count += 1;
      }
      return count;
    });

    if (inserted > 0) {
      this.emitAccessLog({ inserted });
    }

    return {
      inserted,
      logs: this._selectAccessLogs(50),
    };
  }

  async releaseTurnstile(direction = null, message = 'LIBERADO', { turnstileId = null } = {}) {
    const settings = this.store.getSettings();
    const devices = new DeviceService(this.store, this.controlId, this.toletus);
    const turnstile = turnstileId
      ? devices.getTurnstile(turnstileId)
      : (direction === 'exit'
          ? (devices.listTurnstiles().find((t) => t.active && (t.default_direction === 'exit' || /sa[ií]da|2/i.test(t.name))) || devices.getPrimaryTurnstile())
          : devices.getPrimaryTurnstile());
    const effectiveDir = direction || turnstile?.default_direction || settings.turnstile_direction || 'entry';
    const dirLabel = effectiveDir === 'exit' ? 'Saída' : effectiveDir === 'both' ? 'Entrada/Saída' : 'Entrada';
    const useToletus = this.toletus && (turnstile ? (turnstile.driver === 'toletus' && Boolean(turnstile.active)) : settings.toletus_enabled !== 'false');

    if (useToletus) {
      const override = turnstile ? { ip: turnstile.ip, port: turnstile.port, enabled: true, defaultDirection: turnstile.default_direction } : null;
      const res = await this.toletus.releaseDirection(effectiveDir, message, override);

      this.store.run(
        `INSERT INTO access_logs (member_name, event_code, event_label, occurred_at)
         VALUES (?, ?, ?, datetime('now', 'localtime'))`,
        ['Recepção', 12, `Liberação manual Toletus (${turnstile?.name || 'Principal'} · ${dirLabel})`],
      );
      if (effectiveDir === 'exit') {
        const latest = this.store.get(
          'SELECT member_id, member_name, event_code, event_label, occurred_at FROM access_logs ORDER BY id DESC LIMIT 1',
        );
        this.emitAccessLog({ latest });
      } else {
        this.publishTurnstileDisplay('allowed', { source: `Liberação manual (${dirLabel})`, direction: effectiveDir });
      }
      return { driver: 'toletus', turnstile_id: turnstile?.id || null, direction: effectiveDir, ...res };
    }

    const linkedReader = turnstile
      ? this.store.get('SELECT * FROM readers WHERE turnstile_id = ? AND active = 1 ORDER BY id ASC LIMIT 1', [turnstile.id])
      : null;
    const res = await this.controlId.releaseTurnstile(linkedReader);
    this.store.run(
      `INSERT INTO access_logs (member_name, event_code, event_label, occurred_at)
       VALUES (?, ?, ?, datetime('now', 'localtime'))`,
      ['Recepção', 12, `Liberação manual Control iD (${turnstile?.name || 'Principal'} · ${dirLabel})`],
    );
    if (effectiveDir === 'exit') {
      const latest = this.store.get(
        'SELECT member_id, member_name, event_code, event_label, occurred_at FROM access_logs ORDER BY id DESC LIMIT 1',
      );
      this.emitAccessLog({ latest });
    } else {
      this.publishTurnstileDisplay('allowed', { source: `Liberação manual (${dirLabel})`, direction: effectiveDir });
    }
    return { driver: 'controlid', turnstile_id: turnstile?.id || null, direction: effectiveDir, ...res };
  }

  /**
   * Chamado pelo Control iD no Modo Online quando uma face e reconhecida.
   * Valida a mensalidade e libera a catraca Toletus automaticamente.
   */
  async handleFaceIdentified(controlIdUserId, context = {}) {
    const userId = Number(controlIdUserId);
    const lockKey = Number.isSafeInteger(userId) && userId > 0 ? userId : null;
    if (lockKey && this._faceInFlight.has(lockKey)) {
      return this._faceInFlight.get(lockKey);
    }
    const run = this._handleFaceIdentifiedOnce(controlIdUserId, context);
    if (!lockKey) return run;
    this._faceInFlight.set(lockKey, run);
    try {
      return await run;
    } finally {
      this._faceInFlight.delete(lockKey);
    }
  }

  async _handleFaceIdentifiedOnce(controlIdUserId, context = {}) {
    const userId = Number(controlIdUserId);
    const linked = Number.isSafeInteger(userId) && userId > 0
      ? this.store.all('SELECT * FROM members WHERE controlid_user_id = ? LIMIT 2', [userId]) : [];
    const member = linked.length === 1 ? linked[0] : null;

    const settings = this.store.getSettings();
    const devices = new DeviceService(this.store, this.controlId, this.toletus);
    const reader = devices.findReaderByRequest({ readerId: context.readerId, readerIp: context.readerIp });
    const turnstile = reader?.turnstile_id ? devices.getTurnstile(reader.turnstile_id) : devices.getPrimaryTurnstile();
    const direction = reader?.direction || turnstile?.default_direction || settings.turnstile_direction || 'entry';

    if (!member) {
      this.store.run(
        `INSERT INTO access_logs (controlid_user_id, member_name, event_code, event_label, occurred_at)
         VALUES (?, ?, 3, 'Não identificado', datetime('now', 'localtime'))`,
        [Number(controlIdUserId) || null, 'Desconhecido'],
      );
      if (direction !== 'exit') {
        this.publishTurnstileDisplay('unrecognized', { direction });
      }
      return { allowed: false, event: 6, message: 'Aluno nao cadastrado' };
    }

    const scopedClient = reader && typeof this.controlId?.forDevice === 'function'
      ? this.controlId.forDevice(reader)
      : null;
    const readerClient = scopedClient?.getDeviceUser ? scopedClient : this.controlId;
    const isMockMode = Boolean(readerClient?.getConfig?.().mockMode ?? this.controlId?.getConfig?.().mockMode);

    if (!isMockMode && readerClient?.getDeviceUser) {
      const now = Date.now();
      const verifyKey = `${reader?.id || 'default'}:${userId}`;
      const cached = this._verifiedDeviceUsers.get(verifyKey);
      const cacheMatchesMember = Boolean(
        cached &&
        cached.memberId === member.id &&
        cached.name === member.name &&
        cached.document === member.document,
      );
      let verified = Boolean(cacheMatchesMember && cached.expiresAt > now);
      if (!verified) {
        try {
          const user = await readerClient.getDeviceUser(userId);
          verified = Boolean(user && matchesDeviceIdentity(member, user));
          if (verified) {
            this._verifiedDeviceUsers.set(verifyKey, {
              memberId: member.id,
              name: member.name,
              document: member.document,
              expiresAt: now + 5 * 60 * 1000,
            });
          } else {
            this._verifiedDeviceUsers.delete(verifyKey);
          }
        } catch {
          // Se o vínculo já havia sido validado para este exato membro/CPF e o leitor apenas oscilou na rede, preserva a confirmação
          if (cacheMatchesMember) {
            verified = true;
          }
        }
      }
      const current = this.store.all('SELECT id, name, document FROM members WHERE controlid_user_id = ? LIMIT 2', [userId]);
      if (!verified || current.length !== 1 || current[0].id !== member.id ||
          current[0].name !== member.name || current[0].document !== member.document) {
        this._verifiedDeviceUsers.delete(verifyKey);
        this.store.run(`INSERT INTO access_logs (controlid_user_id, member_id, member_name, event_code, event_label, occurred_at)
          VALUES (?, ?, ?, 6, 'Acesso negado (vínculo facial não confirmado)', datetime('now', 'localtime'))`, [userId, member.id, member.name]);
        if (direction !== 'exit') {
          this.publishTurnstileDisplay('denied', { reason: 'Vínculo facial não confirmado', direction });
        }
        return { allowed: false, event: 6, message: 'Vínculo facial não confirmado' };
      }
    }
    const currentMember = this.getMember(member.id);
    if (direction !== 'exit') {
      const reason = this.getAccessDenial(currentMember);
      if (reason) {
        this.store.run(
          `INSERT INTO access_logs (controlid_user_id, member_id, member_name, event_code, event_label, occurred_at)
           VALUES (?, ?, ?, 6, ?, datetime('now', 'localtime'))`,
          [member.controlid_user_id, member.id, member.name, `Acesso negado (${reason})`],
        );
        if (/^Aguarde a liberação na recepção/.test(reason) && currentMember.partner_provider) {
          this.createOrTouchPartnerRequest(currentMember);
        }
        this.publishTurnstileDisplay('denied', { reason, member: currentMember, direction });
        return { allowed: false, event: 6, message: reason, member };
      }
    }

    const antipassbackMinutes = Math.max(0, Math.floor(Number(settings.antipassback_minutes || 0)));
    if (antipassbackMinutes > 0 && direction !== 'exit' && currentMember.access_role === 'student') {
      const recentPass = this.store.get(
        `SELECT id FROM access_logs
         WHERE member_id = ? AND event_code = 7
           AND COALESCE(event_label, '') NOT LIKE 'Saída%'
           AND COALESCE(event_label, '') NOT LIKE 'Saida%'
           AND occurred_at >= datetime('now', 'localtime', ?)
         ORDER BY id DESC LIMIT 1`,
        [member.id, `-${antipassbackMinutes} minutes`],
      );
      if (recentPass) {
        const apReason = `Aguarde ${antipassbackMinutes} min (antipassback)`;
        this.store.run(
          `INSERT INTO access_logs (controlid_user_id, member_id, member_name, event_code, event_label, occurred_at)
           VALUES (?, ?, ?, 6, ?, datetime('now', 'localtime'))`,
          [member.controlid_user_id, member.id, member.name, `Acesso negado (${apReason})`],
        );
        this.publishTurnstileDisplay('denied', { reason: apReason, member: currentMember, direction });
        return { allowed: false, event: 6, message: apReason, member };
      }
    }

    const maxCapacity = Math.max(0, Math.floor(Number(settings.max_capacity || 0)));
    const useToletus = this.toletus && (turnstile ? (turnstile.driver === 'toletus' && Boolean(turnstile.active)) : settings.toletus_enabled !== 'false');

    const executeEntry = async () => {
      if (maxCapacity > 0 && direction !== 'exit' && currentMember.access_role === 'student') {
        const occ = this.getCurrentOccupancy();
        const alreadyInside = occ.members.some((m) => m.id === member.id);
        if (!alreadyInside && occ.count >= maxCapacity) {
          const capReason = 'Lotação máxima atingida';
          this.store.run(
            `INSERT INTO access_logs (controlid_user_id, member_id, member_name, event_code, event_label, occurred_at)
             VALUES (?, ?, ?, 6, ?, datetime('now', 'localtime'))`,
            [member.controlid_user_id, member.id, member.name, `Acesso negado (${capReason})`],
          );
          this.publishTurnstileDisplay('denied', { reason: capReason, member: currentMember, direction });
          return { allowed: false, event: 6, message: capReason, member };
        }
      }

      if (useToletus) {
        try {
          const override = turnstile
            ? { ip: turnstile.ip, port: turnstile.port, enabled: true, defaultDirection: turnstile.default_direction, memberId: member.id }
            : { memberId: member.id };
          const displayWord = member.name.split(' ')[0] || (direction === 'exit' ? 'ATE LOGO' : 'BEM VINDO');
          await this.toletus.releaseDirection(direction, displayWord, override);
        } catch (err) {
          this.store.run(
            `INSERT INTO access_logs (controlid_user_id, member_id, member_name, event_code, event_label, occurred_at)
             VALUES (?, ?, ?, 6, ?, datetime('now', 'localtime'))`,
            [member.controlid_user_id, member.id, member.name, `Falha ao acionar Toletus: ${err.message}`],
          );
          if (direction !== 'exit') {
            this.publishTurnstileDisplay('error', { direction });
          }
          throw err;
        }
      }

      const accessDirectionLabel = direction === 'exit'
        ? 'Saída autorizada (FaceID)'
        : direction === 'both'
          ? 'Entrada/Saída autorizada (FaceID)'
          : 'Entrada autorizada (FaceID)';
      if (direction === 'exit') {
        this.store.run(
          `INSERT INTO access_logs (controlid_user_id, member_id, member_name, event_code, event_label, occurred_at)
           VALUES (?, ?, ?, 7, ?, datetime('now', 'localtime'))`,
          [member.controlid_user_id, member.id, member.name, accessDirectionLabel],
        );
        const latest = this.store.get(
          'SELECT member_id, member_name, event_code, event_label, occurred_at FROM access_logs WHERE member_id = ? ORDER BY id DESC LIMIT 1',
          [member.id],
        );
        this.emitAccessLog({ latest });
        return { allowed: true, event: 7, message: 'Até logo', member: currentMember };
      }

      const date = fitnessToday();
      const visits = currentMember.access_role === 'student' ? weeklyVisits(this.store, member.id, date) : null;
      const progress = visits && !visits.includes(date) ? { visits: visits.length + 1, goal: weeklyGoal(this.store, member.id) } : null;
      this.store.run(
        `INSERT INTO access_logs (controlid_user_id, member_id, member_name, event_code, event_label, occurred_at)
         VALUES (?, ?, ?, 7, ?, datetime('now', 'localtime'))`,
        [member.controlid_user_id, member.id, member.name, accessDirectionLabel],
      );

      this.publishTurnstileDisplay('allowed', { member: currentMember, progress, source: 'FaceID', direction });
      return { allowed: true, event: 7, message: 'Bem vindo', member: currentMember };
    };

    if (maxCapacity > 0 && direction !== 'exit' && currentMember.access_role === 'student') {
      return this._withCapacityLock(executeEntry);
    }
    return executeEntry();
  }

  /**
   * Cancela a matrícula respeitando os dias já pagos: o acesso segue até o fim da vigência
   * (cancel_effective_on) e só depois é bloqueado, sem gerar nova mensalidade.
   */
  async recordCancellation({ member_id, reason, notes = null }, { backgroundSync = false } = {}) {
    const member = this.getMember(member_id);
    if (!member) throw new Error('Aluno não encontrado.');
    if (member.access_role !== 'student') throw new Error('Cancelamento exige um cadastro de aluno.');
    const cleanReason = String(reason || '').trim();
    if (!cleanReason) throw new Error('Informe o motivo do cancelamento.');
    if (member.cancel_effective_on) {
      throw Object.assign(new Error('A matrícula deste aluno já está cancelada.'), { statusCode: 409 });
    }

    const today = this.store.get("SELECT date('now', 'localtime') AS today").today;
    const paidUntil = this.getPlanEnrollment(member.id)?.ends_on || member.valid_until || null;
    const keepsAccess = member.status === 'active' && Boolean(paidUntil) && paidUntil >= today;
    const effectiveOn = keepsAccess ? paidUntil : today;

    const res = this.store.transaction(() => {
      this.store.run(
        `UPDATE members SET status = ?, manual_access = 0, cancel_effective_on = ?,
         updated_at = datetime('now', 'localtime') WHERE id = ?`,
        [keepsAccess ? member.status : 'blocked', effectiveOn, member.id],
      );
      // Renovações em aberto deixam de existir; débitos lançados à mão continuam para a recepção.
      const renewals = this.store.all(
        `SELECT id FROM membership_charges
         WHERE member_id = ? AND payment_id IS NULL
           AND (COALESCE(source, 'auto') IN ('auto', 'retention') OR due >= ?)`,
        [member.id, today],
      );
      for (const { id } of renewals) {
        this.store.run('UPDATE gateway_charges SET membership_charge_id = NULL WHERE membership_charge_id = ?', [id]);
        this.store.run('UPDATE point_orders SET membership_charge_id = NULL WHERE membership_charge_id = ?', [id]);
        this.store.run('DELETE FROM membership_charges WHERE id = ? AND payment_id IS NULL', [id]);
      }
      return this.store.run(
        'INSERT INTO enrollment_cancellations (member_id, plan_id, reason, notes) VALUES (?, ?, ?, ?)',
        [member.id, member.plan_id || null, cleanReason, notes ? String(notes).trim() : null],
      );
    });
    if (!keepsAccess && member.status !== 'blocked') {
      const updatedMember = this.getMember(member.id);
      if (backgroundSync) this.scheduleMemberSync(updatedMember);
      else await this.trySyncMemberToDevice(updatedMember);
    }

    const row = this.store.get(
      `SELECT ec.*, m.name AS member_name, p.name AS plan_name
       FROM enrollment_cancellations ec
       JOIN members m ON m.id = ec.member_id
       LEFT JOIN plans p ON p.id = ec.plan_id
       WHERE ec.id = ?`,
      [res.lastInsertRowid],
    );
    return { ...row, effective_on: effectiveOn, keeps_access: keepsAccess };
  }

  hasRecentRetentionOffer(memberId, days) {
    return Boolean(this.store.get(
      "SELECT id FROM retention_offers WHERE member_id = ? AND accepted_at >= datetime('now', 'localtime', ?) LIMIT 1",
      [Number(memberId), `-${Number(days)} days`],
    ));
  }

  /**
   * Reserva o desconto de retenção na próxima mensalidade em aberto (ou cria a cobrança do
   * próximo vencimento). O plano do aluno não muda, então as seguintes voltam ao valor normal.
   */
  applyRetentionDiscount(memberId, { percent, originalCents }) {
    const member = this.getMember(memberId);
    if (!member) throw new Error('Aluno não encontrado.');
    const discountedCents = Math.max(1, Math.round((Number(originalCents) * (100 - Number(percent))) / 100));
    const today = this.store.get("SELECT date('now', 'localtime') AS today").today;

    return this.store.transaction(() => {
      const open = this.store.get(
        'SELECT id, due, source FROM membership_charges WHERE member_id = ? AND payment_id IS NULL ORDER BY due, id LIMIT 1',
        [member.id],
      );
      let chargeId = open?.id;
      let due = open?.due;
      if (open) {
        this.store.run(
          "UPDATE membership_charges SET amount = ?, source = CASE WHEN COALESCE(source, 'auto') = 'auto' THEN 'retention' ELSE source END WHERE id = ?",
          [discountedCents, open.id],
        );
      } else {
        const endsOn = this.getPlanEnrollment(member.id)?.ends_on || member.valid_until;
        due = endsOn && endsOn >= today ? endsOn : today;
        chargeId = this.store.run(
          "INSERT INTO membership_charges (member_id, due, amount, source) VALUES (?, ?, ?, 'retention')",
          [member.id, due, discountedCents],
        ).lastInsertRowid;
        // Pix antigo no valor cheio continua válido e precisa baixar esta mesma mensalidade.
        this.store.run(
          `UPDATE gateway_charges SET membership_charge_id = ?
           WHERE member_id = ? AND status = 'pending' AND membership_charge_id IS NULL
             AND batch_items_json IS NULL AND amount_cents = ?`,
          [chargeId, member.id, Number(originalCents)],
        );
      }
      this.store.run(
        `INSERT INTO retention_offers (member_id, membership_charge_id, percent, original_cents, discounted_cents)
         VALUES (?, ?, ?, ?, ?)`,
        [member.id, chargeId, Number(percent), Number(originalCents), discountedCents],
      );
      return { chargeId, due, originalCents: Number(originalCents), discountedCents };
    });
  }

  getChurnRiskMembers({ limit = 25, refToday = null } = {}) {
    const today = refToday || this.store.get("SELECT date('now', 'localtime') AS today").today;
    const recentStart = addDays(today, -13);
    const prevStart = addDays(today, -27);
    const prevEnd = addDays(today, -14);
    const nextDay = addDays(today, 1);

    const rows = this.store.all(
      `SELECT m.id, m.name, m.phone, m.valid_until, p.name AS plan_name,
              COUNT(DISTINCT CASE WHEN substr(l.occurred_at, 1, 10) BETWEEN ? AND ? THEN substr(l.occurred_at, 1, 10) END) AS recent_visits,
              COUNT(DISTINCT CASE WHEN substr(l.occurred_at, 1, 10) BETWEEN ? AND ? THEN substr(l.occurred_at, 1, 10) END) AS prev_visits,
              MAX(substr(l.occurred_at, 1, 10)) AS last_visit
       FROM members m
       LEFT JOIN plans p ON p.id = m.plan_id
       LEFT JOIN access_logs l ON l.member_id = m.id
         AND l.event_code = 7
         AND l.event_label IN ('Acesso autorizado (FaceID)', 'Entrada autorizada (FaceID)', 'Saída autorizada (FaceID)', 'Entrada/Saída autorizada (FaceID)')
         AND l.occurred_at < ?
       WHERE m.access_role = 'student'
         AND m.status = 'active'
         AND (m.frozen_until IS NULL OR m.frozen_until < ?)
       GROUP BY m.id
       HAVING (prev_visits >= 3 AND recent_visits <= 1)
           OR (last_visit IS NOT NULL AND last_visit <= ? AND recent_visits = 0)
       ORDER BY recent_visits ASC, prev_visits DESC, last_visit ASC
       LIMIT ?`,
      [recentStart, today, prevStart, prevEnd, nextDay, today, addDays(today, -10), Number(limit)],
    );

    return rows.map((r) => {
      const daysAbsent = r.last_visit
        ? Math.max(0, Math.round((new Date(`${today}T12:00:00Z`) - new Date(`${r.last_visit}T12:00:00Z`)) / 86400000))
        : null;
      const riskLevel = (Number(r.prev_visits) >= 4 && Number(r.recent_visits) === 0) || (daysAbsent !== null && daysAbsent >= 14)
        ? 'high'
        : 'medium';
      return {
        ...r,
        days_absent: daysAbsent,
        risk_level: riskLevel,
      };
    });
  }

  getAnalyticsReport(requestedMonth = null) {
    const today = this.store.get("SELECT date('now', 'localtime') AS today").today;
    const month = /^\d{4}-\d{2}$/.test(String(requestedMonth || '')) ? String(requestedMonth) : today.slice(0, 7);

    const [yr, mo] = month.split('-').map(Number);
    const shiftMonth = (baseYear, baseMonth, delta) => {
      const d = new Date(Date.UTC(baseYear, baseMonth - 1 + delta, 1));
      return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
    };
    const prevMonth = shiftMonth(yr, mo, -1);

    const mensalidadesRow = this.store.get(
      `SELECT COALESCE(SUM(amount_cents), 0) AS total, COUNT(*) AS count
       FROM payments WHERE status = 'paid' AND substr(paid_at, 1, 7) = ?`,
      [month],
    );
    const vendasRow = this.store.get(
      `SELECT COALESCE(SUM(total_cents), 0) AS total, COUNT(*) AS count
       FROM sales WHERE substr(sold_at, 1, 7) = ?`,
      [month],
    );
    const prevMens = this.store.get(
      `SELECT COALESCE(SUM(amount_cents), 0) AS total FROM payments WHERE status = 'paid' AND substr(paid_at, 1, 7) = ?`,
      [prevMonth],
    )?.total ?? 0;
    const prevSales = this.store.get(
      `SELECT COALESCE(SUM(total_cents), 0) AS total FROM sales WHERE substr(sold_at, 1, 7) = ?`,
      [prevMonth],
    )?.total ?? 0;

    const mensalidadesCents = Number(mensalidadesRow?.total || 0);
    const vendasCents = Number(vendasRow?.total || 0);
    const totalCents = mensalidadesCents + vendasCents;
    const prevTotalCents = Number(prevMens) + Number(prevSales);
    const paymentsCount = Number(mensalidadesRow?.count || 0);
    const ticketAvgCents = paymentsCount > 0 ? Math.round(mensalidadesCents / paymentsCount) : 0;
    const growthPct = prevTotalCents > 0 ? Number((((totalCents - prevTotalCents) / prevTotalCents) * 100).toFixed(1)) : null;

    const settings = this.store.getSettings();
    const byMethod = this.store.all(
      `SELECT COALESCE(pm.name, p.method) AS label, p.method AS code,
              COALESCE(SUM(p.amount_cents), 0) AS total_cents, COUNT(*) AS count
       FROM payments p
       LEFT JOIN payment_methods pm ON pm.code = p.method
       WHERE p.status = 'paid' AND substr(p.paid_at, 1, 7) = ?
       GROUP BY p.method
       ORDER BY total_cents DESC`,
      [month],
    ).map((m) => {
      const info = calculatePaymentFee(m.total_cents, m.code, settings, { channel: 'point' });
      return { ...m, fee_cents: info.fee_cents, net_cents: info.net_cents };
    });

    const monthPayRows = this.store.all(
      "SELECT amount_cents, method, external_id FROM payments WHERE status = 'paid' AND substr(paid_at, 1, 7) = ?",
      [month],
    );
    const monthSaleRows = this.store.all(
      'SELECT total_cents, method FROM sales WHERE substr(sold_at, 1, 7) = ?',
      [month],
    );
    let totalFeeCents = 0;
    for (const r of monthPayRows) {
      const isOnline = String(r.external_id || '').startsWith('mp_') && !String(r.external_id || '').startsWith('mp_point');
      totalFeeCents += calculatePaymentFee(r.amount_cents, r.method, settings, { channel: isOnline ? 'online' : 'point' }).fee_cents;
    }
    for (const s of monthSaleRows) {
      totalFeeCents += calculatePaymentFee(s.total_cents, s.method, settings, { channel: 'point' }).fee_cents;
    }
    const totalNetCents = Math.max(0, totalCents - totalFeeCents);

    const byPlan = this.store.all(
      `SELECT COALESCE(pl.name, 'Sem plano') AS name,
              COALESCE(SUM(p.amount_cents), 0) AS total_cents, COUNT(*) AS count
       FROM payments p
       LEFT JOIN plans pl ON pl.id = p.plan_id
       WHERE p.status = 'paid' AND substr(p.paid_at, 1, 7) = ?
       GROUP BY p.plan_id
       ORDER BY total_cents DESC`,
      [month],
    );

    // Projeções financeiras (MRR estimado dos ativos + a receber no mês + série 6m realizados + 3m projetados)
    const mrrRow = this.store.get(
      `SELECT COALESCE(SUM(ROUND(pl.price_cents * 30.0 / CASE WHEN pl.duration_days > 0 THEN pl.duration_days ELSE 30 END)), 0) AS mrr
       FROM members m
       JOIN plan_enrollments e ON e.member_id = m.id
       JOIN plans pl ON pl.id = e.plan_id
       WHERE m.access_role = 'student' AND m.status = 'active' AND (e.ends_on IS NULL OR e.ends_on >= ?)`,
      [today],
    );
    const mrrCents = Number(mrrRow?.mrr || 0);

    const openChargesCents = Number(
      this.store.get(
        `SELECT COALESCE(SUM(c.amount), 0) AS total
         FROM membership_charges c
         JOIN members m ON m.id = c.member_id
         WHERE m.access_role = 'student' AND c.payment_id IS NULL AND substr(c.due, 1, 7) = ?`,
        [month],
      )?.total || 0,
    );
    const upcomingRenewalsCents = Number(
      this.store.get(
        `SELECT COALESCE(SUM(pl.price_cents), 0) AS total
         FROM members m
         JOIN plan_enrollments e ON e.member_id = m.id
         JOIN plans pl ON pl.id = e.plan_id
         WHERE m.access_role = 'student' AND m.status = 'active'
           AND e.ends_on >= ? AND substr(e.ends_on, 1, 7) = ?
           AND NOT EXISTS (
             SELECT 1 FROM membership_charges c
             WHERE c.member_id = m.id
               AND c.payment_id IS NULL
               AND substr(c.due, 1, 7) = ?
           )`,
        [today, month, month],
      )?.total || 0,
    );
    const openReceivablesCents = openChargesCents + upcomingRenewalsCents;
    const projectedMonthEndCents = totalCents + openReceivablesCents;

    const series = [];
    const minSeriesMonth = shiftMonth(yr, mo, -5);
    const payByMonth = new Map(
      this.store.all(
        `SELECT substr(paid_at, 1, 7) AS m, COALESCE(SUM(amount_cents), 0) AS t
         FROM payments
         WHERE status = 'paid' AND substr(paid_at, 1, 7) BETWEEN ? AND ?
         GROUP BY 1`,
        [minSeriesMonth, month],
      ).map((r) => [r.m, Number(r.t || 0)]),
    );
    const salesByMonth = new Map(
      this.store.all(
        `SELECT substr(sold_at, 1, 7) AS m, COALESCE(SUM(total_cents), 0) AS t
         FROM sales
         WHERE substr(sold_at, 1, 7) BETWEEN ? AND ?
         GROUP BY 1`,
        [minSeriesMonth, month],
      ).map((r) => [r.m, Number(r.t || 0)]),
    );
    let recentRealizedSum = 0;
    let recentNonZeroCount = 0;
    for (let i = -5; i <= 0; i++) {
      const mKey = shiftMonth(yr, mo, i);
      const pTot = payByMonth.get(mKey) || 0;
      const sTot = salesByMonth.get(mKey) || 0;
      const tot = pTot + sTot;
      if (tot > 0) {
        recentRealizedSum += tot;
        recentNonZeroCount += 1;
      }
      series.push({ month: mKey, mensalidadesCents: pTot, vendasCents: sTot, totalCents: tot, projected: false });
    }
    const avgRealized = recentNonZeroCount > 0 ? Math.round(recentRealizedSum / recentNonZeroCount) : 0;
    const baseForecast = mrrCents > 0 && avgRealized > 0 ? Math.round(mrrCents * 0.65 + avgRealized * 0.35) : mrrCents || avgRealized;
    for (let i = 1; i <= 3; i++) {
      const mKey = shiftMonth(yr, mo, i);
      series.push({ month: mKey, mensalidadesCents: baseForecast, vendasCents: 0, totalCents: baseForecast, projected: true });
    }

    // Resumo de alunos
    const studentCounts = new Map(
      this.store
        .all(
          `SELECT CASE
             WHEN m.partner_provider IN ('wellhub', 'totalpass') THEN CASE WHEN m.status = 'blocked' THEN 'blocked' ELSE 'active' END
             WHEN m.status = 'blocked' OR e.ends_on < ? THEN 'blocked'
             WHEN p.id IS NULL OR e.ends_on IS NULL THEN 'pending'
             ELSE m.status
           END AS st, COUNT(*) AS c
           FROM members m
           LEFT JOIN plan_enrollments e ON e.member_id = m.id
           LEFT JOIN plans p ON p.id = e.plan_id
           WHERE m.access_role = 'student'
           GROUP BY 1`,
          [this.enrollmentCutoff(today)],
        )
        .map((r) => [r.st, Number(r.c)]),
    );
    const activeStudents = studentCounts.get('active') || 0;
    const blockedStudents = studentCounts.get('blocked') || 0;
    const pendingStudents = studentCounts.get('pending') || 0;

    const newInMonth = Number(
      this.store.get(
        `SELECT COUNT(*) AS c FROM members WHERE access_role = 'student' AND substr(created_at, 1, 7) = ?`,
        [month],
      )?.c || 0,
    );
    const renewedInMonth = Number(
      this.store.get(
        `SELECT COUNT(DISTINCT p.member_id) AS c
         FROM payments p JOIN members m ON m.id = p.member_id
         WHERE m.access_role = 'student' AND p.status = 'paid' AND substr(p.paid_at, 1, 7) = ?`,
        [month],
      )?.c || 0,
    );
    const canceledInMonth = Number(
      this.store.get(
        `SELECT COUNT(*) AS c FROM enrollment_cancellations WHERE substr(canceled_at, 1, 7) = ?`,
        [month],
      )?.c || 0,
    );
    const churnBase = activeStudents + canceledInMonth;
    const churnRatePct = churnBase > 0 ? Number(((canceledInMonth / churnBase) * 100).toFixed(1)) : 0;

    const byModality = this.store.all(
      `SELECT COALESCE(mod.name, 'Sem modalidade') AS name, COUNT(*) AS count
       FROM members m
       LEFT JOIN modalities mod ON mod.id = m.modality_id
       WHERE m.access_role = 'student' AND m.status = 'active'
       GROUP BY m.modality_id
       ORDER BY count DESC`,
    );

    // Motivos de cancelamento
    const cancellationsByReason = this.store.all(
      `SELECT reason, COUNT(*) AS count
       FROM enrollment_cancellations
       GROUP BY reason
       ORDER BY count DESC`,
    );
    const recentCancellations = this.store.all(
      `SELECT ec.*, m.name AS member_name, p.name AS plan_name
       FROM enrollment_cancellations ec
       JOIN members m ON m.id = ec.member_id
       LEFT JOIN plans p ON p.id = ec.plan_id
       ORDER BY ec.id DESC
       LIMIT 20`,
    );
    const totalCancellations = cancellationsByReason.reduce((acc, r) => acc + Number(r.count || 0), 0);

    // Tempo de permanência média mensal (em meses)
    const retentionRow = this.store.get(
      `SELECT
         AVG(CASE
           WHEN julianday(COALESCE(ec_max.last_cancel, e.ends_on, date('now', 'localtime'))) >= julianday(COALESCE(p_min.first_paid, m.created_at))
           THEN (julianday(COALESCE(ec_max.last_cancel, e.ends_on, date('now', 'localtime'))) - julianday(COALESCE(p_min.first_paid, m.created_at))) / 30.0
           ELSE 0
         END) AS avg_overall,
         AVG(CASE
           WHEN m.status = 'active' AND julianday(COALESCE(e.ends_on, date('now', 'localtime'))) >= julianday(COALESCE(p_min.first_paid, m.created_at))
           THEN (julianday(COALESCE(e.ends_on, date('now', 'localtime'))) - julianday(COALESCE(p_min.first_paid, m.created_at))) / 30.0
           ELSE NULL
         END) AS avg_active,
         AVG(CASE
           WHEN (m.status = 'blocked' OR ec_max.last_cancel IS NOT NULL)
                AND julianday(COALESCE(ec_max.last_cancel, e.ends_on, date('now', 'localtime'))) >= julianday(COALESCE(p_min.first_paid, m.created_at))
           THEN (julianday(COALESCE(ec_max.last_cancel, e.ends_on, date('now', 'localtime'))) - julianday(COALESCE(p_min.first_paid, m.created_at))) / 30.0
           ELSE NULL
         END) AS avg_canceled
       FROM members m
       LEFT JOIN plan_enrollments e ON e.member_id = m.id
       LEFT JOIN (SELECT member_id, MIN(paid_at) AS first_paid FROM payments WHERE status = 'paid' GROUP BY member_id) p_min ON p_min.member_id = m.id
       LEFT JOIN (SELECT member_id, MAX(canceled_at) AS last_cancel FROM enrollment_cancellations GROUP BY member_id) ec_max ON ec_max.member_id = m.id
       WHERE m.access_role = 'student'`,
    );
    const avgPayRow = this.store.get(
      `SELECT AVG(cnt) AS avg_pay FROM (
         SELECT COUNT(*) AS cnt FROM payments p
         JOIN members m ON m.id = p.member_id
         WHERE m.access_role = 'student' AND p.status = 'paid'
         GROUP BY p.member_id
       )`,
    );

    return {
      month,
      financial: {
        mensalidadesCents,
        vendasCents,
        totalCents,
        totalFeeCents,
        totalNetCents,
        prevTotalCents,
        growthPct,
        paymentsCount,
        ticketAvgCents,
        byMethod,
        byPlan,
      },
      projections: {
        mrrCents,
        openReceivablesCents,
        projectedMonthEndCents,
        series,
      },
      members: {
        active: activeStudents,
        blocked: blockedStudents,
        pending: pendingStudents,
        newInMonth,
        renewedInMonth,
        canceledInMonth,
        churnRatePct,
        byModality,
      },
      cancellations: {
        total: totalCancellations,
        byReason: cancellationsByReason,
        recent: recentCancellations,
      },
      retention: {
        avgMonthsOverall: Number((retentionRow?.avg_overall || 0).toFixed(1)),
        avgMonthsActive: Number((retentionRow?.avg_active || 0).toFixed(1)),
        avgMonthsCanceled: Number((retentionRow?.avg_canceled || 0).toFixed(1)),
        avgPaymentsPerMember: Number((avgPayRow?.avg_pay || 0).toFixed(1)),
      },
    };
  }

  getPeakHoursHeatmap({ days = 30 } = {}) {
    const safeDays = Math.min(180, Math.max(7, Math.floor(Number(days) || 30)));
    const rows = this.store.all(
      `SELECT CAST(strftime('%w', occurred_at) AS INTEGER) AS weekday,
              CAST(substr(occurred_at, 12, 2) AS INTEGER) AS hr,
              COUNT(*) AS visits
       FROM access_logs
       WHERE event_code IN (7, 11, 12) AND ${NOT_RECEPTION_ENTRY}
         AND occurred_at >= datetime('now', 'localtime', ?)
       GROUP BY weekday, hr`,
      [`-${safeDays} days`],
    );
    const hours = [];
    for (let h = 6; h <= 22; h += 1) hours.push(h);
    const matrix = Array.from({ length: 7 }, () => hours.map(() => 0));
    const hourTotals = hours.map((h) => ({ hour: h, visits: 0 }));
    let totalVisits = 0;

    for (const r of rows) {
      const wd = Number(r.weekday);
      const hr = Number(r.hr);
      const cnt = Number(r.visits || 0);
      if (wd < 0 || wd > 6 || hr < 6 || hr > 22) continue;
      const hi = hr - 6;
      matrix[wd][hi] += cnt;
      hourTotals[hi].visits += cnt;
      totalVisits += cnt;
    }

    const weekdayLabels = ['Dom', 'Seg', 'Ter', 'Qua', 'Qui', 'Sex', 'Sáb'];
    let maxCell = 0;
    let peakWeekday = null;
    for (let wd = 0; wd < 7; wd += 1) {
      for (let hi = 0; hi < hours.length; hi += 1) {
        if (matrix[wd][hi] > maxCell) {
          maxCell = matrix[wd][hi];
          peakWeekday = { weekday: wd, label: weekdayLabels[wd], hour: hours[hi], visits: maxCell };
        }
      }
    }
    const peakHour = hourTotals.reduce((best, cur) => (cur.visits > best.visits ? cur : best), { hour: 18, visits: 0 });
    return {
      days: safeDays,
      totalVisits,
      maxCell,
      hours,
      weekdayLabels,
      matrix,
      byHour: hourTotals,
      peakHour: peakHour.visits > 0 ? peakHour : null,
      peakWeekday,
    };
  }

  getReactivationSegments({ limit = 40, refToday = null } = {}) {
    const today = refToday || this.store.get("SELECT date('now', 'localtime') AS today").today;
    const safeLimit = Math.min(100, Math.max(5, Number(limit) || 40));
    const absent10d = this.getChurnRiskMembers({ limit: safeLimit, refToday: today })
      .filter((r) => Boolean(String(r.phone || '').trim()))
      .filter((r) => {
        const m = this.store.get('SELECT whatsapp_opt_out FROM members WHERE id = ?', [r.id]);
        return Number(m?.whatsapp_opt_out || 0) === 0;
      });

    const expiredStart = addDays(today, -30);
    const expiredRecent = this.store.all(
      `SELECT m.id, m.name, m.phone, m.valid_until, p.name AS plan_name
       FROM members m
       LEFT JOIN plans p ON p.id = m.plan_id
       WHERE m.access_role = 'student'
         AND COALESCE(m.whatsapp_opt_out, 0) = 0
         AND TRIM(COALESCE(m.phone, '')) != ''
         AND m.status IN ('expired', 'blocked')
         AND m.valid_until BETWEEN ? AND ?
       ORDER BY m.valid_until DESC, m.id DESC
       LIMIT ?`,
      [expiredStart, addDays(today, -1), safeLimit],
    );

    const monthMm = today.slice(5, 7);
    const birthdaysMonth = this.store.all(
      `SELECT m.id, m.name, m.phone, m.birth_date, m.status, p.name AS plan_name
       FROM members m
       LEFT JOIN plans p ON p.id = m.plan_id
       WHERE m.access_role = 'student'
         AND COALESCE(m.whatsapp_opt_out, 0) = 0
         AND TRIM(COALESCE(m.phone, '')) != ''
         AND m.birth_date IS NOT NULL
         AND substr(m.birth_date, 6, 2) = ?
       ORDER BY substr(m.birth_date, 9, 2) ASC, m.name ASC
       LIMIT ?`,
      [monthMm, safeLimit],
    );

    return {
      today,
      absent_10d: absent10d,
      expired_recent: expiredRecent,
      birthdays_month: birthdaysMonth,
    };
  }

  async freezeMember(memberId, { days = null, until = null, reason = null } = {}, { backgroundSync = false } = {}) {
    const member = this.getMember(memberId);
    if (!member) throw new Error('Aluno não encontrado.');
    if (member.access_role !== 'student') throw new Error('Trancamento disponível apenas para alunos.');

    const today = this.store.get("SELECT date('now', 'localtime') AS today").today;
    if (member.frozen_until && member.frozen_until >= today) {
      throw Object.assign(new Error('Matrícula já está trancada.'), { statusCode: 409 });
    }

    const monthPrefix = today.slice(0, 7);
    const usedThisMonth = Number(
      this.store.get(
        'SELECT COUNT(*) AS count FROM member_freezes WHERE member_id = ? AND substr(started_at, 1, 7) = ?',
        [member.id, monthPrefix],
      )?.count || 0,
    );
    if (usedThisMonth >= MAX_FREEZES_PER_MONTH) {
      throw Object.assign(new Error(`Este aluno já atingiu o limite de ${MAX_FREEZES_PER_MONTH} trancamentos neste mês.`), { statusCode: 409 });
    }

    let frozenUntil = null;
    const rawDays = days === null || days === undefined ? '' : String(days).trim().toLowerCase();
    if (until) {
      if (typeof until !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(until)) throw new Error('Data final de trancamento inválida.');
      if (until < today) throw new Error('A data de trancamento deve ser a partir de hoje.');
      frozenUntil = until;
    } else if (!rawDays || rawDays === 'indeterminado') {
      frozenUntil = '9999-12-31';
    } else {
      const nDays = Number(rawDays);
      if (!Number.isInteger(nDays) || !ALLOWED_FREEZE_DAYS.includes(nDays)) {
        throw Object.assign(
          new Error(`Escolha um prazo válido de trancamento: ${ALLOWED_FREEZE_DAYS.join(', ')} dias ou indeterminado.`),
          { statusCode: 400 },
        );
      }
      frozenUntil = addDays(today, nDays);
    }

    const cleanReason = String(reason || '').trim() || 'Trancamento / Férias';
    this.store.transaction(() => {
      this.store.run(
        `UPDATE members SET frozen_until = ?, frozen_started_at = ?, frozen_reason = ?, updated_at = datetime('now', 'localtime') WHERE id = ?`,
        [frozenUntil, today, cleanReason, member.id],
      );
      this.store.run(
        `INSERT INTO member_freezes (member_id, started_at, planned_until, reason) VALUES (?, ?, ?, ?)`,
        [member.id, today, frozenUntil === '9999-12-31' ? null : frozenUntil, cleanReason],
      );
    });

    const updated = this.getMember(member.id);
    const sync = backgroundSync ? this.scheduleMemberSync(updated) : await this.trySyncMemberToDevice(updated);
    return { member: this.getMemberSummary(member.id), sync };
  }

  async unfreezeMember(memberId, { backgroundSync = false } = {}) {
    const member = this.getMember(memberId);
    if (!member) throw new Error('Aluno não encontrado.');
    if (!member.frozen_until) throw new Error('Matrícula não está trancada.');

    const today = this.store.get("SELECT date('now', 'localtime') AS today").today;
    const updatedDate = typeof member.updated_at === 'string' && /^\d{4}-\d{2}-\d{2}/.test(member.updated_at)
      ? member.updated_at.slice(0, 10)
      : null;
    const freezeStart = (updatedDate && (!member.frozen_started_at || updatedDate < member.frozen_started_at))
      ? updatedDate
      : (member.frozen_started_at || today);
    const effectiveEnd = today < member.frozen_until ? today : member.frozen_until;
    const msPerDay = 86400000;
    const elapsedDays = Math.max(0, Math.round((new Date(`${effectiveEnd}T12:00:00Z`) - new Date(`${freezeStart}T12:00:00Z`)) / msPerDay));
    const extendDays = elapsedDays;

    this.store.transaction(() => {
      const enrollment = this.getPlanEnrollment(member.id);
      const baseValid = enrollment?.ends_on || member.valid_until;
      const nextValidUntil = baseValid ? addDays(baseValid, extendDays) : null;
      this.store.run(
        `UPDATE members SET frozen_until = NULL, frozen_started_at = NULL, frozen_reason = NULL, valid_until = COALESCE(?, valid_until), status = CASE WHEN ? IS NOT NULL AND ? >= ? THEN 'active' ELSE status END, updated_at = datetime('now', 'localtime') WHERE id = ?`,
        [nextValidUntil, nextValidUntil, nextValidUntil, this.enrollmentCutoff(today), member.id],
      );
      if (enrollment && nextValidUntil) {
        this.store.run('UPDATE plan_enrollments SET ends_on = ? WHERE member_id = ?', [nextValidUntil, member.id]);
      }
      const openFreeze = this.store.get(
        'SELECT id FROM member_freezes WHERE member_id = ? AND unfrozen_at IS NULL ORDER BY id DESC LIMIT 1',
        [member.id],
      );
      if (openFreeze) {
        this.store.run(
          'UPDATE member_freezes SET unfrozen_at = ?, extended_days = ? WHERE id = ?',
          [today, extendDays, openFreeze.id],
        );
      }
    });

    const updated = this.getMember(member.id);
    const sync = backgroundSync ? this.scheduleMemberSync(updated) : await this.trySyncMemberToDevice(updated);
    return { member: this.getMemberSummary(member.id), extendedDays: extendDays, sync };
  }

  async createVisitor({ name, document = null, phone = null, valid_until = null } = {}, { backgroundSync = false } = {}) {
    if (!name?.trim()) throw new Error('Nome do visitante é obrigatório.');
    const today = this.store.get("SELECT date('now', 'localtime') AS today").today;
    const expiresAt = valid_until && /^\d{4}-\d{2}-\d{2}$/.test(String(valid_until).trim())
      ? String(valid_until).trim()
      : today;

    const visitorId = this.store.transaction(() => {
      const cleanDoc = document ? String(document).trim() : null;
      const res = this.store.run(
        `INSERT INTO members (name, document, phone, access_role, status, is_visitor, visitor_expires_at, valid_until)
         VALUES (?, ?, ?, 'student', 'active', 1, ?, ?)`,
        [name.trim(), cleanDoc, phone?.trim() || null, expiresAt, expiresAt],
      );
      const id = res.lastInsertRowid;
      const freeDeviceId = this._allocateFreeControlIdUserId(id, id);
      this.store.run('UPDATE members SET controlid_user_id = ? WHERE id = ?', [freeDeviceId, id]);
      return id;
    });

    const visitor = this.getMember(visitorId);
    const sync = backgroundSync ? this.scheduleMemberSync(visitor) : await this.trySyncMemberToDevice(visitor);
    return { visitor: this.getMember(visitorId), sync };
  }

  async convertVisitorToMember(memberId, { document, plan_id = null, phone = null, email = null } = {}, { backgroundSync = false } = {}) {
    const member = this.getMember(memberId);
    if (!member) throw new Error('Visitante não encontrado.');
    if (!member.is_visitor) throw new Error('Este cadastro já é um aluno regular.');

    const planId = plan_id ? Number(plan_id) : null;
    if (planId) {
      const plan = this.store.get('SELECT id FROM plans WHERE id = ?', [planId]);
      if (!plan) throw new Error('Plano não encontrado.');
    }

    this.store.transaction(() => {
      const gym = new GymService(this.store);
      const formattedCpf = gym.assertValidAndUniqueCpf(document, member.id);
      const hasEnrollment = Boolean(this.getPlanEnrollment(member.id)?.ends_on);
      this.store.run(
        `UPDATE members
         SET is_visitor = 0,
             visitor_expires_at = NULL,
             document = ?,
             phone = COALESCE(?, phone),
             email = COALESCE(?, email),
             plan_id = COALESCE(?, plan_id),
             status = ?,
             valid_until = CASE WHEN ? THEN valid_until ELSE NULL END,
             updated_at = datetime('now', 'localtime')
         WHERE id = ?`,
        [
          formattedCpf,
          phone?.trim() || null,
          email?.trim() || null,
          planId,
          hasEnrollment ? 'active' : 'pending',
          hasEnrollment ? 1 : 0,
          member.id,
        ],
      );
    });

    const updated = this.getMember(member.id);
    const sync = backgroundSync ? this.scheduleMemberSync(updated) : await this.trySyncMemberToDevice(updated);
    return { member: this.getMemberSummary(member.id), sync };
  }

  signMemberContract(memberId, { signature, parq_answers = null } = {}) {
    const member = this.getMember(memberId);
    if (!member) throw Object.assign(new Error('Aluno não encontrado.'), { statusCode: 404 });
    const cleanSig = String(signature || '').trim();
    if (!cleanSig) throw Object.assign(new Error('Assinatura é obrigatória.'), { statusCode: 400 });
    if (cleanSig.length > 100000) {
      throw Object.assign(new Error('Assinatura excede o tamanho máximo permitido.'), { statusCode: 400 });
    }

    let parqRiskFlag = Number(member.parq_risk_flag || 0);
    let parqJson = member.parq_answers_json || null;
    if (parq_answers && (Array.isArray(parq_answers) || typeof parq_answers === 'object')) {
      const values = Array.isArray(parq_answers) ? parq_answers : Object.values(parq_answers);
      parqRiskFlag = values.some((v) => v === true || v === 1 || /^(sim|yes|true|1)$/i.test(String(v || '').trim())) ? 1 : 0;
      parqJson = JSON.stringify(parq_answers).slice(0, 8000);
    }

    this.store.run(
      `UPDATE members
       SET parq_signed_at = COALESCE(parq_signed_at, datetime('now', 'localtime')),
           parq_risk_flag = ?,
           parq_answers_json = COALESCE(?, parq_answers_json),
           contract_signed_at = datetime('now', 'localtime'),
           contract_signature = ?,
           updated_at = datetime('now', 'localtime')
       WHERE id = ?`,
      [parqRiskFlag, parqJson, cleanSig, member.id],
    );
    return this.getMember(member.id);
  }

  async syncAllReaders() {
    if (String(process.env.EDGE_ROLE || '').trim().toLowerCase() === 'cloud') {
      this.store.run("UPDATE members SET last_sync_error = NULL, updated_at = datetime('now', 'localtime') WHERE last_sync_error IS NOT NULL");
      this.edgeCloudHub?.enqueueCommand('sync_all_readers', {});
      return { queuedForEdge: true, totalSynced: 0, totalErrors: 0, readers: [] };
    }
    const readers = this.store.all('SELECT * FROM readers WHERE active = 1 ORDER BY id ASC');
    const members = this.store.all('SELECT * FROM members WHERE face_registered = 1 ORDER BY id ASC');
    const readerResults = [];
    const offlineReaderIds = new Set();
    let totalSynced = 0;
    let totalErrors = 0;

    const isConnectionOrTimeoutError = (err) => {
      if (!err) return false;
      if (err.name === 'TimeoutError' || err.name === 'AbortError') return true;
      const code = err.code || err.cause?.code || '';
      if ([
        'ECONNREFUSED',
        'ECONNRESET',
        'ETIMEDOUT',
        'EHOSTUNREACH',
        'ENETUNREACH',
        'EAI_AGAIN',
        'UND_ERR_CONNECT_TIMEOUT',
        'UND_ERR_HEADERS_TIMEOUT',
        'UND_ERR_BODY_TIMEOUT',
        'UND_ERR_SOCKET',
      ].includes(code)) {
        return true;
      }
      const msg = String(err.message || '').toLowerCase();
      return msg.includes('fetch failed') || msg.includes('timeout') || msg.includes('timed out') || msg.includes('ip do leitor control id não configurado');
    };

    for (const reader of readers) {
      const client = this.controlId.forDevice(reader);
      let synced = 0;
      let errors = 0;
      for (const member of members) {
        if (offlineReaderIds.has(reader.id)) {
          errors += 1;
          totalErrors += 1;
          continue;
        }
        try {
          const allowed = !this.getAccessDenial(member);
          await client.syncMember(member, allowed);
          this.store.run('UPDATE members SET last_sync_error = NULL WHERE id = ? AND last_sync_error IS NOT NULL', [member.id]);
          synced += 1;
          totalSynced += 1;
        } catch (err) {
          errors += 1;
          totalErrors += 1;
          if (isConnectionOrTimeoutError(err)) {
            offlineReaderIds.add(reader.id);
          }
        }
      }
      readerResults.push({
        readerId: reader.id,
        name: reader.name,
        ip: reader.ip,
        synced,
        errors,
        offline: offlineReaderIds.has(reader.id),
      });
    }

    return { readers: readerResults, totalSynced, totalErrors };
  }
}
