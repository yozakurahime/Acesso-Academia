import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseStore } from '../src/db.js';
import { ControlIdClient } from '../src/services/controlIdClient.js';
import { ToletusClient } from '../src/services/toletusClient.js';
import { AccessService } from '../src/services/accessService.js';
import { fitnessToday } from '../src/services/fitnessProgress.js';

let cpfSeq = 300000001;
function nextCpf() {
  const base = String(cpfSeq++).padStart(9, '0');
  const calc = (str) => {
    let sum = 0;
    for (let i = 0; i < str.length; i += 1) sum += Number(str[i]) * (str.length + 1 - i);
    const rem = (sum * 10) % 11;
    return rem === 10 ? 0 : rem;
  };
  const d1 = calc(base);
  const d2 = calc(base + d1);
  return `${base}${d1}${d2}`;
}

async function createTestEnv() {
  const store = await DatabaseStore.create(null);
  store.updateSettings({ controlid_mock_mode: 'true', tolerance_days: '2' });
  const controlId = new ControlIdClient(() => store.getSettings());
  const toletus = new ToletusClient(() => store.getSettings());
  const service = new AccessService(store, controlId, toletus);
  return { store, controlId, toletus, service };
}

test('getCurrentOccupancy, antipassback_minutes and max_capacity enforce entry rules', async () => {
  const { store, service } = await createTestEnv();
  const mensal = service.listPlans().find((p) => p.name === 'Mensal');

  const m1 = await service.createMember({ name: 'Ana Paula', document: nextCpf(), plan_id: mensal.id });
  const m2 = await service.createMember({ name: 'Bruno Lima', document: nextCpf(), plan_id: mensal.id });
  await service.recordPayment({ member_id: m1.id, plan_id: mensal.id, amount_cents: mensal.price_cents });
  await service.recordPayment({ member_id: m2.id, plan_id: mensal.id, amount_cents: mensal.price_cents });

  store.updateSettings({ antipassback_minutes: '10', max_capacity: '1' });

  // 1st member enters -> allowed, occupancy becomes 1
  const res1 = await service.handleFaceIdentified(m1.controlid_user_id);
  assert.equal(res1.allowed, true);
  const occ1 = service.getCurrentOccupancy();
  assert.equal(occ1.count, 1);
  assert.equal(occ1.maxCapacity, 1);
  assert.deepEqual(occ1.members.map((m) => m.id), [m1.id]);

  // 1st member tries consecutive pass within antipassback window -> denied
  const resAp = await service.handleFaceIdentified(m1.controlid_user_id);
  assert.equal(resAp.allowed, false);
  assert.match(resAp.message, /antipassback/i);

  // 2nd member tries to enter when max_capacity=1 is full -> denied
  const resCap = await service.handleFaceIdentified(m2.controlid_user_id);
  assert.equal(resCap.allowed, false);
  assert.match(resCap.message, /Lotação máxima/i);

  // Disable antipassback: a 2nd entry pass with free_side=none keeps member inside (does NOT flip to false)
  store.updateSettings({ antipassback_minutes: '0' });
  const res1Again = await service.handleFaceIdentified(m1.controlid_user_id);
  assert.equal(res1Again.allowed, true);
  assert.equal(service.getCurrentOccupancy().count, 1);

  // Explicit exit (markMemberExited) drops occupancy to 0 so m2 can enter
  service.markMemberExited(m1.id);
  assert.equal(service.getCurrentOccupancy().count, 0);

  const res2 = await service.handleFaceIdentified(m2.controlid_user_id);
  assert.equal(res2.allowed, true);
  assert.equal(service.getCurrentOccupancy().count, 1);
});

