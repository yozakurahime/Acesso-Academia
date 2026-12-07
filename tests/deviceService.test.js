import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { DatabaseStore } from '../src/db.js';
import { ControlIdClient } from '../src/services/controlIdClient.js';
import { ToletusClient } from '../src/services/toletusClient.js';
import { DeviceService } from '../src/services/deviceService.js';
import { AccessService } from '../src/services/accessService.js';

test('DeviceService: seeds default turnstile and reader and lists allowed callback IPs', async () => {
  const store = await DatabaseStore.create(null);
  store.updateSettings({ controlid_mock_mode: 'true', controlid_ip: '192.168.100.50', toletus_ip: '192.168.100.242' });
  const controlId = new ControlIdClient(() => store.getSettings());
  const toletus = new ToletusClient(() => store.getSettings());
  const devices = new DeviceService(store, controlId, toletus);

  const turnstiles = devices.listTurnstiles();
  const readers = devices.listReaders();
  assert.ok(turnstiles.length >= 1);
  assert.ok(readers.length >= 1);
  assert.equal(readers[0].turnstile_id, turnstiles[0].id);

  const allowed = devices.getAllowedCallbackIps();
  assert.ok(allowed.has('192.168.100.50'));
});

test('DeviceService: turnstile CRUD validates release_seconds, direction and free_side', async () => {
  const store = await DatabaseStore.create(null);
  store.updateSettings({ controlid_mock_mode: 'true' });
  const controlId = new ControlIdClient(() => store.getSettings());
  const toletus = new ToletusClient(() => store.getSettings());
  const devices = new DeviceService(store, controlId, toletus);

  const created = devices.createTurnstile({
    name: 'Catraca Fundo',
    driver: 'toletus',
    ip: '192.168.100.243',
    port: 7878,
    release_seconds: 12,
    default_direction: 'both',
    free_side: 'exit',
    active: true,
  });

  assert.equal(created.name, 'Catraca Fundo');
  assert.equal(created.release_seconds, 12);
  assert.equal(created.default_direction, 'both');
  assert.equal(created.free_side, 'exit');

  assert.throws(() => devices.createTurnstile({ name: 'X', ip: '192.168.100.243', release_seconds: 999 }), /Tempo de liberação/);
  assert.throws(() => devices.createTurnstile({ name: 'X', ip: '192.168.100.243', default_direction: 'invalid' }), /Direção/);
  assert.throws(() => devices.createTurnstile({ name: 'X', ip: '192.168.100.243', free_side: 'invalid' }), /Lado liberado/);

  const updated = devices.updateTurnstile(created.id, { free_side: 'both', release_seconds: 8 });
  assert.equal(updated.free_side, 'both');
  assert.equal(updated.release_seconds, 8);

  const removed = devices.deleteTurnstile(created.id);
  assert.equal(removed.deleted, true);
});

test('DeviceService: applyTurnstileConfig sends Toletus 0x020A duration and 0x0202 flow control packets', async () => {
  const store = await DatabaseStore.create(null);
  store.updateSettings({ controlid_mock_mode: 'true' });
  const controlId = new ControlIdClient(() => store.getSettings());
  const toletus = new ToletusClient(() => store.getSettings());
  const sent = [];
  toletus.sendPacket = async (packet, override) => {
    sent.push({ packet: Buffer.from(packet), override });
    return Buffer.alloc(20);
  };

  const devices = new DeviceService(store, controlId, toletus);
  const turnstile = devices.createTurnstile({
    name: 'Catraca Teste',
    driver: 'toletus',
    ip: '10.0.0.55',
    port: 7878,
    release_seconds: 7,
    default_direction: 'entry',
    free_side: 'exit',
  });

  const res = await devices.applyTurnstileConfig(turnstile.id);
  assert.equal(res.applied, true);
  assert.equal(sent.length, 3);

  // Command 0x020A: bytes [1..2] = 0x020A LE, payload [3..6] = 7000ms UInt32LE
  assert.equal(sent[0].packet.readUInt16LE(1), 0x020A);
  assert.equal(sent[0].packet.readUInt32LE(3), 7000);
  assert.equal(sent[0].override.ip, '10.0.0.55');

  // Command 0x0202: bytes [1..2] = 0x0202 LE, payload [3] = 1 (entrada controlada, saida livre)
  assert.equal(sent[1].packet.readUInt16LE(1), 0x0202);
  assert.equal(sent[1].packet[3], 1);

  // Command 0x020F: bytes [1..2] = 0x020F LE, payload [3] = 0 (exit), payload [4] = 0 (pictogramas ligados)
  assert.equal(sent[2].packet.readUInt16LE(1), 0x020F);
  assert.equal(sent[2].packet[3], 0);
  assert.equal(sent[2].packet[4], 0);

  // free_side = 'none' + default_direction = 'entry' -> 0x0202=3 e 0x020F=1 (entrada controlada, saida bloqueada com X)
  devices.updateTurnstile(turnstile.id, { free_side: 'none' });
  await devices.applyTurnstileConfig(turnstile.id);
  assert.equal(sent[4].packet.readUInt16LE(1), 0x0202);
  assert.equal(sent[4].packet[3], 3);
  assert.equal(sent[5].packet.readUInt16LE(1), 0x020F);
  assert.equal(sent[5].packet[3], 1);
  assert.equal(sent[5].packet[4], 0);
});

