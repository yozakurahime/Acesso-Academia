import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { DatabaseStore } from '../src/db.js';
import { GymService } from '../src/services/gymService.js';
import { AccessService } from '../src/services/accessService.js';
import { AuthService } from '../src/services/authService.js';
import { StudentPortalService } from '../src/services/studentPortalService.js';
import { createApiRouter } from '../src/routes/api.js';
import { consecutiveDaysRanking, memberStreak } from '../src/services/fitnessProgress.js';
import { fitnessToday, saveFitnessPreferences } from '../src/services/fitnessProgress.js';
import { getExerciseGifFilename, serveExerciseGif } from '../src/services/exerciseGifs.js';
import { importVitalPack, loadVitalAnimationsMap } from '../src/services/vitalImport.js';

const TINY_JPEG_DATA_URL = 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=';

test('StudentPortalService autentica no 1o acesso, troca senha e atualiza foto de perfil sem alterar FaceID', async () => {
  const store = await DatabaseStore.create(null);
  const gymService = new GymService(store);
  const portal = new StudentPortalService(store, gymService);

  const res = store.run(
    "INSERT INTO members (name, document, phone, access_role, controlid_user_id, face_registered) VALUES ('João Silva', '12345678900', '(11) 98888-1234', 'student', 77, 1)",
  );
  const memberId = res.lastInsertRowid;

  const { code } = portal.issueInvite(memberId);
  assert.throws(() => portal.authenticateStudent('11988881234', '1234'), /credencial inválidos/);
  const logged = portal.authenticateStudent('11988881234', code);
  const relogged = portal.authenticateStudent('11988881234', code);
  assert.equal(relogged.id, memberId);
  assert.equal(logged.id, memberId);
  assert.equal(logged.has_portal_password, false);

  // Definir senha própria (convite antigo deixa de valer)
  portal.updatePortalPassword(memberId, { new_password: 'minha-senha' });
  assert.throws(() => portal.authenticateStudent('11988881234', code), /Identificador ou credencial inválidos/);
  assert.throws(() => portal.authenticateStudent('12345678900', '1234'), /Identificador ou credencial inválidos/);
  const loggedWithPass = portal.authenticateStudent('12345678900', 'minha-senha');
  assert.equal(loggedWithPass.has_portal_password, true);

  // Atualizar foto de perfil NÃO altera FaceID (controlid_user_id e face_registered intactos)
  portal.updateProfilePhoto(memberId, TINY_JPEG_DATA_URL);
  const dbMember = store.get('SELECT profile_photo, controlid_user_id, face_registered FROM members WHERE id = ?', [memberId]);
  assert.equal(dbMember.profile_photo, TINY_JPEG_DATA_URL);
  assert.equal(dbMember.controlid_user_id, 77);
  assert.equal(dbMember.face_registered, 1);

  assert.throws(() => portal.updateProfilePhoto(memberId, 'https://evil.example/a.png'), /Formato de imagem inválido/);
});

test('GymService gerencia treinos e exercicios animados do aluno', async () => {
  const store = await DatabaseStore.create(null);
  const gymService = new GymService(store);
  const portal = new StudentPortalService(store, gymService);

  const mRes = store.run("INSERT INTO members (name, phone, access_role) VALUES ('Maria Souza', '11977774321', 'student')");
  const memberId = mRes.lastInsertRowid;
  const inst = gymService.createInstructor({ name: 'Prof. Carlos' });

  const wk = gymService.createWorkout({
    member_id: memberId,
    title: 'Treino A — Superiores',
    goal: 'Hipertrofia',
    instructor_id: inst.id,
    notes: 'Aquecer 5 minutos',
    exercises: [
      { exercise_key: 'supino_reto', exercise_name: 'Supino Reto com Barra', muscle_group: 'Peito', sets: 4, reps: '10', rest_seconds: 90, load_kg: '40kg' },
      { exercise_key: 'triceps_pulley', exercise_name: 'Tríceps Pulley / Corda', muscle_group: 'Tríceps', sets: 3, reps: '12', rest_seconds: 60 },
    ],
  });

  assert.equal(wk.exercises.length, 2);
  assert.equal(wk.instructor_name, 'Prof. Carlos');

  const updated = gymService.updateWorkout(wk.id, {
    title: 'Treino A — Peito e Tríceps',
    exercises: [
      { exercise_key: 'flexao', exercise_name: 'Flexão de Braço', muscle_group: 'Peito', sets: 3, reps: '15', rest_seconds: 45 },
    ],
  });
  assert.equal(updated.title, 'Treino A — Peito e Tríceps');
  assert.equal(updated.exercises.length, 1);
  assert.equal(updated.exercises[0].exercise_key, 'flexao');

  const profile = portal.getStudentProfile(memberId);
  assert.equal(profile.workouts.length, 1);
  assert.equal(profile.workouts[0].exercises[0].exercise_key, 'flexao');

  const del = gymService.deleteWorkout(wk.id);
  assert.deepEqual(del, { deleted: true, id: wk.id });
  assert.equal(gymService.listWorkoutsByMember(memberId).length, 0);
});

