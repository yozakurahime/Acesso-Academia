import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseStore } from '../src/db.js';
import { AccessService } from '../src/services/accessService.js';
import { GatewayService } from '../src/services/gatewayService.js';
import { WhatsappService } from '../src/services/whatsappService.js';
import { WhatsappBotService } from '../src/services/whatsappBotService.js';
import { isEnrollmentCancelIntent } from '../src/services/cancellationFlow.js';

const PHONE = '5562991112233';

/** Aluno em dia, conversando pelo webhook da Meta com Mercado Pago simulado. */
async function setup({ daysLeft = 5, settings = {}, mpFails = false } = {}) {
  const store = await DatabaseStore.create(null);
  store.updateSettings({
    whatsapp_provider: 'meta_cloud',
    whatsapp_meta_phone_number_id: '1',
    whatsapp_meta_access_token: 't',
    whatsapp_enabled: '1',
    whatsapp_notify_due: '1',
    whatsapp_bot_enabled: '1',
    gemini_api_key: 'fake',
    mp_access_token: 'TEST-MP',
    tolerance_days: '3',
    ...settings,
  });
  const day = (n) => store.get("SELECT date('now', 'localtime', ?) AS d", [`${n} days`]).d;
  const planId = store.run("INSERT INTO plans (name, duration_days, price_cents) VALUES ('Musculação', 30, 12000)").lastInsertRowid;
  const addMember = (name, phone = PHONE, ends = day(daysLeft)) => {
    const id = store.run(
      "INSERT INTO members (name, phone, status, valid_until, plan_id) VALUES (?, ?, 'active', ?, ?)", [name, phone, ends, planId],
    ).lastInsertRowid;
    store.run('INSERT OR REPLACE INTO plan_enrollments (member_id, plan_id, starts_on, ends_on) VALUES (?, ?, ?, ?)', [id, planId, day(-25), ends]);
    return id;
  };
  const memberId = addMember('Ana Paula');

  const mpCalls = [];
  const access = new AccessService(store, null, null);
  const gateway = new GatewayService(store, access, {
    fetchFn: async (url, init = {}) => {
      const body = init.body ? JSON.parse(init.body) : null;
      mpCalls.push({ url: String(url), method: init.method, body });
      const data = mpFails
        ? { message: 'fora do ar' }
        : { id: 9000 + mpCalls.length, status: 'pending', point_of_interaction: { transaction_data: { qr_code: `PIX-${body?.transaction_amount}` } } };
      return { ok: !mpFails, status: mpFails ? 500 : 201, json: async () => data, text: async () => JSON.stringify(data) };
    },
  });
  const bot = new WhatsappBotService(store, {
    gatewayService: gateway,
    accessService: access,
    fetchFn: async () => ({ ok: true, json: async () => ({ candidates: [{ content: { parts: [{ text: 'IA' }] } }] }) }),
  });
  const sent = [];
  const wa = new WhatsappService(store, {
    sleepFn: async () => {},
    botDebounceMs: 0,
    onBotMessage: bot,
    fetchFn: async (_url, init) => {
      sent.push(JSON.parse(init.body).text?.body);
      return { ok: true, status: 200, json: async () => ({ messages: [{ id: 'x' }] }) };
    },
  });
  let seq = 0;
  const say = async (text, from = PHONE) => {
    const before = sent.length;
    seq += 1;
    await wa.handleMetaWebhook({ entry: [{ changes: [{ value: { messages: [{ id: `in.${seq}`, from, type: 'text', text: { body: text } }] } }] }] });
    await new Promise((r) => setTimeout(r, 15));
    return sent.length > before ? sent.at(-1) : null;
  };
  const member = (id = memberId) => store.get('SELECT * FROM members WHERE id = ?', [id]);
  const charges = (id = memberId) => store.all('SELECT * FROM membership_charges WHERE member_id = ? ORDER BY due', [id]);
  return { store, access, gateway, bot, wa, say, member, charges, memberId, planId, addMember, day, mpCalls };
}

