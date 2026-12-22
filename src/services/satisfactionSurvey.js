export const SURVEY_INTERVAL_DAYS = 90;
const MIN_MEMBER_DAYS = 14;
const MAX_COMMENT_LENGTH = 500;

function httpError(message, statusCode = 400) {
  return Object.assign(new Error(message), { statusCode });
}

export function isSurveyEnabled(settings) {
  return String(settings?.satisfaction_survey_enabled ?? '1') !== '0';
}

function hasRecentAnswer(store, memberId) {
  return Boolean(store.get(
    `SELECT 1 FROM satisfaction_surveys
     WHERE member_id = ? AND created_at > datetime('now', 'localtime', ?) LIMIT 1`,
    [Number(memberId), `-${SURVEY_INTERVAL_DAYS} days`],
  ));
}

// Só pergunta a aluno ativo que já teve tempo de formar opinião.
export function isSurveyDue(store, memberId) {
  if (!isSurveyEnabled(store.getSettings())) return false;
  const eligible = store.get(
    `SELECT 1 FROM members
     WHERE id = ? AND access_role = 'student' AND status = 'active'
       AND created_at <= datetime('now', 'localtime', ?)`,
    [Number(memberId), `-${MIN_MEMBER_DAYS} days`],
  );
  return Boolean(eligible) && !hasRecentAnswer(store, memberId);
}

export function submitSurvey(store, memberId, { rating, comment = '' } = {}) {
  if (!Number.isInteger(rating) || rating < 1 || rating > 5) {
    throw httpError('Escolha uma nota de 1 a 5.');
  }
  if (!isSurveyDue(store, memberId)) {
    throw httpError('A pesquisa não está disponível para você agora.', 409);
  }
  const cleanComment = String(comment || '').trim().slice(0, MAX_COMMENT_LENGTH) || null;
  store.run(
    'INSERT INTO satisfaction_surveys (member_id, rating, comment) VALUES (?, ?, ?)',
    [Number(memberId), rating, cleanComment],
  );
  return { ok: true };
}

export function getSurveyReport(store, { limit = 100 } = {}) {
  const since = `-${SURVEY_INTERVAL_DAYS} days`;
  const rows = store.all(
    `SELECT rating, COUNT(*) AS total FROM satisfaction_surveys
     WHERE created_at > datetime('now', 'localtime', ?) GROUP BY rating`,
    [since],
  );
  const totals = new Map(rows.map((r) => [Number(r.rating), Number(r.total)]));
  const distribution = [5, 4, 3, 2, 1].map((rating) => ({ rating, total: totals.get(rating) || 0 }));
  const count = distribution.reduce((sum, d) => sum + d.total, 0);
  const points = distribution.reduce((sum, d) => sum + d.rating * d.total, 0);
  return {
    enabled: isSurveyEnabled(store.getSettings()),
    days: SURVEY_INTERVAL_DAYS,
    count,
    average: count ? Math.round((points / count) * 10) / 10 : null,
    distribution,
    answers: store.all(
      `SELECT s.id, s.rating, s.comment, s.created_at, m.name AS member_name, m.phone
       FROM satisfaction_surveys s
       LEFT JOIN members m ON m.id = s.member_id
       WHERE s.created_at > datetime('now', 'localtime', ?)
       ORDER BY s.created_at DESC, s.id DESC LIMIT ?`,
      [since, limit],
    ),
  };
}
