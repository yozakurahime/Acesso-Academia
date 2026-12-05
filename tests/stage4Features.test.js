import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseStore } from '../src/db.js';
import { GymService } from '../src/services/gymService.js';
import { StudentPortalService } from '../src/services/studentPortalService.js';
import { AccessService } from '../src/services/accessService.js';

let cpfSeq = 200000001;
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

test('Stage4: historico de cargas, recorde pessoal (PR) e solicitações de troca de treino', async () => {
  const store = await DatabaseStore.create();
  const gym = new GymService(store);
  const access = new AccessService(store);
  const portal = new StudentPortalService(store, gym);

  const member = await access.createMember({ name: 'Aluno Cargas', document: '52998224725' });
  const workout = gym.createWorkout({
    member_id: member.id,
    title: 'Treino A',
    exercises: [
      { exercise_key: 'supino_reto', exercise_name: 'Supino Reto', sets: 4, reps: '10', rest_seconds: 60 },
    ],
  });
  const exId = workout.exercises[0].id;

  const r1 = portal.updateExerciseLoad(member.id, exId, '40 kg');
  assert.equal(r1.weight_kg, 40);
  assert.equal(r1.isNewRecord, true);
  assert.equal(r1.personalRecordKg, 40);

  const r2 = portal.updateExerciseLoad(member.id, exId, '38 kg');
  assert.equal(r2.isNewRecord, false);
  assert.equal(r2.personalRecordKg, 40);

  const r3 = portal.updateExerciseLoad(member.id, exId, '45,5 kg');
  assert.equal(r3.weight_kg, 45.5);
  assert.equal(r3.isNewRecord, true);
  assert.equal(r3.personalRecordKg, 45.5);

  const hist = portal.getExerciseLoadHistory(member.id, exId);
  assert.equal(hist.personal_record_kg, 45.5);
  assert.equal(hist.history.length, 3);

  const loadsForProf = gym.listMemberExerciseLoads(member.id);
  assert.equal(loadsForProf.length, 1);
  assert.equal(loadsForProf[0].best_kg, 45.5);
  assert.equal(loadsForProf[0].updates_count, 3);

  const req = portal.createWorkoutRequest(member.id, { workout_id: workout.id, reason: 'aumentar_carga', notes: 'Quero progredir' });
  assert.equal(req.status, 'pending');
  assert.throws(() => portal.createWorkoutRequest(member.id, { workout_id: workout.id, reason: 'trocar_ficha' }), /solicitação recente/);

  const pending = gym.listWorkoutRequests({ status: 'pending' });
  assert.equal(pending.length, 1);
  const resolved = gym.resolveWorkoutRequest(req.id, { resolvedBy: 'Prof', notes: 'Atualizado!' });
  assert.equal(resolved.status, 'resolved');
});

