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
  await expect(page.locator('button.tab[data-tab="products"]')).toBeHidden();
  await expect(page.locator('[data-go="products"]')).toBeHidden();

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

  // Abre Relatorios e valida Mapa de Calor + Campanhas WhatsApp
  await page.locator('button.tab[data-tab="reports"]').click();
  await expect(page.locator('#repPeakHoursHeatmap')).toBeVisible();
  await expect(page.locator('#repCampaignSegmentPills')).toBeVisible();
  await page.locator('#repCampaignSegmentPills button[data-camp-segment="expired_recent"]').click();
  await expect(page.locator('#repCampaignSegmentPills button[data-camp-segment="expired_recent"]')).toHaveClass(/btn-primary/);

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

test('Tela da Catraca, Portal do Professor e Matricula com indicacao (?ref=) carregam sem erros JS', async ({ page }) => {
  const errors = trackErrors(page);

  await page.goto('/catraca.html');
  await expect(page.locator('body')).toBeVisible();

  await page.goto('/professor');
  await expect(page.locator('#profLoginForm')).toBeVisible();

  await page.goto('/matricula.html?ref=OXI1TEST');
  await expect(page.locator('#referralNotice')).toBeVisible();
  await expect(page.locator('#referralNotice')).toContainText('OXI1TEST');

  expect(errors).toEqual([]);
});

function generateValidCpf() {
  const base = Array.from({ length: 9 }, () => Math.floor(Math.random() * 9));
  if (base.every((d) => d === base[0])) base[8] = (base[8] + 1) % 9;
  const calcDigit = (digits) => {
    const sum = digits.reduce((acc, d, i) => acc + d * (digits.length + 1 - i), 0);
    const rem = (sum * 10) % 11;
    return rem === 10 ? 0 : rem;
  };
  const d1 = calcDigit(base);
  const d2 = calcDigit([...base, d1]);
  return [...base, d1, d2].join('');
}

