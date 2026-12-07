// Regra de vínculo automático de check-in TotalPass em turmas aquáticas (Natação / Hidroginástica) por dia e horário.

const DAY_INDEX = {
  dom: 0,
  seg: 1,
  ter: 2,
  qua: 3,
  qui: 4,
  sex: 5,
  sab: 6,
};

function normalizeText(value) {
  return String(value || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

export function isAquaticModalityName(name) {
  const norm = normalizeText(name);
  if (!norm) return false;
  return /\b(natacao|hidroginastica|hidro|aquatic[ao]s?|piscina)\b/.test(norm)
    || norm.includes('natacao')
    || norm.includes('hidro')
    || norm.includes('aquatic');
}

export function isExplicitlyNonAquaticModality(text) {
  const norm = normalizeText(text);
  if (!norm) return false;
  if (isAquaticModalityName(norm)) return false;
  return /\b(musculacao|pilates|jiu|jiu-jitsu|funcional|danca|luta|muay|boxe|spinning|cross)\b/.test(norm);
}

/**
 * Faz parsing de strings de horário como:
 * "Seg/Qua/Sex 08:00", "Ter/Qui 18:00", "Seg a Sex 06:00", "Seg a Sáb 17:00"
 */
export function parseClassSchedule(scheduleText) {
  const norm = normalizeText(scheduleText);
  if (!norm) return { days: [], startMinutes: null };

  const days = new Set();

  // Intervalos como "seg a sex", "seg a sab", "ter a qui"
  const rangeRegex = /\b(dom|seg|ter|qua|qui|sex|sab)[a-z-]*\s+a\s+(dom|seg|ter|qua|qui|sex|sab)[a-z-]*/g;
  let match;
  while ((match = rangeRegex.exec(norm)) !== null) {
    const start = DAY_INDEX[match[1]];
    const end = DAY_INDEX[match[2]];
    if (start !== undefined && end !== undefined) {
      let cur = start;
      for (let i = 0; i < 7; i += 1) {
        days.add(cur);
        if (cur === end) break;
        cur = (cur + 1) % 7;
      }
    }
  }

  // Dias individuais ("seg/qua/sex", "ter, qui", etc.)
  const tokenRegex = /\b(dom|seg|ter|qua|qui|sex|sab)(?:ingo|unda|ca|rta|nta|ta|ado)?\b/g;
  while ((match = tokenRegex.exec(norm)) !== null) {
    const idx = DAY_INDEX[match[1]];
    if (idx !== undefined) days.add(idx);
  }

  // Horário inicial ("08:00", "9:45", "18h", "18h30")
  let startMinutes = null;
  const timeMatch = norm.match(/\b(\d{1,2})\s*[:h]\s*(\d{2})?\b/);
  if (timeMatch) {
    const hh = Number(timeMatch[1]);
    const mm = timeMatch[2] !== undefined ? Number(timeMatch[2]) : 0;
    if (Number.isInteger(hh) && hh >= 0 && hh <= 23 && Number.isInteger(mm) && mm >= 0 && mm <= 59) {
      startMinutes = hh * 60 + mm;
    }
  }

  return { days: [...days].sort((a, b) => a - b), startMinutes };
}

export function parseCheckinTimeMinutes(timeText, fallbackNow = new Date()) {
  const raw = String(timeText || '').trim();
  const m = raw.match(/(\d{1,2})\s*[:h]\s*(\d{2})/);
  if (m) {
    const hh = Number(m[1]);
    const mm = Number(m[2]);
    if (hh >= 0 && hh <= 23 && mm >= 0 && mm <= 59) {
      return hh * 60 + mm;
    }
  }
  try {
    const parts = new Intl.DateTimeFormat('pt-BR', {
      timeZone: 'America/Sao_Paulo',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).formatToParts(fallbackNow);
    const hh = Number(parts.find((p) => p.type === 'hour')?.value ?? fallbackNow.getHours());
    const mm = Number(parts.find((p) => p.type === 'minute')?.value ?? fallbackNow.getMinutes());
    return hh * 60 + mm;
  } catch {
    return fallbackNow.getHours() * 60 + fallbackNow.getMinutes();
  }
}

export function getWeekdayFromIsoDate(isoDate, fallbackNow = new Date()) {
  const clean = String(isoDate || '').trim();
  const m = clean.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) {
    return new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 12, 0, 0)).getUTCDay();
  }
  return fallbackNow.getDay();
}

/**
 * Vincula automaticamente um aluno TotalPass na turma fixa de Natação ou Hidroginástica
 * correspondente ao dia da semana e janela de horário do check-in (-45 min até +20 min).
 */