test('DeviceService: reader CRUD masks password and links to turnstile', async () => {
  const store = await DatabaseStore.create(null);
  store.updateSettings({ controlid_mock_mode: 'true' });
  const controlId = new ControlIdClient(() => store.getSettings());
  const toletus = new ToletusClient(() => store.getSettings());
  const devices = new DeviceService(store, controlId, toletus);

  const turnstile = devices.createTurnstile({
    name: 'Catraca 2',
    driver: 'toletus',
    ip: '192.168.100.244',
  });
  const reader = devices.createReader({
    name: 'Leitor Saida',
    ip: '192.168.100.60',
    port: 80,
    username: 'admin',
    password: 'secret-password',
    direction: 'exit',
    turnstile_id: turnstile.id,
  });

  assert.equal(reader.password, '******');
  assert.equal(reader.turnstile_id, turnstile.id);
  assert.equal(reader.turnstile_name, 'Catraca 2');

  const rawReader = devices.getReader(reader.id, { includeSecret: true });
  assert.equal(rawReader.password, 'secret-password');
});

test('AccessService: routes releaseTurnstile and handleFaceIdentified via linked reader and turnstile', async () => {
  const store = await DatabaseStore.create(null);
  store.updateSettings({ controlid_mock_mode: 'false', toletus_enabled: 'true' });
  const controlId = new ControlIdClient(() => store.getSettings());
  const toletus = new ToletusClient(() => store.getSettings());
  const calls = [];
  toletus.releaseDirection = async (direction, message, override) => {
    calls.push({ direction, message, override });
    return { released: true, direction, message };
  };

  const devices = new DeviceService(store, controlId, toletus);
  const access = new AccessService(store, controlId, toletus);

  const catraca2 = devices.createTurnstile({
    name: 'Catraca Lateral',
    driver: 'toletus',
    ip: '192.168.100.250',
    port: 7878,
    release_seconds: 10,
    default_direction: 'both',
    free_side: 'none',
  });
  devices.createReader({
    name: 'Leitor Lateral Saida',
    ip: '192.168.100.77',
    direction: 'exit',
    turnstile_id: catraca2.id,
  });

  await access.releaseTurnstile('both', 'LIBERADO', { turnstileId: catraca2.id });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].direction, 'both');
  assert.equal(calls[0].override.ip, '192.168.100.250');

  const mensal = access.listPlans().find((p) => p.name === 'Mensal');
  const member = await access.createMember({
    name: 'Aluno Teste',
    document: '52998224725',
    phone: '11999999999',
    plan_id: mensal.id,
  });
  await access.recordPayment({
    member_id: member.id,
    plan_id: mensal.id,
    method: 'pix',
  });
  store.run('UPDATE members SET controlid_user_id = ? WHERE id = ?', [9876, member.id]);
  controlId.getDeviceUser = async () => ({ id: 9876, name: 'Aluno Teste', registration: '52998224725' });

  const decision = await access.handleFaceIdentified(9876, { readerIp: '::ffff:192.168.100.77' });
  assert.equal(decision.allowed, true);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].direction, 'exit');
  assert.equal(calls[1].override.ip, '192.168.100.250');
});

