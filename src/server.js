import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import express from 'express';
import cron from 'node-cron';
import { gzipMiddleware } from './compression.js';
import { DatabaseStore } from './db.js';
import { ControlIdClient } from './services/controlIdClient.js';
import { ToletusClient } from './services/toletusClient.js';
import { AccessService } from './services/accessService.js';
import { GymService } from './services/gymService.js';
import { ImportService } from './services/importService.js';
import { WhatsappService } from './services/whatsappService.js';
import { WhatsappBotService } from './services/whatsappBotService.js';
import { ReceiptService } from './services/receiptService.js';
import { GatewayService } from './services/gatewayService.js';
import { AuthService } from './services/authService.js';
import { StudentPortalService } from './services/studentPortalService.js';
import { startGlobalHotkey } from './services/globalHotkey.js';
import { createDesktopNotifier } from './services/desktopNotifier.js';
import { startCloudflareTunnel } from './services/tunnelService.js';
import { createApiRouter } from './routes/api.js';
import { ExerciseVideos } from './services/exerciseVideos.js';
import { DeviceService } from './services/deviceService.js';
import { FinanceService } from './services/financeService.js';
import { BackupService } from './services/backupService.js';
import { GoogleDriveBackupService } from './services/googleDriveBackupService.js';
import { EdgeCloudHub, EdgeSyncClient } from './services/edgeSyncService.js';
import { UpdateAccessService } from './services/updateAccessService.js';
import { PushService } from './services/pushService.js';
import { HardwareMonitor } from './services/hardwareMonitor.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

let activeStore = null;
process.on('unhandledRejection', (reason) => {
  console.error('[UNHANDLED REJECTION]', reason);
});
process.on('uncaughtException', (err) => {
  console.error('[UNCAUGHT EXCEPTION]', err);
  try { activeStore?.save?.(); } catch {}
  process.exit(1);
});