test('antipassback nao bloqueia saida (direction=exit) e lotacao com free_side=exit usa janela de 90 min e reconhece saida FaceID', async () => {
  const { store, service } = await createTestEnv();
  const mensal = service.listPlans().find((p) => p.name === 'Mensal');

  const m1 = await service.createMember({ name: 'Carlos Saida', document: nextCpf(), plan_id: mensal.id });
  const m2 = await service.createMember({ name: 'Diana Antiga', document: nextCpf(), plan_id: mensal.id });
  const m3 = await service.createMember({ name: 'Eduardo Dentro', document: nextCpf(), plan_id: mensal.id });
  await service.recordPayment({ member_id: m1.id, plan_id: mensal.id, amount_cents: mensal.price_cents });
  await service.recordPayment({ member_id: m2.id, plan_id: mensal.id, amount_cents: mensal.price_cents });
  await service.recordPayment({ member_id: m3.id, plan_id: mensal.id, amount_cents: mensal.price_cents });

  // Cria catraca e leitor de saida
  const primary = store.get('SELECT id FROM turnstiles ORDER BY id ASC LIMIT 1');
  const turnstileId = primary
    ? primary.id
    : store.run(
        "INSERT INTO turnstiles (name, driver, ip, port, default_direction, free_side, active) VALUES ('Principal', 'toletus', '192.168.0.200', 7878, 'entry', 'exit', 1)",
      ).lastInsertRowid;
  store.run("UPDATE turnstiles SET free_side = 'exit' WHERE id = ?", [turnstileId]);
  store.run(
    "INSERT INTO readers (name, ip, turnstile_id, direction, active) VALUES ('Leitor Saida', '192.168.0.130', ?, 'exit', 1)",
    [turnstileId],
  );
  store.updateSettings({ antipassback_minutes: '10', turnstile_free_side: 'exit' });

  // Entrada de m1 -> permitida
  const entryRes = await service.handleFaceIdentified(m1.controlid_user_id);
  assert.equal(entryRes.allowed, true);
  assert.equal(service.getCurrentOccupancy().count, 1);

  // Saida imediata pelo leitor de saida NAO deve ser bloqueada pelo antipassback, retorna 'Até logo' e remove m1 da lotacao
  const exitRes = await service.handleFaceIdentified(m1.controlid_user_id, { readerIp: '192.168.0.130' });
  assert.equal(exitRes.allowed, true);
  assert.equal(exitRes.message, 'Até logo');
  assert.equal(service.getCurrentOccupancy().count, 0);

  // Entrada recente de m3 conta na lotacao; log antigo (> 90 min) para m2 nao conta com free_side='exit'
  await service.handleFaceIdentified(m3.controlid_user_id);
  store.run(
    `INSERT INTO access_logs (controlid_user_id, member_id, member_name, event_code, event_label, occurred_at)
     VALUES (?, ?, ?, 7, 'Acesso liberado', datetime('now', 'localtime', '-120 minutes'))`,
    [m2.controlid_user_id, m2.id, m2.name],
  );
  const occ = service.getCurrentOccupancy();
  assert.equal(occ.count, 1);
  assert.deepEqual(occ.members.map((m) => m.id), [m3.id]);
});

