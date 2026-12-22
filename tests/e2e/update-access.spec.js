import { test, expect } from '@playwright/test';

test('Atualizacao automatica: mostra a chave de cada maquina e avisa quando pode fechar o codigo', async ({ page, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  const key = 'ssh-ed25519 AAAATESTE servidor-academia';
  let machines = [
    { id: 'cloud', state: 'waiting_key', repo: 'dono/repo', publicKey: key, checkedAt: new Date().toISOString() },
    { id: 'edge', state: 'unavailable', reportedAt: null },
  ];
  await page.route('**/api/update-access*', (route) => route.fulfill({ json: { machines } }));

  await page.goto('/');
  await page.locator('button.tab[data-tab="settings"]').click();
  await page.locator('#settingsNav button[data-settings-cat="system"]').click();
  await page.locator('#settingsSubNav button.settings-subnav-btn', { hasText: /Atualização Automática/ }).click();

  const cloud = page.locator('[data-update-machine="cloud"]');
  await expect(cloud).toContainText('Falta cadastrar a chave');
  await expect(page.locator('[data-update-machine="edge"]')).toContainText('Sem informação ainda');
  await expect(page.locator('#updateAccessSummary')).toContainText('Não feche o código');
  await expect(cloud.getByRole('link', { name: 'Abrir GitHub' })).toHaveAttribute('href', 'https://github.com/dono/repo/settings/keys/new');
  await cloud.getByRole('button', { name: 'Copiar chave' }).click();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(key);

  machines = machines.map((m) => ({ ...m, state: 'ready' }));
  await page.locator('#btnRefreshUpdateAccess').click();
  await expect(page.locator('#updateAccessSummary')).toContainText('Tudo pronto');
  await expect(cloud.getByRole('button', { name: 'Copiar chave' })).toHaveCount(0);
});
