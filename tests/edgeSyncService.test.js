import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseStore } from '../src/db.js';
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

  try {
    const store1 = await DatabaseStore.create(dbPath);
    store1.run("INSERT INTO members (name, document, status) VALUES ('Aluno Resiliente', '11122233344', 'active')");
    store1.save();

    // Cria backup valido e depois corrompe o arquivo principal (simulando queda de energia)
    const backupPath = path.join(backupsDir, 'acesso-latest-good.sqlite');
    fs.copyFileSync(dbPath, backupPath);
    fs.writeFileSync(dbPath, Buffer.from('CORRUPTED-BY-POWER-LOSS-0000'));

    const recoveredStore = await DatabaseStore.create(dbPath);
    assert.equal(recoveredStore.recoveredFromBackup, backupPath);
    const member = recoveredStore.get("SELECT name, document FROM members WHERE document = '11122233344'");
    assert.equal(member?.name, 'Aluno Resiliente');

    const quarantined = fs.readdirSync(tmpDir).filter((f) => f.startsWith('acesso.sqlite.corrupted-'));
    assert.equal(quarantined.length, 1);
  } finally {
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