test('P0-2: saida via FaceID sempre libera rosto cadastrado (mesmo vencido/bloqueado/convenio), bloqueia vinculo invalido e nunca sobrescreve TV /catraca', async () => {
  const { store, controlId, service } = await createTestEnv();
  const mensal = service.listPlans().find((p) => p.name === 'Mensal');

  const activeMember = await service.createMember({ name: 'Alice Entrada', document: nextCpf(), plan_id: mensal.id });
  await service.recordPayment({ member_id: activeMember.id, plan_id: mensal.id, amount_cents: mensal.price_cents });

  const overdueMember = await service.createMember({ name: 'Bruno Vencido', document: nextCpf(), plan_id: mensal.id });
  store.run("UPDATE members SET status = 'active', valid_until = '2020-01-01' WHERE id = ?", [overdueMember.id]);

  const blockedMember = await service.createMember({ name: 'Carla Bloqueada', document: nextCpf(), plan_id: mensal.id });
  store.run("UPDATE members SET status = 'blocked' WHERE id = ?", [blockedMember.id]);

  const partnerMember = await service.createMember({
    name: 'Diego Wellhub',
    document: nextCpf(),
    partner_provider: 'wellhub',
    wellhub_id: 'WH-EXIT-99',
  });
  store.updateSettings({ wellhub_enabled: 'true', wellhub_require_checkin: 'true' });

  const primary = store.get('SELECT id FROM turnstiles ORDER BY id ASC LIMIT 1');
  const turnstileId = primary
    ? primary.id
    : store.run(
        "INSERT INTO turnstiles (name, driver, ip, port, default_direction, free_side, active) VALUES ('Principal', 'toletus', '192.168.0.200', 7878, 'entry', 'none', 1)",
      ).lastInsertRowid;
  store.run(
    "INSERT INTO readers (name, ip, turnstile_id, direction, active) VALUES ('Leitor Saida', '192.168.0.131', ?, 'exit', 1)",
    [turnstileId],
  );

  // Entrada de Alice publica na TV /catraca
  const entry = await service.handleFaceIdentified(activeMember.controlid_user_id);
  assert.equal(entry.allowed, true);
  assert.equal(entry.message, 'Bem vindo');
  assert.equal(service.getTurnstileDisplay()?.firstName, 'Alice');

  // Saida de vencido, bloqueado e Wellhub sem check-in sao sempre liberadas com 'Até logo' e NAO sobrescrevem TV
  for (const m of [overdueMember, blockedMember, partnerMember]) {
    const res = await service.handleFaceIdentified(m.controlid_user_id, { readerIp: '192.168.0.131' });
    assert.equal(res.allowed, true, `Saida deve liberar ${m.name}`);
    assert.equal(res.message, 'Até logo');
    assert.equal(service.getTurnstileDisplay()?.firstName, 'Alice', 'Saida nao pode sobrescrever TV /catraca');
  }

  // releaseTurnstile('exit') tambem NAO sobrescreve TV /catraca, mas emite access_log para recepcao/edge
  let manualExitLogEvent = null;
  const unsubManualExit = service.onAccessLog((evt) => { manualExitLogEvent = evt; });
  try {
    await service.releaseTurnstile('exit');
  } finally {
    unsubManualExit();
  }
  assert.equal(service.getTurnstileDisplay()?.firstName, 'Alice');
  assert.ok(manualExitLogEvent?.latest, 'releaseTurnstile(exit) deve emitir access_log');
  assert.match(String(manualExitLogEvent.latest.event_label || ''), /Saída/i);

  // publishTurnstileDisplay com direction='exit' tambem ignora TV
  service.publishTurnstileDisplay('allowed', { member: overdueMember, direction: 'exit' });
  assert.equal(service.getTurnstileDisplay()?.firstName, 'Alice');

  // Seguranca de vinculo facial continua valendo na saida (modo nao-mock com divergencia)
  store.updateSettings({ controlid_mock_mode: 'false' });
  const exitReader = store.get("SELECT * FROM readers WHERE ip = '192.168.0.131'");
  controlId.forDevice(exitReader).getDeviceUser = async () => ({
    id: overdueMember.controlid_user_id,
    name: 'Outra Pessoa Totalmente Diferente',
    registration: '00000000000',
  });
  const mismatch = await service.handleFaceIdentified(overdueMember.controlid_user_id, { readerIp: '192.168.0.131' });
  assert.equal(mismatch.allowed, false);
  assert.match(mismatch.message, /Vínculo facial não confirmado/);
  assert.equal(service.getTurnstileDisplay()?.firstName, 'Alice', 'Negacao na saida tambem nao sobrescreve TV');
});

