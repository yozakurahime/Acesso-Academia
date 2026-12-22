const studentState = {
  data: null,
  gamification: null,
  selectedWorkoutId: null,
  activePixChargeId: null,
  pixPollTimer: null,
  restTimers: {},
  expandedExercises: new Set(),
  completingWorkout: false,
};

function esc(val) {
  return String(val ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function sanitizeHttpUrl(url) {
  if (!url) return '';
  try {
    const parsed = new URL(String(url), window.location.origin);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:' ? parsed.href : '';
  } catch {
    return '';
  }
}

function sanitizeQrImageSrc(val) {
  const raw = String(val || '').trim();
  if (!raw) return '';
  if (/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/i.test(raw)) return raw;
  if (/^[A-Za-z0-9+/=]+$/.test(raw)) return `data:image/png;base64,${raw}`;
  return '';
}

function stopPortalPixPolling() {
  if (studentState.pixPollTimer) {
    clearInterval(studentState.pixPollTimer);
    studentState.pixPollTimer = null;
  }
}

function clearAllRestTimers() {
  Object.values(studentState.restTimers).forEach(({ interval }) => clearInterval(interval));
  studentState.restTimers = {};
  studentState.activeRestExerciseId = null;
  document.getElementById('stFloatingRestBar')?.classList.add('hidden');
  document.getElementById('stNavWorkoutsRestBadge')?.classList.add('hidden');
  document.getElementById('studentPortalView')?.classList.remove('has-floating-rest');
}

function formatTimerMmSs(totalSec) {
  const sec = Math.max(0, Math.ceil(Number(totalSec || 0)));
  const mm = String(Math.floor(sec / 60)).padStart(2, '0');
  const ss = String(sec % 60).padStart(2, '0');
  return `${mm}:${ss}`;
}

function syncFloatingRestBar() {
  const bar = document.getElementById('stFloatingRestBar');
  const timeEl = document.getElementById('stFloatingRestTime');
  const labelEl = document.getElementById('stFloatingRestLabel');
  const navBadge = document.getElementById('stNavWorkoutsRestBadge');
  const portal = document.getElementById('studentPortalView');
  if (!bar || !timeEl) return;
  const entries = Object.entries(studentState.restTimers);
  if (!entries.length) {
    studentState.activeRestExerciseId = null;
    bar.classList.add('hidden');
    navBadge?.classList.add('hidden');
    portal?.classList.remove('has-floating-rest');
    return;
  }
  const [exId, timer] = entries[entries.length - 1];
  studentState.activeRestExerciseId = Number(exId);
  const rem = remainingRestSeconds(timer);
  const formatted = formatTimerMmSs(rem);
  timeEl.textContent = formatted;
  if (labelEl) {
    labelEl.textContent = timer.exerciseName || 'Descanso';
  }
  const isWorkoutsTab = (portal?.dataset?.activeTab || 'home') === 'workouts';
  if (isWorkoutsTab) {
    bar.classList.remove('hidden');
    portal?.classList.add('has-floating-rest');
    navBadge?.classList.add('hidden');
  } else {
    bar.classList.add('hidden');
    portal?.classList.remove('has-floating-rest');
    if (navBadge) {
      navBadge.textContent = formatted;
      navBadge.classList.remove('hidden');
    }
  }
}

function switchProgressSubtab(subtab) {
  document.querySelectorAll('[data-progress-subtab]').forEach((b) => {
    const active = b.dataset.progressSubtab === subtab;
    b.classList.toggle('active', active);
    b.setAttribute('aria-selected', String(active));
  });
  document.querySelectorAll('[data-progress-panel]').forEach((p) => {
    p.classList.toggle('hidden', p.dataset.progressPanel !== subtab);
  });
  document.getElementById('stFitnessPeriod')?.classList.toggle('hidden', subtab !== 'summary');
}

function switchStudentTab(tab) {
  const validTabs = new Set(['home', 'workouts', 'progress', 'payments', 'profile']);
  const targetTab = validTabs.has(tab) ? tab : 'home';
  const portalView = document.getElementById('studentPortalView');
  if (portalView) portalView.dataset.activeTab = targetTab;
  document.querySelectorAll('.student-tab-btn').forEach((b) => {
    const active = b.dataset.stTab === targetTab;
    b.classList.toggle('active', active);
    b.setAttribute('aria-selected', String(active));
    b.tabIndex = active ? 0 : -1;
  });
  document.getElementById('stTabHome')?.classList.toggle('hidden', targetTab !== 'home');
  document.getElementById('stTabWorkouts')?.classList.toggle('hidden', targetTab !== 'workouts');
  document.getElementById('stTabProgress')?.classList.toggle('hidden', targetTab !== 'progress');
  document.getElementById('stTabPayments')?.classList.toggle('hidden', targetTab !== 'payments');
  document.getElementById('stTabProfile')?.classList.toggle('hidden', targetTab !== 'profile');
  if (targetTab === 'workouts') {
    observeLazyExerciseVideos(document.getElementById('stExercisesGrid'));
  }
  syncFloatingRestBar();
}

function resetStudentUi() {
  closeSurvey();
  clearAllRestTimers();
  stopPortalPixPolling();
  studentState.data = null;
  studentState.gamification = null;
  studentState.selectedWorkoutId = null;
  studentState.activePixChargeId = null;
  studentState.expandedExercises.clear();
  studentState.completingWorkout = false;
  const payEmail = document.getElementById('stPayEmail');
  if (payEmail) payEmail.value = '';
  document.getElementById('stPixBox')?.classList.add('hidden');
  const checkout = document.getElementById('stCheckoutBox');
  if (checkout) {
    checkout.classList.add('hidden');
    delete checkout.dataset.chargeId;
  }
  document.getElementById('stCheckoutLink')?.removeAttribute('href');
  const pixCode = document.getElementById('stPixCode');
  if (pixCode) pixCode.value = '';
  const pixQr = document.getElementById('stPixQr');
  if (pixQr) {
    pixQr.src = '';
    pixQr.classList.add('hidden');
  }
  document.getElementById('stSubBox')?.classList.add('hidden');
  const subLink = document.getElementById('stSubLink');
  if (subLink) subLink.href = '#';
  const aliasInput = document.getElementById('stFitnessAlias');
  if (aliasInput) aliasInput.value = '';
  switchProgressSubtab('summary');
  switchStudentTab('home');
}

async function withBusyButton(btn, fn, busyText = '') {
  if (btn?.disabled) return;
  const prevText = btn ? btn.textContent : '';
  if (btn) {
    btn.disabled = true;
    btn.classList.add('is-busy');
    if (busyText) btn.textContent = busyText;
  }
  try {
    return await fn();
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.classList.remove('is-busy');
      if (busyText && btn.textContent === busyText) btn.textContent = prevText;
    }
  }
}

function fmtMoney(cents) {
  return (Number(cents || 0) / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
}

function fmtDateBr(iso) {
  if (!iso) return '-';
  const m = String(iso).match(/^(\d{4})-(\d{2})-(\d{2})/);
  return m ? `${m[3]}/${m[2]}/${m[1]}` : String(iso);
}

function showToast(msg, isError = false) {
  const el = document.getElementById('toast');
  el.textContent = msg;
  el.className = `toast ${isError ? 'err' : 'ok'}`;
  el.classList.remove('hidden');
  clearTimeout(showToast._t);
  showToast._t = setTimeout(() => el.classList.add('hidden'), 4000);
}

async function api(url, opts = {}) {
  let res;
  try {
    res = await fetch(url, {
      headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
      ...opts,
    });
  } catch (networkErr) {
    const err = new Error('Sem conexão com a internet. Verifique sua rede.');
    err.isNetworkError = true;
    err.cause = networkErr;
    throw err;
  }
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && !url.includes('/auth/login') && !url.includes('/auth/status')) {
    await clearStudentOfflineCache();
    resetStudentUi();
    document.getElementById('studentLoginView').classList.remove('hidden');
    document.getElementById('studentPortalView').classList.add('hidden');
  }
  if (!res.ok) {
    const err = new Error(data.error || `Erro HTTP ${res.status}`);
    err.status = res.status;
    err.isNetworkError = res.status === 503;
    throw err;
  }
  return data;
}

function initialsOf(name) {
  const parts = String(name || 'A').trim().split(/\s+/);
  return ((parts[0]?.[0] || '') + (parts[1]?.[0] || '')).toUpperCase() || 'A';
}

function localIsoDate(d = new Date()) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function doneStorageKey() {
  const today = localIsoDate();
  const memberId = studentState.data?.member?.id || 'anon';
  return `oxigenio_done_${memberId}_${today}`;
}

function getTodayDoneMap() {
  try {
    return JSON.parse(localStorage.getItem(doneStorageKey()) || '{}');
  } catch {
    return {};
  }
}

function updateWorkoutChecklistUi(exercises, map = getTodayDoneMap()) {
  const checklist = document.getElementById('stWorkoutChecklist');
  const wrap = document.getElementById('stWorkoutProgressWrap');
  const fill = document.getElementById('stWorkoutProgressFill');
  const resetBtn = document.getElementById('btnResetWorkoutCheck');
  const completeBtn = document.getElementById('stCompleteWorkout');

  if (!exercises?.length) {
    if (checklist) checklist.textContent = '';
    wrap?.classList.add('hidden');
    completeBtn?.classList.remove('is-ready');
    return;
  }

  const checked = exercises.filter((exercise) => map[exercise.id]).length;
  const pct = Math.round((checked / exercises.length) * 100);
  if (checklist) {
    checklist.textContent = `${checked} de ${exercises.length} ${exercises.length === 1 ? 'exercício marcado' : 'exercícios marcados'} (${pct}%)`;
  }
  wrap?.classList.remove('hidden');
  if (fill) fill.style.width = `${pct}%`;
  resetBtn?.classList.toggle('hidden', checked === 0);
  if (completeBtn && !completeBtn.disabled) {
    const allDone = checked === exercises.length;
    completeBtn.classList.toggle('is-ready', allDone);
    if (!completeBtn.dataset.confirmEmpty) {
      completeBtn.textContent = allDone ? '100% marcado — Concluir treino de hoje ✓' : 'Concluir treino de hoje';
    }
  }
}

function toggleExerciseDone(exId) {
  const map = getTodayDoneMap();
  const nextDone = !map[exId];
  map[exId] = nextDone;
  localStorage.setItem(doneStorageKey(), JSON.stringify(map));
  if (nextDone) studentState.expandedExercises.delete(Number(exId));
  renderWorkouts();
}

function renderAvatar(imgEl, emptyEl, photo, name) {
  if (photo) {
    imgEl.src = photo;
    imgEl.classList.remove('hidden');
    emptyEl.classList.add('hidden');
  } else {
    imgEl.src = '';
    imgEl.classList.add('hidden');
    emptyEl.textContent = initialsOf(name);
    emptyEl.classList.remove('hidden');
  }
}

function computeMemberCelebration(member) {
  if (!member) return null;
  const firstName = String(member.name || 'Aluno').trim().split(/\s+/)[0];
  const now = new Date();
  const todayMmDd = `${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  const messages = [];
  let icon = '🎉';
  let title = '';

  const birthMatch = String(member.birth_date || '').match(/^\d{4}-(\d{2})-(\d{2})/);
  if (birthMatch && `${birthMatch[1]}-${birthMatch[2]}` === todayMmDd) {
    icon = '🎂';
    title = `Feliz Aniversário, ${firstName}!`;
    messages.push('A família Academia Oxigênio deseja muita saúde, energia e novas conquistas dentro e fora dos treinos!');
  }

  const createdMatch = String(member.created_at || '').match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (createdMatch) {
    const joined = new Date(Number(createdMatch[1]), Number(createdMatch[2]) - 1, Number(createdMatch[3]));
    const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const diffDays = Math.floor((todayStart - joined) / 86400000);
    const monthsDiff = (todayStart.getFullYear() - joined.getFullYear()) * 12 + (todayStart.getMonth() - joined.getMonth());
    const nearAnniversaryDay = Math.abs(todayStart.getDate() - joined.getDate()) <= 1;

    if (diffDays >= 0 && diffDays <= 1) {
      if (!title) {
        icon = '💪';
        title = `Bem-vindo(a) à Academia Oxigênio, ${firstName}!`;
      }
      messages.push('Que alegria ter você com a gente! Conte com nossa equipe para alcançar seus objetivos.');
    } else if (monthsDiff >= 12 && monthsDiff % 12 === 0 && nearAnniversaryDay) {
      const years = monthsDiff / 12;
      if (!title) {
        icon = '🏆';
        title = `${years} ${years === 1 ? 'ano' : 'anos'} de Academia Oxigênio, ${firstName}!`;
      }
      messages.push(`Parabéns por completar ${years} ${years === 1 ? 'ano' : 'anos'} treinando com a gente! Sua constância inspira.`);
    } else if ([1, 3, 6].includes(monthsDiff) && nearAnniversaryDay) {
      if (!title) {
        icon = '🔥';
        title = `${monthsDiff} ${monthsDiff === 1 ? 'mês' : 'meses'} com a gente, ${firstName}!`;
      }
      messages.push(
        monthsDiff === 1
          ? 'Você completou seu primeiro mês na Academia Oxigênio! O passo mais difícil já foi dado — continue firme!'
          : `Parabéns pelos ${monthsDiff} meses de foco e evolução na Academia Oxigênio!`,
      );
    }
  }

  if (!title || !messages.length) return null;
  return { icon, title, message: messages.join(' ') };
}

function renderStudentNotices(notices) {
  const banner = document.getElementById('stNoticesBanner');
  const list = document.getElementById('stNoticesList');
  const summaryText = document.getElementById('stNoticesSummaryText');
  if (!banner || !list) return;
  const items = Array.isArray(notices)
    ? notices.map((n) => String(n || '').trim()).filter(Boolean)
    : [];
  if (!items.length) {
    list.replaceChildren();
    banner.open = false;
    banner.classList.add('hidden');
    return;
  }
  if (summaryText) {
    summaryText.textContent = items.length === 1
      ? '📢 1 comunicado da academia'
      : `📢 ${items.length} comunicados da academia`;
  }
  list.replaceChildren(
    ...items.map((text) => {
      const li = document.createElement('li');
      li.textContent = text;
      return li;
    }),
  );
  banner.open = false;
  banner.classList.remove('hidden');
}

function renderCelebrationBanner(member) {
  const banner = document.getElementById('stCelebrationBanner');
  if (!banner) return;
  const dismissKey = `oxigenio_celebration_dismissed_${member.id}_${new Date().toISOString().slice(0, 10)}`;
  if (sessionStorage.getItem(dismissKey)) {
    banner.classList.add('hidden');
    return;
  }
  const celebration = computeMemberCelebration(member);
  if (!celebration) {
    banner.classList.add('hidden');
    return;
  }
  document.getElementById('stCelebrationIcon').textContent = celebration.icon;
  document.getElementById('stCelebrationTitle').textContent = celebration.title;
  document.getElementById('stCelebrationMessage').textContent = celebration.message;
  const det = banner.querySelector('details.celebration-body');
  if (det) det.open = false;
  banner.classList.remove('hidden');

  const closeBtn = document.getElementById('btnDismissCelebration');
  if (closeBtn) {
    closeBtn.onclick = () => {
      sessionStorage.setItem(dismissKey, '1');
      banner.classList.add('hidden');
    };
  }
}

function computeValidityDays(validUntil) {
  if (!validUntil) return null;
  const m = String(validUntil).match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!m) return null;
  const now = new Date();
  const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const dueStart = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return Math.round((dueStart - todayStart) / 86400000);
}

function renderQuickSummary(d) {
  const m = d?.member;
  if (!m) return;
  const valCard = document.getElementById('stSummaryValidityCard');
  const valValue = document.getElementById('stSummaryValidityValue');
  const valSub = document.getElementById('stSummaryValiditySub');
  const weekValue = document.getElementById('stSummaryWeekValue');
  const weekSub = document.getElementById('stSummaryWeekSub');
  const faceValue = document.getElementById('stSummaryFaceValue');
  const faceSub = document.getElementById('stSummaryFaceSub');

  if (valCard && valValue && valSub) {
    valCard.classList.remove('is-warn', 'is-danger');
    if (m.partner_provider === 'wellhub' || m.partner_provider === 'totalpass') {
      valValue.textContent = m.partner_provider === 'wellhub' ? 'Wellhub Ativo' : 'TotalPass Ativo';
      valSub.textContent = 'Convênio corporativo';
    } else {
      const diff = computeValidityDays(m.valid_until);
      if (diff === null) {
        valValue.textContent = m.plan_name || 'Sem vigência';
        valSub.textContent = 'Consulte a aba Pagamentos';
        valCard.classList.add('is-warn');
      } else if (diff < 0) {
        valValue.textContent = `Vencida há ${Math.abs(diff)}d`;
        valSub.textContent = `Venceu em ${fmtDateBr(m.valid_until)}`;
        valCard.classList.add('is-danger');
      } else if (diff === 0) {
        valValue.textContent = 'Vence hoje!';
        valSub.textContent = m.plan_name || 'Renove pelo portal';
        valCard.classList.add('is-warn');
      } else if (diff <= 5) {
        valValue.textContent = `Faltam ${diff} ${diff === 1 ? 'dia' : 'dias'}`;
        valSub.textContent = `Até ${fmtDateBr(m.valid_until)}`;
        valCard.classList.add('is-warn');
      } else {
        valValue.textContent = `Em dia (${diff}d)`;
        valSub.textContent = `Até ${fmtDateBr(m.valid_until)}`;
      }
    }
  }

  if (weekValue && weekSub) {
    const visitsCount = d.fitness?.visits?.length || 0;
    const goal = d.fitness?.goal || 3;
    weekValue.textContent = `${visitsCount} de ${goal} treinos`;
    weekSub.textContent = visitsCount >= goal ? 'Meta da semana batida! 🔥' : `Faltam ${Math.max(0, goal - visitsCount)} na semana`;
  }

  if (faceValue && faceSub) {
    faceValue.textContent = m.face_registered ? 'FaceID Ativo ✓' : 'FaceID Pendente';
    faceSub.textContent = `Matrícula #${m.id}`;
  }
}