test('Portal do Aluno mobile (390x844 e 360x800): 5 abas, Modo Foco, barra de descanso, Progresso, PAR-Q e contraste', async ({ page, request }) => {
  const errors = trackErrors(page);
  const uniquePhone = `11999${String(Date.now()).slice(-6)}`;
  const validCpf = generateValidCpf();
  const memberRes = await request.post('/api/members', {
    data: { name: `Aluno E2E Mobile ${uniquePhone}`, phone: uniquePhone, document: validCpf, status: 'active' },
  });
  expect(memberRes.ok()).toBe(true);
  const member = await memberRes.json();

  const wkRes = await request.post(`/api/members/${member.id}/workouts`, {
    data: {
      title: 'Treino A — E2E',
      goal: 'Hipertrofia',
      exercises: [
        { exercise_key: 'supino_reto', exercise_name: 'Supino Reto', muscle_group: 'Peito', sets: 3, reps: '10', rest_seconds: 60 },
        { exercise_key: 'crucifixo', exercise_name: 'Crucifixo', muscle_group: 'Peito', sets: 3, reps: '12', rest_seconds: 45 },
        { exercise_key: 'triceps_pulley', exercise_name: 'Tríceps Pulley', muscle_group: 'Tríceps', sets: 3, reps: '12', rest_seconds: 45 },
      ],
    },
  });
  expect(wkRes.ok()).toBe(true);

  const resetRes = await request.post(`/api/members/${member.id}/portal-reset-password`);
  expect(resetRes.ok()).toBe(true);
  const { code } = await resetRes.json();

  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/aluno');
  await expect(page.locator('#studentLoginForm')).toBeVisible();
  await expect(page.locator('#btnLoginThemeToggle')).toBeVisible();
  await page.locator('#btnLoginThemeToggle').click();

  await page.locator('#stLoginIdentifier').fill(uniquePhone);
  await page.locator('#stLoginSubmitBtn').click();
  await expect(page.locator('#stLoginSecretWrap')).toBeVisible();
  await expect(page.locator('#stLoginIdentifier')).toHaveJSProperty('readOnly', true);
  await expect(page.locator('#btnStudentChangeId')).toBeVisible();

  await page.locator('#stLoginSecret').fill(code);
  await page.locator('#stLoginSubmitBtn').click();
  await expect(page.locator('#studentPortalView')).toBeVisible();

  // 5 abas na bottom nav e Início action-first acima da dobra
  await expect(page.locator('#studentPortalView .student-tab-btn')).toHaveCount(5);
  await expect(page.locator('.home-shortcuts')).toHaveCount(0);
  await expect(page.locator('#stHomeTodayCard')).toBeVisible();
  await expect(page.locator('#stParqPendingBanner')).toBeVisible();
  const homeFold = await page.evaluate(() => {
    const occ = document.getElementById('stLiveOccupancyBox').getBoundingClientRect();
    const cta = document.querySelector('#stHomeTodayCard [data-start-workout]').getBoundingClientRect();
    const nav = document.querySelector('.student-tabs').getBoundingClientRect();
    return { occTop: occ.top, ctaBottom: cta.bottom, navTop: nav.top };
  });
  expect(homeFold.occTop).toBeLessThan(420);
  expect(homeFold.ctaBottom).toBeLessThanOrEqual(homeFold.navTop);

  // Treinos Modo Foco
  await page.locator('#stNavWorkouts').click();
  await expect(page.locator('#stTabWorkouts')).toBeVisible();
  await expect(page.locator('#stExercisesGrid .exercise-card.is-next')).toHaveCount(1);
  await expect(page.locator('#stExercisesGrid .exercise-card.is-compact')).toHaveCount(2);
  await expect(page.locator('#btnNextPendingExercise')).toHaveCount(0);

  // Modal de troca de treino (<dialog>)
  await page.locator('#btnRequestWorkoutChange').click();
  await expect(page.locator('#stWorkoutRequestModal')).toHaveAttribute('open', '');
  await page.locator('#btnCloseWorkoutRequest').click();

  // Cronômetro de descanso: visível em Treinos e badge na bottom nav fora de Treinos
  await page.locator('#stExercisesGrid .exercise-card.is-next [data-rest-ex]').click();
  await expect(page.locator('#stFloatingRestBar')).toBeVisible();
  const restMetrics = await page.evaluate(() => {
    window.scrollTo(0, document.documentElement.scrollHeight);
    const bar = document.getElementById('stFloatingRestBar').getBoundingClientRect();
    const comp = document.getElementById('stCompleteWorkout').getBoundingClientRect();
    return { barH: bar.height, overlap: comp.bottom > bar.top - 1 };
  });
  expect(restMetrics.barH).toBeLessThanOrEqual(60);
  expect(restMetrics.overlap).toBe(false);

  // Progresso + 4 sub-abas + badge de descanso na aba Treinos
  await page.locator('#stNavProgress').click();
  await expect(page.locator('#stTabProgress')).toBeVisible();
  await expect(page.locator('#stFloatingRestBar')).toBeHidden();
  await expect(page.locator('#stNavWorkoutsRestBadge')).toBeVisible();
  await expect(page.locator('#stFitnessPeriod')).toBeVisible();

  await page.locator('[data-progress-subtab="bookings"]').click();
  await expect(page.locator('#stFitnessPeriod')).toBeHidden();
  await page.locator('[data-progress-subtab="badges"]').click();
  await expect(page.locator('#stFitnessPeriod')).toBeHidden();
  await expect(page.locator('#stFitnessAchievements')).toHaveCount(0);

  // Perfil + PAR-Q + Remover Foto oculto sem foto
  await page.locator('#stNavProfile').click();
  await expect(page.locator('#stTabProfile')).toBeVisible();
  await expect(page.locator('#btnStRemovePhoto')).toBeHidden();
  const parqDirs = await page.evaluate(() =>
    [...document.querySelectorAll('#stContractForm label.st-checkbox-row')].map((el) => ({
      dir: getComputedStyle(el).flexDirection,
      h: el.getBoundingClientRect().height,
    })),
  );
  expect(parqDirs).toHaveLength(5);
  for (const item of parqDirs) {
    expect(item.dir).toBe('row');
    expect(item.h).toBeGreaterThanOrEqual(44);
  }

  // Valida 360x800 sem overflow horizontal
  await page.setViewportSize({ width: 360, height: 800 });
  for (const tabSel of ['#stNavHome', '#stNavWorkouts', '#stNavProgress', '#stNavPayments', '#stNavProfile']) {
    await page.locator(tabSel).click();
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
    expect(overflow).toBe(false);
  }

  expect(errors).toEqual([]);
});

test('Configuracoes: busca multiplas maquininhas Point, ativa modo PDV em todas e alterna a ativa com apelido', async ({ page }) => {
  const errors = trackErrors(page);
  let terminalsState = [
    { id: 'PAX_A910__SMART01', pos_id: 11, operating_mode: 'PDV', alias: '', active: true },
    { id: 'NEWLAND_N950__SMART02', pos_id: 12, operating_mode: 'STANDALONE', alias: '', active: false },
  ];

  await page.route('**/api/gateways/mp/terminals', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(terminalsState),
    });
  });

  await page.route('**/api/gateways/mp/terminals/setup', async (route) => {
    const body = route.request().postDataJSON();
    if (body?.all) {
      terminalsState = terminalsState.map((t) => ({ ...t, operating_mode: 'PDV' }));
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          operatingMode: 'PDV',
          total: terminalsState.length,
          updated: terminalsState.map((t) => t.id),
          failed: [],
          terminals: terminalsState,
        }),
      });
      return;
    }
    const id = body?.terminal_id;
    terminalsState = terminalsState.map((t) => (t.id === id ? { ...t, operating_mode: 'PDV' } : t));
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ terminalId: id, operatingMode: 'PDV' }),
    });
  });

  await page.goto('/');
  await page.locator('.tab[data-tab="settings"]').click();
  await page.locator('.settings-nav-btn[data-settings-cat="integrations"]').click();
  await expect(page.locator('#settings-gateways')).toBeVisible();

  await page.locator('#btnListMpTerminals').click();
  await expect(page.locator('#mpTerminalsList .mp-terminal-card')).toHaveCount(2);

  await page.locator('#btnEnableAllPointPdv').click();
  await expect(page.locator('#mpTerminalsList .mp-terminal-card .badge', { hasText: 'PDV' })).toHaveCount(2);

  const aliasInput = page.locator('#mpTerminalsList input[data-terminal-alias="NEWLAND_N950__SMART02"]');
  await aliasInput.fill('Balcão 2');
  await page.locator('#mpTerminalsList button[data-pick-terminal="NEWLAND_N950__SMART02"]').click();

  await expect(page.locator('#gwMpPointTerminalId')).toHaveValue('NEWLAND_N950__SMART02');
  await expect(page.locator('#mpActiveTerminalSummary')).toContainText('Balcão 2 (NEWLAND_N950__SMART02)');
  await expect(page.locator('#mpTerminalsList .mp-terminal-card.is-active')).toHaveCount(1);

  await page.reload();
  await page.locator('.tab[data-tab="settings"]').click();
  await page.locator('.settings-nav-btn[data-settings-cat="integrations"]').click();
  await expect(page.locator('#gwMpPointTerminalId')).toHaveValue('NEWLAND_N950__SMART02');
  await expect(page.locator('#mpActiveTerminalSummary')).toContainText('Balcão 2 (NEWLAND_N950__SMART02)');
  await expect(page.locator('#mpTerminalsList .mp-terminal-card')).toHaveCount(2);

  expect(errors).toEqual([]);
});