test('getCurrentOccupancy zera a partir de 00:00 (ignora acessos de ontem mesmo em free_side=exit) e ignora saída isolada', async () => {
  const { store, service } = await createTestEnv();
  const mensal = service.listPlans().find((p) => p.name === 'Mensal');
  const m1 = await service.createMember({ name: 'Ontem Noite', document: nextCpf(), plan_id: mensal.id });
  const m2 = await service.createMember({ name: 'Saiu Hoje', document: nextCpf(), plan_id: mensal.id });

  const yesterday = store.get("SELECT date('now', 'localtime', '-1 day') AS d").d;
  const today = store.get("SELECT date('now', 'localtime') AS d").d;

  // Acesso de ontem (ex: 23:55) nao pode contar hoje
  store.run(
    `INSERT INTO access_logs (controlid_user_id, member_id, member_name, event_code, event_label, occurred_at)
     VALUES (?, ?, ?, 7, 'Entrada autorizada (FaceID)', ?)`,
    [m1.controlid_user_id, m1.id, m1.name, `${yesterday} 23:55:00`],
  );
  // Mesmo formato ISO e em modo free_side=exit nao pode vazar entre dias
  store.updateSettings({ turnstile_free_side: 'exit' });
  assert.equal(service.getCurrentOccupancy().count, 0);

  // Modo padrao: saida isolada de hoje tambem nao conta como dentro da academia
  store.updateSettings({ turnstile_free_side: 'none' });
  store.run(
    `INSERT INTO access_logs (controlid_user_id, member_id, member_name, event_code, event_label, occurred_at)
     VALUES (?, ?, ?, 7, 'Saída autorizada (FaceID)', ?)`,
    [m2.controlid_user_id, m2.id, m2.name, `${today} 00:00:00`],
  );
  assert.equal(service.getCurrentOccupancy().count, 0);

  // Entrada de m1 hoje (sempre anterior ao markMemberExited agora) retorna enteredAt e markMemberExited zera lotacao
  const entryTs = store.get(
    "SELECT CASE WHEN time('now', 'localtime') > '00:02:00' THEN datetime('now', 'localtime', '-1 minute') ELSE date('now', 'localtime') || ' 00:00:01' END AS ts",
  ).ts;
  store.run(
    `INSERT INTO access_logs (controlid_user_id, member_id, member_name, event_code, event_label, occurred_at)
     VALUES (?, ?, ?, 7, 'Entrada autorizada (FaceID)', ?)`,
    [m1.controlid_user_id, m1.id, m1.name, entryTs],
  );
  const occIn = service.getCurrentOccupancy();
  assert.equal(occIn.count, 1);
  assert.equal(occIn.members[0].enteredAt, entryTs);

  const exited = service.markMemberExited(m1.id);
  assert.equal(exited.ok, true);
  assert.equal(exited.occupancy.count, 0);
});

test('plan allowed_start_time/allowed_end_time and weekly_limit are enforced in getAccessDenial', async () => {
  const { store, service } = await createTestEnv();

  const hhmm = store.get("SELECT strftime('%H:%M', 'now', 'localtime') AS hhmm").hhmm;
  const [curH, curM] = hhmm.split(':').map(Number);
  const pad = (n) => String(n).padStart(2, '0');
  const outsideStart = `${pad((curH + 2) % 24)}:${pad(curM)}`;
  const outsideEnd = `${pad((curH + 3) % 24)}:${pad(curM)}`;

  const restrictedPlan = service.createPlan({
    name: 'Horário Restrito',
    duration_days: 30,
    price_cents: 8000,
    allowed_start_time: outsideStart,
    allowed_end_time: outsideEnd,
    weekly_limit: 2,
  });

  const member = await service.createMember({ name: 'Carla Dias', document: nextCpf(), plan_id: restrictedPlan.id });
  await service.recordPayment({ member_id: member.id, plan_id: restrictedPlan.id, amount_cents: restrictedPlan.price_cents });

  const reloaded = service.getMember(member.id);
  assert.match(service.getAccessDenial(reloaded), /Fora do horário permitido/i);

  // Update plan window to cover current time, keep weekly_limit = 2
  const windowStart = `${pad((curH + 23) % 24)}:00`;
  const windowEnd = `${pad((curH + 1) % 24)}:59`;
  service.updatePlan(restrictedPlan.id, {
    name: 'Horário Restrito',
    duration_days: 30,
    price_cents: 8000,
    allowed_start_time: windowStart,
    allowed_end_time: windowEnd,
    weekly_limit: 2,
  });
  assert.equal(service.getAccessDenial(reloaded), null);

  // Insert 2 FaceID visits on earlier days this week (or today - 1 / today - 2 within same week)
  const today = fitnessToday();
  const baseDate = new Date(`${today}T12:00:00Z`);
  const dayOfWeek = (baseDate.getUTCDay() + 6) % 7; // 0=Mon..6=Sun
  if (dayOfWeek >= 2) {
    const d1 = new Date(baseDate.getTime() - 86400000).toISOString().slice(0, 10);
    const d2 = new Date(baseDate.getTime() - 2 * 86400000).toISOString().slice(0, 10);
    store.run(
      `INSERT INTO access_logs (member_id, member_name, event_code, event_label, occurred_at) VALUES (?, ?, 7, 'Acesso autorizado (FaceID)', ?)`,
      [member.id, member.name, `${d1} 10:00:00`],
    );
    store.run(
      `INSERT INTO access_logs (member_id, member_name, event_code, event_label, occurred_at) VALUES (?, ?, 7, 'Acesso autorizado (FaceID)', ?)`,
      [member.id, member.name, `${d2} 10:00:00`],
    );
    assert.match(service.getAccessDenial(reloaded), /Limite semanal/i);
  } else {
    // Early in the week (Mon/Tue): lower weekly_limit to 1 and log a visit today to confirm same-day re-entry is allowed,
    // or log a visit on Monday when today is Tuesday to confirm denial.
    service.updatePlan(restrictedPlan.id, {
      name: 'Horário Restrito',
      duration_days: 30,
      price_cents: 8000,
      allowed_start_time: windowStart,
      allowed_end_time: windowEnd,
      weekly_limit: 1,
    });
    const otherDay = dayOfWeek === 1
      ? new Date(baseDate.getTime() - 86400000).toISOString().slice(0, 10)
      : today;
    store.run(
      `INSERT INTO access_logs (member_id, member_name, event_code, event_label, occurred_at) VALUES (?, ?, 7, 'Acesso autorizado (FaceID)', ?)`,
      [member.id, member.name, `${otherDay} 10:00:00`],
    );
    if (otherDay !== today) {
      assert.match(service.getAccessDenial(reloaded), /Limite semanal/i);
    } else {
      assert.equal(service.getAccessDenial(reloaded), null);
    }
  }
});

