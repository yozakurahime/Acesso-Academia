import { Router, raw } from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { isIP } from 'node:net';
import QRCode from 'qrcode';
import { StudentPortalService } from '../services/studentPortalService.js';
import { PartnerService } from '../services/partnerService.js';
import { completeFitnessWorkout, consecutiveDaysRanking, fitnessRanking, resolveGymNotices, saveFitnessPreferences, studentFitnessProgress, weeklyGoal } from '../services/fitnessProgress.js';
import { listExerciseCatalog, saveCatalogExercise } from '../services/exerciseCatalog.js';
import { serveExerciseGif } from '../services/exerciseGifs.js';
import { ensureVitalVideo } from '../services/vitalImport.js';
import { MAX_EXERCISE_VIDEO } from '../services/exerciseVideos.js';
import { DeviceService } from '../services/deviceService.js';
import { FinanceService } from '../services/financeService.js';
import { BackupService } from '../services/backupService.js';
import { GoogleDriveBackupService } from '../services/googleDriveBackupService.js';
import { AuditService } from '../services/auditService.js';
import { EdgeCloudHub, enqueueOfflineOperation, isSyncableOutboxRequest } from '../services/edgeSyncService.js';
import { PushService } from '../services/pushService.js';
import { listErrorLogs, recordError } from '../services/errorLogService.js';
import {
  listTurnstileThemesForYear,
  parseCustomTurnstileThemes,
  resolveActiveTurnstileTheme,
  THEME_STYLE_PRESETS,
} from '../services/holidayThemes.js';

const SECRET_SETTING_KEYS = [
  'controlid_password',
  'mp_access_token',
  'mp_point_access_token',
  'mp_webhook_secret',
  'mp_point_webhook_secret',
  'stone_api_key',
  'stone_webhook_secret',
  'gemini_api_key',
  'wellhub_api_key',
  'wellhub_webhook_secret',
  'totalpass_api_token',
  'totalpass_webhook_secret',
  'controlid_callback_token',
  'backup_gdrive_client_secret',
  'backup_gdrive_refresh_token',
  'backup_gdrive_service_account_json',
  'whatsapp_meta_access_token',
  'whatsapp_meta_app_secret',
];

const ALLOWED_SETTINGS_KEYS = new Set([
  'gym_name',
  'gym_phone',
  'controlid_ip',
  'controlid_port',
  'controlid_user',
  'controlid_password',
  'controlid_action_mode',
  'controlid_secbox_id',
  'controlid_group_id',
  'controlid_mock_mode',
  'controlid_callback_token',
  'toletus_ip',
  'toletus_port',
  'toletus_enabled',
  'tolerance_days',
  'whatsapp_enabled',
  'whatsapp_notify_payment',
  'whatsapp_notify_due',
  'whatsapp_due_days_before',
  'whatsapp_notify_inactive',
  'whatsapp_inactive_days',
  'whatsapp_notify_welcome',
  'whatsapp_notify_workout_review',
  'whatsapp_notify_winback',
  'whatsapp_notify_class_reminder',
  'whatsapp_notify_waitlist',
  'whatsapp_daily_limit',
  'whatsapp_min_delay_sec',
  'whatsapp_window_start',
  'whatsapp_window_end',
  'whatsapp_tpl_payment',
  'whatsapp_tpl_due',
  'whatsapp_tpl_inactive',
  'gemini_api_key',
  'gemini_model',
  'pix_recipient_name',
  'pix_recipient_key',
  'whatsapp_receipt_enabled',
  'whatsapp_receipt_auto_approve',
  'whatsapp_bot_enabled',
  'whatsapp_bot_context',
  'whatsapp_provider',
  'whatsapp_meta_phone_number_id',
  'whatsapp_meta_access_token',
  'whatsapp_meta_verify_token',
  'whatsapp_meta_app_secret',
  'whatsapp_meta_api_version',
  'mp_access_token',
  'mp_public_key',
  'mp_point_access_token',
  'mp_webhook_secret',
  'mp_point_webhook_secret',
  'mp_point_terminal_id',
  'mp_point_terminals_json',
  'pos_provider',
  'stone_enabled',
  'stone_api_key',
  'stone_terminal_serial',
  'stone_webhook_secret',
  'fee_point_debit_pct',
  'fee_point_credit_pct',
  'fee_point_pix_pct',
  'fee_online_pix_pct',
  'fee_online_credit_pct',
  'wellhub_enabled',
  'wellhub_require_checkin',
  'wellhub_api_key',
  'wellhub_gym_id',
  'wellhub_webhook_secret',
  'totalpass_enabled',
  'totalpass_require_checkin',
  'totalpass_api_token',
  'totalpass_gym_id',
  'totalpass_webhook_secret',
  'turnstile_release_seconds',
  'turnstile_direction',
  'turnstile_free_side',
  'turnstile_notices',
  'turnstile_theme_mode',
  'turnstile_theme_manual_id',
  'turnstile_holiday_custom_json',
  'ranking_holidays',
  'workout_expiry_days',
  'referral_reward_note',
  'antipassback_minutes',
  'max_capacity',
  'auto_collection_enabled',
  'backup_gdrive_enabled',
  'backup_gdrive_mode',
  'backup_gdrive_local_dir',
  'backup_gdrive_folder_id',
  'backup_gdrive_client_id',
  'backup_gdrive_client_secret',
  'backup_gdrive_refresh_token',
  'backup_gdrive_service_account_json',
]);

// O que o balcão precisa para operar. Credenciais, WhatsApp e login ficam só com o admin.
const RECEPTION_SETTINGS_KEYS = [
  'gym_name', 'gym_phone', 'tolerance_days', 'receipt_printer_name', 'receipt_direct_print',
  'pos_provider', 'mp_point_terminal_id', 'mp_point_terminals_json', 'stone_terminal_serial',
  'controlid_ip', 'controlid_mock_mode', 'backup_last_at', 'backup_gdrive_last_at',
];

function pickReceptionSettings(settings) {
  return Object.fromEntries(RECEPTION_SETTINGS_KEYS.map((key) => [key, settings[key]]));
}

function maskSettings(settings) {
  const { auth_password_hash: _ph, auth_session_secret: _ss, ...safe } = settings;
  for (const key of SECRET_SETTING_KEYS) {
    safe[key] = settings[key] ? '******' : '';
  }
  if (process.env.MP_WEBHOOK_SECRET) safe.mp_webhook_secret = '******';
  if (process.env.MP_POINT_WEBHOOK_SECRET) safe.mp_point_webhook_secret = '******';
  if (process.env.MP_POINT_ACCESS_TOKEN && !settings.mp_point_access_token && !settings.mp_access_token) safe.mp_point_access_token = '******';
  if (process.env.MP_POINT_TERMINAL_ID && !settings.mp_point_terminal_id) safe.mp_point_terminal_id = process.env.MP_POINT_TERMINAL_ID;
  if (process.env.STONE_API_KEY) safe.stone_api_key = '******';
  if (process.env.STONE_WEBHOOK_SECRET) safe.stone_webhook_secret = '******';
  if (process.env.STONE_TERMINAL_SERIAL) safe.stone_terminal_serial = process.env.STONE_TERMINAL_SERIAL;
  return safe;
}

function validateDeviceHost(value, label) {
  const host = String(value || '').trim();
  if (!host || host.length > 255) {
    throw Object.assign(new Error(`${label} inválido.`), { statusCode: 400 });
  }
  const lower = host.toLowerCase();
  if (
    lower === 'localhost' ||
    lower === '0.0.0.0' ||
    lower === '::' ||
    lower === '::1' ||
    lower === '::ffff:0.0.0.0' ||
    lower.startsWith('127.') ||
    lower.startsWith('169.254.') ||
    lower.startsWith('::ffff:127.') ||
    lower.startsWith('::ffff:169.254.') ||
    lower.startsWith('fe80:') ||
    lower.endsWith('.local')
  ) {
    throw Object.assign(new Error(`${label} não pode apontar para endereço local ou de metadados.`), { statusCode: 400 });
  }
  if (isIP(host) === 0 && !/^[a-zA-Z0-9.-]+$/.test(host)) {
    throw Object.assign(new Error(`${label} inválido.`), { statusCode: 400 });
  }
}

function validatePort(value, label) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > 65535) {
    throw Object.assign(new Error(`${label} deve ser uma porta válida (1-65535).`), { statusCode: 400 });
  }
}

function createRateLimiter({ max, windowMs, message, keyFn, decrementOnSuccess = false }) {
  const attempts = new Map();
  const MAX_ENTRIES = 5000;
  let lastCleanup = Date.now();
  const cleanupIntervalMs = Math.max(windowMs, 60_000);
  return (req, res, next) => {
    const key = keyFn(req);
    if (!key) return next();
    const now = Date.now();
    if (now - lastCleanup >= cleanupIntervalMs || attempts.size >= MAX_ENTRIES) {
      lastCleanup = now;
      for (const [k, entry] of attempts) {
        if (entry.until <= now) attempts.delete(k);
      }
      if (attempts.size >= MAX_ENTRIES) {
        const firstKey = attempts.keys().next().value;
        if (firstKey !== undefined) attempts.delete(firstKey);
      }
    }
    const existing = attempts.get(key);
    const attempt = existing && existing.until > now ? existing : { count: 0, until: now + windowMs };
    if (attempt.count >= max) {
      return res.status(429).json({ error: message });
    }
    attempt.count++;
    attempts.set(key, attempt);
    if (decrementOnSuccess) {
      res.once('finish', () => {
        if (res.statusCode < 400 && attempt.count > 0) attempt.count--;
      });
    }
    return next();
  };
}

function equalSecret(actual, expected) {
  if (typeof actual !== 'string' || !expected) return false;
  const a = Buffer.from(actual);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

function isLocalDeviceRequest(req) {
  return ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress) &&
    !req.headers['x-forwarded-for'] && !req.headers['cf-connecting-ip'];
}

const handle = (fn) => (req, res, next) => {
  Promise.resolve(fn(req, res, next)).catch((err) => {
    const status = err.statusCode || err.status || 500;
    if (status >= 500) {
      console.error('[API ERROR]', err);
    }
    if (status >= 400 && status !== 401 && req._errorStore) {
      const actor = req.authUser?.username || req.authUser?.name || req.studentMemberId || req.professorMemberId || null;
      recordError(req._errorStore, {
        source: 'api',
        method: req.method,
        path: req.originalUrl || req.path,
        statusCode: status,
        actor,
        err,
        body: req.body,
      });
    }
    res.status(status).json({
      error: status >= 500 ? 'Erro interno do servidor.' : (err.message || 'Erro interno'),
      ...(err.code === 'CASH_CLOSED' ? { code: err.code } : {}),
    });
  });
};