test('Aba Alunos: remove link WhatsApp facial, exibe KPIs clicaveis, ordenacao, filtros, debito e menu de acoes', async ({ page, request }) => {
  const errors = trackErrors(page);
  const modRes = await request.post('/api/modalities', { data: { name: `Pilates E2E ${Date.now()}` } });
  expect(modRes.ok()).toBe(true);
  const mod = await modRes.json();

  const planRes = await request.post('/api/plans', {
    data: { name: `Plano E2E ${Date.now()}`, duration_days: 30, price_cents: 13500 },
  });
  expect(planRes.ok()).toBe(true);
  const plan = await planRes.json();

  const suffix = String(Date.now()).slice(-6);
  const m1Res = await request.post('/api/members', {
    data: { name: `Zelia E2E ${suffix}`, phone: `11988${suffix}`, document: generateValidCpf(), modality_id: mod.id, plan_id: plan.id },
  });
  expect(m1Res.ok()).toBe(true);
  const m1 = await m1Res.json();

  const m2Res = await request.post('/api/members', {
    data: { name: `Alberto E2E ${suffix}`, phone: `11977${suffix}`, document: generateValidCpf(), modality_id: mod.id, plan_id: plan.id },
  });
  expect(m2Res.ok()).toBe(true);
  const m2 = await m2Res.json();

  // Verifica rota real de ressincronizacao
  const realSyncRes = await request.post(`/api/members/${m1.id}/sync`);
  expect(realSyncRes.ok()).toBe(true);

  await page.route('**/api/members?view=summary', async (route) => {
    const response = await route.fetch();
    const list = await response.json();
    const decorated = list.map((item) => {
      if (Number(item.id) === Number(m1.id)) {
        return {
          ...item,
          open_debt_cents: 4500,
          last_sync_error: 'Timeout catraca teste',
          last_access_at: '2026-12-01 09:00:00',
        };
      }
      return item;
    });
    await route.fulfill({ response, json: decorated });
  });

  await page.goto('/');
  await page.locator('.tab[data-tab="members"]').click();
  await expect(page.locator('#membersKpiStrip')).toBeVisible();
  await expect(page.locator('#btnSendFaceLinkWhatsapp')).toHaveCount(0);
  await expect(page.locator(`#membersBody tr[data-member-id="${m1.id}"]`)).toBeVisible();

  // Filtro de busca + ordenacao A-Z
  await page.locator('#memberSearch').fill(`E2E ${suffix}`);
  await page.locator('#memberSortSelect').selectOption('name_asc');
  await expect(page.locator('#membersBody tr:first-child .member-jump-link strong')).toContainText('Alberto E2E');

  // Filtro clicavel por debito + abertura direta na aba Financeiro do perfil
  await page.locator('#membersKpiStrip .members-kpi-card[data-kpi-filter="has_debt"]').click();
  await expect(page.locator(`#membersBody tr[data-member-id="${m1.id}"] .member-debt-pill`)).toBeVisible();
  await page.locator(`#membersBody tr[data-member-id="${m1.id}"] .member-debt-pill`).click();
  await expect(page.locator('#profileModal')).toBeVisible();
  await expect(page.locator('#profileModal .profile-tab-btn[data-prof-tab="finance"]')).toHaveClass(/active/);
  await page.locator('#btnCloseProfile').click();

  // Menu de acoes rapido (⋮) e ressincronizacao
  await page.locator(`#membersBody tr[data-member-id="${m1.id}"] button[data-action="toggle-menu"]`).click();
  await expect(page.locator(`#membersBody tr[data-member-id="${m1.id}"] .member-row-menu`)).toBeVisible();
  await page.locator(`#membersBody tr[data-member-id="${m1.id}"] .member-row-menu button[data-action="resync"]`).click();
  await expect(page.locator('#toast')).toContainText(/sincroniz/i);

  // Limpar filtros volta a exibir ambos os alunos
  await page.locator('#btnClearMemberFilters').click();
  await page.locator('#memberSearch').fill(`E2E ${suffix}`);
  await expect(page.locator('#membersBody tr[data-member-id]')).toHaveCount(2);

  expect(errors).toEqual([]);
});

