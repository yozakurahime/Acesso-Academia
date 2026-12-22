import { getWeekdayFromIsoDate, parseClassSchedule } from './aquaticClassMatcher.js';
import { normalizeBrPhone } from './whatsappService.js';

export const CLASS_CANCELLATION_TEMPLATE = 'aula_cancelada';
const KIND = 'class_cancellation';
const MAX_REASON_LENGTH = 200;

function httpError(message, statusCode = 400) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
}

function classLabel(cls) {
  const { startMinutes } = parseClassSchedule(cls.schedule);
  const name = cls.modality_name || cls.name;
  if (startMinutes === null) return name;
  const hh = String(Math.floor(startMinutes / 60)).padStart(2, '0');
  const mm = String(startMinutes % 60).padStart(2, '0');
  return `${name} das ${hh}:${mm}`;
}

function formatDateBr(iso) {
  const [year, month, day] = iso.split('-');
  return `${day}/${month}/${year}`;
}

function parseIsoDate(value) {
  const date = String(value || '').trim();
  const parsed = /^\d{4}-\d{2}-\d{2}$/.test(date) ? new Date(`${date}T12:00:00Z`) : null;
  if (!parsed || Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date) {
    throw httpError('Informe a data da aula cancelada.');
  }
  return date;
}

export class ClassCancellationService {
  constructor(store, whatsappService) {
    this.store = store;
    this.whatsappService = whatsappService;
  }

  _getClass(classId) {
    const cls = this.store.get(
      `SELECT c.*, mod.name AS modality_name
       FROM classes c
       LEFT JOIN modalities mod ON mod.id = c.modality_id
       WHERE c.id = ?`,
      [Number(classId)],
    );
    if (!cls) throw httpError('Turma não encontrada.', 404);
    return cls;
  }

  _refKey(cls, date) {
    return `${KIND}:${cls.id}:${date}`;
  }

  _recipientState(member, refKey) {
    const phone = normalizeBrPhone(member.phone);
    if (!phone) return { state: 'no_phone' };
    const log = this.store.get(
      `SELECT status, error, delivery_status FROM whatsapp_logs
       WHERE member_id = ? AND kind = ? AND ref_key = ?
       ORDER BY id DESC LIMIT 1`,
      [member.id, KIND, refKey],
    );
    if (log && ['queued', 'sent'].includes(log.status)) return { state: log.delivery_status || log.status };
    if (this.whatsappService.isOptedOut(member.id, phone)) return { state: 'opted_out' };
    if (this.whatsappService.isKnownWithoutWhatsapp(phone)) return { state: 'no_whatsapp' };
    if (log?.status === 'failed') return { state: 'failed', error: log.error };
    return { state: 'ready' };
  }

  // Matriculados na turma mais quem reservou vaga avulsa para a data.
  preview(classId, dateValue) {
    const cls = this._getClass(classId);
    const date = parseIsoDate(dateValue);
    const refKey = this._refKey(cls, date);
    const members = this.store.all(
      `SELECT m.id, m.name, m.phone
       FROM members m
       WHERE m.id IN (SELECT member_id FROM class_enrollments WHERE class_id = ?)
          OR m.id IN (SELECT member_id FROM class_bookings
                      WHERE class_id = ? AND booking_date = ? AND status = 'confirmed')
       ORDER BY m.name ASC`,
      [cls.id, cls.id, date],
    );
    const { days } = parseClassSchedule(cls.schedule);
    return {
      class: { id: cls.id, name: cls.name, schedule: cls.schedule },
      label: classLabel(cls),
      date,
      matchesSchedule: !days.length || days.includes(getWeekdayFromIsoDate(date)),
      recipients: members.map((m) => ({ id: m.id, name: m.name, phone: m.phone, ...this._recipientState(m, refKey) })),
    };
  }

  notify(classId, { date: dateValue, reason: reasonValue } = {}) {
    const info = this.preview(classId, dateValue);
    const today = this.store.get("SELECT date('now', 'localtime') AS today").today;
    if (info.date < today) throw httpError('A data da aula já passou.');
    const reason = String(reasonValue || '').replace(/\s+/g, ' ').trim().replace(/\.+$/, '');
    if (!reason) throw httpError('Informe o motivo do cancelamento.');
    if (reason.length > MAX_REASON_LENGTH) throw httpError(`O motivo deve ter no máximo ${MAX_REASON_LENGTH} caracteres.`);

    const wa = this.whatsappService;
    if (this.store.getSettings().whatsapp_enabled !== '1') {
      throw httpError('Ative os envios automáticos em Configurações > WhatsApp antes de avisar a turma.', 409);
    }
    if (!wa.isReadyToSend()) throw httpError('WhatsApp não está conectado.', 409);

    const dateBr = formatDateBr(info.date);
    const refKey = this._refKey(info.class, info.date);
    let queued = 0;
    for (const recipient of info.recipients) {
      if (!['ready', 'failed'].includes(recipient.state)) continue;
      const firstName = String(recipient.name || 'Aluno').trim().split(/\s+/)[0];
      const row = wa.enqueueMessage({
        memberId: recipient.id,
        phone: recipient.phone,
        kind: KIND,
        refKey,
        // Mesmo texto do modelo aprovado na Meta; manter os dois iguais.
        message: `Olá, ${firstName}! Aqui é da Academia Oxigênio. A aula ${info.label} do dia ${dateBr} foi cancelada. Motivo: ${reason}. Pedimos desculpas pelo transtorno. Se tiver dúvidas, responda esta mensagem.`,
        templateName: CLASS_CANCELLATION_TEMPLATE,
        templateParams: [firstName, info.label, dateBr, reason],
      });
      if (row) queued += 1;
    }
    if (queued) wa.processQueue().catch((err) => console.error('[AULA CANCELADA] Falha ao processar a fila:', err.message));
    return { queued, ...this.preview(classId, info.date) };
  }
}