function renderFinancialSummary(d) {
  const m = d?.member;
  const grid = document.getElementById('stFinancialCards');
  if (grid && m) {
    const creditCents = Number(m.credit_cents || 0);
    const debtCents = Number(m.open_debt_cents || 0);
    grid.innerHTML = [
      `<div class="student-stat-card"><span class="student-stat-label">Plano Atual</span><strong>${esc(m.plan_name || 'Sem plano')}</strong><small class="muted">Validade: ${fmtDateBr(m.valid_until)}</small></div>`,
      creditCents > 0
        ? `<div class="student-stat-card"><span class="student-stat-label">Crédito Disponível</span><strong class="delta-positive">${fmtMoney(creditCents)}</strong><small class="muted">Abatido na renovação</small></div>`
        : '',
      debtCents > 0
        ? `<div class="student-stat-card is-warn"><span class="student-stat-label">Saldo em Aberto</span><strong class="delta-negative">${fmtMoney(debtCents)}</strong><small class="muted">Acerte na recepção ou Pix</small></div>`
        : '',
    ].filter(Boolean).join('');
  }

  const staticBox = document.getElementById('stStaticPixBox');
  if (staticBox) staticBox.classList.add('hidden');
}

function renderOpenItems(d) {
  const container = document.getElementById('stOpenItemsBox');
  const changeDetails = document.getElementById('stChangePlanDetails');
  if (!container) return;

  const m = d?.member || {};
  const plans = d?.plans || [];
  const openDebts = d?.openDebts || [];
  const isPartner = m.partner_provider === 'wellhub' || m.partner_provider === 'totalpass';

  if (isPartner) {
    const providerLabel = m.partner_provider === 'wellhub' ? 'Wellhub (Gympass)' : 'TotalPass';
    container.innerHTML = `
      <div class="st-all-good-card">
        <strong>Convênio ${esc(providerLabel)} ativo</strong>
        <p class="muted" style="margin:4px 0 0;">Seu acesso é liberado pelo check-in do aplicativo ${esc(providerLabel)}.</p>
      </div>`;
    if (changeDetails) changeDetails.classList.add('hidden');
    return;
  }

  if (changeDetails) {
    changeDetails.classList.remove('hidden');
    if (!m.plan_id) changeDetails.open = true;
  }

  const due = m.next_charge?.due || m.valid_until || null;
  const diffDays = due ? computeValidityDays(due) : null;
  const isPendingFirst = m.status === 'pending' && Boolean(m.plan_id);
  const hasOpenMembership = Boolean(m.plan_id) && (
    isPendingFirst
    || Boolean(m.next_charge && diffDays != null && diffDays <= 7)
    || (diffDays != null && diffDays <= 7)
  );

  const cards = [];
  if (hasOpenMembership) {
    const currentPlan = plans.find((p) => Number(p.id) === Number(m.plan_id));
    const amountCents = Number(m.next_charge?.amount || currentPlan?.price_cents || 0);
    const planLabel = m.plan_name || currentPlan?.name || 'Mensalidade';
    const isOverdue = !isPendingFirst && diffDays != null && diffDays < 0;
    const statusBadge = isPendingFirst
      ? '<span class="badge badge-pending">1º pagamento pendente</span>'
      : isOverdue
        ? `<span class="badge badge-blocked">Vencida há ${Math.abs(diffDays)} dia(s)</span>`
        : diffDays === 0
          ? '<span class="badge badge-pending">Vence hoje</span>'
          : `<span class="badge badge-pending">Vence em ${diffDays} dia(s)</span>`;
    const dueText = due ? `Vencimento: <strong>${fmtDateBr(due)}</strong>` : 'Aguardando 1º pagamento para liberar acesso';

    cards.push(`
      <div class="st-open-card ${isOverdue ? 'is-overdue' : ''}" data-open-plan-id="${Number(m.plan_id)}">
        <div class="st-open-header">
          <div>
            <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
              <strong style="font-size:16px;">Mensalidade em aberto</strong>
              ${statusBadge}
            </div>
            <p class="muted" style="margin:4px 0 0;font-size:13.5px;">${esc(planLabel)} · ${dueText}</p>
          </div>
          ${amountCents > 0 ? `<div class="st-open-price">${fmtMoney(amountCents)}</div>` : ''}
        </div>
        <div class="st-pay-methods">
          <button type="button" class="st-pay-method-btn st-pay-method-pix" data-open-pay="pix">
            <span class="st-pay-method-title">💠 Pagar com Pix</span>
            <span class="st-pay-method-sub">Libera na hora</span>
          </button>
          <button type="button" class="st-pay-method-btn" data-open-pay="card">
            <span class="st-pay-method-title">💳 Pagar no Cartão</span>
            <span class="st-pay-method-sub">Crédito 1x</span>
          </button>
        </div>
        <details class="pix-qr-details" style="margin-top:10px;">
          <summary>Prefere assinatura automática mensal no cartão?</summary>
          <div style="margin-top:10px;">
            <label>E-mail (para assinatura no cartão)
              <input type="email" class="st-open-sub-email" value="${esc(m.email || '')}" placeholder="seu@email.com" autocomplete="email" />
            </label>
            <div class="student-action-grid" style="margin-top:8px;">
              <button type="button" class="btn btn-secondary" data-open-pay="sub">Assinar no cartão</button>
            </div>
          </div>
        </details>
      </div>
    `);
  }

  for (const debt of openDebts) {
    cards.push(`
      <div class="st-debt-card">
        <div class="st-open-header">
          <div>
            <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
              <strong>Saldo pendente</strong>
              <span class="badge badge-pending">Em aberto</span>
            </div>
            <p class="muted" style="margin:4px 0 0;font-size:13px;">${debt.due_date ? `Vencimento: ${fmtDateBr(debt.due_date)}` : 'Saldo registrado na recepção'}${debt.notes ? ` · ${esc(debt.notes)}` : ''}</p>
            <small class="muted">Procure a recepção para quitar este saldo.</small>
          </div>
          <div class="st-open-price">${fmtMoney(debt.remaining_cents)}</div>
        </div>
      </div>
    `);
  }

  if (!cards.length) {
    if (m.plan_id && m.valid_until) {
      cards.push(`
        <div class="st-all-good-card">
          <strong>Tudo em dia! ✅</strong>
          <p class="muted" style="margin:4px 0 0;">Sua mensalidade (${esc(m.plan_name || 'Plano ativo')}) está paga até <strong>${fmtDateBr(m.valid_until)}</strong>.</p>
        </div>
      `);
    } else if (!m.plan_id) {
      cards.push(`
        <div class="st-open-card">
          <strong>Escolha seu plano abaixo para começar</strong>
          <p class="muted" style="margin:4px 0 0;">Selecione a modalidade, o período e escolha pagar com Pix ou Cartão.</p>
        </div>
      `);
    }
  }

  container.innerHTML = cards.join('');
}

function renderRecentCheckins(d) {
  const listEl = document.getElementById('stRecentCheckinsList');
  if (!listEl) return;
  const items = d?.recentCheckins || [];
  if (!items.length) {
    listEl.innerHTML = '<li class="muted">Nenhum acesso registrado recentemente.</li>';
    return;
  }
  listEl.innerHTML = items.map((c) => {
    const [datePart, timePart] = String(c.occurred_at || '').split(' ');
    return `<li><strong>${fmtDateBr(datePart)}</strong>${timePart ? ` às ${esc(timePart.slice(0, 5))}` : ''} · <span class="muted">${esc(c.event_label || 'Entrada autorizada')}</span></li>`;
  }).join('');
}

function renderPortal() {
  const d = studentState.data;
  if (!d?.member) return;
  const m = d.member;

  document.title = `${m.name} — Portal do Aluno`;
  document.getElementById('stMemberName').textContent = m.name;
  renderCelebrationBanner(m);
  renderStudentNotices(d.notices);
  const badge = document.getElementById('stStatusBadge');
  const statusMap = { active: ['Ativo', 'badge-active'], pending: ['Pendente', 'badge-pending'], blocked: ['Bloqueado', 'badge-blocked'] };
  const [label, cls] = statusMap[m.status] || [m.status || '-', 'badge-pending'];
  badge.textContent = label;
  badge.className = `badge ${cls}`;

  const planTxt = m.plan_name ? `${m.plan_name} · Validade: ${fmtDateBr(m.valid_until)}` : 'Sem plano vinculado';
  document.getElementById('stPlanSummary').textContent = planTxt;
  document.getElementById('stPayStatusLine').textContent = `Situação atual: ${label} · ${planTxt}`;

  renderAvatar(document.getElementById('stHeaderAvatar'), document.getElementById('stHeaderInitials'), m.profile_photo, m.name);
  renderAvatar(document.getElementById('stProfilePhotoPreview'), document.getElementById('stProfilePhotoEmpty'), m.profile_photo, m.name);
  const removePhotoBtn = document.getElementById('btnStRemovePhoto');
  if (removePhotoBtn) {
    const hasPhoto = Boolean(m.profile_photo);
    removePhotoBtn.disabled = !hasPhoto;
    removePhotoBtn.classList.toggle('hidden', !hasPhoto);
  }

  // Dados cadastrais
  const mods = (d.modalities || []).map((x) => x.name).join(', ') || m.modality_name || '-';
  const classes = (d.enrollments || []).map((c) => `${c.class_name} (${c.schedule || '-'})`).join(', ') || '-';
  document.getElementById('stMemberDetailsList').innerHTML = [
    `<li><strong>Nome:</strong> ${esc(m.name)}</li>`,
    `<li><strong>CPF:</strong> ${esc(m.document || '-')}</li>`,
    `<li><strong>WhatsApp:</strong> ${esc(m.phone || '-')}</li>`,
    `<li><strong>E-mail:</strong> ${esc(m.email || '-')}</li>`,
    `<li><strong>Modalidades:</strong> ${esc(mods)}</li>`,
    `<li><strong>Turmas:</strong> ${esc(classes)}</li>`,
  ].join('');

  // Senha
  const hasPersonalPass = Boolean(m.has_portal_password && !m.using_initial_code);
  document.getElementById('stPasswordHint').textContent = hasPersonalPass
    ? 'Você já possui uma senha pessoal. Informe a senha atual para alterá-la.'
    : 'Você entrou com o código de acesso. Defina sua senha pessoal abaixo (não precisa digitar o código novamente).';
  document.getElementById('stCurrentPassWrap')?.classList.toggle('hidden', !hasPersonalPass);

  const firstAccessBanner = document.getElementById('stFirstAccessBanner');
  if (firstAccessBanner) {
    let dismissedFirst = false;
    try {
      dismissedFirst = sessionStorage.getItem('oxigenio_dismiss_first_access') === '1';
    } catch {}
    firstAccessBanner.classList.toggle('hidden', hasPersonalPass || dismissedFirst);
  }

  // PAR-Q & Contrato Digital
  const contractStatus = document.getElementById('stContractStatus');
  const contractForm = document.getElementById('stContractForm');
  const contractSigInput = document.getElementById('stContractSignature');
  const parqBanner = document.getElementById('stParqPendingBanner');
  if (m.contract_signed_at) {
    contractStatus.textContent = `Assinado em ${fmtDateBr(m.contract_signed_at)} (${m.contract_signature || m.name}).`;
    contractForm.classList.add('hidden');
    parqBanner?.classList.add('hidden');
  } else {
    contractStatus.textContent = 'Pendente de assinatura. Assine abaixo para manter seu cadastro completo.';
    contractForm.classList.remove('hidden');
    parqBanner?.classList.remove('hidden');
    if (!contractSigInput.value) contractSigInput.value = m.name || '';
  }

  // Planos para pagamento (em cascata: Modalidade/Plano -> Turma se necessário -> Periodicidade)
  renderStudentPaymentSelectors(d);
  if (m.email && !document.getElementById('stPayEmail').value) {
    document.getElementById('stPayEmail').value = m.email;
  }

  // Histórico de pagamentos
  const pays = d.payments || [];
  document.getElementById('stPaymentsList').innerHTML = pays.length
    ? pays.map((p) => `<li>${fmtDateBr(p.paid_at)} · ${esc(p.plan_name || 'Mensalidade')} · ${fmtMoney(p.amount_cents)} (${esc(p.method)})</li>`).join('')
    : '<li class="muted">Nenhum pagamento registrado ainda.</li>';

  const contactPhone = document.getElementById('stContactPhone');
  const contactEmail = document.getElementById('stContactEmail');
  const contactEmergency = document.getElementById('stContactEmergency');
  if (contactPhone) contactPhone.value = formatStudentPhoneMask(m.phone || '');
  if (contactEmail) contactEmail.value = m.email || '';
  if (contactEmergency) contactEmergency.value = m.emergency_contact || '';

  renderQuickSummary(d);
  renderHome(d);
  renderSurveyCard(d);
  renderReferralSection(d);
  renderWorkoutRequestsList(d);
  renderFinancialSummary(d);
  renderOpenItems(d);
  renderRecentCheckins(d);
  renderWorkouts();
  renderFitness();
}

function renderReferralSection(d) {
  const ref = d?.referral;
  const badge = document.getElementById('stReferralCodeBadge');
  const meta = document.getElementById('stReferralMeta');
  const waBtn = document.getElementById('btnShareReferralWa');
  const list = document.getElementById('stReferralsList');
  if (!ref || !badge) return;
  badge.textContent = ref.code;
  const shareUrl = `${window.location.origin}/matricula.html?ref=${encodeURIComponent(ref.code)}`;
  if (badge.dataset) badge.dataset.shareUrl = shareUrl;
  if (meta) {
    meta.textContent = `${ref.rewardNote || 'Convide amigos para treinar!' } · ${ref.totalCount} indicação(ões) (${ref.convertedCount} convertida(s)).`;
  }
  if (waBtn) {
    const txt = encodeURIComponent(`Vem treinar comigo na ${d?.gymName || 'Academia Oxigênio'}! Faça sua matrícula usando meu link de indicação (${ref.code}): ${shareUrl}`);
    waBtn.href = `https://wa.me/?text=${txt}`;
  }
  if (list) {
    list.innerHTML = (ref.items || []).length
      ? ref.items.map((item) => `<li><strong>${esc(item.name)}</strong> · <span class="badge ${item.status === 'converted' ? 'badge-active' : 'badge-pending'}">${item.status === 'converted' ? 'Matriculado' : 'Pendente'}</span></li>`).join('')
      : '<li class="muted">Nenhuma indicação registrada ainda.</li>';
  }
}

function renderWorkoutRequestsList(d) {
  const list = document.getElementById('stWorkoutRequestsList');
  if (!list) return;
  const items = d?.workoutRequests || [];
  const reasonMap = {
    trocar_ficha: 'Trocar / renovar ficha',
    aumentar_carga: 'Evoluir intensidade',
    desconforto: 'Desconforto em exercício',
    objetivo: 'Mudança de objetivo',
    outro: 'Outro',
  };
  list.innerHTML = items.length
    ? items.map((r) => `<li>
        <strong>${esc(reasonMap[r.reason] || r.reason)}</strong>
        ${r.workout_title ? ` · ${esc(r.workout_title)}` : ''}
        <span class="badge ${r.status === 'resolved' ? 'badge-active' : 'badge-pending'}" style="margin-left:6px;">${r.status === 'resolved' ? 'Atendido' : 'Aguardando professor'}</span>
        ${r.notes ? `<div class="muted">${esc(r.notes)}</div>` : ''}
        ${r.resolved_notes ? `<div class="muted">Resposta: ${esc(r.resolved_notes)}</div>` : ''}
      </li>`).join('')
    : '<li class="muted">Nenhuma solicitação enviada recentemente.</li>';
}

