import net from 'node:net';
import dgram from 'node:dgram';
import http from 'node:http';
import crypto from 'node:crypto';
import os from 'node:os';

const TRANSIENT_TCP_CODES = new Set(['ECONNRESET', 'ETIMEDOUT', 'ECONNABORTED', 'EPIPE']);
const LITENET3_WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function encodeWsFrame(opcode, payloadBuf) {
  const len = payloadBuf.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x80 | opcode;
    header[1] = len;
  } else {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  }
  return Buffer.concat([header, payloadBuf]);
}

function findLocalIpForTarget(targetIp) {
  const targetPrefix = String(targetIp || '').split('.').slice(0, 3).join('.');
  const ifaces = os.networkInterfaces();
  let fallback = null;
  for (const entries of Object.values(ifaces)) {
    for (const info of entries || []) {
      if (info.family !== 'IPv4' || info.internal) continue;
      if (!fallback) fallback = info.address;
      if (targetPrefix && info.address.startsWith(`${targetPrefix}.`)) {
        return info.address;
      }
    }
  }
  return fallback || '127.0.0.1';
}

/**
 * Cliente TCP para catracas Toletus LiteNet / LiteNet2 (pacotes fixos de 20 bytes).
 * Prefixo: 0x53 | Comando (2 bytes little-endian) | Mensagem ASCII (16 bytes) | Sufixo: 0xC3
 */
export class ToletusClient {
  constructor(getSettingsFn) {
    this.getSettings = getSettingsFn;
    this._queues = new Map();
    this.lastSuccessAt = 0;
    this.lastError = null;
    this._statusByKey = new Map();
    this._ipToPort = new Map();
    this._wsServer = null;
    this._wsPort = null;
    this._wsStartPromise = null;
    this._wsClients = new Map();
    this._ipToSerial = new Map();
    this.onLiteNet3Message = null;
    this._wsWaiters = new Map();
    this._wsConnectPromises = new Map();
    this._liteNet3State = new Map();
    this._liteNet3Releases = new Map();
    this._liteNet3SettleMs = 180;
    this._liteNet3FallbackMarginMs = 500;
    this._liteNet3QueueMax = 5;
    this._liteNet3QueueTtlMs = 15000;
    this._liteNet3DedupMs = 3000;
    this._wsPingIntervalMs = 20000;
    this._wsPongTimeoutMs = 15000;
    this._wsMaxMissedPongs = 2;
    this._wsReconnectDelayMs = 500;
    this._disconnectHistory = [];
    this._maxDisconnectHistory = 100;
    this.onDisconnect = null;
    this._liteNet2Sockets = new Map();
    this._liteNet2HeartbeatMs = 10000;
    this._liteNet2ConnectTimeoutMs = 3500;
    this._liteNet2ReconnectDelayMs = 2000;
    this._telemetryByIp = new Map();
  }

  _bumpTelemetry(ip, updater) {
    if (!ip) return;
    const prev = this._telemetryByIp.get(ip) || {
      reconnectCount: 0,
      queuedReleasesCount: 0,
      lastConnectedAt: 0,
    };
    const next = typeof updater === 'function' ? updater(prev) : { ...prev, ...updater };
    this._telemetryByIp.set(ip, next);
  }

  getTurnstileTelemetry(ip, port = 7878) {
    const cleanIp = String(ip || '').trim();
    const numPort = Number(port || 7878);
    const status = this.getTurnstileStatus({ ip: cleanIp, port: numPort, enabled: true });
    const serial = this._ipToSerial.get(cleanIp);
    const wsClient = serial ? this._wsClients.get(serial) : null;
    const wsConnected = Boolean(wsClient?.socket && !wsClient.socket.destroyed && wsClient.socket.writable);
    const tcpEntry = this._liteNet2Sockets.get(this._getLiteNet2Key(cleanIp, numPort));
    const tcpConnected = Boolean(tcpEntry?.connected && tcpEntry?.socket && !tcpEntry.socket.destroyed);
    const releaseState = this._liteNet3Releases.get(cleanIp);
    const telemetry = this._telemetryByIp.get(cleanIp) || {
      reconnectCount: 0,
      queuedReleasesCount: 0,
      lastConnectedAt: 0,
      lastDisconnectReason: null,
      lastDisconnectAt: null,
    };
    const isLiteNet3 = Boolean(serial || wsConnected || this._liteNet3State.has(cleanIp));
    return {
      protocol: isLiteNet3 ? 'litenet3-ws' : 'litenet2-tcp',
      connected: isLiteNet3 ? wsConnected : (tcpConnected || (!status.lastError && status.lastSuccessAt > 0)),
      socketActive: isLiteNet3 ? wsConnected : tcpConnected,
      lastSuccessAt: status.lastSuccessAt || 0,
      lastError: status.lastError || null,
      reconnectCount: Number(telemetry.reconnectCount || 0),
      queuedReleasesCount: Number(telemetry.queuedReleasesCount || 0),
      queueDepth: Number(releaseState?.queue?.length || 0) + (releaseState?.busy ? 1 : 0),
      lastConnectedAt: Number(telemetry.lastConnectedAt || 0),
      lastDisconnectReason: telemetry.lastDisconnectReason || null,
      lastDisconnectAt: telemetry.lastDisconnectAt || null,
    };
  }

  getDisconnectHistory(ip = null, limit = 30) {
    const cleanIp = ip ? String(ip).trim() : '';
    const filtered = cleanIp
      ? this._disconnectHistory.filter((item) => item.ip === cleanIp)
      : this._disconnectHistory;
    return filtered.slice(-Math.max(1, Number(limit) || 30)).reverse();
  }

  getConfig(override = null) {
    const s = this.getSettings();
    return {
      ip: override?.ip || s.toletus_ip || '192.168.100.242',
      port: Number(override?.port || s.toletus_port || 7878),
      enabled: override?.enabled ?? (s.toletus_enabled !== 'false'),
      mockMode: s.controlid_mock_mode === 'true',
    };
  }

  buildBinaryPacket(commandId, payloadBuffer = null) {
    const buf = Buffer.alloc(20, 0x00);
    buf[0] = 0x53;
    buf.writeUInt16LE(commandId, 1);
    if (payloadBuffer) {
      Buffer.from(payloadBuffer).copy(buf, 3, 0, Math.min(16, payloadBuffer.length));
    }
    buf[19] = 0xc3;
    return buf;
  }

  /**
   * Monta o pacote binario de 20 bytes no padrao Toletus LiteNet2.
   */
  buildPacket(commandId, message = '') {
    const buf = Buffer.alloc(20, 0x00);
    buf[0] = 0x53; // Prefixo fixo (83)
    buf.writeUInt16LE(commandId, 1);

    const cleanMsg = String(message || '')
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[^\x20-\x7E]/g, '')
      .toUpperCase()
      .slice(0, 16);
    buf.write(cleanMsg, 3, 'ascii');