test('freezeMember allows 7/14/30/60/90 days up to 2x per month, blocks access while frozen and extends valid_until on unfreeze', async () => {
  const { store, service } = await createTestEnv();
  const mensal = service.listPlans().find((p) => p.name === 'Mensal');

  const member = await service.createMember({ name: 'Diego Souza', document: nextCpf(), plan_id: mensal.id });
  await service.recordPayment({ member_id: member.id, plan_id: mensal.id, amount_cents: mensal.price_cents });
  const beforeValid = service.getMember(member.id).valid_until;

  // Períodos fora de 7, 14, 30, 60, 90 ou indeterminado são rejeitados
  await assert.rejects(
    service.freezeMember(member.id, { days: 10, reason: 'Invalido' }),
    /7, 14, 30, 60, 90 dias ou indeterminado/,
  );
  await assert.rejects(
    service.freezeMember(member.id, { days: 500, reason: 'Invalido' }),
    /7, 14, 30, 60, 90 dias ou indeterminado/,
  );

  // 1º trancamento no mês: 7 dias
  const frozen = await service.freezeMember(member.id, { days: 7, reason: 'Viagem' });
  assert.ok(frozen.member.frozen_until);
  assert.equal(frozen.member.frozen_reason, 'Viagem');
  assert.match(service.getAccessDenial(frozen.member), /trancada/i);

  // Simulate freeze started 5 days ago
  const fiveDaysAgo = store.get("SELECT date('now', 'localtime', '-5 days') AS d").d;
  store.run(`UPDATE members SET updated_at = ? WHERE id = ?`, [`${fiveDaysAgo} 10:00:00`, member.id]);

  const unfrozen = await service.unfreezeMember(member.id);
  assert.equal(unfrozen.member.frozen_until, null);
  assert.equal(unfrozen.member.frozen_reason, null);
  assert.ok(unfrozen.extendedDays >= 5);
  assert.ok(unfrozen.member.valid_until > beforeValid);
  const enrollment = service.getPlanEnrollment(member.id);
  assert.equal(enrollment.ends_on, unfrozen.member.valid_until);
  assert.equal(service.getAccessDenial(unfrozen.member), null);

  // 2º trancamento no mesmo mês é permitido (ex: indeterminado)
  const secondFreeze = await service.freezeMember(member.id, { days: null, reason: 'Indeterminado no mês' });
  assert.equal(secondFreeze.member.frozen_until, '9999-12-31');
  await service.unfreezeMember(member.id);

  // 3º trancamento no mesmo mês deve ser bloqueado (limite 2x/mês)
  await assert.rejects(
    service.freezeMember(member.id, { days: 30, reason: 'Terceiro no mês' }),
    /limite de 2 trancamentos neste mês/i,
  );

  // Em outro mês volta a permitir (ex: 90 dias)
  store.run(`UPDATE member_freezes SET started_at = '2020-01-01' WHERE member_id = ?`, [member.id]);
  const freeze90 = await service.freezeMember(member.id, { days: 90, reason: 'Licença longa' });
  assert.ok(freeze90.member.frozen_until);
});