test('Diária Avulsa: recebe em dinheiro manual no caixa e envia Pix/cartão para a maquininha ativa', async ({ page, request }) => {
  const errors = trackErrors(page);

  // Garante caixa aberto para recebimento manual em dinheiro
  const cashRes = await request.get('/api/cash/current');
  const currentCash = await cashRes.json();
  if (!currentCash) {
    const openRes = await request.post('/api/cash/open', { data: { opening_cents: 0, notes: 'Caixa E2E Diária' } });
    expect(openRes.ok()).toBe(true);
  }

  await page.goto('/');
  await page.locator('#btnOpenDayPassDash').click();
  await expect(page.locator('#dayPassModal')).toBeVisible();
  await expect(page.locator('#dayPassAmount')).toHaveValue('20.00');

  // 1) Recebimento manual em dinheiro (real no backend)
  await page.locator('#dayPassCustomerName').fill('Visitante Dinheiro E2E');
  await page.locator('#btnDayPassCash').click();
  await expect(page.locator('#toast')).toContainText(/Diária avulsa em dinheiro confirmada/i);
  await expect(page.locator('#dayPassModal')).toHaveClass(/hidden/);

  // 2) Envio para maquininha (2 diárias em Crédito) via modal em Cobranças
  let capturedPointPayload = null;
  await page.route('**/api/day-pass/point-order', async (route) => {
    capturedPointPayload = route.request().postDataJSON();
    await route.fulfill({
      status: 201,
      contentType: 'application/json',
      body: JSON.stringify({
        id: 99901,
        order_id: 'ORD_E2E_DAYPASS',
        terminal_id: 'PAX_A910__E2E',
        terminal_alias: 'Balcão E2E',
        amount_cents: 4000,
        payment_method: 'credit',
        status: 'pending',
        order_kind: 'day_pass',
        customer_name: 'Visitante Pix E2E',
        member_name: 'Visitante Pix E2E',
      }),
    });
  });

  await page.route('**/api/gateways/mp/point-orders/99901/check', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        paid: true,
        alreadyPaid: false,
        order: {
          id: 99901,
          order_kind: 'day_pass',
          amount_cents: 4000,
          status: 'paid',
          customer_name: 'Visitante Pix E2E',
          member_name: 'Visitante Pix E2E',
        },
        sale: {
          id: 88801,
          product_name: 'Diária Avulsa',
          quantity: 2,
          total_cents: 4000,
          method: 'credit',
          member_name: 'Visitante Pix E2E',
        },
      }),
    });
  });

  await page.locator('.tab[data-tab="billing"]').click();
  await page.locator('#btnOpenDayPassBilling').click();
  await expect(page.locator('#dayPassModal')).toBeVisible();
  await page.locator('#dayPassCustomerName').fill('Visitante Pix E2E');
  await page.locator('#btnDayPassQtyPlus').click();
  await expect(page.locator('#dayPassQuantity')).toHaveValue('2');
  await expect(page.locator('#dayPassAmount')).toHaveValue('40.00');
  await page.locator('#dayPassMethodCards [data-day-pass-method="credit"]').click();
  await expect(page.locator('#btnDayPassSendPoint')).toContainText(/Crédito.*40,00/);
  await page.locator('#btnDayPassSendPoint').click();
  await expect.poll(() => capturedPointPayload).toMatchObject({ amount_cents: 4000, quantity: 2, payment_method: 'credit' });

  await expect(page.locator('#pointWaitModal')).toBeVisible();
  await expect(page.locator('#pointWaitAmount')).toHaveText(/40,00/);
  await page.locator('#btnPointWaitCheck').click();
  await expect(page.locator('#toast')).toContainText(/Diária avulsa confirmada/i);
  await expect(page.locator('#pointWaitModal')).toHaveClass(/hidden/);

  expect(errors).toEqual([]);
});

