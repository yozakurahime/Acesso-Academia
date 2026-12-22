import { AuditService } from './auditService.js';

/** Desconto oferecido a quem confirma o cancelamento. Vale só para a próxima mensalidade. */
export const RETENTION_DISCOUNT_PERCENT = 10;
/** Quem já aceitou o desconto só recebe nova oferta depois deste prazo. */
export const RETENTION_COOLDOWN_DAYS = 180;

const MAX_UNCLEAR_REPLIES = 3;
const TARGET = '(?:matricula|plano|academia|assinatura|contrato|mensalidade|inscricao|cadastro)';
const WANT = '(?:quero|queria|gostaria de|preciso|desejo|vou|posso|pode|poderia|tem como|como (?:eu )?faco (?:pra|para)|como (?:que )?(?:eu )?cancelo)';
const CANCEL_TARGET_REGEX = new RegExp(`\\b(?:cancel(?:ar|a|e|em|o)|cancelamento|encerrar)\\s+(?:(?:a|o|da|do|de|na|meu|minha|esse|essa|este|esta)\\s+){0,3}${TARGET}\\b`);
const CANCEL_BARE_REGEX = new RegExp(`\\b${WANT}\\s+(?:(?:fazer|pedir|solicitar)\\s+(?:o\\s+|um\\s+|meu\\s+)?)?(?:cancelar|cancelamento)(?:\\s+(?:tudo|por favor|pfv|agora|hoje|mesmo|aqui|por aqui))*$`);
const LEAVE_REGEX = new RegExp(`\\b(?:quero|queria|gostaria de|preciso|vou|decidi)\\s+(?:sair|desistir|me desligar)\\s+(?:da|do)\\s+${TARGET}\\b`);
const NEGATED_CANCEL_REGEX = /\bnao\s+(?:quero|vou|queria|pretendo|precisa|pode|e pra|e para)\s+(?:mais\s+)?(?:cancelar|sair|desistir)\b/;
const QUESTION_ONLY_REGEX = /\b(?:tem|cobra|paga|existe)\s+(?:alguma\s+)?(?:multa|taxa|fidelidade)|\bcomo funciona\b|\bqual (?:e )?a (?:regra|politica)\b/;

function normalize(text) {
  return String(text || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9%\n]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .trim();
}

export function isEnrollmentCancelIntent(text) {
  const clean = normalize(text).replace(/\n/g, ' ');
  if (!clean || NEGATED_CANCEL_REGEX.test(clean) || QUESTION_ONLY_REGEX.test(clean)) return false;
  return CANCEL_TARGET_REGEX.test(clean) || CANCEL_BARE_REGEX.test(clean) || LEAVE_REGEX.test(clean);
}

function readLine(line, step) {
  if (/\bnao quero (?:mais )?(?:continuar|ficar)\b/.test(line)) return 'cancel';
  if (NEGATED_CANCEL_REGEX.test(line) || /\b(?:quero|vou|prefiro) (?:continuar|ficar)\b/.test(line)) return 'keep';
  if (/\bcancel/.test(line)) return 'cancel';
  if (step === 'confirm') {
    if (/^(?:2|nao|n|continuar|voltar|deixa(?: pra la)?|mudei de ideia)$/.test(line)) return 'keep';
    if (/^(?:1|s|sim|sim quero|confirmo|confirmar|isso|certo|ok|pode|quero)$/.test(line)) return 'cancel';
    return null;
  }
  if (/^(?:2|n|nao|nao obrigad[oa]|recuso)$/.test(line) || /\bnao (?:quero|aceito)\b/.test(line)) return 'cancel';
  if (/^(?:1|s|sim|quero|quero sim|ok|pode|pode ser|claro|fechado|isso|topo)$/.test(line)
    || /^(?:sim )?(?:eu )?aceito\b/.test(line)
    || /\b(?:quero|topo)\b.*\bdesconto\b/.test(line)) return 'accept';
  return null;
}

/** Só decide quando todas as linhas concordam (mensagens seguidas chegam juntas). */
function readAnswer(text, step) {
  const answers = new Set(normalize(text).split('\n').filter(Boolean).map((line) => readLine(line, step)));
  return answers.size === 1 ? [...answers][0] : null;
}

