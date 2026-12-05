import { test, expect } from '@playwright/test';

function trackErrors(page) {
  const errors = [];
  page.on('pageerror', (err) => errors.push(`pageerror: ${err.message}`));
  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      const txt = msg.text();
      if (!txt.includes('status of 401') && !txt.includes("Blocked script execution in 'about:blank'")) {
        errors.push(`console.error: ${txt}`);
      }
    }
  });
  return errors;
}

test('Recepcao: carrega dashboard, saude de hardware (WAL) e filtros de auditoria sem erros', async ({ page }) => {
  const errors = trackErrors(page);
  await page.goto('/');
  await expect(page.locator('#btnRelease')).toBeVisible();

  // Abre Configuracoes -> Catracas & Leitores -> Saude do Hardware e valida o painel
  await page.locator('button.tab[data-tab="settings"]').click();
  await page.locator('#settingsNav button[data-settings-cat="devices"]').click();
  await page.locator('#settingsSubNav button.settings-subnav-btn', { hasText: /Saúde do Hardware/ }).click();
  await expect(page.locator('#settings-hardware-health')).toBeVisible();
  await expect(page.locator('#hardwareHealthMeta')).toContainText(/Banco:/);
  await expect(page.locator('#hardwareHealthBody')).not.toContainText('Carregando diagnóstico');

  // Abre Sistema & Backup -> Auditoria de Acoes e valida os filtros rapidos
  await page.locator('#settingsNav button[data-settings-cat="system"]').click();
  await page.locator('#settingsSubNav button.settings-subnav-btn', { hasText: /Auditoria/ }).click();
  await expect(page.locator('#auditFilterPills')).toBeVisible();
  await expect(page.locator('#auditSearchInput')).toBeVisible();
  await page.locator('#auditFilterPills button[data-audit-category="manual_release"]').click();
  await expect(page.locator('#auditFilterPills button[data-audit-category="manual_release"]')).toHaveClass(/btn-primary/);

  expect(errors).toEqual([]);
});

test('Portal do Aluno: carrega tela de login rapido e adia exercises.js (lazy load)', async ({ page }) => {
  const errors = trackErrors(page);
  const requestedScripts = [];
  page.on('request', (req) => {
    if (req.resourceType() === 'script') requestedScripts.push(req.url());
  });

  await page.goto('/aluno');
  await expect(page.locator('#studentLoginForm')).toBeVisible();
  const loadedExercisesBeforeLogin = requestedScripts.some((u) => u.includes('/exercises.js'));
  expect(loadedExercisesBeforeLogin).toBe(false);
  expect(errors).toEqual([]);
});

test('Tela da Catraca (/catraca.html) e Matricula (/matricula.html) carregam sem erros JS', async ({ page }) => {
  const errors = trackErrors(page);

  await page.goto('/catraca.html');
  await expect(page.locator('body')).toBeVisible();

  await page.goto('/matricula.html');
  await expect(page.locator('body')).toBeVisible();

  expect(errors).toEqual([]);
});
