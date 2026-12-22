import { defineConfig } from '@playwright/test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const chromeExe = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const edgeExe = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const useLocalChannel = !process.env.CI && process.platform === 'win32'
  ? (fs.existsSync(chromeExe) ? 'chrome' : (fs.existsSync(edgeExe) ? 'msedge' : undefined))
  : undefined;

const e2eDataDir = process.env.E2E_DATA_DIR || fs.mkdtempSync(path.join(os.tmpdir(), 'oxigenio-e2e-'));
const e2ePort = Number(process.env.E2E_PORT || 3199);

export default defineConfig({
  testDir: './tests/e2e',
  timeout: 30_000,
  retries: process.env.CI ? 1 : 0,
  reporter: [['list']],
  use: {
    baseURL: `http://127.0.0.1:${e2ePort}`,
    ...(useLocalChannel ? { channel: useLocalChannel } : {}),
    headless: true,
    trace: 'retain-on-failure',
  },
  webServer: {
    command: 'node src/server.js',
    url: `http://127.0.0.1:${e2ePort}/api/health`,
    reuseExistingServer: false,
    timeout: 30_000,
    env: {
      ...process.env,
      NODE_ENV: 'test',
      PORT: String(e2ePort),
      BIND_HOST: '127.0.0.1',
      CONTROLID_CALLBACK_PORT: '0',
      CONTROLID_MOCK_MODE: 'true',
      EDGE_ROLE: 'standalone',
      EDGE_SYNC_TOKEN: 'token-do-teste-e2e',
      DATA_DIR: e2eDataDir,
      OXIGENIO_DESKTOP_NOTIFICATIONS: '0',
      OXIGENIO_DISABLE_PRINTER: '1',
      OXIGENIO_ABRIR_TELAS: '0',
    },
  },
});