test('createVisitor allows day-use access until visitor_expires_at and signMemberContract records PAR-Q/contract', async () => {
  const { store, service } = await createTestEnv();
  const today = store.get("SELECT date('now', 'localtime') AS today").today;

  const { visitor } = await service.createVisitor({ name: 'Visitante Teste', phone: '11988887777', valid_until: today });
  assert.equal(visitor.is_visitor, 1);
  assert.equal(visitor.visitor_expires_at, today);
  assert.equal(service.getAccessDenial(visitor), null);

  // Expire visitor
  const yesterday = store.get("SELECT date('now', 'localtime', '-1 day') AS d").d;
  store.run('UPDATE members SET visitor_expires_at = ? WHERE id = ?', [yesterday, visitor.id]);
  const expiredVisitor = service.getMember(visitor.id);
  assert.match(service.getAccessDenial(expiredVisitor), /visitante expirado/i);

  // PAR-Q & Contract
  const signed = service.signMemberContract(visitor.id, { signature: 'Visitante Teste' });
  assert.ok(signed.parq_signed_at);
  assert.ok(signed.contract_signed_at);
  assert.equal(signed.contract_signature, 'Visitante Teste');
});

test('syncAllReaders iterates active readers and publishTurnstileDisplay includes occupancy and isBirthday', async () => {
  const { store, controlId, service } = await createTestEnv();
  const mensal = service.listPlans().find((p) => p.name === 'Mensal');
  const today = fitnessToday();
  const birthDate = `1995-${today.slice(5, 10)}`;

  const member = await service.createMember({
    name: 'Elena Costa',
    document: nextCpf(),
    plan_id: mensal.id,
    birth_date: birthDate,
  });
  await service.recordPayment({ member_id: member.id, plan_id: mensal.id, amount_cents: mensal.price_cents });
  store.run('UPDATE members SET face_registered = 1 WHERE id = ?', [member.id]);

  // Add a second active reader and an inactive reader
  store.run(
    `INSERT INTO readers (name, brand, ip, port, active) VALUES ('Leitor Saida', 'controlid', '192.168.1.99', 80, 1)`,
  );
  store.run(
    `INSERT INTO readers (name, brand, ip, port, active) VALUES ('Leitor Inativo', 'controlid', '192.168.1.100', 80, 0)`,
  );

  const syncedIps = [];
  const origForDevice = controlId.forDevice.bind(controlId);
  controlId.forDevice = (reader) => {
    const client = origForDevice(reader);
    client.syncMember = async (m, allowed) => {
      syncedIps.push({ ip: reader.ip, memberId: m.id, allowed });
      return { controlIdUserId: m.controlid_user_id, allowed, mock: true };
    };
    return client;
  };

  const syncRes = await service.syncAllReaders();
  assert.equal(syncRes.readers.length, 2);
  assert.equal(syncRes.totalSynced, 2);
  assert.equal(syncRes.totalErrors, 0);
  assert.equal(syncedIps.length, 2);

  // Turnstile display with occupancy & isBirthday
  store.updateSettings({ max_capacity: '50' });
  const wId = store.run("INSERT INTO workouts (member_id, title, goal, active) VALUES (?, 'Treino A — Glúteos', 'Hipertrofia', 1)", [member.id]).lastInsertRowid;
  store.run("INSERT INTO workout_exercises (workout_id, exercise_key, exercise_name, sets, reps) VALUES (?, 'agachamento', 'Agachamento', 4, '12')", [wId]);

  service.publishTurnstileDisplay('allowed', { member: service.getMember(member.id), occupancy: 12 });
  const display = service.getTurnstileDisplay();
  assert.equal(display.outcome, 'allowed');
  assert.equal(display.firstName, 'Elena');
  assert.equal(display.occupancy, 12);
  assert.equal(display.isBirthday, true);

  const kiosk = service.getTurnstileKioskDisplay();
  assert.equal(kiosk.fullName, 'Elena Costa');
  assert.equal(kiosk.planName, 'Mensal');
  assert.ok(typeof kiosk.daysRemaining === 'number');
  assert.equal(kiosk.workoutSummary?.title, 'Treino A — Glúteos');
  assert.equal(kiosk.workoutSummary?.exerciseCount, 1);
});
