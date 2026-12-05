import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export function formatTurnstileReleaseNotification(event = {}) {
  const name = String(event?.memberName || '').trim() || 'Liberação manual';
  const planLabel = String(event?.planLabel || '').trim();
  const displayName = planLabel ? `${name} (${planLabel})` : name;
  const source = String(event?.source || '').trim() || 'Catraca';
  const occurredAt = event?.occurredAt ? new Date(event.occurredAt) : new Date();
  const validDate = Number.isNaN(occurredAt.getTime()) ? new Date() : occurredAt;
  const timeText = validDate.toLocaleTimeString('pt-BR', {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
  const birthdayTag = event?.isBirthday ? ' · 🎂 Aniversariante' : '';

  return {
    title: `Catraca liberada · ${timeText}`,
    body: `${displayName}\n${source}${birthdayTag}`,
    level: 'info',
    timeoutMs: 6000,
    memberId: Number(event?.memberId) > 0 ? Number(event.memberId) : null,
  };
}

export function formatTurnstileDeniedNotification(event = {}) {
  const name = String(event?.memberName || '').trim() || 'Não identificado';
  const reason = String(event?.reason || '').trim() || 'Acesso negado';
  const occurredAt = event?.occurredAt ? new Date(event.occurredAt) : new Date();
  const validDate = Number.isNaN(occurredAt.getTime()) ? new Date() : occurredAt;
  const timeText = validDate.toLocaleTimeString('pt-BR', {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });

  return {
    title: `Acesso bloqueado · ${timeText}`,
    body: `${name}\n${reason}`,
    level: 'error',
    timeoutMs: 7000,
    memberId: Number(event?.memberId) > 0 ? Number(event.memberId) : null,
  };
}

export function formatPartnerRequestNotification(req = {}) {
  const name = String(req?.member_name || '').trim() || 'Aluno de convênio';
  const providerLabel = req?.provider === 'totalpass' ? 'TotalPass' : 'Wellhub';
  const timeText = new Date().toLocaleTimeString('pt-BR', {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
  return {
    title: `Confirma o check-in? (${providerLabel}) · ${timeText}`,
    body: `${name}${req?.member_id ? ` (#${req.member_id})` : ''}\nConfirma o check-in?`,
    level: 'warning',
    timeoutMs: 0,
    persistent: true,
    partnerRequestId: Number(req?.id) > 0 ? Number(req.id) : null,
    memberId: Number(req?.member_id) > 0 ? Number(req.member_id) : null,
  };
}

export function formatOfflineAlertNotification({ port = 3000 } = {}) {
  const timeText = new Date().toLocaleTimeString('pt-BR', {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
  const localUrl = `http://localhost:${Number(port) || 3000}`;
  return {
    title: `Sem internet · Modo Offline · ${timeText}`,
    body: `Abra o sistema offline (${localUrl})\nCatraca e recepção continuam funcionando`,
    level: 'warning',
    timeoutMs: 0,
    persistent: true,
    actionUrl: localUrl,
    actionLabel: 'Abrir sistema offline',
  };
}

export function formatOnlineRestoredNotification({ syncedCount = 0 } = {}) {
  const timeText = new Date().toLocaleTimeString('pt-BR', {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
  return {
    title: `Internet restaurada · ${timeText}`,
    body: syncedCount > 0
      ? `${syncedCount} registro(s) offline sincronizado(s)\nConexão com a nuvem normalizada`
      : 'Conexão com a nuvem restabelecida\nSincronização automática ativa',
    level: 'info',
    timeoutMs: 7000,
  };
}

export function formatHardwareAlertNotification({ deviceName = 'Equipamento', ip = '', error = '', offlineSeconds = 60, port = 3000 } = {}) {
  const timeText = new Date().toLocaleTimeString('pt-BR', {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
  const localUrl = `http://localhost:${Number(port) || 3000}`;
  const target = ip ? `${deviceName} (${ip})` : deviceName;
  const minsText = offlineSeconds >= 60 ? `${Math.round(offlineSeconds / 60)}min` : `${offlineSeconds}s`;
  return {
    title: `Hardware offline (${minsText}) · ${timeText}`,
    body: `${target}\n${error || 'Sem resposta na rede local.'}`,
    level: 'error',
    timeoutMs: 12000,
    actionUrl: localUrl,
    actionLabel: 'Abrir diagnóstico',
  };
}

export function formatHardwareRestoredNotification({ deviceName = 'Equipamento', ip = '' } = {}) {
  const timeText = new Date().toLocaleTimeString('pt-BR', {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
  const target = ip ? `${deviceName} (${ip})` : deviceName;
  return {
    title: `Hardware reconectado · ${timeText}`,
    body: `${target}\nComunicação normalizada na rede local`,
    level: 'info',
    timeoutMs: 6000,
  };
}

/**
 * Exibe notificações nativas na área de trabalho do Windows (independente do navegador)
 * usando um processo PowerShell persistente com NotifyIcon.
 */
export function createDesktopNotifier({
  rootDir,
  port = 3000,
  panelUrl = process.env.EDGE_CLOUD_URL || 'https://sistema.academiaoxigenio.com',
  hotkeyToken = '',
  platform = process.platform,
  enabled = process.env.OXIGENIO_DESKTOP_NOTIFICATIONS !== '0' && process.env.NODE_ENV !== 'test',
  spawnFn = spawn,
} = {}) {
  if (!enabled || platform !== 'win32' || !rootDir) {
    return {
      isActive: () => false,
      notify: () => false,
      notifyTurnstileRelease: () => false,
      notifyTurnstileDenied: () => false,
      notifyPartnerRequest: () => false,
      notifyOfflineAlert: () => false,
      notifyOnlineRestored: () => false,
      notifyHardwareAlert: () => false,
      notifyHardwareRestored: () => false,
      stop: () => {},
    };
  }

  const scriptPath = path.join(rootDir, 'scripts', 'desktop-notifier.ps1');
  if (!fs.existsSync(scriptPath)) {
    console.warn('[NOTIFICACAO WINDOWS] Script não encontrado:', scriptPath);
    return {
      isActive: () => false,
      notify: () => false,
      notifyTurnstileRelease: () => false,
      notifyTurnstileDenied: () => false,
      notifyPartnerRequest: () => false,
      notifyOfflineAlert: () => false,
      notifyOnlineRestored: () => false,
      notifyHardwareAlert: () => false,
      notifyHardwareRestored: () => false,
      stop: () => {},
    };
  }

  const iconPath = path.join(rootDir, 'public', 'oxigenio.jpg');
  const args = [
    '-NoProfile',
    '-NonInteractive',
    '-STA',
    '-ExecutionPolicy',
    'Bypass',
    '-File',
    scriptPath,
    '-ServerPid',
    String(process.pid),
    '-Port',
    String(port),
  ];
  if (panelUrl && String(panelUrl).trim()) {
    args.push('-PanelUrl', String(panelUrl).trim());
  }
  if (fs.existsSync(iconPath)) {
    args.push('-IconPath', iconPath);
  }

  const spawnEnv = { ...process.env };
  if (hotkeyToken && String(hotkeyToken).trim()) {
    spawnEnv.OXIGENIO_HOTKEY_TOKEN = String(hotkeyToken).trim();
  }

  let child = null;
  let stopped = false;

  try {
    child = spawnFn('powershell.exe', args, {
      stdio: ['pipe', 'ignore', 'pipe'],
      windowsHide: true,
      env: spawnEnv,
    });
  } catch (err) {
    console.warn('[NOTIFICACAO WINDOWS] Falha ao iniciar notificador:', err.message);
    return {
      isActive: () => false,
      notify: () => false,
      notifyTurnstileRelease: () => false,
      notifyTurnstileDenied: () => false,
      stop: () => {},
    };
  }

  child.on('error', (err) => {
    console.warn('[NOTIFICACAO WINDOWS] Erro no notificador:', err.message);
  });

  child.stderr?.on('data', (chunk) => {
    const msg = String(chunk || '').trim();
    if (msg) console.warn('[NOTIFICACAO WINDOWS]', msg);
  });

  child.on('exit', (code) => {
    if (!stopped && code) {
      console.warn(`[NOTIFICACAO WINDOWS] Notificador encerrou com código ${code}.`);
    }
    child = null;
  });

  const isActive = () => Boolean(child && !stopped && !child.killed && child.stdin && !child.stdin.destroyed);

  const notify = (payload) => {
    if (!isActive() || !payload) return false;
    try {
      child.stdin.write(`${JSON.stringify(payload)}\n`, 'utf8');
      return true;
    } catch {
      return false;
    }
  };

  const notifyTurnstileRelease = (event) => notify(formatTurnstileReleaseNotification(event));
  const notifyTurnstileDenied = (event) => notify(formatTurnstileDeniedNotification(event));
  const notifyPartnerRequest = (req) => notify(formatPartnerRequestNotification(req));
  const notifyOfflineAlert = (opts = {}) => notify(formatOfflineAlertNotification({ port, ...opts }));
  const notifyOnlineRestored = (opts = {}) => notify(formatOnlineRestoredNotification(opts));
  const notifyHardwareAlert = (opts = {}) => notify(formatHardwareAlertNotification({ port, ...opts }));
  const notifyHardwareRestored = (opts = {}) => notify(formatHardwareRestoredNotification(opts));

  const stop = () => {
    if (stopped) return;
    stopped = true;
    if (!child) return;
    try {
      if (child.stdin && !child.stdin.destroyed) {
        child.stdin.end();
      }
    } catch {}
    try {
      if (!child.killed) {
        child.kill();
      }
    } catch {}
    child = null;
  };

  process.once('exit', stop);

  return {
    isActive,
    notify,
    notifyTurnstileRelease,
    notifyTurnstileDenied,
    notifyPartnerRequest,
    notifyOfflineAlert,
    notifyOnlineRestored,
    notifyHardwareAlert,
    notifyHardwareRestored,
    stop,
  };
}