test('AccessService: caches verified device identity on turnstile pass and propagates sync to secondary active readers', async () => {
  const store = await DatabaseStore.create(null);
  store.updateSettings({ controlid_mock_mode: 'false', toletus_enabled: 'true' });
  const controlId = new ControlIdClient(() => store.getSettings());
  const toletus = new ToletusClient(() => store.getSettings());
  toletus.releaseDirection = async (direction, message) => ({ released: true, direction, message });

  const syncedOnPrimary = [];
  const syncedOnSecondary = [];
  const facesOnSecondary = [];

  controlId.syncMember = async (m, allowed) => {
    syncedOnPrimary.push({ id: m.id, allowed });
    return { synced: true, controlIdUserId: m.controlid_user_id || m.id };
  };
  controlId.uploadUserFace = async () => ({ uploaded: true });
  controlId.forDevice = (reader) => ({
    syncMember: async (m, allowed) => {
      syncedOnSecondary.push({ readerIp: reader.ip, id: m.id, allowed });
      return { synced: true };
    },
    uploadUserFace: async (deviceUserId, buf) => {
      facesOnSecondary.push({ readerIp: reader.ip, deviceUserId, size: buf.length });
      return { uploaded: true };
    },
  });

  const devices = new DeviceService(store, controlId, toletus);
  devices.createReader({
    name: 'Leitor Secundario Entrada 2',
    ip: '192.168.100.88',
    port: 80,
    direction: 'entry',
    active: true,
  });

  const access = new AccessService(store, controlId, toletus);
  const member = await access.createMember({
    name: 'Carlos Cache',
    document: '52998224725',
    access_role: 'staff',
  });

  // Secondary reader received automatic member sync on createMember
  assert.equal(syncedOnPrimary.length, 1);
  assert.equal(syncedOnSecondary.length, 1);
  assert.equal(syncedOnSecondary[0].readerIp, '192.168.100.88');

  // Registering face propagates to secondary reader as well
  const fakeJpegBase64 = Buffer.from('fake-jpeg-binary').toString('base64');
  await access.registerFace(member.id, fakeJpegBase64);
  assert.equal(facesOnSecondary.length, 1);
  assert.equal(facesOnSecondary[0].readerIp, '192.168.100.88');

  let getDeviceUserCalls = 0;
  controlId.getDeviceUser = async (id) => {
    getDeviceUserCalls += 1;
    return { id, name: 'Carlos Cache', registration: '52998224725' };
  };

  // First pass calls getDeviceUser and caches positive verification
  const pass1 = await access.handleFaceIdentified(member.id);
  assert.equal(pass1.allowed, true);
  assert.equal(getDeviceUserCalls, 1);

  // Second pass within TTL uses cache without extra HTTP call to Control iD
  const pass2 = await access.handleFaceIdentified(member.id);
  assert.equal(pass2.allowed, true);
  assert.equal(getDeviceUserCalls, 1);

  // If cache expires and reader has transient network error, previously verified member still passes
  for (const entry of access._verifiedDeviceUsers.values()) {
    entry.expiresAt = Date.now() - 1000;
  }
  controlId.getDeviceUser = async () => {
    getDeviceUserCalls += 1;
    throw new Error('ETIMEDOUT');
  };
  const pass3 = await access.handleFaceIdentified(member.id);
  assert.equal(pass3.allowed, true);
  assert.equal(getDeviceUserCalls, 2);
});