test('Rotas /api/student funcionam com sessao propria mesmo com login admin ativo', async () => {
  const store = await DatabaseStore.create(null);
  const gymService = new GymService(store);
  const authService = new AuthService(store);
  const portalService = new StudentPortalService(store, gymService);
  authService.configure({ enabled: true, username: 'admin', password: 'admin-password' });

  const mRes = store.run("INSERT INTO members (name, phone, access_role, status) VALUES ('Pedro Portal', '11966669988', 'student', 'active')");
  const memberId = mRes.lastInsertRowid;
  const workout = gymService.createWorkout({
    member_id: memberId, title: 'Treino A', exercises: [{ exercise_key: 'flexao', exercise_name: 'Flexão' }],
  });
  const today = fitnessToday();
  for (const [code, label, time] of [
    [7, 'Acesso autorizado (FaceID)', '09:00:00'],
    [7, 'Acesso autorizado (FaceID)', '10:00:00'],
    [6, 'Acesso negado (FaceID)', '11:00:00'],
  ]) {
    store.run('INSERT INTO access_logs (member_id, event_code, event_label, occurred_at) VALUES (?, ?, ?, ?)',
      [memberId, code, label, today + ' ' + time]);
  }

  const app = express();
  app.use(express.json());
  app.use('/api', createApiRouter({ store, gymService, authService, studentPortalService: portalService }));

  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    // Sem sessão do aluno -> 401
    const unauth = await fetch(`${baseUrl}/api/student/me`);
    assert.equal(unauth.status, 401);

    // Login do aluno
    const loginRes = await fetch(`${baseUrl}/api/student/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ identifier: '11966669988', secret: portalService.issueInvite(memberId).code }),
    });
    assert.equal(loginRes.status, 200);
    const cookie = loginRes.headers.get('set-cookie').split(';')[0];

    // Acesso autenticado ao perfil do aluno
    const meRes = await fetch(`${baseUrl}/api/student/me`, {
      headers: { cookie },
    });
    assert.equal(meRes.status, 200);
    const me = await meRes.json();
    assert.equal(me.member.id, memberId);
    assert.deepEqual(me.fitness.visits, [today]);
    assert.equal(me.fitness.goal, 3);
    assert.deepEqual(me.fitness.ranking, []);

    const setAlias = async (alias) => fetch(`${baseUrl}/api/student/me/fitness/ranking`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json', cookie }, body: JSON.stringify({ alias }),
    });
    assert.equal((await setAlias('Peixe')).status, 200);
    const readPodium = async (headers = {}) => fetch(`${baseUrl}/api/turnstile/ranking`, { headers });
    assert.deepEqual(await (await readPodium()).json(), { ranking: [{ alias: 'Peixe', visits: 1 }] });
    assert.equal((await readPodium({ 'x-forwarded-for': '203.0.113.2' })).status, 403);
    assert.equal((await setAlias('')).status, 200);
    assert.deepEqual(await (await readPodium()).json(), { ranking: [] });

    for (const alias of ['Delta', 'Costa', 'Brisa', 'Areia']) {
      const { lastInsertRowid } = store.run("INSERT INTO members (name, status) VALUES (?, 'active')", [alias]);
      saveFitnessPreferences(store, lastInsertRowid, { alias });
      store.run("INSERT INTO access_logs (member_id, event_code, event_label, occurred_at) VALUES (?, 7, 'Acesso autorizado (FaceID)', ?)",
        [lastInsertRowid, today + ' 10:00:00']);
    }
    assert.deepEqual((await (await readPodium()).json()).ranking.map(({ alias }) => alias), ['Areia', 'Brisa', 'Costa']);

    const complete = async () => fetch(`${baseUrl}/api/student/me/workouts/${workout.id}/complete`, {
      method: 'POST', headers: { cookie },
    });
    const result = await (await complete()).json();
    assert.equal(result.created, true);
    assert.deepEqual(result.fitness.completedToday, [workout.id]);
    assert.equal(result.fitness.challenge.completed, 1);
    assert.equal(result.fitness.achievements[0].earned, true);
    const repeated = await (await complete()).json();
    assert.equal(repeated.created, false);
    assert.equal(repeated.fitness.challenge.completed, 1);

    const richRankingRes = await fetch(`${baseUrl}/api/turnstile/ranking?rich=1`);
    assert.equal(richRankingRes.status, 200);
    const richRanking = await richRankingRes.json();
    assert.ok(Array.isArray(richRanking.notices) && richRanking.notices.length >= 2);
    assert.ok(Array.isArray(richRanking.ranking));
    assert.ok(Array.isArray(richRanking.streakRanking));

    // Atualiza foto de perfil pelo portal
    const photoRes = await fetch(`${baseUrl}/api/student/me/photo`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', cookie },
      body: JSON.stringify({ profile_photo: TINY_JPEG_DATA_URL }),
    });
    assert.equal(photoRes.status, 200);
    const photoJson = await photoRes.json();
    assert.equal(photoJson.profile_photo, TINY_JPEG_DATA_URL);

    // Aluno anota carga pessoal no exercício, ajusta meta semanal e atualiza contatos
    const exId = workout.exercises[0].id;
    const loadRes = await fetch(`${baseUrl}/api/student/me/exercises/${exId}/load`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', cookie },
      body: JSON.stringify({ load_kg: '52kg' }),
    });
    assert.equal(loadRes.status, 200);
    assert.equal((await loadRes.json()).load_kg, '52kg');

    const goalRes = await fetch(`${baseUrl}/api/student/me/fitness/goal`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', cookie },
      body: JSON.stringify({ goal: 5 }),
    });
    assert.equal(goalRes.status, 200);
    assert.equal((await goalRes.json()).goal, 5);

    const contactRes = await fetch(`${baseUrl}/api/student/me/contact`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', cookie },
      body: JSON.stringify({ phone: '11966669988', email: 'pedro@academia.com', emergency_contact: 'Ana 11999990000' }),
    });
    assert.equal(contactRes.status, 200);
    assert.equal((await contactRes.json()).member.email, 'pedro@academia.com');

    // Troca de senha invalida token anterior
    const pwdRes = await fetch(`${baseUrl}/api/student/me/password`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', cookie },
      body: JSON.stringify({ new_password: 'nova-senha-segura' }),
    });
    assert.equal(pwdRes.status, 200);
    const staleRes = await fetch(`${baseUrl}/api/student/me`, { headers: { cookie } });
    assert.equal(staleRes.status, 401);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('online_available filtra planos em /public/plans, /public/enrollment-options, /public/enroll e /api/student/me', async () => {
  const store = await DatabaseStore.create(null);
  const accessService = new AccessService(store);
  const gymService = new GymService(store);
  const authService = new AuthService(store);
  const studentPortalService = new StudentPortalService(store, gymService);

  const planPublic = accessService.createPlan({
    name: 'Musculação Mensal',
    duration_days: 30,
    price_cents: 12000,
    online_available: 1,
  });
  const planReceptionOnly = accessService.createPlan({
    name: 'Natação Infantil',
    duration_days: 30,
    price_cents: 18000,
    online_available: 0,
  });
  const planFree = accessService.createPlan({
    name: 'Cortesia',
    duration_days: 30,
    price_cents: 0,
    online_available: 1,
  });

  const modMusc = store.get("SELECT id FROM modalities WHERE active = 1 ORDER BY id ASC LIMIT 1");
  const mRegular = store.run(
    "INSERT INTO members (name, phone, access_role, plan_id) VALUES ('Aluno Musc', '11911110001', 'student', ?)",
    [planPublic.id],
  ).lastInsertRowid;
  const mKids = store.run(
    "INSERT INTO members (name, phone, access_role, plan_id) VALUES ('Aluno Kids', '11911110002', 'student', ?)",
    [planReceptionOnly.id],
  ).lastInsertRowid;

  const app = express();
  app.use(express.json());
  app.use('/api', createApiRouter({ store, accessService, gymService, authService, studentPortalService }));
  const server = app.listen(0);
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    const pubPlansRes = await fetch(`${baseUrl}/api/public/plans`);
    assert.equal(pubPlansRes.status, 200);
    const pubPlans = (await pubPlansRes.json()).plans;
    const pubIds = pubPlans.map((p) => p.id);
    assert.equal(pubIds.includes(planPublic.id), true);
    assert.equal(pubIds.includes(planReceptionOnly.id), false);
    assert.equal(pubIds.includes(planFree.id), false);

    const enrollOptsRes = await fetch(`${baseUrl}/api/public/enrollment-options`);
    assert.equal(enrollOptsRes.status, 200);
    const enrollOpts = await enrollOptsRes.json();
    const enrollIds = enrollOpts.plans.map((p) => p.id);
    assert.equal(enrollIds.includes(planPublic.id), true);
    assert.equal(enrollIds.includes(planReceptionOnly.id), false);
    assert.equal(enrollIds.includes(planFree.id), false);

    const blockedEnrollRes = await fetch(`${baseUrl}/api/public/enroll`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Teste Bloqueado',
        phone: '11922223333',
        modality_id: modMusc.id,
        plan_id: planReceptionOnly.id,
      }),
    });
    assert.equal(blockedEnrollRes.status, 400);

    const regularProfileIds = studentPortalService.getStudentProfile(mRegular).plans.map((p) => p.id);
    assert.equal(regularProfileIds.includes(planPublic.id), true);
    assert.equal(regularProfileIds.includes(planReceptionOnly.id), false);
    assert.equal(regularProfileIds.includes(planFree.id), false);

    const kidsProfileIds = studentPortalService.getStudentProfile(mKids).plans.map((p) => p.id);
    assert.equal(kidsProfileIds.includes(planPublic.id), true);
    assert.equal(kidsProfileIds.includes(planReceptionOnly.id), true);
    assert.equal(kidsProfileIds.includes(planFree.id), false);

    accessService.updatePlan(planReceptionOnly.id, {
      name: planReceptionOnly.name,
      duration_days: planReceptionOnly.duration_days,
      price_cents: planReceptionOnly.price_cents,
      online_available: 1,
    });
    const updatedPubPlans = (await (await fetch(`${baseUrl}/api/public/plans`)).json()).plans;
    assert.equal(updatedPubPlans.some((p) => p.id === planReceptionOnly.id), true);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('Portal do Professor (/api/professor/*): convite, login isolado, treinos, modelos, catalogo, avaliacao e troca de senha', async () => {
  const store = await DatabaseStore.create(null);
  const accessService = new AccessService(store);
  const gymService = new GymService(store);
  const authService = new AuthService(store);
  const studentPortalService = new StudentPortalService(store, gymService);

  const prof = await accessService.createMember({
    name: 'Prof. Lucas',
    document: '52998224725',
    phone: '62999994444',
    access_role: 'instructor',
  });
  const staffMember = await accessService.createMember({
    name: 'Func. Carla',
    document: '98765432100',
    phone: '62999996666',
    access_role: 'staff',
  });
  const student = await accessService.createMember({
    name: 'Aluno Treino',
    document: '11144477735',
    phone: '62999995555',
    access_role: 'student',
  });

  const { code } = studentPortalService.issueInvite(prof.id);
  const { code: staffCode } = studentPortalService.issueInvite(staffMember.id);
  const { code: stuCode } = studentPortalService.issueInvite(student.id);

  const app = express();
  app.use(express.json());
  app.use('/api', createApiRouter({ store, accessService, gymService, authService, studentPortalService }));
  const server = app.listen(0);
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    // Aluno comum nao entra no portal do professor
    const deniedRes = await fetch(`${baseUrl}/api/professor/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ identifier: '62999995555', secret: stuCode }),
    });
    assert.equal(deniedRes.status, 401);

    // Funcionario (access_role='staff') tambem entra no portal do professor
    const staffLoginRes = await fetch(`${baseUrl}/api/professor/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ identifier: '62999996666', secret: staffCode }),
    });
    assert.equal(staffLoginRes.status, 200);

    // Professor entra com codigo de convite de 4 digitos
    const loginRes = await fetch(`${baseUrl}/api/professor/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ identifier: '62999994444', secret: code }),
    });
    assert.equal(loginRes.status, 200);
    const cookie = loginRes.headers.get('set-cookie').split(';')[0];

    // Sessao de professor nao acessa rotas exclusivas de aluno
    const stuRouteRes = await fetch(`${baseUrl}/api/student/me`, { headers: { cookie } });
    assert.equal(stuRouteRes.status, 401);

    const dashRes = await fetch(`${baseUrl}/api/professor/dashboard`, { headers: { cookie } });
    assert.equal(dashRes.status, 200);
    const dash = await dashRes.json();
    assert.equal(dash.professor.id, prof.id);
    assert.equal(dash.students.some((s) => s.id === student.id), true);

    const exRes = await fetch(`${baseUrl}/api/professor/exercise-catalog`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie },
      body: JSON.stringify({ name: 'Remada Curvada', muscle_group: 'Costas', uses_equipment: true, equipment: 'Barra', tips: 'Coluna neutra' }),
    });
    assert.equal(exRes.status, 201);
    const ex = await exRes.json();

    const tplRes = await fetch(`${baseUrl}/api/professor/workout-templates`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie },
      body: JSON.stringify({
        title: 'Modelo Costas',
        goal: 'Hipertrofia',
        exercises: [{ exercise_key: ex.key, exercise_name: ex.name, muscle_group: ex.muscle_group, sets: 4, reps: '10', rest_seconds: 60 }],
      }),
    });
    assert.equal(tplRes.status, 201);

    const wkRes = await fetch(`${baseUrl}/api/professor/members/${student.id}/workouts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie },
      body: JSON.stringify({
        title: 'Treino B',
        goal: 'Hipertrofia',
        exercises: [{ exercise_key: ex.key, exercise_name: ex.name, muscle_group: ex.muscle_group, sets: 4, reps: '10', rest_seconds: 60 }],
      }),
    });
    assert.equal(wkRes.status, 201);

    const assessRes = await fetch(`${baseUrl}/api/professor/members/${student.id}/assessments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie },
      body: JSON.stringify({ weight_kg: 74.5, height_cm: 178, body_fat_pct: 15.2 }),
    });
    assert.equal(assessRes.status, 201);

    const pwdRes = await fetch(`${baseUrl}/api/professor/me/password`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', cookie },
      body: JSON.stringify({ new_password: 'prof-senha-segura' }),
    });
    assert.equal(pwdRes.status, 200);

    // Token antigo foi invalidado
    const staleRes = await fetch(`${baseUrl}/api/professor/dashboard`, { headers: { cookie } });
    assert.equal(staleRes.status, 401);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('serveExerciseGif resolve exercicio mapeado, faz cache em disco e retorna 404 para chave inexistente', async () => {
  const filename = getExerciseGifFilename('lib_abdominal_ajoelhado_na_polia');
  assert.ok(filename && filename.endsWith('.gif'));
  assert.equal(getExerciseGifFilename('exercicio-que-nao-existe'), null);

  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ox-gif-cache-'));
  let fetchCalls = 0;
  const fakeGif = Buffer.from('GIF89a\x01\x00\x01\x00\x80\x00\x00\x00\x00\x00\xff\xff\xff!\xf9\x04\x01\x00\x00\x00\x00,\x00\x00\x00\x00\x01\x00\x01\x00\x00\x02\x02D\x01\x00;');
  const fakeFetch = async () => {
    fetchCalls += 1;
    return { ok: true, arrayBuffer: async () => fakeGif };
  };

  function makeMockRes() {
    return {
      statusCode: 200,
      headers: {},
      body: null,
      status(code) {
        this.statusCode = code;
        return this;
      },
      sendStatus(code) {
        this.statusCode = code;
        return this;
      },
      setHeader(k, v) {
        this.headers[k] = v;
      },
      set(k, v) {
        this.headers[k] = v;
        return this;
      },
      type(t) {
        this.headers['Content-Type'] = t;
        return this;
      },
      json(obj) {
        this.body = obj;
        return this;
      },
      send(buf) {
        this.body = buf;
        return this;
      },
      sendFile(filePath) {
        this.body = fs.readFileSync(filePath);
        return this;
      },
    };
  }

  try {
    const res404 = makeMockRes();
    await serveExerciseGif(res404, 'chave-inexistente', { cacheDir, fetchFn: fakeFetch });
    assert.equal(res404.statusCode, 404);
    assert.equal(fetchCalls, 0);

    const res1 = makeMockRes();
    await serveExerciseGif(res1, 'lib_abdominal_ajoelhado_na_polia', { cacheDir, fetchFn: fakeFetch });
    assert.equal(res1.statusCode, 200);
    assert.equal(res1.headers['Content-Type'], 'image/gif');
    assert.equal(fetchCalls, 1);
    assert.ok(Buffer.isBuffer(res1.body));

    const res2 = makeMockRes();
    await serveExerciseGif(res2, 'lib_abdominal_ajoelhado_na_polia', { cacheDir, fetchFn: fakeFetch });
    assert.equal(res2.statusCode, 200);
    assert.equal(fetchCalls, 1, 'segunda chamada deve usar o cache em disco');
  } finally {
    fs.rmSync(cacheDir, { recursive: true, force: true });
  }
});