async function start() {
  const dataDir = path.resolve(rootDir, process.env.DATA_DIR || './data');
  const dbPath = path.join(dataDir, 'acesso.sqlite');

  const store = await DatabaseStore.create(dbPath);
  activeStore = store;
  const controlId = new ControlIdClient(() => store.getSettings());
  const toletus = new ToletusClient(() => store.getSettings());
  if (process.env.NODE_ENV !== 'test') {
    const ln3LogPath = path.join(dataDir, 'litenet3-disconnects.log');
    const ln3EventsLogPath = path.join(dataDir, 'litenet3-events.log');
    const lastSensorBySerial = new Map();
    toletus.onDisconnect = (ev) => {
      const line = `[${ev.at}] serial=${ev.serial} ip=${ev.ip || '-'}:${ev.port || '-'} uptime=${ev.uptimeSec}s reason=${ev.reason}\n`;
      fs.promises.appendFile(ln3LogPath, line).catch(() => {});
    };
    toletus.onLiteNet3Message = (ev) => {
      if (ev.message?.fetch === 'sensor') {
        const snap = JSON.stringify(ev.message.data || {});
        if (lastSensorBySerial.get(ev.serial) === snap) return;
        lastSensorBySerial.set(ev.serial, snap);
      }
      const localAt = new Date().toLocaleString('sv-SE', { timeZone: 'America/Sao_Paulo' });
      const line = `[${localAt}] serial=${ev.serial} ip=${ev.ip || '-'} msg=${String(ev.raw || '').replace(/\r?\n/g, ' ')}\n`;
      fs.promises.appendFile(ln3EventsLogPath, line).catch(() => {});
    };
  }
  const accessService = new AccessService(store, controlId, toletus);
  const gymService = new GymService(store);
  const importService = new ImportService(store, controlId);
  const whatsappService = new WhatsappService(store, { authDir: path.join(dataDir, 'whatsapp-auth') });
  const whatsappBotService = new WhatsappBotService(store);
  const receiptService = new ReceiptService(store, accessService, { whatsappService });
  const gatewayService = new GatewayService(store, accessService, { whatsappService, gymService });
  const authService = new AuthService(store);
  const studentPortalService = new StudentPortalService(store, gymService);
  const financeService = new FinanceService(store);
  const pushService = new PushService(store);
  const backupService = new BackupService(store, path.join(dataDir, 'backups'));
  const googleDriveBackupService = new GoogleDriveBackupService(store);
  const edgeRole = String(process.env.EDGE_ROLE || 'standalone').trim().toLowerCase();
  const edgeCloudHub = new EdgeCloudHub(store);
  accessService.setEdgeCloudHub(edgeCloudHub);
  whatsappService.setPushService(pushService);
  whatsappService.setReceiptHandler((payload) => receiptService.processReceipt(payload));
  whatsappBotService.setGatewayService(gatewayService);
  whatsappBotService.setAccessService(accessService);
  whatsappService.setBotHandler(whatsappBotService);
  whatsappService.setGatewayService(gatewayService);

  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 'loopback');
  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Permissions-Policy', 'geolocation=(), microphone=(self), camera=(self), payment=(self)');
    if (req.secure || req.headers?.['x-forwarded-proto'] === 'https') {
      res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    }
    next();
  });
  app.use(gzipMiddleware());
  const port = Number(process.env.PORT || 3000);
  const callbackPort = process.env.CONTROLID_CALLBACK_PORT !== undefined
    ? Number(process.env.CONTROLID_CALLBACK_PORT)
    : 81;
  const deviceService = new DeviceService(store, controlId, toletus);
  const callbackOrigin = (req, res, next) => {
    const settings = store.getSettings();
    const remote = req.socket.remoteAddress?.replace(/^::ffff:/, '');
    const allowedIps = deviceService.getAllowedCallbackIps();
    const isAllowed = Boolean(remote) && (allowedIps.has(remote) || remote === String(settings.controlid_ip || '').trim());
    if (!isAllowed ||
        req.headers['x-forwarded-for'] || req.headers['cf-connecting-ip']) {
      return res.status(403).json({ error: 'Origem do leitor não autorizada.' });
    }
    const expectedToken = String(settings.controlid_callback_token || process.env.CONTROLID_CALLBACK_TOKEN || '').trim();
    if (expectedToken) {
      const provided = String(req.get('x-controlid-token') || req.query?.token || '');
      const a = Buffer.from(provided);
      const b = Buffer.from(expectedToken);
      if (a.length !== b.length || !timingSafeEqual(a, b)) {
        return res.status(403).json({ error: 'Token do leitor inválido.' });
      }
    }
    next();
  };
  const callbackPaths = ['/api/new_user_identified.fcgi', '/api/controlid/new_user_identified.fcgi',
    '/new_user_identified.fcgi', '/api/device_is_alive.fcgi', '/device_is_alive.fcgi'];
  app.post(callbackPaths, (req, res, next) => {
    if (callbackPort && callbackPort !== port) return res.sendStatus(404);
    callbackOrigin(req, res, next);
  });
  const uploadJsonParser = express.json({ limit: '15mb' });
  app.post(['/api/receipts/analyze', '/api/members/:id/face', '/api/import/sca', '/api/public/face-upload'], uploadJsonParser);
  app.put('/api/student/me/photo', uploadJsonParser);
  app.post(
    ['/api/webhooks/wellhub', '/api/webhooks/totalpass', '/api/webhooks/mercadopago', '/api/webhooks/payment', '/api/whatsapp/webhook'],
    express.json({ limit: '1mb', verify: (req, _res, buf) => { req.rawBody = buf; } }),
  );
  app.use(express.json({ limit: '1mb' }));
  app.use(express.urlencoded({ extended: true }));
  const studentPortalUrl = String(process.env.STUDENT_PORTAL_URL || 'https://academiaoxigenio.com/aluno').trim();
  const studentPortalHost = String(process.env.STUDENT_PORTAL_HOST || 'academiaoxigenio.com').trim().toLowerCase();
  const adminHost = String(process.env.ADMIN_HOST || 'sistema.academiaoxigenio.com').trim().toLowerCase();
  const getReqHost = (req) => String(req.hostname || req.headers.host || '').split(':')[0].trim().toLowerCase();
  const isStudentPortalHost = (req) => {
    const rawHost = getReqHost(req);
    return Boolean(rawHost) && (
      rawHost === studentPortalHost
      || rawHost === `www.${studentPortalHost}`
      || rawHost === 'academiaoxigenio.com'
      || rawHost === 'www.academiaoxigenio.com'
      || rawHost.startsWith('aluno.')
    );
  };
  const isAdminRemoteHost = (req) => {
    const rawHost = getReqHost(req);
    return Boolean(rawHost) && (rawHost === adminHost || rawHost.startsWith('sistema.'));
  };
  const STUDENT_HOST_ASSETS = new Set([
    '/', '/aluno', '/aluno/', '/aluno.html', '/aluno.css', '/aluno.js',
    '/professor', '/professor/', '/professor.html', '/professor.css', '/professor.js',
    '/matricula', '/matricula/', '/matricula.html', '/matricula.js',
    '/pagar.html', '/foto-faceid.html',
    '/landing', '/landing/', '/landing.html',
    '/styles.css', '/exercises.js', '/exercise-catalog.js', '/js/name-autocorrect.js', '/oxigenio.jpg',
    '/manifest.json', '/sw.js', '/favicon.ico', '/robots.txt', '/sitemap.xml',
  ]);
  app.use((req, res, next) => {
    const isAlunoPath = req.path === '/aluno' || req.path === '/aluno/' || req.path === '/aluno.html';
    const isProfessorPath = req.path === '/professor' || req.path === '/professor/' || req.path === '/professor.html';
    const isMatriculaPath = req.path === '/matricula' || req.path === '/matricula/' || req.path === '/matricula.html';
    const isLandingPath = req.path === '/landing' || req.path === '/landing/' || req.path === '/landing.html';
    const isCatracaPath = req.path === '/catraca' || req.path === '/catraca/';
    if (isAdminRemoteHost(req) && isAlunoPath) {
      return res.redirect(302, studentPortalUrl);
    }
    if (!isStudentPortalHost(req)) {
      if (req.method === 'GET') {
        if (req.path === '/aluno' || req.path === '/aluno/') {
          return res.sendFile(path.join(rootDir, 'public', 'aluno.html'));
        }
        if (req.path === '/professor' || req.path === '/professor/') {
          return res.sendFile(path.join(rootDir, 'public', 'professor.html'));
        }
        if (req.path === '/matricula' || req.path === '/matricula/') {
          return res.sendFile(path.join(rootDir, 'public', 'matricula.html'));
        }
        if (req.path === '/landing' || req.path === '/landing/') {
          return res.sendFile(path.join(rootDir, 'public', 'landing.html'));
        }
        if (isCatracaPath) {
          return res.sendFile(path.join(rootDir, 'public', 'catraca.html'));
        }
      }
      return next();
    }
    const rawHost = getReqHost(req);
    if (rawHost.startsWith('aluno.') && (req.path === '/' || req.path === '/index.html')) {
      return res.redirect(302, studentPortalUrl);
    }
    if (isAlunoPath) {
      return res.sendFile(path.join(rootDir, 'public', 'aluno.html'));
    }
    if (isProfessorPath) {
      return res.sendFile(path.join(rootDir, 'public', 'professor.html'));
    }
    if (isMatriculaPath) {
      return res.sendFile(path.join(rootDir, 'public', 'matricula.html'));
    }
    if (req.path === '/' || req.path === '/index.html' || isLandingPath) {
      const landingFile = path.join(rootDir, 'public', 'landing.html');
      return res.sendFile(fs.existsSync(landingFile) ? landingFile : path.join(rootDir, 'public', 'aluno.html'));
    }
    if (
      req.path.startsWith('/api/student/')
      || req.path.startsWith('/api/professor/')
      || req.path.startsWith('/api/public/')
      || req.path.startsWith('/api/webhooks/')
      || req.path === '/api/health'
      || /^\/api\/exercise-catalog\/[^/]+\/(video|gif)$/.test(req.path)
    ) {
      return next();
    }
    if (req.method === 'GET' && (STUDENT_HOST_ASSETS.has(req.path) || req.path.startsWith('/landing-assets/') || req.path.startsWith('/icons/'))) {
      return next();
    }
    return res.status(404).json({ error: 'Rota indisponível no portal do aluno.' });
  });

  const hotkeyToken = randomBytes(32).toString('hex');
  const exerciseVideos = new ExerciseVideos(store, path.join(dataDir, 'exercise-videos'));
  app.use(['/new_user_identified.fcgi', '/device_is_alive.fcgi'], (req, _res, next) => {
    if (req.method === 'POST') req.url = `/api${req.path}`;
    next();
  });
  app.get('/robots.txt', (_req, res) => {
    res.type('text/plain; charset=utf-8').setHeader('Cache-Control', 'public, max-age=86400');
    res.send([
      'User-agent: *',
      'Allow: /',
      'Allow: /matricula',
      'Allow: /aluno',
      'Disallow: /api/',
      'Sitemap: https://academiaoxigenio.com/sitemap.xml',
      '',
    ].join('\n'));
  });
  app.get('/sitemap.xml', (_req, res) => {
    res.type('application/xml; charset=utf-8').setHeader('Cache-Control', 'public, max-age=86400');
    const lastmod = new Date().toISOString().slice(0, 10);
    res.send(`<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <url><loc>https://academiaoxigenio.com/</loc><lastmod>${lastmod}</lastmod><changefreq>weekly</changefreq><priority>1.0</priority></url>
  <url><loc>https://academiaoxigenio.com/matricula</loc><lastmod>${lastmod}</lastmod><changefreq>weekly</changefreq><priority>0.9</priority></url>
  <url><loc>https://academiaoxigenio.com/aluno</loc><lastmod>${lastmod}</lastmod><changefreq>monthly</changefreq><priority>0.7</priority></url>
</urlset>`);
  });
  app.get('/favicon.ico', (_req, res) => {
    res.setHeader('Cache-Control', 'public, max-age=86400');
    res.sendFile(path.join(rootDir, 'public', 'oxigenio.jpg'));
  });
  app.use('/api', createApiRouter({ store, controlId, toletus, accessService, gymService, importService, whatsappService, whatsappBotService, receiptService, gatewayService, authService, studentPortalService, googleDriveBackupService, pushService, hotkeyToken, exerciseVideos, dataDir, edgeCloudHub }));
  app.use(express.static(path.join(rootDir, 'public'), {
    setHeaders(res, filePath) {
      if (/\.(html|js|css)$/i.test(filePath)) {
        res.setHeader('Cache-Control', 'no-cache, must-revalidate');
      }
    },
  }));
  app.use((err, _req, res, _next) => {
    const status = err.statusCode || err.status || 500;
    if (status >= 500) console.error('[HTTP ERROR]', err);
    res.status(status).json({ error: status >= 500 ? 'Erro interno do servidor.' : (err.message || 'Requisição inválida.') });
  });

  // Job diario as 00:05 e verificacao inicial ao ligar o PC
  const runExpirationCheck = async (label) => {
    try {
      const blocked = await accessService.checkExpiredMembers();
      if (blocked.length > 0) {
        console.log(`[${label}] ${blocked.length} cliente(s) bloqueado(s) por vencimento.`);
      }
      const removedFromClasses = accessService.removeOverdueClassEnrollments(10);
      if (removedFromClasses.length > 0) {
        for (const item of removedFromClasses) {
          await whatsappService.enqueueClassRemovalNotice({
            member: item,
            removedClasses: item.removedClasses,
            graceDays: 10,
          }).catch(() => {});
        }
        console.log(`[${label}] ${removedFromClasses.length} aluno(s) removido(s) da turma após 10 dias de tolerância sem acessos recentes.`);
      }
    } catch (err) {
      console.error(`[${label}] Erro ao verificar vencimentos:`, err.message);
    }
  };
  cron.schedule('0 0 * * *', () => {
    accessService.emitAccessLog({ midnightReset: true });
    try {
      const closed = gymService.autoCloseCashIfOpen();
      if (closed) {
        console.log(`[CAIXA CRON] Caixa #${closed.id} fechado automaticamente às 00:00 (esperado/conferido: ${closed.expected_cents} centavos).`);
      }
    } catch (err) {
      console.error('[CAIXA CRON] Erro ao fechar caixa à meia-noite:', err.message);
    }
  }, { timezone: 'America/Sao_Paulo' });

  if (edgeRole !== 'edge') {
    cron.schedule('5 0 * * *', () => runExpirationCheck('CRON'));
    runExpirationCheck('STARTUP');

    cron.schedule('15 9-19 * * *', () => {
      whatsappService.runScheduledCampaigns().catch((err) => {
        console.error('[WHATSAPP CRON]', err.message);
      });
    });

    cron.schedule('30 * * * *', () => {
      gatewayService?.syncActiveMpSubscriptions?.().catch((err) => {
        console.error('[MP SUB SYNC]', err.message);
      });
    });

    cron.schedule('*/5 * * * *', () => {
      gatewayService?.syncPendingCharges?.().catch((err) => {
        console.error('[MP CHARGE SYNC]', err.message);
      });
    });

    cron.schedule('0 9 * * *', () => {
      if (store.getSettings().auto_collection_enabled === '1') {
        financeService.runAutoCollection(whatsappService).catch((err) => {
          console.error('[AUTO COLLECTION CRON]', err.message);
        });
      }
    });

    const runScheduledBackup = async () => {
      try {
        const backup = backupService.createBackup();
        await googleDriveBackupService.syncBackup(backup).catch((err) => {
          console.error('[GDRIVE BACKUP CRON]', err.message);
        });
      } catch (err) {
        console.error('[BACKUP CRON]', err.message);
      }
    };
    cron.schedule('0 12 * * *', runScheduledBackup);
    cron.schedule('30 21 * * *', runScheduledBackup);
    if (whatsappService.hasSavedSession() || whatsappService.isReadyToSend()) {
      whatsappService.connect().catch((err) => {
        console.error('[WHATSAPP STARTUP]', err.message);
      });
    }
  }

  let tunnelHandle = { stop() {} };
  let desktopNotifier = { stop() {} };
  let unsubscribeDesktopNotifier = () => {};
  let unsubscribeDesktopDenied = () => {};
  let unsubscribeDesktopPartner = () => {};
  let unsubscribeEdgeAccessLog = () => {};
  let edgeSyncClient = null;
  let updateAccess = null;
  const bindHost = String(process.env.BIND_HOST || (edgeRole === 'cloud' ? '127.0.0.1' : '0.0.0.0')).trim();
  const mainServer = app.listen(port, bindHost, () => {
    console.log(`Sistema de Academia rodando em http://localhost:${port} (modo: ${edgeRole})`);
    console.log(`Banco de dados local: ${dbPath}`);
    if (process.env.NODE_ENV !== 'test') {
      startGlobalHotkey(rootDir, port, hotkeyToken);
    }
    desktopNotifier = createDesktopNotifier({ rootDir, port, hotkeyToken });
    unsubscribeDesktopNotifier = accessService.onTurnstileRelease((event) => {
      desktopNotifier.notifyTurnstileRelease(event);
      if (edgeSyncClient) {
        edgeSyncClient.pushPendingLogs().catch(() => {});
      }
    });
    unsubscribeDesktopDenied = accessService.onTurnstileDenied((event) => {
      if (!/^Aguarde a liberação na recepção/i.test(String(event?.reason || ''))) {
        desktopNotifier.notifyTurnstileDenied(event);
      }
      if (edgeSyncClient) {
        edgeSyncClient.pushPendingLogs().catch(() => {});
      }
    });
    unsubscribeEdgeAccessLog = accessService.onAccessLog((event) => {
      if (edgeSyncClient && event?.latest) {
        edgeSyncClient.pushPendingLogs().catch(() => {});
      }
    });
    if (edgeRole === 'edge' && process.env.EDGE_CLOUD_URL && process.env.EDGE_SYNC_TOKEN) {
      edgeSyncClient = new EdgeSyncClient({
        store,
        accessService,
        importService,
        cloudUrl: process.env.EDGE_CLOUD_URL,
        token: process.env.EDGE_SYNC_TOKEN,
      });
      edgeSyncClient.start();
      app.locals.edgeSyncClient = edgeSyncClient;
      console.log(`[EDGE SYNC] Conectado ao servidor cloud: ${process.env.EDGE_CLOUD_URL}`);
    }
    if (['cloud', 'edge'].includes(edgeRole) && process.env.NODE_ENV !== 'test') {
      updateAccess = new UpdateAccessService({
        rootDir,
        label: edgeRole === 'cloud' ? 'servidor-academia' : 'computador-academia',
      });
      updateAccess.start();
      app.locals.updateAccess = updateAccess;
    }
    if (edgeRole !== 'cloud') {
      const hardwareMonitor = new HardwareMonitor({
        store,
        deviceService,
        controlId,
        toletus,
        accessService,
        edgeSyncClient,
        desktopNotifier,
        port,
      });
      app.locals.hardwareMonitor = hardwareMonitor;
      app.locals.edgeWatchdog = hardwareMonitor.state;

      const runWatchdogCycle = async () => {
        const report = await hardwareMonitor.runCheck().catch(() => null);
        if (report && edgeSyncClient) {
          await edgeSyncClient.pushHardwareHealth({ ...report, updateAccess: updateAccess?.getStatus() }).catch(() => {});
        }
      };
      setTimeout(runWatchdogCycle, 10000).unref?.();
      setInterval(runWatchdogCycle, 30000).unref?.();

      const syncReaderClocks = async () => {
        const readers = deviceService.listReaders({ includeSecret: true })
          .filter((r) => r.active && r.brand === 'controlid' && r.ip);
        for (const r of readers) {
          try {
            const res = await controlId.syncSystemTime(r);
            if (res?.synced) {
              console.log(`[CLOCK SYNC] ${r.name} (${r.ip}:${r.port}) ajustado (desvio anterior: ${res.previousDiffSec}s, atual: ${res.diffSec}s).`);
            }
          } catch (err) {
            console.warn(`[CLOCK SYNC] Falha em ${r.name} (${r.ip}:${r.port}):`, err.message);
          }
        }
      };
      setTimeout(syncReaderClocks, 15000).unref?.();
      setInterval(syncReaderClocks, 6 * 60 * 60 * 1000).unref?.();
    }
    tunnelHandle = startCloudflareTunnel();
    if (process.platform === 'win32' && process.env.OXIGENIO_ABRIR_TELAS === '1') {
      const launcher = spawn('powershell.exe', [
        '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File',
        path.join(rootDir, 'scripts', 'abrir-telas.ps1'), '-Port', String(port),
      ], { windowsHide: true, stdio: 'inherit' });
      launcher.on('error', (err) => console.warn('[TELAS]', err.message));
      launcher.unref();
    }
  });

  // Porta secundaria (81) isolada apenas para callbacks do Control iD Modo Online
  let callbackServer = null;
  if (callbackPort && callbackPort !== port) {
    const callbackApp = express();
    callbackApp.disable('x-powered-by');
    callbackApp.use(callbackOrigin);
    callbackApp.use(express.json({ limit: '1mb' }));
    callbackApp.use(express.urlencoded({ extended: true }));

    const handleDeviceAlive = (_req, res) => res.json({ ok: true });
    const handleIdentified = async (req, res) => {
      try {
        const rawUserId = req.body?.user_id ?? req.query?.user_id;
        const userId = Number(rawUserId);
        if (!Number.isInteger(userId) || userId <= 0) {
          return res.status(400).json({ error: 'user_id inválido.' });
        }
        const readerIp = req.socket?.remoteAddress || req.ip || null;
        const readerId = req.query?.reader_id || req.body?.reader_id || null;
        const result = await accessService.handleFaceIdentified(userId, { readerIp, readerId });
        res.json({
          result: {
            event: result.event ?? (result.allowed ? 7 : 6),
            user_id: userId,
            user_name: result.member?.name || '',
            user_image: false,
            portal_id: Number(req.body?.portal_id ?? req.query?.portal_id ?? 1),
            actions: [],
            message: result.message,
          },
        });
      } catch (err) {
        const status = err.statusCode || 400;
        if (status >= 500) console.error('[CALLBACK ERROR]', err);
        res.status(status).json({ error: status >= 500 ? 'Erro interno do servidor.' : err.message });
      }
    };

    callbackApp.post('/api/new_user_identified.fcgi', handleIdentified);
    callbackApp.post('/api/controlid/new_user_identified.fcgi', handleIdentified);
    callbackApp.post('/new_user_identified.fcgi', handleIdentified);
    callbackApp.post('/api/device_is_alive.fcgi', handleDeviceAlive);
    callbackApp.post('/device_is_alive.fcgi', handleDeviceAlive);
    callbackApp.use((err, _req, res, _next) => {
      const status = err.statusCode || err.status || 500;
      if (status >= 500) console.error('[CALLBACK HTTP ERROR]', err);
      res.status(status).json({ error: status >= 500 ? 'Erro interno do servidor.' : (err.message || 'Requisição inválida.') });
    });

    callbackServer = callbackApp.listen(callbackPort, '0.0.0.0', () => {
      console.log(`Callback Control iD Modo Online (isolado) ativo na porta ${callbackPort}`);
    });
    callbackServer.on('error', (err) => {
      console.warn(`[Control iD Callback] Porta ${callbackPort} indisponivel (${err.code || err.message}).`);
    });
  }

  if (String(process.env.EDGE_ROLE || '').trim().toLowerCase() !== 'cloud' && process.env.NODE_ENV !== 'test') {
    const warmupTimer = setTimeout(() => {
      for (const t of deviceService.listTurnstiles()) {
        if (t.active && t.driver === 'toletus') {
          toletus.testConnection({ ip: t.ip, port: t.port, enabled: true })
            .then(async (res) => {
              if (res?.protocol === 'litenet3-ws') {
                await deviceService.applyTurnstileConfig(t.id).catch(() => {});
                const idleBottom = t.default_direction === 'exit' ? '     SAIDA      ' : '  BEM VINDO(A)  ';
                await toletus.setDisplayMessage('    OXIGENIO    ', idleBottom, { ip: t.ip, port: t.port, enabled: true }).catch(() => {});
              }
            })
            .catch(() => {});
        }
      }
    }, 1500);
    warmupTimer.unref?.();

    const sensorPollTimer = setInterval(() => {
      for (const t of deviceService.listTurnstiles()) {
        if (!t.active || t.driver !== 'toletus') continue;
        const st = typeof toletus.getTurnstileTelemetry === 'function'
          ? toletus.getTurnstileTelemetry(t.ip, t.port)
          : null;
        if (st?.protocol === 'litenet3-ws' && st?.connected) {
          toletus._sendLiteNet3Json(t.ip, t.port, { fetch: 'sensor' }).catch(() => {});
        }
      }
    }, 30000);
    sensorPollTimer.unref?.();
  }

  let shuttingDown = false;
  const shutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    try { toletus.close?.(); } catch {}
    try { edgeSyncClient?.stop(); } catch {}
    try { updateAccess?.stop(); } catch {}
    try { unsubscribeDesktopNotifier(); } catch {}
    try { unsubscribeDesktopDenied(); } catch {}
    try { unsubscribeDesktopPartner(); } catch {}
    try { unsubscribeEdgeAccessLog(); } catch {}
    try { desktopNotifier.stop(); } catch {}
    try { tunnelHandle.stop(); } catch {}
    try { store.save(); } catch {}
    try { store.close?.(); } catch {}
    whatsappService.disconnect({ clearSession: false }).catch(() => {});
    const forceExitTimer = setTimeout(() => process.exit(0), 2500);
    forceExitTimer.unref?.();
    let pendingCloses = 1 + (callbackServer ? 1 : 0);
    const onClosed = () => {
      pendingCloses -= 1;
      if (pendingCloses <= 0) process.exit(0);
    };
    try {
      mainServer.close(onClosed);
      mainServer.closeIdleConnections?.();
      mainServer.closeAllConnections?.();
    } catch { onClosed(); }
    if (callbackServer) {
      try {
        callbackServer.close(onClosed);
        callbackServer.closeIdleConnections?.();
        callbackServer.closeAllConnections?.();
      } catch { onClosed(); }
    }
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
  process.on('message', (msg) => {
    if (msg === 'shutdown' || msg?.type === 'shutdown') {
      shutdown();
    }
  });
}

start().catch((err) => {
  console.error('Falha ao iniciar servidor:', err);
  process.exit(1);
});
