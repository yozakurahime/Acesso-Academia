import { execFile } from 'node:child_process';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Chaves publicas do GitHub (docs.github.com, "GitHub's SSH key fingerprints").
const GITHUB_HOST_KEYS = [
  'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl',
  'ecdsa-sha2-nistp256 AAAAE2VjZHNhLXNoYTItbmlzdHAyNTYAAAAIbmlzdHAyNTYAAABBBEmKSENjQEezOmxkZMy7opKgwFB9nkt5YRrYMjNuG5N87uRgg6CLrbo5wAdT/y6v0mKV0U2w0WZ2YB/++Tpockg=',
  'ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAABgQCj7ndNxQowgcQnjshcLrqPEiiphnt+VTTvDP6mHBL9j1aNUkY4Ue1gvwnGLVlOhGeYrnZaMgRK6+PKCUXaDbC7qtbW8gIkhL7aGCsOr/C56SJMy/BCZfxd1nWzAOxSDPgVsmerOBYfNqltV9/hWCqBywINIR+5dIg6JTJ72pcEpEjcYgXkE2YEFXV1JHnsKgbLWNlhScqb2UmyRkQyytRLtL+38TGxkxCflmO+5Z8CSSNY7GidjMIZ7Q4zMjA2n1nGrlTDkzwDCsw+wqFPGQA179cnfGWOWRVruj16z6XyvxvjJwbz0wQZ75XK5tKSb7FNyeIEs4TT4jk+S4dhPeAUC5y+bDYirYgM4GC7uEnztnZyaVWQ7B381AK4Qdrwt51ZqExKbQpTUNn+EjqoTwvqNj4kqx5QUCI0ThS/YkOxJCXmPUWZbhjpCg56i+2aB6CmK2JGhn57K5mj0MNdBXA4/WnwH6XoPWJzK5Nyu2zB3nAZp+S5hpQs+p1vN1/wsjk=',
];
// SSH na porta 443: passa em redes que bloqueiam a porta 22.
const GITHUB_SSH = { user: 'git', host: 'ssh.github.com', port: 443, hostKeys: GITHUB_HOST_KEYS };

const WAITING_INTERVAL_MS = 60_000;
const READY_INTERVAL_MS = 60 * 60_000;

const sshString = (value) => {
  const data = Buffer.from(value);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  return Buffer.concat([length, data]);
};

/** Gera um par ed25519 no formato do OpenSSH, sem depender do ssh-keygen instalado. */
export function generateOpenSshKeyPair(comment) {
  const jwk = generateKeyPairSync('ed25519').privateKey.export({ format: 'jwk' });
  const pub = Buffer.from(jwk.x, 'base64url');
  const seed = Buffer.from(jwk.d, 'base64url');
  const publicBlob = Buffer.concat([sshString('ssh-ed25519'), sshString(pub)]);
  const check = randomBytes(4);
  let secret = Buffer.concat([
    check, check, publicBlob, sshString(Buffer.concat([seed, pub])), sshString(comment),
  ]);
  const padding = (8 - (secret.length % 8)) % 8;
  secret = Buffer.concat([secret, Buffer.from(Array.from({ length: padding }, (_, i) => i + 1))]);
  const keyCount = Buffer.from([0, 0, 0, 1]);
  const body = Buffer.concat([
    Buffer.from('openssh-key-v1\0'), sshString('none'), sshString('none'), sshString(''),
    keyCount, sshString(publicBlob), sshString(secret),
  ]).toString('base64').match(/.{1,70}/g).join('\n');
  return {
    privateKey: `-----BEGIN OPENSSH PRIVATE KEY-----\n${body}\n-----END OPENSSH PRIVATE KEY-----\n`,
    publicKey: `ssh-ed25519 ${publicBlob.toString('base64')} ${comment}`,
  };
}

export function parseGithubRepo(url) {
  const match = /^(?:https:\/\/(?:[^@/]+@)?github\.com\/|(?:ssh:\/\/)?git@(?:ssh\.)?github\.com(?::443)?[:/])([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/i
    .exec(String(url || '').trim());
  return match ? `${match[1]}/${match[2]}` : null;
}

function run(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    execFile(command, args, { timeout: 25_000, windowsHide: true, ...options }, (error, stdout, stderr) => {
      if (error) {
        error.stderr = String(stderr || '');
        reject(error);
      } else resolve(String(stdout || '').trim());
    });
  });
}

/**
 * Da a esta maquina uma chave propria, so de leitura, para baixar atualizacoes com o
 * repositorio privado. O git local so passa a usar a chave depois que ela funciona de verdade;
 * ate la, a atualizacao segue pelo caminho antigo. O supervisor (edge-runner) nao precisa mudar:
 * o `git fetch origin` dele e redirecionado pela configuracao local do repositorio.
 */
export class UpdateAccessService {
  constructor({ rootDir, label, ssh = GITHUB_SSH }) {
    this.rootDir = rootDir;
    this.label = label;
    this.ssh = ssh;
    this.keyDir = path.join(rootDir, 'data', 'deploy');
    this.timer = null;
    this.stopped = false;
    this.checking = null;
    this.status = { state: 'checking', repo: null, publicKey: null, error: null, checkedAt: null };
  }

