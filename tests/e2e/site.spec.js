import { test, expect } from '@playwright/test';

async function seedClasses(request, count) {
  const modName = `Hidroginástica E2E ${Date.now()}`;
  const mod = await (await request.post('/api/modalities', { data: { name: modName } })).json();
  for (let i = 0; i < count; i += 1) {
    const res = await request.post('/api/classes', {
      data: { name: `Hidro E2E ${i + 1}`, modality_id: mod.id, schedule: `Seg/Qua/Sex ${6 + i}:00`, capacity: 12 },
    });
    expect(res.ok()).toBe(true);
  }
  return modName;
}

for (const [label, viewport] of [['computador', { width: 1280, height: 800 }], ['celular', { width: 360, height: 800 }]]) {
  test(`Site (${label}): carrega planos e turmas, sem erros, sem imagens externas e sem rolagem lateral`, async ({ page, request }) => {
    const errors = [];
    const external = [];
    page.on('pageerror', (err) => errors.push(err.message));
    page.on('request', (req) => {
      if (/^https?:/.test(req.url()) && !req.url().startsWith('http://127.0.0.1')) external.push(req.url());
    });
    const modName = await seedClasses(request, 10);

    await page.setViewportSize(viewport);
    await page.goto('/landing');
    await expect(page.locator('h1')).toBeVisible();
    // A barra 3D carrega os quadros e entra rolando
    await expect(page.locator('#heroStage')).toHaveClass(/is-rolling/);
    await expect(page.locator('#plansGrid .plan-card').first()).toBeVisible();

    // Lista longa começa resumida e o botão revela o restante
    await page.locator('#classesFilter button', { hasText: modName }).click();
    await expect(page.locator('#classesFilter button', { hasText: modName })).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator('#classesGrid .class-row')).toHaveCount(8);
    await page.locator('#classesMore').click();
    await expect(page.locator('#classesGrid .class-row')).toHaveCount(10);
    await expect(page.locator('#classesMore')).toBeHidden();

    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    expect(overflow).toBeLessThanOrEqual(0);

    if (label === 'celular') {
      await page.locator('#mobileMenuBtn').click();
      await expect(page.locator('#mobileNavDrawer')).toBeVisible();
      await page.locator('#mobileNavDrawer a[href="#planos"]').click();
      await expect(page.locator('#mobileNavDrawer')).toBeHidden();
    }

    await page.locator('#plansGrid .plan-card a').first().click();
    await expect(page).toHaveURL(/\/matricula\?plan=\d+/);
    await expect(page.locator('#enrollForm')).toBeVisible();
    expect(errors).toEqual([]);
    expect(external).toEqual([]);
  });
}

test('Site com movimento reduzido: barra parada e conteúdo todo visível', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto('/landing');
  await expect(page.locator('#plansGrid .plan-card').first()).toBeVisible();
  await expect(page.locator('#heroStage')).not.toHaveClass(/is-rolling/);
  await expect(page.locator('.is-waiting')).toHaveCount(0);
});
