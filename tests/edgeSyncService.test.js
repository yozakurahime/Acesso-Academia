import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { DatabaseStore } from '../src/db.js';
import { createApiRouter } from '../src/routes/api.js';
import { AccessService } from '../src/services/accessService.js';
import { EdgeCloudHub, EdgeSyncClient, enqueueOfflineOperation } from '../src/services/edgeSyncService.js';

test('EdgeCloudHub gera snapshot seguro e EdgeSyncClient aplica no banco local', async () => {
  const cloudStore = await DatabaseStore.create(null);
  cloudStore.updateSettings({
    tolerance_days: '3',
    antipassback_minutes: '5',
    max_capacity: '60',
    gemini_api_key: 'SECRET-KEY-SHOULD-NOT-LEAK',
  });
  cloudStore.run("INSERT INTO plans (name, duration_days, price_cents) VALUES ('Mensal', 30, 12000)");
  cloudStore.run(
    "INSERT INTO members (name, document, phone, status, valid_until, plan_id, controlid_user_id) VALUES ('Carlos Silva', '12345678901', '64999990000', 'active', '2026-12-31', 1, 101)",
  );

  const hub = new EdgeCloudHub(cloudStore);
  const snapshot = hub.getSnapshot();

  assert.ok(snapshot.plans.length >= 1);
  assert.equal(snapshot.members.length, 1);
  assert.equal(snapshot.members[0].name, 'Carlos Silva');
  assert.equal(snapshot.members[0].document, undefined);
  assert.equal(snapshot.members[0].phone, undefined);
  assert.equal(snapshot.members[0].birth_date, undefined);
  assert.equal(snapshot.settings.tolerance_days, '3');
  assert.equal(snapshot.settings.gemini_api_key, undefined);

  const edgeStore = await DatabaseStore.create(null);
  const client = new EdgeSyncClient({
    store: edgeStore,
    accessService: { releaseTurnstile: async () => ({}) },
    cloudUrl: 'https://cloud.example',
    token: 'tok',
  });
  client.applySnapshot(snapshot);

  const localMember = edgeStore.get('SELECT * FROM members WHERE id = 1');
  assert.equal(localMember.name, 'Carlos Silva');
  assert.equal(localMember.controlid_user_id, 101);
  assert.equal(edgeStore.getSettings().tolerance_days, '3');
  assert.equal(edgeStore.getSettings().gemini_api_key, '');
});

test('EdgeSyncClient envia logs pendentes e EdgeCloudHub ingere de forma idempotente', async () => {
  const cloudStore = await DatabaseStore.create(null);
  const edgeStore = await DatabaseStore.create(null);
  const hub = new EdgeCloudHub(cloudStore);

  edgeStore.run(
    "INSERT INTO access_logs (controlid_user_id, member_name, event_code, event_label, occurred_at) VALUES (55, 'Maria', 7, 'Entrada liberada', '2026-11-17T18:00:00')",
  );

  const client = new EdgeSyncClient({
    store: edgeStore,
    accessService: { releaseTurnstile: async () => ({}) },
    cloudUrl: 'https://cloud.example',
    token: 'tok',
    fetchFn: async (_url, init) => {
      const body = JSON.parse(init.body);
      const result = hub.ingestLogs(body.logs);
      // Envio duplicado simulado nao pode duplicar no cloud
      const dupResult = hub.ingestLogs(body.logs);
      assert.equal(dupResult.inserted, 0);
      return { ok: true, json: async () => result };
    },
  });

  const pushed = await client.pushPendingLogs();
  assert.equal(pushed.pushed, 1);

  const cloudLogs = cloudStore.all('SELECT * FROM access_logs');
  assert.equal(cloudLogs.length, 1);
  assert.equal(cloudLogs[0].member_name, 'Maria');

  const secondPush = await client.pushPendingLogs();
  assert.equal(secondPush.pushed, 0);
});

