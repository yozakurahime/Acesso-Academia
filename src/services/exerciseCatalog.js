import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import '../../public/exercises.js';
import { hasVitalVideo } from './vitalImport.js';
import { getExerciseGifFilename } from './exerciseGifs.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
let extraVitalExercises = [];
let movekitMapKeys = null;
try {
  extraVitalExercises = JSON.parse(fs.readFileSync(path.resolve(__dirname, '..', 'config', 'vitalExtraCatalog.json'), 'utf8'));
} catch {
  extraVitalExercises = [];
}
try {
  movekitMapKeys = new Set(Object.keys(JSON.parse(fs.readFileSync(path.resolve(__dirname, '..', 'config', 'movekitMap.json'), 'utf8'))));
} catch {
  movekitMapKeys = null;
}

const baseExercises = globalThis.EXERCISE_LIBRARY.EXERCISE_CATALOG.filter(({ key }) => key !== 'custom');
const variants = [
  ['Peso corporal', 'Pernas', 'Agachamento com Peso Corporal|Agachamento Sumô sem Carga|Agachamento Isométrico na Parede|Agachamento Unilateral Assistido|Afundo Reverso|Afundo Lateral|Afundo Caminhando sem Carga|Passada Cruzada|Elevação de Panturrilhas no Solo|Salto Vertical|Agachamento com Salto'],
  ['Peso corporal', 'Peito', 'Flexão com Joelhos Apoiados|Flexão Diamante|Flexão Aberta|Flexão com Toque no Ombro|Flexão Archer|Flexão Pike'],
  ['Peso corporal', 'Abdômen', 'Prancha Lateral|Prancha Alta|Prancha com Toque no Ombro|Dead Bug|Bird Dog|Abdominal Bicicleta|Abdominal Reverso|Abdominal Canivete|Abdominal Oblíquo|Hollow Hold|Elevação de Pernas no Solo|Tesoura Abdominal|Flexão Lateral do Tronco no Solo'],
  ['Peso corporal', 'Glúteos', 'Ponte de Glúteos Unilateral|Abdução de Quadril Deitado|Extensão de Quadril em Quatro Apoios|Abdução de Quadril em Quatro Apoios'],
  ['Peso corporal', 'Cardio', 'Burpee|Marcha Estacionária|Corrida Estacionária|Elevação de Joelhos|Saltos Laterais|Skater Jump'],
  ['Peso corporal', 'Mobilidade', 'Gato e Vaca|Rotação Torácica de Lado|Mobilidade de Tornozelo na Parede|Rotação de Quadril 90/90|Alongamento de Flexores do Quadril|Alongamento de Panturrilha na Parede|Alongamento de Posteriores Sentado|Alongamento de Peitoral na Parede|Rotação de Tronco em Quatro Apoios'],
  ['Barra', 'Peito', 'Supino Inclinado com Barra|Supino Declinado com Barra|Supino com Pegada Fechada'],
  ['Barra', 'Pernas', 'Agachamento Costas com Barra|Agachamento Frontal com Barra|Agachamento Zercher|Afundo com Barra|Agachamento Búlgaro com Barra'],
  ['Barra', 'Posteriores', 'Levantamento Terra Convencional|Levantamento Terra Sumô|Levantamento Terra Romeno com Barra|Good Morning com Barra'],
  ['Barra', 'Costas', 'Remada Curvada com Barra|Remada Pendlay|Remada Cavalinho'],
  ['Barra', 'Ombros', 'Desenvolvimento Militar com Barra|Push Press com Barra|Remada Alta com Barra'],
  ['Barra', 'Glúteos', 'Hip Thrust com Barra|Ponte de Glúteos com Barra'],
  ['Barra', 'Bíceps', 'Rosca Direta com Barra Reta|Rosca Direta com Barra W|Rosca Inversa com Barra'],
  ['Barra', 'Tríceps', 'Tríceps Testa com Barra W'],
  ['Barra fixa', 'Costas', 'Barra Fixa Pronada|Barra Fixa Supinada|Barra Fixa Neutra|Remada Invertida|Depressão Escapular na Barra'],
  ['Barra fixa', 'Abdômen', 'Elevação de Joelhos na Barra|Elevação de Pernas na Barra'],
  ['Halteres', 'Peito', 'Supino Reto com Halteres|Supino Declinado com Halteres|Crucifixo Reto com Halteres|Crucifixo Inclinado com Halteres|Pullover com Halter'],
  ['Halteres', 'Costas', 'Remada Unilateral com Halter|Remada com Halteres no Banco Inclinado|Remada Curvada com Halteres'],
  ['Halteres', 'Ombros', 'Desenvolvimento Arnold|Elevação Frontal com Halteres|Crucifixo Inverso com Halteres|Encolhimento com Halteres'],
  ['Halteres', 'Pernas', 'Agachamento Goblet com Halter|Afundo com Halteres|Agachamento Búlgaro com Halteres|Subida no Banco com Halteres|Panturrilha em Pé com Halteres'],
  ['Halteres', 'Posteriores', 'Levantamento Romeno Unilateral com Halteres'],
  ['Halteres', 'Bíceps', 'Rosca Alternada com Halteres|Rosca Concentrada|Rosca no Banco Inclinado|Rosca Scott com Halter'],
  ['Halteres', 'Tríceps', 'Tríceps Francês com Halter|Tríceps Coice com Halter|Tríceps Testa com Halteres'],
  ['Halteres', 'Abdômen', 'Caminhada do Fazendeiro com Halteres|Caminhada Unilateral com Halter'],
  ['Máquina', 'Peito', 'Supino Horizontal na Máquina|Supino Inclinado na Máquina|Crucifixo no Peck Deck'],
  ['Máquina', 'Costas', 'Remada Articulada na Máquina|Puxada Articulada na Máquina|Barra Fixa Assistida no Graviton'],
  ['Máquina', 'Pernas', 'Leg Press Horizontal|Leg Press 45° Unilateral|Agachamento Hack|Agachamento no Smith|Cadeira Extensora Unilateral|Cadeira Adutora|Cadeira Abdutora|Panturrilha Sentada na Máquina|Panturrilha no Leg Press'],
  ['Máquina', 'Posteriores', 'Cadeira Flexora|Flexão de Joelhos em Pé na Máquina|Mesa Flexora Unilateral'],
  ['Máquina', 'Glúteos', 'Hip Thrust na Máquina|Coice na Máquina|Hip Thrust no Smith'],
  ['Máquina', 'Ombros', 'Desenvolvimento na Máquina|Elevação Lateral na Máquina|Crucifixo Inverso no Peck Deck'],
  ['Máquina', 'Braços', 'Rosca Scott na Máquina|Tríceps na Máquina|Paralelas Assistidas no Graviton'],
  ['Máquina', 'Abdômen', 'Abdominal na Máquina|Rotação de Tronco na Máquina'],
  ['Polia', 'Peito', 'Crucifixo na Polia Alta|Crucifixo na Polia Baixa|Supino em Pé na Polia'],
  ['Polia', 'Costas', 'Puxada Neutra na Polia|Puxada Supinada na Polia|Remada Baixa com Triângulo|Remada Unilateral na Polia|Pulldown de Braços Estendidos'],
  ['Polia', 'Ombros', 'Face Pull|Elevação Lateral na Polia|Crucifixo Inverso na Polia'],
  ['Polia', 'Braços', 'Rosca Direta na Polia|Rosca Bayesiana|Tríceps na Polia com Barra|Tríceps Unilateral na Polia|Tríceps Acima da Cabeça na Polia'],
  ['Polia', 'Glúteos', 'Coice na Polia|Abdução de Quadril na Polia|Pull Through na Polia'],
  ['Polia', 'Abdômen', 'Abdominal Ajoelhado na Polia|Pallof Press na Polia|Rotação Diagonal na Polia'],
  ['Elástico', 'Costas', 'Remada com Elástico|Puxada com Elástico|Abertura de Elástico à Frente'],
  ['Elástico', 'Ombros', 'Rotação Externa com Elástico|Rotação Interna com Elástico|Elevação Lateral com Elástico'],
  ['Elástico', 'Pernas', 'Agachamento com Miniband|Caminhada Lateral com Miniband|Caminhada Monstro com Miniband'],
  ['Elástico', 'Glúteos', 'Ponte de Glúteos com Miniband|Abdução tipo Concha com Miniband'],
  ['Elástico', 'Braços', 'Rosca Direta com Elástico|Tríceps com Elástico'],
  ['Kettlebell', 'Corpo inteiro', 'Swing com Kettlebell|Clean com Kettlebell|Snatch com Kettlebell|Levantamento Turco'],
  ['Kettlebell', 'Pernas', 'Agachamento Goblet com Kettlebell|Levantamento Terra com Kettlebell|Afundo com Kettlebell'],
  ['Banco ou step', 'Pernas', 'Subida no Step|Descida Controlada do Step|Agachamento Búlgaro sem Carga|Elevação de Panturrilha no Step'],
  ['Banco ou step', 'Peito', 'Flexão Inclinada no Banco|Flexão Declinada no Banco'],
  ['Suspensão', 'Corpo inteiro', 'Remada em Suspensão|Flexão em Suspensão|Agachamento em Suspensão|Afundo em Suspensão|Prancha em Suspensão'],
  ['Bola suíça', 'Corpo inteiro', 'Abdominal na Bola Suíça|Flexão de Joelhos na Bola Suíça|Prancha na Bola Suíça'],
  ['Aparelho de cardio', 'Cardio', 'Elíptico|Remo Ergométrico|Escada Ergométrica|Air Bike|Caminhada na Esteira|Esteira Inclinada'],
  ['Corda', 'Cardio', 'Pular Corda|Ondas Alternadas na Corda Naval|Ondas Simultâneas na Corda Naval'],
];