export function autoEnrollTotalpassAquaticClass(
  store,
  {
    memberId,
    modalityText = '',
    timeText = '',
    checkinDate = null,
    windowBeforeMin = 45,
    windowAfterMin = 20,
    now = new Date(),
  } = {},
) {
  const id = Number(memberId);
  if (!store || !Number.isInteger(id) || id <= 0) {
    return { enrolled: false, reason: 'invalid_member' };
  }

  if (isExplicitlyNonAquaticModality(modalityText)) {
    return { enrolled: false, reason: 'non_aquatic_modality' };
  }

  const textIsAquatic = isAquaticModalityName(modalityText);
  if (!textIsAquatic) {
    // Se o TotalPass não trouxe texto aquático, só prossegue se o perfil do aluno já for aquático
    const memberModalities = store.all(
      `SELECT m.name
       FROM modalities m
       WHERE m.id = (SELECT modality_id FROM members WHERE id = ?)
          OR m.id IN (SELECT modality_id FROM member_modalities WHERE member_id = ?)`,
      [id, id],
    );
    const profileIsAquatic = memberModalities.some((row) => isAquaticModalityName(row.name));
    if (!profileIsAquatic) {
      return { enrolled: false, reason: 'not_aquatic' };
    }
  }

  // Se o aluno já estiver matriculado em alguma turma aquática ativa, mantém a dele sem duplicar/trocar
  const existingClasses = store.all(
    `SELECT c.id, c.name, m.name AS modality_name
     FROM class_enrollments ce
     JOIN classes c ON c.id = ce.class_id
     JOIN modalities m ON m.id = c.modality_id
     WHERE ce.member_id = ? AND COALESCE(c.active, 1) = 1`,
    [id],
  );
  const existingAquatic = existingClasses.find((row) => isAquaticModalityName(row.modality_name));
  if (existingAquatic) {
    return {
      enrolled: false,
      alreadyEnrolled: true,
      classId: existingAquatic.id,
      className: existingAquatic.name,
      modalityName: existingAquatic.modality_name,
    };
  }

  const weekday = getWeekdayFromIsoDate(checkinDate, now);
  const checkinMinutes = parseCheckinTimeMinutes(timeText, now);
  const normHint = normalizeText(modalityText);

  const classes = store.all(
    `SELECT c.id, c.name, c.modality_id, c.schedule, c.capacity, m.name AS modality_name
     FROM classes c
     JOIN modalities m ON m.id = c.modality_id
     WHERE COALESCE(c.active, 1) = 1
     ORDER BY c.id ASC`,
  );

  const candidates = [];
  for (const cls of classes) {
    if (!isAquaticModalityName(cls.modality_name)) continue;
    const parsed = parseClassSchedule(cls.schedule || cls.name);
    if (parsed.startMinutes === null || !parsed.days.includes(weekday)) continue;
    const diff = checkinMinutes - parsed.startMinutes; // negativo = antes do início, positivo = após início
    if (diff < -windowBeforeMin || diff > windowAfterMin) continue;

    const normMod = normalizeText(cls.modality_name);
    let specificityScore = 0;
    if (normHint.includes('hidro') && normMod.includes('hidro')) specificityScore += 2;
    else if (normHint.includes('natacao') && normMod.includes('natacao')) specificityScore += 2;
    if (normHint.includes('adulto') && normMod.includes('adulto')) specificityScore += 1;
    if (normHint.includes('infantil') && normMod.includes('infantil')) specificityScore += 1;
    if (normHint.includes('baby') && normMod.includes('baby')) specificityScore += 1;
    // Para alunos adultos do TotalPass sem qualificador infantil/baby, prioriza Hidro/Natação Adulto sobre Baby/Infantil
    if (!normHint.includes('baby') && !normHint.includes('infantil') && !normMod.includes('baby') && !normMod.includes('infantil')) {
      specificityScore += 1;
    }

    candidates.push({
      cls,
      absDiff: Math.abs(diff),
      specificityScore,
    });
  }

  if (!candidates.length) {
    return { enrolled: false, reason: 'no_matching_schedule', weekday, checkinMinutes };
  }

  candidates.sort((a, b) => {
    if (b.specificityScore !== a.specificityScore) return b.specificityScore - a.specificityScore;
    if (a.absDiff !== b.absDiff) return a.absDiff - b.absDiff;
    return a.cls.id - b.cls.id;
  });

  const chosen = candidates[0].cls;
  store.transaction(() => {
    store.run('INSERT OR IGNORE INTO member_modalities (member_id, modality_id) VALUES (?, ?)', [id, chosen.modality_id]);
    store.run('INSERT OR IGNORE INTO class_enrollments (class_id, member_id) VALUES (?, ?)', [chosen.id, id]);
    store.run('UPDATE members SET modality_id = COALESCE(modality_id, ?) WHERE id = ?', [chosen.modality_id, id]);
  });

  const enrolledCount = Number(
    store.get('SELECT COUNT(*) AS cnt FROM class_enrollments WHERE class_id = ?', [chosen.id])?.cnt || 0,
  );
  const capacity = Number(chosen.capacity || 0);
  const overCapacity = capacity > 0 && enrolledCount > capacity;

  return {
    enrolled: true,
    classId: chosen.id,
    className: chosen.name,
    modalityId: chosen.modality_id,
    modalityName: chosen.modality_name,
    enrolledCount,
    capacity,
    overCapacity,
  };
}