test('EdgeCloudHub enfileira comando release e EdgeSyncClient executa e confirma ack', async () => {
  const cloudStore = await DatabaseStore.create(null);
  const edgeStore = await DatabaseStore.create(null);
  const hub = new EdgeCloudHub(cloudStore);

  const received = [];
  const unsubscribe = hub.subscribeCommands((cmd) => received.push(cmd));
  const cmd = hub.enqueueCommand('release', { direction: 'entry', turnstileId: 1 });
  assert.equal(received.length, 1);
  assert.equal(hub.getStatus().pendingCommands, 1);

  let released = null;
  let ackedId = null;
  const client = new EdgeSyncClient({
    store: edgeStore,
    accessService: {
      releaseTurnstile: async (direction, msg, opts) => {
        released = { direction, msg, opts };
        return { ok: true };
      },
    },
    cloudUrl: 'https://cloud.example',
    token: 'tok',
    fetchFn: async (_url, init) => {
      const body = JSON.parse(init.body);
      ackedId = body.id;
      hub.ackCommand(body.id);
      return { ok: true, json: async () => ({ ok: true }) };
    },
  });

  await client._handleCommand(cmd);
  assert.deepEqual(released, { direction: 'entry', msg: 'LIBERADO', opts: { turnstileId: 1 } });
  assert.equal(ackedId, cmd.id);
  assert.equal(hub.getStatus().pendingCommands, 0);

  unsubscribe();
});

test('getSnapshot preserva document (CPF) para alunos TotalPass no Edge', async () => {
  const cloudStore = await DatabaseStore.create(null);
  const edgeStore = await DatabaseStore.create(null);

  cloudStore.run(
    `INSERT INTO members (id, name, document, access_role, status, partner_provider)
     VALUES (10, 'Aluno TotalPass', '123.456.789-01', 'student', 'active', 'totalpass')`,
  );

  const hub = new EdgeCloudHub(cloudStore);
  const snapshot = hub.getSnapshot();
  assert.equal(snapshot.members.length, 1);
  assert.equal(snapshot.members[0].document, '123.456.789-01');

  const client = new EdgeSyncClient({
    store: edgeStore,
    cloudUrl: 'https://cloud.example',
    token: 'tok',
    fetchFn: async () => ({ ok: true, json: async () => ({}) }),
  });
  client.applySnapshot(snapshot);

  const edgeMember = edgeStore.get('SELECT * FROM members WHERE id = 10');
  assert.equal(edgeMember.document, '123.456.789-01');
  assert.equal(edgeMember.partner_provider, 'totalpass');
});

