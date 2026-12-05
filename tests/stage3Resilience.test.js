import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseStore } from '../src/db.js';
import { syncPhotosBackupDir } from '../src/photoStorage.js';
import { HardwareMonitor } from '../src/services/hardwareMonitor.js';
import { DeviceService } from '../src/services/deviceService.js';
import { AccessService } from '../src/services/accessService.js';
import { AuditService } from '../src/services/auditService.js';
import { ToletusClient } from '../src/services/toletusClient.js';
import { formatHardwareAlertNotification, formatHardwareRestoredNotification } from '../src/services/desktopNotifier.js';

test('Stage3: syncPhotosBackupDir usa hardlink/incremental sem duplicar espaco e remove fotos obsoletas', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's3-photos-bkp-'));
  try {
    const src = path.join(dir, 'photos');
    const bkp1 = path.join(dir, 'b1.photos');
    const bkp2 = path.join(dir, 'b2.photos');
    fs.mkdirSync(src, { recursive: true });
    fs.writeFileSync(path.join(src, 'profile_1.jpg'), Buffer.from('photo-one-bytes'));
    fs.writeFileSync(path.join(src, 'profile_2.jpg'), Buffer.from('photo-two-bytes'));

    const res1 = syncPhotosBackupDir(src, bkp1);
    assert.equal(res1.linked + res1.copied, 2);
    assert.equal(fs.existsSync(path.join(bkp1, 'profile_1.jpg')), true);

    // Segundo sync sem alteracoes deve pular arquivos identicos
    const res1Repeat = syncPhotosBackupDir(src, bkp1);
    assert.equal(res1Repeat.skipped, 2);
    assert.equal(res1Repeat.copied, 0);

    // Remover foto na origem remove do espelho no backup
    fs.unlinkSync(path.join(src, 'profile_2.jpg'));
    const resClean = syncPhotosBackupDir(src, bkp1);
    assert.equal(resClean.removed, 1);
    assert.equal(fs.existsSync(path.join(bkp1, 'profile_2.jpg')), false);

    // Hardlink entre src e bkp2 compartilha inode no NTFS/ext4 quando suportado
    syncPhotosBackupDir(src, bkp2);
    const sSrc = fs.statSync(path.join(src, 'profile_1.jpg'));
    const sBkp2 = fs.statSync(path.join(bkp2, 'profile_1.jpg'));
    assert.equal(sSrc.size, sBkp2.size);
    if (sSrc.ino && sBkp2.ino) {
      assert.equal(sSrc.ino, sBkp2.ino);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Stage3: HardwareMonitor alerta apos 2 falhas seguidas (sem WhatsApp) e notifica restauracao ao voltar', async () => {
  const store = await DatabaseStore.create();
  store.updateSettings({ controlid_mock_mode: 'false' });
  const fakeControlId = {
    forDevice: () => fakeControlId,
    async requestJson() {
      if (!readerOnline) throw new Error('EHOSTUNREACH 192.168.0.129');
      return { groups: [] };
    },
  };
  const fakeToletus = new ToletusClient(() => store.getSettings());
  fakeToletus.testConnection = async () => {
    if (!turnstileOnline) throw new Error('Timeout catraca 242');
    fakeToletus._markSuccess('192.168.100.242', 7878);
    return { ok: true, protocol: 'litenet2-tcp' };
  };

  const deviceService = new DeviceService(store, fakeControlId, fakeToletus);
  const accessService = new AccessService(store, fakeControlId, fakeToletus);
  const alerts = [];
  const restored = [];
  const sseEvents = [];
  accessService.onHardwareAlert((type, payload) => sseEvents.push({ type, payload }));

  const monitor = new HardwareMonitor({
    store,
    deviceService,
    controlId: fakeControlId,
    toletus: fakeToletus,
    accessService,
    desktopNotifier: {
      notifyHardwareAlert: (ev) => alerts.push(ev),
      notifyHardwareRestored: (ev) => restored.push(ev),
      notifyOfflineAlert: () => {},
      notifyOnlineRestored: () => {},
    },
    port: 3000,
  });

  let readerOnline = false;
  let turnstileOnline = false;

  // 1a verificacao: ainda em histerese (nao dispara popup na primeira oscilacao)
  const r1 = await monitor.runCheck();
  assert.equal(r1.readerConnected, false);
  assert.equal(r1.turnstileConnected, false);
  assert.equal(alerts.length, 0);

  // 2a verificacao seguida offline (~60s): dispara alerta desktop + SSE
  const r2 = await monitor.runCheck();
  assert.equal(alerts.length, 2);
  assert.ok(r2.alerts.some((a) => a.kind === 'reader'));
  assert.ok(r2.alerts.some((a) => a.kind === 'turnstile'));
  assert.ok(sseEvents.some((e) => e.type === 'hardware_alert'));

  // Ao voltar online, emite notificacao de recuperacao
  readerOnline = true;
  turnstileOnline = true;
  const r3 = await monitor.runCheck();
  assert.equal(r3.readerConnected, true);
  assert.equal(r3.turnstileConnected, true);
  assert.equal(r3.alerts.length, 0);
  assert.equal(restored.length, 2);
});

