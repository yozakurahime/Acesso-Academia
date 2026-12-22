import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { DatabaseStore } from '../src/db.js';
import { GymService } from '../src/services/gymService.js';
import { AuthService } from '../src/services/authService.js';
import { ControlIdClient } from '../src/services/controlIdClient.js';
import { ToletusClient } from '../src/services/toletusClient.js';
import { AccessService } from '../src/services/accessService.js';
import { StudentPortalService } from '../src/services/studentPortalService.js';
import { WhatsappBotService } from '../src/services/whatsappBotService.js';
import { createApiRouter } from '../src/routes/api.js';
import { getSurveyReport, isSurveyDue, submitSurvey } from '../src/services/satisfactionSurvey.js';

function addMember(store, { name = 'Aluna Teste', phone = '11966660001', days = 30, status = 'active' } = {}) {
  return store.run(
    `INSERT INTO members (name, phone, access_role, status, created_at)
     VALUES (?, ?, 'student', ?, datetime('now', 'localtime', ?))`,
    [name, phone, status, `-${days} days`],
  ).lastInsertRowid;
}

test('pesquisa aparece só para aluno ativo há 14 dias e volta depois de 90 dias', async () => {
  const store = await DatabaseStore.create(null);
  const veteran = addMember(store);
  assert.equal(isSurveyDue(store, veteran), true);
  assert.equal(isSurveyDue(store, addMember(store, { phone: '11966660002', days: 3 })), false);
  assert.equal(isSurveyDue(store, addMember(store, { phone: '11966660003', status: 'blocked' })), false);

  for (const rating of [0, 6, 2.5, '5', null]) {
    assert.throws(() => submitSurvey(store, veteran, { rating }), /nota de 1 a 5/);
  }
  submitSurvey(store, veteran, { rating: 4, comment: '  Muito boa  ' });
  assert.equal(isSurveyDue(store, veteran), false);
  assert.throws(() => submitSurvey(store, veteran, { rating: 1 }), (err) => err.statusCode === 409);

  store.run("UPDATE satisfaction_surveys SET created_at = datetime('now', 'localtime', '-91 days')");
  assert.equal(isSurveyDue(store, veteran), true);
  assert.equal(getSurveyReport(store).count, 0);

  store.updateSettings({ satisfaction_survey_enabled: '0' });
  assert.equal(isSurveyDue(store, veteran), false);
});

test('excluir o aluno mantém a nota sem o nome', async () => {
  const store = await DatabaseStore.create(null);
  store.updateSettings({ controlid_mock_mode: 'true' });
  const accessService = new AccessService(
    store, new ControlIdClient(() => store.getSettings()), new ToletusClient(() => store.getSettings()),
  );
  const id = addMember(store);
  submitSurvey(store, id, { rating: 2, comment: 'Lotada à noite' });
  await accessService.deleteMember(id);
  const report = getSurveyReport(store);
  assert.equal(report.average, 2);
  assert.equal(report.answers[0].member_name, null);
});

test('API: aluno responde, administrador vê o resultado e define o preço da diária', async (t) => {
  const store = await DatabaseStore.create(null);
  const gymService = new GymService(store);
  const authService = new AuthService(store);
  const portal = new StudentPortalService(store, gymService);
  const app = express();
  app.use(express.json());
  app.use('/api', createApiRouter({ store, gymService, authService, studentPortalService: portal }));
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}/api`;
  const call = (path, { method = 'GET', body, cookie } = {}) => fetch(base + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(cookie ? { cookie } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

  const id = addMember(store);
  assert.equal((await call('/student/me/survey', { method: 'POST', body: { rating: 5 } })).status, 401);
  const login = await call('/student/auth/login', {
    method: 'POST', body: { identifier: '11966660001', secret: portal.issueInvite(id).code },
  });
  const cookie = login.headers.get('set-cookie').split(';')[0];
  assert.equal((await (await call('/student/me', { cookie })).json()).surveyDue, true);
  assert.equal((await call('/student/me/survey', { method: 'POST', cookie, body: { rating: 5, comment: 'Ótima' } })).status, 201);
  assert.equal((await call('/student/me/survey', { method: 'POST', cookie, body: { rating: 5 } })).status, 409);
  assert.equal((await (await call('/student/me', { cookie })).json()).surveyDue, false);

  const report = await (await call('/reports/satisfaction')).json();
  assert.equal(report.average, 5);
  assert.equal(report.answers[0].comment, 'Ótima');

  for (const invalid of [0, -100, 'abc', 100001, 20.5]) {
    assert.equal((await call('/settings', { method: 'PUT', body: { day_pass_price_cents: invalid } })).status, 400);
  }
  assert.equal((await call('/settings', { method: 'PUT', body: { day_pass_price_cents: 2550 } })).status, 200);
  const { sale } = await (await call('/day-pass', { method: 'POST', body: { method: 'pix', quantity: 2 } })).json();
  assert.equal(sale.total_cents, 5100);
  assert.equal(gymService.ensureDayPassProduct().price_cents, 2550);
});

test('bot informa o preço da diária só depois de ele ser definido nas Configurações', async () => {
  const store = await DatabaseStore.create(null);
  const bot = new WhatsappBotService(store);
  assert.doesNotMatch(bot._buildCatalogContext(), /Diária avulsa padrão/);
  store.updateSettings({ day_pass_price_cents: '2500' });
  assert.match(bot._buildCatalogContext(), /Diária avulsa padrão: R\$\s25,00/);
});
