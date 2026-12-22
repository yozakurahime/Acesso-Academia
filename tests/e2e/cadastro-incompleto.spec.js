import { test, expect } from '@playwright/test';

const JPEG = `data:image/jpeg;base64,${Buffer.from('foto-de-teste').toString('base64')}`;

function localDateTime() {
  const d = new Date();
  return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 19).replace('T', ' ');
}

async function createMember(request, data) {
  const res = await request.post('/api/members', { data });
  expect(res.ok(), await res.text()).toBe(true);
  return res.json();
}

test('Recepcao: aviso de cadastro incompleto aparece na passagem e some quando completo', async ({ page, request }) => {
  const stamp = String(Date.now()).slice(-7);
  const semTelefone = await createMember(request, {
    name: `Bruna Sem Telefone ${stamp}`,
    partner_provider: 'wellhub',
    wellhub_id: `11${stamp}`,
  });
  const faceRes = await request.post(`/api/members/${semTelefone.id}/face`, { data: { imageBase64: JPEG } });
  expect(faceRes.ok(), await faceRes.text()).toBe(true);
  const semFace = await createMember(request, {
    name: `Caio Sem Face ${stamp}`,
    phone: `1198${stamp}`,
    partner_provider: 'wellhub',
    wellhub_id: `22${stamp}`,
  });

  await page.goto('/');
  await expect(page.locator('#btnRelease')).toBeVisible();

  // Mesmo caminho do sistema no ar: o computador da catraca envia a passagem para a nuvem.
  const pass = await request.post('/api/edge/logs', {
    headers: { 'x-edge-token': 'token-do-teste-e2e' },
    data: {
      logs: [{
        edge_event_id: `e2e-${stamp}`,
        member_id: semTelefone.id,
        member_name: semTelefone.name,
        event_code: 7,
        event_label: 'Entrada autorizada (FaceID)',
        occurred_at: localDateTime(),
      }],
    },
  });
  expect(pass.ok(), await pass.text()).toBe(true);
  const row = page.locator(`[data-incomplete-member="${semTelefone.id}"]`);
  await expect(row).toContainText('Falta telefone');

  // Fica no Balcão, no fluxo da página: não pode cobrir botões de outras telas.
  await page.locator('button.tab[data-tab="members"]').click();
  await expect(row).toBeHidden();
  await page.locator('button.tab[data-tab="balcao"]').click();

  // Recolhido, continua assim depois de recarregar.
  await page.getByRole('button', { name: 'Recolher', exact: true }).click();
  await expect(row).toHaveCount(0);
  await page.reload();
  await expect(page.locator('#incompleteRegistrationsCard')).toContainText('Cadastro incompleto · 1');
  await page.locator('[data-toggle-incomplete]').click();
  await expect(row).toBeVisible();

  // Completar abre a ficha no campo que falta.
  await row.getByRole('button', { name: /Completar/ }).click();
  await expect(page.locator('#profPhone')).toBeFocused();
  await page.locator('#profPhone').fill(`1197${stamp}`);
  await page.locator('#profileForm button[type="submit"]').click();
  await expect(row).toHaveCount(0);

  // Só falta FaceID: vai direto para a câmera. "Agora não" continua valendo após recarregar.
  expect((await request.post('/api/partners/checkin', { data: { member_id: semFace.id, provider: 'wellhub' } })).ok()).toBe(true);
  await page.reload();
  const faceRow = page.locator(`[data-incomplete-member="${semFace.id}"]`);
  await expect(faceRow).toContainText('Falta FaceID');
  await faceRow.getByRole('button', { name: /Completar/ }).click();
  await expect(page.locator('#faceModalTitle')).toContainText(semFace.name);
  await page.locator('#btnCloseFaceModal').click();
  await faceRow.getByRole('button', { name: /Agora não/ }).click();
  await expect(faceRow).toHaveCount(0);
  const reloaded = page.waitForResponse('**/api/members/recent-incomplete');
  await page.reload();
  await reloaded;
  await expect(faceRow).toHaveCount(0);
});

test('Recepcao: liberar a catraca pergunta quem entrou e avisa aluno sem FaceID', async ({ page, request }) => {
  const stamp = String(Date.now()).slice(-7);
  const aluno = await createMember(request, {
    name: `Dora Liberada ${stamp}`,
    phone: `1196${stamp}`,
    partner_provider: 'wellhub',
    wellhub_id: `33${stamp}`,
  });
  // A catraca física não existe no teste; só a liberação é simulada.
  await page.route('**/api/device/release', (route) => route.fulfill({ json: { ok: true, result: {} } }));
  await page.route('**/api/edge/local-release', (route) => route.abort());
  await page.goto('/');
  await page.locator('#btnRelease').click();

  const card = page.locator('#whoEnteredCard');
  await expect(card).toBeVisible();
  await page.locator('#whoEnteredSearch').fill(`dora liberada ${stamp}`);
  await card.locator(`[data-who-entered="${aluno.id}"]`).click();
  await expect(card).toHaveCount(0);
  await expect(page.locator(`[data-incomplete-member="${aluno.id}"]`)).toContainText('Falta FaceID');

  // No celular, o cartão não pode cobrir o botão que libera a próxima pessoa.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.evaluate(() => document.getElementById('btnRelease').click());
  await expect(card).toBeVisible();
  await page.getByRole('button', { name: /Liberar catraca/ }).first().click();
  await card.getByRole('button', { name: 'Pular' }).click();
  await expect(card).toHaveCount(0);
});
