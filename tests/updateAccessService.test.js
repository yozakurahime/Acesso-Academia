import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { UpdateAccessService, generateOpenSshKeyPair, parseGithubRepo } from '../src/services/updateAccessService.js';

const SSHD = '/usr/sbin/sshd';
const hasSshd = process.platform === 'linux' && fs.existsSync(SSHD) && process.getuid() === 0;

test('parseGithubRepo reconhece os formatos do GitHub e recusa outros enderecos', () => {
  for (const url of [
    'https://github.com/dono/Repo-1.git', 'https://github.com/dono/Repo-1', 'https://token@github.com/dono/Repo-1.git',
    'git@github.com:dono/Repo-1.git', 'ssh://git@ssh.github.com:443/dono/Repo-1.git',
  ]) assert.equal(parseGithubRepo(url), 'dono/Repo-1', url);
  for (const url of ['', 'https://gitlab.com/dono/repo.git', 'https://github.com.evil.com/a/b', 'https://github.com/a']) {
    assert.equal(parseGithubRepo(url), null, url);
  }
});

test('a chave gerada e aceita pelo OpenSSH', (t) => {
  if (spawnSync('ssh-keygen', ['-?']).error) return t.skip('ssh-keygen ausente');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oxigenio-chave-'));
  try {
    for (const comment of ['a', 'servidor-academia', 'computador-academia']) {
      const pair = generateOpenSshKeyPair(comment);
      const file = path.join(dir, comment);
      fs.writeFileSync(file, pair.privateKey, { mode: 0o600 });
      assert.equal(execFileSync('ssh-keygen', ['-y', '-f', file], { encoding: 'utf8' }).trim(), pair.publicKey);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('pasta sem git nao gera chave', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oxigenio-semgit-'));
  try {
    const status = await new UpdateAccessService({ rootDir: dir, label: 'x' }).check();
    assert.equal(status.state, 'no_git');
    assert.equal(fs.existsSync(path.join(dir, 'data')), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('repositorio privado: so troca o caminho depois que a chave funciona', { skip: !hasSshd && 'requer sshd e root' }, async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'oxigenio ssh '));
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  const commit = (cwd, text) => {
    fs.writeFileSync(path.join(cwd, 'versao.txt'), text);
    git(cwd, 'add', '.');
    git(cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', text);
  };
  const port = await new Promise((resolve) => {
    const srv = net.createServer().listen(0, '127.0.0.1', () => {
      const chosen = srv.address().port;
      srv.close(() => resolve(chosen));
    });
  });
  const root = path.join(base, 'pasta com espaco');
  const work = path.join(base, 'work');
  const bare = path.join(base, 'repo.git');
  const authorized = path.join(base, 'authorized_keys');
  let sshd;
  try {
    fs.mkdirSync(work);
    git(work, 'init', '-qb', 'main');
    commit(work, 'v1');
    git(base, 'clone', '-q', '--bare', work, bare);
    git(base, 'clone', '-q', bare, root);
    const httpsUrl = 'https://github.com/dono/repo.git';
    git(root, 'remote', 'set-url', 'origin', httpsUrl);

    const hostKey = generateOpenSshKeyPair('host');
    fs.writeFileSync(path.join(base, 'host'), hostKey.privateKey, { mode: 0o600 });
    fs.writeFileSync(authorized, '');
    fs.writeFileSync(path.join(base, 'serve.sh'), `#!/bin/sh\nexec git-upload-pack '${bare}'\n`, { mode: 0o755 });
    fs.writeFileSync(path.join(base, 'sshd_config'), [
      `Port ${port}`, 'ListenAddress 127.0.0.1', `HostKey "${base}/host"`, `AuthorizedKeysFile "${authorized}"`,
      'PasswordAuthentication no', 'KbdInteractiveAuthentication no', 'PermitRootLogin yes', 'StrictModes no',
      'UsePAM no', `PidFile "${base}/pid"`, `ForceCommand '${base}/serve.sh'`,
    ].join('\n'));
    fs.mkdirSync('/run/sshd', { recursive: true });
    sshd = spawn(SSHD, ['-D', '-e', '-f', path.join(base, 'sshd_config')], { stdio: 'ignore' });
    await new Promise((resolve) => setTimeout(resolve, 500));

    const service = new UpdateAccessService({
      rootDir: root,
      label: 'teste',
      ssh: { host: '127.0.0.1', port, user: 'root', hostKeys: [hostKey.publicKey] },
    });
    const waiting = await service.check();
    assert.equal(waiting.state, 'waiting_key', waiting.error);
    assert.equal(git(root, 'remote', 'get-url', 'origin'), httpsUrl);

    fs.writeFileSync(authorized, `${waiting.publicKey}\n`);
    const ready = await service.check();
    assert.equal(ready.state, 'ready', ready.error);
    assert.equal(ready.publicKey, waiting.publicKey);
    assert.equal(git(root, 'remote', 'get-url', '--push', 'origin'), httpsUrl);

    // Mesmos comandos do supervisor, agora pela chave.
    commit(work, 'v2');
    git(work, 'push', '-q', bare, 'main');
    git(root, 'fetch', '--quiet', 'origin', 'main');
    assert.equal(git(root, 'rev-parse', 'origin/main'), git(work, 'rev-parse', 'HEAD'));
    git(root, 'pull', '--ff-only', 'origin', 'main');
    assert.equal(fs.readFileSync(path.join(root, 'versao.txt'), 'utf8'), 'v2');

    assert.equal((await service.check()).state, 'ready');
    const intruder = new UpdateAccessService({
      rootDir: root, label: 'teste', ssh: { host: '127.0.0.1', port, user: 'root', hostKeys: [generateOpenSshKeyPair('x').publicKey] },
    });
    const refused = await intruder.check();
    assert.equal(refused.state, 'error', 'servidor com identidade errada deve ser recusado');
  } finally {
    sshd?.kill('SIGKILL');
    fs.rmSync(base, { recursive: true, force: true });
  }
});