test('AccessService: handles simultaneous entry and exit on independent readers and turnstiles', async () => {
  const store = await DatabaseStore.create(null);
  store.updateSettings({ controlid_mock_mode: 'false', toletus_enabled: 'true', max_capacity: '100' });
  const controlId = new ControlIdClient(() => store.getSettings());
  const toletus = new ToletusClient(() => store.getSettings());

  const releaseCalls = [];
  toletus.releaseDirection = async (direction, message, override) => {
    await new Promise((r) => setTimeout(r, 15));
    releaseCalls.push({ direction, message, ip: override?.ip });
    return { released: true, direction, message, ip: override?.ip };
  };

  const devices = new DeviceService(store, controlId, toletus);
  const access = new AccessService(store, controlId, toletus);

  const primaryTurnstile = devices.getPrimaryTurnstile();
  devices.updateTurnstile(primaryTurnstile.id, { ip: '192.168.100.242', default_direction: 'entry' });
  const exitTurnstile = devices.createTurnstile({
    name: 'Catraca Saida',
    driver: 'toletus',
    ip: '192.168.100.31',
    port: 7878,
    default_direction: 'exit',
    free_side: 'none',
  });

  const entryReader = devices.listReaders()[0];
  devices.updateReader(entryReader.id, { ip: '192.168.0.129', port: 81, direction: 'entry', turnstile_id: primaryTurnstile.id });
  const exitReader = devices.createReader({
    name: 'Leitor 2',
    ip: '192.168.0.130',
    port: 80,
    direction: 'exit',
    turnstile_id: exitTurnstile.id,
  });

  const mensal = access.listPlans().find((p) => p.name === 'Mensal');
  const entering = await access.createMember({
    name: 'Aluno Entrada',
    document: '52998224725',
    phone: '11999999991',
    plan_id: mensal.id,
  });
  const exiting = await access.createMember({
    name: 'Aluno Saida',
    document: '11144477735',
    phone: '11999999992',
    plan_id: mensal.id,
  });
  await access.recordPayment({ member_id: entering.id, plan_id: mensal.id, method: 'pix' });
  await access.recordPayment({ member_id: exiting.id, plan_id: mensal.id, method: 'pix' });
  store.run('UPDATE members SET controlid_user_id = ? WHERE id = ?', [1001, entering.id]);
  store.run('UPDATE members SET controlid_user_id = ? WHERE id = ?', [1002, exiting.id]);

  const queriedReaders = [];
  controlId.forDevice(entryReader).getDeviceUser = async (id) => {
    queriedReaders.push({ reader: 'entry', id });
    await new Promise((r) => setTimeout(r, 15));
    return id === 1001 ? { id: 1001, name: 'Aluno Entrada', registration: '52998224725' } : null;
  };
  controlId.forDevice(exitReader).getDeviceUser = async (id) => {
    queriedReaders.push({ reader: 'exit', id });
    await new Promise((r) => setTimeout(r, 15));
    return id === 1002 ? { id: 1002, name: 'Aluno Saida', registration: '11144477735' } : null;
  };

  const [entryRes, exitRes] = await Promise.all([
    access.handleFaceIdentified(1001, { readerIp: '::ffff:192.168.0.129' }),
    access.handleFaceIdentified(1002, { readerIp: '::ffff:192.168.0.130' }),
  ]);

  assert.equal(entryRes.allowed, true);
  assert.equal(exitRes.allowed, true);
  assert.deepEqual(
    queriedReaders.sort((a, b) => a.id - b.id),
    [
      { reader: 'entry', id: 1001 },
      { reader: 'exit', id: 1002 },
    ],
  );
  assert.deepEqual(
    releaseCalls.sort((a, b) => a.direction.localeCompare(b.direction)),
    [
      { direction: 'entry', message: 'Aluno', ip: '192.168.100.242' },
      { direction: 'exit', message: 'Aluno', ip: '192.168.100.31' },
    ],
  );
});