test('DatabaseStore: recupera automaticamente banco corrompido usando o backup mais recente', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oxigenio-db-recover-'));
  const dbPath = path.join(tmpDir, 'acesso.sqlite');
  const backupsDir = path.join(tmpDir, 'backups');
  fs.mkdirSync(backupsDir, { recursive: true });
  let store1 = null;
  let recoveredStore = null;

  try {
    store1 = await DatabaseStore.create(dbPath);
    store1.run("INSERT INTO members (name, document, status) VALUES ('Aluno Resiliente', '11122233344', 'active')");
    store1.close();
    store1 = null;

    // Cria backup valido e depois corrompe o arquivo principal (simulando queda de energia)
    const backupPath = path.join(backupsDir, 'acesso-latest-good.sqlite');
    fs.copyFileSync(dbPath, backupPath);
    fs.writeFileSync(dbPath, Buffer.from('CORRUPTED-BY-POWER-LOSS-0000'));

    recoveredStore = await DatabaseStore.create(dbPath);
    assert.equal(recoveredStore.recoveredFromBackup, backupPath);
    const member = recoveredStore.get("SELECT name, document FROM members WHERE document = '11122233344'");
    assert.equal(member?.name, 'Aluno Resiliente');

    const quarantined = fs.readdirSync(tmpDir).filter((f) => f.startsWith('acesso.sqlite.corrupted-'));
    assert.equal(quarantined.length, 1);
  } finally {
    recoveredStore?.close?.();
    store1?.close?.();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('EdgeSyncClient e EdgeCloudHub: enfileiram operacoes offline, bloqueiam snapshot ate sincronizar e aplicam com idempotencia', async () => {
  const cloudStore = await DatabaseStore.create(null);
  const edgeStore = await DatabaseStore.create(null);
  const hub = new EdgeCloudHub(cloudStore);

  const opId = enqueueOfflineOperation(edgeStore, {
    method: 'POST',
    path: '/members',
    body: { name: 'Aluno Offline', document: '55566677788' },
  });
  assert.ok(opId);

  let isOnline = false;
  let snapshotPulled = 0;
  let replayedCount = 0;

  const client = new EdgeSyncClient({
    store: edgeStore,
    cloudUrl: 'https://cloud.example',
    token: 'tok',
    fetchFn: async (url, init) => {
      if (!isOnline) throw new Error('ENETUNREACH');
      if (url.endsWith('/api/edge/outbox')) {
        const body = JSON.parse(init.body);
        const result = await hub.ingestOutbox(body.operations, async (op) => {
          replayedCount += 1;
          cloudStore.run(
            "INSERT INTO members (name, document, status) VALUES (?, ?, 'active')",
            [op.body.name, op.body.document],
          );
          return { ok: true, status: 201 };
        });
        return { ok: true, status: 200, json: async () => result };
      }
      if (url.endsWith('/api/edge/snapshot')) {
        snapshotPulled += 1;
        return { ok: true, status: 200, json: async () => hub.getSnapshot() };
      }
      return { ok: true, status: 200, json: async () => ({}) };
    },
  });

  // Enquanto offline, nao puxa snapshot e mantem operacao pendente
  await client.syncOnce();
  assert.equal(snapshotPulled, 0);
  assert.equal(client.getPendingOutboxCount(), 1);
  assert.ok(client.lastError);

  // Internet volta: envia outbox primeiro, aplica na nuvem e so entao baixa snapshot
  isOnline = true;
  await client.syncOnce();
  assert.equal(client.getPendingOutboxCount(), 0);
  assert.equal(replayedCount, 1);
  assert.equal(snapshotPulled, 1);
  assert.equal(client.lastError, null);
  assert.equal(cloudStore.get("SELECT name FROM members WHERE document = '55566677788'")?.name, 'Aluno Offline');

  // Reenviar o mesmo op_id na nuvem e idempotente (nao duplica)
  const dup = await hub.ingestOutbox(
    [{ op_id: opId, method: 'POST', path: '/members', body_json: JSON.stringify({ name: 'Aluno Offline', document: '55566677788' }) }],
    async () => {
      replayedCount += 1;
      return { ok: true, status: 201 };
    },
  );
  assert.equal(dup.results[0].duplicate, true);
  assert.equal(replayedCount, 1);
});

test('P0-4 & P1-3: /partners/ entra no outbox, partner_checkins faz reconcile sem apagar locais nem queimar AUTOINCREMENT, e applySnapshot preserva birth_date/phone/document', async () => {
  const { isSyncableOutboxRequest } = await import('../src/services/edgeSyncService.js');
  assert.equal(isSyncableOutboxRequest('POST', '/partners/wellhub/extension-sync'), true);
  assert.equal(isSyncableOutboxRequest('POST', '/partners/checkin'), true);

  const edgeStore = await DatabaseStore.create(null);
  const today = edgeStore.get("SELECT date('now', 'localtime') AS d").d;
  edgeStore.run(
    `INSERT INTO members (id, name, document, phone, birth_date, status)
     VALUES (1, 'Maria Local', '12345678901', '62999990000', '1995-05-10', 'active')`,
  );
  // Check-in sincronizado + check-in local ainda nao enviado para a nuvem
  const syncedId = edgeStore.run(
    `INSERT INTO partner_checkins (provider, member_id, identifier, checkin_date, source, status, external_id)
     VALUES ('wellhub', 1, 'WH-1', ?, 'sync', 'validated', 'ext-1')`,
    [today],
  ).lastInsertRowid;
  const localOnlyId = edgeStore.run(
    `INSERT INTO partner_checkins (provider, member_id, identifier, checkin_date, source, status)
     VALUES ('totalpass', NULL, 'TP-LOCAL-1', ?, 'extension', 'validated')`,
    [today],
  ).lastInsertRowid;

  const client = new EdgeSyncClient({
    store: edgeStore,
    cloudUrl: 'https://cloud.example',
    token: 'tok',
  });

  const snapshot = {
    today,
    plans: [],
    members: [{ id: 1, name: 'Maria Atualizada', status: 'active' }],
    partnerCheckins: [
      { provider: 'wellhub', member_id: 1, identifier: 'WH-1', checkin_date: today, source: 'sync', status: 'validated', external_id: 'ext-1' },
      { provider: 'wellhub', member_id: null, identifier: 'WH-NOVO', checkin_date: today, source: 'webhook', status: 'validated', external_id: 'ext-2' },
    ],
  };

  client.applySnapshot(snapshot);
  client.applySnapshot(snapshot);

  // Preserva birth_date, phone e document locais quando snapshot omite PII
  const memberAfter = edgeStore.get('SELECT name, document, phone, birth_date FROM members WHERE id = 1');
  assert.equal(memberAfter.name, 'Maria Atualizada');
  assert.equal(memberAfter.document, '12345678901');
  assert.equal(memberAfter.phone, '62999990000');
  assert.equal(memberAfter.birth_date, '1995-05-10');

  // partner_checkins manteve o mesmo ID sem DELETE+INSERT e preservou o check-in local
  const rows = edgeStore.all('SELECT * FROM partner_checkins ORDER BY id ASC');
  assert.equal(rows.length, 3);
  assert.equal(rows.find((r) => r.external_id === 'ext-1')?.id, syncedId, 'ID do check-in existente nao pode mudar (sem burn de AUTOINCREMENT)');
  assert.equal(rows.find((r) => r.identifier === 'TP-LOCAL-1')?.id, localOnlyId, 'Check-in local nao sincronizado deve ser preservado');
});

test('P0-5: ACKs em apply_reader_distance e sync_all_readers, sem mark_exited orfao, pruning de outbox antigo e edge_sync_token via settings', async () => {
  const express = (await import('express')).default;
  const { AccessService } = await import('../src/services/accessService.js');
  const { AuthService } = await import('../src/services/authService.js');
  const { createApiRouter } = await import('../src/routes/api.js');

  const cloudStore = await DatabaseStore.create(null);
  const edgeStore = await DatabaseStore.create(null);
  edgeStore.run("INSERT INTO readers (name, ip, port, direction, active) VALUES ('L1', '192.168.0.10', 80, 'entry', 1)");
  const hub = new EdgeCloudHub(cloudStore);

  // mark_exited nao deve ficar preso em _pendingCommands
  hub.enqueueCommand('mark_exited', { memberId: 1 });
  assert.equal(hub.getStatus().pendingCommands, 0);

  const cmdDist = hub.enqueueCommand('apply_reader_distance', { distanceCm: 120 });
  const cmdSync = hub.enqueueCommand('sync_all_readers', {});
  assert.equal(hub.getStatus().pendingCommands, 2);

  const acked = [];
  let syncedReaders = false;
  let distanceApplied = null;
  const client = new EdgeSyncClient({
    store: edgeStore,
    accessService: {
      controlId: { setFaceDetectionDistanceCm: async (cm) => { distanceApplied = cm; } },
      syncAllReaders: async () => { syncedReaders = true; },
    },
    cloudUrl: 'https://cloud.example',
    token: 'tok',
    fetchFn: async (url, init = {}) => {
      if (url.endsWith('/api/edge/commands/ack')) {
        const { id } = JSON.parse(init.body);
        acked.push(id);
        hub.ackCommand(id);
        return { ok: true, json: async () => ({ ok: true }) };
      }
      return { ok: true, json: async () => ({ plans: [], members: [], results: [] }) };
    },
  });

  await client._handleCommand(cmdDist);
  await client._handleCommand(cmdSync);
  assert.equal(distanceApplied, 120);
  assert.equal(syncedReaders, true);
  assert.deepEqual(acked.sort(), [cmdDist.id, cmdSync.id].sort());
  assert.equal(hub.getStatus().pendingCommands, 0);

  // Pruning de edge_outbox antigo (>7 dias) mantem recentes e pendentes
  edgeStore.run(
    `INSERT INTO edge_outbox (op_id, method, path, synced_at) VALUES ('old-1', 'POST', '/members', datetime('now', 'localtime', '-10 days'))`,
  );
  edgeStore.run(
    `INSERT INTO edge_outbox (op_id, method, path, synced_at) VALUES ('recent-1', 'POST', '/members', datetime('now', 'localtime', '-1 days'))`,
  );
  edgeStore.run(
    `INSERT INTO edge_outbox (op_id, method, path, synced_at) VALUES ('pending-1', 'POST', '/members', NULL)`,
  );
  const pruned = client.pruneSyncedOutbox(7);
  assert.equal(pruned, 1);
  const remainingOps = edgeStore.all('SELECT op_id FROM edge_outbox ORDER BY id ASC').map((r) => r.op_id);
  assert.deepEqual(remainingOps, ['recent-1', 'pending-1']);

  // edge_sync_token salvo apenas em settings funciona no /api/edge/outbox e x-edge-replay-token
  const prevEnvToken = process.env.EDGE_SYNC_TOKEN;
  delete process.env.EDGE_SYNC_TOKEN;
  try {
    cloudStore.updateSettings({ edge_sync_token: 'settings-edge-secret-999' });
    const authService = new AuthService(cloudStore);
    authService.configure({ enabled: true, username: 'admin', password: 'secret-password' });
    const accessService = new AccessService(cloudStore);
    const app = express();
    app.use(express.json());
    app.use('/api', createApiRouter({ store: cloudStore, accessService, authService, edgeCloudHub: hub }));
    const server = await new Promise((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    try {
      const outboxRes = await fetch(`${baseUrl}/api/edge/outbox`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-edge-token': 'settings-edge-secret-999' },
        body: JSON.stringify({
          operations: [{ op_id: 'op-settings-tok', method: 'POST', path: '/plans', body_json: JSON.stringify({ name: 'Plano Edge Tok', duration_days: 30, price_cents: 9900 }) }],
        }),
      });
      assert.equal(outboxRes.status, 200);
      const outboxJson = await outboxRes.json();
      assert.equal(outboxJson.results[0].ok, true);
      assert.ok(cloudStore.get("SELECT id FROM plans WHERE name = 'Plano Edge Tok'"));
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  } finally {
    if (prevEnvToken !== undefined) process.env.EDGE_SYNC_TOKEN = prevEnvToken;
  }
});

test('EdgeSyncClient: partner_checkins sem member_id nao duplica linha local vinculada, pruneSyncedOutbox nao escreve em disco sem linhas antigas e token com espacos usa settings', async () => {
  const edgeStore = await DatabaseStore.create(null);
  const plan = edgeStore.get('SELECT id FROM plans ORDER BY id ASC LIMIT 1');
  const today = new Date().toLocaleDateString('sv-SE', { timeZone: 'America/Sao_Paulo' });
  const mId = edgeStore.run(
    "INSERT INTO members (name, access_role, plan_id, status, partner_provider) VALUES ('Julia Wellhub', 'student', ?, 'active', 'wellhub')",
    [plan.id],
  ).lastInsertRowid;

  // Check-in local ja vinculado ao member_id sem external_id
  const localCheckinId = edgeStore.run(
    `INSERT INTO partner_checkins (provider, member_id, identifier, checkin_date, source, status)
     VALUES ('wellhub', ?, 'Julia Wellhub', ?, 'extension', 'validated')`,
    [mId, today],
  ).lastInsertRowid;

  const client = new EdgeSyncClient({
    store: edgeStore,
    accessService: { getMember: () => null },
    cloudUrl: 'https://cloud.example',
    token: 'tok',
  });

  // Snapshot da nuvem chega com member_id = null e mesmo identifier -> deve reconciliar sem duplicar e preservar member_id local
  client.applySnapshot({
    today,
    plans: [],
    members: [],
    partnerCheckins: [
      { provider: 'wellhub', member_id: null, identifier: '  julia wellhub ', checkin_date: today, source: 'webhook', status: 'validated', external_id: 'ext-julia-1' },
    ],
    settings: {},
  });

  const rows = edgeStore.all('SELECT * FROM partner_checkins WHERE checkin_date = ? ORDER BY id ASC', [today]);
  assert.equal(rows.length, 1, 'Nao deve duplicar check-in local vinculado quando nuvem envia member_id null');
  assert.equal(rows[0].id, localCheckinId);
  assert.equal(rows[0].member_id, mId);
  assert.equal(rows[0].external_id, 'ext-julia-1');

  // pruneSyncedOutbox nao deve invocar store.run nem store.runDeferred quando nao ha linhas antigas
  let writeCalls = 0;
  const origRun = edgeStore.run.bind(edgeStore);
  const origRunDeferred = edgeStore.runDeferred.bind(edgeStore);
  edgeStore.run = (...args) => { writeCalls += 1; return origRun(...args); };
  edgeStore.runDeferred = (...args) => { writeCalls += 1; return origRunDeferred(...args); };
  try {
    const removed = client.pruneSyncedOutbox(7);
    assert.equal(removed, 0);
    assert.equal(writeCalls, 0, 'pruneSyncedOutbox com 0 linhas antigas nao deve disparar escrita/fsync');
  } finally {
    edgeStore.run = origRun;
    edgeStore.runDeferred = origRunDeferred;
  }

  // edgeSyncToken com apenas espacos deve cair no fallback de settings.edge_sync_token
  edgeStore.updateSettings({ edge_sync_token: 'fallback-secret-123' });
  const hub = new EdgeCloudHub(edgeStore);
  const app = express();
  app.use(express.json());
  app.use('/api', createApiRouter({ store: edgeStore, accessService: new AccessService(edgeStore), edgeCloudHub: hub, edgeSyncToken: '   ' }));
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  try {
    const snapRes = await fetch(`${baseUrl}/api/edge/snapshot`, {
      headers: { 'x-edge-token': 'fallback-secret-123' },
    });
    assert.equal(snapRes.status, 200);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('P1-2: SSE /api/edge/commands trata falha em res.write sem derrubar o servidor e limpa assinatura', async () => {
  const store = await DatabaseStore.create(null);
  const hub = new EdgeCloudHub(store);
  const router = createApiRouter({ store, accessService: new AccessService(store), edgeCloudHub: hub, edgeSyncToken: 'sse-tok' });

  const layer = router.stack.find((l) => l.route?.path === '/edge/commands');
  assert.ok(layer, 'Rota /edge/commands deve existir');
  const sseHandler = layer.route.stack[layer.route.stack.length - 1].handle;

  const reqListeners = new Map();
  const resListeners = new Map();
  let writes = 0;
  const fakeReq = {
    on(ev, fn) { reqListeners.set(ev, fn); },
  };
  const fakeRes = {
    writableEnded: false,
    destroyed: false,
    set() {},
    flushHeaders() {},
    on(ev, fn) { resListeners.set(ev, fn); },
    write() {
      writes += 1;
      if (writes >= 2) throw new Error('EPIPE broken pipe');
    },
  };

  sseHandler(fakeReq, fakeRes);
  assert.equal(hub.getStatus().connectedClients, 1);

  // Enfileirar comando dispara res.write que lanca EPIPE -> safeSseWrite captura e limpa assinatura
  assert.doesNotThrow(() => {
    hub.enqueueCommand('sync_needed', {});
  });
  assert.equal(hub.getStatus().connectedClients, 0);
});

test('Stage 2: Delta Sync evita trafegar/gravar alunos inalterados e zero-change pula transaction()', async () => {
  const cloudStore = await DatabaseStore.create(null);
  cloudStore.updateSettings({ tolerance_days: '3', antipassback_minutes: '5' });
  cloudStore.run("INSERT INTO plans (name, duration_days, price_cents) VALUES ('Mensal', 30, 10000)");
  cloudStore.run(
    "INSERT INTO members (name, access_role, plan_id, status, valid_until, updated_at) VALUES ('Aluno Um', 'student', 1, 'active', '2026-12-31', '2026-12-01 10:00:00')",
  );
  cloudStore.run(
    "INSERT INTO members (name, access_role, plan_id, status, valid_until, updated_at) VALUES ('Aluno Dois', 'student', 1, 'active', '2026-12-31', '2026-12-01 10:00:00')",
  );

  const hub = new EdgeCloudHub(cloudStore);
  const edgeStore = await DatabaseStore.create(null);
  const pulledUrls = [];

  const client = new EdgeSyncClient({
    store: edgeStore,
    accessService: { releaseTurnstile: async () => ({}) },
    cloudUrl: 'https://cloud.example',
    token: 'tok',
    fetchFn: async (url) => {
      pulledUrls.push(url);
      const u = new URL(url);
      const snap = hub.getSnapshot({
        since: u.searchParams.get('since'),
        knownCount: u.searchParams.get('knownCount'),
        knownIdSum: u.searchParams.get('knownIdSum'),
      });
      return { ok: true, json: async () => snap };
    },
  });

  // 1) Primeiro pull: full snapshot
  await client.pullSnapshot();
  assert.equal(edgeStore.all('SELECT id FROM members').length, 2);

  // 2) Segundo pull sem alteracoes: retorna delta vazio e NAO abre transacao no Edge
  let txCount = 0;
  const origTx = edgeStore.transaction.bind(edgeStore);
  edgeStore.transaction = (work) => { txCount += 1; return origTx(work); };
  cloudStore.run(
    "UPDATE members SET status = 'blocked', updated_at = '2026-12-01 10:00:00' WHERE id = 2",
  );
  // Volta para o mesmo estado para simular poll delta sem mudancas
  cloudStore.run(
    "UPDATE members SET status = 'active', updated_at = '2026-12-01 10:00:00' WHERE id = 2",
  );
  await client.pullSnapshot();
  assert.match(pulledUrls[1], /since=/);

  // Pull com updated_at > cursor retorna APENAS o aluno alterado (1 em vez de 2)
  cloudStore.run(
    "UPDATE members SET status = 'blocked', updated_at = '2026-12-05 12:00:00' WHERE id = 2",
  );
  await client.pullSnapshot();
  assert.equal(edgeStore.get('SELECT status FROM members WHERE id = 2').status, 'blocked');

  // Pull subsequente sem novos changes apos cursor atualizar -> 0 transacoes
  txCount = 0;
  cloudStore.run(
    "UPDATE members SET updated_at = '2026-12-04 09:00:00' WHERE id = 1",
  );
  await client.pullSnapshot();
  assert.equal(txCount, 0, 'Delta sem alteracoes nao deve disparar transacao/save em disco');
  edgeStore.transaction = origTx;
});

test('Sincronizacao bidirecional de fotos Nuvem <-> Edge: baixa fotos da nuvem e envia fotos faltantes do Edge', async () => {
  const cloudStore = await DatabaseStore.create(null);
  const edgeStore = await DatabaseStore.create(null);
  const sampleDataUrl = 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AVN//2Q==';

  const plan = cloudStore.run("INSERT INTO plans (name, duration_days, price_cents) VALUES ('Mensal', 30, 10000)").lastInsertRowid;
  const mCloudPhoto = cloudStore.run(
    "INSERT INTO members (name, plan_id, status, valid_until, profile_photo) VALUES ('Aluna Nuvem', ?, 'active', '2026-12-30', ?)",
    [plan, sampleDataUrl],
  ).lastInsertRowid;
  const mEdgePhoto = cloudStore.run(
    "INSERT INTO members (name, plan_id, status, valid_until, profile_photo) VALUES ('Aluno Edge', ?, 'active', '2026-12-30', NULL)",
    [plan],
  ).lastInsertRowid;

  const hub = new EdgeCloudHub(cloudStore);
  const client = new EdgeSyncClient({
    store: edgeStore,
    cloudUrl: 'https://cloud.example',
    token: 'tok',
    fetchFn: async (url, init = {}) => {
      const u = new URL(url);
      if (u.pathname === '/api/edge/snapshot') {
        return {
          ok: true,
          json: async () => hub.getSnapshot({
            since: u.searchParams.get('since'),
            knownCount: u.searchParams.get('knownCount'),
            knownIdSum: u.searchParams.get('knownIdSum'),
          }),
        };
      }
      if (u.pathname === '/api/edge/member-photos' && (!init.method || init.method === 'GET')) {
        const ids = String(u.searchParams.get('ids') || '').split(',').map(Number).filter(Boolean);
        return { ok: true, json: async () => hub.exportMemberPhotos(ids) };
      }
      if (u.pathname === '/api/edge/member-photos' && init.method === 'POST') {
        const body = JSON.parse(init.body);
        const result = hub.ingestMemberPhotos(body.photos);
        return { ok: true, json: async () => result };
      }
      return { ok: true, json: async () => ({}) };
    },
  });

  // Sem foto local inicialmente para ambos no Edge
  await client.pullSnapshot();
  // Coloca foto local para mEdgePhoto apenas no Edge
  edgeStore.run('UPDATE members SET profile_photo = ? WHERE id = ?', [sampleDataUrl, mEdgePhoto]);

  // Novo ciclo: Edge detecta mCloudPhoto falta localmente e mEdgePhoto falta na nuvem
  await client.syncOnce();

  assert.equal(
    edgeStore.get('SELECT profile_photo FROM members WHERE id = ?', [mCloudPhoto])?.profile_photo,
    sampleDataUrl,
    'Edge deve baixar foto que existia apenas na nuvem',
  );
  assert.equal(
    cloudStore.get('SELECT profile_photo FROM members WHERE id = ?', [mEdgePhoto])?.profile_photo,
    sampleDataUrl,
    'Nuvem deve receber foto que existia apenas no Edge',
  );

  // Aluno ja tem foto antiga no Edge e troca de foto no Portal do Aluno (Nuvem) -> Edge sobrescreve foto de exibicao sem tocar no FaceID
  const newPortalPhoto = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAADklEQVQI12P4z8DwHwAFAAH/VscvDQAAAABJRU5ErkJggg==';
  cloudStore.run(
    "UPDATE members SET profile_photo = ?, profile_photo_updated_at = '2099-01-01 12:00:00', updated_at = '2099-01-01 12:00:00' WHERE id = ?",
    [newPortalPhoto, mCloudPhoto],
  );
  await client.syncOnce();
  assert.equal(
    edgeStore.get('SELECT profile_photo FROM members WHERE id = ?', [mCloudPhoto])?.profile_photo,
    newPortalPhoto,
    'Edge deve atualizar profile_photo quando aluno muda foto no Portal do Aluno mesmo ja tendo foto antiga',
  );
});

test('Edge applySnapshot transfere controlid_user_id apos mesclagem sem erro UNIQUE constraint', async () => {
  const edgeStore = await DatabaseStore.create(null);
  edgeStore.run(
    "INSERT INTO members (id, name, status, controlid_user_id, face_registered) VALUES (6777, 'Celma', 'active', 6777, 0)",
  );
  edgeStore.run(
    "INSERT INTO members (id, name, status, controlid_user_id, face_registered) VALUES (6871, 'Selma', 'blocked', 6871, 1)",
  );

  const client = new EdgeSyncClient({ store: edgeStore, cloudUrl: 'http://localhost:3999', token: 'tok' });
  client.applySnapshot({
    delta: true,
    members: [
      { id: 6777, name: 'Celma', status: 'active', controlid_user_id: 6871, face_registered: 1, updated_at: '2026-12-15 19:00:00' },
    ],
  });

  assert.equal(edgeStore.get('SELECT controlid_user_id FROM members WHERE id = 6777')?.controlid_user_id, 6871);
  assert.equal(edgeStore.get('SELECT controlid_user_id FROM members WHERE id = 6871')?.controlid_user_id, null);
});