test('reconhece pedido de cancelar matrícula sem confundir com aula, Pix ou dúvida', () => {
  for (const text of [
    'Quero cancelar minha matrícula', 'cancelar o plano', 'Oi, bom dia! Gostaria de cancelar', 'como faço pra cancelar?',
    'quero sair da academia', 'pode cancelar minha matricula por favor', 'queria fazer o cancelamento da minha matrícula',
    'não quero mais, cancela meu plano',
  ]) assert.equal(isEnrollmentCancelIntent(text), true, text);
  for (const text of [
    'cancelar', 'quero cancelar a aula de hoje', 'cancela o pix', 'a aula foi cancelada?', 'não quero cancelar minha matrícula',
    'tem multa para cancelar o plano?', 'quero trancar minha matrícula', 'quero cancelar minha reserva', 'que horas abre a academia?',
  ]) assert.equal(isEnrollmentCancelIntent(text), false, text);
});

test('aceitar os 10% gera o Pix com desconto, baixa a mensalidade e a seguinte volta ao valor cheio', async () => {
  const t = await setup();
  t.access.syncMembershipCharges();
  assert.equal(t.charges()[0].amount, 12000);

  assert.match(await t.say('Cancelar minha matrícula'), /quer mesmo cancelar/);
  assert.equal(t.member().whatsapp_opt_out, 0, 'pedido de cancelamento não pode virar descadastro dos avisos');
  assert.equal(t.mpCalls.length, 0);

  const offer = await t.say('sim');
  assert.match(offer, /10% de desconto/);
  assert.match(offer, /120,00.*108,00/s);
  assert.equal(t.member().cancel_effective_on, null);

  const accepted = await t.say('quero o desconto');
  assert.match(accepted, /PIX-108/);
  assert.equal(t.mpCalls.length, 1);
  assert.equal(t.mpCalls[0].body.transaction_amount, 108);
  assert.equal(t.charges().length, 1);
  assert.equal(t.charges()[0].amount, 10800);

  const charge = t.store.get('SELECT * FROM gateway_charges');
  await t.gateway.settleCharge(charge);
  assert.equal(t.store.get('SELECT amount_cents FROM payments').amount_cents, 10800);
  assert.equal(t.member().status, 'active');
  assert.equal(t.member().valid_until, t.day(35));

  // Mês seguinte: valor normal
  t.access.syncMembershipCharges(t.day(30));
  const next = t.charges().find((c) => !c.payment_id);
  assert.equal(next.amount, 12000);
});

test('aluno sem cobrança aberta: aceite cria a do próximo vencimento e Pix antigo no valor cheio ainda baixa', async () => {
  const t = await setup({ daysLeft: 20 });
  await t.gateway.createPixCharge({ member_id: t.memberId });
  const old = t.store.get('SELECT * FROM gateway_charges');
  assert.equal(old.amount_cents, 12000);

  await t.say('quero cancelar');
  await t.say('1');
  assert.match(await t.say('1'), /PIX-108/);
  assert.deepEqual(t.charges().map((c) => [c.due, c.amount]), [[t.day(20), 10800]]);
  const expires = Date.parse(t.mpCalls.at(-1).body.date_of_expiration);
  assert.ok(expires > Date.now() + 19 * 86400000, 'Pix vale até o vencimento');

  await t.gateway.settleCharge(old);
  assert.equal(t.store.get('SELECT amount_cents FROM payments').amount_cents, 12000);
  assert.equal(t.charges()[0].payment_id > 0, true);
});

test('recusar cancela, mantém o acesso pago, para cobranças e avisos, e bloqueia no fim', async () => {
  const t = await setup({ daysLeft: 1 });
  t.access.syncMembershipCharges();
  await t.say('quero cancelar minha matrícula');
  await t.say('1');
  assert.match(await t.say('não quero, pode cancelar'), /foi cancelada/);
  assert.equal(t.member().whatsapp_opt_out, 0);

  assert.equal(t.member().status, 'active');
  assert.equal(t.member().cancel_effective_on, t.day(1));
  assert.equal(t.charges().length, 0);
  t.access.syncMembershipCharges();
  assert.equal(t.charges().length, 0, 'não gera nova mensalidade');
  assert.equal(t.wa.enqueueDueReminders(), 0);
  await t.access.checkExpiredMembers();
  assert.equal(t.member().status, 'active');
  assert.equal(t.store.get('SELECT notes FROM enrollment_cancellations').notes, 'Recusou 10% de desconto');
  assert.ok(t.store.get("SELECT id FROM audit_logs WHERE action = 'enrollment.cancel'"));
  assert.match(await t.say('quero cancelar minha matrícula'), /já está cancelada/);

  // Passou o último dia pago: bloqueia sem usar a tolerância e não é reativado
  t.store.run('UPDATE members SET cancel_effective_on = ? WHERE id = ?', [t.day(-1), t.memberId]);
  t.store.run('UPDATE plan_enrollments SET ends_on = ? WHERE member_id = ?', [t.day(-1), t.memberId]);
  await t.access.checkExpiredMembers();
  assert.equal(t.member().status, 'blocked');
  await t.access.checkExpiredMembers();
  assert.equal(t.member().status, 'blocked');

  // Voltar a pagar reativa e limpa o cancelamento
  t.access.recordPaymentSync({ member_id: t.memberId, amount_cents: 12000 });
  assert.equal(t.member().status, 'active');
  assert.equal(t.member().cancel_effective_on, null);
});