const normalized = (value) => value.normalize('NFD').replace(/\p{Diacritic}/gu, '').toLowerCase();
const slug = (value) => normalized(value).replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');
const seed = [
  ...baseExercises,
  ...variants.flatMap(([equipment, muscle_group, names]) =>
    names.split('|').map((name) => ({ key: 'lib_' + slug(name), name, muscle_group, equipment }))),
  ...extraVitalExercises,
].filter(({ key }) => !movekitMapKeys || movekitMapKeys.has(key));

export function seedExerciseCatalog(store) {
  store.transaction(() => {
    for (const { key, name, muscle_group, equipment, tips } of seed) {
      store.run(`INSERT OR IGNORE INTO exercise_catalog (key, name, muscle_group, equipment, tips, uses_equipment)
        VALUES (?, ?, ?, ?, ?, ?)`,
      [key, name, muscle_group, equipment, tips || '', Number(!['Peso corporal', 'Colchonete'].includes(equipment))]);
    }
    if (movekitMapKeys) {
      const rows = store.all("SELECT key FROM exercise_catalog WHERE video_file IS NULL AND key NOT LIKE 'ox_%'");
      for (const row of rows) {
        if (!movekitMapKeys.has(row.key) && !store.get('SELECT 1 FROM workout_exercises WHERE exercise_key = ? LIMIT 1', [row.key])) {
          store.run('DELETE FROM exercise_catalog WHERE key = ?', [row.key]);
        }
      }
    }
  });
}

