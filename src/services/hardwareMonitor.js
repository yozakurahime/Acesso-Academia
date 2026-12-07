import fs from 'node:fs';

const DEFAULT_CHECK_INTERVAL_MS = 30_000;
const OFFLINE_ALERT_MIN_STREAK = 2; // ~60s seguidos offline antes de alertar
const HOST_ALERT_MIN_STREAK = 3; // ~90s seguidos sem internet
const ALERT_COOLDOWN_MS = 10 * 60 * 1000;

/**
 * Monitora periodicamente a saude do hardware local (catracas Toletus/Control iD,
 * leitores faciais e sincronizacao com a nuvem), emitindo alertas de indisponibilidade
 * prolongada para o notificador desktop e via SSE para o painel da recepcao.
 */
export class HardwareMonitor {
  constructor({
    store,
    deviceService,
    controlId,
    toletus,
    accessService = null,
    edgeSyncClient = null,
    desktopNotifier = null,
    port = 3000,
    intervalMs = DEFAULT_CHECK_INTERVAL_MS,
  }) {
    this.store = store;
    this.deviceService = deviceService;
    this.controlId = controlId;
    this.toletus = toletus;
    this.accessService = accessService;
    this.edgeSyncClient = edgeSyncClient;
    this.desktopNotifier = desktopNotifier;
    this.port = Number(port) || 3000;
    this.intervalMs = Math.max(1000, Number(intervalMs) || DEFAULT_CHECK_INTERVAL_MS);

    this._probing = false;
    this._deviceTrackers = new Map();
    this._hostTracker = {
      offlineStreak: 0,
      alertSent: false,
      lastAlertAt: 0,
      offlineSince: null,
    };

    this.state = {
      role: String(process.env.EDGE_ROLE || 'local').trim().toLowerCase(),
      hostConnected: false,
      hostError: null,
      readerConnected: false,
      readerError: null,
      turnstileConnected: false,
      turnstileError: null,
      turnstiles: [],
      readers: [],
      alerts: [],
      checkedAt: null,
    };
  }

  _updateDeviceTracker(key, meta, isOk, errorMsg) {
    const now = Date.now();
    const prev = this._deviceTrackers.get(key) || {
      offlineStreak: 0,
      alertSent: false,
      lastAlertAt: 0,
      offlineSince: null,
    };
    if (isOk) {
      if (prev.alertSent) {
        this.desktopNotifier?.notifyHardwareRestored?.({
          deviceName: meta.name,
          ip: meta.ip,
        });
      }
      this._deviceTrackers.set(key, {
        offlineStreak: 0,
        alertSent: false,
        lastAlertAt: prev.lastAlertAt,
        offlineSince: null,
      });
      return this._deviceTrackers.get(key);
    }

    const offlineSince = prev.offlineSince || new Date(now).toISOString();
    const offlineStreak = prev.offlineStreak + 1;
    let alertSent = prev.alertSent;
    let lastAlertAt = prev.lastAlertAt;

    if (
      !alertSent &&
      offlineStreak >= OFFLINE_ALERT_MIN_STREAK &&
      now - lastAlertAt >= ALERT_COOLDOWN_MS
    ) {
      const offlineSeconds = Math.max(
        30,
        Math.round((now - new Date(offlineSince).getTime()) / 1000),
      );
      this.desktopNotifier?.notifyHardwareAlert?.({
        deviceName: meta.name,
        ip: meta.ip,
        error: errorMsg,
        offlineSeconds,
        port: this.port,
      });
      alertSent = true;
      lastAlertAt = now;
    }

    const updated = { offlineStreak, alertSent, lastAlertAt, offlineSince };
    this._deviceTrackers.set(key, updated);
    return updated;
  }

  _getDbHealth() {
    let sizeBytes = 0;
    if (this.store?.filePath) {
      try {
        sizeBytes = fs.statSync(this.store.filePath).size;
      } catch {}
    }
    return {
      driver: this.store?.driverName || (this.store?.isNative ? 'node:sqlite' : 'sql.js'),
      isWal: Boolean(this.store?.isNative && this.store?.filePath),
      sizeBytes,
    };
  }