test('P1-4: ToletusClient enfileira _sendLiteNet3Json por ip:port, reconhece WS ativo em testConnection e rastreia status por catraca', async () => {
  const toletus = new ToletusClient(() => ({
    toletus_ip: '192.168.100.242',
    toletus_port: '7878',
    toletus_enabled: 'true',
    controlid_mock_mode: 'false',
  }));

  const writeOrder = [];
  let activeWrites = 0;
  let maxConcurrentWrites = 0;
  const fakeSocket = {
    destroyed: false,
    writable: true,
    write(_frame, cb) {
      activeWrites += 1;
      maxConcurrentWrites = Math.max(maxConcurrentWrites, activeWrites);
      const seq = writeOrder.length + 1;
      setTimeout(() => {
        writeOrder.push(seq);
        activeWrites -= 1;
        cb(null);
      }, 15);
    },
    destroy() {
      this.destroyed = true;
      this.writable = false;
    },
  };

  toletus._ipToSerial.set('192.168.100.31', 'LN3-SERIAL-1');
  toletus._wsClients.set('LN3-SERIAL-1', { socket: fakeSocket, serial: 'LN3-SERIAL-1', ip: '192.168.100.31' });

  // 1) testConnection reconhece WS LiteNet3 ativo imediatamente e atualiza status por catraca e propriedades legadas
  const conn = await toletus.testConnection({ ip: '192.168.100.31', port: 7899, enabled: true });
  assert.equal(conn.connected, true);
  assert.equal(conn.protocol, 'litenet3-ws');
  assert.equal(conn.serial, 'LN3-SERIAL-1');
  assert.ok(toletus.lastSuccessAt > 0);
  assert.equal(toletus.lastError, null);
  assert.ok(toletus.getTurnstileStatus({ ip: '192.168.100.31', port: 7899 }).lastSuccessAt > 0);
  assert.equal(toletus.getTurnstileStatus({ ip: '192.168.100.32', port: 7878 }).lastSuccessAt, 0);

  // 2) _sendLiteNet3Json serializa envios concorrentes para o mesmo ip:port (maxConcurrentWrites === 1)
  await Promise.all([
    toletus._sendLiteNet3Json('192.168.100.31', 7899, { action: 'litenet3', data: { release: 'In' } }),
    toletus._sendLiteNet3Json('192.168.100.31', 7899, { action: 'litenet3', data: { release: 'Out' } }),
  ]);
  assert.equal(maxConcurrentWrites, 1, '_sendLiteNet3Json deve enfileirar por ip:port');
  assert.deepEqual(writeOrder, [1, 2]);
  assert.equal(toletus._ipToPort.get('192.168.100.31'), 7899, 'deve memorizar porta customizada para reconexao');

  // 3) Erro em outra catraca nao apaga lastSuccessAt da catraca saudavel
  toletus._markError('192.168.100.32', 7878, 'Timeout catraca 2');
  assert.equal(toletus.getTurnstileStatus({ ip: '192.168.100.32', port: 7878 }).lastError, 'Timeout catraca 2');
  assert.equal(toletus.getTurnstileStatus({ ip: '192.168.100.31', port: 7899 }).lastError, null);
});

test('ToletusClient enfileira liberacoes LiteNet3 ate concluir giro (passage/timeout) e reenvia em rejeicao busy', async () => {
  const sentFrames = [];
  const fakeSocket = {
    destroyed: false,
    writable: true,
    write(buf, cb) {
      // Decode unmasked text WS frame sent from server -> LiteNet3 board
      const lenByte = buf[1] & 0x7f;
      const offset = lenByte === 126 ? 4 : 2;
      sentFrames.push(JSON.parse(buf.subarray(offset).toString('utf8')));
      if (cb) cb(null);
    },
    destroy() {
      this.destroyed = true;
    },
  };

  const toletus = new ToletusClient(() => ({
    toletus_enabled: 'true',
    controlid_mock_mode: 'false',
    toletus_ip: '192.168.100.41',
    toletus_port: 7878,
  }));
  toletus._liteNet3SettleMs = 20;
  toletus._liteNet3FallbackMarginMs = 80;
  toletus._ipToSerial.set('192.168.100.41', 'LN3-Q1');
  toletus._wsClients.set('LN3-Q1', { socket: fakeSocket, serial: 'LN3-Q1', ip: '192.168.100.41' });

  const overrideBase = { ip: '192.168.100.41', port: 7878, enabled: true, defaultDirection: 'exit' };

  // 1) Pessoa A libera imediatamente
  const rA = await toletus.releaseDirection('exit', 'JOAO', { ...overrideBase, memberId: 101 });
  assert.equal(rA.queued, false);
  assert.equal(sentFrames.length, 1);
  assert.equal(sentFrames[0].data.bottomRow, 'JOAO');

  // 2) Pessoa A re-escaneia durante o giro ativo -> deduplicada
  const rADup = await toletus.releaseDirection('exit', 'JOAO', { ...overrideBase, memberId: 101 });
  assert.equal(rADup.deduplicated, true);
  assert.equal(sentFrames.length, 1);

  // 3) Pessoa B libera antes de Pessoa A terminar o giro -> entra na fila sem interromper giro A
  const rB = await toletus.releaseDirection('exit', 'MARIA', { ...overrideBase, memberId: 202 });
  assert.equal(rB.queued, true);
  assert.equal(rB.queueLength, 1);
  assert.equal(sentFrames.length, 1);

  // 4) Placa notifica passage -> apos settleMs, libera automaticamente Pessoa B
  toletus._handleLiteNet3Message('192.168.100.41', 'LN3-Q1', JSON.stringify({
    notification: 'passage',
    data: { serial: 'LN3-Q1', out: 1 },
  }));
  assert.equal(sentFrames.length, 1, 'deve aguardar settleMs apos passage antes de enviar MARIA');
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(sentFrames.length, 2);
  assert.equal(sentFrames[1].data.bottomRow, 'MARIA');

  // 5) Pessoa C entra na fila enquanto MARIA gira -> placa notifica timeout -> libera Pessoa C
  const rC = await toletus.releaseDirection('exit', 'CARLOS', { ...overrideBase, memberId: 303 });
  assert.equal(rC.queued, true);
  toletus._handleLiteNet3Message('192.168.100.41', 'LN3-Q1', JSON.stringify({
    notification: 'timeout',
    data: { serial: 'LN3-Q1' },
  }));
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(sentFrames.length, 3);
  assert.equal(sentFrames[2].data.bottomRow, 'CARLOS');

  // 6) Se a placa responder erro na acao ativa (ex: busy), reenvia 1 vez automaticamente
  toletus._handleLiteNet3Message('192.168.100.41', 'LN3-Q1', JSON.stringify({
    action: 'litenet3',
    data: { result: 'error', reason: 'busy' },
  }));
  await new Promise((r) => setTimeout(r, 420));
  assert.equal(sentFrames.length, 4);
  assert.equal(sentFrames[3].data.bottomRow, 'CARLOS');

  toletus._clearLiteNet3ReleaseState('192.168.100.41');
});