test('Stage4: indicacao de amigo converte no pagamento, clonar treino e PAR-Q sinaliza risco', async () => {
  const store = await DatabaseStore.create();
  store.updateSettings({ controlid_mock_mode: 'true' });
  const gym = new GymService(store);
  const access = new AccessService(store);
  const portal = new StudentPortalService(store, gym);

  const referrer = await access.createMember({ name: 'Ana Indicadora', document: nextCpf() });
  const refSummary = portal.getReferralSummary(referrer.id);
  assert.ok(refSummary.code.startsWith('OXI'));

  const referred = await access.createMember({ name: 'Beto Indicado', document: nextCpf() });
  store.run(
    `INSERT INTO member_referrals (referrer_member_id, referred_member_id, referral_code, referred_name, status)
     VALUES (?, ?, ?, ?, 'pending')`,
    [referrer.id, referred.id, refSummary.code, referred.name],
  );

  const plan = access.listPlans().find((p) => p.price_cents > 0);
  await access.recordPayment({
    member_id: referred.id,
    plan_id: plan.id,
    amount_cents: plan.price_cents,
    method: 'pix',
  }, { requireOpenCash: false });

  const updatedRef = portal.getReferralSummary(referrer.id);
  assert.equal(updatedRef.totalCount, 1);
  assert.equal(updatedRef.convertedCount, 1);

  // PAR-Q com resposta positiva sinaliza risco para o professor
  const signed = access.signMemberContract(referred.id, {
    signature: 'Beto Indicado',
    parq_answers: { dor_peito: false, articulacao: true },
  });
  assert.equal(signed.parq_risk_flag, 1);

  // Clonar treino de Ana para Beto
  const srcWorkout = gym.createWorkout({
    member_id: referrer.id,
    title: 'Treino Base A',
    exercises: [{ exercise_key: 'agachamento_livre', exercise_name: 'Agachamento Livre', sets: 4, reps: '8-10', load_kg: '80kg' }],
  });
  const cloned = gym.cloneWorkoutToMember(referred.id, srcWorkout.id);
  assert.equal(cloned.title, 'Treino Base A');
  assert.equal(cloned.exercises[0].load_kg, null);

  // Avaliacao fisica completa calcula IMC, massa gorda e massa magra automaticamente
  const assessment = gym.createAssessment(referred.id, {
    weight_kg: 80,
    height_cm: 180,
    body_fat_pct: 20,
    waist_cm: 85,
    abdomen_cm: 88,
    arm_right_cm: 36,
    arm_left_cm: 35.5,
    calf_cm: 38,
  });
  assert.equal(assessment.bmi, 24.7);
  assert.equal(assessment.fat_mass_kg, 16);
  assert.equal(assessment.lean_mass_kg, 64);
  assert.equal(assessment.abdomen_cm, 88);
  assert.equal(assessment.arm_right_cm, 36);
});

test('Stage4: mapa de calor de picos, ocupacao ao vivo e segmentos de reativacao respeitam opt-out', async () => {
  const store = await DatabaseStore.create();
  const gym = new GymService(store);
  const access = new AccessService(store);
  const portal = new StudentPortalService(store, gym);

  const m1 = await access.createMember({ name: 'Ausente Elegivel', document: nextCpf(), phone: '62999991111' });
  const m2 = await access.createMember({ name: 'Ausente OptOut', document: nextCpf(), phone: '62999992222' });
  const plan = access.listPlans().find((p) => p.price_cents > 0);
  const today = store.get("SELECT date('now', 'localtime') AS t").t;
  await access.savePlanEnrollment(m1.id, { plan_id: plan.id, starts_on: today });
  await access.savePlanEnrollment(m2.id, { plan_id: plan.id, starts_on: today });
  store.run('UPDATE members SET whatsapp_opt_out = 1 WHERE id = ?', [m2.id]);

  // Inserir acessos antigos (>14 dias) para marcar ambos como ausentes e alimentar o heatmap
  store.run(
    "INSERT INTO access_logs (member_id, member_name, event_code, event_label, occurred_at) VALUES (?, ?, 7, 'Acesso autorizado (FaceID)', datetime('now', 'localtime', '-16 days'))",
    [m1.id, m1.name],
  );
  store.run(
    "INSERT INTO access_logs (member_id, member_name, event_code, event_label, occurred_at) VALUES (?, ?, 7, 'Acesso autorizado (FaceID)', datetime('now', 'localtime', '-16 days'))",
    [m2.id, m2.name],
  );

  const heatmap = access.getPeakHoursHeatmap({ days: 30 });
  assert.equal(heatmap.hours[0], 6);
  assert.equal(heatmap.hours[heatmap.hours.length - 1], 22);
  assert.equal(heatmap.matrix.length, 7);

  const segments = access.getReactivationSegments({ refToday: today });
  assert.ok(segments.absent_10d.some((x) => x.id === m1.id));
  assert.equal(segments.absent_10d.some((x) => x.id === m2.id), false);

  const live = portal.getLiveOccupancySnapshot();
  assert.ok(['tranquila', 'moderada', 'cheia'].includes(live.level));
  assert.equal(live.hourlyBars.length, 17);
});
