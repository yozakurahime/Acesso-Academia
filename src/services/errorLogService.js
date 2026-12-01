const SENSITIVE_KEYS = new Set([
  'password',
  'secret',
  'token',
  'imageBase64',
  'image_base64',
  'photo',
  'photoBase64',
  'photo_base64',
  'accessToken',
  'access_token',
]);

function sanitizeContext(obj) {
  if (!obj || typeof obj !== 'object') return null;
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    if (SENSITIVE_KEYS.has(k)) {
      out[k] = '[REDACTED]';
    } else if (typeof v === 'string' && v.length > 200) {
      out[k] = `${v.slice(0, 200)}...`;
    } else {
      out[k] = v;
    }
  }
  try {
    return JSON.stringify(out).slice(0, 800);
  } catch {
    return null;
  }
}

export function classifyErrorCategory(path = '', message = '') {
  const p = String(path || '').toLowerCase();
  const m = String(message || '').toLowerCase();
  if (p.includes('/payments') || p.includes('/cash') || p.includes('/debts') || p.includes('/charges') || p.includes('/sales') || m.includes('caixa') || m.includes('cobrança') || m.includes('pagamento')) {
    return 'recebimento';
  }
  if (p.includes('/enrollment') || p.includes('/plans') || m.includes('matrícula') || m.includes('vencimento')) {
    return 'matricula';
  }
  if (p.includes('/members') || p.includes('/face') || m.includes('cpf') || m.includes('cadastro')) {
    return 'cadastro';
  }
  if (p.includes('/turnstiles') || p.includes('/readers') || p.includes('/toletus') || p.includes('/controlid') || m.includes('catraca') || m.includes('toletus')) {
    return 'catraca';
  }
  if (p.includes('/gateway') || p.includes('/pix') || p.includes('/point') || p.includes('/webhook')) {
    return 'gateway';
  }
  if (p.includes('/student')) {
    return 'portal_aluno';
  }
  return 'sistema';
}

export function explainError(message = '', category = 'sistema') {
  const msg = String(message || 'Erro desconhecido');
  if (/FOREIGN KEY constraint failed/i.test(msg)) {
    return 'Registro vinculado a outro lançamento (ex.: cobrança ligada a Pix/Point ou aluno com movimentações) impediu a exclusão direta.';
  }
  if (/UNIQUE constraint failed/i.test(msg)) {
    return 'Já existe um registro com este mesmo identificador único (ex.: CPF, e-mail ou chave).';
  }
  if (/CASH_CLOSED|abra o caixa/i.test(msg)) {
    return 'Tentativa de lançamento financeiro com o caixa fechado.';
  }
  return `[${category}] ${msg}`;
}

export function recordError(store, {
  source = 'api',
  method = null,
  path = null,
  statusCode = 500,
  actor = null,
  err = null,
  body = null,
} = {}) {
  if (!store) return;
  try {
    const message = String(err?.message || err || 'Erro desconhecido').slice(0, 500);
    const category = classifyErrorCategory(path, message);
    const explanation = explainError(message, category).slice(0, 600);
    const stack = err?.stack ? String(err.stack).slice(0, 1500) : null;
    const contextJson = sanitizeContext(body);
    store.run(
      `INSERT INTO error_logs (source, category, method, path, status_code, actor, message, explanation, context_json, stack)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        String(source || 'api').slice(0, 40),
        category,
        method ? String(method).slice(0, 16) : null,
        path ? String(path).slice(0, 200) : null,
        Number.isFinite(Number(statusCode)) ? Number(statusCode) : null,
        actor ? String(actor).slice(0, 120) : null,
        message,
        explanation,
        contextJson,
        stack,
      ],
    );
    store.run(
      'DELETE FROM error_logs WHERE id NOT IN (SELECT id FROM error_logs ORDER BY id DESC LIMIT 500)',
    );
  } catch {
    // Nunca deixar falha de log derrubar a requisição principal
  }
}

export function listErrorLogs(store, { limit = 100, category = null } = {}) {
  const safeLimit = Math.max(1, Math.min(300, Number(limit) || 100));
  if (category) {
    return store.all(
      'SELECT * FROM error_logs WHERE category = ? ORDER BY id DESC LIMIT ?',
      [String(category), safeLimit],
    );
  }
  return store.all('SELECT * FROM error_logs ORDER BY id DESC LIMIT ?', [safeLimit]);
}
