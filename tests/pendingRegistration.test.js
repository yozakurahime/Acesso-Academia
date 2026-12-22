import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseStore } from '../src/db.js';
import { AccessService } from '../src/services/accessService.js';

async function setup() {
  const store = await DatabaseStore.create(null);
  const service = new AccessService(store, null);
  const add = (name, fields = {}) => {
    const row = { phone: '11999990000', document: '52998224725', face_registered: 1, access_role: 'student', ...fields };
    const keys = Object.keys(row);
    return Number(store.run(
      `INSERT INTO members (name, status, ${keys.join(', ')}) VALUES (?, 'active', ${keys.map(() => '?').join(', ')})`,
      [name, ...Object.values(row)],
    ).lastInsertRowid);
  };
  const pass = (memberId, { code = 7, label = 'Entrada autorizada (FaceID)', ago = '-1 minutes' } = {}) => store.run(
    `INSERT INTO access_logs (member_id, member_name, event_code, event_label, occurred_at)
     VALUES (?, 'x', ?, ?, datetime('now', 'localtime', ?))`,
    [memberId, code, label, ago],
  );
  const checkin = (memberId, provider) => store.run(
    'INSERT INTO partner_checkins (provider, member_id, identifier) VALUES (?, ?, ?)',
    [provider, memberId, String(memberId)],
  );
  return { store, service, add, pass, checkin };
}

const summary = (list) => list.map((m) => [m.name, m.missing]);

test('avisa quem passou na catraca sem telefone, CPF ou FaceID, do mais recente ao mais antigo', async () => {
  const { service, add, pass } = await setup();
  pass(add('Completo'));
  pass(add('Sem telefone', { phone: '1234' }), { ago: '-3 minutes' });
  pass(add('Sem CPF', { document: null }), { ago: '-2 minutes' });
  pass(add('Sem nada', { phone: null, document: ' ', face_registered: 0 }), { ago: '-1 minutes' });
  add('Sem telefone e ausente', { phone: null });

  assert.deepEqual(summary(service.listRecentIncompleteRegistrations()), [
    ['Sem nada', ['phone', 'document', 'face']],
    ['Sem CPF', ['document']],
    ['Sem telefone', ['phone']],
  ]);
});

test('ignora saída, acesso negado, passagem antiga, visitante e equipe', async () => {
  const { service, add, pass } = await setup();
  pass(add('Saiu', { phone: null }), { label: 'Saída autorizada (FaceID)' });
  pass(add('Negado', { phone: null }), { code: 6, label: 'Acesso negado (Vencido)' });
  pass(add('Antigo', { phone: null }), { ago: '-3 hours' });
  pass(add('Visitante', { phone: null, is_visitor: 1 }));
  pass(add('Professor', { phone: null, access_role: 'instructor' }));
  assert.deepEqual(service.listRecentIncompleteRegistrations(), []);
});

test('check-in de convênio sem FaceID avisa, e só o Wellhub dispensa CPF', async () => {
  const { service, add, checkin } = await setup();
  checkin(add('Wellhub', { partner_provider: 'wellhub', document: null, face_registered: 0 }), 'wellhub');
  checkin(add('TotalPass', { partner_provider: 'totalpass', document: null }), 'totalpass');
  const result = Object.fromEntries(summary(service.listRecentIncompleteRegistrations()));
  assert.deepEqual(result, { Wellhub: ['face'], TotalPass: ['document'] });
});

test('completar o cadastro remove o aviso, e o computador da catraca não avisa', async () => {
  const { store, service, add, pass } = await setup();
  const id = add('Ana', { phone: null });
  pass(id);
  pass(id);
  assert.equal(service.listRecentIncompleteRegistrations().length, 1);

  const previous = process.env.EDGE_ROLE;
  process.env.EDGE_ROLE = 'edge';
  try {
    assert.deepEqual(service.listRecentIncompleteRegistrations(), []);
  } finally {
    if (previous === undefined) delete process.env.EDGE_ROLE;
    else process.env.EDGE_ROLE = previous;
  }

  store.run("UPDATE members SET phone = '11999990000' WHERE id = ?", [id]);
  assert.deepEqual(service.listRecentIncompleteRegistrations(), []);
});

test('identificar quem entrou após liberação manual avisa o que falta sem contar a passagem duas vezes', async () => {
  const { store, service, add } = await setup();
  const id = add('Sem FaceID', { face_registered: 0 });
  store.run(`INSERT INTO access_logs (member_name, event_code, event_label, occurred_at)
    VALUES ('Recepção', 12, 'Liberação manual', datetime('now', 'localtime'))`);
  const before = service.getDashboardSummary().allowedToday;

  const result = service.markMemberEntered(id);

  assert.equal(result.occupancy.members.some((m) => m.id === id), true);
  assert.deepEqual(summary(service.listRecentIncompleteRegistrations()), [['Sem FaceID', ['face']]]);
  assert.equal(service.getDashboardSummary().allowedToday, before);
  assert.throws(() => service.markMemberEntered(999999), /não encontrado/);

  service.markMemberExited(id);
  assert.equal(service.getCurrentOccupancy().members.some((m) => m.id === id), false);
});