  getStatus() {
    return { ...this.status };
  }

  start() {
    const cycle = async () => {
      const { state } = await this.check();
      if (this.stopped || state === 'no_git') return;
      this.timer = setTimeout(cycle, state === 'ready' ? READY_INTERVAL_MS : WAITING_INTERVAL_MS);
      this.timer.unref?.();
    };
    cycle();
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.timer);
  }

  check() {
    this.checking ||= this._check()
      .catch((err) => ({ state: 'error', error: this._describe(err) }))
      .then((result) => {
        this.status = { ...this.status, error: null, ...result, checkedAt: new Date().toISOString() };
        return this.getStatus();
      })
      .finally(() => { this.checking = null; });
    return this.checking;
  }

  _describe(err) {
    if (err.code === 'ENOENT') return 'O git não foi encontrado nesta máquina.';
    // Nunca expor credenciais que estejam embutidas na URL do repositorio.
    const lines = String(err.stderr || err.message || '')
      .replace(/\/\/[^@/\s]+@/g, '//').split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    return (lines[0] || 'Falha desconhecida.').slice(0, 200);
  }

  _git(args, env = {}) {
    return run('git', args, {
      cwd: this.rootDir,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', LC_ALL: 'C', ...env },
    });
  }

  async _ensureKey() {
    const keyPath = path.join(this.keyDir, 'id_ed25519');
    const publicPath = `${keyPath}.pub`;
    fs.mkdirSync(this.keyDir, { recursive: true, mode: 0o700 });
    if (!fs.existsSync(keyPath) || !fs.existsSync(publicPath)) {
      const pair = generateOpenSshKeyPair(this.label);
      fs.rmSync(keyPath, { force: true });
      fs.writeFileSync(keyPath, pair.privateKey, { mode: 0o600 });
      fs.writeFileSync(publicPath, `${pair.publicKey}\n`);
      if (process.platform === 'win32') {
        // O OpenSSH do Windows recusa chaves que outros usuarios conseguem ler.
        const user = os.userInfo().username;
        await run('icacls', [keyPath, '/grant:r', `${user}:F`, '*S-1-5-18:F'])
          .then(() => run('icacls', [keyPath, '/inheritance:r']))
          .catch((err) => console.warn('[ATUALIZACAO] Permissao da chave nao ajustada:', err.message));
      }
    }
    const { host, port, hostKeys } = this.ssh;
    fs.writeFileSync(
      path.join(this.keyDir, 'known_hosts'),
      hostKeys.map((key) => `[${host}]:${port} ${key}\n`).join(''),
    );
    return fs.readFileSync(publicPath, 'utf8').trim();
  }

  _sshCommand() {
    const dir = this.keyDir.replaceAll('\\', '/');
    return [
      'ssh -F none', `-i "${dir}/id_ed25519"`, `-o 'UserKnownHostsFile="${dir}/known_hosts"'`,
      '-o IdentitiesOnly=yes', '-o StrictHostKeyChecking=yes', '-o BatchMode=yes', '-o ConnectTimeout=10',
    ].join(' ');
  }

  async _check() {
    if (!fs.existsSync(path.join(this.rootDir, '.git'))) return { state: 'no_git' };
    const originUrl = await this._git(['config', '--get', 'remote.origin.url']);
    const repo = parseGithubRepo(originUrl);
    if (!repo) return { state: 'error', error: 'O endereço do repositório não é do GitHub.' };

    if (!originUrl.startsWith('https://')) {
      // Origem ja usa SSH com credencial propria: nao mexer, so conferir.
      await this._git(['ls-remote', 'origin', 'HEAD']);
      return { state: 'ready', repo };
    }

    const publicKey = await this._ensureKey();
    const sshCommand = this._sshCommand();
    const sshUrl = `ssh://${this.ssh.user}@${this.ssh.host}:${this.ssh.port}/${repo}.git`;
    const base = { repo, publicKey };
    try {
      await this._git(['ls-remote', sshUrl, 'HEAD'], { GIT_SSH_COMMAND: sshCommand });
    } catch (err) {
      return /Permission denied \(publickey/i.test(err.stderr || '')
        ? { ...base, state: 'waiting_key' }
        : { ...base, state: 'error', error: this._describe(err) };
    }

    const insteadOf = `url.${sshUrl}.insteadOf`;
    await this._git(['config', '--local', 'core.sshCommand', sshCommand]);
    // A chave e so de leitura: envios (push) continuam pelo endereco original.
    await this._git(['config', '--local', `url.${originUrl}.pushInsteadOf`, originUrl]);
    await this._git(['config', '--local', insteadOf, originUrl]);
    try {
      await this._git(['ls-remote', 'origin', 'HEAD']);
    } catch (err) {
      await this._git(['config', '--local', '--unset-all', insteadOf]).catch(() => {});
      return { ...base, state: 'error', error: this._describe(err) };
    }
    return { ...base, state: 'ready' };
  }
}