test('desistir de cancelar não altera nada; desconto não se repete dentro do prazo', async () => {
  const t = await setup();
  await t.say('quero cancelar');
  assert.match(await t.say('não quero cancelar mais'), /continua normalmente/);
  assert.equal(t.member().cancel_effective_on, null);
  assert.equal(t.charges().length, 0);

  await t.say('quero cancelar');
  await t.say('1');
  await t.say('aceito');
  assert.equal(t.charges()[0].amount, 10800);
  await t.say('quero cancelar minha matrícula');
  assert.match(await t.say('1'), /foi cancelada/, 'sem segunda oferta');
  assert.equal(t.charges().length, 0);
});

test('respostas repetidas não cobram nem cancelam em dobro', async () => {
  const t = await setup();
  await t.say('quero cancelar');
  await t.say('1');
  await Promise.all([t.bot.handleIncomingMessage({ phone: PHONE, text: '1' }), t.bot.handleIncomingMessage({ phone: PHONE, text: '1' })]);
  assert.equal(t.mpCalls.length, 1);
  assert.equal(t.store.get('SELECT COUNT(*) AS c FROM retention_offers').c, 1);
});

test('falha no Mercado Pago mantém o desconto e chama a recepção', async () => {
  const t = await setup({ mpFails: true });
  await t.say('quero cancelar');
  await t.say('1');
  assert.match(await t.say('1'), /desconto está garantido.*recepção/s);
  assert.equal(t.charges()[0].amount, 10800);
  assert.equal(t.store.get('SELECT needs_human FROM whatsapp_chats').needs_human, 1);
});

test('assinatura no cartão: aceite vai para a recepção sem Pix; recusa encerra a assinatura', async () => {
  const t = await setup();
  const addSub = () => t.store.run(
    "INSERT INTO mp_subscriptions (preapproval_id, external_ref, member_id, plan_id, amount_cents, status) VALUES ('pre1', 'r1', ?, ?, 12000, 'active')",
    [t.memberId, t.planId],
  );
  addSub();
  await t.say('quero cancelar');
  await t.say('1');
  assert.match(await t.say('1'), /assinatura no cartão/);
  assert.equal(t.mpCalls.length, 0);

  t.bot.resumeContact(PHONE);
  await t.say('quero cancelar');
  await t.say('1');
  assert.match(await t.say('2'), /foi cancelada/);
  assert.match(t.mpCalls[0].url, /preapproval\/pre1/);
  assert.equal(t.store.get('SELECT status FROM mp_subscriptions').status, 'canceled');
});

test('segurança: número sem cadastro não cancela; família escolhe quem; convênio vai para a recepção', async () => {
  const t = await setup();
  assert.match(await t.say('quero cancelar minha matrícula', '5562988887777'), /Não encontrei matrícula/);

  const sonId = t.addMember('Bruno Paula');
  const list = await t.say('quero cancelar');
  assert.match(list, /Ana Paula/);
  const index = list.match(/\*(\d)\.\* Bruno/)[1];
  assert.match(await t.say(index), /Bruno Paula/);
  await t.say('1');
  await t.say('2');
  assert.ok(t.member(sonId).cancel_effective_on);
  assert.equal(t.member().cancel_effective_on, null);

  t.store.run("UPDATE members SET partner_provider = 'totalpass' WHERE id = ?", [t.memberId]);
  assert.match(await t.say('quero cancelar'), /recepção/);
  assert.equal(t.member().cancel_effective_on, null);
});

test('SAIR e CANCELAR sozinhos continuam parando os avisos fora de um fluxo', async () => {
  const t = await setup();
  assert.equal(await t.say('cancelar'), null);
  assert.equal(t.member().whatsapp_opt_out, 1);
});