test('Treinos (Novo modelo) e Portal do Professor (/professor) exibem video do exercicio ao montar treino', async ({ page }) => {
  const errors = trackErrors(page);

  await page.goto('/');
  const recorded = await page.evaluate(async () => {
    const c = document.createElement('canvas');
    c.width = 64;
    c.height = 64;
    c.style.cssText = 'position:fixed;left:0;top:0;width:64px;height:64px;opacity:0.01;pointer-events:none;';
    document.body.appendChild(c);
    const ctx = c.getContext('2d');
    const stream = c.captureStream(30);
    const track = stream.getVideoTracks()[0];
    const mime = MediaRecorder.isTypeSupported('video/webm;codecs=vp8') ? 'video/webm;codecs=vp8' : 'video/webm';
    const rec = new MediaRecorder(stream, { mimeType: mime });
    const chunks = [];
    rec.ondataavailable = (e) => { if (e.data && e.data.size) chunks.push(e.data); };
    const stopped = new Promise((r) => { rec.onstop = r; });
    rec.start(50);
    for (let i = 0; i < 12; i++) {
      ctx.fillStyle = `rgb(${(i * 20) % 255}, 80, 140)`;
      ctx.fillRect(0, 0, 64, 64);
      track.requestFrame?.();
      await new Promise((r) => setTimeout(r, 35));
    }
    rec.stop();
    await stopped;
    c.remove();
    return {
      mime,
      bytes: Array.from(new Uint8Array(await new Blob(chunks, { type: mime }).arrayBuffer())),
    };
  });
  expect(recorded.bytes.length).toBeGreaterThan(300);

  await page.route('**/api/exercise-catalog/*/video*', async (route) => {
    await route.fulfill({ status: 200, contentType: recorded.mime, body: Buffer.from(recorded.bytes) });
  });
  await page.route('**/api/exercise-catalog', async (route) => {
    const response = await route.fetch();
    const list = await response.json();
    const enriched = list.map((item) =>
      ['supino_reto', 'agachamento', 'puxada_frente'].includes(item.key)
        ? { ...item, has_video: 1, tips: `Dica teste ${item.name}` }
        : item,
    );
    await route.fulfill({ response, json: enriched });
  });

  // 1) Sistema principal: aba Treinos -> Novo modelo
  await page.reload();
  await page.locator('.tab[data-tab="workouts"]').click();
  await page.locator('#btnNewTemplate').click();
  await expect(page.locator('#workoutTemplateForm')).toBeVisible();

  const tplSelect = page.locator('#templateRows .wk-ex-row select.wk-ex-key').first();
  await tplSelect.selectOption('supino_reto');
  await expect(page.locator('#templateRows .wk-ex-row video.ex-anim-video').first()).toHaveAttribute('src', /\/api\/exercise-catalog\/supino_reto\/video/);

  await tplSelect.selectOption('agachamento');
  await expect(page.locator('#templateRows .wk-ex-row video.ex-anim-video').first()).toHaveAttribute('src', /\/api\/exercise-catalog\/agachamento\/video/);

  await page.locator('#templateRows .wk-ex-row .wk-ex-watch').first().click();
  await expect(page.locator('#wkExerciseVideoModal')).toBeVisible();
  await expect(page.locator('#wkVideoModalPlayer')).toHaveAttribute('src', /\/api\/exercise-catalog\/agachamento\/video/);
  await page.locator('#btnCloseWkVideoModal').click();
  await expect(page.locator('#wkExerciseVideoModal')).toHaveClass(/hidden/);

  // 2) Portal do Professor (/professor): Montar Treino e Novo Modelo
  await page.route('**/api/professor/auth/status', async (route) => {
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ authenticated: true, gymName: 'Academia Oxigênio' }) });
  });
  await page.route('**/api/professor/dashboard', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        professor: { id: 1, name: 'Prof Teste' },
        students: [{ id: 10, name: 'Aluno Demo', status: 'active', plan_name: 'Mensal', active_workouts_count: 0 }],
        workoutRequests: [],
        workoutExpiryDays: 45,
        exerciseCatalog: [
          { key: 'supino_reto', name: 'Supino Reto', muscle_group: 'Peito', equipment: 'Barra', tips: 'Escápulas retraídas', has_video: 1 },
          { key: 'agachamento', name: 'Agachamento Livre', muscle_group: 'Pernas', equipment: 'Barra', tips: 'Joelhos alinhados', has_video: 1 },
        ],
        workoutTemplates: [],
        classes: [],
        stats: { totalStudents: 1, activeStudents: 1, templatesCount: 0, catalogCount: 2, videosCount: 2, noWorkoutCount: 1, expiredWorkoutCount: 0, pendingRequestsCount: 0 },
      }),
    });
  });
  await page.route('**/api/professor/members/10/**', async (route) => {
    const url = route.request().url();
    if (url.endsWith('/overview')) {
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ parq: null, pendingRequests: [], loadHistory: [] }) });
    }
    return route.fulfill({ status: 200, contentType: 'application/json', body: '[]' });
  });

  await page.goto('/professor');
  await expect(page.locator('#profPortalView')).toBeVisible();
  await page.locator('[data-open-student="10"]').click();
  await page.locator('#btnProfNewWorkout').click();
  await page.locator('#pwExercisesList .prof-ex-row select[data-ex-key]').first().selectOption('supino_reto');
  await expect(page.locator('#pwExercisesList .prof-ex-row video.prof-ex-thumb').first()).toHaveAttribute('src', /\/api\/exercise-catalog\/supino_reto\/video/);
  await page.locator('#pwExercisesList [data-preview-ex-video="supino_reto"]').first().click();
  await expect(page.locator('#profExercisePreviewModal')).toBeVisible();
  await expect(page.locator('#profPreviewModalVideo')).toHaveAttribute('src', /\/api\/exercise-catalog\/supino_reto\/video/);
  await page.locator('#btnProfClosePreviewModal').click();
  await expect(page.locator('#profExercisePreviewModal')).toHaveClass(/hidden/);

  // Aba Modelos do /professor -> + Novo Modelo
  await page.locator('[data-prof-tab="templates"]').click();
  await page.locator('#btnProfNewTemplate').click();
  await page.locator('#ptExercisesList .prof-ex-row select[data-ex-key]').first().selectOption('agachamento');
  await expect(page.locator('#ptExercisesList .prof-ex-row video.prof-ex-thumb').first()).toHaveAttribute('src', /\/api\/exercise-catalog\/agachamento\/video/);

  expect(errors).toEqual([]);
});