test('importVitalPack vincula videos MP4 do pacote Vital Animations ao catalogo sem sobrescrever existentes', async () => {
  const vitalMap = loadVitalAnimationsMap();
  assert.ok(Object.keys(vitalMap).length >= 220);
  assert.equal(vitalMap.supino_reto?.vitalId, 'EX-041');

  const store = await DatabaseStore.create(null);
  const { seedExerciseCatalog } = await import('../src/services/exerciseCatalog.js');
  seedExerciseCatalog(store);
  store.run('UPDATE exercise_catalog SET video_file = ? WHERE key = ?', ['professor-custom.mp4', 'agachamento']);

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ox-vital-'));
  const sourceDir = path.join(tmpRoot, 'pack');
  const videoDir = path.join(tmpRoot, 'videos');
  fs.mkdirSync(path.join(sourceDir, 'Chest'), { recursive: true });
  fs.mkdirSync(path.join(sourceDir, 'Legs'), { recursive: true });
  fs.writeFileSync(path.join(sourceDir, 'Chest', 'EX-041_Barbell_Bench_Press_Flat.mp4'), Buffer.from('mp4-supino'));
  fs.writeFileSync(path.join(sourceDir, 'Legs', 'Barbell Back Squat.mp4'), Buffer.from('mp4-agachamento'));

  try {
    const res = importVitalPack(store, sourceDir, { videoDir });
    assert.equal(res.scannedFiles, 2);
    assert.equal(res.imported, 2);
    assert.equal(res.skippedExisting, 1);

    const supinoRow = store.get('SELECT video_file FROM exercise_catalog WHERE key = ?', ['supino_reto']);
    assert.ok(supinoRow?.video_file && supinoRow.video_file.endsWith('.mp4'));
    assert.ok(fs.existsSync(path.join(videoDir, supinoRow.video_file)));

    const agachRow = store.get('SELECT video_file FROM exercise_catalog WHERE key = ?', ['agachamento']);
    assert.equal(agachRow?.video_file, 'professor-custom.mp4');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('seedDefaultWorkoutTemplates cria modelos com e sem aparelhos sem duplicar', async () => {
  const store = await DatabaseStore.create(null);
  const { DEFAULT_WORKOUT_TEMPLATES, seedDefaultWorkoutTemplates } = await import('../src/services/exerciseCatalog.js');
  const first = seedDefaultWorkoutTemplates(store);
  assert.equal(first, DEFAULT_WORKOUT_TEMPLATES.length);
  const second = seedDefaultWorkoutTemplates(store);
  assert.equal(second, 0);
  const rows = store.all('SELECT title, exercises FROM workout_templates');
  assert.equal(rows.length, DEFAULT_WORKOUT_TEMPLATES.length);
  for (const row of rows) {
    const parsed = JSON.parse(row.exercises);
    assert.ok(parsed.length >= 6, `${row.title} deve ter pelo menos 6 exercicios`);
  }
});

test('findStudentByIdentifier aceita identificador textual como TesteAdmin no document', async () => {
  const store = await DatabaseStore.create(null);
  const gymService = new GymService(store);
  const portal = new StudentPortalService(store, gymService);
  const memberId = store.run(
    "INSERT INTO members (name, document, access_role, status) VALUES ('Aluno Teste', 'TesteAdmin', 'student', 'active')",
  ).lastInsertRowid;
  portal.updatePortalPassword(memberId, { new_password: 'TesteSenha', force: true });
  const auth = portal.authenticateStudent('TesteAdmin', 'TesteSenha');
  assert.equal(auth.id, memberId);
});

test('applyAbcPackage aplica os 3 treinos A, B e C de uma vez sem duplicar existentes', async () => {
  const store = await DatabaseStore.create(null);
  const { seedDefaultWorkoutTemplates } = await import('../src/services/exerciseCatalog.js');
  seedDefaultWorkoutTemplates(store);
  const gymService = new GymService(store);
  const memberId = store.run(
    "INSERT INTO members (name, document, access_role, status) VALUES ('Aluno ABC', '11122233344', 'student', 'active')",
  ).lastInsertRowid;

  const first = gymService.applyAbcPackage(memberId);
  assert.equal(first.createdCount, 3);
  assert.equal(first.workouts.length, 3);

  const second = gymService.applyAbcPackage(memberId);
  assert.equal(second.createdCount, 0);
  assert.equal(second.workouts.length, 3);

  const abcde = gymService.applyAbcPackage(memberId, null, { prefix: 'ABCDE' });
  assert.equal(abcde.createdCount, 5);
  assert.equal(abcde.workouts.length, 8);
});

test('StudentPortalService emite convite de 6 caracteres e invalida apos 5 tentativas incorretas', async () => {
  const store = await DatabaseStore.create(null);
  const gymService = new GymService(store);
  const portal = new StudentPortalService(store, gymService);

  const memberId = store.run(
    "INSERT INTO members (name, document, phone, access_role, status) VALUES ('Aluno Lockout', '12345678909', '62988887766', 'student', 'active')",
  ).lastInsertRowid;

  const { code } = portal.issueInvite(memberId);
  assert.equal(code.length, 6);

  for (let i = 1; i <= 4; i += 1) {
    assert.throws(() => portal.authenticateStudent('62988887766', 'WRONG1'), /Identificador ou credencial inválidos/);
  }
  assert.throws(() => portal.authenticateStudent('62988887766', 'WRONG1'), /Código bloqueado por excesso de tentativas/);
  assert.throws(() => portal.authenticateStudent('62988887766', code), /ainda não criou sua senha/);
});

test('ranking continuo conta Seg-Sex, sabado da +1 bonus sem cancelar quem faltar e domingo e neutro', async () => {
  const store = await DatabaseStore.create(null);

  const m1 = store.run(
    "INSERT INTO members (name, document, access_role, status) VALUES ('Ana SegSex', '11111111111', 'student', 'active')",
  ).lastInsertRowid;
  const m2 = store.run(
    "INSERT INTO members (name, document, access_role, status) VALUES ('Bruno Sabado', '22222222222', 'student', 'active')",
  ).lastInsertRowid;
  const m3 = store.run(
    "INSERT INTO members (name, document, access_role, status) VALUES ('Carlos FaltouSeg', '33333333333', 'student', 'active')",
  ).lastInsertRowid;

  const log = (memberId, day) => {
    store.run(
      "INSERT INTO access_logs (member_id, member_name, event_code, event_label, occurred_at) VALUES (?, 'Teste', 7, 'Acesso autorizado (FaceID)', ?)",
      [memberId, `${day} 08:00:00`],
    );
  };

  // Semana de 2026-11-23 (Seg) a 2026-11-29 (Dom)
  for (const d of ['2026-11-23', '2026-11-24', '2026-11-25', '2026-11-26', '2026-11-27']) {
    log(m1, d); // Ana: Seg-Sex (sem sab/dom)
    log(m2, d); // Bruno: Seg-Sex
    log(m3, d); // Carlos: Seg-Sex
  }
  log(m2, '2026-11-28'); // Bruno foi sabado (+1 bonus)
  log(m2, '2026-11-29'); // Bruno foi domingo (0 pts, neutro)
  log(m1, '2026-11-30'); // Ana foi segunda
  log(m2, '2026-11-30'); // Bruno foi segunda
  // Carlos NAO foi segunda (2026-11-30)

  // Na segunda (2026-11-30) antes de Carlos treinar: Carlos ainda mantem 5 pts; Ana tem 6 pts; Bruno tem 7 pts
  assert.equal(memberStreak(store, m2, '2026-11-30'), 7);
  assert.equal(memberStreak(store, m1, '2026-11-30'), 6);
  assert.equal(memberStreak(store, m3, '2026-11-30'), 5);

  // Na terca (2026-12-01): Carlos zerou porque faltou na segunda; Ana (6) e Bruno (7) seguem vivos
  assert.equal(memberStreak(store, m3, '2026-12-01'), 0);
  const rankingTue = consecutiveDaysRanking(store, '2026-12-01', 5);
  assert.equal(rankingTue.length, 2);
  assert.equal(rankingTue[0].memberId, m2);
  assert.equal(rankingTue[0].streak, 7);
  assert.equal(rankingTue[1].memberId, m1);
  assert.equal(rankingTue[1].streak, 6);

  // Historico indefinido (> 90 dias): adiciona 100 dias uteis para tras para Ana e confirma > 90 pts
  let cur = new Date('2026-11-20T12:00:00Z');
  let added = 0;
  while (added < 100) {
    const dow = cur.getUTCDay();
    if (dow >= 1 && dow <= 5) {
      log(m1, cur.toISOString().slice(0, 10));
      added += 1;
    }
    cur.setUTCDate(cur.getUTCDate() - 1);
  }
  assert.equal(memberStreak(store, m1, '2026-11-30'), 106);

  // Feriados (ex: 2026-11-20 Consciencia Negra, sexta-feira, e feriado customizado 2026-12-03):
  // Quem faltar no feriado nao perde a sequencia; quem treinar ganha +1 bonus.
  store.updateSettings({ ranking_holidays: '2026-12-03' });
  const m4 = store.run(
    "INSERT INTO members (name, document, access_role, status) VALUES ('Duda Feriado', '44444444444', 'student', 'active')",
  ).lastInsertRowid;
  const m5 = store.run(
    "INSERT INTO members (name, document, access_role, status) VALUES ('Edu FeriadoBonus', '55555555555', 'student', 'active')",
  ).lastInsertRowid;
  for (const d of ['2026-12-01', '2026-12-02', '2026-12-04']) {
    log(m4, d); // Duda faltou no feriado customizado 2026-12-03 (quinta)
    log(m5, d); // Edu tambem foi nos dias uteis
  }
  log(m5, '2026-12-03'); // Edu foi no feriado (+1 bonus)
  assert.equal(memberStreak(store, m4, '2026-12-04'), 3);
  assert.equal(memberStreak(store, m5, '2026-12-04'), 4);

  // Feriado nacional automatico: 2026-11-20 (sexta)
  const m6 = store.run(
    "INSERT INTO members (name, document, access_role, status) VALUES ('Fabi Nacional', '66666666666', 'student', 'active')",
  ).lastInsertRowid;
  for (const d of ['2026-11-19', '2026-11-23']) log(m6, d); // Quinta antes do feriado + segunda depois
  assert.equal(memberStreak(store, m6, '2026-11-23'), 2);
});

test('editar modelo de treino predefinido atualiza treinos ativos dos alunos que o utilizam', async () => {
  const store = await DatabaseStore.create(null);
  const gymService = new GymService(store);

  const memberId = store.run(
    "INSERT INTO members (name, document, access_role, status) VALUES ('Aluno Modelo', '77777777777', 'student', 'active')",
  ).lastInsertRowid;

  const tpl = gymService.saveWorkoutTemplate({
    title: 'Treino A - Peito',
    goal: 'Hipertrofia',
    notes: 'Nota antiga',
    exercises: [
      { exercise_key: 'supino_reto', exercise_name: 'Supino Reto', muscle_group: 'Peito', sets: 3, reps: '10', rest_seconds: 60 },
    ],
  });

  // Treino vinculado via template_id + treino legado sem template_id mas com mesmo título (com carga personalizada)
  const wkLinked = gymService.createWorkout({
    member_id: memberId,
    template_id: tpl.id,
    title: tpl.title,
    goal: tpl.goal,
    notes: tpl.notes,
    exercises: [{ ...tpl.exercises[0], load_kg: '40kg' }],
  });
  const wkLegacy = gymService.createWorkout({
    member_id: memberId,
    title: 'Treino A - Peito',
    goal: 'Hipertrofia',
    exercises: tpl.exercises,
  });

  const updated = gymService.saveWorkoutTemplate({
    title: 'Treino A - Peito Atualizado',
    goal: 'Forca',
    notes: 'Nota nova',
    exercises: [
      { exercise_key: 'supino_reto', exercise_name: 'Supino Reto', muscle_group: 'Peito', sets: 4, reps: '8', rest_seconds: 90 },
      { exercise_key: 'crucifixo', exercise_name: 'Crucifixo', muscle_group: 'Peito', sets: 3, reps: '12', rest_seconds: 60 },
    ],
  }, tpl.id);

  assert.equal(updated.syncedWorkoutsCount, 2);

  const afterLinked = gymService.getWorkoutById(wkLinked.id);
  const afterLegacy = gymService.getWorkoutById(wkLegacy.id);
  for (const w of [afterLinked, afterLegacy]) {
    assert.equal(w.title, 'Treino A - Peito Atualizado');
    assert.equal(w.goal, 'Forca');
    assert.equal(w.notes, 'Nota nova');
    assert.equal(w.template_id, tpl.id);
    assert.equal(w.exercises.length, 2);
    assert.equal(w.exercises[0].sets, 4);
    assert.equal(w.exercises[1].exercise_key, 'crucifixo');
  }
  assert.equal(afterLinked.exercises[0].load_kg, '40kg');
});

test('portal do aluno: tela unica inteligente gera codigo de 6 digitos como 1a senha, permite trocar sem senha atual e recepcao ve/reseta codigo', async () => {
  const store = await DatabaseStore.create(null);
  const gymService = new GymService(store);
  const portal = new StudentPortalService(store, gymService);

  const alunoId = store.run(
    "INSERT INTO members (name, document, phone, access_role, status) VALUES ('Aluno Novo', '99988877766', '62991234567', 'student', 'active')",
  ).lastInsertRowid;

  // 1o acesso gera codigo de 6 digitos e salva como 1a senha visivel na recepcao
  const start1 = portal.startStudentLogin('99988877766');
  assert.equal(start1.found, true);
  assert.equal(start1.mode, 'code');
  assert.match(start1.code, /^\d{6}$/);
  assert.equal(start1.phoneLast4, '4567');

  // Chamar start novamente antes de trocar senha reutiliza o mesmo codigo
  const start2 = portal.startStudentLogin('62991234567');
  assert.equal(start2.mode, 'code');
  assert.equal(start2.code, start1.code);

  // Recepção enxerga o codigo no perfil do aluno e consegue buscar pelo codigo ou ID
  const profileForReception = gymService.getMemberProfile(alunoId);
  assert.equal(profileForReception.member.portal_access_code, start1.code);
  const accessService = new AccessService(store);
  const byCode = accessService.listMembers(start1.code, { summary: true });
  assert.equal(byCode.length, 1);
  assert.equal(byCode[0].id, alunoId);
  assert.equal(byCode[0].portal_access_code, start1.code);
  const byId = accessService.listMembers(`#${alunoId}`, { summary: true });
  assert.equal(byId.length, 1);
  assert.equal(byId[0].id, alunoId);

  // Aluno entra normalmente usando o codigo de 6 digitos (e pode sair/entrar de novo)
  const logged1 = portal.authenticateStudent('99988877766', start1.code);
  assert.equal(logged1.id, alunoId);
  assert.equal(logged1.using_initial_code, true);
  assert.equal(logged1.portal_access_code, undefined);
  assert.equal(portal.authenticateStudent('62991234567', start1.code).id, alunoId);

  // Ao escolher senha pessoal, NAO exige senha atual/codigo e limpa portal_access_code
  const changed = portal.updatePortalPassword(alunoId, { current_password: '', new_password: '123456' });
  assert.equal(changed.ok, true);
  assert.equal(changed.using_initial_code, false);
  assert.equal(gymService.getMemberProfile(alunoId).member.portal_access_code, null);

  // Agora startStudentLogin entra em modo senha pessoal
  const startPass = portal.startStudentLogin('99988877766');
  assert.equal(startPass.mode, 'password');
  assert.equal(portal.authenticateStudent('99988877766', '123456').id, alunoId);

  // Trocar novamente agora exige senha atual
  assert.throws(
    () => portal.updatePortalPassword(alunoId, { current_password: '', new_password: '654321' }),
    /senha atual está incorreta/,
  );

  // Esqueci minha senha gera codigo pendente (sem trocar a senha atual) e aplica cooldown de 60s
  const forgot = portal.requestStudentPasswordReset('99988877766');
  assert.match(forgot.code, /^\d{6}$/);
  assert.equal(portal.authenticateStudent('99988877766', '123456').id, alunoId);
  assert.throws(
    () => portal.requestStudentPasswordReset('99988877766'),
    /Aguarde/,
  );

  // Recepcao reseta senha e recebe novo codigo de 6 digitos imediatamente
  const resetRes = portal.resetStudentPassword(alunoId);
  assert.equal(resetRes.reset, true);
  assert.match(resetRes.code, /^\d{6}$/);
  assert.equal(gymService.getMemberProfile(alunoId).member.portal_access_code, resetRes.code);
  assert.equal(portal.authenticateStudent('99988877766', resetRes.code).id, alunoId);
});

test('P1-1: POST /api/student/auth/first-access/check omite firstName e aplica rate limit real (15 req / 10 min sem decrementar no 200)', async () => {
  const store = await DatabaseStore.create(null);
  const gymService = new GymService(store);
  const authService = new AuthService(store);
  const studentPortalService = new StudentPortalService(store, gymService);

  store.run(
    "INSERT INTO members (name, document, phone, access_role, status) VALUES ('Fernanda Sigilo', '12345678909', '62998765432', 'student', 'active')",
  );

  // checkStudentFirstAccess nao retorna firstName
  const checkDirect = studentPortalService.checkStudentFirstAccess('12345678909');
  assert.equal(checkDirect.found, true);
  assert.equal(checkDirect.verifyField, 'phone');
  assert.equal(checkDirect.firstName, undefined);

  const app = express();
  app.use(express.json());
  app.use('/api', createApiRouter({ store, gymService, authService, studentPortalService }));
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    // /student/auth/start tambem omite firstName
    const startRes = await fetch(`${baseUrl}/api/student/auth/start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-forwarded-for': '198.51.100.10' },
      body: JSON.stringify({ identifier: '12345678909' }),
    });
    assert.equal(startRes.status, 200);
    const startJson = await startRes.json();
    assert.equal(startJson.found, true);
    assert.equal(startJson.firstName, undefined);

    // 15 requisicoes no /first-access/check retornam 200 e nunca expoem firstName; a 16a retorna 429
    for (let i = 1; i <= 15; i += 1) {
      const res = await fetch(`${baseUrl}/api/student/auth/first-access/check`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-forwarded-for': '198.51.100.20' },
        body: JSON.stringify({ identifier: '12345678909' }),
      });
      assert.equal(res.status, 200, `Requisicao ${i} deveria passar`);
      const body = await res.json();
      assert.equal(body.firstName, undefined);
    }

    const blocked = await fetch(`${baseUrl}/api/student/auth/first-access/check`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-forwarded-for': '198.51.100.20' },
      body: JSON.stringify({ identifier: '12345678909' }),
    });
    assert.equal(blocked.status, 429);

    // /student/auth/start usa bucket independente e nao bloqueia alunos no mesmo IP
    const startAfterCheckLimit = await fetch(`${baseUrl}/api/student/auth/start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-forwarded-for': '198.51.100.20' },
      body: JSON.stringify({ identifier: '12345678909' }),
    });
    assert.equal(startAfterCheckLimit.status, 200);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('Portal do Aluno: envia portal_code no maximo 1 vez a cada 24h pelo site e mantem reset manual na recepcao', async () => {
  const store = await DatabaseStore.create(null);
  const accessService = new AccessService(store);
  const gymService = new GymService(store);
  const authService = new AuthService(store);
  const studentPortalService = new StudentPortalService(store, gymService);

  const sentMessages = [];
  const fakeWhatsappService = {
    async sendImmediate(phone, message, meta = {}) {
      sentMessages.push({ phone, message, meta });
      store.run(
        `INSERT INTO whatsapp_logs (member_id, phone, kind, message, status, created_at, sent_at)
         VALUES (?, ?, ?, ?, 'sent', datetime('now', 'localtime'), datetime('now', 'localtime'))`,
        [meta.memberId || null, phone, meta.kind || 'manual', message],
      );
      return { ok: true };
    },
  };

  const student = await accessService.createMember({
    name: 'Marta Codigo Unico',
    document: '52998224725',
    phone: '62999998888',
    access_role: 'student',
  });

  const app = express();
  app.use(express.json());
  app.use('/api', createApiRouter({
    store,
    accessService,
    gymService,
    authService,
    studentPortalService,
    whatsappService: fakeWhatsappService,
  }));
  const server = app.listen(0);
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    // 1) Primeira tentativa em /student/auth/start envia 1 mensagem
    const start1 = await (await fetch(`${baseUrl}/api/student/auth/start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ identifier: '52998224725' }),
    })).json();
    assert.equal(start1.found, true);
    assert.equal(start1.mode, 'code');
    assert.equal(start1.whatsappSent, true);
    assert.equal(start1.alreadySentToday, false);
    assert.equal(sentMessages.length, 1);

    const issuedCode = store.get('SELECT portal_access_code FROM members WHERE id = ?', [student.id]).portal_access_code;
    assert.ok(issuedCode);

    // 2) Segunda tentativa em /student/auth/start nas 24h NAO reenvia e sinaliza alreadySentToday
    const start2 = await (await fetch(`${baseUrl}/api/student/auth/start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ identifier: '52998224725' }),
    })).json();
    assert.equal(start2.whatsappSent, false);
    assert.equal(start2.alreadySentToday, true);
    assert.equal(sentMessages.length, 1);

    // 3) Clique em "Gerar novo codigo" (/forgot-password) dentro de 24h NAO reenvia e preserva o mesmo codigo
    const forgot1 = await (await fetch(`${baseUrl}/api/student/auth/forgot-password`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ identifier: '52998224725' }),
    })).json();
    assert.equal(forgot1.whatsappSent, false);
    assert.equal(forgot1.alreadySentToday, true);
    assert.equal(sentMessages.length, 1);
    const codeAfterForgot = store.get('SELECT portal_access_code FROM members WHERE id = ?', [student.id]).portal_access_code;
    assert.equal(codeAfterForgot, issuedCode);

    // 4) Nova instancia do router (simulando restart do servidor) continua respeitando o historico em whatsapp_logs
    const app2 = express();
    app2.use(express.json());
    app2.use('/api', createApiRouter({
      store,
      accessService,
      gymService,
      authService,
      studentPortalService,
      whatsappService: fakeWhatsappService,
    }));
    const server2 = app2.listen(0);
    const baseUrl2 = `http://127.0.0.1:${server2.address().port}`;
    try {
      const afterRestart = await (await fetch(`${baseUrl2}/api/student/auth/start`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ identifier: '52998224725' }),
      })).json();
      assert.equal(afterRestart.whatsappSent, false);
      assert.equal(afterRestart.alreadySentToday, true);
      assert.equal(sentMessages.length, 1);

      // 5) Reset manual pela recepcao (/members/:id/portal-reset-password) continua podendo enviar normalmente
      const resetRes = await fetch(`${baseUrl2}/api/members/${student.id}/portal-reset-password`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
      });
      assert.equal(resetRes.status, 200);
      const resetBody = await resetRes.json();
      assert.equal(resetBody.whatsappSent, true);
      assert.equal(sentMessages.length, 2);
    } finally {
      await new Promise((resolve) => server2.close(resolve));
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
    store.close();
  }
});