export function listExerciseCatalog(store) {
  return store.all(`SELECT key, name, muscle_group, equipment, tips, uses_equipment,
    video_file IS NOT NULL AS has_video FROM exercise_catalog ORDER BY name COLLATE NOCASE`)
    .map((entry) => ({
      ...entry,
      has_video: entry.has_video || hasVitalVideo(entry.key) ? 1 : 0,
      has_gif: getExerciseGifFilename(entry.key) ? 1 : 0,
    }));
}

export function saveCatalogExercise(store, data, key) {
  const name = String(data?.name ?? '').trim();
  const group = String(data?.muscle_group ?? '').trim();
  const equipment = String(data?.equipment ?? '').trim();
  const tips = String(data?.tips ?? '').trim();
  const usesEquipment = data?.uses_equipment;
  if (!name || !group || name.length > 120 || group.length > 80 || equipment.length > 100 || tips.length > 1200) {
    throw new Error('Informe um nome e um grupo muscular válidos.');
  }
  if (typeof usesEquipment !== 'boolean' || (usesEquipment && !equipment)) {
    throw new Error('Indique se o exercício usa equipamento e preencha qual, quando aplicável.');
  }
  if (store.all('SELECT key, name FROM exercise_catalog').some((entry) => entry.key !== key && normalized(entry.name) === normalized(name))) {
    throw new Error('Já existe um exercício com esse nome.');
  }
  const values = [name, group, usesEquipment ? equipment : 'Peso corporal', tips, Number(usesEquipment)];
  if (key) {
    const changed = store.run(`UPDATE exercise_catalog SET name = ?, muscle_group = ?, equipment = ?, tips = ?, uses_equipment = ?
      WHERE key = ?`, [...values, key]).changes;
    if (!changed) throw new Error('Exercício não encontrado.');
  } else {
    const baseKey = 'ox_' + (slug(name).slice(0, 100) || 'exercicio');
    key = baseKey;
    for (let suffix = 2; store.get('SELECT 1 FROM exercise_catalog WHERE key = ?', [key]); suffix++) key = baseKey + '_' + suffix;
    store.run('INSERT INTO exercise_catalog (key, name, muscle_group, equipment, tips, uses_equipment) VALUES (?, ?, ?, ?, ?, ?)', [key, ...values]);
  }
  return listExerciseCatalog(store).find((entry) => entry.key === key);
}