test('Modal FaceID: ajusta webcam automaticamente em ambiente escuro ou claro e reseta ao abrir outro aluno', async ({ page }) => {
  const errors = trackErrors(page);
  await page.addInitScript(() => {
    window.__mockCamFill = 'rgb(28, 28, 28)';
    if (!navigator.mediaDevices) navigator.mediaDevices = {};
    navigator.mediaDevices.getUserMedia = async () => {
      const c = document.createElement('canvas');
      c.width = 320;
      c.height = 240;
      const ctx = c.getContext('2d');
      const stream = c.captureStream(30);
      const track = stream.getVideoTracks()[0];
      let stopped = false;
      const origStop = track.stop.bind(track);
      track.stop = () => { stopped = true; origStop(); };
      const draw = () => {
        if (stopped) return;
        ctx.fillStyle = window.__mockCamFill || 'rgb(28, 28, 28)';
        ctx.fillRect(0, 0, 320, 240);
        track.requestFrame?.();
        requestAnimationFrame(draw);
      };
      draw();
      return stream;
    };
  });

  await page.goto('/');
  await expect(page.locator('#btnRelease')).toBeVisible();
  await expect(page.locator('button.tab[data-tab="products"]')).toBeHidden();
  await expect(page.locator('[data-go="products"]')).toBeHidden();

  await page.evaluate(() => window.openFaceModal(1, 'Aluno Escuro'));
  await expect(page.locator('#faceModal')).toBeVisible();
  await expect(page.locator('#webcamLiveCanvas')).toBeVisible();
  await expect(page.locator('#faceCamControls')).toBeVisible();
  await expect(page.locator('#faceCamLightBadge')).toContainText(/Pouca luz/);
  await expect(page.locator('#btnFaceCamAuto')).toHaveClass(/is-active/);

  await page.locator('#btnSnapCam').click();
  await expect(page.locator('#facePreview')).toBeVisible();
  const capturedLuma = await page.evaluate(async () => {
    const img = document.getElementById('facePreview');
    await img.decode?.();
    const c = document.createElement('canvas');
    c.width = 16;
    c.height = 16;
    const ctx = c.getContext('2d');
    ctx.drawImage(img, 0, 0, 16, 16);
    const px = ctx.getImageData(8, 8, 1, 1).data;
    return 0.2126 * px[0] + 0.7152 * px[1] + 0.0722 * px[2];
  });
  expect(capturedLuma).toBeGreaterThan(48);

  // Troca para cena muito clara, reabre câmera e valida redução automática + ajuste manual
  await page.evaluate(() => { window.__mockCamFill = 'rgb(245, 245, 245)'; });
  await page.locator('#btnStartCam').click();
  await expect(page.locator('#faceCamLightBadge')).toContainText(/Muito claro/);

  await page.locator('#btnFaceCamDarker').click();
  await expect(page.locator('#faceCamModeLabel')).toContainText('Manual (-15)');
  await expect(page.locator('#btnFaceCamAuto')).not.toHaveClass(/is-active/);

  // Fechar e abrir outro aluno deve voltar para Modo Automático
  await page.locator('#btnCloseFaceModal').click();
  await page.evaluate(() => window.openFaceModal(2, 'Aluno Novo'));
  await expect(page.locator('#faceCamModeLabel')).toContainText('Automático');
  await expect(page.locator('#btnFaceCamAuto')).toHaveClass(/is-active/);
  await page.locator('#btnCloseFaceModal').click();

  expect(errors).toEqual([]);
});

