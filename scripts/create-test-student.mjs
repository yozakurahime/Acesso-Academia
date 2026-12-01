import path from 'node:path';
import { DatabaseStore } from '../src/db.js';
import { GymService } from '../src/services/gymService.js';
import { StudentPortalService } from '../src/services/studentPortalService.js';
import { seedDefaultWorkoutTemplates } from '../src/services/exerciseCatalog.js';

const dataDir = path.resolve(process.env.DATA_DIR || './data');
const dbPath = path.resolve(process.env.DB_PATH || path.join(dataDir, 'acesso.sqlite'));

const store = await DatabaseStore.create(dbPath);
seedDefaultWorkoutTemplates(store);

const gymService = new GymService(store);
const portal = new StudentPortalService(store, gymService);

const existing = store.get(
  "SELECT id FROM members WHERE access_role = 'student' AND LOWER(TRIM(COALESCE(document, ''))) = 'testeadmin'",
);

let memberId;
if (existing) {
  memberId = existing.id;
  store.run(
    "UPDATE members SET status = 'active', updated_at = datetime('now', 'localtime') WHERE id = ?",
    [memberId],
  );
} else {
  memberId = store.run(
    "INSERT INTO members (name, document, access_role, status) VALUES ('Aluno Teste', 'TesteAdmin', 'student', 'active')",
  ).lastInsertRowid;
}

portal.updatePortalPassword(memberId, { new_password: 'TesteSenha', force: true });

const templates = gymService.listWorkoutTemplates();
const currentWorkouts = new Set(
  store.all('SELECT title FROM workouts WHERE member_id = ?', [memberId]).map((w) => String(w.title || '').trim().toLowerCase()),
);

let added = 0;
for (const tpl of templates) {
  if (currentWorkouts.has(String(tpl.title || '').trim().toLowerCase())) continue;
  gymService.createWorkout({
    member_id: memberId,
    title: tpl.title,
    goal: tpl.goal,
    notes: tpl.notes,
    exercises: tpl.exercises,
  });
  added += 1;
}

store.save();
console.log(`Conta teste pronta! ID=${memberId}, login=TesteAdmin, senha=TesteSenha, treinos adicionados=${added}, total=${templates.length}`);
