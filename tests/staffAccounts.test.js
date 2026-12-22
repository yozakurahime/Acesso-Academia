import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { DatabaseStore } from '../src/db.js';
import { AuthService } from '../src/services/authService.js';
import { AuditService } from '../src/services/auditService.js';
import { AccessService } from '../src/services/accessService.js';
import { GymService } from '../src/services/gymService.js';
import { createApiRouter } from '../src/routes/api.js';

const ADMIN_PASS = 'senha-admin-forte';
const MARIA_PASS = 'senha-maria-123';

async function setup(t) {
  const store = await DatabaseStore.create(null);
  const authService = new AuthService(store);
  authService.configure({ enabled: true, username: 'admin', password: ADMIN_PASS });
  const accessService = new AccessService(store, null);
  accessService.trySyncMemberToDevice = async () => ({ synced: true });
  accessService.scheduleMemberSync = () => ({ synced: true });
  const app = express();
  app.use(express.json());
  app.use('/api', createApiRouter({ store, authService, accessService, gymService: new GymService(store) }));
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}/api`;
  const call = async (method, path, body, cookie) => {
    const res = await fetch(base + path, {
      method,
      headers: { 'Content-Type': 'application/json', ...(cookie ? { cookie } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, body: await res.json(), cookie: (res.headers.get('set-cookie') || '').split(';')[0] };
  };
  const login = (username, password) => call('POST', '/auth/login', { username, password });
  const admin = (await login('admin', ADMIN_PASS)).cookie;
  const created = await call('POST', '/auth/users', {
    username: 'maria', display_name: 'Maria Souza', password: MARIA_PASS, role: 'reception',
  }, admin);
  assert.equal(created.status, 201);
  const mariaLogin = await login('maria', MARIA_PASS);
  assert.equal(mariaLogin.body.displayName, 'Maria Souza');
  assert.equal(mariaLogin.body.individualAccount, true);
  return { store, call, login, admin, mariaId: created.body.id, maria: mariaLogin.cookie, audit: new AuditService(store) };
}

test('Recebimento, desconto, cancelamento e caixa ficam no nome de quem entrou', async (t) => {
  const { store, call, admin, maria, audit } = await setup(t);
  const plan = store.get('SELECT * FROM plans WHERE duration_days > 1 LIMIT 1');
  const memberId = store.run(
    "INSERT INTO members (name, status, access_role, plan_id) VALUES ('Aluno Teste', 'pending', 'student', ?)",
    [plan.id],
  ).lastInsertRowid;

  const cash = await call('POST', '/cash/open', { opening_cents: 5000 }, maria);
  assert.equal(cash.status, 201);
  assert.equal(cash.body.staff_name, 'Maria Souza');

  const paid = await call('POST', '/payments', {
    member_id: memberId, plan_id: plan.id, amount_cents: plan.price_cents - 1000, method: 'cash',
  }, maria);
  assert.equal(paid.status, 201);
  const discounts = audit.list({ category: 'discounts' });
  assert.equal(discounts.length, 1);
  assert.equal(discounts[0].actor_name, 'Maria Souza');
  const details = JSON.parse(discounts[0].details);
  assert.equal(details.discount_cents, 1000);
  assert.equal(details.member_name, 'Aluno Teste');

  const payments = await call('GET', '/payments', undefined, admin);
  assert.equal(payments.body[0].staff_name, 'Maria Souza');
  const profile = await call('GET', `/members/${memberId}/profile`, undefined, admin);
  assert.equal(profile.body.payments[0].staff_name, 'Maria Souza');

  const cancel = await call('POST', `/members/${memberId}/cancel`, { reason: 'Mudança' }, maria);
  assert.equal(cancel.status, 201);
  await call('DELETE', `/payments/${paid.body.payment.id}`, undefined, maria);
  await call('POST', '/cash/movement', { type: 'out', amount_cents: 500 }, maria);
  await call('POST', '/cash/close', {}, maria);

  assert.deepEqual(
    audit.list({ category: 'refunds', actorUser: 'maria' }).map((r) => r.action),
    ['payment.delete', 'member.cancel'],
  );
  assert.deepEqual(audit.list({ category: 'cash' }).map((r) => r.action), ['cash.close', 'cash.withdraw', 'cash.open']);
  assert.equal(audit.list({ category: 'refunds', actorUser: 'admin' }).length, 0);
});

test('Pagamento sem desconto e com débito não aparece como desconto', async (t) => {
  const { store, call, maria, audit } = await setup(t);
  const plan = store.get('SELECT * FROM plans WHERE duration_days > 1 LIMIT 1');
  const add = (name) => store.run(
    "INSERT INTO members (name, status, access_role, plan_id) VALUES (?, 'pending', 'student', ?)", [name, plan.id],
  ).lastInsertRowid;
  await call('POST', '/cash/open', { opening_cents: 0 }, maria);
  const full = await call('POST', '/payments', { member_id: add('Paga Tudo'), plan_id: plan.id, method: 'pix' }, maria);
  const partial = await call('POST', '/payments', {
    member_id: add('Fica Devendo'), plan_id: plan.id, amount_cents: plan.price_cents, debt_cents: 1000, method: 'pix',
  }, maria);
  assert.equal(full.status, 201);
  assert.equal(partial.status, 201);
  assert.equal(audit.list({ category: 'payments' }).length, 2);
  assert.equal(audit.list({ category: 'discounts' }).length, 0);
});

test('Funcionário troca a própria senha e as sessões antigas deixam de valer', async (t) => {
  const { call, login, maria, admin } = await setup(t);
  const wrong = await call('POST', '/auth/me/password', { current_password: 'errada', new_password: 'nova-senha-123' }, maria);
  assert.equal(wrong.status, 400);
  const short = await call('POST', '/auth/me/password', { current_password: MARIA_PASS, new_password: '123' }, maria);
  assert.equal(short.status, 400);
  const ok = await call('POST', '/auth/me/password', { current_password: MARIA_PASS, new_password: 'nova-senha-123' }, maria);
  assert.equal(ok.status, 200);
  assert.equal((await call('GET', '/cash/history', undefined, maria)).status, 401);
  assert.equal((await call('GET', '/cash/history', undefined, ok.cookie)).status, 200);
  assert.equal((await login('maria', MARIA_PASS)).status, 401);
  assert.equal((await login('maria', 'nova-senha-123')).status, 200);

  const adminOk = await call('POST', '/auth/me/password', { current_password: ADMIN_PASS, new_password: 'admin-nova-123' }, admin);
  assert.equal(adminOk.status, 200);
  assert.equal((await call('GET', '/auth/users', undefined, admin)).status, 401);
  assert.equal((await call('GET', '/auth/users', undefined, adminOk.cookie)).status, 200);
  assert.equal((await call('POST', '/auth/me/password', { current_password: 'x', new_password: 'qualquer-123' })).status, 401);
});

test('Contas: protege o administrador principal, a própria conta e o histórico', async (t) => {
  const { call, login, admin, maria, mariaId } = await setup(t);
  const shadow = await call('POST', '/auth/users', { username: 'Admin', password: 'outra-senha-123', role: 'reception' }, admin);
  assert.equal(shadow.status, 409);
  assert.equal((await call('GET', '/auth/users', undefined, maria)).status, 403);

  await call('POST', '/cash/open', { opening_cents: 0 }, maria);
  assert.equal((await call('DELETE', `/auth/users/${mariaId}`, undefined, admin)).status, 409);
  assert.equal((await call('PUT', `/auth/users/${mariaId}`, { active: 0 }, admin)).status, 200);
  assert.equal((await call('GET', '/cash/history', undefined, maria)).status, 401);
  assert.equal((await login('maria', MARIA_PASS)).status, 401);

  const boss = await call('POST', '/auth/users', { username: 'dono', password: 'senha-dono-123', role: 'admin' }, admin);
  const bossCookie = (await login('dono', 'senha-dono-123')).cookie;
  assert.equal((await call('PUT', `/auth/users/${boss.body.id}`, { active: 0 }, bossCookie)).status, 400);
  assert.equal((await call('DELETE', `/auth/users/${boss.body.id}`, undefined, bossCookie)).status, 400);
});