test('Tela da catraca: exibe temas sazonais de Goiania/GO e troca entre automatico e manual', async ({ page }) => {
  const errors = trackErrors(page);

  await page.goto('/');
  await page.locator('button.tab[data-tab="settings"]').click();
  await page.locator('#settingsNav button[data-settings-cat="devices"]').click();
  await page.locator('#settingsSubNav button.settings-subnav-btn', { hasText: /Temas & Datas Comemorativas/ }).click();
  await expect(page.locator('#settings-turnstile-themes')).toBeVisible();

  // Ativa Natal manualmente e confirma logo festiva + particulas de neve na tela da catraca
  await page.locator('#turnstileThemeMode').selectOption('manual');
  await page.locator('#turnstileThemeManualId').selectOption('natal');
  await page.locator('#turnstileThemeForm button[type="submit"]').click();
  await expect(page.locator('#turnstileThemeActiveBadge')).toContainText('Natal');

  await page.goto('/catraca.html');
  await expect(page.locator('#displayBrandLogo')).toHaveAttribute('src', '/oxigenio-natal.jpg');
  await expect(page.locator('#displayThemeBadge')).toContainText('Natal');
  await expect(page.locator('#displayHolidayGreeting')).toContainText('Natal');
  await expect(page.locator('#themeSceneCanvas')).toHaveAttribute('data-scene', 'natal');
  await expect(page.locator('#themeGarland')).toBeVisible();
  await expect(page.locator('#themeGarland')).toHaveAttribute('data-garland', 'lights');
  await expect(page.locator('#displayIcon')).toContainText('🎄');

  // Troca manualmente para Aniversario de Goiania usando o calendario na UI
  await page.goto('/');
  await page.locator('button.tab[data-tab="settings"]').click();
  await page.locator('#settingsNav button[data-settings-cat="devices"]').click();
  await page.locator('#settingsSubNav button.settings-subnav-btn', { hasText: /Temas & Datas Comemorativas/ }).click();
  await page.locator('#turnstileHolidayCalendarDetails summary').click();
  await page.locator('[data-activate-turnstile-theme="aniversario_goiania"]').click();
  await expect(page.locator('#turnstileThemeActiveBadge')).toContainText('Goiânia');

  await page.goto('/catraca.html');
  await expect(page.locator('#displayThemeBadge')).toContainText('Goiânia');
  await expect(page.locator('#displayBrandLogo')).toHaveAttribute('src', '/themes/oxigenio-goiania.jpg');
  await expect(page.locator('#themeSceneCanvas')).toHaveAttribute('data-scene', 'goiania_ipe');
  await expect(page.locator('#themeGarland')).toHaveAttribute('data-garland', 'ipe');

  // Volta para o modo automatico
  await page.evaluate(async () => {
    await fetch('/api/turnstile/themes', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'auto', manualId: 'default' }),
    });
  });

  expect(errors).toEqual([]);
});

test('Recepcao: botões manuais Crédito/Débito visíveis direto, cadastro abre FaceID e aplica Eletroposto Yellot 5%', async ({ page, request }) => {
  const errors = trackErrors(page);

  const modsRes = await request.get('/api/modalities');
  const modalities = await modsRes.json();
  const plansRes = await request.get('/api/plans');
  const plans = await plansRes.json();
  const paidPlan = plans.find((p) => Number(p.price_cents) >= 10000 && Number(p.duration_days) >= 28) || plans.find((p) => Number(p.price_cents) > 0);
  expect(paidPlan).toBeTruthy();

  await page.goto('/');

  // 1) Verifica botões manuais de Crédito e Débito visíveis direto na Diária Avulsa
  await page.locator('#btnOpenDayPassDash').click();
  await expect(page.locator('#dayPassModal')).toBeVisible();
  await expect(page.locator('#dayPassModal [data-day-pass-manual="credit"]')).toBeVisible();
  await expect(page.locator('#dayPassModal [data-day-pass-manual="debit"]')).toBeVisible();
  await page.locator('#btnCloseDayPassModal').click();

  // 2) Cadastro novo com Eletroposto Yellot 5% -> abre FaceID -> fecha -> avança para Mensalidade com desconto
  await page.locator('.tab[data-tab="members"]').click();
  await page.locator('#btnNewMember').click();
  const uniqueSuffix = String(Date.now()).slice(-6);
  const memberName = `Aluno Yellot E2E ${uniqueSuffix}`;
  // Gera CPF válido dinamicamente
  const base9 = String(900000000 + Number(uniqueSuffix)).slice(0, 9);
  const calcDigit = (s) => {
    let sum = 0;
    for (let i = 0; i < s.length; i += 1) sum += Number(s[i]) * (s.length + 1 - i);
    const rem = (sum * 10) % 11;
    return rem === 10 ? 0 : rem;
  };
  const d1 = calcDigit(base9);
  const d2 = calcDigit(base9 + d1);
  const validCpf = `${base9}${d1}${d2}`;

  await page.locator('#mName').fill(memberName);
  await page.locator('#mDoc').fill(validCpf);
  await page.locator('#btnMemberStep1Next').click();

  const firstPlanCard = page.locator('#memberPlanCards button[data-plan-id]').first();
  await expect(firstPlanCard).toBeVisible();
  const chosenPlanId = Number(await firstPlanCard.getAttribute('data-plan-id'));
  const chosenPlan = plans.find((p) => Number(p.id) === chosenPlanId) || paidPlan;
  await firstPlanCard.click();
  await expect(page.locator('#mYellotDiscount')).toBeHidden();
  await page.locator('#btnMemberSubmit').click();

  // Deve abrir imediatamente o modal de foto FaceID
  await expect(page.locator('#faceModal')).toBeVisible();
  await expect(page.locator('#faceModal')).toContainText(new RegExp(memberName, 'i'));
  await page.locator('#btnCloseFaceModal').click();
  await expect(page.locator('#faceModal')).toHaveClass(/hidden/);

  // 3) Ao fechar a foto, avança direto para Mensalidades com aluno selecionado, valor integral e botões manuais Crédito/Débito visíveis direto
  await expect(page.locator('#tab-billing')).toHaveClass(/active/);
  await expect(page.locator('#billingSummary')).toContainText(new RegExp(memberName, 'i'));
  const expectedAmount = (Number(chosenPlan.price_cents) / 100).toFixed(2);
  await expect(page.locator('#pAmount')).toHaveValue(expectedAmount);
  await expect(page.locator('#quickConfirmMethods [data-quick-confirm="credit"]')).toBeVisible();
  await expect(page.locator('#quickConfirmMethods [data-quick-confirm="debit"]')).toBeVisible();

  expect(errors).toEqual([]);
});

