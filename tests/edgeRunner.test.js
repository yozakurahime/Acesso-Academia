import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { checkAndApplyGitUpdate } from '../src/edge-runner.js';

test('checkAndApplyGitUpdate returns up_to_date when HEAD equals origin/main', async () => {
  const calls = [];
  const runCmd = async (cmd, args) => {
    calls.push([cmd, ...args]);
    if (args[0] === 'rev-parse') return { stdout: 'abc1234', stderr: '' };
    return { stdout: '', stderr: '' };
  };

  const res = await checkAndApplyGitUpdate({ runCmd });
  assert.equal(res.updated, false);
  assert.equal(res.reason, 'up_to_date');
  assert.equal(calls.length, 3);
});

test('checkAndApplyGitUpdate pulls changes and detects selfChanged + depsChanged', async () => {
  const calls = [];
  const runCmd = async (cmd, args) => {
    calls.push([cmd, ...args]);
    if (args[0] === 'rev-parse' && args[1] === 'HEAD') {
      const pullDone = calls.some((c) => c[1] === 'pull');
      return { stdout: pullDone ? 'def5678' : 'abc1234', stderr: '' };
    }
    if (args[0] === 'rev-parse' && args[1] === 'origin/main') {
      return { stdout: 'def5678', stderr: '' };
    }
    if (args[0] === 'diff') {
      return { stdout: 'src/edge-runner.js\npackage.json\n', stderr: '' };
    }
    return { stdout: '', stderr: '' };
  };

  const res = await checkAndApplyGitUpdate({ runCmd });
  assert.equal(res.updated, true);
  assert.equal(res.oldHead, 'abc1234');
  assert.equal(res.newHead, 'def5678');
  assert.equal(res.depsChanged, true);
  assert.equal(res.selfChanged, true);
  assert.ok(calls.some((c) => c[1] === 'install' && c[2] === '--omit=dev'));
});

test('P1-2: checkAndApplyGitUpdate nao reinicia quando newHead === localHead apos git pull', async () => {
  const runCmd = async (_cmd, args) => {
    if (args[0] === 'rev-parse' && args[1] === 'HEAD') {
      return { stdout: 'abc1234', stderr: '' };
    }
    if (args[0] === 'rev-parse' && args[1] === 'origin/main') {
      return { stdout: 'def5678', stderr: '' };
    }
    return { stdout: '', stderr: '' };
  };

  const res = await checkAndApplyGitUpdate({ runCmd });
  assert.equal(res.updated, false);
  assert.equal(res.reason, 'no_change');
});

test('P1-2: EdgeRunner.stopServer envia shutdown gracioso via IPC antes de encerrar o processo', async () => {
  const { EventEmitter } = await import('node:events');
  const { EdgeRunner } = await import('../src/edge-runner.js');

  const runner = new EdgeRunner();
  const fakeChild = new EventEmitter();
  fakeChild.exitCode = null;
  fakeChild.connected = true;
  fakeChild.pid = 999999;
  const sentMessages = [];
  let killCalled = false;
  fakeChild.send = (msg) => {
    sentMessages.push(msg);
    setTimeout(() => {
      fakeChild.exitCode = 0;
      fakeChild.emit('exit', 0, null);
    }, 10);
  };
  fakeChild.kill = () => {
    killCalled = true;
  };

  runner.child = fakeChild;
  await runner.stopServer();

  assert.deepEqual(sentMessages, [{ type: 'shutdown' }]);
  assert.equal(runner.child, null);
  if (process.platform === 'win32') {
    assert.equal(killCalled, false, 'No Windows, IPC shutdown bem-sucedido nao deve chamar child.kill');
  }
});

test('P1-2/P1-3 integracao: src/server.js em EDGE_ROLE=edge encerra via IPC com SSE aberto em <2s e salva SQLite', async () => {
  const freePort = await new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const p = srv.address().port;
      srv.close(() => resolve(p));
    });
  });
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oxigenio-edge-ipc-'));
  const child = spawn(process.execPath, ['src/server.js'], {
    cwd: process.cwd(),
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    env: {
      ...process.env,
      NODE_ENV: 'test',
      PORT: String(freePort),
      CONTROLID_CALLBACK_PORT: String(freePort),
      DATA_DIR: tmpDir,
      EDGE_ROLE: 'edge',
      EDGE_CLOUD_URL: '',
      EDGE_SYNC_TOKEN: '',
      OXIGENIO_DESKTOP_NOTIFICATIONS: '0',
      OXIGENIO_GLOBAL_HOTKEY: '0',
    },
  });

  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => { stdout += String(chunk); });
  child.stderr.on('data', (chunk) => { stderr += String(chunk); });

  const sseAbort = new AbortController();
  try {
    const deadline = Date.now() + 10_000;
    let ready = false;
    while (Date.now() < deadline) {
      try {
        const r = await fetch(`http://127.0.0.1:${freePort}/favicon.ico`);
        if (r.ok) {
          ready = true;
          break;
        }
      } catch {}
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(ready, true, `Servidor edge nao respondeu no prazo. stdout=${stdout} stderr=${stderr}`);
    assert.match(stdout, /\(modo: edge\)/);
    assert.doesNotMatch(stdout, /\[STARTUP\]/, 'Modo edge nao deve rodar cron de vencimento da nuvem');

    // Mantem conexao SSE aberta durante o shutdown para validar closeAllConnections()
    fetch(`http://127.0.0.1:${freePort}/api/turnstile/events`, { signal: sseAbort.signal }).catch(() => {});
    await new Promise((r) => setTimeout(r, 150));

    const t0 = Date.now();
    child.send({ type: 'shutdown' });
    const exitCode = await new Promise((resolve) => {
      const t = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch {}
        resolve(-1);
      }, 4000);
      child.once('exit', (code) => {
        clearTimeout(t);
        resolve(code);
      });
    });
    const elapsedMs = Date.now() - t0;
    assert.equal(exitCode, 0, `Shutdown IPC deve sair com codigo 0 (stderr=${stderr})`);
    assert.ok(elapsedMs < 2000, `Shutdown com SSE aberto deveria ser imediato (<2000ms), levou ${elapsedMs}ms`);
    assert.equal(fs.existsSync(path.join(tmpDir, 'acesso.sqlite')), true, 'Banco SQLite deve estar persistido no disco');
  } finally {
    sseAbort.abort();
    if (child.exitCode === null) {
      try { child.kill('SIGKILL'); } catch {}
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
