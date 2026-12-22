import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseStore } from '../src/db.js';
import { FinanceService } from '../src/services/financeService.js';

test('Lista para nota fiscal: junta pagamento misto, confere CPF e respeita o mês', async () => {
  const store = await DatabaseStore.create(null);
  const finance = new FinanceService(store);
  const plan = store.get('SELECT id, name FROM plans LIMIT 1');
  const addMember = (name, document) =>
    store.run('INSERT INTO members (name, document) VALUES (?, ?)', [name, document]).lastInsertRowid;
  const pay = (memberId, cents, method, paidAt, status = 'paid') =>
    store.run(
      'INSERT INTO payments (member_id, plan_id, amount_cents, method, status, paid_at) VALUES (?, ?, ?, ?, ?, ?)',
      [memberId, plan.id, cents, method, status, paidAt],
    ).lastInsertRowid;

  const ana = addMember('Ana', '52998224725');
  const bia = addMember('Bia', null);
  const caio = addMember('Caio', '111.111.111-11');

  const a1 = pay(ana, 7000, 'pix', '2026-11-10 09:00:00');
  const a2 = pay(ana, 5000, 'cash', '2026-11-10 09:00:00');
  pay(bia, 12000, 'pix', '2026-11-30 23:59:59');
  pay(bia, 2000, 'pix', '2026-11-12 10:00:00');
  pay(caio, 9000, 'credit', '2026-11-15 10:00:00');
  pay(ana, 0, 'pix', '2026-11-16 10:00:00');
  pay(ana, 8000, 'pix', '2026-11-17 10:00:00', 'pending');
  pay(ana, 12000, 'pix', '2026-12-01 00:00:00');

  const report = finance.getInvoiceReport('2026-11');
  assert.equal(report.total_count, 4);
  assert.equal(report.total_cents, 35000);
  assert.equal(report.without_cpf_count, 3);
  assert.equal(report.without_cpf_cents, 23000);
  assert.equal(report.without_cpf_members, 2);

  const mixed = report.rows[0];
  assert.deepEqual(mixed.payment_ids, [a1, a2]);
  assert.deepEqual(mixed.methods, ['pix', 'cash']);
  assert.equal(mixed.amount_cents, 12000);
  assert.equal(mixed.document, '529.982.247-25');
  assert.equal(mixed.plan_name, plan.name);
  assert.equal(report.rows.find((r) => r.member_id === caio).cpf_status, 'invalid');
  assert.equal(report.rows.find((r) => r.member_id === bia).cpf_status, 'missing');

  assert.throws(() => finance.getInvoiceReport('2026-13'), /Mês inválido/);
});
