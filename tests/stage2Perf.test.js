import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import express from 'express';
import { DatabaseStore } from '../src/db.js';
import { AccessService } from '../src/services/accessService.js';
import { ControlIdClient } from '../src/services/controlIdClient.js';
import { GymService } from '../src/services/gymService.js';
import { StudentPortalService } from '../src/services/studentPortalService.js';
import { OnlineSalesBotService } from '../src/services/onlineSalesBotService.js';
import { GatewayService } from '../src/services/gatewayService.js';
import { gzipMiddleware } from '../src/compression.js';

const BIG_JPEG_B64 = Buffer.alloc(16 * 1024, 0x41).toString('base64');
const BIG_JPEG_DATA_URL = `data:image/jpeg;base64,${BIG_JPEG_B64}`;

test('Stage 2: DatabaseStore migra profile_photo para disco e StudentPortalService/AccessService servem de disco sem inchar SQLite', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ox-stage2-photo-'));
  const dbPath = path.join(dir, 'acesso.sqlite');

  try {
    const store1 = await DatabaseStore.create(dbPath);
    const access1 = new AccessService(store1, new ControlIdClient(() => ({ controlid_mock_mode: 'true' })));
    const plan = access1.listPlans()[0];
    const m = await access1.createMember({
      name: 'Aluno Foto Disco',
      document: '52998224725',
      phone: '64999998888',
      plan_id: plan.id,
    });

    // Simula legado: base64 inline gravado diretamente na tabela members
    store1.run('UPDATE members SET profile_photo = ? WHERE id = ?', [BIG_JPEG_DATA_URL, m.id]);
    const bloatedBytes = fs.statSync(dbPath).size;
    store1.db.close();

    // Reabre store -> migrateMemberProfilePhotosToDisk extrai para data/photos e roda VACUUM
    const store2 = await DatabaseStore.create(dbPath);
    try {
      const migratedBytes = fs.statSync(dbPath).size;
      assert.ok(migratedBytes < bloatedBytes, `Esperava redução após VACUUM (${migratedBytes} < ${bloatedBytes})`);

      const rawRow = store2.get('SELECT profile_photo FROM members WHERE id = ?', [m.id]);
      assert.equal(rawRow.profile_photo, `file:profile_${m.id}.jpg`);
      assert.ok(fs.existsSync(path.join(dir, 'photos', `profile_${m.id}.jpg`)));

      const access2 = new AccessService(store2, new ControlIdClient(() => ({ controlid_mock_mode: 'true' })));
      const buf = await access2.getMemberPhoto(m.id);
      assert.ok(Buffer.isBuffer(buf) && buf.length === 16 * 1024);

      const portal = new StudentPortalService(store2, new GymService(store2));
      const dashWithPhoto = portal.getStudentProfile(m.id);
      assert.equal(dashWithPhoto.member.profile_photo, BIG_JPEG_DATA_URL);
      const dashNoPhoto = portal.getStudentProfile(m.id, { includePhoto: false });
      assert.equal(dashNoPhoto.member.profile_photo, null);

      // Troca para null apaga arquivo do disco
      portal.updateProfilePhoto(m.id, null);
      assert.equal(fs.existsSync(path.join(dir, 'photos', `profile_${m.id}.jpg`)), false);
      assert.equal(store2.get('SELECT profile_photo FROM members WHERE id = ?', [m.id]).profile_photo, null);
    } finally {
      store2.db.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Stage 2: OnlineSalesBotService resolve telefone 9o digito, CPF e nome acentuado sem SELECT * FROM members', async () => {
  const store = await DatabaseStore.create(null);
  const access = new AccessService(store, new ControlIdClient(() => ({ controlid_mock_mode: 'true' })));
  const plan = access.listPlans()[0];
  const m = await access.createMember({
    name: 'João Paulo Oliveira',
    document: '52998224725',
    phone: '64998765432',
    plan_id: plan.id,
  });

  const sqlQueries = [];
  const origAll = store.all.bind(store);
  store.all = (sql, params) => {
    sqlQueries.push(String(sql));
    return origAll(sql, params);
  };

  const bot = new OnlineSalesBotService(store, {
    gatewayService: new GatewayService(store, access),
    accessService: access,
  });

  const byPhone = bot._findStudentsByPhone('556498765432');
  assert.equal(byPhone.length, 1);
  assert.equal(byPhone[0].id, m.id);

  const byCpf = bot._findMembersByQuery('52998224725');
  assert.equal(byCpf.length, 1);
  assert.equal(byCpf[0].id, m.id);

  const byName = bot._findMembersByQuery('joao paulo oliveira');
  assert.equal(byName.length, 1);
  assert.equal(byName[0].id, m.id);

  const fullStarScans = sqlQueries.filter((s) => /SELECT\s+\*\s+FROM\s+members\b/i.test(s));
  assert.equal(fullStarScans.length, 0, `Nao deve fazer SELECT * FROM members (achou: ${fullStarScans.join(' | ')})`);
});

test('Stage 2: gzipMiddleware comprime JSON grande, preserva payload pequeno e nao comprime SSE/imagens', async () => {
  const app = express();
  app.use(gzipMiddleware({ thresholdBytes: 1024 }));
  app.get('/big', (_req, res) => {
    res.json({ items: Array.from({ length: 200 }, (_, i) => ({ id: i, label: 'Academia Oxigenio Item ' + i })) });
  });
  app.get('/small', (_req, res) => {
    res.json({ ok: true });
  });
  app.get('/img', (_req, res) => {
    res.type('image/jpeg').send(Buffer.alloc(4096, 0x7a));
  });
  app.get('/sse', (_req, res) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.flushHeaders();
    res.write('data: {"ok":true}\n\n');
    res.end();
  });
  app.get('/stream-big', async (_req, res) => {
    const { Readable } = await import('node:stream');
    res.setHeader('Content-Type', 'application/javascript; charset=UTF-8');
    const bigText = 'const x = "' + 'A'.repeat(250_000) + '";\n';
    Readable.from([bigText]).pipe(res);
  });

  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const port = server.address().port;

  try {
    // 1) JSON grande com Accept-Encoding: gzip (node fetch descompacta automaticamente, entao usamos http raw)
    const rawHttp = await import('node:http');
    const getRaw = (p, acceptEncoding = 'gzip') => new Promise((resolve, reject) => {
      const req = rawHttp.default.request(
        { hostname: '127.0.0.1', port, path: p, headers: { 'Accept-Encoding': acceptEncoding } },
        (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => resolve({ headers: res.headers, body: Buffer.concat(chunks) }));
        },
      );
      req.on('error', reject);
      req.end();
    });

    const bigRes = await getRaw('/big', 'gzip');
    assert.equal(bigRes.headers['content-encoding'], 'gzip');
    assert.match(String(bigRes.headers.vary || ''), /Accept-Encoding/i);
    const decoded = JSON.parse(zlib.gunzipSync(bigRes.body).toString('utf8'));
    assert.equal(decoded.items.length, 200);

    const smallRes = await getRaw('/small', 'gzip');
    assert.equal(smallRes.headers['content-encoding'], undefined);
    assert.deepEqual(JSON.parse(smallRes.body.toString('utf8')), { ok: true });

    const imgRes = await getRaw('/img', 'gzip');
    assert.equal(imgRes.headers['content-encoding'], undefined);
    assert.equal(imgRes.body.length, 4096);

    const sseRes = await getRaw('/sse', 'gzip');
    assert.equal(sseRes.headers['content-encoding'], undefined);
    assert.equal(sseRes.body.toString('utf8'), 'data: {"ok":true}\n\n');

    const streamBig = await getRaw('/stream-big', 'gzip');
    assert.equal(streamBig.headers['content-encoding'], 'gzip');
    const decodedStream = zlib.gunzipSync(streamBig.body).toString('utf8');
    assert.equal(decodedStream.length, 250_014);
  } finally {
    await new Promise((r) => server.close(r));
  }
});
