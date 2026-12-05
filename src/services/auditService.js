export class AuditService {
  constructor(store) {
    this.store = store;
  }

  log({ actorUser = null, actorRole = null, action, entity = null, entityId = null, details = null } = {}) {
    const cleanAction = String(action || '').trim();
    if (!cleanAction) {
      throw new Error('Ação de auditoria obrigatória.');
    }
    const serializedDetails =
      details === null || details === undefined
        ? null
        : typeof details === 'string'
          ? details
          : JSON.stringify(details);

    const runFn = typeof this.store.runDeferred === 'function' ? this.store.runDeferred.bind(this.store) : this.store.run.bind(this.store);
    const res = runFn(
      `INSERT INTO audit_logs (actor_user, actor_role, action, entity, entity_id, details)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [
        actorUser ? String(actorUser).trim() : null,
        actorRole ? String(actorRole).trim() : null,
        cleanAction,
        entity ? String(entity).trim() : null,
        entityId !== null && entityId !== undefined ? String(entityId) : null,
        serializedDetails,
      ],
    );
    return this.store.get('SELECT * FROM audit_logs WHERE id = ?', [res.lastInsertRowid]);
  }

  list({ limit = 100, entity = null, actorUser = null, action = null, actionPrefix = null, search = null, category = null } = {}) {
    const conditions = [];
    const params = [];

    if (entity) {
      conditions.push('entity = ?');
      params.push(String(entity).trim());
    }
    if (actorUser) {
      conditions.push('LOWER(TRIM(COALESCE(actor_user, \'\'))) = LOWER(?)');
      params.push(String(actorUser).trim());
    }
    if (action) {
      conditions.push('action = ?');
      params.push(String(action).trim());
    }
    if (actionPrefix) {
      conditions.push('action LIKE ?');
      params.push(`${String(actionPrefix).trim()}%`);
    }
    if (category) {
      const cat = String(category).trim().toLowerCase();
      if (cat === 'manual_release') {
        conditions.push("action IN ('access.manual_release', 'access.manual_exit', 'turnstile.manual_release')");
      } else if (cat === 'refunds') {
        conditions.push("action IN ('payment.refund', 'payment.cancel', 'charge.cancel', 'sale.cancel')");
      } else if (cat === 'validity') {
        conditions.push("(action LIKE 'member.%' OR action LIKE 'plan_enrollment.%' OR action LIKE '%valid%')");
      } else if (cat === 'devices') {
        conditions.push("(entity IN ('turnstile', 'reader') OR action LIKE 'device.%')");
      }
    }
    if (search) {
      const q = `%${String(search).trim().toLowerCase()}%`;
      conditions.push("(LOWER(COALESCE(actor_user, '')) LIKE ? OR LOWER(COALESCE(action, '')) LIKE ? OR LOWER(COALESCE(entity, '')) LIKE ? OR LOWER(COALESCE(entity_id, '')) LIKE ? OR LOWER(COALESCE(details, '')) LIKE ?)");
      params.push(q, q, q, q, q);
    }

    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    const safeLimit = Math.min(500, Math.max(1, Number(limit) || 100));
    params.push(safeLimit);

    return this.store.all(
      `SELECT id, actor_user, actor_role, action, entity, entity_id, details, created_at
       FROM audit_logs
       ${where}
       ORDER BY id DESC
       LIMIT ?`,
      params,
    );
  }
}