    buf[19] = 0xc3; // Sufixo fixo (195)
    return buf;
  }

  _markSuccess(ip, port) {
    const now = Date.now();
    this.lastSuccessAt = now;
    this.lastError = null;
    if (ip) {
      const key = `${ip}:${Number(port || 7878)}`;
      this._statusByKey.set(key, { lastSuccessAt: now, lastError: null });
    }
  }

  _markError(ip, port, message) {
    const msg = String(message || 'Erro TCP Toletus');
    this.lastError = msg;
    if (ip) {
      const key = `${ip}:${Number(port || 7878)}`;
      const prev = this._statusByKey.get(key) || { lastSuccessAt: 0, lastError: null };
      this._statusByKey.set(key, { lastSuccessAt: prev.lastSuccessAt, lastError: msg });
    }
  }

  getTurnstileStatus(override = null) {
    const cfg = this.getConfig(override);
    const key = `${cfg.ip}:${cfg.port}`;
    return this._statusByKey.get(key) || { lastSuccessAt: 0, lastError: null };
  }

  async _enqueue(key, fn) {
    const prev = this._queues.get(key) || Promise.resolve();
    const next = prev.then(fn, fn);
    const tail = next.catch(() => {});
    this._queues.set(key, tail);
    try {
      return await next;
    } finally {
      if (this._queues.get(key) === tail) {
        this._queues.delete(key);
      }
    }
  }

  async sendPacket(packet, override = null) {
    const cfg = this.getConfig(override);
    const key = `${cfg.ip}:${cfg.port}`;
    return this._enqueue(key, () => this._sendPacketWithRetry(packet, override));
  }

  _isTransientTcpError(err) {
    if (!err) return false;
    if (err.code && TRANSIENT_TCP_CODES.has(err.code)) return true;
    const msg = String(err.message || '');
    return /ECONNRESET|ETIMEDOUT|ECONNABORTED|EPIPE|Timeout ao conectar/i.test(msg);
  }

  async _sendPacketWithRetry(packet, override = null) {
    try {
      return await this._sendPacketOnce(packet, override);
    } catch (err) {
      if (!this._isTransientTcpError(err)) {
        throw err;
      }
      await new Promise((r) => setTimeout(r, 50));
      return this._sendPacketOnce(packet, override);
    }
  }

  _ensureWsServer() {
    if (this._wsPort && this._wsServer?.listening) return Promise.resolve(this._wsPort);
    if (this._wsStartPromise) return this._wsStartPromise;

    this._wsStartPromise = new Promise((resolve, reject) => {
      const server = http.createServer((_req, res) => {
        res.writeHead(426);
        res.end('Upgrade Required');
      });

      server.on('upgrade', (req, socket) => {
        const wsKey = req.headers['sec-websocket-key'];
        const serial = String(req.headers['serial'] || '').trim();
        if (!wsKey || !serial) {
          socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
          socket.destroy();
          return;
        }
        const accept = crypto.createHash('sha1').update(`${wsKey}${LITENET3_WS_GUID}`).digest('base64');
        socket.write(
          'HTTP/1.1 101 Switching Protocols\r\n'
          + 'Upgrade: websocket\r\n'
          + 'Connection: Upgrade\r\n'
          + `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
        );

        // Nao ativar keepalive TCP no socket LiteNet3: sondas TCP vazias podem ser descartadas
        // pelo firmware embarcado; usamos apenas Ping/Pong WebSocket (0x9/0xA) com tolerancia.
        try { socket.setNoDelay(true); } catch {}
        try { socket.setKeepAlive(false); } catch {}

        const remoteIp = String(socket.remoteAddress || '').replace(/^::ffff:/, '');
        const remotePort = Number(socket.remotePort || 0);
        const connectedAt = Date.now();
        let disconnectReason = 'close';
        let awaitingPong = false;
        let missedPongs = 0;
        let pongTimer = null;
        const clearPongTimer = () => {
          if (pongTimer) {
            clearTimeout(pongTimer);
            pongTimer = null;
          }
        };

        const old = this._wsClients.get(serial);
        if (old && old.socket !== socket) {
          old.markReplaced?.();
          try { old.socket.destroy(); } catch {}
        }

        if (process.env.NODE_ENV !== 'test') {
          console.log(`[LITENET3 WS] Conectada: serial=${serial} ip=${remoteIp}:${remotePort}`);
        }

        const pingIntervalMs = Math.max(50, Number(this._wsPingIntervalMs || 20000));
        const pongTimeoutMs = Math.max(50, Number(this._wsPongTimeoutMs || 15000));
        const maxMissedPongs = Math.max(1, Number(this._wsMaxMissedPongs || 2));
        const failPongTimeout = () => {
          disconnectReason = 'pong_timeout';
          clearPongTimer();
          if (process.env.NODE_ENV !== 'test') {
            console.warn(`[LITENET3 WS] Pong timeout (${missedPongs}x): serial=${serial} ip=${remoteIp}:${remotePort}`);
          }
          if (remoteIp) {
            this._markError(remoteIp, this._ipToPort.get(remoteIp) || 7878, `Pong timeout LiteNet3 (${remoteIp})`);
          }
          try { socket.destroy(); } catch {}
        };
        const keepAlive = setInterval(() => {
          if (socket.destroyed || !socket.writable) return;
          if (awaitingPong) {
            missedPongs += 1;
            clearPongTimer();
            if (missedPongs >= maxMissedPongs) {
              failPongTimeout();
              return;
            }
            awaitingPong = false;
          }
          awaitingPong = true;
          clearPongTimer();
          pongTimer = setTimeout(() => {
            pongTimer = null;
            if (!awaitingPong || socket.destroyed) return;
            missedPongs += 1;
            awaitingPong = false;
            if (missedPongs >= maxMissedPongs) {
              failPongTimeout();
            }
          }, pongTimeoutMs);
          pongTimer.unref?.();
          try {
            socket.write(encodeWsFrame(0x9, Buffer.alloc(0)));
          } catch {
            clearPongTimer();
            awaitingPong = false;
          }
        }, pingIntervalMs);
        keepAlive.unref?.();

        const client = {
          socket,
          serial,
          ip: remoteIp,
          port: remotePort,
          connectedAt,
          keepAlive,
          markReplaced: () => {
            disconnectReason = 'replaced';
          },
        };
        this._wsClients.set(serial, client);
        if (remoteIp) {
          this._ipToSerial.set(remoteIp, serial);
          this._markSuccess(remoteIp, this._ipToPort.get(remoteIp) || 7878);
          this._bumpTelemetry(remoteIp, (t) => ({
            ...t,
            reconnectCount: t.lastConnectedAt ? t.reconnectCount + 1 : t.reconnectCount,
            lastConnectedAt: connectedAt,
          }));
        }

        // Restaura configuracao de fluxo/tempo/visor de forma espacada apos reconexao LiteNet3
        if (remoteIp && this._liteNet3State.has(remoteIp)) {
          const saved = this._liteNet3State.get(remoteIp);
          const payloads = [saved.releaseTime, saved.flow, saved.display].filter(Boolean);
          payloads.forEach((payloadObj, idx) => {
            const restoreTimer = setTimeout(() => {
              if (this._wsClients.get(serial) !== client || socket.destroyed || !socket.writable) return;
              try {
                socket.write(encodeWsFrame(0x1, Buffer.from(JSON.stringify(payloadObj), 'utf8')));
              } catch {}
            }, 250 + idx * 150);
            restoreTimer.unref?.();
          });
        }

        // Drena liberacoes que ficaram na fila caso tenha havido microqueda durante o uso
        if (remoteIp && this._liteNet3Releases.get(remoteIp)?.queue?.length) {
          const drainTimer = setTimeout(() => {
            if (this._wsClients.get(serial) !== client || socket.destroyed || !socket.writable) return;
            const st = this._liteNet3Releases.get(remoteIp);
            if (st && !st.busy && st.queue.length > 0) {
              this._drainNextLiteNet3Release(remoteIp);
            }
          }, 600);
          drainTimer.unref?.();
        }

        const waiters = this._wsWaiters.get(serial);
        if (waiters) {
          this._wsWaiters.delete(serial);
          waiters.forEach((fn) => fn(client));
        }

        let rxBuf = Buffer.alloc(0);
        socket.on('data', (chunk) => {
          awaitingPong = false;
          missedPongs = 0;
          clearPongTimer();
          if (remoteIp) {
            this._markSuccess(remoteIp, this._ipToPort.get(remoteIp) || 7878);
          }
          rxBuf = Buffer.concat([rxBuf, chunk]);
          while (rxBuf.length >= 2) {
            const opcode = rxBuf[0] & 0x0f;
            const masked = (rxBuf[1] & 0x80) !== 0;
            let len = rxBuf[1] & 0x7f;
            let off = 2;
            if (len === 126) {
              if (rxBuf.length < 4) break;
              len = rxBuf.readUInt16BE(2);
              off = 4;
            } else if (len === 127) {
              if (rxBuf.length < 10) break;
              len = Number(rxBuf.readBigUInt64BE(2));
              off = 10;
            }
            const total = off + (masked ? 4 : 0) + len;
            if (rxBuf.length < total) break;
            let payload = rxBuf.subarray(off + (masked ? 4 : 0), total);
            if (masked) {
              const mask = rxBuf.subarray(off, off + 4);
              payload = Buffer.from(payload.map((b, j) => b ^ mask[j % 4]));
            }
            rxBuf = rxBuf.subarray(total);
            if (opcode === 0x9) {
              try { socket.write(encodeWsFrame(0xa, payload)); } catch {}
            } else if (opcode === 0xa) {
              awaitingPong = false;
              clearPongTimer();
            } else if (opcode === 0x8) {
              disconnectReason = 'remote_close';
              try { socket.write(encodeWsFrame(0x8, Buffer.alloc(0))); } catch {}
              socket.destroy();
              break;
            } else if (opcode === 0x1) {
              this._handleLiteNet3Message(remoteIp, serial, payload.toString('utf8'));
            }
          }
        });

        let cleaned = false;
        const cleanup = (evReason = 'close') => {
          if (cleaned) return;
          cleaned = true;
          clearInterval(keepAlive);
          clearPongTimer();
          const finalReason = disconnectReason === 'close' ? evReason : disconnectReason;
          const uptimeSec = Number(((Date.now() - connectedAt) / 1000).toFixed(1));
          const targetIp = remoteIp || this._findIpBySerial(serial);
          const event = {
            at: new Date().toISOString(),
            ip: targetIp || null,
            port: remotePort || null,
            serial,
            uptimeSec,
            reason: finalReason === 'replaced' ? 'replaced_half_open' : finalReason,
          };
          this._disconnectHistory.push(event);
          if (this._disconnectHistory.length > this._maxDisconnectHistory) {
            this._disconnectHistory.shift();
          }
          if (targetIp) {
            this._bumpTelemetry(targetIp, (t) => ({
              ...t,
              lastDisconnectReason: event.reason,
              lastDisconnectAt: event.at,
            }));
          }
          try { this.onDisconnect?.(event); } catch {}
          if (process.env.NODE_ENV !== 'test') {
            console.log(`[LITENET3 WS] Desconectada: serial=${serial} ip=${remoteIp}:${remotePort} uptime=${uptimeSec.toFixed(1)}s reason=${finalReason}`);
          }
          if (this._wsClients.get(serial) === client) {
            this._wsClients.delete(serial);
            if (targetIp) this._pauseLiteNet3ReleaseOnDisconnect(targetIp);
            if (remoteIp && this._wsServer?.listening) {
              const reconnectDelayMs = Math.max(50, Number(this._wsReconnectDelayMs || 500));
              const t = setTimeout(() => {
                if (!this._wsClients.has(serial) && this._wsServer?.listening) {
                  const reconnectPort = this._ipToPort.get(remoteIp) || this.getConfig({ ip: remoteIp }).port || 7878;
                  this._ensureLiteNet3Connected(remoteIp, reconnectPort).catch(() => {});
                }
              }, reconnectDelayMs);
              t.unref?.();
            }
          }
        };
        socket.on('close', () => cleanup('close'));
        socket.on('error', (err) => cleanup(err?.code ? `error:${err.code}` : 'error'));
      });

      const tryListen = (port) => {
        server.once('error', (err) => {
          if (err.code === 'EADDRINUSE' && port !== 0) {
            tryListen(0);
          } else {
            this._wsStartPromise = null;
            reject(err);
          }
        });
        server.listen(port, '0.0.0.0', () => {
          this._wsServer = server;
          this._wsPort = server.address().port;
          this._wsStartPromise = null;
          resolve(this._wsPort);
        });
      };
      tryListen(7880);
    });

    return this._wsStartPromise;
  }

  _discoverLiteNet3(ip, port = 7878) {
    return new Promise((resolve, reject) => {
      const sock = dgram.createSocket('udp4');
      let settled = false;
      const done = (err, data = null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try { sock.close(); } catch {}
        if (err) reject(err);
        else resolve(data);
      };
      const timer = setTimeout(() => done(new Error(`Timeout discovery LiteNet3 (${ip}:${port}).`)), 1500);
      sock.on('error', (err) => done(err));
      sock.on('message', (msg) => {
        try {
          const parsed = JSON.parse(msg.toString('utf8'));
          if (parsed?.data?.serial) {
            return done(null, parsed.data);
          }
        } catch {}
      });
      const payload = Buffer.from(JSON.stringify({ fetch: 'discovery' }), 'utf8');
      sock.send(payload, port, ip, (err) => {
        if (err) done(err);
      });
    });
  }

  async _ensureLiteNet3Connected(ip, port = 7878) {
    if (ip) this._ipToPort.set(ip, Number(port) || 7878);
    const existingSerial = this._ipToSerial.get(ip);
    if (existingSerial) {
      const existingClient = this._wsClients.get(existingSerial);
      if (existingClient && !existingClient.socket.destroyed && existingClient.socket.writable) {
        return existingClient;
      }
    }

    if (this._wsConnectPromises.has(ip)) {
      return this._wsConnectPromises.get(ip);
    }

    const connectPromise = (async () => {
      const wsPort = await this._ensureWsServer();
      const info = await this._discoverLiteNet3(ip, port);
      const serial = String(info.serial);
      this._ipToSerial.set(ip, serial);

      const existingClient = this._wsClients.get(serial);
      if (existingClient && !existingClient.socket.destroyed && existingClient.socket.writable) {
        return existingClient;
      }

      const localIp = findLocalIpForTarget(ip);
      const wsUri = `ws://${localIp}:${wsPort}`;

      await new Promise((resolve, reject) => {
        const sock = dgram.createSocket('udp4');
        let settled = false;
        const finish = (err = null) => {
          if (settled) return;
          settled = true;
          try { sock.close(); } catch {}
          if (err) reject(err);
          else resolve();
        };
        sock.on('error', (err) => finish(err));
        const payload = Buffer.from(JSON.stringify({ update: 'server', data: { serial, uri: wsUri } }), 'utf8');
        sock.send(payload, port, ip, (err) => finish(err));
      });

      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          const list = this._wsWaiters.get(serial) || [];
          this._wsWaiters.set(serial, list.filter((fn) => fn !== onConnect));
          reject(new Error(`Catraca LiteNet3 (${ip}) nao conectou ao WebSocket ${wsUri}.`));
        }, 10000);

        const onConnect = (client) => {
          clearTimeout(timer);
          resolve(client);
        };

        const list = this._wsWaiters.get(serial) || [];
        list.push(onConnect);
        this._wsWaiters.set(serial, list);
      });
    })();

    this._wsConnectPromises.set(ip, connectPromise);
    try {
      return await connectPromise;
    } finally {
      if (this._wsConnectPromises.get(ip) === connectPromise) {
        this._wsConnectPromises.delete(ip);
      }
    }
  }

  _rememberLiteNet3State(ip, payloadObj) {
    if (!ip || !payloadObj) return;
    const prev = this._liteNet3State.get(ip) || {};
    if (payloadObj.update === 'display') prev.display = payloadObj;
    else if (payloadObj.update === 'flow') prev.flow = payloadObj;
    else if (payloadObj.update === 'litenet3' && payloadObj.data?.releaseTime) prev.releaseTime = payloadObj;
    else return;
    this._liteNet3State.set(ip, prev);
  }

  _findIpBySerial(serial) {
    if (!serial) return null;
    for (const [ip, mapped] of this._ipToSerial.entries()) {
      if (mapped === serial) return ip;
    }
    return null;
  }

  _getLiteNet3ReleaseState(ip) {
    let st = this._liteNet3Releases.get(ip);
    if (!st) {
      st = { busy: false, active: null, fallbackTimer: null, settleTimer: null, queue: [] };
      this._liteNet3Releases.set(ip, st);
    }
    return st;
  }

  _pauseLiteNet3ReleaseOnDisconnect(ip) {
    const st = this._liteNet3Releases.get(ip);
    if (!st) return;
    if (st.fallbackTimer) { clearTimeout(st.fallbackTimer); st.fallbackTimer = null; }
    if (st.settleTimer) { clearTimeout(st.settleTimer); st.settleTimer = null; }
    st.busy = false;
    st.active = null;
    // Preserva itens pendentes na fila durante microqueda dentro do TTL
    const ttl = Math.max(1000, Number(this._liteNet3QueueTtlMs || 15000));
    const now = Date.now();
    st.queue = (st.queue || []).filter((item) => now - item.enqueuedAt <= ttl);
  }

  _clearLiteNet3ReleaseState(ip) {
    const st = this._liteNet3Releases.get(ip);
    if (!st) return;
    if (st.fallbackTimer) { clearTimeout(st.fallbackTimer); st.fallbackTimer = null; }
    if (st.settleTimer) { clearTimeout(st.settleTimer); st.settleTimer = null; }
    st.busy = false;
    st.active = null;
    st.queue = [];
  }

  _getLiteNet3FallbackMs(ip) {
    const configured = Number(this._liteNet3State.get(ip)?.releaseTime?.data?.releaseTime || 0);
    const baseMs = configured >= 1000 && configured <= 10000 ? configured : 5000;
    return baseMs + Math.max(50, Number(this._liteNet3FallbackMarginMs || 500));
  }

  _armLiteNet3FallbackTimer(ip, st) {
    if (st.fallbackTimer) {
      clearTimeout(st.fallbackTimer);
      st.fallbackTimer = null;
    }
    const ms = this._getLiteNet3FallbackMs(ip);
    st.fallbackTimer = setTimeout(() => {
      st.fallbackTimer = null;
      this._onLiteNet3ReleaseFinished(ip, 'fallback_timeout');
    }, ms);
    st.fallbackTimer.unref?.();
  }

  _handleLiteNet3Message(remoteIp, serial, rawText) {
    let msg;
    try {
      msg = JSON.parse(rawText);
    } catch {
      return;
    }
    if (!msg || typeof msg !== 'object') return;
    const targetIp = this._findIpBySerial(serial) || remoteIp;
    if (!targetIp) return;

    if (typeof this.onLiteNet3Message === 'function') {
      try {
        this.onLiteNet3Message({
          at: new Date().toISOString(),
          serial: serial || '-',
          ip: targetIp,
          message: msg,
          raw: rawText,
        });
      } catch {
        // Logger must never break message handling.
      }
    }

    const notif = String(msg.notification || '').trim().toLowerCase();
    if (notif === 'passage' || notif === 'timeout') {
      this._onLiteNet3ReleaseFinished(targetIp, notif);
      return;
    }

    const action = String(msg.action || '').trim().toLowerCase();
    if (action === 'litenet3') {
      const result = String(msg.data?.result || '').trim().toLowerCase();
      if (result && result !== 'ok' && result !== 'success') {
        this._onLiteNet3ReleaseRejected(targetIp);
      }
    }
  }

  _onLiteNet3ReleaseRejected(ip) {
    const st = this._liteNet3Releases.get(ip);
    if (!st || !st.active) return;
    if (st.active.retries >= 1) {
      this._onLiteNet3ReleaseFinished(ip, 'rejected');
      return;
    }
    const retryItem = { ...st.active, retries: st.active.retries + 1, enqueuedAt: Date.now() };
    st.active = null;
    st.queue.unshift(retryItem);
    if (st.fallbackTimer) { clearTimeout(st.fallbackTimer); st.fallbackTimer = null; }
    if (st.settleTimer) { clearTimeout(st.settleTimer); st.settleTimer = null; }
    st.settleTimer = setTimeout(() => {
      st.settleTimer = null;
      this._drainNextLiteNet3Release(ip);
    }, Math.max(250, Number(this._liteNet3SettleMs || 180) * 2));
    st.settleTimer.unref?.();
  }

  _onLiteNet3ReleaseFinished(ip, reason = 'passage') {
    const st = this._liteNet3Releases.get(ip);
    if (!st || !st.busy) return;
    if (st.fallbackTimer) { clearTimeout(st.fallbackTimer); st.fallbackTimer = null; }
    if (st.settleTimer) { clearTimeout(st.settleTimer); st.settleTimer = null; }
    st.active = null;
    const delayMs = reason === 'fallback_timeout' ? 0 : Math.max(0, Number(this._liteNet3SettleMs ?? 180));
    if (delayMs <= 0) {
      this._drainNextLiteNet3Release(ip);
      return;
    }
    st.settleTimer = setTimeout(() => {
      st.settleTimer = null;
      this._drainNextLiteNet3Release(ip);
    }, delayMs);
    st.settleTimer.unref?.();
  }

  _drainNextLiteNet3Release(ip) {
    const st = this._liteNet3Releases.get(ip);
    if (!st) return;
    const now = Date.now();
    const ttl = Math.max(1000, Number(this._liteNet3QueueTtlMs || 15000));
    while (st.queue.length > 0 && now - st.queue[0].enqueuedAt > ttl) {
      st.queue.shift();
    }
    if (st.queue.length === 0) {
      st.busy = false;
      st.active = null;
      return;
    }
    const next = st.queue.shift();
    st.busy = true;
    st.active = { ...next, sentAt: now };
    this._bumpTelemetry(ip, (t) => ({
      ...t,
      queuedReleasesCount: t.queuedReleasesCount + 1,
    }));
    this._armLiteNet3FallbackTimer(ip, st);
    this._sendLiteNet3Json(ip, next.port, next.payloadObj).catch(() => {
      this._onLiteNet3ReleaseFinished(ip, 'send_error');
    });
  }

  async _queueLiteNet3Release(ip, port, payloadObj, meta = {}) {
    const client = await this._ensureLiteNet3Connected(ip, port);
    const st = this._getLiteNet3ReleaseState(ip);
    const now = Date.now();
    const memberId = meta.memberId != null && Number.isFinite(Number(meta.memberId)) ? Number(meta.memberId) : null;
    const direction = String(meta.direction || payloadObj?.data?.release || '');

    const isManual = memberId == null || Boolean(meta.immediate);

    if (!st.busy || isManual) {
      if (st.fallbackTimer) { clearTimeout(st.fallbackTimer); st.fallbackTimer = null; }
      if (st.settleTimer) { clearTimeout(st.settleTimer); st.settleTimer = null; }
      st.busy = true;
      st.active = { payloadObj, port, memberId, direction, sentAt: now, retries: 0 };
      this._armLiteNet3FallbackTimer(ip, st);
      try {
        const res = await this._sendLiteNet3Json(ip, port, payloadObj);
        return { ...res, queued: false };
      } catch (err) {
        if (st.fallbackTimer) { clearTimeout(st.fallbackTimer); st.fallbackTimer = null; }
        st.busy = false;
        st.active = null;
        throw err;
      }
    }

    if (memberId != null) {
      if (
        st.active
        && st.active.memberId === memberId
        && st.active.direction === direction
        && (now - st.active.sentAt) < this._liteNet3DedupMs
      ) {
        return { ok: true, mock: false, protocol: 'litenet3-ws', serial: client.serial, ip, port, queued: false, deduplicated: true };
      }
      if (st.queue.some((q) => q.memberId === memberId && q.direction === direction)) {
        return { ok: true, mock: false, protocol: 'litenet3-ws', serial: client.serial, ip, port, queued: true, deduplicated: true };
      }
    }

    const ttl = Math.max(1000, Number(this._liteNet3QueueTtlMs || 15000));
    st.queue = st.queue.filter((item) => now - item.enqueuedAt <= ttl);
    if (st.queue.length >= this._liteNet3QueueMax) {
      st.queue.shift();
    }
    st.queue.push({ payloadObj, port, memberId, direction, enqueuedAt: now, retries: 0 });
    return {
      ok: true,
      mock: false,
      protocol: 'litenet3-ws',
      serial: client.serial,
      ip,
      port,
      queued: true,
      queueLength: st.queue.length,
    };
  }

  async _sendLiteNet3Json(ip, port, payloadObj, retry = true) {
    const key = `${ip}:${Number(port || 7878)}`;
    return this._enqueue(key, () => this._sendLiteNet3JsonNow(ip, port, payloadObj, retry));
  }

  async _sendLiteNet3JsonNow(ip, port, payloadObj, retry = true) {
    this._rememberLiteNet3State(ip, payloadObj);
    let client;
    try {
      client = await this._ensureLiteNet3Connected(ip, port);
    } catch (err) {
      this._markError(ip, port, err?.message || 'Erro ao conectar LiteNet3');
      throw err;
    }
    const frame = encodeWsFrame(0x1, Buffer.from(JSON.stringify(payloadObj), 'utf8'));
    try {
      await new Promise((resolve, reject) => {
        client.socket.write(frame, (err) => (err ? reject(err) : resolve()));
      });
    } catch (err) {
      try { client.socket.destroy(); } catch {}
      if (this._wsClients.get(client.serial) === client) {
        this._wsClients.delete(client.serial);
      }
      if (retry) {
        return this._sendLiteNet3JsonNow(ip, port, payloadObj, false);
      }
      this._markError(ip, port, err?.message || 'Erro WebSocket LiteNet3');
      throw err;
    }
    this._markSuccess(ip, port);
    return { ok: true, mock: false, protocol: 'litenet3-ws', serial: client.serial, ip, port };
  }

  _getLiteNet2Key(ip, port) {
    return `${ip}:${Number(port || 7878)}`;
  }

  _clearLiteNet2Entry(key, entry, { closeSocket = true } = {}) {
    if (!entry) return;
    if (entry.heartbeatTimer) {
      clearInterval(entry.heartbeatTimer);
      entry.heartbeatTimer = null;
    }
    if (entry.reconnectTimer) {
      clearTimeout(entry.reconnectTimer);
      entry.reconnectTimer = null;
    }
    if (entry.pendingCommand) {
      const pending = entry.pendingCommand;
      entry.pendingCommand = null;
      try { pending.cleanup(); } catch {}
    }
    if (closeSocket && entry.socket && !entry.socket.destroyed) {
      try { entry.socket.end(); } catch {}
      const s = entry.socket;
      const forceTimer = setTimeout(() => {
        try { if (!s.destroyed) s.destroy(); } catch {}
      }, 200);
      forceTimer.unref?.();
    }
    if (this._liteNet2Sockets.get(key) === entry) {
      this._liteNet2Sockets.delete(key);
    }
  }

  _scheduleLiteNet2Reconnect(ip, port) {
    const key = this._getLiteNet2Key(ip, port);
    const current = this._liteNet2Sockets.get(key);
    if (current?.closing || current?.reconnectTimer) return;
    const delayMs = Math.max(100, Number(this._liteNet2ReconnectDelayMs || 2000));
    const t = setTimeout(() => {
      const cur = this._liteNet2Sockets.get(key);
      if (cur?.closing) return;
      if (cur?.socket && !cur.socket.destroyed && cur.socket.writable) return;
      this._ensureLiteNet2Connected(ip, port).catch(() => {});
    }, delayMs);
    t.unref?.();
    if (current) current.reconnectTimer = t;
  }

  _ensureLiteNet2Connected(ip, port = 7878) {
    const numPort = Number(port || 7878);
    const key = this._getLiteNet2Key(ip, numPort);
    const existing = this._liteNet2Sockets.get(key);
    if (existing?.closing) existing.closing = false;
    if (existing?.socket && existing.connected && !existing.socket.destroyed && existing.socket.writable) {
      return Promise.resolve(existing);
    }
    if (existing?.connectingPromise) {
      return existing.connectingPromise;
    }

    const entry = existing || {
      key,
      ip,
      port: numPort,
      socket: null,
      connected: false,
      closing: false,
      rxBuf: Buffer.alloc(0),
      pendingCommand: null,
      heartbeatTimer: null,
      reconnectTimer: null,
      missedHeartbeats: 0,
      connectedAt: 0,
      connectingPromise: null,
    };
    if (entry.reconnectTimer) {
      clearTimeout(entry.reconnectTimer);
      entry.reconnectTimer = null;
    }
    this._liteNet2Sockets.set(key, entry);

    const connectTimeoutMs = Math.max(300, Number(this._liteNet2ConnectTimeoutMs || 3500));
    entry.connectingPromise = new Promise((resolve, reject) => {
      const socket = new net.Socket();
      entry.socket = socket;
      entry.connected = false;
      entry.rxBuf = Buffer.alloc(0);
      entry.missedHeartbeats = 0;

      // Oficial Toletus/litenet2-integrationpackage: NAO ativar keepalive TCP (firmware derruba
      // conexoes ociosas em ~25s por nao responder sondas TCP vazias); usar poll GetId (0x0103).
      try { socket.setNoDelay(true); } catch {}
      try { socket.setKeepAlive(false); } catch {}

      let settled = false;
      const connectTimer = setTimeout(() => {
        if (settled) return;
        settled = true;
        const err = Object.assign(new Error(`Timeout ao conectar na catraca Toletus (${ip}:${numPort}).`), { code: 'ETIMEDOUT' });
        try { socket.destroy(); } catch {}
        this._clearLiteNet2Entry(key, entry, { closeSocket: false });
        this._markError(ip, numPort, err.message);
        reject(err);
      }, connectTimeoutMs);
      connectTimer.unref?.();

      socket.once('connect', () => {
        if (settled) return;
        settled = true;
        clearTimeout(connectTimer);
        entry.connected = true;
        entry.connectedAt = Date.now();
        entry.missedHeartbeats = 0;
        this._markSuccess(ip, numPort);
        this._bumpTelemetry(ip, (t) => ({
          ...t,
          reconnectCount: t.lastConnectedAt ? t.reconnectCount + 1 : t.reconnectCount,
          lastConnectedAt: entry.connectedAt,
        }));
        if (process.env.NODE_ENV !== 'test') {
          console.log(`[LITENET2 TCP] Conectada: ${ip}:${numPort}`);
        }

        const hbMs = Math.max(20, Number(this._liteNet2HeartbeatMs || 10000));
        entry.heartbeatTimer = setInterval(() => {
          if (entry.closing || !entry.connected || socket.destroyed || !socket.writable) return;
          if (entry.pendingCommand) return;
          if (entry.missedHeartbeats >= 2) {
            if (process.env.NODE_ENV !== 'test') {
              console.warn(`[LITENET2 TCP] Heartbeat timeout: ${ip}:${numPort}`);
            }
            this._markError(ip, numPort, `Timeout heartbeat LiteNet2 (${ip}:${numPort})`);
            try { socket.destroy(); } catch {}
            return;
          }
          entry.missedHeartbeats += 1;
          try {
            socket.write(this.buildPacket(0x0103)); // GetId heartbeat
          } catch {
            try { socket.destroy(); } catch {}
          }
        }, hbMs);
        entry.heartbeatTimer.unref?.();
        resolve(entry);
      });

      socket.on('data', (chunk) => {
        entry.missedHeartbeats = 0;
        this._markSuccess(ip, numPort);
        entry.rxBuf = Buffer.concat([entry.rxBuf, chunk]);
        while (entry.rxBuf.length > 0) {
          const startIdx = entry.rxBuf.indexOf(0x53);
          if (startIdx < 0) {
            entry.rxBuf = Buffer.alloc(0);
            break;
          }
          if (startIdx > 0) {
            entry.rxBuf = entry.rxBuf.subarray(startIdx);
          }
          if (entry.rxBuf.length < 20) break;
          if (entry.rxBuf[19] !== 0xc3) {
            entry.rxBuf = entry.rxBuf.subarray(1);
            continue;
          }
          const pkt = Buffer.from(entry.rxBuf.subarray(0, 20));
          entry.rxBuf = entry.rxBuf.subarray(20);
          const cmd = pkt.readUInt16LE(1);
          // Ignora notificacoes assincronas (0x0301..0x0307) para nao resolver comando em voo prematuramente
          if (entry.pendingCommand && (cmd < 0x0301 || cmd > 0x0307)) {
            entry.pendingCommand.onFrame(pkt);
          }
        }
      });

      socket.on('error', (err) => {
        const wrapped = Object.assign(new Error(`Erro TCP Toletus (${ip}:${numPort}): ${err.message}`), { code: err.code });
        if (!settled) {
          settled = true;
          clearTimeout(connectTimer);
          try { socket.destroy(); } catch {}
          this._clearLiteNet2Entry(key, entry, { closeSocket: false });
          this._markError(ip, numPort, wrapped.message);
          reject(wrapped);
          return;
        }
        if (entry.pendingCommand) {
          entry.pendingCommand.onError(wrapped);
        }
        this._markError(ip, numPort, wrapped.message);
      });

      socket.on('close', (hadErr) => {
        clearTimeout(connectTimer);
        if (!settled) {
          settled = true;
          this._clearLiteNet2Entry(key, entry, { closeSocket: false });
          reject(new Error(`Conexao TCP Toletus encerrada (${ip}:${numPort}).`));
          return;
        }
        const wasConnected = entry.connected;
        const uptimeSec = entry.connectedAt ? ((Date.now() - entry.connectedAt) / 1000).toFixed(1) : '0.0';
        entry.connected = false;
        if (entry.heartbeatTimer) {
          clearInterval(entry.heartbeatTimer);
          entry.heartbeatTimer = null;
        }
        if (entry.pendingCommand) {
          entry.pendingCommand.onError(new Error(`Conexao TCP Toletus fechada (${ip}:${numPort}).`));
        }
        if (this._liteNet2Sockets.get(key) === entry) {
          this._liteNet2Sockets.delete(key);
        }
        if (wasConnected && !entry.closing) {
          if (process.env.NODE_ENV !== 'test') {
            console.log(`[LITENET2 TCP] Desconectada: ${ip}:${numPort} uptime=${uptimeSec}s hadErr=${hadErr}`);
          }
          if (this._liteNet2ReconnectDelayMs > 0) {
            this._scheduleLiteNet2Reconnect(ip, numPort);
          }
        }
      });

      socket.connect(numPort, ip);
    });

    return entry.connectingPromise.finally(() => {
      if (entry.connectingPromise) entry.connectingPromise = null;
    });
  }

  close() {
    for (const [key, entry] of Array.from(this._liteNet2Sockets.entries())) {
      entry.closing = true;
      this._clearLiteNet2Entry(key, entry, { closeSocket: true });
    }
    for (const [ip] of Array.from(this._liteNet3Releases.entries())) {
      this._clearLiteNet3ReleaseState(ip);
    }
    for (const client of Array.from(this._wsClients.values())) {
      try { clearInterval(client.keepAlive); } catch {}
      try { client.socket.destroy(); } catch {}
    }
    this._wsClients.clear();
    try { this._wsServer?.close?.(); } catch {}
  }

  async _sendPacketOnce(packet, override = null, allowReconnect = true) {
    const cfg = this.getConfig(override);
    if (cfg.mockMode) {
      return {
        ok: true,
        mock: true,
        ip: cfg.ip,
        port: cfg.port,
        packetHex: packet.toString('hex'),
      };
    }
    if (cfg.enabled === false) {
      return {
        ok: false,
        skipped: true,
        disabled: true,
        ip: cfg.ip,
        port: cfg.port,
        message: 'Integração Toletus desativada.',
      };
    }

    const entry = await this._ensureLiteNet2Connected(cfg.ip, cfg.port);
    try {
      return await new Promise((resolve, reject) => {
        let settled = false;
        let ackTimer = null;
        const cleanup = () => {
          if (ackTimer) {
            clearTimeout(ackTimer);
            ackTimer = null;
          }
          if (entry.pendingCommand?.cleanup === cleanup) {
            entry.pendingCommand = null;
          }
        };
        const finish = (err, data = null) => {
          if (settled) return;
          settled = true;
          cleanup();
          if (err) {
            this._markError(cfg.ip, cfg.port, err.message || 'Erro TCP Toletus');
            reject(err);
          } else {
            this._markSuccess(cfg.ip, cfg.port);
            resolve(data);
          }
        };

        entry.pendingCommand = {
          cleanup,
          onFrame: (pkt) => finish(null, {
            ok: true,
            mock: false,
            persistent: true,
            ip: cfg.ip,
            port: cfg.port,
            responseHex: pkt.toString('hex'),
          }),
          onError: (err) => finish(err),
        };

        entry.socket.write(packet, (writeErr) => {
          if (writeErr) {
            try { entry.socket.destroy(); } catch {}
            return finish(writeErr);
          }
          ackTimer = setTimeout(() => {
            finish(null, {
              ok: true,
              mock: false,
              persistent: true,
              ip: cfg.ip,
              port: cfg.port,
              packetHex: packet.toString('hex'),
            });
          }, 150);
          ackTimer.unref?.();
        });
      });
    } catch (err) {
      if (allowReconnect && entry.socket && entry.socket.destroyed) {
        return this._sendPacketOnce(packet, override, false);
      }
      throw err;
    }
  }

  async testConnection(override = null) {
    const cfg = this.getConfig(override);
    if (cfg.mockMode) {
      return {
        connected: true,
        mock: true,
        message: `Modo simulado ativo para Toletus (${cfg.ip}:${cfg.port}).`,
      };
    }
    if (cfg.enabled === false) {
      return {
        connected: false,
        disabled: true,
        message: `Integração Toletus desativada (${cfg.ip}:${cfg.port}).`,
      };
    }

    if (this._ipToSerial.has(cfg.ip)) {
      const serial = this._ipToSerial.get(cfg.ip);
      const existingClient = this._wsClients.get(serial);
      if (existingClient && !existingClient.socket.destroyed && existingClient.socket.writable) {
        this._markSuccess(cfg.ip, cfg.port);
        return {
          connected: true,
          mock: false,
          protocol: 'litenet3-ws',
          serial: existingClient.serial,
          message: `Catraca Toletus LiteNet3 (${existingClient.serial}) conectada em ${cfg.ip}:${cfg.port}!`,
        };
      }
      try {
        const client = await this._ensureLiteNet3Connected(cfg.ip, cfg.port);
        this._markSuccess(cfg.ip, cfg.port);
        return {
          connected: true,
          mock: false,
          protocol: 'litenet3-ws',
          serial: client.serial,
          message: `Catraca Toletus LiteNet3 (${client.serial}) conectada em ${cfg.ip}:${cfg.port}!`,
        };
      } catch (err) {
        this._markError(cfg.ip, cfg.port, err.message);
        throw err;
      }
    }

    const key = this._getLiteNet2Key(cfg.ip, cfg.port);
    try {
      const existing = this._liteNet2Sockets.get(key);
      if (existing?.connected && existing.socket && !existing.socket.destroyed && existing.socket.writable) {
        await this.sendPacket(this.buildPacket(0x0103), override);
        return {
          connected: true,
          mock: false,
          protocol: 'litenet2-tcp',
          message: `Catraca Toletus conectada com sucesso em ${cfg.ip}:${cfg.port}!`,
        };
      }
      await this._ensureLiteNet2Connected(cfg.ip, cfg.port);
      this._markSuccess(cfg.ip, cfg.port);
      return {
        connected: true,
        mock: false,
        protocol: 'litenet2-tcp',
        message: `Catraca Toletus conectada com sucesso em ${cfg.ip}:${cfg.port}!`,
      };
    } catch (err) {
      if (err?.code === 'ECONNREFUSED' || err?.code === 'ETIMEDOUT' || /ECONNREFUSED|ETIMEDOUT|Timeout/i.test(err?.message || '')) {
        try {
          const client = await this._ensureLiteNet3Connected(cfg.ip, cfg.port);
          this._markSuccess(cfg.ip, cfg.port);
          return {
            connected: true,
            mock: false,
            protocol: 'litenet3-ws',
            serial: client.serial,
            message: `Catraca Toletus LiteNet3 (${client.serial}) conectada em ${cfg.ip}:${cfg.port}!`,
          };
        } catch {
          this._markError(cfg.ip, cfg.port, err.message);
          throw err;
        }
      }
      this._markError(cfg.ip, cfg.port, err.message);
      throw err;
    }
  }

  /** Libera entrada (0x0001) com mensagem opcional no display da catraca. */
  async releaseEntry(message = 'BEM VINDO', override = null) {
    const packet = this.buildPacket(0x0001, message);
    return this.sendPacket(packet, override);
  }

  /** Libera saida (0x0002). */
  async releaseExit(message = 'ATE LOGO', override = null) {
    const packet = this.buildPacket(0x0002, message);
    return this.sendPacket(packet, override);
  }

  async _withLiteNet3Fallback(override, tcpFn, liteNet3Fn) {
    const cfg = this.getConfig(override);
    if (cfg.mockMode || cfg.enabled === false) {
      return tcpFn();
    }
    if (this._ipToSerial.has(cfg.ip)) {
      return liteNet3Fn(cfg);
    }
    try {
      return await tcpFn();
    } catch (err) {
      if (err?.code === 'ECONNREFUSED' || err?.code === 'ETIMEDOUT' || /ECONNREFUSED|ETIMEDOUT|Timeout/i.test(err?.message || '')) {
        return liteNet3Fn(cfg);
      }
      throw err;
    }
  }

  /** Libera entrada, saida ou ambos os lados. */
  async releaseDirection(direction = 'entry', message = 'BEM VINDO(A)', override = null) {
    const isExitDisplay = direction === 'exit' || String(override?.defaultDirection || '').trim().toLowerCase() === 'exit';
    const defaultMsg = isExitDisplay ? 'ATE LOGO' : 'BEM VINDO(A)';
    const effectiveMsg = !message || message === 'LIBERADO' || message === 'BEM VINDO' ? defaultMsg : message;
    const invertLiteNet3 = String(override?.defaultDirection || '').trim().toLowerCase() === 'exit';
    const releaseType = direction === 'both'
      ? 'Both'
      : invertLiteNet3
        ? (direction === 'exit' ? 'In' : 'Out')
        : (direction === 'exit' ? 'Out' : 'In');
    return this._withLiteNet3Fallback(
      override,
      async () => {
        if (direction === 'exit') return this.releaseExit(effectiveMsg, override);
        if (direction === 'both') {
          const entry = await this.releaseEntry(effectiveMsg, override);
          const exit = await this.releaseExit(effectiveMsg, override);
          return { ok: true, direction: 'both', entry, exit };
        }
        return this.releaseEntry(effectiveMsg, override);
      },
      (cfg) => this._queueLiteNet3Release(cfg.ip, cfg.port, {
        action: 'litenet3',
        data: {
          release: releaseType,
          topRow: isExitDisplay ? '    ATE LOGO    ' : '    OXIGENIO    ',
          bottomRow: effectiveMsg === 'BEM VINDO(A)'
            ? '  BEM VINDO(A)  '
            : effectiveMsg === 'ATE LOGO'
              ? '    ATE LOGO    '
              : String(effectiveMsg).slice(0, 16),
        },
      }, { memberId: override?.memberId ?? null, direction }),
    );
  }

  /** Configura a mensagem padrao do visor em espera (LiteNet3). */
  async setDisplayMessage(topRow = '    OXIGENIO    ', bottomRow = '  BEM VINDO(A)  ', override = null) {
    return this._withLiteNet3Fallback(
      override,
      async () => ({ ok: true, skipped: true }),
      (cfg) => this._sendLiteNet3Json(cfg.ip, cfg.port, {
        update: 'display',
        data: {
          topRow: String(topRow || '    OXIGENIO    ').slice(0, 16),
          bottomRow: String(bottomRow || '  BEM VINDO(A)  ').slice(0, 16),
          mode: 'message',
        },
      }),
    );
  }

  /** Configura o tempo de liberacao (0x020A em ms na LiteNet2; 1000..5000ms na LiteNet3). */
  async setReleaseDuration(seconds = 5, override = null) {
    const ms = Math.max(1000, Math.min(60000, Math.round(Number(seconds || 5) * 1000)));
    const liteNet3Ms = Math.max(1000, Math.min(5000, ms));
    return this._withLiteNet3Fallback(
      override,
      () => {
        const payload = Buffer.alloc(16, 0x00);
        payload.writeUInt32LE(ms, 0);
        return this.sendPacket(this.buildBinaryPacket(0x020a, payload), override);
      },
      (cfg) => this._sendLiteNet3Json(cfg.ip, cfg.port, {
        update: 'litenet3',
        data: { releaseTime: liteNet3Ms },
      }),
    );
  }

  /** Configura o controle de fluxo / lado liberado e pictogramas laterais (X e seta). */
  async setFlowControl(freeSide = 'none', override = null) {
    return this._withLiteNet3Fallback(
      override,
      async () => {
        const legacyModes = { both: 0, exit: 1, entry: 2, none: 3 };
        const defaultDir = String(override?.defaultDirection || '').trim().toLowerCase();
        const noneExtCode = defaultDir === 'entry' ? 1 : defaultDir === 'exit' ? 4 : 2;
        const extendedModes = { exit: 0, none: noneExtCode, entry: 3, both: 5 };
        const legacyCode = Object.hasOwn(legacyModes, freeSide) ? legacyModes[freeSide] : 3;
        const extCode = Object.hasOwn(extendedModes, freeSide) ? extendedModes[freeSide] : noneExtCode;

        const legacyPayload = Buffer.alloc(16, 0x00);
        legacyPayload[0] = legacyCode;
        const legacyRes = await this.sendPacket(this.buildBinaryPacket(0x0202, legacyPayload), override);

        const extPayload = Buffer.alloc(16, 0x00);
        extPayload[0] = extCode;
        extPayload[1] = 0; // 0 = Pictogramas (seta verde / X vermelho) ligados na entrada e na saída
        try {
          await this.sendPacket(this.buildBinaryPacket(0x020f, extPayload), override);
        } catch {
          // Placas com firmware anterior à V2.1.0 podem ignorar 0x020F; mantém resposta do 0x0202.
        }
        return legacyRes;
      },
      (cfg) => {
        const inverted = typeof override?.inverted === 'boolean' ? override.inverted : false;
        const inMode = freeSide === 'both' || freeSide === 'entry' ? 'free' : 'controls';
        const outMode = freeSide === 'both' || freeSide === 'exit' ? 'free' : 'controls';
        const isExitTurnstile = String(override?.defaultDirection || '').trim().toLowerCase() === 'exit';
        const pictoWaitIn = Number.isInteger(override?.pictoWaitIn)
          ? override.pictoWaitIn
          : (isExitTurnstile ? 2 : 3);
        const pictoWaitOut = Number.isInteger(override?.pictoWaitOut)
          ? override.pictoWaitOut
          : (isExitTurnstile ? 1 : 3);
        return this._sendLiteNet3Json(cfg.ip, cfg.port, {
          update: 'flow',
          data: {
            inverted,
            In: inMode,
            Out: outMode,
            frontWait: '0000FF',
            pictoWaitIn,
            pictoWaitOut,
          },
        });
      },
    );
  }
}