  async runCheck() {
    if (this._probing) return this.getHealthReport();
    this._probing = true;
    try {
      const cfg = this.store.getSettings();
      const mockMode = cfg.controlid_mock_mode === 'true';

      if (this.edgeSyncClient) {
        const pendingBefore =
          this.edgeSyncClient.getPendingOutboxCount() + this.edgeSyncClient.getPendingLogsCount();
        if (this.edgeSyncClient.lastError) {
          await this.edgeSyncClient.syncOnce().catch(() => {});
        }
        const nowOnline = !this.edgeSyncClient.lastError;
        this.state.hostConnected = nowOnline;
        this.state.hostError = this.edgeSyncClient.lastError || null;
        const now = Date.now();
        if (!nowOnline) {
          this._hostTracker.offlineStreak += 1;
          this._hostTracker.offlineSince = this._hostTracker.offlineSince || new Date(now).toISOString();
          if (
            !this._hostTracker.alertSent &&
            this._hostTracker.offlineStreak >= HOST_ALERT_MIN_STREAK &&
            now - this._hostTracker.lastAlertAt >= ALERT_COOLDOWN_MS
          ) {
            this.desktopNotifier?.notifyOfflineAlert?.({ port: this.port });
            this._hostTracker.alertSent = true;
            this._hostTracker.lastAlertAt = now;
          }
        } else {
          if (this._hostTracker.alertSent) {
            const pendingAfter =
              this.edgeSyncClient.getPendingOutboxCount() + this.edgeSyncClient.getPendingLogsCount();
            this.desktopNotifier?.notifyOnlineRestored?.({
              syncedCount: Math.max(0, pendingBefore - pendingAfter),
            });
          }
          this._hostTracker.offlineStreak = 0;
          this._hostTracker.alertSent = false;
          this._hostTracker.offlineSince = null;
        }
      }

      const readersReport = [];
      const readerErrors = [];
      const activeReaders = this.deviceService.listReaders({ includeSecret: true }).filter((r) => r.active && r.ip);
      const readerTargets = activeReaders.length > 0
        ? activeReaders
        : (cfg.controlid_ip ? [{ id: null, name: 'Leitor Principal', ip: cfg.controlid_ip, port: Number(cfg.controlid_port || 80) }] : []);

      for (const r of readerTargets) {
        const t0 = performance.now();
        let connected = mockMode;
        let errMsg = null;
        if (!mockMode) {
          const client = r.id ? this.controlId.forDevice(r) : this.controlId;
          try {
            await client.requestJson('/load_objects.fcgi', { object: 'groups' });
            connected = true;
          } catch (err) {
            client.session = null;
            errMsg = err.message;
            readerErrors.push(readerTargets.length > 1 ? `${r.name || r.ip}: ${err.message}` : err.message);
          }
        }
        const latencyMs = Math.round(performance.now() - t0);
        const tracker = this._updateDeviceTracker(
          `reader:${r.id ?? r.ip}:${r.ip}`,
          { name: r.name || 'Leitor Facial', ip: r.ip },
          connected,
          errMsg,
        );
        readersReport.push({
          id: r.id ?? null,
          name: r.name || 'Leitor Principal',
          ip: r.ip,
          port: Number(r.port || 80),
          connected,
          latencyMs: connected ? latencyMs : null,
          error: errMsg,
          offlineSince: tracker.offlineSince,
          offlineStreak: tracker.offlineStreak,
        });
      }

      this.state.readers = readersReport;
      this.state.readerConnected = mockMode || (readerTargets.length > 0 && readerErrors.length === 0);
      this.state.readerError = readerErrors.length ? readerErrors.join(' | ') : null;

      const turnstilesReport = [];
      const turnstileErrors = [];
      const activeTurnstiles = this.deviceService.listTurnstiles().filter((t) => t.active && t.ip);
      const turnstileTargets = activeTurnstiles.length > 0
        ? activeTurnstiles
        : (cfg.toletus_ip && cfg.toletus_enabled !== 'false'
            ? [{ id: null, name: 'Catraca Principal', driver: 'toletus', ip: cfg.toletus_ip, port: Number(cfg.toletus_port || 7878) }]
            : []);

      for (const t of turnstileTargets) {
        const t0 = performance.now();
        let connected = mockMode;
        let errMsg = null;
        let telemetry = {
          protocol: t.driver || 'toletus',
          connected: mockMode,
          reconnectCount: 0,
          queuedReleasesCount: 0,
          queueDepth: 0,
          lastDisconnectReason: null,
          lastDisconnectAt: null,
        };

        if (!mockMode && t.driver === 'toletus') {
          const override = { ip: t.ip, port: t.port, enabled: true };
          telemetry = this.toletus.getTurnstileTelemetry(t.ip, t.port);
          const isKnownLiteNet3 = this.toletus._ipToSerial?.has?.(t.ip);
          if (isKnownLiteNet3) {
            if (telemetry.socketActive) {
              connected = true;
            } else {
              try {
                await this.toletus.testConnection(override);
                telemetry = this.toletus.getTurnstileTelemetry(t.ip, t.port);
                connected = Boolean(telemetry.socketActive || (!telemetry.lastError && telemetry.lastSuccessAt > 0));
              } catch (err) {
                errMsg = err.message;
              }
              if (!connected && !errMsg) {
                errMsg = telemetry.lastError || `Catraca LiteNet3 desconectada (${t.ip}).`;
              }
            }
          } else {
            const healthySocket = telemetry.socketActive || (!telemetry.lastError && telemetry.lastSuccessAt > 0);
            if (healthySocket) {
              connected = true;
            } else {
              try {
                await this.toletus.testConnection(override);
                telemetry = this.toletus.getTurnstileTelemetry(t.ip, t.port);
                connected = true;
              } catch (err) {
                errMsg = err.message;
              }
            }
          }
          if (!connected && errMsg) {
            turnstileErrors.push(turnstileTargets.length > 1 ? `${t.name || t.ip}: ${errMsg}` : errMsg);
          }
        } else if (!mockMode && t.driver === 'controlid') {
          connected = true;
        }

        const latencyMs = Math.round(performance.now() - t0);
        const tracker = this._updateDeviceTracker(
          `turnstile:${t.id ?? t.ip}:${t.ip}`,
          { name: t.name || 'Catraca', ip: t.ip },
          connected,
          errMsg,
        );
        turnstilesReport.push({
          id: t.id ?? null,
          name: t.name || 'Catraca Principal',
          driver: t.driver || 'toletus',
          protocol: telemetry.protocol,
          ip: t.ip,
          port: Number(t.port || 7878),
          connected,
          latencyMs: connected ? latencyMs : null,
          reconnectCount: telemetry.reconnectCount || 0,
          queuedReleasesCount: telemetry.queuedReleasesCount || 0,
          queueDepth: telemetry.queueDepth || 0,
          lastDisconnectReason: telemetry.lastDisconnectReason || null,
          lastDisconnectAt: telemetry.lastDisconnectAt || null,
          error: errMsg,
          offlineSince: tracker.offlineSince,
          offlineStreak: tracker.offlineStreak,
        });
      }

      this.state.turnstiles = turnstilesReport;
      this.state.turnstileConnected = mockMode || (turnstileTargets.length > 0 && turnstileErrors.length === 0);
      this.state.turnstileError = turnstileErrors.length ? turnstileErrors.join(' | ') : null;
      this.state.checkedAt = new Date().toISOString();

      const alerts = [];
      for (const r of readersReport) {
        if (!r.connected && (r.offlineStreak || 0) >= OFFLINE_ALERT_MIN_STREAK) {
          alerts.push({ kind: 'reader', name: r.name, ip: r.ip, error: r.error, offlineSince: r.offlineSince });
        }
      }
      for (const t of turnstilesReport) {
        if (!t.connected && (t.offlineStreak || 0) >= OFFLINE_ALERT_MIN_STREAK) {
          alerts.push({ kind: 'turnstile', name: t.name, ip: t.ip, error: t.error, offlineSince: t.offlineSince });
        }
      }
      if (this.edgeSyncClient && !this.state.hostConnected) {
        alerts.push({
          kind: 'network',
          name: 'Nuvem / Internet',
          ip: '',
          error: this.state.hostError,
          offlineSince: this._hostTracker.offlineSince,
        });
      }
      this.state.alerts = alerts;

      const report = this.getHealthReport();
      this.accessService?.emitHardwareAlert?.('hardware_health', report);
      if (alerts.length > 0) {
        this.accessService?.emitHardwareAlert?.('hardware_alert', report);
      }
      return report;
    } finally {
      this._probing = false;
    }
  }

  getHealthReport() {
    return {
      ok: true,
      role: this.state.role,
      hostConnected: Boolean(this.state.hostConnected),
      hostError: this.state.hostError || null,
      readerConnected: Boolean(this.state.readerConnected),
      readerError: this.state.readerError || null,
      turnstileConnected: Boolean(this.state.turnstileConnected),
      turnstileError: this.state.turnstileError || null,
      turnstiles: this.state.turnstiles,
      readers: this.state.readers,
      alerts: this.state.alerts,
      checkedAt: this.state.checkedAt,
      db: this._getDbHealth(),
    };
  }
}