function pickSuggestedWorkout(workouts, fitness) {
  if (!workouts.length) return null;
  const completedIds = new Set((fitness?.completedToday || []).map((id) => Number(id)));
  const lastId = Number(fitness?.lastCompletedWorkoutId || 0);
  if (lastId) {
    const lastIdx = workouts.findIndex((w) => Number(w.id) === lastId);
    if (lastIdx >= 0) {
      // If the last completed workout was done today, keep it visible until tomorrow; otherwise rotate to the next (A -> B -> C)
      if (completedIds.has(lastId)) return workouts[lastIdx];
      return workouts[(lastIdx + 1) % workouts.length];
    }
  }
  return workouts.find((w) => !completedIds.has(Number(w.id))) || workouts[0];
}

const SURVEY_SNOOZE_MS = 7 * 24 * 60 * 60 * 1000;

function surveySnoozeKey(memberId) {
  return `oxigenio_survey_snooze_${memberId}`;
}

function renderSurveyCard(d) {
  const card = document.getElementById('stSurveyCard');
  let snoozedUntil = 0;
  try {
    snoozedUntil = Number(localStorage.getItem(surveySnoozeKey(d.member.id))) || 0;
  } catch {}
  card.classList.toggle('hidden', !d.surveyDue || Date.now() < snoozedUntil);
}

function paintSurveyStars() {
  const rating = Number(document.querySelector('input[name="surveyRating"]:checked')?.value || 0);
  document.querySelectorAll('.survey-stars label').forEach((label, i) => {
    label.classList.toggle('is-on', i < rating);
  });
  document.getElementById('stSurveyDetails').classList.toggle('hidden', !rating);
  document.getElementById('btnSendSurvey').classList.toggle('hidden', !rating);
  return rating;
}

function closeSurvey() {
  const card = document.getElementById('stSurveyCard');
  card.reset();
  paintSurveyStars();
  card.classList.add('hidden');
}

document.getElementById('stSurveyCard').addEventListener('change', paintSurveyStars);
document.getElementById('stSurveyCard').addEventListener('submit', async (e) => {
  e.preventDefault();
  const rating = paintSurveyStars();
  if (!rating) return;
  await withBusyButton(document.getElementById('btnSendSurvey'), async () => {
    try {
      await api('/api/student/me/survey', {
        method: 'POST',
        body: JSON.stringify({ rating, comment: document.getElementById('stSurveyComment').value }),
      });
      if (studentState.data) studentState.data.surveyDue = false;
      closeSurvey();
      showToast('Obrigado! Sua opinião foi enviada.');
    } catch (err) {
      if (err.status === 409) {
        if (studentState.data) studentState.data.surveyDue = false;
        closeSurvey();
      }
      showToast(err.message, true);
    }
  });
});
document.getElementById('btnSnoozeSurvey').addEventListener('click', () => {
  const memberId = studentState.data?.member?.id;
  try {
    localStorage.setItem(surveySnoozeKey(memberId), String(Date.now() + SURVEY_SNOOZE_MS));
  } catch {}
  closeSurvey();
});

function renderHome(d) {
  const greetingEl = document.getElementById('stHomeGreeting');
  const cardEl = document.getElementById('stHomeTodayCard');
  if (!cardEl) return;

  const firstName = String(d?.member?.name || 'Aluno').trim().split(/\s+/)[0];
  const hour = new Date().getHours();
  const salutation = hour < 12 ? 'Bom dia' : hour < 18 ? 'Boa tarde' : 'Boa noite';
  if (greetingEl) greetingEl.textContent = `${salutation}, ${firstName}!`;

  const occEl = document.getElementById('stLiveOccupancyBox');
  if (occEl) {
    const occ = d?.liveOccupancy;
    if (occ) {
      const tone = occ.level === 'cheia' ? 'badge-blocked' : occ.level === 'moderada' ? 'badge-pending' : 'badge-active';
      const maxBar = Math.max(1, ...(occ.hourlyBars || []).map((b) => Number(b.avg || 0)));
      const barsHtml = (occ.hourlyBars || []).slice(0, 17).map((b) => {
        const pct = Math.max(12, Math.round((Number(b.avg || 0) / maxBar) * 100));
        return `<span title="${String(b.hour).padStart(2, '0')}h: média ${b.avg}" style="display:inline-block;width:6px;height:${Math.round((pct / 100) * 22)}px;background:currentColor;opacity:${b.hour === hour ? '1' : '0.45'};border-radius:2px;vertical-align:bottom;"></span>`;
      }).join('');
      occEl.innerHTML = `<div class="live-occ-card">
        <div>
          <span class="badge ${tone}">${esc(occ.label || 'Tranquila agora')}</span>
          <span class="muted" style="font-size:12px;margin-left:8px;">${Number(occ.currentCount || 0)} pessoa(s) na academia agora${occ.peakHour ? ` · Pico típico ~${String(occ.peakHour).padStart(2, '0')}h` : ''}</span>
        </div>
        <div style="display:flex;align-items:flex-end;gap:2px;height:24px;color:var(--primary, #f97316);flex:none;" aria-hidden="true">${barsHtml}</div>
      </div>`;
    } else {
      occEl.innerHTML = '';
    }
  }

  const workouts = d?.workouts || [];
  if (!workouts.length) {
    cardEl.innerHTML = `
      <div class="home-today-top">
        <div>
          <span class="badge badge-pending">Sem treino ativo</span>
          <h3 style="margin-top:6px;">Sua ficha ainda não foi cadastrada</h3>
        </div>
      </div>
      <p class="muted" style="margin:0;">Peça ao professor na academia para montar o seu treino personalizado.</p>`;
    return;
  }

  const completedIds = new Set((d?.fitness?.completedToday || []).map((id) => Number(id)));
  const todayWorkout = pickSuggestedWorkout(workouts, d?.fitness) || workouts[0];
  const doneToday = completedIds.has(Number(todayWorkout.id));
  const exs = todayWorkout.exercises || [];
  const doneMap = getTodayDoneMap();
  const doneCount = exs.filter((ex) => doneMap[ex.id]).length;
  const nextEx = exs.find((ex) => !doneMap[ex.id]);

  cardEl.innerHTML = `
    <div class="home-today-top">
      <div>
        <span class="badge ${doneToday ? 'badge-active' : 'badge-pending'}">${doneToday ? '✓ Treino concluído hoje' : 'Treino de hoje'}</span>
        <h3 style="margin-top:6px;">${esc(todayWorkout.title)}</h3>
      </div>
      <span class="muted">${doneCount} de ${exs.length} exercício(s)</span>
    </div>
    ${todayWorkout.goal ? `<p class="muted" style="margin:0;">Objetivo: ${esc(todayWorkout.goal)}</p>` : ''}
    ${nextEx ? `<p style="margin:0;"><strong>Próximo exercício:</strong> ${esc(nextEx.exercise_name)} (${nextEx.sets} × ${esc(nextEx.reps)})</p>` : ''}
    <div class="inline-actions" style="margin-top:4px;">
      <button type="button" class="btn btn-primary" data-start-workout="${todayWorkout.id}">${doneToday ? 'Revisar treino' : '▶ Começar treino de hoje'}</button>
    </div>`;
}

