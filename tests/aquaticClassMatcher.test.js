import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseStore } from '../src/db.js';
import { ControlIdClient } from '../src/services/controlIdClient.js';
import { ToletusClient } from '../src/services/toletusClient.js';
import { AccessService } from '../src/services/accessService.js';
import { GymService } from '../src/services/gymService.js';
import {
  parseClassSchedule,
  autoEnrollTotalpassAquaticClass,
} from '../src/services/aquaticClassMatcher.js';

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

async function createEnv() {
  const store = await DatabaseStore.create(null);
  store.updateSettings({ controlid_mock_mode: 'true', tolerance_days: '3' });
  const controlId = new ControlIdClient(() => store.getSettings());
  const toletus = new ToletusClient(() => store.getSettings());
  const accessService = new AccessService(store, controlId, toletus);
  const gymService = new GymService(store);
  return { store, accessService, gymService };
}

test('parseClassSchedule interpreta dias da semana, intervalos e horários corretamente', () => {
  assert.deepEqual(parseClassSchedule('Seg/Qua/Sex 17:00'), {
    days: [1, 3, 5],
    startMinutes: 17 * 60,
  });
  assert.deepEqual(parseClassSchedule('Ter/Qui 09:45'), {
    days: [2, 4],
    startMinutes: 9 * 60 + 45,
  });
  assert.deepEqual(parseClassSchedule('Seg a Sex 06:00'), {
    days: [1, 2, 3, 4, 5],
    startMinutes: 6 * 60,
  });
  assert.deepEqual(parseClassSchedule('Seg a Sáb'), {
    days: [1, 2, 3, 4, 5, 6],
    startMinutes: null,
  });
});

test('modalidade com 1 único horário enturma aluno automaticamente no cadastro e na matrícula', async () => {
  const { store, accessService, gymService } = await createEnv();

  // Modalidade 1: capacidade limitada (ex: Natação Adulto)
  const modSingleLimited = gymService.createModality({
    name: 'Natação Adulto Teste',
    description: 'Turma única',
  });
  const classSingleLimited = gymService.createClass({
    modality_id: modSingleLimited.id,
    name: 'Natação Adulto Seg/Qua/Sex 20:00',
    schedule: 'Seg/Qua/Sex 20:00',
    capacity: 6,
  });

  // Modalidade 2: capacidade ilimitada (capacity = 0, ex: Musculação)
  const modSingleUnlimited = gymService.createModality({
    name: 'Musculação Teste',
    description: 'Ilimitada',
  });
  const classSingleUnlimited = gymService.createClass({
    modality_id: modSingleUnlimited.id,
    name: 'Musculação Seg a Sáb',
    schedule: 'Seg a Sáb',
    capacity: 0,
  });

  // Modalidade 3: múltiplos horários (NÃO deve enturmar automaticamente)
  const modMulti = gymService.createModality({
    name: 'Hidroginástica Teste',
    description: 'Vários horários',
  });
  gymService.createClass({
    modality_id: modMulti.id,
    name: 'Hidro 08:00',
    schedule: 'Seg/Qua/Sex 08:00',
    capacity: 15,
  });
  gymService.createClass({
    modality_id: modMulti.id,
    name: 'Hidro 17:00',
    schedule: 'Seg/Qua/Sex 17:00',
    capacity: 15,
  });

  // 1) createMember com modalidade de 1 horário (capacidade limitada) sem class_id
  const m1 = await accessService.createMember({
    name: 'Aluno Horario Unico Limitado',
    document: nextCpf(),
    modality_id: modSingleLimited.id,
  });
  const m1Classes = store.all('SELECT class_id FROM class_enrollments WHERE member_id = ?', [m1.id]);
  assert.deepEqual(m1Classes.map((r) => r.class_id), [classSingleLimited.id]);

  // 2) createMember com modalidade de 1 horário (capacity = 0 ilimitada) sem class_id
  const m2 = await accessService.createMember({
    name: 'Aluno Horario Unico Ilimitado',
    document: nextCpf(),
    modality_id: modSingleUnlimited.id,
  });
  const m2Classes = store.all('SELECT class_id FROM class_enrollments WHERE member_id = ?', [m2.id]);
  assert.deepEqual(m2Classes.map((r) => r.class_id), [classSingleUnlimited.id]);

  // 3) saveEnrollment sem class_id em modalidade de 1 horário
  const m3 = await accessService.createMember({
    name: 'Aluno Matricula Posterior',
    document: nextCpf(),
  });
  gymService.saveEnrollment(m3.id, {
    modality_id: modSingleLimited.id,
  });
  const m3Classes = store.all('SELECT class_id FROM class_enrollments WHERE member_id = ?', [m3.id]);
  assert.deepEqual(m3Classes.map((r) => r.class_id), [classSingleLimited.id]);

  // 4) createMember em modalidade com 2+ horários sem class_id NÃO enturma
  const m4 = await accessService.createMember({
    name: 'Aluno Varios Horarios',
    document: nextCpf(),
    modality_id: modMulti.id,
  });
  const m4Classes = store.all('SELECT class_id FROM class_enrollments WHERE member_id = ?', [m4.id]);
  assert.equal(m4Classes.length, 0);

  store.close();
});

