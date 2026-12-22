import * as webpushModule from 'web-push';

const webpush = webpushModule.default || webpushModule;

const KIND_TITLES = {
  payment: '💳 Pagamento confirmado',
  welcome: '🎉 Bem-vindo(a) à Academia!',
  waitlist_promoted: '✅ Vaga confirmada na aula!',
  class_reminder: '⏰ Lembrete de aula',
  class_cancellation: '❌ Aula cancelada',
  class_removal: '📋 Aviso sobre turma',
  milestone: '🏆 Parabéns pela conquista!',
  birthday: '🎂 Feliz aniversário!',
  workout_review: '🏋️ Revisão de treino',
  inactive: '💪 Sentimos sua falta!',
  winback: '💪 Que bom ter você de volta!',
  due_soon: '📅 Lembrete de mensalidade',
  overdue_1_5: '📅 Mensalidade vencida',
  overdue_6_15: '📅 Mensalidade em atraso',
  auto_collection: '📅 Lembrete de mensalidade',
};

export function titleForNotificationKind(kind, gymName = 'Academia Oxigênio') {
  return KIND_TITLES[String(kind || '').trim()] || `📢 ${gymName}`;
}

export class PushService {
  constructor(store, { sendNotificationFn = null } = {}) {
    this.store = store;
    this._sendNotification = sendNotificationFn || ((sub, payload) => webpush.sendNotification(sub, payload));
    this._vapidReady = false;
  }

  ensureVapidKeys() {
    const settings = this.store.getSettings() || {};
    let publicKey = String(settings.vapid_public_key || process.env.VAPID_PUBLIC_KEY || '').trim();
    let privateKey = String(settings.vapid_private_key || process.env.VAPID_PRIVATE_KEY || '').trim();
    if (!publicKey || !privateKey) {
      const generated = webpush.generateVAPIDKeys();
      publicKey = generated.publicKey;
      privateKey = generated.privateKey;
      this.store.updateSettings({
        vapid_public_key: publicKey,
        vapid_private_key: privateKey,
      });
    }
    if (!this._vapidReady) {
      const subject = String(process.env.VAPID_SUBJECT || 'mailto:financeiro@academiaoxigenio.com').trim();
      webpush.setVapidDetails(subject, publicKey, privateKey);
      this._vapidReady = true;
    }
    return { publicKey, privateKey };
  }

  getPublicKey() {
    return this.ensureVapidKeys().publicKey;
  }

  saveSubscription({ role = 'student', subjectId, subscription, userAgent = '' } = {}) {
    const cleanRole = role === 'professor' ? 'professor' : 'student';
    const id = Number(subjectId);
    if (!Number.isInteger(id) || id <= 0) {
      throw new Error('Identificação inválida para assinatura push.');
    }
    const endpoint = String(subscription?.endpoint || '').trim();
    const p256dh = String(subscription?.keys?.p256dh || '').trim();
    const auth = String(subscription?.keys?.auth || '').trim();
    if (!endpoint || !p256dh || !auth) {
      throw new Error('Assinatura push inválida.');
    }
    this.store.run(
      `INSERT INTO push_subscriptions (role, subject_id, endpoint, p256dh, auth, user_agent)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(endpoint) DO UPDATE SET
         role = excluded.role,
         subject_id = excluded.subject_id,
         p256dh = excluded.p256dh,
         auth = excluded.auth,
         user_agent = excluded.user_agent,
         updated_at = datetime('now', 'localtime')`,
      [cleanRole, id, endpoint, p256dh, auth, String(userAgent || '').slice(0, 200)],
    );
    return { ok: true, role: cleanRole, subjectId: id };
  }

  removeSubscription(endpoint, { role = null, subjectId = null } = {}) {
    const clean = String(endpoint || '').trim();
    if (!clean) return { removed: false };
    if (role && subjectId) {
      const r = this.store.run(
        'DELETE FROM push_subscriptions WHERE endpoint = ? AND role = ? AND subject_id = ?',
        [clean, role === 'professor' ? 'professor' : 'student', Number(subjectId)],
      );
      return { removed: r.changes > 0 };
    }
    const r = this.store.run('DELETE FROM push_subscriptions WHERE endpoint = ?', [clean]);
    return { removed: r.changes > 0 };
  }

  async sendToSubject({ role = 'student', subjectId, title, body, url = '/aluno', tag = 'oxigenio-notice' } = {}) {
    const cleanRole = role === 'professor' ? 'professor' : 'student';
    const id = Number(subjectId);
    if (!Number.isInteger(id) || id <= 0 || !body) return { sent: 0, removed: 0 };

    const subs = this.store.all(
      'SELECT id, endpoint, p256dh, auth FROM push_subscriptions WHERE role = ? AND subject_id = ?',
      [cleanRole, id],
    );
    if (!subs.length) return { sent: 0, removed: 0 };

    this.ensureVapidKeys();
    const payload = JSON.stringify({
      title: String(title || 'Academia Oxigênio'),
      body: String(body),
      url: String(url || (cleanRole === 'professor' ? '/professor' : '/aluno')),
      tag: String(tag || 'oxigenio-notice'),
    });

    let sent = 0;
    let removed = 0;
    for (const sub of subs) {
      try {
        await this._sendNotification(
          {
            endpoint: sub.endpoint,
            keys: { p256dh: sub.p256dh, auth: sub.auth },
          },
          payload,
        );
        sent += 1;
      } catch (err) {
        const status = Number(err?.statusCode || err?.status || 0);
        if (status === 404 || status === 410) {
          this.store.run('DELETE FROM push_subscriptions WHERE id = ?', [sub.id]);
          removed += 1;
        }
      }
    }
    return { sent, removed };
  }
}