function normalizePlanText(text) {
  return String(text || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
}

function extractPlanCategory(planName) {
  let base = String(planName || '')
    .replace(/\(\s*(di[aá]ria|semanal|quinzenal|mensal|bimestral|trimestral|quadrimestral|semestral|anual|\d+\s*dias?)\s*\)/gi, '')
    .replace(/\b(di[aá]ria|semanal|quinzenal|mensal|bimestral|trimestral|quadrimestral|semestral|anual)\b/gi, '')
    .replace(/[-–/|]+$/g, '')
    .replace(/^[-–/|]+/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
  return base || String(planName || 'Plano');
}

function extractPlanPeriodLabel(plan) {
  const name = String(plan?.name || '');
  const m = name.match(/\b(di[aá]ria|semanal|quinzenal|mensal|bimestral|trimestral|quadrimestral|semestral|anual)\b/i);
  if (m) return m[1].charAt(0).toUpperCase() + m[1].slice(1).toLowerCase();
  const d = Number(plan?.duration_days || 0);
  if (d <= 1) return 'Diária';
  if (d === 7) return 'Semanal';
  if (d === 15) return 'Quinzenal';
  if (d >= 28 && d <= 31) return 'Mensal';
  if (d >= 58 && d <= 62) return 'Bimestral';
  if (d >= 88 && d <= 93) return 'Trimestral';
  if (d >= 175 && d <= 186) return 'Semestral';
  if (d >= 360 && d <= 366) return 'Anual';
  return `${d} dias`;
}

function categoryRequiresClass(category) {
  const s = normalizePlanText(category);
  return s.includes('nata') || s.includes('hidro') || s.includes('pilates');
}

function updateStudentPaymentCategory() {
  const d = studentState.data;
  const catSel = document.getElementById('stPayCategory');
  const classWrap = document.getElementById('stPayClassWrap');
  const classSel = document.getElementById('stPayClass');
  const planSel = document.getElementById('stPayPlan');
  if (!d || !catSel || !planSel) return;

  const selectedCat = catSel.value;
  const plans = d.plans || [];
  const matchingPlans = plans.filter((p) => extractPlanCategory(p.name) === selectedCat);
  const currentPlanId = Number(d.member?.plan_id || 0);

  planSel.innerHTML = matchingPlans.map((p) => {
    const period = extractPlanPeriodLabel(p);
    return `<option value="${p.id}" ${Number(p.id) === currentPlanId ? 'selected' : ''}>${esc(period)} — ${fmtMoney(p.price_cents)} (${p.duration_days}d)</option>`;
  }).join('');

  if (classWrap && classSel) {
    const needsClass = categoryRequiresClass(selectedCat);
    const catNorm = normalizePlanText(selectedCat);
    const allClasses = d.classes || [];
    const matchingClasses = needsClass
      ? allClasses.filter((c) => {
          const text = normalizePlanText(`${c.modality_name || ''} ${c.name || ''}`);
          if (catNorm.includes('hidro')) return text.includes('hidro');
          if (catNorm.includes('pilates')) return text.includes('pilates');
          if (catNorm.includes('nata')) return text.includes('nata');
          return false;
        })
      : [];

    if (needsClass && matchingClasses.length > 0) {
      const enrolledIds = new Set((d.enrollments || []).map((e) => Number(e.class_id)));
      classSel.innerHTML = `<option value="">Selecione uma turma / horário...</option>${matchingClasses.map((c) => {
        const closed = Number(c.allow_new_enrollments ?? 1) === 0 && !enrolledIds.has(Number(c.id));
        const full = Number(c.capacity || 0) > 0 && Number(c.enrolled_count || 0) >= Number(c.capacity) && !enrolledIds.has(Number(c.id));
        const disabled = closed || full ? 'disabled' : '';
        const suffix = enrolledIds.has(Number(c.id))
          ? ' (sua turma atual)'
          : closed
            ? ' — Fechada'
            : full
              ? ' — Lotada'
              : ` — ${Math.max(0, Number(c.capacity) - Number(c.enrolled_count || 0))} vaga(s)`;
        return `<option value="${c.id}" ${enrolledIds.has(Number(c.id)) ? 'selected' : ''} ${disabled}>${esc(c.name)} (${esc(c.schedule)})${esc(suffix)}</option>`;
      }).join('')}`;
      classWrap.classList.remove('hidden');
    } else {
      classSel.innerHTML = '';
      classWrap.classList.add('hidden');
    }
  }
}

function renderStudentPaymentSelectors(d) {
  const catSel = document.getElementById('stPayCategory');
  if (!catSel) return;
  const plans = d.plans || [];
  const categories = [...new Set(plans.map((p) => extractPlanCategory(p.name)))];
  const currentPlan = plans.find((p) => Number(p.id) === Number(d.member?.plan_id || 0));
  const preferredCat = currentPlan ? extractPlanCategory(currentPlan.name) : categories[0];

  catSel.innerHTML = categories.map((cat) =>
    `<option value="${esc(cat)}" ${cat === preferredCat ? 'selected' : ''}>${esc(cat)}</option>`
  ).join('');
  updateStudentPaymentCategory();
}

function validateStudentPaymentSelection() {
  const classWrap = document.getElementById('stPayClassWrap');
  const classSel = document.getElementById('stPayClass');
  if (classWrap && !classWrap.classList.contains('hidden') && classSel && classSel.options.length > 1 && !classSel.value) {
    showToast('Selecione uma turma / horário para continuar.', true);
    classSel.focus();
    return false;
  }
  return true;
}

document.getElementById('stPayCategory')?.addEventListener('change', updateStudentPaymentCategory);

function renderFitness() {
  const fitness = studentState.data?.fitness;
  if (!fitness) return;
  const { start, end, visits, goal, workoutsThisWeek, achievements, alias, ranking, challenge } = fitness;
  document.getElementById('stFitnessPeriod').textContent = `${fmtDateBr(start)} a ${fmtDateBr(end)}`;
  document.getElementById('stFitnessVisits').textContent = `${visits.length} de ${goal} visitas`;
  const goalSel = document.getElementById('stGoalSelect');
  if (goalSel) goalSel.value = String(goal);
  const goalBar = document.getElementById('stFitnessGoal');
  goalBar.max = goal;
  goalBar.value = visits.length;
  renderQuickSummary(studentState.data);
  document.getElementById('stFitnessDays').textContent = visits.length
    ? visits.map(fmtDateBr).join(' · ')
    : 'Nenhuma visita registrada nesta semana.';
  document.getElementById('stFitnessWorkouts').textContent = workoutsThisWeek === 1
    ? '1 treino concluído nesta semana'
    : `${workoutsThisWeek} treinos concluídos nesta semana`;

  const monthSummaryEl = document.getElementById('stMonthlySummary');
  const monthCalEl = document.getElementById('stMonthlyCalendar');
  if (monthSummaryEl && monthCalEl) {
    const mVisits = Array.isArray(fitness.monthVisits) ? fitness.monthVisits : [];
    const streak = Number(fitness.currentStreak || 0);
    const total = Number(fitness.totalVisits || 0);
    monthSummaryEl.textContent = `${mVisits.length} visita(s) no mês · ${streak} dia(s) seguidos · ${total} no total`;
    const refDate = String(fitness.date || new Date().toISOString().slice(0, 10));
    const [yr, mo] = refDate.split('-').map(Number);
    const daysInMonth = new Date(yr, mo, 0).getDate();
    const firstWeekday = new Date(yr, mo - 1, 1).getDay();
    const visitSet = new Set(mVisits);
    const weekdays = ['Dom', 'Seg', 'Ter', 'Qua', 'Qui', 'Sex', 'Sáb'];
    let cells = weekdays.map((w) => `<div class="calendar-weekday" aria-hidden="true">${w}</div>`).join('');
    for (let i = 0; i < firstWeekday; i += 1) {
      cells += '<div class="calendar-day is-empty" aria-hidden="true"></div>';
    }
    for (let d = 1; d <= daysInMonth; d += 1) {
      const iso = `${yr}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
      const hit = visitSet.has(iso);
      const isToday = iso === refDate;
      const cls = ['calendar-day', hit ? 'is-hit' : '', isToday ? 'is-today' : ''].filter(Boolean).join(' ');
      cells += `<div class="${cls}">${d}</div>`;
    }
    monthCalEl.innerHTML = cells;
  }

  renderUnifiedAchievements();
  document.getElementById('stFitnessRanking').innerHTML = ranking.map(({ alias: name, visits: count }) =>
    `<li><strong>${esc(name)}</strong> · ${count} ${count === 1 ? 'visita' : 'visitas'}</li>`
  ).join('');
  document.getElementById('stFitnessRankingEmpty')?.classList.toggle('hidden', ranking.length > 0);
  document.getElementById('stFitnessAlias').value = alias;
  document.getElementById('stFitnessChallengeLabel').textContent = `${challenge.completed} de ${challenge.target} treinos concluídos`;
  const challengeBar = document.getElementById('stFitnessChallenge');
  challengeBar.max = challenge.target;
  challengeBar.value = challenge.completed;
}

let exercisesLibraryPromise = null;
function ensureExercisesLibraryLoaded() {
  if (window.EXERCISE_LIBRARY) return Promise.resolve(window.EXERCISE_LIBRARY);
  if (exercisesLibraryPromise) return exercisesLibraryPromise;
  exercisesLibraryPromise = new Promise((resolve) => {
    const script = document.createElement('script');
    script.src = '/exercises.js?v=20261205.2';
    script.async = true;
    script.onload = () => resolve(window.EXERCISE_LIBRARY || null);
    script.onerror = () => resolve(null);
    document.head.appendChild(script);
  });
  return exercisesLibraryPromise;
}

function renderWorkouts() {
  const workouts = studentState.data?.workouts || [];
  const pillsEl = document.getElementById('stWorkoutPills');
  const gridEl = document.getElementById('stExercisesGrid');
  const metaEl = document.getElementById('stWorkoutMeta');
  const notesEl = document.getElementById('stWorkoutNotes');
  const checklist = document.getElementById('stWorkoutChecklist');
  checklist.textContent = '';
  const completeButton = document.getElementById('stCompleteWorkout');
  completeButton.classList.add('hidden');

  if (!workouts.length) {
    pillsEl.innerHTML = '';
    metaEl.textContent = '';
    notesEl.textContent = '';
    updateWorkoutChecklistUi([]);
    gridEl.innerHTML = '<p class="muted">Nenhum treino cadastrado para você ainda. Peça ao seu professor na academia para montar sua ficha!</p>';
    return;
  }

  if (!window.EXERCISE_LIBRARY) {
    ensureExercisesLibraryLoaded().then((lib) => {
      if (lib && (studentState.data?.workouts || []).length) {
        renderWorkouts();
      }
    });
  }

  const { fitness } = studentState.data;
  const completedTodayIds = new Set((fitness?.completedToday || []).map((id) => Number(id)));

  if (!workouts.some((w) => Number(w.id) === Number(studentState.selectedWorkoutId))) {
    const nextSuggested = pickSuggestedWorkout(workouts, fitness) || workouts[0];
    studentState.selectedWorkoutId = nextSuggested.id;
  }

  pillsEl.innerHTML = workouts.map((w) => {
    const isSelected = Number(w.id) === Number(studentState.selectedWorkoutId);
    const doneToday = completedTodayIds.has(Number(w.id));
    return `<button type="button" class="workout-pill ${isSelected ? 'active' : ''} ${doneToday ? 'is-completed-today' : ''}" aria-pressed="${isSelected}" data-workout-id="${w.id}">
      <span>${esc(w.title)}</span>
      ${doneToday ? '<span class="workout-pill-tag">✓ Hoje</span>' : ''}
    </button>`;
  }).join('');

  const current = workouts.find((w) => Number(w.id) === Number(studentState.selectedWorkoutId)) || workouts[0];
  metaEl.textContent = [
    completedTodayIds.has(Number(current.id)) ? 'Treino concluído hoje' : 'Treino de hoje',
    current.goal ? `Objetivo: ${current.goal}` : '',
    current.instructor_name ? `Prof.: ${current.instructor_name}` : '',
  ].filter(Boolean).join(' · ');
  notesEl.textContent = current.notes ? `Observações do treino: ${current.notes}` : '';

  const exercises = current.exercises || [];
  if (!exercises.length) {
    updateWorkoutChecklistUi([]);
    gridEl.innerHTML = '<p class="muted">Este treino ainda não possui exercícios.</p>';
    return;
  }
  if (fitness) {
    const completed = completedTodayIds.has(Number(current.id));
    completeButton.classList.remove('hidden');
    completeButton.disabled = completed || studentState.completingWorkout;
    completeButton.textContent = completed ? 'Treino concluído hoje' : 'Concluir treino de hoje';
  }

  const doneMap = getTodayDoneMap();
  updateWorkoutChecklistUi(exercises, doneMap);

  const renderExerciseCard = (ex, index, role) => {
    const isDone = role === 'done';
    const isNext = role === 'next';
    const isExpanded = isNext || studentState.expandedExercises.has(Number(ex.id));
    if (!isExpanded) {
      return `<article class="exercise-card is-compact ${isDone ? 'is-done' : ''}" data-card-ex="${ex.id}">
        <button type="button" class="exercise-compact-toggle" data-toggle-expand-ex="${ex.id}" aria-expanded="false">
          <span class="exercise-compact-main">
            <span class="exercise-compact-order">${isDone ? '✓' : `#${index + 1}`}</span>
            <span class="exercise-compact-title">
              <strong>${esc(ex.exercise_name)}</strong>
              <small class="muted">${ex.sets} × ${esc(ex.reps)}${ex.load_kg ? ` · ${esc(ex.load_kg)}` : ''}</small>
            </span>
          </span>
          <span class="exercise-compact-chevron" aria-hidden="true">Abrir ▾</span>
        </button>
      </article>`;
    }

    const restSec = Number(ex.rest_seconds || 60);
    const activeTimer = studentState.restTimers[ex.id];
    const restLabel = activeTimer ? `Descanso: ${remainingRestSeconds(activeTimer)}s` : `Descansar ${restSec}s`;
    const catalogEx = window.EXERCISE_LIBRARY?.findExercise(ex.exercise_key);
    const videoUrl = ex.has_video ? `/api/student/me/exercises/${Number(ex.id)}/video?v=mk2` : '';
    const animHtml = window.EXERCISE_LIBRARY?.renderExerciseAnimation(ex.exercise_key, {
      size: isNext ? 'lg' : 'md',
      videoUrl,
      lazy: true,
    }) || '';
    const detailsLabel = ex.has_video ? 'Tela cheia' : 'Detalhes';
    const orderBadge = isNext
      ? `▶ Próximo exercício · #${index + 1}`
      : isDone
        ? `✓ Concluído · #${index + 1}`
        : `Exercício #${index + 1}`;
    const bestKg = studentState.data?.exerciseRecords?.[ex.exercise_key]?.best_kg;

    return `<article class="exercise-card ${isNext ? 'is-next' : ''} ${isDone ? 'is-done' : ''}" data-card-ex="${ex.id}">
      <div class="exercise-heading">
        <div>
          <span class="exercise-order-badge">${orderBadge}</span>
          <h3 style="margin:0 0 4px;">${esc(ex.exercise_name)}</h3>
          <span class="exercise-chip">${esc(ex.muscle_group || catalogEx?.muscle_group || 'Geral')}</span>
        </div>
        <div class="exercise-heading-actions">
          <button type="button" class="btn btn-secondary btn-sm exercise-details-btn" data-open-ex="${ex.id}" aria-label="${detailsLabel} de ${esc(ex.exercise_name)}">${detailsLabel}</button>
          ${!isNext ? `<button type="button" class="btn btn-secondary btn-sm" data-toggle-expand-ex="${ex.id}" aria-expanded="true" aria-label="Recolher ${esc(ex.exercise_name)}">Recolher ▴</button>` : ''}
        </div>
      </div>
      ${animHtml ? `<div class="exercise-animation">${animHtml}</div>` : ''}
      <dl class="exercise-meta">
        <div><dt>Séries</dt><dd>${ex.sets}</dd></div>
        <div><dt>Repetições</dt><dd>${esc(ex.reps)}</dd></div>
        <div class="exercise-meta-load"><dt>Carga</dt><dd>
          <div class="exercise-load-row">
            <button type="button" class="exercise-load-btn" data-edit-load-ex="${ex.id}" title="Toque para anotar ou atualizar sua carga">${esc(ex.load_kg || '+ Anotar')} ✎</button>
            <button type="button" class="btn btn-secondary btn-sm exercise-pr-btn" data-load-hist-ex="${ex.id}" title="Ver histórico e recorde">PR</button>
            ${bestKg ? `<span class="exercise-pr-chip">🏆 Recorde: ${bestKg} kg</span>` : ''}
          </div>
        </dd></div>
      </dl>
      <div class="exercise-load-editor hidden" data-load-editor-ex="${ex.id}"></div>
      ${ex.notes ? `<p class="muted" style="margin:0;font-size:13px;">${esc(ex.notes)}</p>` : ''}
      <div class="student-action-grid">
        <button type="button" class="btn btn-secondary btn-sm" data-rest-ex="${ex.id}" data-rest-sec="${restSec}" aria-pressed="${Boolean(activeTimer)}">${restLabel}</button>
        <button type="button" class="btn ${isDone ? 'btn-success' : 'btn-primary'} btn-sm" data-done-ex="${ex.id}" aria-pressed="${isDone}">${isDone ? 'Concluído ✓' : 'Concluir exercício'}</button>
      </div>
    </article>`;
  };

  const pendingItems = [];
  const doneItems = [];
  exercises.forEach((ex, idx) => {
    if (doneMap[ex.id]) doneItems.push({ ex, idx });
    else pendingItems.push({ ex, idx });
  });

  const sections = [];
  if (pendingItems.length) {
    const [nextItem, ...restPending] = pendingItems;
    sections.push(`<div class="workout-section-title is-next-title"><span>Próximo exercício</span><span>${pendingItems.length} restante(s)</span></div>`);
    sections.push(renderExerciseCard(nextItem.ex, nextItem.idx, 'next'));
    if (restPending.length) {
      sections.push(`<div class="workout-section-title"><span>Próximos na fila</span><span>${restPending.length}</span></div>`);
      sections.push(...restPending.map(({ ex, idx }) => renderExerciseCard(ex, idx, 'pending')));
    }
  } else {
    sections.push(`<div class="workout-all-done-banner">Todos os ${exercises.length} exercícios deste treino foram concluídos hoje! Clique em "Concluir treino de hoje" abaixo para registrar sua frequência.</div>`);
  }

  if (doneItems.length) {
    sections.push(`<div class="workout-section-title is-done-title"><span>Concluídos hoje</span><span>${doneItems.length} de ${exercises.length}</span></div>`);
    sections.push(...doneItems.map(({ ex, idx }) => renderExerciseCard(ex, idx, 'done')));
  }

  gridEl.querySelectorAll('video').forEach((v) => {
    try {
      v.pause();
      v.removeAttribute('src');
      v.load();
    } catch {}
  });
  gridEl.innerHTML = sections.join('');
  observeLazyExerciseVideos(gridEl);
}

let lazyVideoObserver = null;
function prepareExerciseVideo(video) {
  if (!video) return;
  video.muted = true;
  video.defaultMuted = true;
  video.playsInline = true;
  video.setAttribute('muted', '');
  video.setAttribute('playsinline', '');
  video.setAttribute('webkit-playsinline', '');
  if (!video.dataset.playBound) {
    video.dataset.playBound = '1';
    const tryPlay = () => {
      video.muted = true;
      video.play?.().catch(() => {});
    };
    video.addEventListener('loadeddata', tryPlay);
    video.addEventListener('canplay', tryPlay);
  }
}

function observeLazyExerciseVideos(container) {
  if (!container || container.offsetParent === null) return;
  container.querySelectorAll('video.ex-anim-video').forEach((video) => {
    prepareExerciseVideo(video);
    if (video.getAttribute('src')) {
      video.play?.().catch(() => {});
    }
  });
  const videos = container.querySelectorAll('video[data-src]');
  if (!videos.length) return;
  const loadVideo = (video) => {
    const src = video.dataset.src;
    if (!src || video.getAttribute('src')) return;
    prepareExerciseVideo(video);
    video.setAttribute('src', src);
    delete video.dataset.src;
    video.load?.();
    video.play?.().catch(() => {});
  };
  if (typeof IntersectionObserver === 'undefined') {
    videos.forEach(loadVideo);
    return;
  }
  if (!lazyVideoObserver) {
    lazyVideoObserver = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        if (entry.isIntersecting) {
          loadVideo(entry.target);
          lazyVideoObserver.unobserve(entry.target);
        }
      }
    }, { rootMargin: '220px 0px' });
  }
  videos.forEach((v) => lazyVideoObserver.observe(v));
}

function remainingRestSeconds(timer) {
  return Math.max(0, Math.ceil((timer.endsAt - Date.now()) / 1000));
}

function playRestChime() {
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(880, ctx.currentTime);
    osc.frequency.setValueAtTime(1174.66, ctx.currentTime + 0.12);
    gain.gain.setValueAtTime(0.08, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.35);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start();
    osc.stop(ctx.currentTime + 0.36);
    osc.onended = () => ctx.close().catch(() => {});
  } catch {}
}

function startRestTimer(exId, seconds) {
  const updateButton = (remaining = null) => {
    const button = document.querySelector(`[data-rest-ex="${exId}"]`);
    if (button) {
      button.textContent = remaining === null ? `Descansar ${seconds}s` : `Descanso: ${remaining}s`;
      button.setAttribute('aria-pressed', String(remaining !== null));
    }
    syncFloatingRestBar();
  };
  const stop = () => {
    clearInterval(studentState.restTimers[exId]?.interval);
    delete studentState.restTimers[exId];
    updateButton();
  };
  if (studentState.restTimers[exId]) {
    stop();
    return;
  }
  let exerciseName = '';
  for (const w of studentState.data?.workouts || []) {
    const match = (w.exercises || []).find((item) => Number(item.id) === Number(exId));
    if (match) {
      exerciseName = match.exercise_name || '';
      break;
    }
  }
  const timerState = { endsAt: Date.now() + seconds * 1000, interval: null, defaultSec: seconds, exerciseName };
  timerState.interval = setInterval(() => {
    const remaining = remainingRestSeconds(timerState);
    if (!remaining) {
      stop();
      navigator.vibrate?.([200, 100, 200]);
      playRestChime();
      showToast('Descanso finalizado! Próxima série!');
      return;
    }
    updateButton(remaining);
  }, 1000);
  studentState.restTimers[exId] = timerState;
  updateButton(seconds);
}

function adjustActiveRestTimer(deltaSeconds) {
  const exId = studentState.activeRestExerciseId;
  if (!exId || !studentState.restTimers[exId]) return;
  const timer = studentState.restTimers[exId];
  timer.endsAt = Math.max(Date.now() + 1000, timer.endsAt + deltaSeconds * 1000);
  const rem = remainingRestSeconds(timer);
  const button = document.querySelector(`[data-rest-ex="${exId}"]`);
  if (button) button.textContent = `Descanso: ${rem}s`;
  syncFloatingRestBar();
}

function openExerciseModal(exId) {
  const workouts = studentState.data?.workouts || [];
  let found = null;
  for (const w of workouts) {
    found = (w.exercises || []).find((e) => Number(e.id) === Number(exId));
    if (found) break;
  }
  if (!found) return;
  const cat = window.EXERCISE_LIBRARY?.findExercise(found.exercise_key);
  document.getElementById('stExModalTitle').textContent = found.exercise_name;
  document.getElementById('stExModalSub').textContent = `${found.muscle_group || cat?.muscle_group || ''} · ${found.sets} séries × ${found.reps} · Descanso ${found.rest_seconds}s`;
  document.getElementById('stExModalTips').textContent = found.notes || found.catalog_tips || cat?.tips || '';
  const videoUrl = found.has_video ? `/api/student/me/exercises/${Number(exId)}/video?v=mk2` : '';
  document.getElementById('stExModalAnim').innerHTML = window.EXERCISE_LIBRARY.renderExerciseAnimation(
    found.exercise_key,
    { size: 'lg', videoUrl, controls: Boolean(videoUrl) },
  );
  document.getElementById('stExerciseModal').showModal();
}

async function resizeImageToDataUrl(file, maxSize = 480) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('Falha ao ler a imagem.'));
    reader.onload = () => {
      const img = new Image();
      img.onerror = () => reject(new Error('Arquivo de imagem inválido.'));
      img.onload = () => {
        const scale = Math.min(1, maxSize / Math.max(img.width, img.height));
        const w = Math.max(1, Math.round(img.width * scale));
        const h = Math.max(1, Math.round(img.height * scale));
        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext('2d');
        ctx.drawImage(img, 0, 0, w, h);
        resolve(canvas.toDataURL('image/jpeg', 0.84));
      };
      img.src = reader.result;
    };
    reader.readAsDataURL(file);
  });
}

async function loadStudentPortal() {
  const bootLoader = document.getElementById('stBootLoader');
  try {
    const status = await api('/api/student/auth/status');
    document.getElementById('stLoginGymName').textContent = status.gymName || 'Academia Oxigênio';
    if (!status.authenticated) {
      document.getElementById('studentLoginView').classList.remove('hidden');
      document.getElementById('studentPortalView').classList.add('hidden');
      return;
    }
    studentState.data = status;
    document.getElementById('studentLoginView').classList.add('hidden');
    document.getElementById('studentPortalView').classList.remove('hidden');
    renderPortal();
    await loadStudentExtras();
  } catch (err) {
    if (err.isNetworkError || err.status === 503 || !navigator.onLine) {
      document.getElementById('stOfflineBanner')?.classList.remove('hidden');
      if (!studentState.data?.member) {
        document.getElementById('studentLoginView')?.classList.remove('hidden');
        document.getElementById('studentPortalView')?.classList.add('hidden');
      }
    } else if (!studentState.data?.member) {
      document.getElementById('studentLoginView')?.classList.remove('hidden');
      document.getElementById('studentPortalView')?.classList.add('hidden');
    }
    throw err;
  } finally {
    bootLoader?.classList.add('hidden');
  }
}