test('TotalPass check-in aquático vincula automaticamente na turma fixa por dia/horário, protege musculação e permite acima da lotação', async () => {
  const { store, accessService, gymService } = await createEnv();

  const ensureMod = (name) => store.get('SELECT * FROM modalities WHERE LOWER(name) = LOWER(?)', [name])
    || gymService.createModality({ name, description: '' });
  const modMusc = ensureMod('Musculação');
  const modHidro = ensureMod('Hidroginástica');
  const modNatAdulto = ensureMod('Natação Adulto');
  const modNatBaby = ensureMod('Natação Baby');

  const clsHidro17 = gymService.createClass({
    modality_id: modHidro.id,
    name: 'Hidroginástica Seg/Qua/Sex 17:00',
    schedule: 'Seg/Qua/Sex 17:00',
    capacity: 1,
  });
  const clsNat20 = gymService.createClass({
    modality_id: modNatAdulto.id,
    name: 'Natação Adulto Seg/Qua/Sex 20:00',
    schedule: 'Seg/Qua/Sex 20:00',
    capacity: 6,
  });
  gymService.createClass({
    modality_id: modNatBaby.id,
    name: 'Natação Baby Ter/Qui 16:00',
    schedule: 'Ter/Qui 16:00',
    capacity: 5,
  });

  // Segunda-feira 2026-12-07
  const monday = '2026-12-07';

  // Aluno 1: TotalPass faz check-in Aquáticas na segunda às 16:40 -> deve entrar na Hidro 17:00
  const mHidro = await accessService.createMember({
    name: 'Maria TotalPass Hidro',
    document: nextCpf(),
    plan_name: 'TotalPass',
    partner_provider: 'totalpass',
  });
  const res1 = autoEnrollTotalpassAquaticClass(store, {
    memberId: mHidro.id,
    modalityText: 'Aquáticas',
    timeText: '16:40',
    checkinDate: monday,
  });
  assert.equal(res1.enrolled, true);
  assert.equal(res1.classId, clsHidro17.id);
  assert.equal(res1.overCapacity, false);

  // Aluno 1 faz novo check-in às 19:50 no outro dia -> já tem turma aquática, mantém sem duplicar nem trocar
  const res1Again = autoEnrollTotalpassAquaticClass(store, {
    memberId: mHidro.id,
    modalityText: 'Aquáticas',
    timeText: '19:50',
    checkinDate: monday,
  });
  assert.equal(res1Again.enrolled, false);
  assert.equal(res1Again.alreadyEnrolled, true);
  assert.equal(res1Again.classId, clsHidro17.id);
  const mHidroEnrollments = store.all('SELECT class_id FROM class_enrollments WHERE member_id = ?', [mHidro.id]);
  assert.equal(mHidroEnrollments.length, 1);

  // Aluno 2: TotalPass faz check-in Aquáticas na segunda às 16:50 na Hidro 17:00 (capacity=1, já lotada!) -> entra com overCapacity=true
  const mHidroFull = await accessService.createMember({
    name: 'Carlos TotalPass Lotado',
    document: nextCpf(),
    plan_name: 'TotalPass',
    partner_provider: 'totalpass',
  });
  const res2 = autoEnrollTotalpassAquaticClass(store, {
    memberId: mHidroFull.id,
    modalityText: 'Hidroginástica / Natação',
    timeText: '16:50',
    checkinDate: monday,
  });
  assert.equal(res2.enrolled, true);
  assert.equal(res2.classId, clsHidro17.id);
  assert.equal(res2.overCapacity, true);

  // Aluno 3: TotalPass faz check-in Aquáticas às 19:45 na segunda -> deve entrar na Natação Adulto 20:00
  const mNat = await accessService.createMember({
    name: 'Joao TotalPass Natacao',
    document: nextCpf(),
    plan_name: 'TotalPass',
    partner_provider: 'totalpass',
  });
  const res3 = autoEnrollTotalpassAquaticClass(store, {
    memberId: mNat.id,
    modalityText: 'Aquáticas',
    timeText: '19:45',
    checkinDate: monday,
  });
  assert.equal(res3.enrolled, true);
  assert.equal(res3.classId, clsNat20.id);

  // Aluno 4: TotalPass faz check-in de Musculação às 16:45 -> NÃO deve ser jogado na piscina
  const mMusc = await accessService.createMember({
    name: 'Pedro TotalPass Musculacao',
    document: nextCpf(),
    plan_name: 'TotalPass',
    partner_provider: 'totalpass',
    modality_id: modMusc.id,
  });
  const res4 = autoEnrollTotalpassAquaticClass(store, {
    memberId: mMusc.id,
    modalityText: 'Musculação',
    timeText: '16:45',
    checkinDate: monday,
  });
  assert.equal(res4.enrolled, false);
  assert.equal(res4.reason, 'non_aquatic_modality');
  const mMuscEnrollments = store.all('SELECT class_id FROM class_enrollments WHERE member_id = ?', [mMusc.id]);
  assert.equal(mMuscEnrollments.length, 0);

  // Aluno 5: Sem texto de modalidade e perfil Musculação -> NÃO entra na piscina
  const res5 = autoEnrollTotalpassAquaticClass(store, {
    memberId: mMusc.id,
    modalityText: '',
    timeText: '16:45',
    checkinDate: monday,
  });
  assert.equal(res5.enrolled, false);
  assert.equal(res5.reason, 'not_aquatic');

  // Aluno 6: Sem texto de modalidade mas perfil já é Hidroginástica -> entra na Hidro 17:00
  const mPerfilHidro = await accessService.createMember({
    name: 'Ana Perfil Hidro',
    document: nextCpf(),
    plan_name: 'TotalPass',
    partner_provider: 'totalpass',
  });
  store.run('INSERT OR IGNORE INTO member_modalities (member_id, modality_id) VALUES (?, ?)', [mPerfilHidro.id, modHidro.id]);
  const res6 = autoEnrollTotalpassAquaticClass(store, {
    memberId: mPerfilHidro.id,
    modalityText: '',
    timeText: '16:45',
    checkinDate: monday,
  });
  assert.equal(res6.enrolled, true);
  assert.equal(res6.classId, clsHidro17.id);

  // Integração via syncWellhubExtensionCheckins com provider='totalpass' (usando turma diária Seg a Dom 19:50 para funcionar em qualquer dia da semana)
  const clsNatDiaria = gymService.createClass({
    modality_id: modNatAdulto.id,
    name: 'Natação Adulto Seg a Dom 11:00',
    schedule: 'Seg a Dom 11:00',
    capacity: 6,
  });
  const mSync = await accessService.createMember({
    name: 'Fernanda TotalPass Sync',
    document: nextCpf(),
    plan_name: 'TotalPass',
    partner_provider: 'totalpass',
  });
  const syncResult = await accessService.syncWellhubExtensionCheckins(
    [{
      name: 'Fernanda TotalPass Sync',
      cpf: mSync.document,
      modality: 'Aquáticas',
      time_text: '10:45',
    }],
    'totalpass',
  );
  assert.equal(syncResult.matched.length, 1);
  assert.equal(syncResult.matched[0].aquatic_enrollment?.enrolled, true);
  assert.equal(syncResult.matched[0].aquatic_enrollment?.classId, clsNatDiaria.id);

  store.close();
});