test('ToletusClient WebSocket keepalive mantem conexao viva com Pong e fecha socket morto apos timeout', async () => {
  const toletus = new ToletusClient(() => ({
    toletus_enabled: 'true',
    controlid_mock_mode: 'false',
  }));
  toletus._wsPingIntervalMs = 60;
  toletus._wsPongTimeoutMs = 60;
  toletus._wsMaxMissedPongs = 1;
  toletus._wsReconnectDelayMs = 5000;

  const wsPort = await toletus._ensureWsServer();
  let replyWithPong = true;
  let pingsSeen = 0;

  const clientSock = await new Promise((resolve, reject) => {
    const s = net.connect(wsPort, '127.0.0.1', () => {
      s.write(
        'GET / HTTP/1.1\r\n'
        + 'Host: 127.0.0.1\r\n'
        + 'Upgrade: websocket\r\n'
        + 'Connection: Upgrade\r\n'
        + 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n'
        + 'Sec-WebSocket-Version: 13\r\n'
        + 'serial: LN3-KA1\r\n\r\n',
      );
    });
    let handshaken = false;
    s.on('data', (chunk) => {
      if (!handshaken && chunk.toString('utf8').includes('101 Switching Protocols')) {
        handshaken = true;
        resolve(s);
        return;
      }
      // Server sends unmasked 2-byte ping frame (0x89, 0x00)
      if ((chunk[0] & 0x0f) === 0x9) {
        pingsSeen += 1;
        if (replyWithPong) {
          // Send masked empty Pong frame (0x8a, 0x80, mask 0,0,0,0)
          s.write(Buffer.from([0x8a, 0x80, 0x00, 0x00, 0x00, 0x00]));
        }
      }
    });
    s.on('error', reject);
  });

  try {
    await new Promise((r) => setTimeout(r, 200));
    assert.ok(pingsSeen >= 2, `Esperava >= 2 pings com Pong respondido, recebeu ${pingsSeen}`);
    assert.ok(toletus._wsClients.has('LN3-KA1'), 'Conexao deve permanecer ativa enquanto responde Pong');

    // Para de responder Pong -> servidor deve derrubar socket morto apos pongTimeoutMs
    replyWithPong = false;
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(toletus._wsClients.has('LN3-KA1'), false, 'Socket silencioso deve ser fechado apos Pong timeout');
  } finally {
    clientSock.destroy();
    await new Promise((r) => toletus._wsServer.close(r));
  }
});