function renderUnifiedAchievements() {
  const listEl = document.getElementById('stGamificationBadges');
  if (!listEl) return;
  const badges = Array.isArray(studentState.gamification?.badges) ? studentState.gamification.badges : [];
  const achievements = Array.isArray(studentState.data?.fitness?.achievements) ? studentState.data.fitness.achievements : [];

  const merged = [];
  const seenKeys = new Set();
  const normalizeConcept = (label, key) => {
    const k = String(key || '').toLowerCase();
    const l = String(label || '').toLowerCase();
    if (k === 'first_visit' || l.includes('primeiro treino')) return 'first_workout';
    if (k === 'streak_4' || l.includes('quatro semanas')) return 'streak_4_weeks';
    return k || l;
  };

  for (const b of badges) {
    const label = b.label || b.key;
    const concept = normalizeConcept(label, b.key);
    if (seenKeys.has(concept)) continue;
    seenKeys.add(concept);
    merged.push({ name: label, description: b.description || '', earned: true });
  }
  for (const a of achievements) {
    const concept = normalizeConcept(a.name, '');
    const existingIdx = merged.findIndex((item) => normalizeConcept(item.name, '') === concept);
    if (existingIdx >= 0) {
      if (a.earned) merged[existingIdx].earned = true;
      continue;
    }
    seenKeys.add(concept);
    merged.push({ name: a.name, description: a.description || '', earned: Boolean(a.earned) });
  }

  merged.sort((a, b) => Number(b.earned) - Number(a.earned));
  listEl.innerHTML = merged.length
    ? merged.map(({ name, description, earned }) =>
        `<li><strong>${earned ? '🏅 ' : ''}${esc(name)}</strong> <span class="badge ${earned ? 'badge-active' : 'badge-neutral'}">${earned ? 'Conquistada' : 'Em andamento'}</span>${description ? `<div class="muted">${esc(description)}</div>` : ''}</li>`
      ).join('')
    : '<li class="muted">Nenhuma medalha desbloqueada ainda.</li>';
}

function renderGamification(data) {
  studentState.gamification = data || null;
  const statsEl = document.getElementById('stGamificationStats');
  if (!statsEl) return;
  if (!data) {
    statsEl.textContent = 'Sem dados de gamificação.';
    renderUnifiedAchievements();
    return;
  }
  const streak = Number(data.weeklyStreak || 0);
  statsEl.textContent = `${Number(data.monthVisits || 0)} visitas no mês · ${Number(data.totalVisits || 0)} no total · Sequência: ${streak} ${streak === 1 ? 'semana' : 'semanas'}`;
  renderUnifiedAchievements();
}

function renderAssessments(data) {
  const listEl = document.getElementById('stAssessmentsList');
  const compEl = document.getElementById('stAssessmentComparison');
  const items = Array.isArray(data) ? data : (data?.assessments || []);
  if (!items.length) {
    if (compEl) compEl.classList.add('hidden');
    listEl.innerHTML = '<li class="muted">Nenhuma avaliação física registrada ainda.</li>';
    return;
  }

  if (compEl) {
    const latest = items[0];
    const prev = items[1] || null;
    const fmtDelta = (currVal, prevVal, unit = '', invertColor = false) => {
      if (currVal == null || prevVal == null) return '<small class="muted">1ª medição</small>';
      const diff = Number((Number(currVal) - Number(prevVal)).toFixed(1));
      if (diff === 0) return '<small class="muted">Sem alteração</small>';
      const sign = diff > 0 ? '+' : '';
      const isGood = invertColor ? diff < 0 : diff > 0;
      return `<small class="${isGood ? 'delta-positive' : 'delta-negative'}">${sign}${diff}${unit} vs anterior</small>`;
    };
    const bmi = latest.weight_kg && latest.height_cm
      ? Number((Number(latest.weight_kg) / ((Number(latest.height_cm) / 100) ** 2)).toFixed(1))
      : null;
    const prevBmi = prev?.weight_kg && prev?.height_cm
      ? Number((Number(prev.weight_kg) / ((Number(prev.height_cm) / 100) ** 2)).toFixed(1))
      : null;

    const cards = [
      latest.weight_kg != null
        ? `<div class="student-stat-card"><span class="student-stat-label">Peso Atual</span><strong>${latest.weight_kg} kg</strong>${fmtDelta(latest.weight_kg, prev?.weight_kg, ' kg', true)}</div>`
        : '',
      latest.body_fat_pct != null
        ? `<div class="student-stat-card"><span class="student-stat-label">% Gordura</span><strong>${latest.body_fat_pct}%</strong>${fmtDelta(latest.body_fat_pct, prev?.body_fat_pct, '%', true)}</div>`
        : '',
      latest.muscle_mass_kg != null
        ? `<div class="student-stat-card"><span class="student-stat-label">Massa Magra</span><strong>${latest.muscle_mass_kg} kg</strong>${fmtDelta(latest.muscle_mass_kg, prev?.muscle_mass_kg, ' kg', false)}</div>`
        : '',
      bmi != null
        ? `<div class="student-stat-card"><span class="student-stat-label">IMC</span><strong>${bmi}</strong>${fmtDelta(bmi, prevBmi, '', true)}</div>`
        : '',
    ].filter(Boolean);

    if (cards.length) {
      compEl.innerHTML = cards.join('');
      compEl.classList.remove('hidden');
    } else {
      compEl.classList.add('hidden');
    }
  }

  listEl.innerHTML = items.map((a) => {
    const metrics = [
      a.weight_kg != null ? `Peso: ${a.weight_kg} kg` : null,
      a.bmi != null ? `IMC: ${a.bmi}` : null,
      a.body_fat_pct != null ? `Gordura: ${a.body_fat_pct}%` : null,
      a.lean_mass_kg != null || a.muscle_mass_kg != null ? `Massa magra: ${a.lean_mass_kg ?? a.muscle_mass_kg} kg` : null,
      a.fat_mass_kg != null ? `Massa gorda: ${a.fat_mass_kg} kg` : null,
      a.chest_cm != null ? `Tórax: ${a.chest_cm} cm` : null,
      a.waist_cm != null ? `Cintura: ${a.waist_cm} cm` : null,
      a.abdomen_cm != null ? `Abdômen: ${a.abdomen_cm} cm` : null,
      a.hip_cm != null ? `Quadril: ${a.hip_cm} cm` : null,
      (a.arm_right_cm ?? a.arm_cm) != null ? `Braço D/E: ${a.arm_right_cm ?? a.arm_cm}${a.arm_left_cm != null ? `/${a.arm_left_cm}` : ''} cm` : null,
      (a.thigh_right_cm ?? a.thigh_cm) != null ? `Coxa D/E: ${a.thigh_right_cm ?? a.thigh_cm}${a.thigh_left_cm != null ? `/${a.thigh_left_cm}` : ''} cm` : null,
      a.calf_cm != null ? `Panturrilha: ${a.calf_cm} cm` : null,
    ].filter(Boolean).join(' · ');
    return `<li><strong>${fmtDateBr(a.assessed_at)}</strong>${a.assessed_by ? ` · ${esc(a.assessed_by)}` : ''}<div class="muted">${esc(metrics || 'Medidas não informadas')}${a.notes ? ` — ${esc(a.notes)}` : ''}</div></li>`;
  }).join('');
}

function syncBookingClassInfo() {
  const classSel = document.getElementById('stBookingClass');
  const infoEl = document.getElementById('stBookingClassInfo');
  if (!classSel || !infoEl) return;
  const opt = classSel.options[classSel.selectedIndex];
  if (!opt || !opt.value) {
    infoEl.textContent = '';
    return;
  }
  const full = opt.dataset.fullLabel || opt.textContent || '';
  infoEl.textContent = full;
}