test('Portal do Aluno: Esqueci minha senha mantem a senha atual valendo', async ({ page, request }) => {
  const errors = trackErrors(page);
  const doc = '11144477735';
  const created = await request.post('/api/members', {
    data: { name: 'Rita Reset E2E', document: doc, phone: '62999990011', access_role: 'student' },
  });
  expect(created.ok()).toBe(true);
  const { id } = await created.json();
  const reset = await request.post(`/api/members/${id}/portal-reset-password`);
  const { code } = await reset.json();
  await request.post('/api/student/auth/login', { data: { identifier: doc, secret: code } });
  const changed = await request.put('/api/student/me/password', { data: { new_password: 'minhasenha1' } });
  expect(changed.ok()).toBe(true);

  const openPasswordStep = async () => {
    await page.goto('/aluno');
    await page.locator('#stLoginIdentifier').fill(doc);
    await page.locator('#stLoginSubmitBtn').click();
    await expect(page.locator('#stLoginSecret')).toBeVisible();
  };

  await openPasswordStep();
  const forgot = page.waitForResponse((r) => r.url().includes('/api/student/auth/forgot-password'));
  await page.locator('#btnStudentForgotPass').click();
  expect((await forgot).status()).toBe(200);

  await openPasswordStep();
  await page.locator('#stLoginSecret').fill('minhasenha1');
  const login = page.waitForResponse((r) => r.url().includes('/api/student/auth/login'));
  await page.locator('#stLoginSubmitBtn').click();
  expect((await login).status()).toBe(200);
  await expect(page.locator('#studentLoginForm')).toBeHidden();
  expect(errors).toEqual([]);
});

test('Preço da diária definido nas Configurações aparece no balcão e na cobrança', async ({ page, request }) => {
  const errors = trackErrors(page);
  await page.goto('/');
  await page.locator('button.tab[data-tab="settings"]').click();
  await expect(page.locator('#settingsForm')).toHaveJSProperty('inert', false);
  await expect(page.locator('#sDayPassPrice')).toHaveValue('20.00');
  await page.locator('#sDayPassPrice').fill('25.50');
  await page.locator('#settingsForm button[type="submit"]').click();
  await expect(page.locator('#toast')).toContainText('Configurações salvas');

  try {
    await page.reload();
    await page.locator('button.tab[data-tab="balcao"]').click();
    await expect(page.locator('#btnOpenDayPassDash')).toContainText('25,50');
    await page.locator('#btnOpenDayPassDash').click();
    await page.locator('#btnDayPassQtyPlus').click();
    await expect(page.locator('#dayPassAmount')).toHaveValue('51.00');

    // Preço alterado em outro computador com o painel já aberto
    await page.locator('#btnCloseDayPassModal').click();
    await request.put('/api/settings', { data: { day_pass_price_cents: 3000 } });
    await page.locator('#btnOpenDayPassDash').click();
    await expect(page.locator('#dayPassAmount')).toHaveValue('30.00');
  } finally {
    await request.put('/api/settings', { data: { day_pass_price_cents: 2000 } });
  }
  expect(errors).toEqual([]);
});

test('Pesquisa de satisfação: aluno responde no portal e pode adiar', async ({ page, request }) => {
  const errors = trackErrors(page);
  const doc = generateValidCpf();
  const created = await request.post('/api/members', { data: { name: 'Aluno Pesquisa E2E', document: doc, status: 'active' } });
  const member = await created.json();
  const { code } = await (await request.post(`/api/members/${member.id}/portal-reset-password`)).json();
  await page.request.post('/api/student/auth/login', { data: { identifier: doc, secret: code } });

  // O aluno acabou de ser criado; simula a pesquisa liberada depois de 14 dias.
  await page.route('**/api/student/auth/status', async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...(await response.json()), surveyDue: true } });
  });
  let sent = null;
  await page.route('**/api/student/me/survey', async (route) => {
    sent = route.request().postDataJSON();
    await route.fulfill({ status: 201, json: { ok: true } });
  });

  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/aluno');
  const card = page.locator('#stSurveyCard');
  await expect(card).toBeVisible();
  await expect(page.locator('#btnSendSurvey')).toBeHidden();
  await page.locator('#btnSnoozeSurvey').click();
  await expect(card).toBeHidden();
  await page.reload();
  await expect(page.locator('#stHomeTodayCard')).toBeVisible();
  await expect(card).toBeHidden();

  await page.evaluate((id) => localStorage.removeItem(`oxigenio_survey_snooze_${id}`), member.id);
  await page.reload();
  await card.locator('input[value="4"]').check();
  await expect(card.locator('.survey-stars .is-on')).toHaveCount(4);
  await page.locator('#stSurveyComment').fill('Gostei dos professores');
  await page.locator('#btnSendSurvey').click();
  await expect(page.locator('#toast')).toContainText('Obrigado');
  await expect(card).toBeHidden();
  expect(sent).toEqual({ rating: 4, comment: 'Gostei dos professores' });
  expect(errors).toEqual([]);
});