async function createResetFixture() {
  const store = await DatabaseStore.create(null);
  const portal = new StudentPortalService(store, new GymService(store));
  const id = Number(store.run(
    "INSERT INTO members (name, document, phone, access_role, status) VALUES ('Rita Reset', '52998224725', '62999990000', 'student', 'active')",
  ).lastInsertRowid);
  return { store, portal, id, doc: '52998224725' };
}

test('Esqueci a senha: pedido anonimo preserva senha e sessao do aluno', async () => {
  const { store, portal, id, doc } = await createResetFixture();
  portal.updatePortalPassword(id, { new_password: 'minhasenha1', force: true });
  const authService = new AuthService(store);
  const app = express();
  app.use(express.json());
  app.use('/api', createApiRouter({
    store,
    gymService: new GymService(store),
    authService,
    studentPortalService: portal,
    whatsappService: { sendImmediate: async () => {} },
  }));
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const post = (path, body) => fetch(`http://127.0.0.1:${server.address().port}/api/student/auth/${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  try {
    const token = authService.signStudentToken(id);
    assert.equal((await post('forgot-password', { identifier: doc })).status, 200);
    assert.ok(authService.verifyStudentToken(token), 'sessao aberta deve continuar valida');
    assert.equal((await post('login', { identifier: doc, secret: 'minhasenha1' })).status, 200);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('Esqueci a senha: usar o codigo troca a senha antiga e revoga sessoes', async () => {
  const { store, portal, id, doc } = await createResetFixture();
  portal.updatePortalPassword(id, { new_password: 'minhasenha1', force: true });
  const authService = new AuthService(store);
  const token = authService.signStudentToken(id);
  const { code } = portal.requestStudentPasswordReset(doc);

  const logged = portal.authenticateStudent(doc, code);
  assert.equal(logged.id, id);
  assert.equal(logged.using_initial_code, true);
  assert.equal(authService.verifyStudentToken(token), null);
  assert.throws(() => portal.authenticateStudent(doc, 'minhasenha1'), /credencial inválidos/);
  portal.updatePortalPassword(id, { new_password: 'outrasenha2' });
  assert.equal(portal.authenticateStudent(doc, 'outrasenha2').id, id);
});

test('Esqueci a senha: codigo expirado e recusado e a senha antiga continua valendo', async () => {
  const { store, portal, id, doc } = await createResetFixture();
  portal.updatePortalPassword(id, { new_password: 'minhasenha1', force: true });
  const { code } = portal.requestStudentPasswordReset(doc);
  store.run('UPDATE members SET portal_invite_expires_at = ? WHERE id = ?', [Date.now() - 1, id]);
  assert.throws(() => portal.authenticateStudent(doc, code), /credencial inválidos/);
  assert.equal(portal.authenticateStudent(doc, 'minhasenha1').id, id);
});

test('Esqueci a senha: 5 erros invalidam o codigo sem afetar a senha antiga', async () => {
  const { portal, id, doc } = await createResetFixture();
  portal.updatePortalPassword(id, { new_password: 'minhasenha1', force: true });
  const { code } = portal.requestStudentPasswordReset(doc);
  for (let i = 0; i < 5; i += 1) {
    assert.throws(() => portal.authenticateStudent(doc, 'errada99'), /credencial inválidos/);
  }
  assert.throws(() => portal.authenticateStudent(doc, code), /credencial inválidos/);
  assert.equal(portal.authenticateStudent(doc, 'minhasenha1').id, id);
});

test('Esqueci a senha: aluno que ainda usa o codigo inicial recebe o mesmo codigo', async () => {
  const { portal, doc } = await createResetFixture();
  const { code } = portal.startStudentLogin(doc);
  assert.equal(portal.requestStudentPasswordReset(doc).code, code);
});

test('Recepcao gera nova senha do professor: senha antiga cai, codigo entra e o aluno segue igual', async () => {
  const { store, portal, id, doc } = await createResetFixture();
  const accessService = new AccessService(store);
  const authService = new AuthService(store);
  const prof = await accessService.createMember({
    name: 'Paula Prof', document: '11144477735', phone: '62999994444', access_role: 'instructor',
  });
  portal.updatePortalPassword(id, { new_password: 'senhaaluno1', force: true });
  const { code: firstCode } = portal.issueInvite(prof.id);
  assert.equal(portal.authenticateProfessor('11144477735', firstCode).id, prof.id);
  portal.updateProfessorPassword(prof.id, { new_password: 'senhaprof1', force: true });

  const sent = [];
  const app = express();
  app.use(express.json());
  app.use('/api', createApiRouter({
    store,
    accessService,
    gymService: new GymService(store),
    authService,
    studentPortalService: portal,
    whatsappService: { sendImmediate: async (_phone, message) => { sent.push(message); } },
  }));
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const reset = async (memberId) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/members/${memberId}/portal-reset-password`, { method: 'POST' });
    return { status: res.status, body: await res.json() };
  };
  try {
    const team = await reset(prof.id);
    assert.equal(team.status, 200);
    assert.match(team.body.code, /^[A-Z2-9]{6}$/);
    assert.match(sent[0], /Portal do Professor/);
    assert.throws(() => portal.authenticateProfessor('11144477735', 'senhaprof1'), /credencial inválidos/);
    assert.equal(portal.authenticateProfessor('11144477735', team.body.code).id, prof.id);
    assert.equal(portal.authenticateStudent(doc, 'senhaaluno1').id, id, 'a senha do aluno nao pode mudar');

    portal.updateProfessorPassword(prof.id, { new_password: 'senhaprof2', force: true });
    assert.equal(portal.authenticateProfessor('11144477735', 'senhaprof2').id, prof.id);
    assert.throws(() => portal.authenticateProfessor('11144477735', team.body.code), /credencial inválidos/);

    const student = await reset(id);
    assert.equal(student.status, 200);
    assert.match(student.body.code, /^\d{6}$/);
    assert.match(sent[1], /Portal do Aluno/);

    assert.equal((await reset(999999)).status, 404);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('Demonstração do exercício (GIF e vídeo) abre para aluno e professor mesmo com login admin ativo', async () => {
  const store = await DatabaseStore.create(null);
  const gymService = new GymService(store);
  const authService = new AuthService(store);
  authService.configure({ enabled: true, username: 'admin', password: 'admin-password' });

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ex-media-'));
  const gifFile = getExerciseGifFilename('flexao');
  fs.mkdirSync(path.join(dataDir, 'exercise-gifs'), { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'exercise-gifs', gifFile), Buffer.from('GIF89a-teste'));
  const videoDir = path.join(dataDir, 'exercise-videos');
  fs.mkdirSync(videoDir, { recursive: true });
  fs.writeFileSync(path.join(videoDir, 'demo.mp4'), Buffer.from('video-teste'));
  const { ExerciseVideos } = await import('../src/services/exerciseVideos.js');
  const { listExerciseCatalog } = await import('../src/services/exerciseCatalog.js');
  listExerciseCatalog(store);
  store.run("UPDATE exercise_catalog SET video_file = 'demo.mp4' WHERE key = 'flexao'");

  const app = express();
  app.use(express.json());
  app.use('/api', authService.middleware());
  app.use('/api', createApiRouter({ store, gymService, authService, dataDir, exerciseVideos: new ExerciseVideos(store, videoDir) }));
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    const gif = await fetch(`${baseUrl}/api/exercise-catalog/flexao/gif`);
    assert.equal(gif.status, 200);
    assert.equal(gif.headers.get('content-type'), 'image/gif');

    const video = await fetch(`${baseUrl}/api/exercise-catalog/flexao/video?v=mk2`);
    assert.equal(video.status, 200);
    assert.equal(video.headers.get('content-type'), 'video/mp4');

    // Só a leitura da demonstração é aberta: o restante continua exigindo login.
    assert.equal((await fetch(`${baseUrl}/api/exercise-catalog`)).status, 401);
    assert.equal((await fetch(`${baseUrl}/api/exercise-catalog/flexao/video`, { method: 'DELETE' })).status, 401);
    assert.equal((await fetch(`${baseUrl}/api/members`)).status, 401);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