function renderBookings(bookingsData, classesData) {
  const classSel = document.getElementById('stBookingClass');
  const dateInput = document.getElementById('stBookingDate');
  const listEl = document.getElementById('stBookingsList');

  if (dateInput) {
    dateInput.min = localIsoDate();
    if (!dateInput.value) dateInput.value = localIsoDate();
  }

  const classes = Array.isArray(classesData)
    ? classesData
    : (classesData?.classes || studentState.data?.classes || studentState.data?.enrollments || []);
  if (classSel) {
    classSel.innerHTML = classes.length
      ? classes.map((c) => {
          const cid = c.class_id || c.id;
          const cname = c.class_name || c.name;
          const avail = c.capacity ? Math.max(0, Number(c.capacity) - Number(c.enrolled_count || 0)) : null;
          const capInfo = c.capacity ? ` (${avail}/${c.capacity})` : '';
          const fullLabel = `${cname}${c.schedule ? ` · ${c.schedule}` : ''}${c.capacity ? ` · ${avail} de ${c.capacity} vagas` : ''}`;
          return `<option value="${cid}" data-full-label="${esc(fullLabel)}">${esc(cname)}${c.schedule ? ` · ${esc(c.schedule)}` : ''}${esc(capInfo)}</option>`;
        }).join('')
      : '<option value="">Nenhuma turma disponível</option>';
    syncBookingClassInfo();
  }

  const bookings = Array.isArray(bookingsData) ? bookingsData : (bookingsData?.bookings || []);
  if (!listEl) return;
  listEl.innerHTML = bookings.length
    ? bookings.map((b) => {
        const badgeCls = b.status === 'confirmed' ? 'badge-active' : 'badge-pending';
        const statusTxt = b.status === 'confirmed' ? 'Confirmada' : 'Lista de espera';
        return `<li style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;">
          <div>
            <strong>${esc(b.class_name || `Turma #${b.class_id}`)}</strong> · ${fmtDateBr(b.booking_date)}
            <span class="badge ${badgeCls}">${statusTxt}</span>
          </div>
          <button type="button" class="btn btn-secondary btn-sm" data-cancel-booking="${b.id}">Cancelar</button>
        </li>`;
      }).join('')
    : '<li class="muted">Nenhuma reserva registrada.</li>';
}

async function loadStudentExtras() {
  const results = await Promise.allSettled([
    api('/api/student/gamification'),
    api('/api/student/assessments'),
    api('/api/student/bookings'),
    api('/api/student/classes'),
  ]);
  const [gamRes, assessRes, bookRes, classesRes] = results;
  renderGamification(gamRes.status === 'fulfilled' ? gamRes.value : null);
  renderAssessments(assessRes.status === 'fulfilled' ? assessRes.value : []);
  renderBookings(
    bookRes.status === 'fulfilled' ? bookRes.value : [],
    classesRes.status === 'fulfilled' ? classesRes.value : null,
  );
  if (results.every((r) => r.status === 'rejected')) {
    showToast('Não foi possível carregar alguns dados extras no momento.');
  }
}

const studentLoginFlow = {
  step: 'identifier',
  mode: null,
  identifier: '',
};

function resetStudentLoginStep() {
  studentLoginFlow.step = 'identifier';
  studentLoginFlow.mode = null;
  studentLoginFlow.identifier = '';
  const idInput = document.getElementById('stLoginIdentifier');
  const changeIdBtn = document.getElementById('btnStudentChangeId');
  const secretWrap = document.getElementById('stLoginSecretWrap');
  const secretInput = document.getElementById('stLoginSecret');
  const statusEl = document.getElementById('stLoginStepStatus');
  const actionsEl = document.getElementById('stLoginStepActions');
  const submitBtn = document.getElementById('stLoginSubmitBtn');
  if (idInput) idInput.readOnly = false;
  changeIdBtn?.classList.add('hidden');
  if (secretInput) {
    secretInput.value = '';
    secretInput.required = false;
    secretInput.removeAttribute('inputmode');
  }
  secretWrap?.classList.add('hidden');
  statusEl?.classList.add('hidden');
  actionsEl?.classList.add('hidden');
  if (submitBtn) submitBtn.textContent = 'Continuar';
}

function applyStudentLoginStep2(info, identifier) {
  studentLoginFlow.step = 'secret';
  studentLoginFlow.mode = info.mode;
  studentLoginFlow.identifier = identifier;
  const idInput = document.getElementById('stLoginIdentifier');
  const changeIdBtn = document.getElementById('btnStudentChangeId');
  const secretWrap = document.getElementById('stLoginSecretWrap');
  const secretLabel = document.getElementById('stLoginSecretLabel');
  const secretInput = document.getElementById('stLoginSecret');
  const statusEl = document.getElementById('stLoginStepStatus');
  const actionsEl = document.getElementById('stLoginStepActions');
  const submitBtn = document.getElementById('stLoginSubmitBtn');
  const forgotBtn = document.getElementById('btnStudentForgotPass');

  if (idInput) idInput.readOnly = true;
  changeIdBtn?.classList.remove('hidden');
  if (secretInput) {
    secretInput.value = '';
    secretInput.required = true;
    secretInput.placeholder = info.mode === 'code' ? 'Digite os 6 dígitos' : 'Digite sua senha';
    if (info.mode === 'code') {
      secretInput.setAttribute('inputmode', 'numeric');
    } else {
      secretInput.removeAttribute('inputmode');
    }
  }
  if (secretLabel) {
    secretLabel.textContent = info.mode === 'code' ? 'Código de acesso (6 dígitos)' : 'Senha';
  }
  if (statusEl) {
    if (info.mode === 'code') {
      if (info.alreadySentToday) {
        statusEl.textContent = `Já enviamos seu código de 6 dígitos no WhatsApp${info.phoneLast4 ? ` (final ${info.phoneLast4})` : ''} hoje. Confira sua conversa e digite abaixo — se não encontrar, peça ajuda na recepção.`;
        statusEl.style.color = '#f59e0b';
      } else if (info.whatsappSent) {
        statusEl.textContent = `Enviamos seu código de 6 dígitos no WhatsApp${info.phoneLast4 ? ` (final ${info.phoneLast4})` : ''}. Digite abaixo para entrar (não é necessário pedir outro):`;
        statusEl.style.color = '#10b981';
      } else {
        statusEl.textContent = 'Peça seu código de 6 dígitos na recepção e digite abaixo para entrar:';
        statusEl.style.color = '#f59e0b';
      }
    } else {
      statusEl.textContent = 'Digite sua senha para entrar no portal.';
      statusEl.style.color = '';
    }
    statusEl.classList.remove('hidden');
  }
  if (forgotBtn) {
    if (info.mode === 'code' && (info.whatsappSent || info.alreadySentToday)) {
      forgotBtn.classList.add('hidden');
    } else {
      forgotBtn.classList.remove('hidden');
      forgotBtn.textContent = info.mode === 'code' ? 'Gerar novo código' : 'Esqueci minha senha';
    }
  }
  if (submitBtn) submitBtn.textContent = 'Entrar no Portal';
  secretWrap?.classList.remove('hidden');
  actionsEl?.classList.remove('hidden');
  secretInput?.focus();
}

document.getElementById('btnStudentChangeId')?.addEventListener('click', () => {
  resetStudentLoginStep();
  document.getElementById('stLoginIdentifier')?.focus();
});

document.getElementById('btnStudentForgotPass')?.addEventListener('click', async (e) => {
  const identifier = studentLoginFlow.identifier || document.getElementById('stLoginIdentifier')?.value?.trim() || '';
  if (!identifier) {
    resetStudentLoginStep();
    return;
  }
  const btn = e.currentTarget;
  await withBusyButton(btn, async () => {
    try {
      const info = await api('/api/student/auth/forgot-password', {
        method: 'POST',
        body: JSON.stringify({ identifier }),
      });
      applyStudentLoginStep2(info, identifier);
      if (info.alreadySentToday) {
        showToast(info.message || 'Já enviamos seu código no WhatsApp hoje. Confira sua conversa ou peça ajuda na recepção.', true);
      } else {
        showToast(info.whatsappSent
          ? 'Código enviado no seu WhatsApp! Confira sua conversa.'
          : 'Não conseguimos enviar no WhatsApp. Peça um código na recepção.');
      }
    } catch (err) {
      showToast(err.message, true);
    }
  }, 'Gerando código...');
});

document.getElementById('studentLoginForm')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  const submitBtn = document.getElementById('stLoginSubmitBtn') || e.currentTarget.querySelector('button[type="submit"]');
  const identifier = document.getElementById('stLoginIdentifier')?.value?.trim() || '';
  if (!identifier) {
    showToast('Informe seu CPF ou WhatsApp.', true);
    return;
  }

  if (studentLoginFlow.step === 'identifier') {
    await withBusyButton(submitBtn, async () => {
      try {
        const info = await api('/api/student/auth/start', {
          method: 'POST',
          body: JSON.stringify({ identifier }),
        });
        if (!info.found) {
          showToast(info.message || 'Cadastro não encontrado.', true);
          return;
        }
        applyStudentLoginStep2(info, identifier);
      } catch (err) {
        showToast(err.message, true);
      }
    }, 'Verificando...');
    return;
  }

  const secret = document.getElementById('stLoginSecret')?.value || '';
  if (!secret.trim()) {
    showToast(studentLoginFlow.mode === 'code' ? 'Digite o código de 6 dígitos.' : 'Digite sua senha.', true);
    return;
  }

  await withBusyButton(submitBtn, async () => {
    try {
      await api('/api/student/auth/login', {
        method: 'POST',
        body: JSON.stringify({ identifier, secret }),
      });
      e.target.reset();
      resetStudentLoginStep();
      await loadStudentPortal();
    } catch (err) {
      showToast(err.message, true);
    }
  }, 'Entrando...');
});

async function clearStudentOfflineCache() {
  try {
    if ('caches' in window) {
      const keys = await caches.keys();
      await Promise.all(keys.filter((k) => k.startsWith('oxigenio-aluno-api-')).map((k) => caches.delete(k)));
    }
  } catch {}
  navigator.serviceWorker?.controller?.postMessage({ type: 'CLEAR_STUDENT_CACHE' });
}

function urlBase64ToUint8Array(base64String) {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const rawData = atob(base64);
  const outputArray = new Uint8Array(rawData.length);
  for (let i = 0; i < rawData.length; i += 1) outputArray[i] = rawData.charCodeAt(i);
  return outputArray;
}

async function setupStudentPushButton() {
  const btn = document.getElementById('btnEnablePush');
  if (!btn) return;
  const isIos = /iphone|ipad|ipod/i.test(navigator.userAgent || '');
  const isStandalone = window.matchMedia?.('(display-mode: standalone)').matches || window.navigator.standalone === true;
  if (!('serviceWorker' in navigator)) return;
  if (!('PushManager' in window) || !('Notification' in window)) {
    if (isIos && !isStandalone) {
      btn.classList.remove('hidden');
      btn.textContent = '🔔 Notificações';
      btn.onclick = () => showToast('No iPhone, toque em Compartilhar → "Adicionar à Tela de Início" e abra pelo app para ativar notificações.');
    }
    return;
  }
  btn.classList.remove('hidden');
  const syncLabel = async () => {
    try {
      const reg = await navigator.serviceWorker.ready;
      const sub = await reg.pushManager.getSubscription();
      btn.textContent = sub && Notification.permission === 'granted' ? '🔔 Notificações ativas' : '🔔 Ativar notificações';
    } catch {
      btn.textContent = '🔔 Ativar notificações';
    }
  };
  await syncLabel();
  btn.addEventListener('click', async () => {
    await withBusyButton(btn, async () => {
      try {
        if (isIos && !isStandalone) {
          showToast('No iPhone, toque em Compartilhar → "Adicionar à Tela de Início" e abra pelo ícone instalado.');
          return;
        }
        const reg = await navigator.serviceWorker.ready;
        const existing = await reg.pushManager.getSubscription();
        if (existing && Notification.permission === 'granted') {
          await api('/api/student/me/push-subscribe', {
            method: 'POST',
            body: JSON.stringify({ subscription: existing.toJSON() }),
          });
          showToast('Notificações já estão ativas neste aparelho!');
          await syncLabel();
          return;
        }
        const permission = await Notification.requestPermission();
        if (permission !== 'granted') {
          showToast('Permissão de notificações não concedida.', true);
          return;
        }
        const { publicKey } = await api('/api/public/push-vapid-key');
        const sub = await reg.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: urlBase64ToUint8Array(publicKey),
        });
        await api('/api/student/me/push-subscribe', {
          method: 'POST',
          body: JSON.stringify({ subscription: sub.toJSON() }),
        });
        await syncLabel();
        showToast('Notificações ativadas! Você receberá os avisos direto no celular.');
      } catch (err) {
        showToast(err.message || 'Não foi possível ativar notificações.', true);
      }
    });
  });
}
setupStudentPushButton();

document.getElementById('btnStudentLogout').addEventListener('click', async (e) => {
  await withBusyButton(e.currentTarget, async () => {
    try {
      await api('/api/student/auth/logout', { method: 'POST' });
    } catch (err) {
      showToast(err.message, true);
    } finally {
      await clearStudentOfflineCache();
      resetStudentUi();
      await loadStudentPortal().catch((err) => showToast(err.message, true));
    }
  });
});

document.querySelector('.student-tabs').addEventListener('click', async (e) => {
  const btn = e.target.closest('[data-st-tab]');
  if (!btn) return;
  const tab = btn.dataset.stTab;
  switchStudentTab(tab);
  window.scrollTo(0, 0);
  const profile = studentState.data;
  if (tab !== 'progress' || !profile) return;
  const previous = profile.fitness;
  const input = document.getElementById('stFitnessAlias');
  try {
    const fitness = await api('/api/student/me/fitness');
    if (studentState.data !== profile || profile.fitness !== previous) return;
    const draft = input.value;
    profile.fitness = fitness;
    renderFitness();
    if (draft !== (previous?.alias ?? '')) input.value = draft;
    renderWorkouts();
  } catch (err) {
    if (btn.classList.contains('active')) showToast(err.message, true);
  }
});

document.querySelector('.student-tabs').addEventListener('keydown', (event) => {
  const tabs = [...event.currentTarget.querySelectorAll('.student-tab-btn')];
  const currentIndex = tabs.indexOf(event.target);
  if (currentIndex < 0) return;
  const steps = { ArrowUp: -1, ArrowLeft: -1, ArrowDown: 1, ArrowRight: 1 };
  let nextIndex;
  if (event.key === 'Home') nextIndex = 0;
  else if (event.key === 'End') nextIndex = tabs.length - 1;
  else if (event.key in steps) nextIndex = (currentIndex + steps[event.key] + tabs.length) % tabs.length;
  else return;
  event.preventDefault();
  tabs[nextIndex].focus();
  tabs[nextIndex].click();
});

document.querySelector('.progress-subtabs')?.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-progress-subtab]');
  if (!btn) return;
  switchProgressSubtab(btn.dataset.progressSubtab);
});

document.getElementById('stCompleteWorkout').addEventListener('click', async (event) => {
  const button = event.currentTarget;
  const workoutId = Number(studentState.selectedWorkoutId);
  const memberId = studentState.data?.member?.id;
  if (!memberId || !workoutId || studentState.completingWorkout) return;
  const current = (studentState.data?.workouts || []).find((w) => Number(w.id) === workoutId);
  const exercises = current?.exercises || [];
  const doneMap = getTodayDoneMap();
  const checked = exercises.filter((ex) => doneMap[ex.id]).length;
  if (exercises.length > 0 && checked === 0 && button.dataset.confirmEmpty !== '1') {
    button.dataset.confirmEmpty = '1';
    button.textContent = 'Nenhum marcado — tocar de novo para concluir';
    clearTimeout(button._confirmTimer);
    button._confirmTimer = setTimeout(() => {
      delete button.dataset.confirmEmpty;
      button.textContent = 'Concluir treino de hoje';
    }, 4000);
    return;
  }
  clearTimeout(button._confirmTimer);
  delete button.dataset.confirmEmpty;
  studentState.completingWorkout = true;
  button.disabled = true;
  try {
    const { created, fitness } = await api(`/api/student/me/workouts/${workoutId}/complete`, { method: 'POST' });
    if (studentState.data?.member?.id !== memberId) return;
    studentState.data.fitness = fitness;
    renderFitness();
    showToast(created ? 'Treino concluído!' : 'Treino já registrado hoje.');
  } catch (err) {
    showToast(err.message, true);
  } finally {
    studentState.completingWorkout = false;
    renderWorkouts();
  }
});

document.getElementById('stFitnessAliasForm').addEventListener('submit', async (event) => {
  event.preventDefault();
  const button = event.currentTarget.querySelector('button');
  const memberId = studentState.data?.member?.id;
  if (!memberId || button.disabled) return;
  const alias = document.getElementById('stFitnessAlias').value.trim();
  button.disabled = true;
  try {
    const fitness = await api('/api/student/me/fitness/ranking', { method: 'PUT', body: JSON.stringify({ alias }) });
    if (studentState.data?.member?.id !== memberId) return;
    studentState.data.fitness = fitness;
    renderFitness();
    showToast(alias ? 'Participação no ranking salva.' : 'Participação no ranking removida.');
  } catch (err) {
    showToast(err.message, true);
  } finally {
    button.disabled = false;
  }
});

document.getElementById('stWorkoutPills').addEventListener('click', (e) => {
  const pill = e.target.closest('[data-workout-id]');
  if (!pill) return;
  const nextId = Number(pill.dataset.workoutId);
  if (nextId !== Number(studentState.selectedWorkoutId)) {
    clearAllRestTimers();
    studentState.expandedExercises.clear();
  }
  studentState.selectedWorkoutId = nextId;
  renderWorkouts();
  document.querySelector(`[data-workout-id="${studentState.selectedWorkoutId}"]`)?.focus({ preventScroll: true });
});

document.getElementById('stExercisesGrid').addEventListener('click', async (e) => {
  const toggleExpandBtn = e.target.closest('[data-toggle-expand-ex]');
  if (toggleExpandBtn) {
    const exerciseId = Number(toggleExpandBtn.dataset.toggleExpandEx);
    const scrollBefore = window.scrollY;
    if (studentState.expandedExercises.has(exerciseId)) {
      studentState.expandedExercises.delete(exerciseId);
    } else {
      studentState.expandedExercises.add(exerciseId);
    }
    renderWorkouts();
    window.scrollTo(0, scrollBefore);
    document.querySelector(`[data-toggle-expand-ex="${exerciseId}"]`)?.focus({ preventScroll: true });
    return;
  }
  const cancelLoadBtn = e.target.closest('[data-cancel-load-ex]');
  if (cancelLoadBtn) {
    const exerciseId = Number(cancelLoadBtn.dataset.cancelLoadEx);
    const editor = document.querySelector(`[data-load-editor-ex="${exerciseId}"]`);
    if (editor) {
      editor.classList.add('hidden');
      editor.innerHTML = '';
    }
    return;
  }
  const loadBtn = e.target.closest('[data-edit-load-ex]');
  if (loadBtn) {
    const exerciseId = Number(loadBtn.dataset.editLoadEx);
    const current = (studentState.data?.workouts || []).find((w) => Number(w.id) === Number(studentState.selectedWorkoutId));
    const ex = (current?.exercises || []).find((item) => Number(item.id) === exerciseId);
    const editor = document.querySelector(`[data-load-editor-ex="${exerciseId}"]`);
    if (!ex || !editor) return;
    editor.innerHTML = `<form class="exercise-load-inline" data-save-load-ex="${exerciseId}">
      <input type="text" inputmode="decimal" maxlength="24" placeholder="Carga (ex: 20kg)" value="${esc(ex.load_kg || '')}" aria-label="Carga em ${esc(ex.exercise_name)}" />
      <button type="submit" class="btn btn-primary btn-sm" aria-label="Salvar carga">Salvar</button>
      <button type="button" class="btn btn-secondary btn-sm" data-cancel-load-ex="${exerciseId}" aria-label="Cancelar edição">Cancelar</button>
    </form>`;
    editor.classList.remove('hidden');
    const input = editor.querySelector('input');
    input?.focus();
    input?.select();
    return;
  }
  const restBtn = e.target.closest('[data-rest-ex]');
  if (restBtn) {
    startRestTimer(Number(restBtn.dataset.restEx), Number(restBtn.dataset.restSec));
    return;
  }
  const doneBtn = e.target.closest('[data-done-ex]');
  if (doneBtn) {
    const exerciseId = Number(doneBtn.dataset.doneEx);
    const wasNextCard = Boolean(doneBtn.closest('.exercise-card.is-next'));
    const scrollBefore = window.scrollY;
    const markingDone = !getTodayDoneMap()[exerciseId];
    toggleExerciseDone(exerciseId);
    window.scrollTo(0, scrollBefore);
    if (markingDone) {
      const nextCard = document.querySelector('#stExercisesGrid .exercise-card.is-next')
        || document.querySelector('#stExercisesGrid .workout-all-done-banner');
      if (wasNextCard && nextCard) {
        const rect = nextCard.getBoundingClientRect();
        if (rect.top < 12) {
          window.scrollTo({ top: Math.max(0, window.scrollY + rect.top - 12), behavior: 'auto' });
        }
      }
      const nextTarget = document.querySelector('#stExercisesGrid .exercise-card.is-next [data-done-ex]')
        || document.getElementById('stCompleteWorkout');
      nextTarget?.focus({ preventScroll: true });
    } else {
      document.querySelector(`[data-done-ex="${exerciseId}"]`)?.focus({ preventScroll: true });
    }
    return;
  }
  const openBtn = e.target.closest('[data-open-ex]');
  if (openBtn) {
    openExerciseModal(Number(openBtn.dataset.openEx));
    return;
  }
  const histBtn = e.target.closest('[data-load-hist-ex]');
  if (histBtn) {
    const exId = Number(histBtn.dataset.loadHistEx);
    await withBusyButton(histBtn, async () => {
      try {
        const hist = await api(`/api/student/me/exercises/${exId}/load-history`);
        document.getElementById('stLoadHistTitle').textContent = hist.exercise_name || 'Histórico de Cargas';
        document.getElementById('stLoadHistSub').textContent = hist.current_load ? `Carga atual: ${hist.current_load}` : 'Sem carga atual anotada';
        document.getElementById('stLoadHistPrBadge').innerHTML = hist.personal_record_kg != null
          ? `<span class="badge badge-active">🏆 Recorde Pessoal (PR): ${hist.personal_record_kg} kg</span>`
          : '';
        document.getElementById('stLoadHistList').innerHTML = (hist.history || []).length
          ? hist.history.map((h) => `<li><strong>${esc(h.raw_load || (h.weight_kg != null ? `${h.weight_kg} kg` : '—'))}</strong> <span class="muted">· ${fmtDateBr(h.recorded_at)}</span></li>`).join('')
          : '<li class="muted">Nenhum registro histórico ainda. Anote suas cargas durante o treino!</li>';
        document.getElementById('stLoadHistoryModal')?.showModal();
      } catch (err) {
        showToast(err.message, true);
      }
    });
  }
});

document.getElementById('btnCloseStLoadHistModal')?.addEventListener('click', () => {
  document.getElementById('stLoadHistoryModal')?.close();
});
document.getElementById('stLoadHistoryModal')?.addEventListener('click', (e) => {
  if (e.target === e.currentTarget) e.currentTarget.close();
});

document.getElementById('btnRequestWorkoutChange')?.addEventListener('click', () => {
  document.getElementById('stWorkoutRequestModal')?.showModal();
});
document.getElementById('btnCloseWorkoutRequest')?.addEventListener('click', () => {
  document.getElementById('stWorkoutRequestModal')?.close();
});
document.getElementById('stWorkoutRequestModal')?.addEventListener('click', (e) => {
  if (e.target === e.currentTarget) e.currentTarget.close();
});
document.getElementById('stWorkoutRequestForm')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  const btn = e.currentTarget.querySelector('button[type="submit"]');
  await withBusyButton(btn, async () => {
    try {
      const reqItem = await api('/api/student/me/workout-request', {
        method: 'POST',
        body: JSON.stringify({
          workout_id: studentState.selectedWorkoutId || null,
          reason: document.getElementById('stWrReason')?.value || 'trocar_ficha',
          notes: document.getElementById('stWrNotes')?.value.trim() || null,
        }),
      });
      studentState.data.workoutRequests = [reqItem, ...(studentState.data.workoutRequests || [])];
      renderWorkoutRequestsList(studentState.data);
      e.target.reset();
      showToast('Solicitação enviada ao professor!');
    } catch (err) {
      showToast(err.message, true);
    }
  });
});

document.getElementById('btnCopyReferralLink')?.addEventListener('click', async () => {
  const url = document.getElementById('stReferralCodeBadge')?.dataset?.shareUrl;
  if (!url) return;
  try {
    await navigator.clipboard.writeText(url);
    showToast('Link de indicação copiado!');
  } catch {
    showToast(url);
  }
});

document.getElementById('stExercisesGrid').addEventListener('submit', async (e) => {
  const form = e.target.closest('.exercise-load-inline');
  if (!form) return;
  e.preventDefault();
  const exerciseId = Number(form.dataset.saveLoadEx);
  const input = form.querySelector('input');
  const saveBtn = form.querySelector('button[type="submit"]');
  const current = (studentState.data?.workouts || []).find((w) => Number(w.id) === Number(studentState.selectedWorkoutId));
  const ex = (current?.exercises || []).find((item) => Number(item.id) === exerciseId);
  const editor = form.closest('.exercise-load-editor');
  const loadBtn = document.querySelector(`[data-edit-load-ex="${exerciseId}"]`);
  if (!ex || !editor) return;
  const nextLoad = (input?.value || '').trim();
  await withBusyButton(saveBtn, async () => {
    try {
      const updated = await api(`/api/student/me/exercises/${exerciseId}/load`, {
        method: 'PUT',
        body: JSON.stringify({ load_kg: nextLoad }),
      });
      ex.load_kg = updated.load_kg;
      if (loadBtn) loadBtn.textContent = `${updated.load_kg || '+ Anotar'} ✎`;
      if (updated.personalRecordKg && ex.exercise_key) {
        studentState.data.exerciseRecords = studentState.data.exerciseRecords || {};
        studentState.data.exerciseRecords[ex.exercise_key] = {
          ...(studentState.data.exerciseRecords[ex.exercise_key] || {}),
          best_kg: updated.personalRecordKg,
          last_kg: updated.weight_kg,
        };
      }
      editor.classList.add('hidden');
      editor.innerHTML = '';
      showToast(updated.isNewRecord ? `🏆 Novo Recorde Pessoal: ${updated.personalRecordKg} kg!` : 'Carga anotada no treino!');
      renderWorkouts();
    } catch (err) {
      showToast(err.message, true);
    }
  });
});

document.getElementById('btnResetWorkoutCheck')?.addEventListener('click', (e) => {
  const btn = e.currentTarget;
  if (btn.dataset.confirm !== '1') {
    btn.dataset.confirm = '1';
    btn.textContent = 'Confirmar limpeza?';
    clearTimeout(btn._confirmTimer);
    btn._confirmTimer = setTimeout(() => {
      delete btn.dataset.confirm;
      btn.textContent = 'Limpar dia';
    }, 4000);
    return;
  }
  clearTimeout(btn._confirmTimer);
  delete btn.dataset.confirm;
  btn.textContent = 'Limpar dia';
  localStorage.removeItem(doneStorageKey());
  studentState.expandedExercises.clear();
  renderWorkouts();
  showToast('Marcações do dia reiniciadas.');
});

document.getElementById('btnRestMinus15')?.addEventListener('click', () => adjustActiveRestTimer(-15));
document.getElementById('btnRestPlus15')?.addEventListener('click', () => adjustActiveRestTimer(15));
document.getElementById('btnRestSkip')?.addEventListener('click', () => {
  const exId = studentState.activeRestExerciseId;
  if (exId && studentState.restTimers[exId]) {
    startRestTimer(exId, studentState.restTimers[exId].defaultSec || 60);
    showToast('Descanso pulado.');
  }
});

document.getElementById('stGoalSelect')?.addEventListener('change', async (e) => {
  const goal = Number(e.target.value);
  try {
    const fitness = await api('/api/student/me/fitness/goal', {
      method: 'PUT',
      body: JSON.stringify({ goal }),
    });
    if (studentState.data) {
      studentState.data.fitness = fitness;
      renderFitness();
    }
    showToast(`Meta semanal atualizada para ${goal}x por semana!`);
  } catch (err) {
    showToast(err.message, true);
  }
});

function formatStudentPhoneMask(value) {
  let d = String(value || '').replace(/\D/g, '');
  if (d.length >= 12 && d.startsWith('55')) d = d.slice(2);
  d = d.slice(0, 11);
  if (d.length <= 2) return d;
  if (d.length <= 6) return `(${d.slice(0, 2)}) ${d.slice(2)}`;
  if (d.length <= 10) return `(${d.slice(0, 2)}) ${d.slice(2, 6)}-${d.slice(6)}`;
  return `(${d.slice(0, 2)}) ${d.slice(2, 7)}-${d.slice(7)}`;
}

document.getElementById('stContactPhone')?.addEventListener('input', (e) => {
  e.target.value = formatStudentPhoneMask(e.target.value);
});

document.getElementById('stContactForm')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  const btn = e.currentTarget.querySelector('button[type="submit"]');
  await withBusyButton(btn, async () => {
    try {
      const res = await api('/api/student/me/contact', {
        method: 'PUT',
        body: JSON.stringify({
          phone: document.getElementById('stContactPhone').value.trim(),
          email: document.getElementById('stContactEmail').value.trim(),
          emergency_contact: document.getElementById('stContactEmergency').value.trim(),
        }),
      });
      if (studentState.data?.member && res?.member) {
        Object.assign(studentState.data.member, res.member);
        renderPortal();
      }
      showToast('Dados de contato atualizados!');
    } catch (err) {
      showToast(err.message, true);
    }
  });
});

document.getElementById('btnStCopyStaticPix')?.addEventListener('click', async () => {
  const key = studentState.data?.pixRecipientKey;
  if (!key) return;
  try {
    await navigator.clipboard.writeText(key);
    showToast('Chave Pix copiada!');
  } catch {
    showToast(`Chave Pix: ${key}`);
  }
});

document.getElementById('btnCloseStExModal').addEventListener('click', () => {
  document.getElementById('stExerciseModal').close();
});

document.getElementById('stExerciseModal').addEventListener('click', (e) => {
  if (e.target === e.currentTarget) e.currentTarget.close();
});

document.getElementById('stExerciseModal').addEventListener('close', () => {
  const preview = document.getElementById('stExModalAnim');
  const video = preview.querySelector('video');
  if (video) {
    video.pause();
    video.removeAttribute('src');
    video.load();
  }
  preview.replaceChildren();
});

document.getElementById('stParqPendingBanner')?.addEventListener('click', () => {
  switchStudentTab('profile');
  window.scrollTo(0, 0);
  const form = document.getElementById('stContractForm');
  form?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  document.getElementById('stContractSignature')?.focus({ preventScroll: true });
});

document.getElementById('btnStChoosePhoto').addEventListener('click', () => {
  document.getElementById('stPhotoInput').click();
});

document.getElementById('stPhotoInput').addEventListener('change', async (e) => {
  const file = e.target.files?.[0];
  if (!file) return;
  try {
    const dataUrl = await resizeImageToDataUrl(file, 480);
    await api('/api/student/me/photo', {
      method: 'PUT',
      body: JSON.stringify({ profile_photo: dataUrl }),
    });
    showToast('Foto de perfil atualizada!');
    await loadStudentPortal();
  } catch (err) {
    showToast(err.message, true);
  } finally {
    e.target.value = '';
  }
});

document.getElementById('btnStRemovePhoto').addEventListener('click', async (e) => {
  await withBusyButton(e.currentTarget, async () => {
    try {
      await api('/api/student/me/photo', {
        method: 'PUT',
        body: JSON.stringify({ profile_photo: null }),
      });
      showToast('Foto de perfil removida.');
      await loadStudentPortal();
    } catch (err) {
      showToast(err.message, true);
    }
  });
});

document.getElementById('stPasswordForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const newPassword = document.getElementById('stNewPassword').value;
  const confirmEl = document.getElementById('stNewPasswordConfirm');
  if (confirmEl && newPassword !== confirmEl.value) {
    showToast('As senhas não conferem.', true);
    return;
  }
  const submitBtn = e.currentTarget.querySelector('button[type="submit"]');
  await withBusyButton(submitBtn, async () => {
    try {
      await api('/api/student/me/password', {
        method: 'PUT',
        body: JSON.stringify({
          current_password: document.getElementById('stCurrentPassword')?.value || '',
          new_password: newPassword,
        }),
      });
      e.target.reset();
      showToast('Senha do portal salva!');
      await loadStudentPortal();
    } catch (err) {
      showToast(err.message, true);
    }
  });
});

function startPortalPixPolling(chargeId) {
  stopPortalPixPolling();
  let attempts = 0;
  let checking = false;
  const checkOnce = async () => {
    if (checking || Number(studentState.activePixChargeId) !== Number(chargeId)) return;
    checking = true;
    try {
      const res = await api(`/api/student/me/pix/${chargeId}/check`, { method: 'POST' });
      if (res.paid || res.status === 'paid') {
        cleanup();
        document.getElementById('stPixBox')?.classList.add('hidden');
        showToast('Pagamento confirmado! Matrícula renovada.');
        await loadStudentPortal();
      } else if (res.status === 'expired' || res.status === 'cancelled') {
        cleanup();
        document.getElementById('stPixInfo').textContent = 'Pix expirado ou cancelado. Gere um novo código para pagar.';
      }
    } catch {} finally {
      checking = false;
    }
  };
  const onVisibility = () => {
    if (!document.hidden) checkOnce();
  };
  const cleanup = () => {
    document.removeEventListener('visibilitychange', onVisibility);
    stopPortalPixPolling();
  };
  document.addEventListener('visibilitychange', onVisibility);
  studentState.pixPollTimer = setInterval(() => {
    attempts += 1;
    if (attempts > 60 || Number(studentState.activePixChargeId) !== Number(chargeId)) {
      cleanup();
      return;
    }
    if (!document.hidden) checkOnce();
  }, 5000);
}

window.addEventListener('pagehide', stopPortalPixPolling);

let mpSdkLoadPromise = null;
let activeCardBrickController = null;

function loadMercadoPagoSdk() {
  if (window.MercadoPago) return Promise.resolve(window.MercadoPago);
  if (mpSdkLoadPromise) return mpSdkLoadPromise;
  mpSdkLoadPromise = new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = 'https://sdk.mercadopago.com/js/v2';
    script.async = true;
    script.onload = () => (window.MercadoPago ? resolve(window.MercadoPago) : reject(new Error('SDK Mercado Pago indisponível.')));
    script.onerror = () => {
      mpSdkLoadPromise = null;
      reject(new Error('Não foi possível carregar o formulário seguro do Mercado Pago.'));
    };
    document.head.appendChild(script);
  });
  return mpSdkLoadPromise;
}

function translateMpCardDetail(detail) {
  const map = {
    cc_rejected_insufficient_amount: 'Saldo ou limite insuficiente no cartão.',
    cc_rejected_bad_filled_card_number: 'Número do cartão inválido.',
    cc_rejected_bad_filled_date: 'Data de validade incorreta.',
    cc_rejected_bad_filled_security_code: 'Código de segurança (CVV) inválido.',
    cc_rejected_bad_filled_other: 'Verifique os dados do cartão e tente novamente.',
    cc_rejected_call_for_authorize: 'Autorize a compra junto ao banco emissor do cartão.',
    cc_rejected_card_disabled: 'Cartão desabilitado. Entre em contato com o banco.',
    cc_rejected_high_risk: 'Pagamento recusado pela análise antifraude.',
  };
  return map[detail] || 'Pagamento não aprovado pelo emissor. Tente outro cartão ou pague com Pix.';
}

async function unmountCardBrick() {
  if (activeCardBrickController && typeof activeCardBrickController.unmount === 'function') {
    try { await activeCardBrickController.unmount(); } catch {}
  }
  activeCardBrickController = null;
}

async function startPortalCardPayment({ planId = null, classId = null } = {}) {
  const d = studentState.data;
  const publicKey = String(d?.mpPublicKey || '').trim();
  if (!publicKey) {
    showToast('Pagamento no cartão ainda não configurado pela academia (Public Key ausente). Use o Pix.', true);
    return;
  }

  const plan = (d?.plans || []).find((p) => Number(p.id) === Number(planId));
  if (!plan) {
    showToast('Selecione um plano para pagar no cartão.', true);
    return;
  }

  document.getElementById('stPixBox')?.classList.add('hidden');
  document.getElementById('stSubBox')?.classList.add('hidden');
  const box = document.getElementById('stCardBox');
  const container = document.getElementById('stCardBrickContainer');
  const resultBox = document.getElementById('stCardResult');
  const summaryEl = document.getElementById('stCardSummary');
  resultBox.classList.add('hidden');
  resultBox.innerHTML = '';
  container.innerHTML = '<p class="muted">Carregando formulário seguro do Mercado Pago...</p>';
  summaryEl.innerHTML = `<span><strong>${esc(plan.name)}</strong> (${plan.duration_days} dias · 1x à vista)</span><strong>${fmtMoney(plan.price_cents)}</strong>`;
  box.classList.remove('hidden');
  box.scrollIntoView({ behavior: 'smooth', block: 'nearest' });

  try {
    await unmountCardBrick();
    const MercadoPagoCtor = await loadMercadoPagoSdk();
    const mp = new MercadoPagoCtor(publicKey, { locale: 'pt-BR' });
    const bricksBuilder = mp.bricks();
    const payerEmail = String(document.getElementById('stPayEmail')?.value || d?.member?.email || '').trim();
    const isDark = document.documentElement.dataset.theme === 'dark'
      || window.matchMedia?.('(prefers-color-scheme: dark)').matches;

    container.innerHTML = '';
    activeCardBrickController = await bricksBuilder.create('cardPayment', 'stCardBrickContainer', {
      initialization: {
        amount: Number((Number(plan.price_cents) / 100).toFixed(2)),
        payer: {
          ...(payerEmail ? { email: payerEmail } : {}),
        },
      },
      customization: {
        paymentMethods: {
          minInstallments: 1,
          maxInstallments: 1,
        },
        visual: {
          style: {
            theme: isDark ? 'dark' : 'default',
          },
        },
      },
      callbacks: {
        onReady: () => {},
        onSubmit: async (cardFormData) => {
          const res = await api('/api/student/me/card-payment', {
            method: 'POST',
            body: JSON.stringify({
              plan_id: plan.id,
              class_id: classId,
              token: cardFormData.token,
              payment_method_id: cardFormData.payment_method_id,
              issuer_id: cardFormData.issuer_id || null,
              payer_email: cardFormData.payer?.email || payerEmail || null,
              identification_type: cardFormData.payer?.identification?.type || null,
              identification_number: cardFormData.payer?.identification?.number || null,
              device_id: window.MP_DEVICE_SESSION_ID || null,
            }),
          });
          if (res.approved) {
            await unmountCardBrick();
            container.innerHTML = '';
            resultBox.innerHTML = `
              <strong>Pagamento aprovado!</strong>
              <p style="margin:6px 0 0;">Plano <strong>${esc(res.plan_name)}</strong> (${fmtMoney(res.amount_cents)}) confirmado · Transação MP #${esc(res.external_id)}. Seu acesso já está liberado.</p>
            `;
            resultBox.classList.remove('hidden');
            showToast('Pagamento aprovado! Matrícula liberada.');
            await loadStudentPortal();
            return;
          }
          if (res.status === 'in_process' || res.status === 'pending') {
            await unmountCardBrick();
            container.innerHTML = '';
            resultBox.innerHTML = `
              <strong>Pagamento em análise</strong>
              <p style="margin:6px 0 0;">Transação #${esc(res.external_id)} recebida pelo Mercado Pago. Assim que for aprovada, sua matrícula será liberada automaticamente.</p>
            `;
            resultBox.classList.remove('hidden');
            showToast('Pagamento em análise pelo banco.');
            return;
          }
          throw new Error(translateMpCardDetail(res.status_detail));
        },
        onError: (err) => {
          showToast(err?.message || 'Verifique os dados do cartão e tente novamente.', true);
        },
      },
    });
  } catch (err) {
    container.innerHTML = '';
    showToast(err.message, true);
  }
}

document.getElementById('btnStCardBrick')?.addEventListener('click', (event) => withBusyButton(event.currentTarget, async () => {
  if (!validateStudentPaymentSelection()) return;
  const planId = Number(document.getElementById('stPayPlan').value) || null;
  const classId = Number(document.getElementById('stPayClass')?.value) || null;
  await startPortalCardPayment({ planId, classId });
}, 'Carregando...'));

async function startPortalPixPayment({ planId = null, classId = null } = {}) {
  try {
    const charge = await api('/api/student/me/pix', {
      method: 'POST',
      body: JSON.stringify({ plan_id: planId, class_id: classId }),
    });
    studentState.activePixChargeId = charge.id;
    document.getElementById('stCardBox')?.classList.add('hidden');
    document.getElementById('stSubBox')?.classList.add('hidden');
    document.getElementById('stPixBox').classList.remove('hidden');
    document.getElementById('stPixInfo').textContent = `Valor: ${fmtMoney(charge.amount_cents)} · Aguardando pagamento (verificação automática ativa)`;
    document.getElementById('stPixCode').value = charge.qr_code || charge.qr_code_text || '';
    document.getElementById('stPixCopyFeedback')?.classList.add('hidden');
    const qrImg = document.getElementById('stPixQr');
    const qrSrc = sanitizeQrImageSrc(charge.qr_base64 || charge.qr_code_base64);
    if (qrSrc) {
      qrImg.src = qrSrc;
      qrImg.classList.remove('hidden');
    } else {
      qrImg.src = '';
      qrImg.classList.add('hidden');
    }
    if (charge.id) startPortalPixPolling(charge.id);
    document.getElementById('stPixBox')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    showToast('Pix gerado! Assim que você pagar, confirmaremos automaticamente.');
  } catch (err) {
    showToast(err.message, true);
  }
}

document.getElementById('btnStGeneratePix').addEventListener('click', async (e) => {
  if (!validateStudentPaymentSelection()) return;
  await withBusyButton(e.currentTarget, async () => {
    const planId = Number(document.getElementById('stPayPlan').value) || null;
    const classId = Number(document.getElementById('stPayClass')?.value) || null;
    await startPortalPixPayment({ planId, classId });
  }, 'Gerando Pix...');
});

document.getElementById('btnStCopyPix').addEventListener('click', async () => {
  const input = document.getElementById('stPixCode');
  if (!input.value) return;
  const feedbackEl = document.getElementById('stPixCopyFeedback');
  try {
    await navigator.clipboard.writeText(input.value);
    if (feedbackEl) feedbackEl.classList.remove('hidden');
    showToast('Código Pix copiado! Cole no app do seu banco.');
  } catch {
    input.focus();
    input.select();
    try {
      document.execCommand('copy');
      if (feedbackEl) feedbackEl.classList.remove('hidden');
      showToast('Código Pix copiado! Cole no app do seu banco.');
    } catch {
      showToast('Código Pix selecionado. Toque em Copiar.');
    }
  }
});

document.getElementById('btnStCheckPix').addEventListener('click', async (e) => {
  if (!studentState.activePixChargeId) return;
  await withBusyButton(e.currentTarget, async () => {
    try {
      const res = await api(`/api/student/me/pix/${studentState.activePixChargeId}/check`, { method: 'POST' });
      if (res.paid || res.status === 'paid') {
        stopPortalPixPolling();
        showToast('Pagamento confirmado! Matrícula renovada.');
        document.getElementById('stPixBox').classList.add('hidden');
        await loadStudentPortal();
      } else {
        showToast(`Status atual do Pix: ${res.status || 'pendente'}`);
      }
    } catch (err) {
      showToast(err.message, true);
    }
  }, 'Verificando...');
});

async function startPortalSubscription({ planId = null, classId = null, payerEmail = '', emailInput = null } = {}) {
  try {
    const resolvedEmail = String(payerEmail || studentState.data?.member?.email || '').trim();
    if (!resolvedEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(resolvedEmail)) {
      showToast('Informe um e-mail válido no campo acima para criar a assinatura no cartão.', true);
      emailInput?.focus();
      return;
    }
    const sub = await api('/api/student/me/subscription', {
      method: 'POST',
      body: JSON.stringify({ plan_id: planId, class_id: classId, payer_email: resolvedEmail }),
    });
    const safeHref = sanitizeHttpUrl(sub.init_point);
    if (!safeHref) throw new Error('Link de checkout inválido.');
    document.getElementById('stPixBox')?.classList.add('hidden');
    document.getElementById('stCardBox')?.classList.add('hidden');
    const subBox = document.getElementById('stSubBox');
    subBox.classList.remove('hidden');
    document.getElementById('stSubInfo').textContent = `Plano: ${sub.reason || 'Assinatura'} · Valor: ${fmtMoney(sub.amount_cents)}`;
    document.getElementById('stSubLink').href = safeHref;
    subBox.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    showToast('Link de assinatura criado!');
  } catch (err) {
    showToast(err.message, true);
  }
}

document.getElementById('btnStSubscribeCard').addEventListener('click', async (e) => {
  if (!validateStudentPaymentSelection()) return;
  await withBusyButton(e.currentTarget, async () => {
    const planId = Number(document.getElementById('stPayPlan').value) || null;
    const classId = Number(document.getElementById('stPayClass')?.value) || null;
    const emailInput = document.getElementById('stPayEmail');
    await startPortalSubscription({ planId, classId, payerEmail: emailInput.value.trim(), emailInput });
  }, 'Gerando link...');
});

document.getElementById('stOpenItemsBox')?.addEventListener('click', async (e) => {
  const btn = e.target.closest('[data-open-pay]');
  if (!btn) return;
  const card = btn.closest('[data-open-plan-id]');
  const planId = Number(card?.dataset.openPlanId) || Number(studentState.data?.member?.plan_id) || null;
  const mode = btn.dataset.openPay;
  if (mode === 'pix') {
    await withBusyButton(btn, () => startPortalPixPayment({ planId }), 'Gerando Pix...');
  } else if (mode === 'card') {
    await withBusyButton(btn, () => startPortalCardPayment({ planId }), 'Carregando...');
  } else if (mode === 'sub') {
    const emailInput = card?.querySelector('.st-open-sub-email');
    await withBusyButton(btn, () => startPortalSubscription({
      planId,
      payerEmail: emailInput?.value?.trim() || '',
      emailInput,
    }), 'Gerando link...');
  }
});

loadStudentPortal().catch((err) => showToast(err.message, true));

document.getElementById('stBookingClass')?.addEventListener('change', syncBookingClassInfo);

document.getElementById('stBookingForm')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  const btn = e.currentTarget.querySelector('button[type="submit"]');
  await withBusyButton(btn, async () => {
    try {
      const classId = Number(document.getElementById('stBookingClass').value);
      const bookingDate = document.getElementById('stBookingDate').value;
      const weeks = Number(document.getElementById('stBookingWeeks')?.value || 1);
      if (!classId) throw new Error('Selecione uma turma.');
      if (weeks > 1) {
        const res = await api('/api/student/bookings/recurring', {
          method: 'POST',
          body: JSON.stringify({ class_id: classId, start_date: bookingDate, weeks }),
        });
        const count = res.created?.length || 0;
        showToast(`${count} ${count === 1 ? 'aula reservada' : 'aulas reservadas'} para as próximas semanas!`);
      } else {
        const res = await api('/api/student/bookings', {
          method: 'POST',
          body: JSON.stringify({ class_id: classId, booking_date: bookingDate }),
        });
        showToast(res.status === 'waitlist' ? 'Turma lotada: você entrou na lista de espera.' : 'Vaga reservada com sucesso!');
      }
      await loadStudentExtras();
    } catch (err) {
      showToast(err.message, true);
    }
  });
});

// Alternância de tema Claro/Escuro no Portal do Aluno (Login e Perfil)
(() => {
  const root = document.documentElement;
  const toggleBtns = [...document.querySelectorAll('[data-theme-toggle]')];
  const applyTheme = (theme) => {
    const next = theme === 'light' ? 'light' : 'dark';
    root.setAttribute('data-theme', next);
    const label = next === 'dark' ? 'Ativar tema claro' : 'Ativar tema escuro';
    toggleBtns.forEach((btn) => {
      btn.setAttribute('aria-label', label);
      btn.setAttribute('title', label);
      const textEl = btn.querySelector('.theme-toggle-label');
      if (textEl) textEl.textContent = next === 'dark' ? 'Tema: Escuro' : 'Tema: Claro';
    });
    const themeColor = next === 'dark' ? '#141618' : '#f0f1f3';
    document.querySelector('meta[name="theme-color"]')?.setAttribute('content', themeColor);
  };
  try {
    const saved = localStorage.getItem('oxigenio_student_theme');
    applyTheme(saved === 'light' ? 'light' : 'dark');
  } catch {}
  toggleBtns.forEach((btn) => {
    btn.addEventListener('click', () => {
      const current = root.getAttribute('data-theme') === 'light' ? 'light' : 'dark';
      const next = current === 'dark' ? 'light' : 'dark';
      applyTheme(next);
      try { localStorage.setItem('oxigenio_student_theme', next); } catch {}
    });
  });
})();

document.getElementById('stBookingsList')?.addEventListener('click', async (e) => {
  const btn = e.target.closest('[data-cancel-booking]');
  if (!btn) return;
  if (btn.dataset.confirm !== '1') {
    btn.dataset.confirm = '1';
    btn.textContent = 'Confirmar?';
    clearTimeout(btn._confirmTimer);
    btn._confirmTimer = setTimeout(() => {
      delete btn.dataset.confirm;
      btn.textContent = 'Cancelar';
    }, 4000);
    return;
  }
  clearTimeout(btn._confirmTimer);
  delete btn.dataset.confirm;
  btn.textContent = 'Cancelar';
  const id = Number(btn.dataset.cancelBooking);
  await withBusyButton(btn, async () => {
    try {
      await api(`/api/student/bookings/${id}`, { method: 'DELETE' });
      showToast('Reserva cancelada.');
      await loadStudentExtras();
    } catch (err) {
      showToast(err.message, true);
    }
  });
});

document.getElementById('stContractForm')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  const btn = e.currentTarget.querySelector('button[type="submit"]');
  await withBusyButton(btn, async () => {
    try {
      const signature = document.getElementById('stContractSignature').value.trim();
      const parq_answers = {};
      document.querySelectorAll('#stContractForm .st-parq-q').forEach((cb) => {
        if (cb.dataset?.q) parq_answers[cb.dataset.q] = Boolean(cb.checked);
      });
      await api('/api/student/contract', {
        method: 'POST',
        body: JSON.stringify({ signature, parq_answers }),
      });
      showToast('PAR-Q e contrato assinados com sucesso!');
      await loadStudentPortal();
    } catch (err) {
      showToast(err.message, true);
    }
  });
});

if ('serviceWorker' in navigator) {
  let hadController = Boolean(navigator.serviceWorker.controller);
  const showUpdateBanner = () => {
    document.getElementById('stSwUpdateBanner')?.classList.remove('hidden');
  };
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (hadController) showUpdateBanner();
    hadController = true;
  });
  navigator.serviceWorker.register('/sw.js', { updateViaCache: 'none' }).then((reg) => {
    reg.addEventListener('updatefound', () => {
      const installing = reg.installing;
      installing?.addEventListener('statechange', () => {
        if (installing.state === 'installed' && navigator.serviceWorker.controller) {
          showUpdateBanner();
        }
      });
    });
  }).catch(() => {});
  document.getElementById('btnReloadSwUpdate')?.addEventListener('click', () => {
    window.location.reload();
  });
}

// Estado offline/online reativo
(() => {
  const banner = document.getElementById('stOfflineBanner');
  const syncNetwork = () => {
    if (!banner) return;
    banner.classList.toggle('hidden', navigator.onLine);
  };
  window.addEventListener('online', () => {
    syncNetwork();
    loadStudentPortal().catch(() => {});
  });
  window.addEventListener('offline', syncNetwork);
  document.getElementById('btnRetryOffline')?.addEventListener('click', () => {
    loadStudentPortal().catch((err) => showToast(err.message, true));
  });
  syncNetwork();
})();

// Tutorial de primeiro acesso (recolhido por padrão para compactar o login mobile)
(() => {
  const guide = document.getElementById('stFirstAccessGuide');
  if (guide) {
    guide.open = false;
  }

  document.getElementById('btnGoToPassword')?.addEventListener('click', () => {
    switchStudentTab('profile');
    document.getElementById('stNewPassword')?.focus();
  });

  document.getElementById('btnDismissFirstAccess')?.addEventListener('click', () => {
    document.getElementById('stFirstAccessBanner')?.classList.add('hidden');
    try { sessionStorage.setItem('oxigenio_dismiss_first_access', '1'); } catch {}
  });
})();

// Botão "Transformar em app" (PWA)
(() => {
  let deferredInstallPrompt = null;
  const loginInstallWrap = document.getElementById('stLoginInstallWrap');
  const btnLoginInstall = document.getElementById('btnLoginInstallApp');
  const btnHeaderInstall = document.getElementById('btnInstallApp');
  const installModal = document.getElementById('stInstallModal');
  const btnCloseModal = document.getElementById('btnCloseStInstallModal');
  const iosSteps = document.getElementById('stInstallStepsIos');
  const androidSteps = document.getElementById('stInstallStepsAndroid');

  function isRunningAsApp() {
    return window.matchMedia?.('(display-mode: standalone)')?.matches || window.navigator.standalone === true;
  }

  function isIosDevice() {
    const ua = navigator.userAgent || '';
    return /iPhone|iPad|iPod/i.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  }

  function syncInstallButtons() {
    const installed = isRunningAsApp();
    loginInstallWrap?.classList.toggle('hidden', installed);
    btnHeaderInstall?.classList.toggle('hidden', installed);
  }

  function openManualInstallModal() {
    if (!installModal) return;
    const ios = isIosDevice();
    iosSteps?.classList.toggle('hidden', !ios);
    androidSteps?.classList.toggle('hidden', ios);
    if (typeof installModal.showModal === 'function') {
      installModal.showModal();
    } else {
      installModal.setAttribute('open', '');
    }
  }

  function closeManualInstallModal() {
    if (!installModal) return;
    if (typeof installModal.close === 'function') {
      installModal.close();
    } else {
      installModal.removeAttribute('open');
    }
  }

  async function handleInstallClick() {
    if (deferredInstallPrompt) {
      deferredInstallPrompt.prompt();
      try {
        const choice = await deferredInstallPrompt.userChoice;
        if (choice?.outcome === 'accepted') {
          showToast('Portal adicionado à tela inicial!');
          deferredInstallPrompt = null;
          loginInstallWrap?.classList.add('hidden');
          btnHeaderInstall?.classList.add('hidden');
          return;
        }
      } catch {}
      deferredInstallPrompt = null;
    }
    openManualInstallModal();
  }

  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    deferredInstallPrompt = e;
    syncInstallButtons();
  });

  window.addEventListener('appinstalled', () => {
    deferredInstallPrompt = null;
    loginInstallWrap?.classList.add('hidden');
    btnHeaderInstall?.classList.add('hidden');
    closeManualInstallModal();
    showToast('App instalado com sucesso!');
  });

  btnLoginInstall?.addEventListener('click', handleInstallClick);
  btnHeaderInstall?.addEventListener('click', handleInstallClick);
  btnCloseModal?.addEventListener('click', closeManualInstallModal);
  installModal?.addEventListener('click', (e) => {
    if (e.target === installModal) closeManualInstallModal();
  });

  syncInstallButtons();
})();

document.addEventListener('click', (e) => {
  const goTabBtn = e.target.closest('[data-go-tab]');
  if (goTabBtn) {
    switchStudentTab(goTabBtn.dataset.goTab);
    return;
  }
  const startWorkoutBtn = e.target.closest('[data-start-workout]');
  if (startWorkoutBtn) {
    studentState.selectedWorkoutId = Number(startWorkoutBtn.dataset.startWorkout);
    renderWorkouts();
    switchStudentTab('workouts');
    return;
  }
  const btn = e.target.closest('[data-toggle-password]');
  if (!btn) return;
  const input = document.getElementById(btn.dataset.togglePassword);
  if (!input) return;
  const show = input.type === 'password';
  input.type = show ? 'text' : 'password';
  btn.textContent = show ? 'Ocultar' : 'Mostrar';
});

(() => {
  const indicator = document.getElementById('stPullRefresh');
  const labelEl = document.getElementById('stPullRefreshText');
  if (!indicator || !labelEl) return;

  let startY = 0;
  let pulling = false;
  let refreshing = false;
  const THRESHOLD = 68;

  const hideIndicator = () => {
    indicator.classList.remove('is-visible', 'is-loading');
    indicator.style.transform = 'translate(-50%, -120%)';
    setTimeout(() => {
      if (!pulling && !refreshing) indicator.hidden = true;
    }, 180);
  };

  window.addEventListener('touchstart', (e) => {
    if (refreshing || e.touches.length !== 1) return;
    if (window.scrollY > 2 || document.querySelector('dialog[open]')) return;
    startY = e.touches[0].clientY;
    pulling = true;
  }, { passive: true });

  window.addEventListener('touchmove', (e) => {
    if (!pulling || refreshing || e.touches.length !== 1) return;
    const delta = e.touches[0].clientY - startY;
    if (delta <= 8 || window.scrollY > 2) {
      if (delta < -6) {
        pulling = false;
        hideIndicator();
      }
      return;
    }
    const clamped = Math.min(delta * 0.55, 84);
    indicator.hidden = false;
    indicator.classList.add('is-visible');
    indicator.style.transform = `translate(-50%, ${Math.round(clamped - 24)}px)`;
    labelEl.textContent = delta >= THRESHOLD ? 'Solte para atualizar' : 'Puxe para atualizar';
  }, { passive: true });

  window.addEventListener('touchend', async (e) => {
    if (!pulling || refreshing) return;
    pulling = false;
    const endY = e.changedTouches?.[0]?.clientY ?? startY;
    const delta = endY - startY;
    if (delta < THRESHOLD || window.scrollY > 2) {
      hideIndicator();
      return;
    }
    refreshing = true;
    indicator.hidden = false;
    indicator.classList.add('is-visible', 'is-loading');
    indicator.style.transform = 'translate(-50%, 10px)';
    labelEl.textContent = 'Atualizando...';
    try {
      await navigator.serviceWorker?.getRegistration?.().then((reg) => reg?.update?.()).catch(() => {});
      await loadStudentPortal();
      showToast('Portal atualizado!');
    } finally {
      refreshing = false;
      hideIndicator();
    }
  }, { passive: true });
})();