function formatBrl(cents) {
  return (Number(cents || 0) / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
}

function formatDate(iso) {
  return String(iso || '').split('-').reverse().join('/');
}

function firstNameOf(member) {
  return String(member?.name || '').trim().split(/\s+/)[0] || 'Aluno';
}

/**
 * Cancelamento de matrícula pelo WhatsApp: confirma, oferece o desconto de retenção e, conforme
 * a resposta, gera a cobrança com desconto ou cancela. Determinístico, sem IA.
 */
export class CancellationFlow {
  constructor(salesBot) {
    this.bot = salesBot;
    this.store = salesBot.store;
    this.audit = new AuditService(salesBot.store);
  }

  _say(phone, reply, extra = {}) {
    this.bot.recordChatMessage({ phone, direction: 'out', senderType: 'bot', body: reply });
    return { reply, requiresHuman: false, ...extra };
  }

  _handoff(phone, reply, summary) {
    this.bot._sessions.delete(phone);
    this.bot.pauseContact(phone, this.bot.humanPauseMs);
    this.bot.recordChatMessage({
      phone, direction: 'out', senderType: 'bot', body: reply, needsHuman: true, handoffSummary: summary,
    });
    return { reply, requiresHuman: true, reason: 'cancellation_handoff' };
  }

  async handle({ phone, userText, session, settings }) {
    if (!session) return this._start({ phone });
    if (session.step === 'processing') return { reply: null, requiresHuman: false };
    if (session.step === 'choose_member') {
      const member = session.members[Number(String(userText).trim()) - 1];
      if (member) return this._askConfirmation({ phone, memberId: member.id });
      if (readAnswer(userText, 'confirm') === 'keep') return this._keep(phone);
      return this._unclear(phone, session, `Responda só o número, de *1 a ${session.members.length}*, ou *voltar* para sair.`);
    }

    const answer = readAnswer(userText, session.step);
    if (answer === 'keep') return this._keep(phone);
    if (session.step === 'confirm') {
      if (answer === 'cancel') return this._offerOrCancel({ phone, session });
      return this._unclear(phone, session, 'Responda *1* para confirmar o cancelamento ou *2* para continuar na academia.');
    }
    if (answer === 'accept') return this._accept({ phone, session, settings });
    if (answer === 'cancel') return this._cancel({ phone, session });
    return this._unclear(phone, session, `Responda *1* para aceitar os ${RETENTION_DISCOUNT_PERCENT}% de desconto ou *2* para cancelar mesmo assim.`);
  }

  _unclear(phone, session, prompt) {
    session.unclear = Number(session.unclear || 0) + 1;
    if (session.unclear >= MAX_UNCLEAR_REPLIES) {
      return this._handoff(phone, 'Vou chamar nossa recepção para concluir isso com você por aqui.', 'Pedido de cancelamento: não entendi as respostas');
    }
    this.bot._setSession(phone, session);
    return this._say(phone, prompt);
  }

  _keep(phone) {
    this.bot._sessions.delete(phone);
    return this._say(phone, 'Que bom que você fica! 💙 Sua matrícula continua normalmente, nada foi alterado.');
  }

  _start({ phone }) {
    // Só o número do cadastro cancela: CPF de terceiros não basta para encerrar uma matrícula.
    const members = this.bot._findStudentsByPhone(phone)
      .map((m) => this.store.get('SELECT * FROM members WHERE id = ?', [m.id]));
    if (!members.length) {
      return this._handoff(
        phone,
        'Não encontrei matrícula neste número de WhatsApp. Por segurança, o cancelamento automático só funciona pelo número do cadastro. Vou chamar nossa recepção para te ajudar.',
        'Pedido de cancelamento de número sem cadastro',
      );
    }
    const open = members.filter((m) => !m.cancel_effective_on);
    if (!open.length) {
      return this._say(phone, `Sua matrícula já está cancelada (válida até *${formatDate(members[0].cancel_effective_on)}*). Para voltar, é só responder *quero pagar*.`);
    }
    if (open.length === 1) return this._askConfirmation({ phone, memberId: open[0].id });

    this.bot._setSession(phone, { kind: 'cancel', step: 'choose_member', members: open.map(({ id, name }) => ({ id, name })) });
    return this._say(phone, [
      'Qual matrícula você quer cancelar?',
      open.map((m, i) => `*${i + 1}.* ${m.name}`).join('\n'),
      '_(Responda o número ou *voltar* para sair.)_',
    ].join('\n\n'));
  }

  _askConfirmation({ phone, memberId }) {
    const member = this.store.get('SELECT * FROM members WHERE id = ?', [memberId]);
    const today = this.store.get("SELECT date('now', 'localtime') AS today").today;
    const enrollment = this.bot.accessService?.getPlanEnrollment(memberId);
    const unpaidEnrollment = this.store.get(
      "SELECT id FROM membership_charges WHERE member_id = ? AND payment_id IS NULL AND source IN ('enrollment', 'enrollment_fixed')",
      [memberId],
    );
    const isFrozen = member.frozen_until && member.frozen_until >= today;
    if (!this.bot.accessService || member.partner_provider || !enrollment?.ends_on || isFrozen || unpaidEnrollment) {
      const why = member.partner_provider ? 'convênio'
        : isFrozen ? 'matrícula trancada'
          : unpaidEnrollment ? 'primeira mensalidade em aberto' : 'sem plano vigente';
      return this._handoff(
        phone,
        `${firstNameOf(member)}, seu caso precisa da nossa recepção para cancelar. Já chamei a equipe e alguém te responde por aqui.`,
        `Pedido de cancelamento de ${member.name} (${why})`,
      );
    }

    this.bot._setSession(phone, { kind: 'cancel', step: 'confirm', memberId });
    const access = member.status === 'active' && enrollment.ends_on >= today
      ? `Seu acesso continua até *${formatDate(enrollment.ends_on)}*, que já está pago, e nenhuma nova mensalidade será gerada.`
      : 'O cancelamento vale a partir de hoje e nenhuma nova mensalidade será gerada.';
    return this._say(phone, [
      `Você quer mesmo cancelar a matrícula de *${member.name}* (${enrollment.plan_name})?`,
      access,
      '• Responda *1* para confirmar o cancelamento\n• Responda *2* para continuar na academia',
    ].join('\n\n'));
  }

  _offerOrCancel({ phone, session }) {
    const member = this.store.get('SELECT * FROM members WHERE id = ?', [session.memberId]);
    let cents = 0;
    if (!this.bot.accessService.hasRecentRetentionOffer(member.id, RETENTION_COOLDOWN_DAYS)) {
      try {
        cents = this.bot.gatewayService?.resolveBillableMember(member).cents || 0;
      } catch {
        cents = 0; // Plano sem valor cobrável: não há o que descontar
      }
    }
    if (!cents) return this._cancel({ phone, session });

    const discounted = Math.round((cents * (100 - RETENTION_DISCOUNT_PERCENT)) / 100);
    this.bot._setSession(phone, { kind: 'cancel', step: 'offer', memberId: member.id, originalCents: cents });
    return this._say(phone, [
      `Antes de ir, ${firstNameOf(member)}: que tal ficar com *${RETENTION_DISCOUNT_PERCENT}% de desconto* na próxima mensalidade?`,
      `De ${formatBrl(cents)} por *${formatBrl(discounted)}*. As seguintes voltam ao valor normal.`,
      '• Responda *1* para aceitar e receber o Pix com desconto\n• Responda *2* para cancelar mesmo assim',
    ].join('\n\n'));
  }

  _openSubscriptions(memberId) {
    return this.store.all("SELECT id, status FROM mp_subscriptions WHERE member_id = ? AND status <> 'canceled'", [memberId]);
  }

  async _accept({ phone, session, settings }) {
    session.step = 'processing';
    const member = this.store.get('SELECT * FROM members WHERE id = ?', [session.memberId]);

    if (this._openSubscriptions(member.id).some((s) => s.status !== 'pending')) {
      // O cartão recorrente cobra sozinho: um Pix aqui faria o aluno pagar duas vezes.
      return this._handoff(
        phone,
        `Ótimo, ${firstNameOf(member)}! Sua matrícula continua. Como você paga por assinatura no cartão, nossa recepção vai aplicar os ${RETENTION_DISCOUNT_PERCENT}% na próxima cobrança e te confirma por aqui.`,
        `${member.name} aceitou ${RETENTION_DISCOUNT_PERCENT}% para não cancelar: aplicar na assinatura do cartão`,
      );
    }

    let offer;
    try {
      offer = this.bot.accessService.applyRetentionDiscount(member.id, {
        percent: RETENTION_DISCOUNT_PERCENT,
        originalCents: this.bot.gatewayService.resolveBillableMember(member).cents,
      });
      this.audit.log({
        actorUser: 'WhatsApp', actorRole: 'bot', action: 'retention.accept', entity: 'member', entityId: member.id,
        details: { percent: RETENTION_DISCOUNT_PERCENT, original_cents: offer.originalCents, discounted_cents: offer.discountedCents, due: offer.due },
      });
      if (!String(settings?.mp_access_token || '').trim()) throw new Error('Mercado Pago não configurado');

      const hoursToDue = Math.ceil((Date.parse(`${offer.due}T23:59:59-03:00`) - Date.now()) / 3600000);
      const charge = await this.bot.gatewayService.createPixCharge({
        member_id: member.id,
        expirationHours: Math.min(30 * 24, Math.max(24, hoursToDue)),
      });
      const payable = charge.qr_code || charge.payment_url;
      if (!payable) throw new Error('Mercado Pago não devolveu o código Pix');

      this.bot._setSession(phone, {
        kind: 'payment',
        items: this.bot._resolveBillableList([member]),
        pendingChargeId: charge.id,
      });
      return this._say(phone, [
        `✅ *Desconto aplicado, ${firstNameOf(member)}!* Sua matrícula continua ativa.`,
        `Próxima mensalidade (vencimento ${formatDate(offer.due)}): de ${formatBrl(offer.originalCents)} por *${formatBrl(charge.amount_cents)}*.`,
        'Copie e pague o código Pix abaixo no app do seu banco:',
        payable,
        'Assim que pagar, a baixa é automática. Para cartão, responda *2*. Para conferir, responda *já paguei*.',
      ].join('\n\n'), { charge });
    } catch (err) {
      return this._handoff(
        phone,
        offer
          ? `Seu desconto está garantido: a próxima mensalidade fica em *${formatBrl(offer.discountedCents)}*. Não consegui gerar o Pix agora, então nossa recepção te envia por aqui.`
          : 'Não consegui aplicar o desconto agora. Sua matrícula não foi cancelada, e nossa recepção já vai falar com você por aqui.',
        `${member.name} aceitou ${RETENTION_DISCOUNT_PERCENT}% para não cancelar, mas a cobrança falhou: ${String(err?.message || '').slice(0, 100)}`,
      );
    }
  }

  async _cancel({ phone, session }) {
    const offered = session.step === 'offer';
    session.step = 'processing';
    const member = this.store.get('SELECT * FROM members WHERE id = ?', [session.memberId]);
    try {
      // Primeiro a assinatura do cartão: se ela falhar, nada é cancelado pela metade.
      for (const sub of this._openSubscriptions(member.id)) {
        await this.bot.gatewayService.cancelMpSubscription(sub.id);
      }
      const result = await this.bot.accessService.recordCancellation({
        member_id: member.id,
        reason: 'Pedido do aluno pelo WhatsApp',
        notes: offered ? `Recusou ${RETENTION_DISCOUNT_PERCENT}% de desconto` : null,
      }, { backgroundSync: true });
      this.audit.log({
        actorUser: 'WhatsApp', actorRole: 'bot', action: 'enrollment.cancel', entity: 'member', entityId: member.id,
        details: { effective_on: result.effective_on, declined_discount: offered },
      });
      this.bot._sessions.delete(phone);
      return this._say(phone, [
        `Pronto, a matrícula de *${member.name}* foi cancelada.`,
        result.keeps_access
          ? `Você ainda pode treinar até *${formatDate(result.effective_on)}*. Nenhuma nova mensalidade será gerada.`
          : 'Nenhuma nova mensalidade será gerada.',
        'Obrigado pelo tempo com a gente! Se quiser voltar, é só responder *quero pagar*.',
      ].join('\n\n'), { cancellation: result });
    } catch (err) {
      return this._handoff(
        phone,
        'Não consegui concluir o cancelamento agora. Já chamei nossa recepção para finalizar com você por aqui.',
        `Erro ao cancelar a matrícula de ${member.name}: ${String(err?.message || '').slice(0, 120)}`,
      );
    }
  }
}