test('Stage3: AuditService.list suporta filtros por categoria e pesquisa textual', async () => {
  const store = await DatabaseStore.create();
  const audit = new AuditService(store);
  audit.log({ actorUser: 'joao', actorRole: 'reception', action: 'access.manual_release', entity: 'turnstile', entityId: '2', details: { reason: 'Botao recepcao' } });
  audit.log({ actorUser: 'maria', actorRole: 'admin', action: 'payment.refund', entity: 'payment', entityId: '15', details: { amount: 12000 } });
  audit.log({ actorUser: 'ana', actorRole: 'admin', action: 'member.update', entity: 'member', entityId: '99', details: { valid_until: '2027-01-10' } });

  const manual = audit.list({ category: 'manual_release' });
  assert.equal(manual.length, 1);
  assert.equal(manual[0].actor_user, 'joao');

  const refunds = audit.list({ category: 'refunds' });
  assert.equal(refunds.length, 1);
  assert.equal(refunds[0].action, 'payment.refund');

  const byText = audit.list({ search: '2027-01-10' });
  assert.equal(byText.length, 1);
  assert.equal(byText[0].entity_id, '99');
});

test('Stage3: ToletusClient.getTurnstileTelemetry e formatadores de alerta desktop funcionam corretamente', () => {
  const client = new ToletusClient(() => ({ toletus_ip: '192.168.100.243', toletus_port: '7878', toletus_enabled: 'true' }));
  client._bumpTelemetry('192.168.100.243', { reconnectCount: 2, queuedReleasesCount: 3, lastConnectedAt: Date.now() });
  client._ipToSerial.set('192.168.100.243', '26T00877');
  const tel = client.getTurnstileTelemetry('192.168.100.243', 7878);
  assert.equal(tel.protocol, 'litenet3-ws');
  assert.equal(tel.reconnectCount, 2);
  assert.equal(tel.queuedReleasesCount, 3);

  const alertMsg = formatHardwareAlertNotification({ deviceName: 'Catraca 2', ip: '192.168.100.243', error: 'Sem resposta', offlineSeconds: 60, port: 3000 });
  assert.equal(alertMsg.level, 'error');
  assert.match(alertMsg.title, /Hardware offline/);
  assert.match(alertMsg.body, /192\.168\.100\.243/);

  const restMsg = formatHardwareRestoredNotification({ deviceName: 'Catraca 2', ip: '192.168.100.243' });
  assert.equal(restMsg.level, 'info');
  assert.match(restMsg.title, /reconectado/);
});

test('Stage3: ControlIdClient.forDevice ignora senha mascarada ****** e preserva credencial real', async () => {
  const { ControlIdClient } = await import('../src/services/controlIdClient.js');
  const root = new ControlIdClient(() => ({
    controlid_ip: '192.168.0.129',
    controlid_port: '81',
    controlid_user: 'admin',
    controlid_password: 'real-password',
  }));
  const maskedOverride = root.forDevice({ id: 1, ip: '192.168.0.129', port: 81, username: 'admin', password: '******' });
  assert.equal(maskedOverride.getConfig().password, 'real-password');
  const explicitOverride = root.forDevice({ id: 1, ip: '192.168.0.129', port: 81, username: 'admin', password: 'custom-reader-password' });
  assert.equal(explicitOverride.getConfig().password, 'custom-reader-password');
  // Chamada subsequente mascarada nao deve apagar a senha real em cache
  const subsequentMasked = root.forDevice({ id: 1, ip: '192.168.0.129', port: 81, username: 'admin', password: '******' });
  assert.equal(subsequentMasked.getConfig().password, 'custom-reader-password');
});
