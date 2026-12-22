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

  // Recolhido, deixa a tela livre e continua assim depois de recarregar.
  await page.getByRole('button', { name: 'Recolher', exact: true }).click();
  await expect(row).toHaveCount(0);
  await page.reload();
  await expect(page.locator('#incompleteRegistrationsCard')).toContainText('Cadastro incompleto · 1');
  await page.locator('[data-toggle-incomplete]').click();
  await expect(row).toBeVisible();

  // Em Configurações o aviso cobriria os botões da tela; ao voltar para o balcão ele reaparece.
  await page.locator('button.tab[data-tab="settings"]').click();
  await expect(page.locator('#incompleteRegistrationsCard')).toBeHidden();
  await page.locator('button.tab[data-tab="balcao"]').click();
  await expect(row).toBeVisible();

  // Completar abre a ficha no campo que falta; o aviso não cobre a janela.
  await row.getByRole('button', { name: /Completar/ }).click();
  await expect(page.locator('#profPhone')).toBeFocused();
  await expect(page.locator('#incompleteRegistrationsCard')).toBeHidden();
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
