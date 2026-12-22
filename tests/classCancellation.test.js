import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { DatabaseStore } from '../src/db.js';
import { createApiRouter } from '../src/routes/api.js';
import { ClassCancellationService } from '../src/services/classCancellationService.js';
import { WhatsappService } from '../src/services/whatsappService.js';

// 2099-12-21 cai numa segunda-feira.
const MONDAY = '2099-12-21';

async function setup() {
  const store = await DatabaseStore.create(null);
  store.updateSettings({
    whatsapp_enabled: '1',
    whatsapp_provider: 'meta_cloud',
    whatsapp_meta_phone_number_id: '123456789',
    whatsapp_meta_access_token: 'token-teste',
  });
  const sends = [];
  const whatsappService = new WhatsappService(store, {
    sleepFn: async () => {},
    fetchFn: async (_url, init) => {
      sends.push(JSON.parse(init.body));
      return { ok: true, json: async () => ({ messages: [{ id: `wamid.${sends.length}` }] }) };
    },
  });
  const modalityId = store.run("INSERT INTO modalities (name) VALUES ('Natação Teste')").lastInsertRowid;
  const addClass = (name) => store.run(
    "INSERT INTO classes (name, modality_id, schedule, capacity) VALUES (?, ?, 'Seg/Qua 20:00', 6)",
    [name, modalityId],
  ).lastInsertRowid;
  const classId = addClass('Turma Adulto');
  const otherClassId = addClass('Turma Infantil');
  let doc = 10000000000;
  const addMember = (name, phone, enrolledIn = null) => {
    const id = store.run(
      "INSERT INTO members (name, document, phone, status, access_role) VALUES (?, ?, ?, 'active', 'student')",
      [name, String(doc++), phone],
    ).lastInsertRowid;
    if (enrolledIn) store.run('INSERT INTO class_enrollments (class_id, member_id) VALUES (?, ?)', [enrolledIn, id]);
    return id;
  };
  const service = new ClassCancellationService(store, whatsappService);
  const stateOf = (name) => service.preview(classId, MONDAY).recipients.find((r) => r.name === name)?.state;
  return { store, sends, whatsappService, service, classId, otherClassId, addMember, stateOf };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 40));
const deliveryStatus = (id, status, errors) => ({
  entry: [{ changes: [{ value: { statuses: [{ id, status, ...(errors ? { errors } : {}) }] } }] }],
});

test('avisa só a turma escolhida, usando o modelo aprovado e sem repetir o envio', async () => {
  const { store, sends, service, classId, otherClassId, addMember, stateOf } = await setup();
  addMember('Ana Matriculada', '62999990001', classId);
  addMember('Bia Sem Telefone', null, classId);
  const optOutId = addMember('Caio Optout', '62999990003', classId);
  store.run('UPDATE members SET whatsapp_opt_out = 1 WHERE id = ?', [optOutId]);
  addMember('Duda Infantil', '62999990004', otherClassId);
  const bookedId = addMember('Edu Reserva', '62999990005');
  store.run(
    "INSERT INTO class_bookings (class_id, member_id, booking_date, status) VALUES (?, ?, ?, 'confirmed')",
    [classId, bookedId, MONDAY],
  );

  const result = service.notify(classId, { date: MONDAY, reason: ' problema na\nbomba. ' });
  await settle();

  assert.equal(result.queued, 2);
  assert.deepEqual(sends.map((s) => s.to), ['5562999990001', '5562999990005']);
  assert.equal(sends[0].template.name, 'aula_cancelada');
  assert.deepEqual(
    sends[0].template.components[0].parameters.map((p) => p.text),
    ['Ana', 'Natação Teste das 20:00', '21/12/2099', 'problema na bomba'],
  );
  assert.equal(stateOf('Ana Matriculada'), 'sent');
  assert.equal(stateOf('Bia Sem Telefone'), 'no_phone');
  assert.equal(stateOf('Caio Optout'), 'opted_out');

  assert.equal(service.notify(classId, { date: MONDAY, reason: 'problema na bomba' }).queued, 0);
  await settle();
  assert.equal(sends.length, 2);
});

test('webhook da Meta marca entrega e falha, e a falha pode ser reenviada', async () => {
  const { store, whatsappService, service, classId, addMember, stateOf } = await setup();
  addMember('Ana', '62999990001', classId);
  addMember('Bia', '62999990002', classId);
  service.notify(classId, { date: MONDAY, reason: 'manutenção' });
  await settle();

  await whatsappService.handleMetaWebhook(deliveryStatus('wamid.1', 'read'));
  await whatsappService.handleMetaWebhook(deliveryStatus('wamid.1', 'delivered'));
  await whatsappService.handleMetaWebhook(deliveryStatus('wamid.2', 'failed', [{ code: 131026, title: 'Message undeliverable' }]));

  assert.equal(stateOf('Ana'), 'read');
  assert.equal(stateOf('Bia'), 'failed');
  assert.match(store.get("SELECT error FROM whatsapp_logs WHERE wa_message_id = 'wamid.2'").error, /131026.*undeliverable/);
  assert.equal(service.notify(classId, { date: MONDAY, reason: 'manutenção' }).queued, 1);
});

test('valida data, motivo e WhatsApp desligado', async () => {
  const { store, service, classId, addMember } = await setup();
  addMember('Ana', '62999990001', classId);
  assert.throws(() => service.notify(classId, { date: '2099-02-31', reason: 'x' }), /data/);
  assert.throws(() => service.notify(classId, { date: '2020-01-06', reason: 'x' }), /já passou/);
  assert.throws(() => service.notify(classId, { date: MONDAY, reason: ' ' }), /motivo/);
  assert.throws(() => service.preview(99999, MONDAY), /Turma não encontrada/);
  assert.equal(service.preview(classId, MONDAY).matchesSchedule, true);
  assert.equal(service.preview(classId, '2099-12-22').matchesSchedule, false);
  store.updateSettings({ whatsapp_enabled: '0' });
  assert.throws(() => service.notify(classId, { date: MONDAY, reason: 'x' }), /Ative os envios/);
});

test('rota da API devolve a prévia, envia o aviso e registra auditoria', async (context) => {
  const { store, sends, whatsappService, classId, addMember } = await setup();
  addMember('Ana', '62999990001', classId);
  const app = express();
  app.use(express.json());
  app.use('/api', createApiRouter({ store, whatsappService }));
  const server = await new Promise((resolve) => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
  });
  context.after(() => server.close());
  const url = `http://127.0.0.1:${server.address().port}/api/classes/${classId}/cancellation-notice`;

  const preview = await (await fetch(`${url}?date=${MONDAY}`)).json();
  assert.equal(preview.recipients[0].state, 'ready');
  assert.equal(sends.length, 0);

  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ date: MONDAY, reason: 'problema na bomba' }),
  });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).queued, 1);
  await settle();
  assert.equal(sends.length, 1);
  assert.ok(store.get("SELECT id FROM audit_logs WHERE action = 'whatsapp.class_cancellation'"));
});