test('ToletusClient LiteNet2 mantem conexao TCP persistente com heartbeat GetId (0x0103) sem reconectar a cada comando', async () => {
  let acceptCount = 0;
  let serverSocket = null;
  const receivedCmds = [];

  const mockBoard = net.createServer((sock) => {
    acceptCount += 1;
    serverSocket = sock;
    sock.on('data', (chunk) => {
      for (let off = 0; off + 20 <= chunk.length; off += 20) {
        const pkt = chunk.subarray(off, off + 20);
        const cmd = pkt.readUInt16LE(1);
        receivedCmds.push(cmd);
        // Echo response frame (with same command ID)
        const resp = Buffer.alloc(20, 0);
        resp[0] = 0x53;
        resp.writeUInt16LE(cmd, 1);
        resp[3] = 0x72;
        resp[19] = 0xc3;
        sock.write(resp);
      }
    });
  });

  await new Promise((resolve) => mockBoard.listen(0, '127.0.0.1', resolve));
  const { port } = mockBoard.address();

  const toletus = new ToletusClient(() => ({
    toletus_enabled: 'true',
    controlid_mock_mode: 'false',
    toletus_ip: '127.0.0.1',
    toletus_port: String(port),
  }));
  toletus._liteNet2HeartbeatMs = 60;
  toletus._liteNet2ConnectTimeoutMs = 1000;
  toletus._liteNet2ReconnectDelayMs = 50;

  try {
    const conn = await toletus.testConnection({ ip: '127.0.0.1', port, enabled: true });
    assert.equal(conn.connected, true);
    assert.equal(conn.protocol, 'litenet2-tcp');
    assert.equal(acceptCount, 1);

    // Envia notificacao assincrona (0x0304 Gyre) no meio da conexao ociosa -> nao deve derrubar socket
    const gyre = Buffer.alloc(20, 0);
    gyre[0] = 0x53;
    gyre.writeUInt16LE(0x0304, 1);
    gyre[3] = 1;
    gyre[19] = 0xc3;
    serverSocket.write(gyre);

    // Dois comandos sequenciais devem reutilizar exatamente a mesma conexao TCP (acceptCount === 1)
    const r1 = await toletus.releaseEntry('BEM VINDO', { ip: '127.0.0.1', port, enabled: true });
    const r2 = await toletus.releaseExit('ATE LOGO', { ip: '127.0.0.1', port, enabled: true });
    assert.equal(r1.ok, true);
    assert.equal(r1.persistent, true);
    assert.equal(r2.ok, true);
    assert.equal(acceptCount, 1, 'Nao deve abrir nova conexao TCP a cada comando');
    assert.ok(receivedCmds.includes(0x0001));
    assert.ok(receivedCmds.includes(0x0002));

    // Heartbeat periodico deve enviar GetId (0x0103) automaticamente
    await new Promise((r) => setTimeout(r, 220));
    const heartbeats = receivedCmds.filter((c) => c === 0x0103).length;
    assert.ok(heartbeats >= 2, `Esperava >= 2 heartbeats GetId (0x0103), recebeu ${heartbeats}`);
    assert.equal(acceptCount, 1, 'Heartbeat mantem socket persistente sem reconexoes');
  } finally {
    toletus.close();
    await new Promise((r) => mockBoard.close(r));
  }
});