export const DEFAULT_WORKOUT_TEMPLATES = [
  // --- PACOTE ABC (MANTIDO) ---
  {
    title: 'ABC - A: Peito, Ombro e Tríceps (Hipertrofia)',
    goal: 'Hipertrofia e força de empurrar (Intermediário)',
    notes: 'Controle a fase excêntrica (descida) em 2 segundos.',
    exercises: [
      { key: 'supino_reto', sets: 4, reps: '8 a 12', rest_seconds: 90 },
      { key: 'lib_supino_inclinado_com_barra', sets: 3, reps: '8 a 12', rest_seconds: 75 },
      { key: 'lib_crucifixo_no_peck_deck', sets: 3, reps: '12 a 15', rest_seconds: 60 },
      { key: 'desenvolvimento', sets: 3, reps: '10 a 12', rest_seconds: 75 },
      { key: 'elevacao_lateral', sets: 3, reps: '12 a 15', rest_seconds: 60 },
      { key: 'triceps_pulley', sets: 3, reps: '10 a 12', rest_seconds: 60 },
      { key: 'triceps_testa', sets: 3, reps: '10 a 12', rest_seconds: 60 },
    ],
  },
  {
    title: 'ABC - B: Costas e Bíceps (Hipertrofia)',
    goal: 'Hipertrofia de dorsais, posterior de ombro e bíceps (Intermediário)',
    notes: 'Evite balançar o tronco; puxe com os cotovelos.',
    exercises: [
      { key: 'puxada_frente', sets: 4, reps: '8 a 12', rest_seconds: 75 },
      { key: 'remada_baixa', sets: 4, reps: '10 a 12', rest_seconds: 75 },
      { key: 'lib_remada_curvada_com_barra', sets: 3, reps: '8 a 10', rest_seconds: 90 },
      { key: 'lib_face_pull', sets: 3, reps: '12 a 15', rest_seconds: 60 },
      { key: 'rosca_direta', sets: 3, reps: '10 a 12', rest_seconds: 60 },
      { key: 'rosca_martelo', sets: 3, reps: '10 a 12', rest_seconds: 60 },
      { key: 'lib_rosca_scott_na_maquina', sets: 3, reps: '10 a 12', rest_seconds: 60 },
    ],
  },
  {
    title: 'ABC - C: Pernas e Panturrilha (Hipertrofia)',
    goal: 'Força e volume de membros inferiores (Intermediário)',
    notes: 'Mantenha joelhos alinhados aos pés e coluna neutra.',
    exercises: [
      { key: 'agachamento', sets: 4, reps: '8 a 12', rest_seconds: 90 },
      { key: 'leg_press', sets: 4, reps: '10 a 12', rest_seconds: 90 },
      { key: 'cadeira_extensora', sets: 3, reps: '12 a 15', rest_seconds: 60 },
      { key: 'lib_cadeira_flexora', sets: 3, reps: '12 a 15', rest_seconds: 60 },
      { key: 'levantamento_romeno', sets: 3, reps: '10 a 12', rest_seconds: 75 },
      { key: 'lib_cadeira_abdutora', sets: 3, reps: '15', rest_seconds: 60 },
      { key: 'panturrilha', sets: 4, reps: '15 a 20', rest_seconds: 45 },
    ],
  },

  // --- PACOTE ABCDE (MANTIDO) ---
  {
    title: 'ABCDE - A: Peito e Abdômen (Avançado)',
    goal: 'Hipertrofia máxima de peitoral e core (Avançado)',
    notes: 'Alta intensidade com progressão de carga semanal.',
    exercises: [
      { key: 'supino_reto', sets: 4, reps: '6 a 10', rest_seconds: 90 },
      { key: 'lib_supino_inclinado_com_barra', sets: 4, reps: '8 a 12', rest_seconds: 90 },
      { key: 'lib_supino_reto_com_halteres', sets: 3, reps: '10 a 12', rest_seconds: 75 },
      { key: 'lib_crucifixo_inclinado_com_halteres', sets: 3, reps: '12', rest_seconds: 60 },
      { key: 'lib_crucifixo_na_polia_alta', sets: 3, reps: '12 a 15', rest_seconds: 60 },
      { key: 'lib_abdominal_ajoelhado_na_polia', sets: 4, reps: '12 a 15', rest_seconds: 60 },
      { key: 'lib_abdominal_reverso', sets: 3, reps: '15', rest_seconds: 45 },
    ],
  },
  {
    title: 'ABCDE - B: Costas e Trapézio (Avançado)',
    goal: 'Largura e densidade dorsal + trapézio (Avançado)',
    notes: 'Controle o retorno do peso sem soltar os ombros.',
    exercises: [
      { key: 'barra_fixa', sets: 4, reps: '6 a 10', rest_seconds: 90 },
      { key: 'lib_remada_curvada_com_barra', sets: 4, reps: '8 a 10', rest_seconds: 90 },
      { key: 'puxada_frente', sets: 4, reps: '10 a 12', rest_seconds: 75 },
      { key: 'lib_remada_unilateral_com_halter', sets: 3, reps: '10 a 12', rest_seconds: 60 },
      { key: 'lib_remada_cavalinho', sets: 3, reps: '10 a 12', rest_seconds: 75 },
      { key: 'lib_encolhimento_com_halteres', sets: 4, reps: '12 a 15', rest_seconds: 60 },
    ],
  },
  {
    title: 'ABCDE - C: Pernas Completo (Avançado)',
    goal: 'Hipertrofia intensa de quadríceps, posteriores e panturrilha (Avançado)',
    notes: 'Amplitude máxima preservando a lombar.',
    exercises: [
      { key: 'agachamento', sets: 4, reps: '6 a 10', rest_seconds: 120 },
      { key: 'lib_agachamento_hack', sets: 4, reps: '8 a 12', rest_seconds: 90 },
      { key: 'leg_press', sets: 4, reps: '10 a 12', rest_seconds: 90 },
      { key: 'cadeira_extensora', sets: 3, reps: '12 a 15', rest_seconds: 60 },
      { key: 'levantamento_romeno', sets: 4, reps: '8 a 12', rest_seconds: 90 },
      { key: 'lib_cadeira_flexora', sets: 4, reps: '12 a 15', rest_seconds: 60 },
      { key: 'lib_panturrilha_em_pe_com_halteres', sets: 4, reps: '15 a 20', rest_seconds: 45 },
    ],
  },
  {
    title: 'ABCDE - D: Ombros e Abdômen (Avançado)',
    goal: 'Desenvolvimento completo de deltoides e core (Avançado)',
    notes: 'Evite elevar os ombros em direção às orelhas nas elevações.',
    exercises: [
      { key: 'lib_desenvolvimento_militar_com_barra', sets: 4, reps: '8 a 10', rest_seconds: 90 },
      { key: 'lib_desenvolvimento_arnold', sets: 3, reps: '10 a 12', rest_seconds: 75 },
      { key: 'elevacao_lateral', sets: 4, reps: '12 a 15', rest_seconds: 60 },
      { key: 'lib_elevacao_lateral_na_polia', sets: 3, reps: '12 a 15', rest_seconds: 45 },
      { key: 'lib_elevacao_frontal_com_halteres', sets: 3, reps: '12', rest_seconds: 60 },
      { key: 'lib_crucifixo_inverso_com_halteres', sets: 4, reps: '12 a 15', rest_seconds: 60 },
      { key: 'prancha', sets: 3, reps: '45 s', rest_seconds: 45 },
      { key: 'lib_abdominal_obliquo', sets: 3, reps: '20', rest_seconds: 45 },
    ],
  },
  {
    title: 'ABCDE - E: Braços - Bíceps e Tríceps (Avançado)',
    goal: 'Foco total em volume e definição de braços (Avançado)',
    notes: 'Mantenha os cotovelos fixos ao lado do corpo.',
    exercises: [
      { key: 'rosca_direta', sets: 4, reps: '8 a 12', rest_seconds: 60 },
      { key: 'lib_rosca_no_banco_inclinado', sets: 3, reps: '10 a 12', rest_seconds: 60 },
      { key: 'rosca_martelo', sets: 3, reps: '10 a 12', rest_seconds: 60 },
      { key: 'lib_rosca_concentrada', sets: 3, reps: '12', rest_seconds: 45 },
      { key: 'triceps_testa', sets: 4, reps: '8 a 12', rest_seconds: 60 },
      { key: 'lib_triceps_frances_com_halter', sets: 3, reps: '10 a 12', rest_seconds: 60 },
      { key: 'triceps_pulley', sets: 3, reps: '12 a 15', rest_seconds: 45 },
      { key: 'lib_triceps_coice_com_halter', sets: 3, reps: '12 a 15', rest_seconds: 45 },
    ],
  },

  // --- INICIANTE MASCULINO (ABC) ---
  {
    title: 'Iniciante Masc - A: Peito, Ombro e Tríceps',
    goal: 'Adaptação e base muscular de empurrar (Iniciante Masculino)',
    notes: 'Cargas leves a moderadas nas primeiras 4 semanas, focando na execução.',
    exercises: [
      { key: 'lib_supino_horizontal_na_maquina', sets: 3, reps: '12 a 15', rest_seconds: 60 },
      { key: 'lib_supino_inclinado_na_maquina', sets: 3, reps: '12 a 15', rest_seconds: 60 },
      { key: 'lib_crucifixo_no_peck_deck', sets: 3, reps: '12 a 15', rest_seconds: 60 },
      { key: 'lib_desenvolvimento_na_maquina', sets: 3, reps: '12 a 15', rest_seconds: 60 },
      { key: 'elevacao_lateral', sets: 3, reps: '12 a 15', rest_seconds: 45 },
      { key: 'triceps_pulley', sets: 3, reps: '12 a 15', rest_seconds: 45 },
    ],
  },
  {
    title: 'Iniciante Masc - B: Costas, Bíceps e Abdômen',
    goal: 'Adaptação de puxar, postura e core (Iniciante Masculino)',
    notes: 'Mantenha o peito aberto e puxe com os cotovelos sem balançar o tronco.',
    exercises: [
      { key: 'puxada_frente', sets: 3, reps: '12 a 15', rest_seconds: 60 },
      { key: 'remada_baixa', sets: 3, reps: '12 a 15', rest_seconds: 60 },
      { key: 'lib_remada_articulada_na_maquina', sets: 3, reps: '12 a 15', rest_seconds: 60 },
      { key: 'rosca_direta', sets: 3, reps: '12 a 15', rest_seconds: 45 },
      { key: 'rosca_martelo', sets: 3, reps: '12 a 15', rest_seconds: 45 },
      { key: 'abdominal_supra', sets: 3, reps: '15', rest_seconds: 45 },
      { key: 'prancha', sets: 3, reps: '25 a 30 s', rest_seconds: 45 },
    ],
  },
  {
    title: 'Iniciante Masc - C: Pernas Completo',
    goal: 'Fortalecimento geral de pernas e panturrilha (Iniciante Masculino)',
    notes: 'Respeite a amplitude confortável nos joelhos e coluna neutra.',
    exercises: [
      { key: 'lib_agachamento_goblet_com_halter', sets: 3, reps: '12 a 15', rest_seconds: 75 },
      { key: 'leg_press', sets: 3, reps: '12 a 15', rest_seconds: 75 },
      { key: 'cadeira_extensora', sets: 3, reps: '12 a 15', rest_seconds: 60 },
      { key: 'lib_cadeira_flexora', sets: 3, reps: '12 a 15', rest_seconds: 60 },
      { key: 'lib_cadeira_abdutora', sets: 3, reps: '15', rest_seconds: 45 },
      { key: 'panturrilha', sets: 3, reps: '15 a 20', rest_seconds: 45 },
    ],
  },

  // --- INICIANTE FEMININO (ABC - MAIS TREINOS DE PERNA) ---
  {
    title: 'Iniciante Fem - A: Quadríceps e Glúteos',
    goal: 'Adaptação de membros inferiores com foco anterior e glúteos (Iniciante Feminino)',
    notes: 'Foque na postura e controle da descida sem tirar os calcanhares do apoio.',
    exercises: [
      { key: 'lib_agachamento_goblet_com_halter', sets: 3, reps: '12 a 15', rest_seconds: 75 },
      { key: 'leg_press', sets: 3, reps: '12 a 15', rest_seconds: 75 },
      { key: 'cadeira_extensora', sets: 3, reps: '12 a 15', rest_seconds: 60 },
      { key: 'lib_cadeira_adutora', sets: 3, reps: '15', rest_seconds: 45 },
      { key: 'lib_cadeira_abdutora', sets: 3, reps: '15', rest_seconds: 45 },
      { key: 'panturrilha', sets: 3, reps: '15 a 20', rest_seconds: 45 },
    ],
  },
  {
    title: 'Iniciante Fem - B: Superiores e Abdômen',
    goal: 'Tonificação de costas, ombros, braços e core (Iniciante Feminino)',
    notes: 'Movimentos controlados com foco em postura e estabilidade.',
    exercises: [
      { key: 'puxada_frente', sets: 3, reps: '12 a 15', rest_seconds: 60 },
      { key: 'remada_baixa', sets: 3, reps: '12 a 15', rest_seconds: 60 },
      { key: 'lib_supino_horizontal_na_maquina', sets: 3, reps: '12 a 15', rest_seconds: 60 },
      { key: 'elevacao_lateral', sets: 3, reps: '12 a 15', rest_seconds: 45 },
      { key: 'triceps_pulley', sets: 3, reps: '12 a 15', rest_seconds: 45 },
      { key: 'rosca_direta', sets: 3, reps: '12 a 15', rest_seconds: 45 },
      { key: 'abdominal_supra', sets: 3, reps: '15', rest_seconds: 45 },
      { key: 'prancha', sets: 3, reps: '25 a 30 s', rest_seconds: 45 },
    ],
  },
  {
    title: 'Iniciante Fem - C: Posteriores e Glúteos',
    goal: 'Adaptação de posteriores de coxa e glúteos (Iniciante Feminino)',
    notes: 'Mantenha a lombar neutra no levantamento romeno e contraia o glúteo no topo.',
    exercises: [
      { key: 'lib_hip_thrust_na_maquina', sets: 3, reps: '12 a 15', rest_seconds: 75 },
      { key: 'lib_cadeira_flexora', sets: 3, reps: '12 a 15', rest_seconds: 60 },
      { key: 'levantamento_romeno', sets: 3, reps: '12', rest_seconds: 75 },
      { key: 'avanco', sets: 3, reps: '10 por lado', rest_seconds: 60 },
      { key: 'lib_coice_na_maquina', sets: 3, reps: '12 a 15', rest_seconds: 45 },
      { key: 'lib_panturrilha_sentada_na_maquina', sets: 3, reps: '15 a 20', rest_seconds: 45 },
    ],
  },

  // --- INTERMEDIÁRIO MASCULINO (ABC) ---
  {
    title: 'Intermediário Masc - A: Peito, Ombro e Tríceps',
    goal: 'Hipertrofia e progressão de carga em empurrar (Intermediário Masculino)',
    notes: 'Controle a fase excêntrica em 2 segundos e mantenha escápulas firmes.',
    exercises: [
      { key: 'supino_reto', sets: 4, reps: '8 a 12', rest_seconds: 90 },
      { key: 'lib_supino_inclinado_com_barra', sets: 3, reps: '8 a 12', rest_seconds: 75 },
      { key: 'lib_crucifixo_no_peck_deck', sets: 3, reps: '12 a 15', rest_seconds: 60 },
      { key: 'desenvolvimento', sets: 3, reps: '10 a 12', rest_seconds: 75 },
      { key: 'elevacao_lateral', sets: 4, reps: '12 a 15', rest_seconds: 60 },
      { key: 'triceps_pulley', sets: 3, reps: '10 a 12', rest_seconds: 60 },
      { key: 'triceps_testa', sets: 3, reps: '10 a 12', rest_seconds: 60 },
    ],
  },
  {
    title: 'Intermediário Masc - B: Costas, Bíceps e Abdômen',
    goal: 'Largura e espessura dorsal, bíceps e core (Intermediário Masculino)',
    notes: 'Puxe com os cotovelos e evite roubar com a lombar.',
    exercises: [
      { key: 'puxada_frente', sets: 4, reps: '8 a 12', rest_seconds: 75 },
      { key: 'remada_baixa', sets: 4, reps: '10 a 12', rest_seconds: 75 },
      { key: 'lib_remada_curvada_com_barra', sets: 3, reps: '8 a 10', rest_seconds: 90 },
      { key: 'lib_face_pull', sets: 3, reps: '12 a 15', rest_seconds: 60 },
      { key: 'rosca_direta', sets: 3, reps: '10 a 12', rest_seconds: 60 },
      { key: 'rosca_martelo', sets: 3, reps: '10 a 12', rest_seconds: 60 },
      { key: 'lib_abdominal_ajoelhado_na_polia', sets: 3, reps: '15', rest_seconds: 45 },
    ],
  },
  {
    title: 'Intermediário Masc - C: Pernas e Panturrilha',
    goal: 'Força e hipertrofia completa de pernas (Intermediário Masculino)',
    notes: 'Amplitude completa preservando joelhos e lombar.',
    exercises: [
      { key: 'agachamento', sets: 4, reps: '8 a 12', rest_seconds: 90 },
      { key: 'leg_press', sets: 4, reps: '10 a 12', rest_seconds: 90 },
      { key: 'cadeira_extensora', sets: 3, reps: '12 a 15', rest_seconds: 60 },
      { key: 'lib_cadeira_flexora', sets: 3, reps: '12 a 15', rest_seconds: 60 },
      { key: 'levantamento_romeno', sets: 3, reps: '10 a 12', rest_seconds: 75 },
      { key: 'panturrilha', sets: 4, reps: '15 a 20', rest_seconds: 45 },
    ],
  },

  // --- INTERMEDIÁRIO FEMININO (ABC - MAIS TREINOS DE PERNA) ---
  {
    title: 'Intermediário Fem - A: Quadríceps e Glúteos',
    goal: 'Hipertrofia de quadríceps e glúteos (Intermediário Feminino)',
    notes: 'Cadência controlada na descida e amplitude máxima.',
    exercises: [
      { key: 'agachamento', sets: 4, reps: '8 a 12', rest_seconds: 90 },
      { key: 'leg_press', sets: 4, reps: '10 a 12', rest_seconds: 90 },
      { key: 'lib_agachamento_bulgaro_com_halteres', sets: 3, reps: '10 por lado', rest_seconds: 75 },
      { key: 'cadeira_extensora', sets: 3, reps: '12 a 15', rest_seconds: 60 },
      { key: 'lib_cadeira_adutora', sets: 3, reps: '15', rest_seconds: 45 },
      { key: 'lib_cadeira_abdutora', sets: 4, reps: '15', rest_seconds: 45 },
      { key: 'panturrilha', sets: 3, reps: '15 a 20', rest_seconds: 45 },
    ],
  },
  {
    title: 'Intermediário Fem - B: Superiores e Abdômen',
    goal: 'Definição e força de superiores e core (Intermediário Feminino)',
    notes: 'Equilibre postura de costas e ombros com definição de braços.',
    exercises: [
      { key: 'puxada_frente', sets: 3, reps: '10 a 12', rest_seconds: 75 },
      { key: 'remada_baixa', sets: 3, reps: '10 a 12', rest_seconds: 75 },
      { key: 'lib_supino_reto_com_halteres', sets: 3, reps: '10 a 12', rest_seconds: 75 },
      { key: 'desenvolvimento', sets: 3, reps: '10 a 12', rest_seconds: 60 },
      { key: 'elevacao_lateral', sets: 3, reps: '12 a 15', rest_seconds: 45 },
      { key: 'triceps_pulley', sets: 3, reps: '12', rest_seconds: 45 },
      { key: 'rosca_direta', sets: 3, reps: '12', rest_seconds: 45 },
      { key: 'prancha', sets: 3, reps: '40 s', rest_seconds: 45 },
    ],
  },
  {
    title: 'Intermediário Fem - C: Posteriores e Glúteos',
    goal: 'Volume e definição de glúteos e posteriores (Intermediário Feminino)',
    notes: 'Segure 1 segundo no pico de contração do hip thrust e coice.',
    exercises: [
      { key: 'lib_hip_thrust_com_barra', sets: 4, reps: '10 a 12', rest_seconds: 90 },
      { key: 'levantamento_romeno', sets: 4, reps: '10 a 12', rest_seconds: 75 },
      { key: 'lib_cadeira_flexora', sets: 4, reps: '12 a 15', rest_seconds: 60 },
      { key: 'lib_afundo_com_halteres', sets: 3, reps: '10 por lado', rest_seconds: 75 },
      { key: 'lib_coice_na_polia', sets: 3, reps: '12 a 15', rest_seconds: 45 },
      { key: 'lib_cadeira_abdutora', sets: 3, reps: '15 a 20', rest_seconds: 45 },
      { key: 'lib_panturrilha_sentada_na_maquina', sets: 3, reps: '15 a 20', rest_seconds: 45 },
    ],
  },

  // --- AVANÇADO MASCULINO (ABC) ---
  {
    title: 'Avançado Masc - A: Peito, Ombro e Tríceps',
    goal: 'Hipertrofia máxima e força de empurrar (Avançado Masculino)',
    notes: 'Alta intensidade, progressão de carga e controle excêntrico.',
    exercises: [
      { key: 'supino_reto', sets: 4, reps: '6 a 10', rest_seconds: 90 },
      { key: 'lib_supino_inclinado_com_barra', sets: 4, reps: '8 a 12', rest_seconds: 90 },
      { key: 'lib_crucifixo_na_polia_alta', sets: 3, reps: '12 a 15', rest_seconds: 60 },
      { key: 'lib_desenvolvimento_militar_com_barra', sets: 4, reps: '8 a 10', rest_seconds: 90 },
      { key: 'lib_elevacao_lateral_na_polia', sets: 4, reps: '12 a 15', rest_seconds: 45 },
      { key: 'lib_triceps_testa_com_barra_w', sets: 4, reps: '8 a 12', rest_seconds: 60 },
      { key: 'triceps_pulley', sets: 3, reps: '12 a 15', rest_seconds: 45 },
    ],
  },
  {
    title: 'Avançado Masc - B: Costas, Bíceps e Abdômen',
    goal: 'Densidade dorsal, bíceps e core forte (Avançado Masculino)',
    notes: 'Controle total do movimento sem soltar as escápulas.',
    exercises: [
      { key: 'lib_barra_fixa_pronada', sets: 4, reps: '6 a 10', rest_seconds: 90 },
      { key: 'lib_remada_curvada_com_barra', sets: 4, reps: '8 a 10', rest_seconds: 90 },
      { key: 'puxada_frente', sets: 4, reps: '10 a 12', rest_seconds: 75 },
      { key: 'lib_remada_unilateral_com_halter', sets: 3, reps: '10 a 12', rest_seconds: 60 },
      { key: 'rosca_direta', sets: 4, reps: '8 a 12', rest_seconds: 60 },
      { key: 'rosca_martelo', sets: 3, reps: '10 a 12', rest_seconds: 60 },
      { key: 'lib_elevacao_de_pernas_na_barra', sets: 4, reps: '12 a 15', rest_seconds: 45 },
    ],
  },
  {
    title: 'Avançado Masc - C: Pernas Intenso',
    goal: 'Volume e carga máxima para membros inferiores (Avançado Masculino)',
    notes: 'Descanso adequado nas séries pesadas mantendo a técnica.',
    exercises: [
      { key: 'agachamento', sets: 4, reps: '6 a 10', rest_seconds: 120 },
      { key: 'lib_agachamento_hack', sets: 4, reps: '8 a 12', rest_seconds: 90 },
      { key: 'leg_press', sets: 4, reps: '10 a 12', rest_seconds: 90 },
      { key: 'cadeira_extensora', sets: 4, reps: '12 a 15', rest_seconds: 60 },
      { key: 'lib_levantamento_terra_romeno_com_barra', sets: 4, reps: '8 a 10', rest_seconds: 90 },
      { key: 'lib_cadeira_flexora', sets: 4, reps: '12 a 15', rest_seconds: 60 },
      { key: 'panturrilha', sets: 4, reps: '15 a 20', rest_seconds: 45 },
    ],
  },

  // --- AVANÇADO FEMININO (ABC - MAIS TREINOS DE PERNA) ---
  {
    title: 'Avançado Fem - A: Quadríceps e Glúteos',
    goal: 'Hipertrofia intensa de quadríceps e glúteos (Avançado Feminino)',
    notes: 'Amplitude máxima e progressão de carga mantendo controle de joelhos.',
    exercises: [
      { key: 'agachamento', sets: 4, reps: '8 a 10', rest_seconds: 120 },
      { key: 'lib_agachamento_hack', sets: 4, reps: '10 a 12', rest_seconds: 90 },
      { key: 'lib_leg_press_45_unilateral', sets: 3, reps: '10 a 12', rest_seconds: 75 },
      { key: 'lib_agachamento_bulgaro_com_halteres', sets: 3, reps: '10 por lado', rest_seconds: 75 },
      { key: 'cadeira_extensora', sets: 4, reps: '12 a 15', rest_seconds: 60 },
      { key: 'lib_cadeira_abdutora', sets: 4, reps: '15', rest_seconds: 45 },
      { key: 'panturrilha', sets: 4, reps: '15 a 20', rest_seconds: 45 },
    ],
  },
  {
    title: 'Avançado Fem - B: Superiores e Abdômen',
    goal: 'Força, postura e definição de superiores e core (Avançado Feminino)',
    notes: 'Mantenha intensidade alta e pausas curtas entre séries.',
    exercises: [
      { key: 'puxada_frente', sets: 4, reps: '8 a 12', rest_seconds: 75 },
      { key: 'lib_remada_unilateral_com_halter', sets: 3, reps: '10 a 12', rest_seconds: 60 },
      { key: 'lib_pulldown_de_bracos_estendidos', sets: 3, reps: '12 a 15', rest_seconds: 60 },
      { key: 'lib_supino_reto_com_halteres', sets: 3, reps: '10 a 12', rest_seconds: 75 },
      { key: 'lib_desenvolvimento_arnold', sets: 3, reps: '10 a 12', rest_seconds: 60 },
      { key: 'lib_elevacao_lateral_na_polia', sets: 4, reps: '12 a 15', rest_seconds: 45 },
      { key: 'lib_triceps_frances_com_halter', sets: 3, reps: '12', rest_seconds: 45 },
      { key: 'lib_abdominal_ajoelhado_na_polia', sets: 4, reps: '15', rest_seconds: 45 },
    ],
  },
  {
    title: 'Avançado Fem - C: Posteriores e Glúteos',
    goal: 'Hipertrofia máxima de glúteos e posteriores (Avançado Feminino)',
    notes: 'Pausa de 1 segundo no pico de contração e descida controlada.',
    exercises: [
      { key: 'lib_hip_thrust_com_barra', sets: 4, reps: '8 a 12', rest_seconds: 90 },
      { key: 'lib_levantamento_terra_sumo', sets: 4, reps: '8 a 10', rest_seconds: 90 },
      { key: 'lib_levantamento_terra_romeno_com_barra', sets: 4, reps: '8 a 12', rest_seconds: 90 },
      { key: 'lib_mesa_flexora_unilateral', sets: 3, reps: '12', rest_seconds: 60 },
      { key: 'lib_cadeira_flexora', sets: 3, reps: '12 a 15', rest_seconds: 60 },
      { key: 'lib_coice_na_polia', sets: 4, reps: '12 a 15', rest_seconds: 45 },
      { key: 'lib_cadeira_abdutora', sets: 4, reps: '15 a 20', rest_seconds: 45 },
    ],
  },
];

export function seedDefaultWorkoutTemplates(store) {
  const existingTitles = new Set(
    store.all('SELECT title FROM workout_templates').map((row) => String(row.title || '').trim().toLowerCase()),
  );
  const catalogByKey = new Map(
    store.all('SELECT key, name, muscle_group FROM exercise_catalog').map((row) => [row.key, row]),
  );
  let inserted = 0;
  for (const tpl of DEFAULT_WORKOUT_TEMPLATES) {
    if (existingTitles.has(tpl.title.toLowerCase())) continue;
    const rows = tpl.exercises
      .map((item) => {
        const meta = catalogByKey.get(item.key);
        if (!meta) return null;
        return {
          exercise_key: meta.key,
          exercise_name: meta.name,
          muscle_group: meta.muscle_group,
          sets: item.sets,
          reps: item.reps,
          rest_seconds: item.rest_seconds,
          load_kg: null,
          notes: null,
        };
      })
      .filter(Boolean);
    if (!rows.length) continue;
    store.run(
      'INSERT INTO workout_templates (title, goal, notes, exercises) VALUES (?, ?, ?, ?)',
      [tpl.title, tpl.goal, tpl.notes, JSON.stringify(rows)],
    );
    inserted += 1;
  }
  return inserted;
}