export function createApiRouter({ store, controlId, toletus, accessService, gymService, importService, whatsappService, whatsappBotService = null, receiptService, gatewayService, authService = null, studentPortalService = null, googleDriveBackupService = null, pushService = null, hotkeyToken, exerciseVideos, dataDir = null, edgeCloudHub = null, edgeSyncToken = process.env.EDGE_SYNC_TOKEN || '' }) {
  const router = Router();
  router.use((req, _res, next) => {
    req._errorStore = store;
    next();
  });
  const resolvedPushService = pushService || new PushService(store);
  const portalService = studentPortalService || new StudentPortalService(store, gymService);
  const partnerService = new PartnerService(store);
  const deviceService = new DeviceService(store, controlId, toletus);
  const financeService = new FinanceService(store);
  const backupService = new BackupService(store, path.join(dataDir || './data', 'backups'));
  const gdriveBackup = googleDriveBackupService || new GoogleDriveBackupService(store);
  const auditService = new AuditService(store);
  // Registra quem fez a ação. Uma falha no histórico não pode desfazer o que já foi gravado.
  const audit = (req, action, entity, entityId = null, details = null) => {
    try {
      auditService.log({ actorUser: req.authUser, actorRole: req.authRole, action, entity, entityId, details });
    } catch (err) {
      console.error('[AUDIT]', action, err.message);
    }
  };
  const memberName = (id) => (id ? store.get('SELECT name FROM members WHERE id = ?', [Number(id)])?.name || null : null);
  const withDiscount = (amountCents, expectedCents) => {
    const diff = Number(expectedCents || 0) - Number(amountCents || 0);
    return Number(amountCents) > 0 && diff > 0 ? { discount_cents: diff } : {};
  };
  // Valor que a mensalidade teria sem o desconto dado na hora (já considera o desconto fixo do cadastro).
  const expectedMembershipCents = (memberId, planId = null) => {
    const member = store.get('SELECT plan_id, discount_percent FROM members WHERE id = ?', [Number(memberId) || 0]);
    if (!member) return 0;
    const chosenPlan = Number(planId) || member.plan_id;
    if (chosenPlan === member.plan_id) {
      const charge = store.get(
        'SELECT amount FROM membership_charges WHERE member_id = ? AND payment_id IS NULL ORDER BY due, id LIMIT 1',
        [Number(memberId)],
      );
      if (charge) return Number(charge.amount);
    }
    const plan = store.get('SELECT price_cents FROM plans WHERE id = ?', [chosenPlan || 0]);
    const pct = Math.min(100, Math.max(0, Number(member.discount_percent || 0)));
    return Math.round((Number(plan?.price_cents || 0) * (100 - pct)) / 100);
  };
  const auditPayments = (req, result, { memberId, amountCents, expectedCents, extra = {} }) => {
    if (!result || result.alreadyRecorded) return;
    const payments = result.payments?.length ? result.payments : [result.payment].filter(Boolean);
    const base = { member_id: Number(memberId), member_name: memberName(memberId), ...extra };
    const discount = withDiscount(amountCents, expectedCents);
    const debt = result.debt ? { debt_cents: result.debt.amount_cents } : {};
    if (!payments.length) {
      audit(req, 'payment.create', 'member_debt', result.debt?.id ?? null, { ...base, amount_cents: 0, ...debt, ...discount });
      return;
    }
    payments.forEach((payment, index) => {
      if (req.authUser) store.run('UPDATE payments SET received_by = ? WHERE id = ?', [req.authUser, payment.id]);
      audit(req, 'payment.create', 'payment', payment.id, {
        ...base,
        amount_cents: payment.amount_cents,
        method: payment.method,
        ...(index === 0 ? { ...debt, ...discount } : {}),
      });
    });
  };
  const auditPointOrder = (req, order, expectedCents = 0) => {
    if (!order?.id) return;
    if (req.authUser) store.run('UPDATE point_orders SET created_by = ? WHERE id = ?', [req.authUser, order.id]);
    audit(req, 'point_order.create', 'point_order', order.id, {
      member_id: order.member_id ?? null,
      member_name: order.member_name || memberName(order.member_id),
      amount_cents: order.amount_cents,
      method: order.payment_method,
      ...withDiscount(order.amount_cents, expectedCents),
    });
  };
  const edgeHub = edgeCloudHub || new EdgeCloudHub(store);
  const requireAdmin = authService ? authService.requireRole('admin') : (_req, _res, next) => next();
  const requireReception = authService ? authService.requireRole('admin', 'reception') : (_req, _res, next) => next();
  const requireInstructor = authService ? authService.requireRole('admin', 'instructor') : (_req, _res, next) => next();
  const requireStaff = authService ? authService.requireRole('admin', 'reception', 'instructor') : (_req, _res, next) => next();
  const clientIpKey = (req) => {
    const remote = req.socket?.remoteAddress;
    if (remote && ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(remote)) {
      const cfIp = req.headers?.['cf-connecting-ip'];
      if (cfIp) return String(cfIp).split(',')[0].trim();
      const xff = req.headers?.['x-forwarded-for'];
      if (xff) {
        const firstIp = String(xff).split(',')[0].trim();
        if (firstIp) return firstIp;
      }
    }
    return remote || req.ip || 'unknown';
  };
  const limitIpLogin = createRateLimiter({
    max: 10,
    windowMs: 10 * 60 * 1000,
    message: 'Muitas tentativas. Aguarde alguns minutos.',
    keyFn: clientIpKey,
    decrementOnSuccess: true,
  });
  const normalizeLoginBucket = (raw) => {
    const clean = String(raw || '').trim();
    if (!clean) return null;
    if (clean.includes('@')) return clean.toLowerCase();
    const digits = clean.replace(/\D+/g, '');
    if (digits.length >= 4) {
      return digits.startsWith('55') && digits.length >= 12 ? digits.slice(2) : digits;
    }
    return clean.toLowerCase();
  };
  const limitAccountLogin = createRateLimiter({
    max: 10,
    windowMs: 10 * 60 * 1000,
    message: 'Muitas tentativas para esta conta. Aguarde alguns minutos.',
    keyFn: (req) => {
      const id = normalizeLoginBucket(req.body?.username || req.body?.identifier);
      return id ? `acct:${id}` : null;
    },
    decrementOnSuccess: true,
  });
  const limitStudentFirstAccessCheck = createRateLimiter({
    max: 15,
    windowMs: 10 * 60 * 1000,
    message: 'Muitas consultas de verificação. Aguarde alguns minutos.',
    keyFn: clientIpKey,
    decrementOnSuccess: false,
  });
  const limitStudentAuthStart = createRateLimiter({
    max: 25,
    windowMs: 10 * 60 * 1000,
    message: 'Muitas tentativas de acesso. Aguarde alguns minutos.',
    keyFn: clientIpKey,
    decrementOnSuccess: false,
  });

  // Bloqueio anti-CSRF para rotas autenticadas por cookie
  router.use((req, res, next) => {
    if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) return next();
    const p = req.path || '';
    if (
      p.startsWith('/webhooks/')
      || p === '/whatsapp/webhook'
      || p === '/members/webhook'
      || p.endsWith('.fcgi')
      || p.startsWith('/edge/')
      || p.startsWith('/public/')
    ) {
      return next();
    }
    if (!req.headers?.cookie) return next();
    const originHeader = String(req.get('origin') || '').trim();
    let originUrl = null;
    if (originHeader) {
      try {
        originUrl = new URL(originHeader);
      } catch {
        return res.status(403).json({ error: 'Origem da requisição inválida.' });
      }
      const isBrowserExtensionOrigin = originUrl.protocol === 'chrome-extension:' || originUrl.protocol === 'moz-extension:';
      if (isBrowserExtensionOrigin && (p === '/partners/wellhub/extension-sync' || p === '/auth/login')) {
        return next();
      }
    }
    const fetchSite = String(req.get('sec-fetch-site') || '').trim().toLowerCase();
    if (fetchSite === 'cross-site') {
      return res.status(403).json({ error: 'Requisição cross-site bloqueada.' });
    }
    if (originUrl) {
      const originHost = originUrl.hostname.toLowerCase();
      const reqHost = String(req.hostname || req.get('host') || '').split(':')[0].trim().toLowerCase();
      const allowedHosts = new Set([
        reqHost,
        'academiaoxigenio.com',
        'www.academiaoxigenio.com',
        'sistema.academiaoxigenio.com',
        'localhost',
        '127.0.0.1',
      ]);
      if (!allowedHosts.has(originHost)) {
        return res.status(403).json({ error: 'Origem da requisição não permitida.' });
      }
    }
    return next();
  });
  const limitLogin = [limitIpLogin, limitAccountLogin];
  const limitSetup = createRateLimiter({
    max: 10,
    windowMs: 10 * 60 * 1000,
    message: 'Muitas tentativas de configuração. Aguarde alguns minutos.',
    keyFn: (req) => req.socket?.remoteAddress || req.ip || 'unknown',
  });
  const limitWebhook = createRateLimiter({
    max: 120,
    windowMs: 60 * 1000,
    message: 'Limite de requisições de webhook excedido.',
    keyFn: clientIpKey,
  });
  const limitExpensive = createRateLimiter({
    max: 20,
    windowMs: 10 * 60 * 1000,
    message: 'Muitas solicitações em sequência. Aguarde alguns minutos.',
    keyFn: (req) => (req.studentMemberId ? `st:${req.studentMemberId}` : clientIpKey(req)),
  });
  const limitPixCheck = createRateLimiter({
    max: 60,
    windowMs: 10 * 60 * 1000,
    message: 'Muitas consultas de pagamento em sequência. Aguarde alguns instantes.',
    keyFn: (req) => (req.studentMemberId ? `st-pix:${req.studentMemberId}` : clientIpKey(req)),
  });
  router.get('/public/plans', (_req, res) => {
    const plans = store.all(
      'SELECT id, name, duration_days, price_cents FROM plans WHERE active = 1 AND price_cents > 0 AND COALESCE(online_available, 1) = 1 ORDER BY duration_days ASC, price_cents ASC, name ASC',
    );
    res.set('Cache-Control', 'no-cache').json({ plans });
  });

  // Webhook oficial Meta WhatsApp Cloud API (verificacao e recebimento)
  router.get('/whatsapp/webhook', (req, res) => {
    const mode = req.query['hub.mode'];
    const token = String(req.query['hub.verify_token'] || '');
    const challenge = String(req.query['hub.challenge'] || '');
    const expected = String(store.getSettings()?.whatsapp_meta_verify_token || '').trim();
    if (mode === 'subscribe' && expected && token === expected) {
      return res.status(200).type('text/plain').send(challenge);
    }
    return res.sendStatus(403);
  });

  let warnedMissingMetaSecret = false;
  router.post('/whatsapp/webhook', limitWebhook, async (req, res) => {
    try {
      const settings = store.getSettings();
      const appSecret = String(settings?.whatsapp_meta_app_secret || '').trim();
      const configuredPhoneId = String(settings?.whatsapp_meta_phone_number_id || '').trim();
      if (appSecret) {
        const sigHeader = String(req.get('x-hub-signature-256') || '').trim();
        const expectedHex = createHmac('sha256', appSecret)
          .update(req.rawBody || Buffer.from(JSON.stringify(req.body || {})))
          .digest('hex');
        const providedHex = sigHeader.replace(/^sha256=/i, '').toLowerCase();
        const a = Buffer.from(providedHex);
        const b = Buffer.from(expectedHex);
        if (a.length !== b.length || !timingSafeEqual(a, b)) {
          return res.sendStatus(401);
        }
      } else if (configuredPhoneId) {
        const entries = Array.isArray(req.body?.entry) ? req.body.entry : [];
        const phoneIds = [];
        for (const entry of entries) {
          for (const change of (Array.isArray(entry?.changes) ? entry.changes : [])) {
            const pid = change?.value?.metadata?.phone_number_id;
            if (pid !== undefined && pid !== null && String(pid).trim() !== '') {
              phoneIds.push(String(pid).trim());
            }
          }
        }
        const validPhoneIds = req.body?.object === 'whatsapp_business_account'
          && phoneIds.length > 0
          && phoneIds.every((pid) => pid === configuredPhoneId);
        if (!validPhoneIds) {
          return res.status(403).json({ error: 'Payload Meta WhatsApp não corresponde ao Phone Number ID configurado.' });
        }
        if (!warnedMissingMetaSecret) {
          warnedMissingMetaSecret = true;
          console.warn('[META WEBHOOK WARN] whatsapp_meta_app_secret não configurado; validando por phone_number_id. Configure o App Secret para HMAC completo.');
        }
      } else {
        return res.status(503).json({ error: 'Webhook WhatsApp Meta não configurado.' });
      }
      if (whatsappService?.handleMetaWebhook) {
        await whatsappService.handleMetaWebhook(req.body);
      }
      return res.status(200).json({ ok: true });
    } catch (err) {
      console.error('[META WEBHOOK ERROR]', err);
      return res.status(200).json({ ok: false });
    }
  });

  router.get('/public/enrollment-options', (_req, res) => {
    const plans = store.all(
      'SELECT id, name, duration_days, price_cents FROM plans WHERE active = 1 AND price_cents > 0 AND COALESCE(online_available, 1) = 1 ORDER BY duration_days ASC, price_cents ASC, name ASC',
    );
    const modalities = store.all('SELECT id, name, description FROM modalities WHERE active = 1 ORDER BY name ASC');
    const classes = store.all(
      `SELECT c.id, c.name, c.modality_id, mod.name AS modality_name, c.schedule, c.capacity,
              COALESCE(c.allow_new_enrollments, 1) AS allow_new_enrollments,
              COALESCE(c.online_enrollment_mode, 'auto') AS online_enrollment_mode,
              (SELECT COUNT(*) FROM class_enrollments ce WHERE ce.class_id = c.id) AS enrolled_count
       FROM classes c
       LEFT JOIN modalities mod ON mod.id = c.modality_id
       WHERE c.active = 1
       ORDER BY c.name ASC, c.schedule ASC`,
    ).map((c) => {
      const mode = c.online_enrollment_mode || 'auto';
      const allowNew = Number(c.allow_new_enrollments ?? 1) === 1;
      const spotsLeft = mode === 'reception_only' ? null : Math.max(0, Number(c.capacity || 0) - Number(c.enrolled_count || 0));
      return {
        id: c.id,
        name: c.name,
        modality_id: c.modality_id,
        modality_name: c.modality_name,
        schedule: c.schedule,
        capacity: c.capacity,
        allow_new_enrollments: allowNew ? 1 : 0,
        online_enrollment_mode: mode,
        spots_left: spotsLeft,
      };
    });
    res.set('Cache-Control', 'no-cache').json({ plans, modalities, classes });
  });

  router.post('/public/enroll', limitExpensive, handle(async (req, res) => {
    const body = req.body || {};
    const name = String(body.name || '').trim();
    const phone = String(body.phone || '').trim();
    const document = String(body.document || '').replace(/\D/g, '') || null;
    const birthDate = body.birth_date ? String(body.birth_date).trim() : null;
    const modalityId = body.modality_id ? Number(body.modality_id) : null;
    const classId = body.class_id ? Number(body.class_id) : null;
    const planId = body.plan_id ? Number(body.plan_id) : null;
    const photoBase64 = typeof body.photo_base64 === 'string' && body.photo_base64.trim() ? body.photo_base64.trim() : null;
    const childAge = body.child_age ? String(body.child_age).trim() : null;
    const preferredSchedule = body.preferred_schedule ? String(body.preferred_schedule).trim() : null;
    const notes = body.notes ? String(body.notes).trim() : null;
    const guardianName = body.guardian_name ? String(body.guardian_name).trim() : null;
    const guardianCpf = body.guardian_cpf ? String(body.guardian_cpf).replace(/\D/g, '') : null;
    const guardianPhone = body.guardian_phone ? String(body.guardian_phone).trim() : null;
    const guardianRelationship = body.guardian_relationship ? String(body.guardian_relationship).trim() : null;
    const referralCodeRaw = body.referral_code ? String(body.referral_code).trim().toUpperCase() : null;
    const referrer = referralCodeRaw
      ? store.get("SELECT id, name, referral_code FROM members WHERE UPPER(referral_code) = UPPER(?) AND access_role = 'student'", [referralCodeRaw])
      : null;

    if (!name || !phone) {
      return res.status(400).json({ error: 'Informe nome completo e WhatsApp.' });
    }

    const modality = modalityId ? store.get('SELECT * FROM modalities WHERE id = ? AND active = 1', [modalityId]) : null;
    const modalityName = String(body.modality_name || modality?.name || '').trim();
    const cls = classId
      ? store.get(
          `SELECT c.*, (SELECT COUNT(*) FROM class_enrollments ce WHERE ce.class_id = c.id) AS enrolled_count
           FROM classes c WHERE c.id = ? AND c.active = 1`,
          [classId],
        )
      : null;

    if (cls && Number(cls.allow_new_enrollments ?? 1) === 0) {
      return res.status(400).json({ error: 'Esta turma esta fechada para novas matriculas no momento.' });
    }

    const lowerMod = `${modalityName} ${cls?.name || ''}`.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
    const isKidsSwim = (lowerMod.includes('nata') || lowerMod.includes('baby'))
      && (lowerMod.includes('infantil') || lowerMod.includes('baby') || lowerMod.includes('crian'));
    const isReceptionOnly = isKidsSwim || cls?.online_enrollment_mode === 'reception_only';

    if (isReceptionOnly) {
      const ins = store.run(
        `INSERT INTO online_enrollment_requests
         (name, phone, document, birth_date, modality_id, modality_name, class_id, plan_id, child_age, preferred_schedule, notes, source)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          name,
          phone,
          document,
          birthDate,
          modality?.id || null,
          modalityName || 'Natação Infantil / Baby',
          cls?.id || null,
          planId || null,
          childAge,
          preferredSchedule || cls?.schedule || null,
          notes,
          String(body.source || 'site'),
        ],
      );
      return res.status(201).json({
        mode: 'request',
        requestId: ins.lastInsertRowid,
        message: 'Solicitação recebida! As vagas de Natação Infantil e Baby são confirmadas diretamente pela recepção/professor via WhatsApp.',
      });
    }

    const requiresClass = lowerMod.includes('nata') || lowerMod.includes('hidro') || lowerMod.includes('pilates');
    if (requiresClass && !cls) {
      return res.status(400).json({ error: 'Selecione uma turma / horario para esta modalidade.' });
    }
    if (cls && modality && cls.modality_id && Number(cls.modality_id) !== Number(modality.id)) {
      return res.status(400).json({ error: 'A turma selecionada nao pertence a modalidade escolhida.' });
    }
    if (cls && Number(cls.enrolled_count || 0) >= Number(cls.capacity || 0)) {
      return res.status(400).json({ error: 'Esta turma atingiu o limite máximo de vagas.' });
    }

    if (!planId) {
      return res.status(400).json({ error: 'Selecione um plano para concluir a matricula.' });
    }
    const plan = store.get('SELECT * FROM plans WHERE id = ? AND active = 1 AND price_cents > 0 AND COALESCE(online_available, 1) = 1', [planId]);
    if (!plan) {
      return res.status(400).json({ error: 'Plano selecionado nao encontrado.' });
    }
    const planNorm = String(plan.name || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
    const planRequiresClass = planNorm.includes('nata') || planNorm.includes('hidro') || planNorm.includes('pilates');
    if (planRequiresClass && !cls) {
      return res.status(400).json({ error: 'Selecione uma turma / horario para este plano.' });
    }

    if (document) {
      const existing = store.get("SELECT id, status FROM members WHERE REPLACE(REPLACE(COALESCE(document, ''), '.', ''), '-', '') = ?", [document]);
      if (existing) {
        return res.status(409).json({
          error: 'CPF ja cadastrado no sistema. Para renovar ou enviar foto, acesse o Portal do Aluno ou fale com a recepcao.',
        });
      }
    }

    const member = await accessService.createMember({
      name,
      phone,
      document,
      birth_date: birthDate,
      guardian_name: guardianName,
      guardian_cpf: guardianCpf,
      guardian_phone: guardianPhone,
      guardian_relationship: guardianRelationship,
      modality_id: modality?.id || cls?.modality_id || null,
      class_id: cls?.id || null,
      plan_id: plan.id,
      status: 'pending',
    });

    if (referrer && referrer.id !== member.id) {
      const rewardNote = store.getSettings()?.referral_reward_note || null;
      store.run('UPDATE members SET referred_by_member_id = ? WHERE id = ?', [referrer.id, member.id]);
      store.run(
        `INSERT INTO member_referrals (referrer_member_id, referred_member_id, referral_code, referred_name, referred_phone, status, reward_note)
         VALUES (?, ?, ?, ?, ?, 'pending', ?)`,
        [referrer.id, member.id, referrer.referral_code, name, phone, rewardNote],
      );
    }

    let faceSaved = false;
    let faceError = null;
    if (photoBase64) {
      try {
        await accessService.registerFace(member.id, photoBase64);
        faceSaved = true;
      } catch (err) {
        faceError = err.message;
      }
    }

    let pixCharge = null;
    let pixError = null;
    if (gatewayService && typeof gatewayService.createPixCharge === 'function') {
      try {
        pixCharge = await gatewayService.createPixCharge({ member_id: member.id, plan_id: plan.id });
      } catch (err) {
        pixError = err.message;
      }
    }

    const pixStatusToken = pixCharge?.id && authService?.signPixViewToken
      ? authService.signPixViewToken(pixCharge.id)
      : null;

    res.status(201).json({
      mode: 'enrolled',
      member: { id: member.id, name: member.name, status: member.status },
      faceSaved,
      faceError,
      pixCharge,
      pixStatusToken,
      pixError,
      message: pixCharge
        ? 'Cadastro criado! Realize o pagamento via PIX abaixo para liberar a catraca.'
        : 'Cadastro criado! Procure a recepcao ou WhatsApp (62) 98102-0169 para concluir o pagamento.',
    });
  }));

  router.get('/public/pix/:id/status', limitPixCheck, handle(async (req, res) => {
    if (!gatewayService || typeof gatewayService.checkChargeStatus !== 'function') {
      return res.status(404).json({ error: 'Gateway PIX indisponivel.' });
    }
    const chargeId = Number(req.params.id);
    if (!Number.isInteger(chargeId) || chargeId <= 0) {
      return res.status(400).json({ error: 'Cobrança inválida.' });
    }
    if (authService) {
      const parsed = authService.verifyPixViewToken(req.query?.t);
      if (!parsed || parsed.chargeId !== chargeId) {
        return res.status(401).json({ error: 'Token inválido ou expirado.' });
      }
    }
    const result = await gatewayService.checkChargeStatus(chargeId);
    const charge = result?.charge || {};
    const paid = Boolean(result?.paid || charge.status === 'paid');
    res.set('Cache-Control', 'no-store').json({
      id: charge.id ?? chargeId,
      status: paid ? 'paid' : (charge.status || 'pending'),
      paid,
      paid_at: charge.paid_at || null,
    });
  }));

  router.get('/public/pix-charge', limitExpensive, handle(async (req, res) => {
    const parsed = authService?.verifyPixViewToken(req.query?.t);
    if (!parsed) return res.status(401).json({ error: 'Link inválido ou expirado. Peça um novo Pix à recepção.' });
    const row = store.get(
      `SELECT gc.id, gc.status, gc.amount_cents, gc.qr_code, gc.qr_base64, gc.paid_at,
              m.name AS member_name, p.name AS plan_name
       FROM gateway_charges gc
       JOIN members m ON m.id = gc.member_id
       LEFT JOIN plans p ON p.id = gc.plan_id
       WHERE gc.id = ?`,
      [parsed.chargeId],
    );
    if (!row) return res.status(404).json({ error: 'Cobrança não encontrada.' });
    res.set('Cache-Control', 'no-store').json({
      ...row,
      gym_name: store.getSettings().gym_name || 'Academia Oxigênio',
    });
  }));

  router.post('/public/pix-charge/check', limitPixCheck, handle(async (req, res) => {
    if (!gatewayService) throw new Error('Gateway de pagamento não inicializado.');
    const parsed = authService?.verifyPixViewToken(req.body?.token);
    if (!parsed) return res.status(401).json({ error: 'Link inválido ou expirado.' });
    const result = await gatewayService.checkChargeStatus(parsed.chargeId);
    res.set('Cache-Control', 'no-store').json({
      paid: Boolean(result?.paid),
      status: result?.paid ? 'paid' : 'pending',
    });
  }));

  let cachedPortalQrSvg = null;
  router.get('/turnstile/portal-qr.svg', handle(async (_req, res) => {
    if (!cachedPortalQrSvg) {
      cachedPortalQrSvg = await QRCode.toString('https://academiaoxigenio.com/aluno', {
        type: 'svg',
        margin: 1,
        width: 180,
        color: { dark: '#100f0e', light: '#fff8f1' },
      });
    }
    res.set('Content-Type', 'image/svg+xml; charset=utf-8');
    res.set('Cache-Control', 'public, max-age=86400');
    res.send(cachedPortalQrSvg);
  }));

  router.get('/turnstile/display', (req, res) => {
    if (!isLocalDeviceRequest(req)) return res.sendStatus(403);
    const payload = req.query?.rich === '1' && typeof accessService.getTurnstileKioskDisplay === 'function'
      ? accessService.getTurnstileKioskDisplay()
      : accessService.getTurnstileDisplay();
    res.set('Cache-Control', 'no-store').json(payload);
  });
  router.get('/turnstile/ranking', handle(async (req, res) => {
    if (!isLocalDeviceRequest(req)) return res.sendStatus(403);
    const isRich = req.query?.rich === '1';
    const ranking = fitnessRanking(store, undefined, isRich ? 5 : 3);
    if (isRich) {
      const occ = typeof accessService?.getCurrentOccupancy === 'function' ? accessService.getCurrentOccupancy() : null;
      const settings = store.getSettings() || {};
      const notices = resolveGymNotices(settings);
      const streakRanking = consecutiveDaysRanking(store, undefined, 5);
      const themeState = resolveActiveTurnstileTheme(settings);
      return res.set('Cache-Control', 'no-store').json({
        ranking,
        streakRanking,
        occupancy: occ ? { count: occ.count, maxCapacity: occ.maxCapacity } : null,
        notices,
        gymName: settings.gym_name || 'Academia Oxigênio',
        theme: { ...themeState.theme, mode: themeState.mode, date: themeState.date },
      });
    }
    res.set('Cache-Control', 'no-store').json({ ranking });
  }));

  router.get('/public/push-vapid-key', (_req, res) => {
    res.json({ publicKey: resolvedPushService.getPublicKey() });
  });

  router.get('/public/face-upload-info', limitExpensive, handle(async (req, res) => {
    const rawToken = String(req.query?.t || '').trim();
    const parsed = authService?.verifyFaceUploadToken(rawToken);
    if (!parsed) return res.status(401).json({ error: 'Link inválido ou expirado. Solicite um novo link à recepção.' });
    if (authService?.isSingleUseTokenUsed(rawToken)) {
      return res.status(401).json({ error: 'Este link já foi utilizado. Solicite um novo link à recepção.' });
    }
    const member = accessService.getMember(parsed.memberId);
    if (!member) return res.status(404).json({ error: 'Cadastro do aluno não encontrado.' });
    res.set('Cache-Control', 'no-store').json({
      gymName: store.getSettings().gym_name || 'Academia Oxigênio',
      memberName: member.name,
      hasPhoto: Boolean(member.profile_photo),
    });
  }));

  router.post('/public/face-upload', limitExpensive, handle(async (req, res) => {
    const rawToken = String(req.body?.token || '').trim();
    const parsed = authService?.verifyFaceUploadToken(rawToken);
    if (!parsed) return res.status(401).json({ error: 'Link inválido ou expirado. Solicite um novo link à recepção.' });
    if (authService?.isSingleUseTokenUsed(rawToken)) {
      return res.status(401).json({ error: 'Este link já foi utilizado. Solicite um novo link à recepção.' });
    }
    const imageBase64 = typeof req.body?.photo_base64 === 'string' ? req.body.photo_base64.trim() : '';
    if (!imageBase64) return res.status(400).json({ error: 'Envie uma foto válida para cadastrar o FaceID.' });
    const member = await accessService.registerFace(parsed.memberId, imageBase64);
    authService?.consumeSingleUseToken(rawToken, 'face_upload', parsed.exp);
    res.json({ ok: true, memberName: member?.name || 'Aluno' });
  }));

  const resolveEdgeSyncToken = () =>
    String(edgeSyncToken || '').trim() || String(store.getSettings()?.edge_sync_token || '').trim();

  const requireEdgeToken = (req, res, next) => {
    const expected = resolveEdgeSyncToken();
    const authHeader = String(req.get('authorization') || '');
    const bearer = authHeader.toLowerCase().startsWith('bearer ') ? authHeader.slice(7).trim() : '';
    const provided = String(req.get('x-edge-token') || bearer || '').trim();
    if (!expected || !equalSecret(provided, expected)) {
      return res.status(401).json({ error: 'Token de sincronização edge inválido.' });
    }
    return next();
  };

  if (authService) {
    const requireAuth = authService.middleware();
    router.use((req, res, next) => {
      const cleanPath = String(req.path || '').replace(/\/+$/, '') || '/';
      if (cleanPath.startsWith('/edge/') && cleanPath !== '/edge/status' && cleanPath !== '/edge/local-status') return next();
      const replayToken = String(req.get('x-edge-replay-token') || '').trim();
      const expectedEdgeToken = resolveEdgeSyncToken();
      if (replayToken && expectedEdgeToken && isLocalDeviceRequest(req) && equalSecret(replayToken, expectedEdgeToken)) {
        req.authUser = 'edge-sync';
        req.authRole = 'admin';
        return next();
      }
      const isLocalPartnerAction = req.method === 'POST' && /^\/partner-requests\/\d+\/(approve|cancel)$/.test(cleanPath);
      if (((req.method === 'POST' && req.path === '/device/release') || isLocalPartnerAction) && isLocalDeviceRequest(req) &&
          equalSecret(req.get('x-oxigenio-hotkey'), hotkeyToken)) {
        req.authUser = 'hotkey';
        req.authRole = 'reception';
        return next();
      }
      requireAuth(req, res, next);
    });
  }

  // No modo Edge, captura operacoes mutaveis feitas localmente para garantir sincronizacao com a nuvem (inclusive offline)
  router.use((req, res, next) => {
    const isEdgeMode = String(process.env.EDGE_ROLE || '').trim().toLowerCase() === 'edge';
    if (!isEdgeMode || req.get('x-edge-replay-token')) return next();
    const apiPath = String(req.url || req.path || '');
    if (!isSyncableOutboxRequest(req.method, apiPath)) return next();
    const capturedBody = req.body && typeof req.body === 'object' ? req.body : null;
    res.on('finish', () => {
      if (res.statusCode >= 200 && res.statusCode < 300) {
        try {
          enqueueOfflineOperation(store, {
            method: req.method,
            path: apiPath,
            body: capturedBody,
          });
          req.app?.locals?.edgeSyncClient?.pushPendingOutbox?.().catch(() => {});
        } catch (err) {
          console.warn('[EDGE OUTBOX] Falha ao enfileirar operacao offline:', err.message);
        }
      }
    });
    return next();
  });

  router.get('/edge/local-status', requireReception, (req, res) => {
    const isEdge = String(process.env.EDGE_ROLE || '').trim().toLowerCase() === 'edge';
    const syncClient = req.app?.locals?.edgeSyncClient || null;
    const pendingOutbox = isEdge && syncClient ? syncClient.getPendingOutboxCount() : 0;
    const pendingLogs = isEdge && syncClient ? syncClient.getPendingLogsCount() : 0;
    res.set('Cache-Control', 'no-store').json({
      isEdge,
      online: isEdge ? Boolean(syncClient && !syncClient.lastError) : true,
      pendingOutbox,
      pendingLogs,
      lastSyncAt: syncClient?.lastSyncAt || null,
      lastError: syncClient?.lastError || null,
      recoveredFromBackup: Boolean(store.recoveredFromBackup),
    });
  });

  router.get('/edge/status', requireAdmin, (_req, res) => {
    res.json(edgeHub.getStatus());
  });

  router.get('/update-access', requireAdmin, handle(async (req, res) => {
    const local = req.app?.locals?.updateAccess || null;
    const role = String(process.env.EDGE_ROLE || 'standalone').trim().toLowerCase();
    if (req.query?.refresh === '1') await local?.check();
    const machines = [{
      id: role === 'edge' ? 'edge' : 'cloud',
      ...(local?.getStatus() || { state: 'unavailable' }),
    }];
    if (role === 'cloud') {
      const health = edgeHub.getHardwareHealth();
      machines.push({
        id: 'edge',
        ...(health?.updateAccess || { state: 'unavailable' }),
        reportedAt: health?.reportedAt || null,
      });
    }
    res.set('Cache-Control', 'no-store').json({ machines });
  }));

  router.get('/edge/snapshot', requireEdgeToken, (req, res) => {
    res.json(edgeHub.getSnapshot({
      since: typeof req.query?.since === 'string' ? req.query.since : null,
      knownCount: req.query?.knownCount !== undefined ? req.query.knownCount : null,
      knownIdSum: req.query?.knownIdSum !== undefined ? req.query.knownIdSum : null,
    }));
  });

  router.post('/edge/outbox', requireEdgeToken, handle(async (req, res) => {
    const operations = Array.isArray(req.body?.operations) ? req.body.operations : [];
    const localPort = req.socket?.localPort || Number(process.env.PORT || 3000);
    const result = await edgeHub.ingestOutbox(operations, async (op) => {
      const targetUrl = `http://127.0.0.1:${localPort}/api${op.path}`;
      const headers = {
        'Content-Type': 'application/json',
        'x-edge-replay-token': resolveEdgeSyncToken(),
      };
      const init = {
        method: op.method,
        headers,
        signal: AbortSignal.timeout(15000),
      };
      if (op.body !== null && op.body !== undefined && op.method !== 'DELETE') {
        init.body = JSON.stringify(op.body);
      }
      const resp = await fetch(targetUrl, init);
      let errorMsg = null;
      if (!resp.ok) {
        try {
          const json = await resp.json();
          errorMsg = json?.error || json?.message || `HTTP ${resp.status}`;
        } catch {
          errorMsg = `HTTP ${resp.status}`;
        }
      }
      return { ok: resp.ok, status: resp.status, error: errorMsg };
    });
    res.json(result);
  }));

  router.post('/edge/logs', requireEdgeToken, (req, res) => {
    res.json(edgeHub.ingestLogs(req.body?.logs || []));
  });

  router.post('/edge/controlid-users', requireEdgeToken, (req, res) => {
    res.json(edgeHub.ingestControlIdLinks(req.body?.links || []));
  });

  router.get('/edge/member-photos', requireEdgeToken, (req, res) => {
    const ids = String(req.query.ids || '')
      .split(',')
      .map((v) => Number(v.trim()))
      .filter((n) => Number.isInteger(n) && n > 0);
    res.json(edgeHub.exportMemberPhotos(ids));
  });

  router.post('/edge/member-photos', requireEdgeToken, (req, res) => {
    res.json(edgeHub.ingestMemberPhotos(req.body?.photos || []));
  });

  router.post('/edge/commands/ack', requireEdgeToken, (req, res) => {
    res.json({ ok: edgeHub.ackCommand(req.body?.id) });
  });

  router.post('/edge/hardware-health', requireEdgeToken, (req, res) => {
    res.json(edgeHub.ingestHardwareHealth(req.body || {}));
  });

  const safeSseWrite = (res, chunk, onFail) => {
    if (res.writableEnded || res.destroyed) {
      onFail?.();
      return false;
    }
    try {
      res.write(chunk);
      return true;
    } catch {
      onFail?.();
      return false;
    }
  };

  router.get('/edge/commands', requireEdgeToken, (req, res) => {
    res.set({
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.flushHeaders?.();

    let cleaned = false;
    let keepAlive = null;
    let unsubscribe = () => {};
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      if (keepAlive) clearInterval(keepAlive);
      unsubscribe();
    };

    if (!safeSseWrite(res, ': connected\n\n', cleanup)) return;

    unsubscribe = edgeHub.subscribeCommands((cmd) => {
      safeSseWrite(res, `event: command\ndata: ${JSON.stringify(cmd)}\n\n`, cleanup);
    });

    keepAlive = setInterval(() => {
      safeSseWrite(res, ': ping\n\n', cleanup);
    }, 25000);
    keepAlive.unref?.();

    req.on('close', cleanup);
    res.on('close', cleanup);
    res.on('error', cleanup);
  });

  const LOCAL_RELEASE_ORIGINS = new Set([
    'https://sistema.academiaoxigenio.com',
    'http://localhost:3000',
    'http://127.0.0.1:3000',
  ]);

  const applyLocalReleaseCors = (req, res) => {
    const origin = String(req.get('origin') || '').trim();
    if (origin) {
      if (!LOCAL_RELEASE_ORIGINS.has(origin)) return false;
      res.set('Access-Control-Allow-Origin', origin);
      res.set('Vary', 'Origin');
    }
    res.set('Access-Control-Allow-Methods', 'POST, OPTIONS');
    res.set('Access-Control-Allow-Headers', 'Content-Type, X-Requested-With');
    res.set('Access-Control-Allow-Private-Network', 'true');
    return true;
  };

  router.options('/edge/local-release', (req, res) => {
    if (String(process.env.EDGE_ROLE || '').trim().toLowerCase() === 'cloud') return res.sendStatus(404);
    if (!isLocalDeviceRequest(req)) return res.sendStatus(403);
    if (!applyLocalReleaseCors(req, res)) return res.sendStatus(403);
    return res.sendStatus(204);
  });

  router.post(
    '/edge/local-release',
    handle(async (req, res) => {
      if (String(process.env.EDGE_ROLE || '').trim().toLowerCase() === 'cloud') return res.sendStatus(404);
      if (!isLocalDeviceRequest(req)) return res.sendStatus(403);
      if (!applyLocalReleaseCors(req, res)) return res.sendStatus(403);
      const origin = String(req.get('origin') || '').trim();
      const hasValidHotkey = Boolean(hotkeyToken && equalSecret(req.get('x-oxigenio-hotkey'), hotkeyToken));
      if (req.get('x-requested-with') !== 'oxigenio-admin' && !hasValidHotkey) {
        return res.status(403).json({ error: 'Cabeçalho de autorização local ausente.' });
      }
      if (!origin && !hasValidHotkey) {
        return res.status(403).json({ error: 'Origem local obrigatória.' });
      }
      const direction = req.body?.direction || null;
      const turnstileId = req.body?.turnstile_id ? Number(req.body.turnstile_id) : null;
      const result = await accessService.releaseTurnstile(direction, 'LIBERADO', { turnstileId });
      auditService.log({
        actorUser: 'recepcao-local',
        actorRole: 'reception',
        action: 'device.release',
        entity: 'turnstile',
        entityId: turnstileId,
        details: { direction, via: 'edge-local' },
      });
      res.json({ ok: true, local: true, result });
    }),
  );

  router.post('/turnstile/preview', handle(async (req, res) => {
    if (!isLocalDeviceRequest(req)) return res.sendStatus(403);
    accessService.previewTurnstileDisplay(req.body?.outcome);
    res.json({ ok: true });
  }));

  router.post('/turnstile/face-mirror', requireReception, (req, res) => {
    const state = accessService.setFaceMirror(req.body || {});
    res.json({ ok: true, active: Boolean(state?.active) });
  });

  const buildTurnstileThemesResponse = (settings, { year = null, date = null } = {}) => {
    const resolved = resolveActiveTurnstileTheme(settings, date || undefined);
    const targetYear = Number(year) || Number(resolved.date.slice(0, 4));
    return {
      mode: resolved.mode,
      date: resolved.date,
      manualId: settings.turnstile_theme_manual_id || 'default',
      activeTheme: resolved.theme,
      themes: listTurnstileThemesForYear(settings, targetYear),
      customThemes: parseCustomTurnstileThemes(settings.turnstile_holiday_custom_json),
      presets: Object.entries(THEME_STYLE_PRESETS).map(([id, p]) => ({
        id,
        label: p.label,
        accent: p.palette.accent,
        accentWarm: p.palette.accentWarm,
        particleMode: p.particleMode,
        logoUrl: p.logoUrl,
      })),
    };
  };

  router.get('/turnstile/themes', requireReception, handle((req, res) => {
    const settings = store.getSettings() || {};
    res.set('Cache-Control', 'no-store').json(
      buildTurnstileThemesResponse(settings, {
        year: req.query?.year || null,
        date: req.query?.date || null,
      }),
    );
  }));

  router.put('/turnstile/themes', requireReception, handle((req, res) => {
    const raw = req.body && typeof req.body === 'object' ? req.body : {};
    const patch = {};
    if (raw.mode !== undefined) {
      const mode = String(raw.mode || 'auto').trim().toLowerCase();
      if (!['auto', 'manual', 'off'].includes(mode)) {
        throw Object.assign(new Error('Modo de tema da catraca inválido.'), { statusCode: 400 });
      }
      patch.turnstile_theme_mode = mode;
    }
    if (raw.manualId !== undefined) {
      patch.turnstile_theme_manual_id = String(raw.manualId || 'default').trim().slice(0, 80) || 'default';
    }
    if (raw.customThemes !== undefined) {
      const normalized = parseCustomTurnstileThemes(raw.customThemes);
      patch.turnstile_holiday_custom_json = JSON.stringify(normalized);
    }
    if (Object.keys(patch).length > 0) {
      store.updateSettings(patch);
      auditService?.log({
        actorUser: req.authUser,
        actorRole: req.authRole,
        action: 'turnstile.themes.update',
        entity: 'settings',
        details: { mode: patch.turnstile_theme_mode, manualId: patch.turnstile_theme_manual_id },
      });
    }
    res.json(buildTurnstileThemesResponse(store.getSettings() || {}));
  }));

  router.get('/turnstile/events', requireStaff, (req, res) => {
    res.set({
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.flushHeaders?.();

    let cleaned = false;
    let keepAlive = null;
    let unsubscribe = () => {};
    let unsubscribeDenied = () => {};
    let unsubscribeAccessLog = () => {};
    let unsubscribePartner = () => {};
    let unsubscribeHardware = () => {};
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      if (keepAlive) clearInterval(keepAlive);
      unsubscribe();
      unsubscribeDenied();
      unsubscribeAccessLog();
      unsubscribePartner();
      unsubscribeHardware();
    };

    if (!safeSseWrite(res, ': connected\n\n', cleanup)) return;

    unsubscribe = typeof accessService.onTurnstileRelease === 'function'
      ? accessService.onTurnstileRelease((event) => {
          safeSseWrite(res, `event: release\ndata: ${JSON.stringify(event)}\n\n`, cleanup);
        })
      : () => {};

    unsubscribeDenied = typeof accessService.onTurnstileDenied === 'function'
      ? accessService.onTurnstileDenied((event) => {
          safeSseWrite(res, `event: denied\ndata: ${JSON.stringify(event)}\n\n`, cleanup);
        })
      : () => {};

    unsubscribeAccessLog = typeof accessService.onAccessLog === 'function'
      ? accessService.onAccessLog((event) => {
          safeSseWrite(res, `event: access_log\ndata: ${JSON.stringify(event)}\n\n`, cleanup);
        })
      : () => {};

    unsubscribePartner = typeof accessService.onPartnerRequest === 'function'
      ? accessService.onPartnerRequest((type, payload) => {
          safeSseWrite(res, `event: ${type}\ndata: ${JSON.stringify(payload)}\n\n`, cleanup);
        })
      : () => {};

    unsubscribeHardware = typeof accessService.onHardwareAlert === 'function'
      ? accessService.onHardwareAlert((type, payload) => {
          safeSseWrite(res, `event: ${type}\ndata: ${JSON.stringify(payload)}\n\n`, cleanup);
        })
      : () => {};

    keepAlive = setInterval(() => {
      safeSseWrite(res, ': ping\n\n', cleanup);
    }, 25000);
    keepAlive.unref?.();

    req.on('close', cleanup);
    res.on('close', cleanup);
    res.on('error', cleanup);
  });

  router.get('/partner-requests/pending', requireStaff, (_req, res) => {
    res.json(accessService.listPendingPartnerRequests());
  });

  router.post('/partner-requests/:id/approve', requireReception, async (req, res, next) => {
    try {
      res.json(await accessService.approvePartnerRequest(req.params.id));
    } catch (err) {
      next(err);
    }
  });

  router.post('/partner-requests/:id/cancel', requireReception, (req, res, next) => {
    try {
      res.json(accessService.cancelPartnerRequest(req.params.id));
    } catch (err) {
      next(err);
    }
  });

  router.get('/auth/status', (req, res) => {
    res.set('Cache-Control', 'no-store');
    if (!authService) {
      return res.json({
        enabled: false,
        authenticated: true,
        username: 'admin',
        role: 'admin',
        idleTimeoutMinutes: 0,
        sessionTtlHours: 168,
        operators: [],
      });
    }
    const enabled = authService.isEnabled();
    const session = enabled ? authService.getSessionFromRequest(req) : null;
    const settings = store.getSettings();
    const authenticated = !enabled || Boolean(session);
    return res.json({
      enabled,
      authenticated,
      username: authenticated ? (session?.u || settings.auth_username || 'admin') : null,
      displayName: session ? authService.getAccount(session.u)?.display_name || null : null,
      individualAccount: Boolean(session && authService.getAccount(session.u)),
      role: authenticated ? (session?.role || 'admin') : null,
      hasPassword: Boolean(settings.auth_password_hash),
      idleTimeoutMinutes: authService.getIdleTimeoutMinutes(),
      sessionTtlHours: Math.round(authService.getSessionTtlMs() / (60 * 60 * 1000)),
      operators: enabled && authenticated ? authService.listLoginOperators() : [],
    });
  });

  router.post('/auth/login', limitLogin, (req, res) => {
    if (!authService || !authService.isEnabled()) {
      return res.json({ ok: true, enabled: false });
    }
    const { username, password, rememberSession } = req.body || {};
    const user = authService.authenticateUser(username, password);
    if (!user) {
      auditService?.log({
        actorUser: String(username || '').slice(0, 64) || 'unknown',
        actorRole: 'anonymous',
        action: 'auth.login_failed',
        entity: 'auth',
        details: { ip: clientIpKey(req), route: 'login' },
      });
      return res.status(401).json({ error: 'Usuário ou senha inválidos.' });
    }
    authService.setSessionCookie(req, res, user.username, user.role, {
      persistent: rememberSession !== false,
    });
    auditService?.log({ actorUser: user.username, actorRole: user.role, action: 'auth.login', entity: 'auth' });
    return res.json({
      ok: true,
      username: user.username,
      displayName: user.display_name || null,
      individualAccount: Boolean(user.id),
      role: user.role,
      idleTimeoutMinutes: authService.getIdleTimeoutMinutes(),
    });
  });

  router.post('/auth/switch', limitLogin, (req, res) => {
    if (!authService || !authService.isEnabled()) {
      return res.json({ ok: true, enabled: false, username: 'admin', role: 'admin' });
    }
    const { username, password, rememberSession } = req.body || {};
    const user = authService.authenticateUser(username, password);
    if (!user) {
      auditService?.log({
        actorUser: String(username || '').slice(0, 64) || 'unknown',
        actorRole: req.authRole || 'anonymous',
        action: 'auth.login_failed',
        entity: 'auth',
        details: { ip: clientIpKey(req), route: 'switch' },
      });
      return res.status(401).json({ error: 'Usuário ou senha inválidos.' });
    }
    const previousUser = req.authUser || null;
    authService.setSessionCookie(req, res, user.username, user.role, {
      persistent: rememberSession !== false,
    });
    auditService?.log({
      actorUser: user.username,
      actorRole: user.role,
      action: 'auth.switch_operator',
      entity: 'auth',
      details: { previousUser, nextUser: user.username, role: user.role },
    });
    return res.json({
      ok: true,
      username: user.username,
      displayName: user.display_name || null,
      individualAccount: Boolean(user.id),
      role: user.role,
      idleTimeoutMinutes: authService.getIdleTimeoutMinutes(),
    });
  });

  router.post('/auth/logout', (req, res) => {
    if (authService) {
      const session = authService.getSessionFromRequest(req);
      if (session?.u) {
        authService.revokeUserTokens(session.u);
      }
      authService.clearSessionCookie(res);
    }
    return res.json({ ok: true });
  });

  router.post(
    '/auth/setup',
    requireAdmin,
    limitSetup,
    handle(async (req, res) => {
      if (!authService) throw new Error('Serviço de autenticação não inicializado.');
      const { enabled, username, password, idleTimeoutMinutes, sessionTtlHours } = req.body || {};
      const result = authService.configure({
        enabled: Boolean(enabled),
        username,
        password,
        idleTimeoutMinutes,
        sessionTtlHours,
      });
      if (result.enabled) {
        authService.setSessionCookie(req, res, result.username);
      } else {
        authService.clearSessionCookie(res);
      }
      auditService?.log({
        actorUser: req.authUser,
        actorRole: req.authRole,
        action: 'auth.setup',
        entity: 'auth',
        details: {
          enabled: Boolean(result.enabled),
          username: result.username || null,
          idleTimeoutMinutes: result.idleTimeoutMinutes,
          sessionTtlHours: result.sessionTtlHours,
        },
      });
      res.json({ ok: true, ...result });
    }),
  );

  // ---- RBAC (Usuários), Auditoria & Backups ----
  router.get('/auth/users', requireAdmin, handle(async (_req, res) => {
    res.json(authService ? authService.listUsers() : []);
  }));

  router.post('/auth/me/password', limitSetup, handle(async (req, res) => {
    if (!authService?.isEnabled() || !req.authUser) {
      throw Object.assign(new Error('Entre com a sua conta para trocar a senha.'), { statusCode: 400 });
    }
    const user = authService.changeOwnPassword(req.authUser, req.body?.current_password, req.body?.new_password);
    authService.setSessionCookie(req, res, user.username, user.role);
    audit(req, 'auth.password_change', 'auth');
    res.json({ ok: true });
  }));

  // Impede que a pessoa se tranque para fora ao editar a própria conta.
  const assertNotOwnAccount = (req, message) => {
    const own = authService.getAccount(req.authUser);
    if (own && own.id === Number(req.params.id)) {
      throw Object.assign(new Error(message), { statusCode: 400 });
    }
  };

  router.post('/auth/users', requireAdmin, handle(async (req, res) => {
    if (!authService) throw new Error('Serviço de autenticação não inicializado.');
    const user = authService.createUser(req.body || {});
    auditService.log({
      actorUser: req.authUser,
      actorRole: req.authRole,
      action: 'user.create',
      entity: 'app_user',
      entityId: user.id,
      details: { username: user.username, display_name: user.display_name, role: user.role },
    });
    res.status(201).json(user);
  }));

  router.put('/auth/users/:id', requireAdmin, handle(async (req, res) => {
    if (!authService) throw new Error('Serviço de autenticação não inicializado.');
    const body = req.body || {};
    if (body.active !== undefined || body.role !== undefined) {
      assertNotOwnAccount(req, 'Peça a outro administrador para mudar o perfil ou desativar a sua própria conta.');
    }
    const user = authService.updateUser(req.params.id, body);
    auditService.log({
      actorUser: req.authUser,
      actorRole: req.authRole,
      action: 'user.update',
      entity: 'app_user',
      entityId: user.id,
      details: {
        username: user.username,
        role: user.role,
        active: user.active,
        ...(body.password ? { password_reset: true } : {}),
      },
    });
    res.json(user);
  }));

  router.delete('/auth/users/:id', requireAdmin, handle(async (req, res) => {
    if (!authService) throw new Error('Serviço de autenticação não inicializado.');
    assertNotOwnAccount(req, 'Você não pode excluir a sua própria conta.');
    const result = authService.deleteUser(req.params.id);
    auditService.log({
      actorUser: req.authUser,
      actorRole: req.authRole,
      action: 'user.delete',
      entity: 'app_user',
      entityId: req.params.id,
    });
    res.json(result);
  }));

  router.get('/audit-logs', requireAdmin, handle(async (req, res) => {
    res.json(auditService.list({
      limit: req.query.limit || 100,
      entity: req.query.entity || null,
      actorUser: req.query.actor_user || null,
      action: req.query.action || null,
      actionPrefix: req.query.action_prefix || null,
      category: req.query.category || null,
      search: req.query.search || null,
    }));
  }));

  router.post('/backups', requireAdmin, limitExpensive, handle(async (req, res) => {
    const backup = backupService.createBackup();
    let gdrive = null;
    try {
      gdrive = await gdriveBackup.syncBackup(backup);
    } catch (err) {
      gdrive = { ok: false, error: err.message };
    }
    auditService.log({
      actorUser: req.authUser,
      actorRole: req.authRole,
      action: 'backup.create',
      entity: 'backup',
      entityId: backup.filename,
      details: { size: backup.size_bytes ?? backup.size, gdrive },
    });
    res.status(201).json({ ...backup, gdrive });
  }));

  router.post('/backups/gdrive/sync', requireAdmin, limitExpensive, handle(async (req, res) => {
    const backup = backupService.createBackup();
    const gdrive = await gdriveBackup.syncBackup(backup, { force: true });
    auditService.log({
      actorUser: req.authUser,
      actorRole: req.authRole,
      action: 'backup.gdrive.sync',
      entity: 'backup',
      entityId: backup.filename,
      details: gdrive,
    });
    res.json({ ok: true, backup, gdrive });
  }));

  router.get('/backups/gdrive/auth-url', requireAdmin, handle(async (req, res) => {
    const redirectUri = `${req.protocol}://${req.get('host')}/api/backups/gdrive/callback`;
    const state = authService ? authService.signOAuthState('gdrive_backup') : null;
    const url = gdriveBackup.buildAuthUrl(redirectUri, { state });
    res.json({ url, redirectUri });
  }));

  router.get('/backups/gdrive/callback', requireAdmin, handle(async (req, res) => {
    if (req.query?.error) {
      store.updateSettings({ backup_gdrive_last_error: String(req.query.error) });
      return res.redirect('/#settings');
    }
    if (authService && !authService.verifyOAuthState(req.query?.state, 'gdrive_backup')) {
      return res.status(400).send('Estado OAuth inválido ou expirado. Inicie a conexão novamente.');
    }
    const code = String(req.query?.code || '').trim();
    if (!code) return res.status(400).send('Código de autorização ausente.');
    const redirectUri = `${req.protocol}://${req.get('host')}/api/backups/gdrive/callback`;
    await gdriveBackup.exchangeAuthCode(code, redirectUri);
    res.redirect('/#settings');
  }));

  router.get('/backups', requireAdmin, handle(async (_req, res) => {
    res.json(backupService.listBackups());
  }));

  router.get('/backups/csv/:kind', requireAdmin, handle(async (req, res) => {
    const exported = backupService.buildCsvExport(req.params.kind);
    auditService?.log({
      actorUser: req.authUser,
      actorRole: req.authRole,
      action: 'backup.download',
      entity: 'backup_csv',
      entityId: String(req.params.kind || ''),
    });
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${exported.filename}"`);
    res.send(exported.content);
  }));

  router.get('/backups/:filename', requireAdmin, handle(async (req, res) => {
    const filePath = backupService.getBackupPath(req.params.filename);
    auditService?.log({
      actorUser: req.authUser,
      actorRole: req.authRole,
      action: 'backup.download',
      entity: 'backup_sqlite',
      entityId: String(req.params.filename || ''),
    });
    res.download(filePath);
  }));

  router.get('/health', (_req, res) => {
    res.json({ ok: true, timestamp: new Date().toISOString() });
  });

  router.get('/edge/tray-status', (req, res) => {
    if (!isLocalDeviceRequest(req)) return res.sendStatus(403);
    const hw = req.app?.locals?.edgeWatchdog || {};
    res.set('Cache-Control', 'no-store').json({
      ok: true,
      role: String(process.env.EDGE_ROLE || 'local').trim().toLowerCase(),
      hostConnected: Boolean(hw.hostConnected),
      hostError: hw.hostError || null,
      readerConnected: Boolean(hw.readerConnected),
      readerError: hw.readerError || null,
      turnstileConnected: Boolean(hw.turnstileConnected),
      turnstileError: hw.turnstileError || null,
      alerts: Array.isArray(hw.alerts) ? hw.alerts : [],
      checkedAt: hw.checkedAt || null,
    });
  });

  router.get('/hardware/health', requireStaff, (req, res) => {
    const role = String(process.env.EDGE_ROLE || 'local').trim().toLowerCase();
    const monitor = req.app?.locals?.hardwareMonitor || null;
    if (role === 'cloud') {
      const edgeHealth = edgeHub.getHardwareHealth();
      const cloudDb = {
        driver: store?.driverName || (store?.isNative ? 'node:sqlite' : 'sql.js'),
        isWal: Boolean(store?.isNative && store?.filePath),
      };
      const edgeSt = edgeHub.getStatus();
      if (edgeHealth) {
        return res.set('Cache-Control', 'no-store').json({
          ...edgeHealth,
          role: 'cloud',
          edgeConnectedClients: edgeSt.connectedClients,
          lastEdgeSeenAt: edgeSt.lastEdgeSeenAt,
          cloudDb,
        });
      }
      return res.set('Cache-Control', 'no-store').json({
        ok: true,
        role: 'cloud',
        edgeConnectedClients: edgeSt.connectedClients,
        lastEdgeSeenAt: edgeSt.lastEdgeSeenAt,
        turnstiles: [],
        readers: [],
        alerts: edgeSt.connectedClients === 0
          ? [{ kind: 'network', name: 'PC Local (Edge)', ip: '', error: 'Aguardando conexão do servidor local', offlineSince: null }]
          : [],
        checkedAt: null,
        cloudDb,
      });
    }
    const report = monitor ? monitor.getHealthReport() : {
      ok: true,
      role,
      ...(req.app?.locals?.edgeWatchdog || {}),
      db: {
        driver: store?.driverName || (store?.isNative ? 'node:sqlite' : 'sql.js'),
        isWal: Boolean(store?.isNative && store?.filePath),
      },
    };
    return res.set('Cache-Control', 'no-store').json(report);
  });

  router.get(
    '/dashboard',
    requireReception,
    handle(async (_req, res) => {
      res.json(accessService.getDashboardSummary());
    }),
  );

  router.get(
    '/reports/analytics',
    requireAdmin,
    handle(async (req, res) => {
      res.json(accessService.getAnalyticsReport(req.query.month));
    }),
  );

  router.get(
    '/reports/churn-risk',
    requireReception,
    handle(async (req, res) => {
      res.json(accessService.getChurnRiskMembers({ limit: Number(req.query.limit || 25) }));
    }),
  );

  router.get(
    '/reports/peak-hours',
    requireReception,
    handle(async (req, res) => {
      res.json(accessService.getPeakHoursHeatmap({ days: Number(req.query.days || 30) }));
    }),
  );

  router.get(
    '/reports/reactivation-segments',
    requireAdmin,
    handle(async (req, res) => {
      res.json(accessService.getReactivationSegments({ limit: Number(req.query.limit || 40) }));
    }),
  );

  router.post(
    '/reports/reactivation-campaign',
    requireAdmin,
    limitExpensive,
    handle(async (req, res) => {
      const segment = String(req.body?.segment || 'absent_10d').trim();
      const customMessage = String(req.body?.message || '').trim();
      const memberIds = Array.isArray(req.body?.member_ids) ? req.body.member_ids.map(Number).filter(Boolean) : null;
      if (!customMessage) {
        return res.status(400).json({ error: 'Informe a mensagem da campanha.' });
      }
      if (!whatsappService || !whatsappService.isReadyToSend()) {
        return res.status(503).json({ error: 'WhatsApp não está conectado para disparo automático.' });
      }
      const segments = accessService.getReactivationSegments({ limit: 50 });
      const list = Array.isArray(segments[segment]) ? segments[segment] : [];
      const targets = (memberIds ? list.filter((m) => memberIds.includes(Number(m.id))) : list).slice(0, 40);
      let sent = 0;
      let failed = 0;
      for (const m of targets) {
        const firstName = String(m.name || '').trim().split(/\s+/)[0] || 'aluno';
        const text = customMessage
          .replace(/\{nome\}/gi, firstName)
          .replace(/\{nome_completo\}/gi, String(m.name || '').trim())
          .replace(/\{plano\}/gi, String(m.plan_name || 'seu plano'));
        try {
          await whatsappService.sendImmediate({
            memberId: m.id,
            phone: m.phone,
            text,
            type: `campaign_${segment}`,
            refKey: `campaign:${segment}:${m.id}:${segments.today}`,
          });
          sent += 1;
        } catch {
          failed += 1;
        }
      }
      auditService?.log({
        actorUser: req.authUser,
        actorRole: req.authRole,
        action: 'whatsapp.campaign',
        entity: 'whatsapp',
        entityId: segment,
        details: { sent, failed, targets: targets.length },
      });
      res.json({ ok: true, segment, sent, failed, totalTargets: targets.length });
    }),
  );

  // Configuracoes e Catraca Control iD
  router.get('/settings', requireReception, (req, res) => {
    const settings = maskSettings(store.getSettings());
    res.json(req.authRole === 'reception' ? pickReceptionSettings(settings) : settings);
  });

  router.put(
    '/settings',
    requireAdmin,
    handle(async (req, res) => {
      const raw = req.body && typeof req.body === 'object' ? req.body : {};
      const payload = {};
      for (const key of Object.keys(raw)) {
        if (ALLOWED_SETTINGS_KEYS.has(key)) {
          payload[key] = raw[key];
        }
      }
      for (const key of SECRET_SETTING_KEYS) {
        if (payload[key] === '******') delete payload[key];
      }
      if (payload.controlid_password === '') {
        delete payload.controlid_password;
      }
      if (payload.controlid_ip !== undefined) validateDeviceHost(payload.controlid_ip, 'IP da Control iD');
      if (payload.toletus_ip !== undefined && String(payload.toletus_ip).trim() !== '') {
        validateDeviceHost(payload.toletus_ip, 'IP da Toletus');
      }
      if (payload.controlid_port !== undefined) validatePort(payload.controlid_port, 'Porta da Control iD');
      if (payload.toletus_port !== undefined && String(payload.toletus_port).trim() !== '') {
        validatePort(payload.toletus_port, 'Porta da Toletus');
      }
      if (payload.turnstile_theme_mode !== undefined) {
        const mode = String(payload.turnstile_theme_mode || 'auto').trim().toLowerCase();
        payload.turnstile_theme_mode = ['auto', 'manual', 'off'].includes(mode) ? mode : 'auto';
      }
      if (payload.turnstile_theme_manual_id !== undefined) {
        payload.turnstile_theme_manual_id = String(payload.turnstile_theme_manual_id || 'default').trim().slice(0, 80) || 'default';
      }
      if (payload.turnstile_holiday_custom_json !== undefined) {
        payload.turnstile_holiday_custom_json = JSON.stringify(parseCustomTurnstileThemes(payload.turnstile_holiday_custom_json));
      }
      if (payload.mp_point_terminal_id !== undefined) {
        payload.mp_point_terminal_id = String(payload.mp_point_terminal_id || '').trim().slice(0, 128);
      }
      if (payload.mp_point_terminals_json !== undefined) {
        const rawList = Array.isArray(payload.mp_point_terminals_json)
          ? payload.mp_point_terminals_json
          : (() => {
              const txt = String(payload.mp_point_terminals_json || '').trim();
              if (!txt) return [];
              try {
                return JSON.parse(txt);
              } catch {
                throw Object.assign(new Error('Lista de maquininhas Point inválida.'), { statusCode: 400 });
              }
            })();
        if (!Array.isArray(rawList)) {
          throw Object.assign(new Error('Lista de maquininhas Point inválida.'), { statusCode: 400 });
        }
        const seenIds = new Set();
        const sanitized = [];
        for (const item of rawList) {
          const id = String(item?.id || '').trim().slice(0, 128);
          if (!id || seenIds.has(id)) continue;
          seenIds.add(id);
          sanitized.push({
            id,
            alias: String(item?.alias || '').trim().slice(0, 60),
            operating_mode: String(item?.operating_mode || 'PDV').trim().toUpperCase() || 'PDV',
            pos_id: item?.pos_id != null && item.pos_id !== '' ? String(item.pos_id).trim().slice(0, 64) : null,
            store_id: item?.store_id != null && item.store_id !== '' ? String(item.store_id).trim().slice(0, 64) : null,
            external_pos_id: item?.external_pos_id != null && item.external_pos_id !== '' ? String(item.external_pos_id).trim().slice(0, 80) : null,
          });
          if (sanitized.length >= 50) break;
        }
        payload.mp_point_terminals_json = JSON.stringify(sanitized);
      }
      const updated = store.updateSettings(payload);
      auditService?.log({
        actorUser: req.authUser,
        actorRole: req.authRole,
        action: 'settings.update',
        entity: 'settings',
        details: { keys: Object.keys(payload) },
      });
      res.json(maskSettings(updated));
    }),
  );

  router.post(
    '/device/test',
    requireAdmin,
    handle(async (_req, res) => {
      if (String(process.env.EDGE_ROLE || '').trim().toLowerCase() === 'cloud') {
        const st = edgeHub.getStatus();
        return res.json({
          ok: st.connectedClients > 0,
          edgeManaged: true,
          message: st.connectedClients > 0
            ? 'Modo Nuvem ativo: agente local (Edge) conectado e comunicando com o FaceID na recepção.'
            : 'Modo Nuvem ativo, mas o agente local (Edge) está offline no momento.',
        });
      }
      try {
        const result = await controlId.testConnection();
        res.json(result);
      } catch (err) {
        err.statusCode = err.statusCode || 400;
        throw err;
      }
    }),
  );

  router.post(
    '/device/test-toletus',
    requireAdmin,
    handle(async (_req, res) => {
      if (String(process.env.EDGE_ROLE || '').trim().toLowerCase() === 'cloud') {
        const st = edgeHub.getStatus();
        return res.json({
          ok: st.connectedClients > 0,
          edgeManaged: true,
          message: st.connectedClients > 0
            ? 'Modo Nuvem ativo: agente local (Edge) conectado e comunicando com a catraca Toletus na recepção.'
            : 'Modo Nuvem ativo, mas o agente local (Edge) está offline no momento.',
        });
      }
      try {
        const result = await toletus.testConnection();
        res.json(result);
      } catch (err) {
        err.statusCode = err.statusCode || 400;
        throw err;
      }
    }),
  );

  router.post(
    '/device/release',
    requireReception,
    handle(async (req, res) => {
      const direction = req.body?.direction || null;
      const turnstileId = req.body?.turnstile_id ? Number(req.body.turnstile_id) : null;
      const isCloudRole = String(process.env.EDGE_ROLE || '').trim().toLowerCase() === 'cloud';
      const result = isCloudRole
        ? { queuedForEdge: true, command: edgeHub.enqueueCommand('release', { direction, turnstileId }) }
        : await accessService.releaseTurnstile(direction, 'LIBERADO', { turnstileId });
      auditService.log({
        actorUser: req.authUser || 'hotkey',
        actorRole: req.authRole || 'system',
        action: 'device.release',
        entity: 'turnstile',
        entityId: turnstileId,
        details: { direction },
      });
      res.json({ ok: true, result });
    }),
  );

  router.get('/occupancy', requireStaff, handle(async (_req, res) => {
    res.json(accessService.getCurrentOccupancy());
  }));

  router.post('/occupancy/:memberId/exit', requireReception, handle(async (req, res) => {
    const result = accessService.markMemberExited(req.params.memberId);
    auditService?.log({
      actorUser: req.authUser,
      actorRole: req.authRole,
      action: 'access.manual_exit',
      entity: 'member',
      entityId: String(req.params.memberId),
    });
    res.json(result);
  }));

  router.post('/devices/readers/sync-all', requireAdmin, handle(async (_req, res) => {
    res.json(await accessService.syncAllReaders());
  }));

  // ---- Multiplas Catracas & Leitores Faciais ----
  router.get('/devices/turnstiles', requireStaff, (_req, res) => {
    res.json({ items: deviceService.listTurnstiles() });
  });

  router.post('/devices/turnstiles', requireAdmin, (req, res) => {
    const item = deviceService.createTurnstile(req.body || {});
    res.status(201).json({ item });
  });

  router.put('/devices/turnstiles/:id', requireAdmin, (req, res) => {
    const item = deviceService.updateTurnstile(req.params.id, req.body || {});
    res.json({ item });
  });

  router.delete('/devices/turnstiles/:id', requireAdmin, (req, res) => {
    const result = deviceService.deleteTurnstile(req.params.id);
    auditService?.log({
      actorUser: req.authUser,
      actorRole: req.authRole,
      action: 'device.turnstile.delete',
      entity: 'turnstile',
      entityId: req.params.id,
    });
    res.json(result);
  });

  router.post(
    '/devices/turnstiles/:id/test',
    requireAdmin,
    handle(async (req, res) => {
      const result = await deviceService.testTurnstile(req.params.id);
      res.json(result);
    }),
  );

  router.post(
    '/devices/turnstiles/:id/apply',
    requireAdmin,
    handle(async (req, res) => {
      const result = await deviceService.applyTurnstileConfig(req.params.id);
      res.json(result);
    }),
  );

  router.get('/devices/readers', requireStaff, (_req, res) => {
    res.json({ items: deviceService.listReaders() });
  });

  router.post('/devices/readers', requireAdmin, (req, res) => {
    const item = deviceService.createReader(req.body || {});
    res.status(201).json({ item });
  });

  router.put('/devices/readers/:id', requireAdmin, (req, res) => {
    const item = deviceService.updateReader(req.params.id, req.body || {});
    res.json({ item });
  });

  router.delete('/devices/readers/:id', requireAdmin, (req, res) => {
    const result = deviceService.deleteReader(req.params.id);
    auditService?.log({
      actorUser: req.authUser,
      actorRole: req.authRole,
      action: 'device.reader.delete',
      entity: 'reader',
      entityId: req.params.id,
    });
    res.json(result);
  });

  router.post(
    '/devices/readers/:id/test',
    requireAdmin,
    handle(async (req, res) => {
      const result = await deviceService.testReader(req.params.id);
      res.json(result);
    }),
  );

  router.post(
    '/devices/readers/sync-clocks',
    requireAdmin,
    handle(async (_req, res) => {
      if (!controlId || typeof controlId.syncSystemTime !== 'function') {
        return res.status(400).json({ error: 'Cliente Control iD indisponível.' });
      }
      const readers = deviceService.listReaders({ includeSecret: true })
        .filter((r) => r.active && r.brand === 'controlid' && r.ip);
      const results = [];
      for (const r of readers) {
        try {
          const out = await controlId.syncSystemTime(r);
          results.push({ id: r.id, name: r.name, ip: r.ip, ok: true, ...out });
        } catch (err) {
          results.push({ id: r.id, name: r.name, ip: r.ip, ok: false, error: err.message });
        }
      }
      res.json({ ok: results.every((x) => x.ok), count: results.length, results });
    }),
  );

  router.post(
    '/devices/readers/apply-distance',
    requireAdmin,
    handle(async (req, res) => {
      const cm = Math.round(Number(req.body?.distance_cm));
      if (!Number.isFinite(cm) || cm < 30 || cm > 200) {
        return res.status(400).json({ error: 'Distância inválida. Informe entre 30 e 200 cm.' });
      }
      const activeReaders = deviceService.listReaders().filter((r) => r.active);
      for (const r of activeReaders) {
        deviceService.updateReader(r.id, { max_distance_cm: cm });
      }
      auditService?.log({
        actorUser: req.authUser,
        actorRole: req.authRole,
        action: 'device.readers.apply_distance',
        entity: 'reader',
        details: { distanceCm: cm, count: activeReaders.length },
      });
      if (String(process.env.EDGE_ROLE || '').trim().toLowerCase() === 'cloud') {
        edgeHub.enqueueCommand('apply_reader_distance', { distanceCm: cm });
        return res.json({
          ok: true,
          distanceCm: cm,
          queuedForEdge: true,
          edgeConnected: edgeHub.hasConnectedEdge(),
          count: activeReaders.length,
        });
      }
      const results = [];
      for (const r of activeReaders) {
        try {
          results.push(await deviceService.applyReaderConfig(r.id));
        } catch (err) {
          results.push({ ok: false, id: r.id, name: r.name, error: err?.message || 'Falha ao aplicar' });
        }
      }
      res.json({ ok: true, distanceCm: cm, queuedForEdge: false, count: activeReaders.length, results });
    }),
  );

  router.post(
    '/devices/readers/:id/apply',
    requireAdmin,
    handle(async (req, res) => {
      const reader = deviceService.listReaders().find((r) => r.id === Number(req.params.id));
      if (!reader) return res.status(404).json({ error: 'Leitor não encontrado.' });
      if (String(process.env.EDGE_ROLE || '').trim().toLowerCase() === 'cloud') {
        const cm = Number(reader.max_distance_cm || 100);
        edgeHub.enqueueCommand('apply_reader_distance', { readerId: reader.id, distanceCm: cm });
        return res.json({ ok: true, queuedForEdge: true, distanceCm: cm, id: reader.id, name: reader.name });
      }
      const result = await deviceService.applyReaderConfig(req.params.id);
      res.json(result);
    }),
  );

  // Callback do Modo Online da Control iD quando reconhece uma face
  const handleControlIdIdentified = handle(async (req, res) => {
    const settings = store.getSettings();
    const callbackToken = String(process.env.CONTROLID_CALLBACK_TOKEN || settings.controlid_callback_token || '').trim();
    const rawIp = String(req.socket?.remoteAddress || req.ip || '').replace(/^::ffff:/, '').trim();
    if (callbackToken) {
      const provided = String(
        req.query?.token
          || req.get('x-controlid-token')
          || req.get('authorization')?.replace(/^Bearer\s+/i, '')
          || '',
      ).trim();
      if (!equalSecret(provided, callbackToken)) {
        return res.status(401).json({ error: 'Token de callback Control iD inválido.' });
      }
    } else {
      const hasProxyHeaders = Boolean(req.get('cf-connecting-ip') || req.get('x-forwarded-for'));
      const isPrivateOrLocal = !hasProxyHeaders && (rawIp === '127.0.0.1'
        || rawIp === '::1'
        || rawIp.startsWith('10.')
        || rawIp.startsWith('192.168.')
        || /^172\.(1[6-9]|2\d|3[01])\./.test(rawIp));
      const knownReader = !hasProxyHeaders && !isPrivateOrLocal && Boolean(
        store.get('SELECT id FROM readers WHERE ip = ? AND active = 1', [rawIp]),
      );
      if (!isPrivateOrLocal && !knownReader) {
        return res.status(403).json({ error: 'Origem não autorizada para callback Control iD.' });
      }
    }

    const rawUserId = req.body?.user_id ?? req.query?.user_id;
    const userId = Number(rawUserId);
    const portalId = Number(req.body?.portal_id ?? req.query?.portal_id ?? 1);
    const readerIp = req.socket?.remoteAddress || req.ip || null;
    const readerId = req.query?.reader_id || req.body?.reader_id || null;
    const decision = await accessService.handleFaceIdentified(rawUserId, { readerIp, readerId });
    res.json({
      result: {
        event: decision.event ?? (decision.allowed ? 7 : 6),
        user_id: Number.isFinite(userId) ? userId : 0,
        user_name: decision.member?.name || '',
        user_image: false,
        portal_id: portalId,
        actions: [],
        message: decision.message,
      },
    });
  });

  router.post('/controlid/new_user_identified.fcgi', handleControlIdIdentified);
  router.post('/new_user_identified.fcgi', handleControlIdIdentified);
  router.post('/device_is_alive.fcgi', (_req, res) => res.json({ ok: true }));


  router.post(
    '/device/sync-logs',
    requireReception,
    handle(async (_req, res) => {
      if (String(process.env.EDGE_ROLE || '').trim().toLowerCase() === 'cloud') {
        const edgeOnline = edgeHub.hasConnectedEdge();
        if (edgeOnline) {
          edgeHub.enqueueCommand('sync_needed', {});
        }
        return res.json({
          ok: true,
          viaEdge: true,
          inserted: 0,
          logs: accessService._selectAccessLogs(50),
          message: edgeOnline
            ? 'Sincronização de logs solicitada ao Edge local.'
            : 'Edge local desconectado; exibindo logs já sincronizados.',
        });
      }
      const result = await accessService.syncAccessLogs();
      res.json(result);
    }),
  );

  router.post(
    '/device/check-expired',
    requireAdmin,
    handle(async (_req, res) => {
      const blocked = await accessService.checkExpiredMembers();
      res.json({ blockedCount: blocked.length, blocked });
    }),
  );

  // Planos
  router.get('/plans', (_req, res) => {
    res.json(accessService.listPlans());
  });

  router.post(
    '/plans',
    requireAdmin,
    handle(async (req, res) => {
      const plan = accessService.createPlan(req.body);
      res.status(201).json(plan);
    }),
  );

  router.put(
    '/plans/:id',
    requireAdmin,
    handle(async (req, res) => {
      const plan = accessService.updatePlan(req.params.id, req.body);
      res.json(plan);
    }),
  );

  router.delete(
    '/plans/:id',
    requireAdmin,
    handle(async (req, res) => {
      const result = accessService.deletePlan(req.params.id);
      res.json(result);
    }),
  );

  // Clientes / Membros
  router.get('/members', requireStaff, (req, res) => {
    const search = req.query.q || '';
    if (req.authRole === 'instructor') {
      const list = accessService.listMembers(search, { summary: true });
      return res.json(
        list.map((m) => ({
          id: m.id,
          name: m.name,
          access_role: m.access_role,
          status: m.status,
          access_status: m.access_status,
          modality_name: m.modality_name,
          plan_name: m.plan_name,
          face_registered: m.face_registered,
        })),
      );
    }
    res.json(accessService.listMembers(search, { summary: req.query.view === 'summary' }));
  });
  router.get(
    '/members/check-name',
    handle(async (req, res) => res.json(gymService.checkMemberName(req.query.name || ''))),
  );
  router.get(
    '/members/check-cpf',
    handle(async (req, res) => res.json(gymService.checkMemberCpf(req.query.cpf || '', Number(req.query.excludeId) || 0))),
  );

  router.post(
    '/members',
    requireReception,
    handle(async (req, res) => {
      const member = await accessService.createMember(req.body, {
        backgroundSync: true,
        allowOverCapacity: Boolean(req.body?.allow_over_capacity),
      });
      if (whatsappService && (!member.access_role || member.access_role === 'student') && member.phone) {
        let inviteCode = null;
        try {
          if (!member.portal_password_hash) {
            inviteCode = portalService.issueInvite(member.id)?.code || null;
          }
        } catch {}
        whatsappService.enqueueWelcomeMessage({ member, inviteCode }).catch(() => {});
      }
      audit(req, 'member.create', 'member', member.id, { member_name: member.name });
      res.status(201).json(member);
    }),
  );

  router.post(
    '/members/:id/face',
    requireReception,
    handle(async (req, res) => {
      const member = await accessService.registerFace(req.params.id, req.body.imageBase64);
      res.json(member);
    }),
  );

  router.post(
    '/members/:id/cancel',
    requireReception,
    handle(async (req, res) => {
      const result = await accessService.recordCancellation({
        member_id: req.params.id,
        reason: req.body?.reason,
        notes: req.body?.notes,
      }, { backgroundSync: true });
      audit(req, 'member.cancel', 'member', req.params.id, {
        member_name: memberName(req.params.id),
        reason: req.body?.reason || null,
      });
      res.status(201).json(result);
    }),
  );

  router.get('/device/users/:id/identity', requireReception, handle(async (req, res) => {
    if (String(process.env.EDGE_ROLE || '').trim().toLowerCase() === 'cloud') {
      const err = new Error('Consulta direta ao leitor facial disponível apenas no painel local (http://localhost:3000), pois o leitor fica na rede interna da academia.');
      err.statusCode = 400;
      throw err;
    }
    res.json(await accessService.inspectDeviceLink(Number(req.params.id)));
  }));

  router.put('/members/:id/face-link', requireReception, handle(async (req, res) => {
    res.json(await accessService.relinkDevice(req.params.id, req.body));
  }));

  router.get(
    '/members/:id/photo',
    handle(async (req, res) => {
      const buf = await accessService.getMemberPhoto(req.params.id);
      if (!buf) {
        return res.status(404).end();
      }
      res.type('image/jpeg').send(buf);
    }),
  );

  router.post(
    '/members/:id/status',
    requireReception,
    handle(async (req, res) => {
      const result = await accessService.setMemberStatus(req.params.id, req.body.status, { backgroundSync: true });
      audit(req, 'member.status', 'member', req.params.id, {
        member_name: memberName(req.params.id),
        status: req.body?.status || null,
      });
      res.json(result);
    }),
  );

  router.post(
    '/members/:id/sync',
    requireReception,
    handle(async (req, res) => {
      const result = await accessService.syncMemberById(req.params.id);
      res.json(result);
    }),
  );

  router.post('/members/:id/freeze', requireReception, handle(async (req, res) => {
    const result = await accessService.freezeMember(req.params.id, req.body || {}, { backgroundSync: true });
    auditService.log({
      actorUser: req.authUser,
      actorRole: req.authRole,
      action: 'member.freeze',
      entity: 'member',
      entityId: req.params.id,
      details: req.body || {},
    });
    res.json(result);
  }));

  router.post('/members/:id/unfreeze', requireReception, handle(async (req, res) => {
    const result = await accessService.unfreezeMember(req.params.id, { backgroundSync: true });
    auditService.log({
      actorUser: req.authUser,
      actorRole: req.authRole,
      action: 'member.unfreeze',
      entity: 'member',
      entityId: req.params.id,
    });
    res.json(result);
  }));

  router.post('/members/:id/contract', requireReception, handle(async (req, res) => {
    res.json(accessService.signMemberContract(req.params.id, req.body || {}));
  }));

  router.post('/visitors', requireReception, handle(async (req, res) => {
    res.status(201).json(await accessService.createVisitor(req.body || {}, { backgroundSync: true }));
  }));

  router.post('/members/:id/convert-visitor', requireReception, handle(async (req, res) => {
    res.json(await accessService.convertVisitorToMember(req.params.id, req.body || {}, { backgroundSync: true }));
  }));

  router.get('/members/:id/assessments', requireInstructor, handle(async (req, res) => {
    res.json(gymService.listAssessments(req.params.id));
  }));

  router.post('/members/:id/assessments', requireInstructor, handle(async (req, res) => {
    res.status(201).json(gymService.createAssessment(req.params.id, req.body || {}));
  }));

  router.delete('/assessments/:id', requireInstructor, handle(async (req, res) => {
    res.json(gymService.deleteAssessment(req.params.id));
  }));

  const notifyPromotedWaitlist = (promoted) => {
    if (!promoted || !whatsappService) return;
    const promotedMember = accessService.getMember(promoted.member_id);
    const classInfo = store.get('SELECT * FROM classes WHERE id = ?', [promoted.class_id]);
    whatsappService.enqueueWaitlistPromotion({ booking: promoted, member: promotedMember, classInfo }).catch(() => {});
  };

  router.get('/classes/:id/bookings', handle(async (req, res) => {
    res.json(gymService.listClassBookings(req.params.id, req.query.date));
  }));

  router.post('/classes/:id/bookings', requireReception, handle(async (req, res) => {
    const weeks = Number(req.body?.weeks || 1);
    if (weeks > 1) {
      return res.status(201).json(gymService.bookClassRecurring({
        classId: req.params.id,
        memberId: req.body?.member_id,
        startDate: req.body?.booking_date,
        weeks,
      }));
    }
    res.status(201).json(gymService.bookClass({
      classId: req.params.id,
      memberId: req.body?.member_id,
      bookingDate: req.body?.booking_date,
    }));
  }));

  router.post('/classes/:id/bookings/recurring', requireReception, handle(async (req, res) => {
    res.status(201).json(gymService.bookClassRecurring({
      classId: req.params.id,
      memberId: req.body?.member_id,
      startDate: req.body?.start_date || req.body?.booking_date,
      weeks: req.body?.weeks || 4,
    }));
  }));

  router.post('/bookings/:id/attendance', requireInstructor, handle(async (req, res) => {
    res.json(gymService.markBookingAttendance(req.params.id, req.body?.status));
  }));

  router.post('/bookings/:id/cancel', requireReception, handle(async (req, res) => {
    const out = gymService.cancelClassBooking(req.params.id, null);
    notifyPromotedWaitlist(out.promoted);
    res.json(out);
  }));

  // ---- Financeiro (Despesas, DRE, Comissões, Cobrança Automática) ----
  router.get('/finance/expenses', requireAdmin, handle(async (req, res) => {
    res.json(financeService.listExpenses({ status: req.query.status, month: req.query.month }));
  }));

  router.post('/finance/expenses', requireAdmin, handle(async (req, res) => {
    res.status(201).json(financeService.createExpense(req.body || {}));
  }));

  router.post('/finance/expenses/:id/pay', requireAdmin, handle(async (req, res) => {
    res.json(financeService.markExpensePaid(req.params.id, req.body?.payment_method || null));
  }));

  router.delete('/finance/expenses/:id', requireAdmin, handle(async (req, res) => {
    res.json(financeService.deleteExpense(req.params.id));
  }));

  router.get('/finance/dre', requireAdmin, handle(async (req, res) => {
    res.json(financeService.getDreSummary(req.query.month));
  }));

  router.get('/finance/commissions', requireAdmin, handle(async (req, res) => {
    res.json(financeService.listCommissions({ staffId: req.query.staff_id, status: req.query.status }));
  }));

  router.post('/finance/commissions', requireAdmin, handle(async (req, res) => {
    res.status(201).json(financeService.createCommission(req.body || {}));
  }));

  router.post('/finance/commissions/:id/pay', requireAdmin, handle(async (req, res) => {
    res.json(financeService.markCommissionPaid(req.params.id));
  }));

  router.post('/finance/auto-collection', requireAdmin, handle(async (_req, res) => {
    res.json(await financeService.runAutoCollection(whatsappService));
  }));

  // Pagamentos
  router.get('/payments', requireReception, (req, res) => {
    res.json(accessService.listPayments({ limit: req.query.limit || 100, q: req.query.q || '' }));
  });

  router.post('/members/:id/charges', requireReception, handle(async (req, res) => {
    const result = accessService.createMembershipCharge(req.params.id, req.body);
    audit(req, 'membership_charge.create', 'member', req.params.id, { member_name: memberName(req.params.id) });
    res.status(201).json(result);
  }));

  router.post(
    '/payments',
    requireReception,
    handle(async (req, res) => {
      const expectedCents = expectedMembershipCents(req.body?.member_id, req.body?.plan_id);
      const result = await accessService.recordPayment(req.body || {}, {
        requireOpenCash: true,
        backgroundSync: true,
        autoPrint: true,
      });
      auditPayments(req, result, {
        memberId: req.body?.member_id,
        amountCents: req.body?.amount_cents ?? expectedCents,
        expectedCents,
      });
      if (whatsappService) {
        whatsappService.enqueuePaymentReceipt(result).catch(() => {});
      }
      res.status(201).json(result);
    }),
  );

  router.post(
    '/payments/batch',
    requireReception,
    handle(async (req, res) => {
      const items = Array.isArray(req.body?.items) ? req.body.items : [];
      const method = String(req.body?.method || 'pix').trim();
      if (!items.length) {
        throw Object.assign(new Error('Adicione ao menos um aluno no carrinho.'), { statusCode: 400 });
      }
      const expectedByItem = [];
      const txItems = store.transaction(() => {
        const out = [];
        for (let i = 0; i < items.length; i += 1) {
          const item = items[i] || {};
          expectedByItem.push(expectedMembershipCents(item.member_id, item.plan_id));
          out.push(
            accessService.recordPaymentSync(
              {
                member_id: item.member_id,
                plan_id: item.plan_id || null,
                amount_cents: item.amount_cents ?? null,
                method,
                notes: item.notes || `Recebimento em lote (${i + 1}/${items.length})`,
              },
              { requireOpenCash: true, reconcileOpenCharge: true, allowDiscount: true },
            ),
          );
        }
        return out;
      });
      const results = [];
      for (let i = 0; i < txItems.length; i += 1) {
        const { _updatedMember, ...result } = txItems[i];
        result.sync = _updatedMember ? accessService.scheduleMemberSync(_updatedMember) : null;
        const item = items[i] || {};
        auditPayments(req, result, {
          memberId: item.member_id,
          amountCents: item.amount_cents ?? expectedByItem[i],
          expectedCents: expectedByItem[i],
          extra: { batch: true },
        });
        if (whatsappService) {
          whatsappService.enqueuePaymentReceipt(result).catch(() => {});
        }
        results.push(result);
      }
      res.status(201).json({ ok: true, count: results.length, results });
    }),
  );

  router.post(
    '/payments/:id/print',
    requireReception,
    handle(async (req, res) => {
      const payment = store.get(
        `SELECT p.*, m.name AS member_name, pl.name AS plan_name
         FROM payments p
         LEFT JOIN members m ON m.id = p.member_id
         LEFT JOIN plans pl ON pl.id = p.plan_id
         WHERE p.id = ?`,
        [Number(req.params.id)],
      );
      if (!payment) {
        return res.status(404).json({ error: 'Pagamento não encontrado.' });
      }
      const directPrinted = accessService.dispatchReceiptPrint(payment);
      return res.json({ ok: true, directPrinted });
    }),
  );

  router.delete(
    '/payments/:id',
    requireReception,
    handle(async (req, res) => {
      const removed = store.get('SELECT amount_cents, method, member_id FROM payments WHERE id = ?', [Number(req.params.id) || 0]);
      const result = await accessService.deletePayment(req.params.id, { backgroundSync: true });
      auditService.log({
        actorUser: req.authUser || 'system',
        actorRole: req.authRole || 'system',
        action: 'payment.delete',
        entity: 'payment',
        entityId: result.id,
        details: {
          member_id: removed?.member_id ?? null,
          member_name: memberName(removed?.member_id),
          amount_cents: removed?.amount_cents ?? null,
          method: removed?.method ?? null,
          valid_until: result.member?.valid_until ?? null,
        },
      });
      res.json(result);
    }),
  );

  router.get('/debts', requireReception, handle((req, res) => {
    const memberId = req.query.member_id ? Number(req.query.member_id) : null;
    const status = req.query.status || 'open';
    res.json(accessService.listMemberDebts(memberId, { status }));
  }));

  router.get('/members/:id/debts', requireReception, handle((req, res) => {
    res.json(accessService.listMemberDebts(req.params.id, { status: req.query.status || 'all' }));
  }));

  router.post(
    '/debts/:id/pay',
    requireReception,
    handle(async (req, res) => {
      const result = accessService.payMemberDebt(req.params.id, req.body, { requireOpenCash: true });
      auditService.log({
        actorUser: req.authUser,
        actorRole: req.authRole,
        action: 'debt.pay',
        entity: 'member_debt',
        entityId: Number(req.params.id),
        details: {
          member_id: result.debt?.member_id,
          member_name: memberName(result.debt?.member_id),
          amount_cents: (result.payments || []).reduce((sum, p) => sum + Number(p.amount_cents || 0), 0),
        },
      });
      if (req.authUser) {
        for (const p of result.payments || []) {
          store.run('UPDATE payments SET received_by = ? WHERE id = ?', [req.authUser, p.id]);
        }
      }
      res.status(201).json(result);
    }),
  );

  router.post(
    '/debts/:id/cancel',
    requireReception,
    handle((req, res) => {
      const result = accessService.cancelMemberDebt(req.params.id, req.body);
      auditService.log({
        actorUser: req.authUser,
        actorRole: req.authRole,
        action: 'debt.cancel',
        entity: 'member_debt',
        entityId: Number(req.params.id),
        details: {
          member_id: result.debt?.member_id,
          member_name: memberName(result.debt?.member_id),
          amount_cents: result.debt ? result.debt.amount_cents - Number(result.debt.paid_cents || 0) : null,
          reason: req.body?.reason || null,
        },
      });
      res.json(result);
    }),
  );

  // Webhook para gateway de pagamento (Asaas, Mercado Pago, etc.)
  router.post(
    '/webhooks/payment',
    limitWebhook,
    handle(async (req, res) => {
      const secret = process.env.WEBHOOK_SECRET;
      if (!secret) return res.status(503).json({ error: 'Webhook de pagamento desativado.' });
      if (!equalSecret(req.get('x-webhook-secret'), secret)) {
        return res.status(401).json({ error: 'Assinatura de webhook invalida.' });
      }

      const { member_id, plan_id, amount_cents, external_id, status } = req.body;
      if (!['paid', 'confirmed', 'RECEIVED', 'CONFIRMED'].includes(status)) {
        return res.json({ ignored: true, status });
      }

      if (typeof external_id !== 'string' || !external_id.trim()) return res.status(400).json({ error: 'Informe o ID da transação.' });
      const result = await accessService.recordPayment({
        member_id,
        plan_id,
        amount_cents,
        method: 'gateway',
        external_id: external_id.trim(),
        notes: 'Confirmado via webhook de pagamento',
      }, { reconcileOpenCharge: true });
      res.json({ ok: true, result });
    }),
  );

  // Logs
  router.get('/logs', requireReception, (_req, res) => {
    res.json(store.all('SELECT * FROM access_logs ORDER BY id DESC LIMIT 50'));
  });

  // Perfil do Aluno
  router.get(
    '/members/:id/profile',
    requireReception,
    handle(async (req, res) => {
      res.json(gymService.getMemberProfile(req.params.id));
    }),
  );

  router.get(
    '/members/:id/access-logs',
    requireReception,
    handle(async (req, res) => {
      res.json(gymService.listMemberAccessLogs(req.params.id, {
        limit: req.query.limit,
        offset: req.query.offset,
        filter: req.query.filter,
      }));
    }),
  );

  router.put(
    '/members/:id',
    requireReception,
    handle(async (req, res) => {
      const before = store.get('SELECT discount_percent FROM members WHERE id = ?', [Number(req.params.id) || 0]);
      const updated = gymService.updateMember(req.params.id, req.body);
      const after = store.get('SELECT name, discount_percent FROM members WHERE id = ?', [Number(req.params.id) || 0]);
      audit(req, 'member.update', 'member', req.params.id, { member_name: after?.name });
      if (Number(before?.discount_percent || 0) !== Number(after?.discount_percent || 0)) {
        audit(req, 'member.discount', 'member', req.params.id, {
          member_name: after?.name,
          from_percent: Number(before?.discount_percent || 0),
          to_percent: Number(after?.discount_percent || 0),
        });
      }
      if (updated?.member) {
        accessService.scheduleMemberSync(updated.member, {
          forceIdentityUpdate: Boolean(updated.member.controlid_user_id),
        });
      }
      res.json(updated);
    }),
  );

  router.delete(
    '/members/:id',
    requireReception,
    handle(async (req, res) => {
      const result = await accessService.deleteMember(req.params.id, { backgroundSync: true });
      auditService.log({
        actorUser: req.authUser || 'system',
        actorRole: req.authRole || 'system',
        action: 'member.delete',
        entity: 'member',
        entityId: result.id,
        details: { name: result.name },
      });
      res.json(result);
    }),
  );

  router.delete(
    '/membership-charges/:id',
    requireReception,
    handle(async (req, res) => {
      const result = accessService.deleteMembershipCharge(req.params.id);
      auditService.log({
        actorUser: req.authUser || 'system',
        actorRole: req.authRole || 'system',
        action: 'membership_charge.delete',
        entity: 'membership_charge',
        entityId: result.id,
        details: {
          member_id: result.member_id,
          member_name: memberName(result.member_id),
          due: result.due,
          amount_cents: result.amount,
        },
      });
      res.json(result);
    }),
  );

  router.put('/members/:id/enrollment', requireReception, handle(async (req, res) => {
    res.json(gymService.saveEnrollment(req.params.id, req.body));
  }));

  router.put('/members/:id/plan-enrollment', requireReception, handle(async (req, res) => {
    const result = await accessService.savePlanEnrollment(req.params.id, req.body, { backgroundSync: true });
    audit(req, 'member.plan_enrollment', 'member', req.params.id, {
      member_name: memberName(req.params.id),
      ends_on: req.body?.ends_on || null,
    });
    res.json(result);
  }));

  router.put('/members/:id/access-role', requireAdmin, handle(async (req, res) => {
    const result = await accessService.setAccessRole(req.params.id, req.body.access_role, { backgroundSync: true });
    auditService?.log({
      actorUser: req.authUser,
      actorRole: req.authRole,
      action: 'member.access_role.update',
      entity: 'member',
      entityId: req.params.id,
      details: { access_role: req.body?.access_role || null },
    });
    res.json(result);
  }));

  router.delete('/members/:id/enrollment/:modalityId', requireReception, handle(async (req, res) => {
    res.json(gymService.removeEnrollment(req.params.id, req.params.modalityId));
  }));

  // Modalidades, Professores e Turmas
  router.get('/modalities', (_req, res) => res.json(gymService.listModalities()));
  router.post(
    '/modalities',
    requireAdmin,
    handle(async (req, res) => res.status(201).json(gymService.createModality(req.body))),
  );
  router.put(
    '/modalities/:id',
    requireAdmin,
    handle(async (req, res) => res.json(gymService.updateModality(req.params.id, req.body))),
  );
  router.delete(
    '/modalities/:id',
    requireAdmin,
    handle(async (req, res) => res.json(gymService.deleteModality(req.params.id))),
  );

  router.get('/instructors', (_req, res) => res.json(gymService.listInstructors()));
  router.post(
    '/instructors',
    requireAdmin,
    handle(async (req, res) => res.status(201).json(gymService.createInstructor(req.body))),
  );

  router.get('/classes', (_req, res) => res.json(gymService.listClasses()));
  router.post(
    '/classes',
    requireReception,
    handle(async (req, res) => res.status(201).json(gymService.createClass(req.body))),
  );
  router.put(
    '/classes/:id',
    requireReception,
    handle(async (req, res) => res.json(gymService.updateClass(req.params.id, req.body))),
  );
  router.post(
    '/classes/:id/enroll',
    requireReception,
    handle(async (req, res) => res.json(gymService.enrollMemberInClass(req.params.id, req.body.member_id, {
      allowOverCapacity: Boolean(req.body?.allow_over_capacity),
    }))),
  );
  router.delete(
    '/classes/:id',
    requireReception,
    handle(async (req, res) => res.json(gymService.deleteClass(req.params.id))),
  );
  router.get(
    '/classes/:id/members',
    requireReception,
    handle(async (req, res) => res.json(gymService.listClassMembers(req.params.id))),
  );
  router.delete(
    '/classes/:id/enroll/:memberId',
    requireReception,
    handle(async (req, res) => res.json(gymService.removeMemberFromClass(req.params.id, req.params.memberId))),
  );

  router.get('/online-enrollment-requests', requireReception, (_req, res) => {
    const rows = store.all('SELECT * FROM online_enrollment_requests ORDER BY id DESC LIMIT 100');
    res.json(rows);
  });
  router.post('/online-enrollment-requests/:id/status', requireReception, handle(async (req, res) => {
    const status = ['pending', 'approved', 'rejected'].includes(req.body?.status) ? req.body.status : 'approved';
    store.run('UPDATE online_enrollment_requests SET status = ? WHERE id = ?', [status, Number(req.params.id)]);
    res.json({ ok: true });
  }));

  // Atendentes (Equipe)
  router.get('/staff', requireStaff, (_req, res) => res.json(gymService.listStaff()));
  router.post(
    '/staff',
    requireAdmin,
    handle(async (req, res) => res.status(201).json(gymService.createStaff(req.body))),
  );

  // Formas de Pagamento
  router.get('/payment-methods', (_req, res) => res.json(gymService.listPaymentMethods()));
  router.post(
    '/payment-methods',
    requireAdmin,
    handle(async (req, res) => res.status(201).json(gymService.createPaymentMethod(req.body))),
  );
  router.patch(
    '/payment-methods/:id/toggle',
    requireAdmin,
    handle(async (req, res) => res.json(gymService.togglePaymentMethod(req.params.id))),
  );

  // Produtos e Vendas (PDV)
  router.get('/products', (_req, res) => res.json(gymService.listProducts()));
  router.post(
    '/products',
    requireReception,
    handle(async (req, res) => res.status(201).json(gymService.createProduct(req.body))),
  );
  router.get('/sales', requireReception, (_req, res) => res.json(gymService.listSales()));
  router.post(
    '/sales',
    requireReception,
    handle(async (req, res) => {
      const sale = gymService.recordSale(req.body);
      audit(req, 'sale.create', 'sale', sale.id, {
        product: store.get('SELECT name FROM products WHERE id = ?', [sale.product_id])?.name || null,
        quantity: sale.quantity,
        amount_cents: sale.total_cents,
        method: sale.method,
        member_name: memberName(sale.member_id),
      });
      res.status(201).json(sale);
    }),
  );

  // Diária Avulsa (sem cadastro)
  router.post(
    '/day-pass',
    requireReception,
    handle(async (req, res) => {
      const method = String(req.body?.method || 'cash').trim().toLowerCase();
      const sale = gymService.recordDayPassSale({
        amount_cents: req.body?.amount_cents ?? 2000,
        quantity: req.body?.quantity ?? 1,
        method,
        customer_name: req.body?.customer_name ?? null,
        staff_id: req.body?.staff_id ?? null,
        notes: req.body?.notes || 'Recebimento manual no balcão',
        requireOpenCash: method === 'cash' || req.body?.requireOpenCash === true,
      });
      auditService?.log({
        actorUser: req.authUser,
        actorRole: req.authRole,
        action: 'day_pass.create',
        entity: 'sale',
        entityId: sale.id,
        details: {
          amount_cents: sale.total_cents,
          method: sale.method,
          customer_name: sale.customer_name || null,
        },
      });
      res.status(201).json({ sale });
    }),
  );

  router.post(
    '/day-pass/point-order',
    requireReception,
    handle(async (req, res) => {
      if (!gatewayService) throw new Error('Gateway de pagamento não inicializado.');
      const order = await gatewayService.createPointOrder({
        order_kind: 'day_pass',
        amount_cents: req.body?.amount_cents ?? 2000,
        quantity: req.body?.quantity ?? 1,
        payment_method: req.body?.payment_method || 'credit',
        customer_name: req.body?.customer_name ?? null,
        terminal_id: req.body?.terminal_id || null,
        provider: req.body?.provider || null,
      });
      auditService?.log({
        actorUser: req.authUser,
        actorRole: req.authRole,
        action: 'day_pass.point_order',
        entity: 'point_order',
        entityId: order.id,
        details: {
          amount_cents: order.amount_cents,
          payment_method: order.payment_method,
          terminal_id: order.terminal_id,
          customer_name: order.customer_name || null,
        },
      });
      res.status(201).json(order);
    }),
  );

  // Caixa Completo
  router.get('/cash/current', requireReception, (_req, res) => res.json(gymService.getCurrentCashSession()));
  router.get('/cash/history', requireReception, (_req, res) => res.json(gymService.listCashHistory()));
  router.get(
    '/cash/:id',
    requireReception,
    handle((req, res) => res.json(gymService.getCashSessionDetails(req.params.id))),
  );
  router.post(
    '/cash/open',
    requireReception,
    handle(async (req, res) => {
      // Com conta individual, o turno leva o nome de quem entrou, não o escolhido na lista.
      const account = authService?.getAccount(req.authUser);
      const session = gymService.openCashSession({
        ...(req.body || {}),
        staff_name: account ? account.display_name || account.username : null,
        ...(account ? { staff_id: account.staff_id } : {}),
      });
      audit(req, 'cash.open', 'cash_session', session.id, { opening_cents: session.opening_cents });
      res.status(201).json(session);
    }),
  );
  router.post(
    '/cash/movement',
    requireReception,
    handle(async (req, res) => {
      const movement = gymService.addManualCashMovement(req.body);
      audit(req, movement.type === 'out' ? 'cash.withdraw' : 'cash.supply', 'cash_session', movement.session_id, {
        amount_cents: movement.amount_cents,
        method: movement.method,
        description: movement.description,
      });
      res.status(201).json(movement);
    }),
  );
  router.post(
    '/cash/close',
    requireReception,
    handle(async (req, res) => {
      const session = gymService.closeCashSession(req.body);
      audit(req, 'cash.close', 'cash_session', session.id, {
        expected_cents: session.expected_cents,
        closing_cents: session.closing_cents,
        difference_cents: session.closing_cents - session.expected_cents,
      });
      res.json(session);
    }),
  );

  // Importacao SCA e Control iD
  router.post(
    '/import/sca',
    requireAdmin,
    handle(async (req, res) => {
      const { htmlContent } = req.body || {};
      if (!htmlContent) {
        return res.status(400).json({ error: 'Arquivo HTML/XLS do SCA não enviado.' });
      }
      const preview = req.body.preview === true;
      const result = importService.importScaHtml(htmlContent, { preview });
      auditService?.log({
        actorUser: req.authUser,
        actorRole: req.authRole,
        action: 'import.sca',
        entity: 'import',
        details: { preview },
      });
      res.json(result);
    }),
  );

  router.post(
    '/import/controlid',
    requireAdmin,
    handle(async (_req, res) => {
      if (String(process.env.EDGE_ROLE || '').trim().toLowerCase() === 'cloud') {
        edgeHub.enqueueCommand('import_controlid', {});
        return res.json({
          queuedForEdge: true,
          linked: 0,
          imported: 0,
          conflicts: 0,
          message: 'Solicitação enviada para a catraca local puxar os IDs e cadastros faciais.',
        });
      }
      res.json(await importService.syncUsersFromControlId());
    }),
  );

  // WhatsApp (QR Code / Baileys com fila anti-ban)
  router.get('/whatsapp/status', requireReception, (_req, res) => {
    if (!whatsappService) return res.status(503).json({ error: 'Serviço WhatsApp não inicializado.' });
    res.json(whatsappService.getStatus());
  });

  router.post(
    '/whatsapp/connect',
    requireAdmin,
    handle(async (_req, res) => {
      if (!whatsappService) throw new Error('Serviço WhatsApp não inicializado.');
      res.json(await whatsappService.connect());
    }),
  );

  router.post(
    '/whatsapp/disconnect',
    requireAdmin,
    handle(async (req, res) => {
      if (!whatsappService) throw new Error('Serviço WhatsApp não inicializado.');
      res.json(await whatsappService.disconnect({ clearSession: Boolean(req.body?.clearSession) }));
    }),
  );

  router.post(
    '/whatsapp/test',
    requireAdmin,
    handle(async (req, res) => {
      if (!whatsappService) throw new Error('Serviço WhatsApp não inicializado.');
      const { phone, message } = req.body || {};
      res.json(await whatsappService.sendImmediate(phone, message || 'Teste de conexão WhatsApp - Academia', { kind: 'test' }));
    }),
  );

  router.post(
    '/whatsapp/run-campaigns',
    requireAdmin,
    handle(async (req, res) => {
      if (!whatsappService) throw new Error('Serviço WhatsApp não inicializado.');
      res.json(await whatsappService.runScheduledCampaigns({ ignoreWindow: Boolean(req.body?.ignoreWindow) }));
    }),
  );

  router.get('/whatsapp/logs', requireReception, (req, res) => {
    if (!whatsappService) return res.json([]);
    res.json(whatsappService.listLogs(req.query.limit || 40, req.query.status || ''));
  });

  router.delete('/whatsapp/queue', requireAdmin, (_req, res) => {
    const result = store.run(
      "UPDATE whatsapp_logs SET status = 'skipped', error = 'Fila limpa manualmente pelo administrador' WHERE status = 'queued'",
    );
    res.json({ ok: true, cleared: Number(result.changes || 0) });
  });

  router.get('/whatsapp/chats', requireReception, (_req, res) => {
    if (!whatsappBotService) return res.json({ items: [], needsHumanCount: 0, unreadTotal: 0 });
    res.json(whatsappBotService.listChats());
  });

  router.get('/whatsapp/bot-context', requireAdmin, (_req, res) => {
    const s = store.getSettings();
    const context = whatsappBotService ? whatsappBotService.loadBaseContext() : (s.whatsapp_bot_context || '');
    res.json({
      context,
      isCustom: Boolean(String(s.whatsapp_bot_context || '').trim()),
      enabled: s.whatsapp_bot_enabled === '1',
    });
  });

  router.get('/whatsapp/chats/:phone/messages', requireReception, (req, res) => {
    if (!whatsappBotService) return res.json({ chat: null, messages: [] });
    res.json(whatsappBotService.getChatMessages(req.params.phone));
  });

  router.get('/whatsapp/media/:filename', requireReception, (req, res) => {
    const rawName = String(req.params.filename || '');
    const safeName = path.basename(rawName);
    if (!safeName || safeName === '.' || safeName === '..' || safeName !== rawName) {
      return res.sendStatus(400);
    }
    const mediaDir = path.resolve(path.dirname(store.filePath || path.join(process.cwd(), 'data', 'acesso.sqlite')), 'chat_media');
    const mediaPath = path.resolve(mediaDir, safeName);
    if (!mediaPath.startsWith(`${mediaDir}${path.sep}`)) return res.sendStatus(400);
    if (!fs.existsSync(mediaPath) || !fs.statSync(mediaPath).isFile()) return res.sendStatus(404);
    res.sendFile(mediaPath);
  });

  router.post(
    '/whatsapp/chats/:phone/reply',
    requireReception,
    handle(async (req, res) => {
      if (!whatsappService) throw new Error('Serviço WhatsApp não inicializado.');
      const text = String(req.body?.text || '').trim();
      if (!text) return res.status(400).json({ error: 'Informe a mensagem.' });
      res.json(await whatsappService.sendChatMessage(req.params.phone, text));
    }),
  );

  router.post(
    '/whatsapp/chats/:phone/bot',
    requireReception,
    handle(async (req, res) => {
      if (!whatsappBotService) throw new Error('Bot WhatsApp não inicializado.');
      const paused = Boolean(req.body?.paused);
      res.json(whatsappBotService.setBotPaused(req.params.phone, paused));
    }),
  );

  router.post(
    '/whatsapp/chats/:phone/opt-out',
    requireReception,
    handle(async (req, res) => {
      if (!whatsappBotService) throw new Error('Bot WhatsApp não inicializado.');
      const optOut = Boolean(req.body?.optOut);
      res.json(whatsappBotService.setCampaignOptOut(req.params.phone, optOut));
    }),
  );

  router.post(
    '/whatsapp/chats/:phone/note',
    requireReception,
    handle(async (req, res) => {
      if (!whatsappBotService) throw new Error('Bot WhatsApp não inicializado.');
      res.json(whatsappBotService.setInternalNote(req.params.phone, req.body?.note));
    }),
  );

  router.get('/whatsapp/quick-replies', requireReception, (_req, res) => {
    if (!whatsappBotService) return res.json({ items: [] });
    res.json({ items: whatsappBotService.getQuickReplies() });
  });

  router.post(
    '/whatsapp/quick-replies',
    requireReception,
    handle(async (req, res) => {
      if (!whatsappBotService) throw new Error('Bot WhatsApp não inicializado.');
      res.json({ items: whatsappBotService.saveQuickReplies(req.body?.items) });
    }),
  );

  // Comprovantes Pix / IA (Gemini)
  router.get('/receipts', requireReception, (req, res) => {
    if (!receiptService) return res.json([]);
    res.json(receiptService.listReceipts(req.query.limit || 30));
  });

  router.post(
    '/receipts/analyze',
    requireReception,
    limitExpensive,
    handle(async (req, res) => {
      if (!receiptService) throw new Error('Leitor de comprovantes não inicializado.');
      const { base64Data, mimeType, member_id } = req.body || {};
      res.status(201).json(
        await receiptService.processReceipt({
          base64Data,
          mimeType: mimeType || 'image/jpeg',
          source: 'upload',
          memberId: member_id || null,
        }),
      );
    }),
  );

  router.post(
    '/receipts/:id/approve',
    requireReception,
    handle(async (req, res) => {
      if (!receiptService) throw new Error('Leitor de comprovantes não inicializado.');
      const result = await receiptService.approveReceipt(req.params.id, req.body || {});
      const payment = result.paymentResult?.payment;
      if (payment && !result.paymentResult.alreadyRecorded) {
        if (req.authUser) store.run('UPDATE payments SET received_by = ? WHERE id = ?', [req.authUser, payment.id]);
        audit(req, 'receipt.approve', 'payment', payment.id, {
          member_id: payment.member_id,
          member_name: memberName(payment.member_id),
          amount_cents: payment.amount_cents,
        });
      }
      res.json(result);
    }),
  );

  router.post(
    '/receipts/:id/reject',
    requireReception,
    handle(async (req, res) => {
      if (!receiptService) throw new Error('Leitor de comprovantes não inicializado.');
      res.json(receiptService.rejectReceipt(req.params.id, req.body?.reason));
    }),
  );

  // Gateways Online (Mercado Pago & Asaas)
  const auditOnlineCharge = (req, charge, expectedCents) => {
    if (!charge?.id) return;
    audit(req, 'online_charge.create', 'gateway_charge', charge.id, {
      member_id: charge.member_id ?? null,
      member_name: charge.member_name || memberName(charge.member_id),
      amount_cents: charge.amount_cents,
      ...withDiscount(charge.amount_cents, expectedCents),
    });
  };
  router.get('/gateways/charges', requireReception, (req, res) => {
    if (!gatewayService) return res.json([]);
    res.json(gatewayService.listCharges(req.query.limit || 20));
  });

  router.post(
    '/gateways/charges',
    requireReception,
    handle(async (req, res) => {
      if (!gatewayService) throw new Error('Gateway de pagamento não inicializado.');
      const expectedCents = expectedMembershipCents(req.body?.member_id, req.body?.plan_id);
      const charge = await gatewayService.createPixCharge(req.body || {});
      auditOnlineCharge(req, charge, expectedCents);
      res.status(201).json(charge);
    }),
  );

  router.post(
    '/gateways/charges/:id/check',
    requireReception,
    handle(async (req, res) => {
      if (!gatewayService) throw new Error('Gateway de pagamento não inicializado.');
      res.json(await gatewayService.checkChargeStatus(req.params.id));
    }),
  );
  router.post('/gateways/mp/whatsapp-checkout', requireReception, limitExpensive, handle(async (req, res) => {
    if (!gatewayService) throw new Error('Gateway de pagamento não inicializado.');
    res.set('Cache-Control', 'no-store').status(201).json(await gatewayService.createWhatsAppCheckout(req.body?.member_id));
  }));

  router.post(
    '/gateways/mp/send-whatsapp-charge',
    requireReception,
    limitExpensive,
    handle(async (req, res) => {
      if (!gatewayService) throw new Error('Gateway de pagamento não inicializado.');
      if (!whatsappService) throw Object.assign(new Error('WhatsApp não inicializado.'), { statusCode: 400 });
      const { member_id, plan_id = null, amount_cents = null, mode = 'pix' } = req.body || {};
      const member = accessService.getMember(member_id);
      if (!member) throw Object.assign(new Error('Aluno não encontrado.'), { statusCode: 404 });
      const phone = String(member.phone || member.guardian_phone || '').trim();
      if (!phone) throw Object.assign(new Error('Cadastre um WhatsApp válido no perfil do aluno antes de enviar.'), { statusCode: 400 });

      const expectedCents = expectedMembershipCents(member.id, plan_id);
      const charge = mode === 'checkout'
        ? await gatewayService.createCheckoutCharge({ member_id: member.id, plan_id, amount_cents })
        : await gatewayService.createPixCharge({ member_id: member.id, plan_id, amount_cents });
      auditOnlineCharge(req, charge, expectedCents);

      const settings = store.getSettings();
      const portalBase = String(settings.portal_url || process.env.PORTAL_URL || 'https://sistema.academiaoxigenio.com')
        .trim()
        .replace(/\/+$/, '');
      const payPageUrl = authService && charge?.id
        ? `${portalBase}/pagar.html?t=${encodeURIComponent(authService.signPixViewToken(charge.id))}`
        : (charge.payment_url || null);

      const firstName = String(member.name || 'Aluno').trim().split(/\s+/)[0];
      const gym = settings.gym_name || 'Academia Oxigênio';
      const amount = (Number(charge.amount_cents || 0) / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });

      if (mode !== 'checkout' && charge.qr_code) {
        const introLines = [
          `Olá, ${firstName}! Segue o Pix da sua mensalidade de *${amount}* na ${gym}.`,
          'Toque e segure na *próxima mensagem* para copiar o código Pix no app do seu banco.',
          payPageUrl ? `Ou toque neste link para copiar com 1 clique / ver o QR Code:\n${payPageUrl}` : '',
        ].filter(Boolean).join('\n\n');
        const result = await whatsappService.sendImmediate(phone, introLines, { kind: 'billing_link', memberId: member.id, senderType: 'human' });
        await whatsappService.sendImmediate(phone, charge.qr_code, { kind: 'billing_pix_code', memberId: member.id, senderType: 'human' });
        return res.status(201).json({ ok: true, charge, payPageUrl, whatsapp: result });
      }

      const fallbackMsg = `Olá, ${firstName}! Segue o link para pagar sua mensalidade de *${amount}* na ${gym}:\n\n${payPageUrl || charge.payment_url}\n\nAssim que concluir, a baixa e a liberação na catraca acontecem automaticamente!`;
      const result = await whatsappService.sendImmediate(phone, fallbackMsg, { kind: 'billing_link', memberId: member.id, senderType: 'human' });
      res.status(201).json({ ok: true, charge, payPageUrl, whatsapp: result });
    }),
  );

  // Assinaturas Recorrentes Mercado Pago
  router.get('/gateways/mp/subscriptions', requireReception, (req, res) => {
    if (!gatewayService) return res.json([]);
    res.json(gatewayService.listSubscriptions(req.query.limit || 50));
  });

  router.post(
    '/gateways/mp/subscriptions',
    requireReception,
    handle(async (req, res) => {
      if (!gatewayService) throw new Error('Gateway de pagamento não inicializado.');
      const subscription = await gatewayService.createMpSubscription(req.body || {});
      audit(req, 'subscription.create', 'subscription', subscription?.id ?? null, {
        member_name: memberName(subscription?.member_id ?? req.body?.member_id),
        amount_cents: subscription?.amount_cents ?? null,
      });
      res.status(201).json(subscription);
    }),
  );

  router.post(
    '/gateways/mp/subscriptions/:id/sync',
    requireReception,
    handle(async (req, res) => {
      if (!gatewayService) throw new Error('Gateway de pagamento não inicializado.');
      res.json(await gatewayService.syncMpSubscription(req.params.id));
    }),
  );

  router.delete(
    '/gateways/mp/subscriptions/:id',
    requireReception,
    handle(async (req, res) => {
      if (!gatewayService) throw new Error('Gateway de pagamento não inicializado.');
      const subscription = gatewayService.getSubscriptionById(req.params.id);
      const result = await gatewayService.cancelMpSubscription(req.params.id);
      audit(req, 'subscription.cancel', 'subscription', req.params.id, { member_name: memberName(subscription?.member_id) });
      res.json(result);
    }),
  );

  router.post(
    '/gateways/mp/subscriptions/:id/send-whatsapp',
    requireReception,
    handle(async (req, res) => {
      if (!gatewayService) throw new Error('Gateway de pagamento não inicializado.');
      if (!whatsappService) throw Object.assign(new Error('WhatsApp não inicializado.'), { statusCode: 400 });
      const sub = gatewayService.getSubscriptionById(req.params.id);
      if (!sub) throw Object.assign(new Error('Assinatura não encontrada.'), { statusCode: 404 });
      if (!sub.init_point) throw Object.assign(new Error('Esta assinatura não possui link de autorização.'), { statusCode: 400 });
      const member = accessService.getMember(sub.member_id);
      const phone = String(member?.phone || '').trim();
      if (!phone) throw Object.assign(new Error('Cadastre um telefone válido no perfil do aluno antes de enviar.'), { statusCode: 400 });
      const settings = store.getSettings();
      const firstName = String(member.name || 'Aluno').trim().split(/\s+/)[0];
      const gym = settings.gym_name || 'Academia Oxigênio';
      const amount = (Number(sub.amount_cents || 0) / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
      const message = `Olá, ${firstName}! Segue o link do Mercado Pago para ativar sua assinatura recorrente de ${amount} (${sub.plan_name || 'Mensalidade'}) na ${gym}: ${sub.init_point}`;
      const result = await whatsappService.sendImmediate(phone, message, { kind: 'subscription_link', memberId: member.id });
      res.json({ ok: true, subscription: sub, whatsapp: result });
    }),
  );

  // Mercado Pago Point Smart (Maquininha)
  router.get(
    '/gateways/mp/terminals',
    requireReception,
    handle(async (_req, res) => {
      if (!gatewayService) return res.json([]);
      res.json(await gatewayService.listPointTerminals());
    }),
  );

  router.post(
    '/gateways/mp/terminals/setup',
    requireReception,
    handle(async (req, res) => {
      if (!gatewayService) throw new Error('Gateway de pagamento não inicializado.');
      const body = req.body || {};
      if (body.all === true || Array.isArray(body.terminal_ids)) {
        return res.json(
          await gatewayService.setPointTerminalsMode({
            terminalIds: body.terminal_ids,
            all: Boolean(body.all),
            operatingMode: body.operating_mode || 'PDV',
          }),
        );
      }
      res.json(await gatewayService.setPointTerminalMode(body.terminal_id, body.operating_mode || 'PDV'));
    }),
  );

  router.get('/gateways/mp/point-orders', requireReception, (req, res) => {
    if (!gatewayService) return res.json([]);
    res.json(gatewayService.listPointOrders(req.query.limit || 20));
  });

  router.post(
    '/gateways/mp/point-orders',
    requireReception,
    handle(async (req, res) => {
      if (!gatewayService) throw new Error('Gateway de pagamento não inicializado.');
      const items = Array.isArray(req.body?.items) ? req.body.items : [req.body || {}];
      const splitOrDebt = ['debt', 'partial'].includes(String(req.body?.lower_mode || ''));
      const expectedCents = splitOrDebt
        ? 0
        : items.reduce((sum, item) => sum + expectedMembershipCents(item?.member_id, item?.plan_id), 0);
      const order = await gatewayService.createPointOrder(req.body || {});
      auditPointOrder(req, order, expectedCents);
      res.status(201).json(order);
    }),
  );

  router.post(
    '/gateways/mp/point-orders/:id/check',
    requireReception,
    handle(async (req, res) => {
      if (!gatewayService) throw new Error('Gateway de pagamento não inicializado.');
      res.json(await gatewayService.checkPointOrder(req.params.id));
    }),
  );

  router.post(
    '/gateways/mp/point-orders/:id/cancel',
    requireReception,
    handle(async (req, res) => {
      if (!gatewayService) throw new Error('Gateway de pagamento não inicializado.');
      const result = await gatewayService.cancelPointOrder(req.params.id);
      audit(req, 'point_order.cancel', 'point_order', req.params.id, {
        member_name: result.order?.member_name || null,
        amount_cents: result.order?.amount_cents ?? null,
      });
      res.json(result);
    }),
  );

  router.get('/gateways/online-cash', requireReception, (_req, res) => {
    if (!gatewayService) {
      return res.json({ today_cents: 0, today_count: 0, month_cents: 0, month_count: 0, total_cents: 0, total_count: 0, items: [] });
    }
    res.json(gatewayService.getOnlineCashSummary());
  });

  router.post(
    '/webhooks/mercadopago',
    limitWebhook,
    handle(async (req, res) => {
      if (!gatewayService) return res.json({ ignored: true });
      const settings = store.getSettings();
      const secrets = [
        process.env.MP_WEBHOOK_SECRET || settings.mp_webhook_secret,
        process.env.MP_POINT_WEBHOOK_SECRET || settings.mp_point_webhook_secret,
      ].filter(Boolean);
      if (!secrets.length) return res.status(503).json({ error: 'Configure o segredo de webhook do Mercado Pago.' });
      const parts = new URLSearchParams((req.get('x-signature') || '').replaceAll(',', '&'));
      const timestamp = parts.get('ts')?.trim();
      const signature = parts.get('v1')?.trim();
      const requestId = req.get('x-request-id');
      const rawId = req.query?.['data.id'] ?? req.query?.id ?? req.body?.data?.id ?? req.body?.id ?? '';
      const id = String(rawId || '').trim();
      const manifest = `id:${id.toLowerCase()};request-id:${requestId};ts:${timestamp};`;
      if (!id || !requestId || !/^\d+$/.test(timestamp || '') ||
          !secrets.some((secret) => equalSecret(signature, createHmac('sha256', secret).update(manifest).digest('hex')))) {
        return res.status(401).json({ error: 'Assinatura de webhook inválida.' });
      }
      const tsNum = Number(timestamp);
      const tsSec = tsNum > 1e12 ? Math.floor(tsNum / 1000) : tsNum;
      const nowSec = Math.floor(Date.now() / 1000);
      if (!Number.isFinite(tsSec) || Math.abs(nowSec - tsSec) > 300) {
        return res.status(401).json({ error: 'Timestamp do webhook expirado.' });
      }
      res.json(await gatewayService.handleWebhook('mercadopago', { ...req.body, data: { ...req.body?.data, id } }, req.headers));
    }),
  );

  router.post(
    '/webhooks/stone',
    limitWebhook,
    handle(async (req, res) => {
      if (!gatewayService) return res.json({ ignored: true });
      const settings = store.getSettings();
      const secret = String(process.env.STONE_WEBHOOK_SECRET || settings.stone_webhook_secret || '').trim();
      if (!secret) {
        return res.status(503).json({ error: 'Segredo de webhook Stone não configurado.' });
      }
      const provided = String(
        req.get('x-webhook-secret')
          || req.get('x-stone-secret')
          || req.get('authorization')?.replace(/^Bearer\s+/i, '')
          || req.query?.token
          || '',
      ).trim();
      if (!equalSecret(provided, secret)) {
        return res.status(401).json({ error: 'Segredo de webhook Stone inválido.' });
      }
      res.json(await gatewayService.handleStoneWebhook(req.body || {}));
    }),
  );

  // Convênios (Wellhub / Gympass e TotalPass)
  router.get(
    '/partners/checkins',
    requireReception,
    handle(async (req, res) => {
      res.json(
        partnerService.listCheckins({
          date: req.query.date || null,
          provider: req.query.provider || null,
          limit: req.query.limit || 50,
        }),
      );
    }),
  );

  router.post(
    '/partners/checkin',
    requireReception,
    handle(async (req, res) => {
      const result = await partnerService.registerMemberCheckin({
        memberId: req.body?.member_id || null,
        provider: req.body?.provider || null,
        identifier: req.body?.identifier || null,
        source: 'manual',
      });
      res.status(201).json(result);
    }),
  );

  router.post(
    '/partners/wellhub/extension-sync',
    requireReception,
    handle(async (req, res) => {
      const result = await accessService.syncWellhubExtensionCheckins(
        req.body?.items || [],
        req.body?.provider || 'wellhub',
      );
      res.json(result);
    }),
  );

  router.post(
    '/webhooks/wellhub',
    limitWebhook,
    handle(async (req, res) => {
      res.json(partnerService.handleWellhubWebhook(req.body || {}, req.headers || {}, req.rawBody ?? null));
    }),
  );

  router.post(
    '/webhooks/totalpass',
    limitWebhook,
    handle(async (req, res) => {
      res.json(await partnerService.handleTotalpassWebhook(req.body || {}, req.headers || {}, req.rawBody ?? null, req.query || {}));
    }),
  );

  router.post(
    '/webhooks/totalpass/booking',
    limitWebhook,
    handle(async (req, res) => {
      res.json(await partnerService.handleTotalpassWebhook(req.body || {}, req.headers || {}, req.rawBody ?? null, req.query || {}));
    }),
  );

  router.get('/exercise-catalog', handle(async (_req, res) => res.set('Cache-Control', 'no-store').json(listExerciseCatalog(store))));
  router.post('/exercise-catalog', requireAdmin, handle(async (req, res) => res.status(201).json(saveCatalogExercise(store, req.body))));
  router.put('/exercise-catalog/:key', requireAdmin, handle(async (req, res) => res.json(saveCatalogExercise(store, req.body, req.params.key))));
  if (exerciseVideos) {
    const readVideo = raw({ type: 'application/octet-stream', limit: MAX_EXERCISE_VIDEO, inflate: false });
    router.put('/exercise-catalog/:key/video', requireAdmin, (req, res, next) => readVideo(req, res, (err) => {
      if (err?.status === 413) return res.status(413).json({ error: 'O vídeo deve ter até 30 MB.' });
      if (err) return next(err);
      next();
    }), handle(async (req, res) => res.json(await exerciseVideos.save(req.params.key, req.body))));
    router.delete('/exercise-catalog/:key/video', requireAdmin, handle(async (req, res) => res.json(exerciseVideos.remove(req.params.key))));
    router.get('/exercise-catalog/:key/video', handle(async (req, res) => {
      const exercise = store.get('SELECT video_file FROM exercise_catalog WHERE key = ?', [req.params.key]);
      const videoFile = exercise?.video_file || ensureVitalVideo(store, req.params.key, {
        sourceDir: path.join(dataDir, 'vital-pack'),
        videoDir: exerciseVideos.directory,
      });
      exerciseVideos.send(res, videoFile);
    }));
  }
  router.get('/exercise-catalog/:key/gif', handle(async (req, res) => {
    await serveExerciseGif(res, req.params.key, {
      cacheDir: dataDir ? path.join(dataDir, 'exercise-gifs') : undefined,
    });
  }));

  router.get('/workout-templates', requireInstructor, handle(async (_req, res) => res.json(gymService.listWorkoutTemplates())));
  router.post('/workout-templates', requireInstructor, handle(async (req, res) => res.status(201).json(gymService.saveWorkoutTemplate(req.body))));
  router.put('/workout-templates/:id', requireInstructor, handle(async (req, res) => res.json(gymService.saveWorkoutTemplate(req.body, req.params.id))));
  router.delete('/workout-templates/:id', requireInstructor, handle(async (req, res) => res.json(gymService.deleteWorkoutTemplate(req.params.id))));

  // --- Treinos dos Alunos (Admin / Professores) ---
  router.get(
    '/members/:id/workouts',
    requireInstructor,
    handle(async (req, res) => {
      res.json(gymService.listWorkoutsByMember(req.params.id));
    }),
  );

  router.post(
    '/members/:id/workouts',
    requireInstructor,
    handle(async (req, res) => {
      const workout = gymService.createWorkout({ ...req.body, member_id: req.params.id });
      res.status(201).json(workout);
    }),
  );

  router.post(
    '/members/:id/workouts/apply-abc',
    requireInstructor,
    handle(async (req, res) => {
      res.status(201).json(gymService.applyAbcPackage(req.params.id, req.body?.instructor_id || null, {
        prefix: req.body?.package || 'ABC',
      }));
    }),
  );

  router.put(
    '/workouts/:workoutId',
    requireInstructor,
    handle(async (req, res) => {
      res.json(gymService.updateWorkout(req.params.workoutId, req.body || {}));
    }),
  );

  router.delete(
    '/workouts/:workoutId',
    requireInstructor,
    handle(async (req, res) => {
      res.json(gymService.deleteWorkout(req.params.workoutId));
    }),
  );

  router.post(
    '/members/:id/portal-password',
    requireAdmin,
    handle(async (req, res) => {
      if (authService?.isEnabled() && !req.authUser) return res.status(403).json({ error: 'Entre como administrador para definir a senha do aluno.' });
      res.json(portalService.updatePortalPassword(req.params.id, { new_password: req.body?.password, force: true }));
    }),
  );

  // --- Crédito de Alunos ---
  router.get(
    '/members/:id/credit',
    handle(async (req, res) => {
      const member = accessService.getMember(req.params.id);
      if (!member) throw new Error('Aluno não encontrado.');
      res.json({
        credit_cents: Number(member.credit_cents || 0),
        logs: accessService.listMemberCreditLogs(req.params.id),
      });
    }),
  );

  router.post(
    '/members/:id/credit',
    requireReception,
    handle(async (req, res) => {
      res.json(accessService.adjustMemberCredit(req.params.id, req.body || {}));
    }),
  );

  // --- Portal do Aluno (Sessão própria do aluno) ---
  router.post('/members/:id/portal-invite', requireReception, handle(async (req, res) => {
    if (authService?.isEnabled() && !req.authUser) return res.status(403).json({ error: 'Entre como administrador para gerar convites.' });
    res.set('Cache-Control', 'no-store').json(portalService.issueInvite(req.params.id));
  }));

  const PORTAL_CODE_COOLDOWN_MS = 24 * 60 * 60 * 1000;
  const portalCodeWhatsappSentAt = new Map();
  const hasRecentPortalCodeWhatsapp = (memberId) => {
    const id = Number(memberId);
    if (!Number.isInteger(id) || id <= 0) return false;
    const now = Date.now();
    const lastMem = portalCodeWhatsappSentAt.get(id) || 0;
    if (now - lastMem < PORTAL_CODE_COOLDOWN_MS) return true;
    try {
      const row = store.get(
        `SELECT id FROM whatsapp_logs
         WHERE member_id = ?
           AND kind = 'portal_code'
           AND status = 'sent'
           AND datetime(created_at) >= datetime('now', 'localtime', '-24 hours')
         ORDER BY id DESC
         LIMIT 1`,
        [id],
      );
      if (row) {
        portalCodeWhatsappSentAt.set(id, now);
        return true;
      }
    } catch {
      // ignora se a tabela não existir em ambiente reduzido
    }
    return false;
  };

  const sendPortalCodeWhatsapp = async ({ memberId, phone, firstName, code, isReset = false, bypassCooldown = false, isTeam = false }) => {
    const cleanPhone = String(phone || '').replace(/\D/g, '');
    if (!whatsappService || cleanPhone.length < 10 || !code) {
      return { sent: false, alreadySentToday: false };
    }
    if (!bypassCooldown && hasRecentPortalCodeWhatsapp(memberId)) {
      return { sent: false, alreadySentToday: true };
    }
    const gymName = store.getSettings()?.gym_name || 'Academia Oxigênio';
    const message = isTeam
      ? `Olá, ${firstName || 'Professor'}! Seu novo código de acesso ao Portal do Professor da ${gymName} é: *${code}*\n\nEle vale por 24 horas. Entre com ele e crie uma senha sua no Perfil.`
      : isReset
        ? `Olá, ${firstName || 'Aluno'}! Seu novo código de acesso ao Portal do Aluno da ${gymName} é: *${code}*\n\nUse esse código como senha para entrar. Depois, você pode trocar por uma senha sua no Perfil.${bypassCooldown ? '' : ' Se você não pediu, ignore esta mensagem: sua senha atual continua valendo.'}`
        : `Olá, ${firstName || 'Aluno'}! Seu código de 1º acesso ao Portal do Aluno da ${gymName} é: *${code}*\n\nDigite esse código para entrar. Ele vale como sua senha até você trocar por outra no Perfil.`;
    try {
      await whatsappService.sendImmediate(phone, message, {
        kind: 'portal_code',
        memberId: Number(memberId),
        senderType: 'bot',
      });
      portalCodeWhatsappSentAt.set(Number(memberId), Date.now());
      return { sent: true, alreadySentToday: false };
    } catch {
      return { sent: false, alreadySentToday: false };
    }
  };

  router.post('/members/:id/portal-reset-password', requireReception, handle(async (req, res) => {
    const result = portalService.resetPortalPassword(req.params.id);
    if (authService) authService.revokeStudentTokens(Number(req.params.id));
    const waResult = await sendPortalCodeWhatsapp({
      memberId: req.params.id,
      phone: result.phone,
      firstName: result.firstName,
      code: result.code,
      isReset: true,
      bypassCooldown: true,
      isTeam: result.isTeam,
    });
    res.set('Cache-Control', 'no-store').json({
      ok: true,
      reset: true,
      code: result.code,
      whatsappSent: waResult.sent,
    });
  }));

  router.post('/members/:id/face-link', requireReception, handle(async (req, res) => {
    if (!authService) throw new Error('AuthService não configurado.');
    const member = accessService.getMember(req.params.id);
    if (!member) throw Object.assign(new Error('Aluno não encontrado.'), { statusCode: 404 });
    const settings = store.getSettings();
    const portalBase = String(settings.portal_url || process.env.PORTAL_URL || 'https://sistema.academiaoxigenio.com')
      .trim()
      .replace(/\/+$/, '');
    const ttlMs = 48 * 60 * 60 * 1000;
    const token = authService.signFaceUploadToken(member.id, ttlMs);
    const url = `${portalBase}/foto-faceid.html?t=${encodeURIComponent(token)}`;
    const wantsWhatsapp = Boolean(req.body?.sendWhatsapp);
    let sentWhatsapp = false;
    let whatsappError = null;
    if (wantsWhatsapp) {
      const phone = String(member.phone || member.guardian_phone || '').trim();
      if (!phone) {
        whatsappError = 'Aluno sem WhatsApp cadastrado.';
      } else if (!whatsappService) {
        whatsappError = 'Serviço WhatsApp não inicializado.';
      } else {
        try {
          const firstName = String(member.name || 'Aluno').trim().split(/\s+/)[0];
          const gym = settings.gym_name || 'Academia Oxigênio';
          const message = `Olá, ${firstName}! Para liberar seu acesso na catraca da ${gym} pelo FaceID, tire e envie sua foto por este link:\n\n${url}\n\n_(O link vale por 48 horas.)_`;
          await whatsappService.sendImmediate(phone, message, { kind: 'face_link', memberId: member.id, senderType: 'human' });
          sentWhatsapp = true;
        } catch (err) {
          whatsappError = err.message;
        }
      }
    }
    res.set('Cache-Control', 'no-store').json({ ok: true, url, expiresAt: Date.now() + ttlMs, sentWhatsapp, whatsappError });
  }));

  const requireStudentAuth = authService
    ? authService.studentMiddleware()
    : (_req, res) => res.status(500).json({ error: 'AuthService não configurado.' });
  if (exerciseVideos) {
    router.get('/student/me/exercises/:id/video', requireStudentAuth, handle(async (req, res) => {
      const exercise = store.get(`SELECT c.video_file, e.exercise_key FROM workout_exercises e
        JOIN workouts w ON w.id = e.workout_id JOIN exercise_catalog c ON c.key = e.exercise_key
        WHERE e.id = ? AND w.member_id = ? AND w.active = 1`, [Number(req.params.id), req.studentMemberId]);
      const videoFile = exercise?.video_file || (exercise?.exercise_key ? ensureVitalVideo(store, exercise.exercise_key, {
        sourceDir: path.join(dataDir, 'vital-pack'),
        videoDir: exerciseVideos.directory,
      }) : null);
      exerciseVideos.send(res, videoFile);
    }));
  }

  router.get('/student/auth/status', (req, res) => {
    const session = authService?.getStudentSessionFromRequest(req);
    if (!session?.m) {
      return res.json({ authenticated: false, gymName: store.getSettings().gym_name || 'Academia Oxigênio' });
    }
    try {
      const profile = portalService.getStudentProfile(session.m, { includePhoto: false });
      return res.json({ authenticated: true, ...profile });
    } catch {
      authService.clearStudentSessionCookie(res);
      return res.json({ authenticated: false, gymName: store.getSettings().gym_name || 'Academia Oxigênio' });
    }
  });

  router.post(
    '/student/auth/start',
    limitStudentAuthStart,
    handle(async (req, res) => {
      const info = portalService.startStudentLogin(req.body?.identifier);
      if (!info.found) {
        return res.set('Cache-Control', 'no-store').json({
          found: false,
          message: info.message,
        });
      }
      if (info.mode === 'code') {
        const waResult = await sendPortalCodeWhatsapp({
          memberId: info.memberId,
          phone: info.phone,
          firstName: info.firstName,
          code: info.code,
          isReset: false,
          bypassCooldown: false,
        });
        return res.set('Cache-Control', 'no-store').json({
          found: true,
          mode: 'code',
          hasPhone: info.hasPhone,
          phoneLast4: info.phoneLast4,
          whatsappSent: waResult.sent,
          alreadySentToday: waResult.alreadySentToday,
        });
      }
      return res.set('Cache-Control', 'no-store').json({
        found: true,
        mode: 'password',
        hasPhone: info.hasPhone,
        phoneLast4: info.phoneLast4,
      });
    }),
  );

  router.post(
    '/student/auth/forgot-password',
    limitLogin,
    handle(async (req, res) => {
      const existing = portalService.startStudentLogin(req.body?.identifier);
      if (existing.found && hasRecentPortalCodeWhatsapp(existing.memberId)) {
        return res.set('Cache-Control', 'no-store').json({
          ok: true,
          mode: existing.mode,
          hasPhone: existing.hasPhone,
          phoneLast4: existing.phoneLast4,
          whatsappSent: false,
          alreadySentToday: true,
          message: 'Já enviamos seu código de acesso no WhatsApp hoje. Confira sua conversa ou peça ajuda na recepção.',
        });
      }
      const info = portalService.requestStudentPasswordReset(req.body?.identifier);
      const waResult = await sendPortalCodeWhatsapp({
        memberId: info.memberId,
        phone: info.phone,
        firstName: info.firstName,
        code: info.code,
        isReset: true,
        bypassCooldown: false,
      });
      res.set('Cache-Control', 'no-store').json({
        ok: true,
        mode: 'code',
        hasPhone: info.hasPhone,
        phoneLast4: info.phoneLast4,
        whatsappSent: waResult.sent,
        alreadySentToday: waResult.alreadySentToday,
      });
    }),
  );

  router.post(
    '/student/auth/login',
    limitLogin,
    handle(async (req, res) => {
      if (!authService) throw new Error('Serviço de autenticação não inicializado.');
      const { identifier, secret } = req.body || {};
      const member = portalService.authenticateStudent(identifier, secret);
      authService.setStudentSessionCookie(req, res, member.id);
      res.json({ ok: true, member });
    }),
  );

  router.post(
    '/student/auth/first-access/check',
    limitStudentFirstAccessCheck,
    handle(async (req, res) => {
      res.set('Cache-Control', 'no-store').json(portalService.checkStudentFirstAccess(req.body?.identifier));
    }),
  );

  router.post(
    '/student/auth/first-access',
    limitLogin,
    handle(async (req, res) => {
      if (!authService) throw new Error('Serviço de autenticação não inicializado.');
      const member = portalService.completeStudentFirstAccess(req.body || {});
      authService.setStudentSessionCookie(req, res, member.id);
      res.json({ ok: true, member });
    }),
  );

  router.post('/student/auth/logout', (req, res) => {
    if (authService) {
      const session = authService.getStudentSessionFromRequest(req);
      if (session?.m) authService.revokeStudentTokens(session.m);
      authService.clearStudentSessionCookie(res);
    }
    res.json({ ok: true });
  });

  router.get(
    '/student/me',
    requireStudentAuth,
    handle(async (req, res) => {
      res.json(portalService.getStudentProfile(req.studentMemberId));
    }),
  );
  router.put('/members/:id/fitness-goal', requireReception, handle(async (req, res) => {
    if (req.body?.goal === undefined) throw Object.assign(new Error('Informe a meta semanal.'), { statusCode: 400 });
    const id = Number(req.params.id);
    saveFitnessPreferences(store, id, { goal: req.body.goal });
    res.json({ goal: weeklyGoal(store, id) });
  }));
  router.get('/student/me/fitness', requireStudentAuth, handle(async (req, res) => {
    res.set('Cache-Control', 'no-store').json(studentFitnessProgress(store, req.studentMemberId));
  }));
  router.put('/student/me/fitness/ranking', requireStudentAuth, handle(async (req, res) => {
    if (typeof req.body?.alias !== 'string') throw new Error('Informe um apelido ou deixe o campo vazio.');
    saveFitnessPreferences(store, req.studentMemberId, { alias: req.body.alias });
    res.json(studentFitnessProgress(store, req.studentMemberId));
  }));
  router.put('/student/me/fitness/goal', requireStudentAuth, handle(async (req, res) => {
    if (req.body?.goal === undefined) throw new Error('Informe a meta semanal.');
    saveFitnessPreferences(store, req.studentMemberId, { goal: req.body.goal });
    res.json(studentFitnessProgress(store, req.studentMemberId));
  }));
  router.put('/student/me/exercises/:id/load', requireStudentAuth, handle(async (req, res) => {
    res.json(portalService.updateExerciseLoad(req.studentMemberId, req.params.id, req.body?.load_kg, {
      reps: req.body?.reps || null,
    }));
  }));
  router.get('/student/me/exercises/:id/load-history', requireStudentAuth, handle(async (req, res) => {
    res.json(portalService.getExerciseLoadHistory(req.studentMemberId, req.params.id));
  }));
  router.get('/student/me/workout-requests', requireStudentAuth, handle(async (req, res) => {
    res.json(portalService.listStudentWorkoutRequests(req.studentMemberId));
  }));
  router.post('/student/me/workout-request', requireStudentAuth, handle(async (req, res) => {
    res.status(201).json(portalService.createWorkoutRequest(req.studentMemberId, req.body || {}));
  }));
  router.get('/student/me/occupancy-live', requireStudentAuth, handle(async (_req, res) => {
    res.json(portalService.getLiveOccupancySnapshot());
  }));
  router.put('/student/me/contact', requireStudentAuth, handle(async (req, res) => {
    res.json({ member: portalService.updateContactInfo(req.studentMemberId, req.body || {}) });
  }));
  router.post('/student/me/workouts/:id/complete', requireStudentAuth, handle(async (req, res) => {
    const created = completeFitnessWorkout(store, req.studentMemberId, Number(req.params.id));
    res.json({ created, fitness: studentFitnessProgress(store, req.studentMemberId) });
  }));

  router.put(
    '/student/me/photo',
    requireStudentAuth,
    limitExpensive,
    handle(async (req, res) => {
      const out = portalService.updateProfilePhoto(req.studentMemberId, req.body?.profile_photo ?? null);
      if (String(process.env.EDGE_ROLE || '').trim().toLowerCase() === 'cloud') {
        edgeCloudHub?.enqueueCommand('sync_needed', {});
      }
      res.json(out);
    }),
  );

  router.put(
    '/student/me/password',
    requireStudentAuth,
    limitExpensive,
    handle(async (req, res) => {
      const { current_password, new_password } = req.body || {};
      const result = portalService.updatePortalPassword(req.studentMemberId, { current_password, new_password });
      if (authService) {
        authService.setStudentSessionCookie(req, res, req.studentMemberId);
      }
      res.json(result);
    }),
  );

  router.post(
    '/student/me/pix',
    requireStudentAuth,
    limitExpensive,
    handle(async (req, res) => {
      if (!gatewayService) throw new Error('Gateway de pagamento não inicializado.');
      const planId = assertStudentPlanAllowed(req.studentMemberId, req.body?.plan_id);
      assertStudentClassAllowed(req.studentMemberId, req.body?.class_id);
      const charge = await gatewayService.createPixCharge({ member_id: req.studentMemberId, plan_id: planId });
      res.status(201).json(charge);
    }),
  );

  function assertStudentPlanAllowed(memberId, rawPlanId) {
    if (rawPlanId == null || rawPlanId === '') return null;
    const planId = Number(rawPlanId);
    const member = store.get('SELECT plan_id FROM members WHERE id = ?', [Number(memberId)]);
    const plan = store.get(
      'SELECT id, active, price_cents, COALESCE(online_available, 1) AS online_available FROM plans WHERE id = ?',
      [planId],
    );
    if (!plan || Number(plan.active) !== 1 || Number(plan.price_cents) <= 0) {
      const err = new Error('Plano indisponível para pagamento online.');
      err.status = 400;
      throw err;
    }
    if (Number(plan.online_available) !== 1 && Number(plan.id) !== Number(member?.plan_id || 0)) {
      const err = new Error('Este plano está disponível apenas na recepção.');
      err.status = 400;
      throw err;
    }
    return planId;
  }

  function assertStudentClassAllowed(memberId, rawClassId) {
    if (rawClassId == null || rawClassId === '') return null;
    const classId = Number(rawClassId);
    const cls = store.get(
      `SELECT c.id, c.active, c.capacity, COALESCE(c.allow_new_enrollments, 1) AS allow_new_enrollments,
              (SELECT COUNT(*) FROM class_enrollments ce WHERE ce.class_id = c.id) AS enrolled_count
       FROM classes c WHERE c.id = ?`,
      [classId],
    );
    if (!cls || Number(cls.active) !== 1) {
      const err = new Error('Turma selecionada não está ativa.');
      err.status = 400;
      throw err;
    }
    const alreadyEnrolled = Boolean(store.get('SELECT 1 FROM class_enrollments WHERE class_id = ? AND member_id = ?', [classId, Number(memberId)]));
    if (!alreadyEnrolled && Number(cls.allow_new_enrollments) === 0) {
      const err = new Error('Esta turma está fechada para novas matrículas.');
      err.status = 400;
      throw err;
    }
    if (!alreadyEnrolled && Number(cls.capacity || 0) > 0 && Number(cls.enrolled_count || 0) >= Number(cls.capacity)) {
      const err = new Error('Esta turma atingiu o limite máximo de vagas.');
      err.status = 400;
      throw err;
    }
    return classId;
  }

  router.post(
    '/student/me/card-payment',
    requireStudentAuth,
    limitExpensive,
    handle(async (req, res) => {
      if (!gatewayService) throw new Error('Gateway de pagamento não inicializado.');
      const {
        plan_id = null,
        class_id = null,
        token = null,
        payment_method_id = null,
        issuer_id = null,
        payer_email = null,
        identification_type = null,
        identification_number = null,
        device_id = null,
      } = req.body || {};
      const planId = assertStudentPlanAllowed(req.studentMemberId, plan_id);
      assertStudentClassAllowed(req.studentMemberId, class_id);
      const result = await gatewayService.createCardPayment({
        member_id: req.studentMemberId,
        plan_id: planId,
        token,
        payment_method_id,
        issuer_id,
        payer_email,
        identification_type,
        identification_number,
        device_id,
      });
      res.status(201).json(result);
    }),
  );

  router.post('/student/me/checkout', requireStudentAuth, limitExpensive, handle(async (req, res) => {
    if (!gatewayService) throw new Error('Gateway de pagamento não inicializado.');
    const planId = assertStudentPlanAllowed(req.studentMemberId, req.body?.plan_id);
    assertStudentClassAllowed(req.studentMemberId, req.body?.class_id);
    const charge = await gatewayService.createCheckoutCharge({ member_id: req.studentMemberId, plan_id: planId });
    res.set('Cache-Control', 'no-store').status(201).json({ id: charge.id, amount_cents: charge.amount_cents, payment_url: charge.payment_url });
  }));

  router.post(
    '/student/me/pix/:chargeId/check',
    requireStudentAuth,
    limitPixCheck,
    handle(async (req, res) => {
      if (!gatewayService) throw new Error('Gateway de pagamento não inicializado.');
      const charge = store.get('SELECT id, member_id FROM gateway_charges WHERE id = ?', [Number(req.params.chargeId)]);
      if (!charge || Number(charge.member_id) !== Number(req.studentMemberId)) {
        return res.status(404).json({ error: 'Cobrança Pix não encontrada.' });
      }
      const result = await gatewayService.checkChargeStatus(req.params.chargeId);
      res.json({ paid: result.paid, status: result.charge.status });
    }),
  );

  router.post(
    '/student/me/subscription',
    requireStudentAuth,
    limitExpensive,
    handle(async (req, res) => {
      if (!gatewayService) throw new Error('Gateway de pagamento não inicializado.');
      const { plan_id: rawPlanId = null, class_id: rawClassId = null, payer_email = null } = req.body || {};
      const plan_id = assertStudentPlanAllowed(req.studentMemberId, rawPlanId);
      assertStudentClassAllowed(req.studentMemberId, rawClassId);
      const sub = await gatewayService.createMpSubscription({
        member_id: req.studentMemberId,
        plan_id,
        payer_email,
      });
      res.status(201).json(sub);
    }),
  );

  router.get('/student/assessments', requireStudentAuth, handle(async (req, res) => {
    res.json(gymService.listAssessments(req.studentMemberId));
  }));

  router.get('/student/gamification', requireStudentAuth, handle(async (req, res) => {
    res.json(gymService.getMemberGamification(req.studentMemberId));
  }));

  router.get('/student/bookings', requireStudentAuth, handle(async (req, res) => {
    res.json(gymService.listMemberBookings(req.studentMemberId));
  }));

  router.get('/student/classes', requireStudentAuth, handle(async (_req, res) => {
    res.json(gymService.listClasses());
  }));

  router.post('/student/bookings', requireStudentAuth, handle(async (req, res) => {
    res.status(201).json(gymService.bookClass({
      classId: req.body?.class_id ?? req.body?.classId,
      memberId: req.studentMemberId,
      bookingDate: req.body?.booking_date ?? req.body?.bookingDate,
    }));
  }));

  router.post('/student/bookings/recurring', requireStudentAuth, handle(async (req, res) => {
    res.status(201).json(gymService.bookClassRecurring({
      classId: req.body?.class_id ?? req.body?.classId,
      memberId: req.studentMemberId,
      startDate: req.body?.start_date || req.body?.booking_date || req.body?.startDate || req.body?.bookingDate,
      weeks: req.body?.weeks || 4,
    }));
  }));

  router.delete('/student/bookings/:id', requireStudentAuth, handle(async (req, res) => {
    const out = gymService.cancelClassBooking(req.params.id, req.studentMemberId);
    notifyPromotedWaitlist(out.promoted);
    res.json(out);
  }));

  router.post('/student/contract', requireStudentAuth, handle(async (req, res) => {
    res.json(accessService.signMemberContract(req.studentMemberId, req.body || {}));
  }));

  // --- Portal do Professor (/professor) ---
  const requireProfessorAuth = authService
    ? authService.professorMiddleware()
    : (_req, res) => res.status(500).json({ error: 'AuthService não configurado.' });

  router.get('/professor/auth/status', (req, res) => {
    const session = authService?.getProfessorSessionFromRequest(req);
    if (!session?.m) {
      return res.json({ authenticated: false, gymName: store.getSettings().gym_name || 'Academia Oxigênio' });
    }
    try {
      const profile = portalService.getProfessorProfile(session.m, { includePhoto: false });
      return res.json({ authenticated: true, ...profile });
    } catch {
      authService.clearProfessorSessionCookie(res);
      return res.json({ authenticated: false, gymName: store.getSettings().gym_name || 'Academia Oxigênio' });
    }
  });

  router.post(
    '/professor/auth/login',
    limitLogin,
    handle(async (req, res) => {
      if (!authService) throw new Error('Serviço de autenticação não inicializado.');
      const { identifier, secret } = req.body || {};
      const professor = portalService.authenticateProfessor(identifier, secret);
      authService.setProfessorSessionCookie(req, res, professor.id);
      res.json({ ok: true, professor });
    }),
  );

  router.post('/professor/auth/logout', (req, res) => {
    if (authService) {
      const session = authService.getProfessorSessionFromRequest(req);
      if (session?.m) authService.revokeStudentTokens(session.m);
      authService.clearProfessorSessionCookie(res);
    }
    res.json({ ok: true });
  });

  router.post(
    '/student/me/push-subscribe',
    requireStudentAuth,
    handle(async (req, res) => {
      res.json(resolvedPushService.saveSubscription({
        role: 'student',
        subjectId: req.studentMemberId,
        subscription: req.body?.subscription,
        userAgent: req.get('user-agent') || '',
      }));
    }),
  );

  router.post(
    '/student/me/push-unsubscribe',
    requireStudentAuth,
    handle(async (req, res) => {
      res.json(resolvedPushService.removeSubscription(req.body?.endpoint, {
        role: 'student',
        subjectId: req.studentMemberId,
      }));
    }),
  );

  router.post(
    '/professor/push-subscribe',
    requireProfessorAuth,
    handle(async (req, res) => {
      res.json(resolvedPushService.saveSubscription({
        role: 'professor',
        subjectId: req.professorMemberId,
        subscription: req.body?.subscription,
        userAgent: req.get('user-agent') || '',
      }));
    }),
  );

  router.post(
    '/professor/push-unsubscribe',
    requireProfessorAuth,
    handle(async (req, res) => {
      res.json(resolvedPushService.removeSubscription(req.body?.endpoint, {
        role: 'professor',
        subjectId: req.professorMemberId,
      }));
    }),
  );

  router.put(
    '/professor/me/password',
    requireProfessorAuth,
    handle(async (req, res) => {
      const { current_password = '', new_password = '' } = req.body || {};
      if (String(new_password).trim().length < 6) {
        return res.status(400).json({ error: 'A nova senha deve ter pelo menos 6 caracteres.' });
      }
      const out = portalService.updateProfessorPassword(req.professorMemberId, {
        current_password,
        new_password: String(new_password).trim(),
      });
      if (authService) authService.setProfessorSessionCookie(req, res, req.professorMemberId);
      res.json(out);
    }),
  );

  router.get(
    '/professor/dashboard',
    requireProfessorAuth,
    handle(async (req, res) => {
      const profile = portalService.getProfessorProfile(req.professorMemberId);
      const settings = store.getSettings();
      const workoutExpiryDays = Math.max(7, Number(settings.workout_expiry_days || 45) || 45);
      const rawStudents = store.all(
        `SELECT m.id, m.name, m.phone, m.status, m.valid_until, m.parq_signed_at, m.parq_risk_flag, p.name AS plan_name,
                (SELECT COUNT(*) FROM workouts w WHERE w.member_id = m.id AND w.active = 1) AS active_workouts_count,
                (SELECT MAX(COALESCE(w.updated_at, w.created_at)) FROM workouts w WHERE w.member_id = m.id AND w.active = 1) AS last_workout_at,
                (SELECT COUNT(*) FROM workout_requests wr WHERE wr.member_id = m.id AND wr.status = 'pending') AS pending_workout_requests
         FROM members m
         LEFT JOIN plans p ON p.id = m.plan_id
         WHERE m.access_role = 'student'
         ORDER BY m.name ASC`,
      );
      const nowMs = Date.now();
      const expiryMs = workoutExpiryDays * 86400000;
      const students = rawStudents.map((s) => {
        const lastMs = s.last_workout_at ? new Date(String(s.last_workout_at).replace(' ', 'T')).getTime() : NaN;
        const workoutExpired = Number(s.active_workouts_count || 0) > 0 && Number.isFinite(lastMs) && (nowMs - lastMs) >= expiryMs;
        return {
          ...s,
          workout_expired: workoutExpired,
        };
      });
      const workoutRequests = gymService.listWorkoutRequests({ status: 'pending', limit: 60 });
      const exerciseCatalog = listExerciseCatalog(store);
      const workoutTemplates = gymService.listWorkoutTemplates();
      const classes = gymService.listClasses();
      const activeStudents = students.filter((s) => s.status === 'active').length;
      const withVideo = exerciseCatalog.filter((e) => Boolean(e.has_video)).length;
      res.json({
        ...profile,
        students,
        workoutRequests,
        workoutExpiryDays,
        exerciseCatalog,
        workoutTemplates,
        classes,
        stats: {
          totalStudents: students.length,
          activeStudents,
          templatesCount: workoutTemplates.length,
          catalogCount: exerciseCatalog.length,
          videosCount: withVideo,
          noWorkoutCount: students.filter((s) => s.status === 'active' && Number(s.active_workouts_count || 0) === 0).length,
          expiredWorkoutCount: students.filter((s) => s.status === 'active' && s.workout_expired).length,
          pendingRequestsCount: workoutRequests.length,
        },
      });
    }),
  );

  router.get(
    '/professor/members/:id/overview',
    requireProfessorAuth,
    handle(async (req, res) => {
      const id = Number(req.params.id);
      const m = store.get(
        'SELECT id, parq_signed_at, parq_risk_flag, parq_answers_json FROM members WHERE id = ?',
        [id],
      );
      if (!m) return res.status(404).json({ error: 'Aluno não encontrado.' });
      let answers = null;
      try { answers = m.parq_answers_json ? JSON.parse(m.parq_answers_json) : null; } catch {}
      res.json({
        parq: {
          signed_at: m.parq_signed_at || null,
          risk_flag: Number(m.parq_risk_flag || 0) === 1,
          answers,
        },
        exerciseLoads: gymService.listMemberExerciseLoads(id),
        pendingRequests: gymService.listWorkoutRequests({ status: 'pending', memberId: id, limit: 20 }),
      });
    }),
  );

  router.post(
    '/professor/members/:id/workouts/clone',
    requireProfessorAuth,
    handle(async (req, res) => {
      const created = gymService.cloneWorkoutToMember(req.params.id, req.body?.source_workout_id, {
        instructor_id: req.professorMemberId,
      });
      res.status(201).json(created);
    }),
  );

  router.post(
    '/professor/workout-requests/:id/resolve',
    requireProfessorAuth,
    handle(async (req, res) => {
      const resolved = gymService.resolveWorkoutRequest(req.params.id, {
        resolvedBy: `Prof #${req.professorMemberId}`,
        notes: req.body?.notes || null,
      });
      res.json(resolved);
    }),
  );

  router.get(
    '/professor/members/:id/workouts',
    requireProfessorAuth,
    handle(async (req, res) => res.json(gymService.listWorkoutsByMember(req.params.id))),
  );
  router.post(
    '/professor/members/:id/workouts',
    requireProfessorAuth,
    handle(async (req, res) => {
      const workout = gymService.createWorkout({ ...req.body, member_id: req.params.id });
      res.status(201).json(workout);
    }),
  );
  router.put(
    '/professor/workouts/:workoutId',
    requireProfessorAuth,
    handle(async (req, res) => res.json(gymService.updateWorkout(req.params.workoutId, req.body || {}))),
  );
  router.delete(
    '/professor/workouts/:workoutId',
    requireProfessorAuth,
    handle(async (req, res) => res.json(gymService.deleteWorkout(req.params.workoutId))),
  );

  router.get('/professor/workout-templates', requireProfessorAuth, handle(async (_req, res) => res.json(gymService.listWorkoutTemplates())));
  router.post(
    '/professor/members/:id/workouts/apply-abc',
    requireProfessorAuth,
    handle(async (req, res) => {
      res.status(201).json(gymService.applyAbcPackage(req.params.id, req.professorMemberId, {
        prefix: req.body?.package || 'ABC',
      }));
    }),
  );
  router.post('/professor/workout-templates', requireProfessorAuth, handle(async (req, res) => res.status(201).json(gymService.saveWorkoutTemplate(req.body))));
  router.put('/professor/workout-templates/:id', requireProfessorAuth, handle(async (req, res) => res.json(gymService.saveWorkoutTemplate(req.body, req.params.id))));
  router.delete('/professor/workout-templates/:id', requireProfessorAuth, handle(async (req, res) => res.json(gymService.deleteWorkoutTemplate(req.params.id))));

  router.get('/professor/exercise-catalog', requireProfessorAuth, handle(async (_req, res) => res.set('Cache-Control', 'no-store').json(listExerciseCatalog(store))));
  router.post('/professor/exercise-catalog', requireProfessorAuth, handle(async (req, res) => res.status(201).json(saveCatalogExercise(store, req.body))));
  router.put('/professor/exercise-catalog/:key', requireProfessorAuth, handle(async (req, res) => res.json(saveCatalogExercise(store, req.body, req.params.key))));
  if (exerciseVideos) {
    const readProfVideo = raw({ type: 'application/octet-stream', limit: MAX_EXERCISE_VIDEO, inflate: false });
    router.put('/professor/exercise-catalog/:key/video', requireProfessorAuth, (req, res, next) => readProfVideo(req, res, (err) => {
      if (err?.status === 413) return res.status(413).json({ error: 'O vídeo deve ter até 30 MB.' });
      if (err) return next(err);
      next();
    }), handle(async (req, res) => res.json(await exerciseVideos.save(req.params.key, req.body))));
    router.delete('/professor/exercise-catalog/:key/video', requireProfessorAuth, handle(async (req, res) => res.json(exerciseVideos.remove(req.params.key))));
  }

  router.get('/professor/members/:id/assessments', requireProfessorAuth, handle(async (req, res) => res.json(gymService.listAssessments(req.params.id))));
  router.post('/professor/members/:id/assessments', requireProfessorAuth, handle(async (req, res) => res.status(201).json(gymService.createAssessment(req.params.id, req.body || {}))));
  router.get('/professor/classes/:id/members', requireProfessorAuth, handle(async (req, res) => res.json(gymService.listClassMembers(req.params.id))));

  router.get('/error-logs', requireAdmin, handle(async (req, res) => {
    res.json({ logs: listErrorLogs(store, { limit: req.query.limit, category: req.query.category || null }) });
  }));
  router.delete('/error-logs', requireAdmin, handle(async (_req, res) => {
    store.run('DELETE FROM error_logs');
    res.json({ ok: true });
  }));

  router.use((_req, res) => {
    res.status(404).json({ error: 'Esta função não está disponível no servidor atual.', code: 'API_NOT_FOUND' });
  });
  return router;
}