test('ToletusClient LiteNet3 tolera 1 falha de Pong, registra historico de quedas e preserva fila na microqueda', async () => {
  const toletus = new ToletusClient(() => ({
    toletus_enabled: 'true',
    controlid_mock_mode: 'false',
  }));
  toletus._wsPingIntervalMs = 60;
  toletus._wsPongTimeoutMs = 50;
  toletus._wsMaxMissedPongs = 2;
  toletus._wsReconnectDelayMs = 5000;
  const disconnectEvents = [];
  toletus.onDisconnect = (ev) => disconnectEvents.push(ev);

  const wsPort = await toletus._ensureWsServer();
  let mode = 'answer'; // 'answer' | 'skip_one' | 'drop_all'
  const clientSock = await new Promise((resolve, reject) => {
    const s = net.connect(wsPort, '127.0.0.1', () => {
      s.write(
        'GET / HTTP/1.1\r\n'
        + 'Host: 127.0.0.1\r\n'
        + 'Upgrade: websocket\r\n'
        + 'Connection: Upgrade\r\n'
        + 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n'
        + 'Sec-WebSocket-Version: 13\r\n'
        + 'serial: LN3-RES2\r\n\r\n',
      );
    });
    let handshaken = false;
    s.on('data', (chunk) => {
      if (!handshaken && chunk.toString('utf8').includes('101 Switching Protocols')) {
        handshaken = true;
        resolve(s);
        return;
      }
      if ((chunk[0] & 0x0f) === 0x9) {
        if (mode === 'answer') {
          s.write(Buffer.from([0x8a, 0x80, 0x00, 0x00, 0x00, 0x00]));
        } else if (mode === 'skip_one') {
          mode = 'answer'; // Ignora 1 ping e responde aos seguintes
        }
      }
    });
    s.on('error', reject);
  });

  try {
    // Injeta item pendente na fila antes de simular 1 falha de ping
    toletus._ipToSerial.set('127.0.0.1', 'LN3-RES2');
    const st = toletus._getLiteNet3ReleaseState('127.0.0.1');
    st.busy = true;
    st.queue.push({ payloadObj: { action: 'litenet3', data: { release: 'In' } }, port: 7878, memberId: 77, direction: 'entry', enqueuedAt: Date.now(), retries: 0 });

    mode = 'skip_one';
    await new Promise((r) => setTimeout(r, 170));
    assert.ok(toletus._wsClients.has('LN3-RES2'), 'Nao deve desconectar na primeira falha isolada de Pong');
    assert.equal(disconnectEvents.length, 0);

    // Pausar fila durante microqueda preserva itens dentro do TTL
    toletus._pauseLiteNet3ReleaseOnDisconnect('127.0.0.1');
    assert.equal(st.busy, false);
    assert.equal(st.queue.length, 1);

    // 2 falhas seguidas de Pong derrubam e registram historico + telemetria
    mode = 'drop_all';
    await new Promise((r) => setTimeout(r, 260));
    assert.equal(toletus._wsClients.has('LN3-RES2'), false);
    assert.equal(disconnectEvents.length, 1);
    assert.equal(disconnectEvents[0].reason, 'pong_timeout');
    assert.equal(disconnectEvents[0].serial, 'LN3-RES2');
    assert.equal(toletus.getDisconnectHistory('127.0.0.1').length, 1);
    const tel = toletus.getTurnstileTelemetry('127.0.0.1', 7878);
    assert.equal(tel.lastDisconnectReason, 'pong_timeout');
    assert.ok(tel.lastDisconnectAt);
  } finally {
    clientSock.destroy();
    toletus.close();
  }
});

test('ToletusClient LiteNet3 registra replaced_half_open quando placa reconecta apos queda silenciosa', async () => {
  const toletus = new ToletusClient(() => ({
    toletus_enabled: 'true',
    controlid_mock_mode: 'false',
  }));
  toletus._wsPingIntervalMs = 5000;
  toletus._wsPongTimeoutMs = 5000;
  toletus._wsReconnectDelayMs = 5000;
  const disconnectEvents = [];
  toletus.onDisconnect = (ev) => disconnectEvents.push(ev);

  const wsPort = await toletus._ensureWsServer();
  const connectRaw = () => new Promise((resolve, reject) => {
    const s = net.connect(wsPort, '127.0.0.1', () => {
      s.write(
        'GET / HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n'
        + 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n'
        + 'serial: LN3-HALF\r\n\r\n',
      );
    });
    s.once('data', (chunk) => {
      if (chunk.toString('utf8').includes('101 Switching Protocols')) resolve(s);
    });
    s.on('error', reject);
  });

  const s1 = await connectRaw();
  const s2 = await connectRaw();
  await new Promise((r) => setTimeout(r, 40));

  try {
    assert.equal(disconnectEvents.length, 1);
    assert.equal(disconnectEvents[0].reason, 'replaced_half_open');
    assert.equal(toletus.getTurnstileTelemetry('127.0.0.1', 7878).lastDisconnectReason, 'replaced_half_open');
  } finally {
    s1.destroy();
    s2.destroy();
    toletus.close();
  }
});
