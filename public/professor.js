(() => {
  const state = {
    data: null,
    selectedStudent: null,
    studentFilter: 'all',
    memberWorkouts: [],
    activeTab: 'students',
    videoExerciseKey: null,
  };

  function esc(val) {
    return String(val ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function showToast(msg, isError = false) {
    const el = document.getElementById('toast');
    if (!el) return;
    el.textContent = msg;
    el.className = `toast ${isError ? 'err' : 'ok'}`;
    clearTimeout(showToast._t);
    showToast._t = setTimeout(() => el.classList.add('hidden'), 3600);
  }

  async function api(url, opts = {}) {
    const headers = { ...(opts.headers || {}) };
    if (!(opts.body instanceof ArrayBuffer) && !ArrayBuffer.isView(opts.body) && !headers['Content-Type']) {
      headers['Content-Type'] = 'application/json';
    }
    const res = await fetch(url, { credentials: 'include', ...opts, headers });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `Erro (${res.status})`);
    return data;
  }

  async function withBusyButton(btn, fn, busyLabel = 'Salvando...') {
    if (!btn || btn.disabled) return;
    const prev = btn.textContent;
    btn.disabled = true;
    btn.textContent = busyLabel;
    try {
      return await fn();
    } finally {
      btn.disabled = false;
      btn.textContent = prev;
    }
  }

  function applyTheme(theme) {
    const t = theme === 'light' ? 'light' : 'dark';
    document.documentElement.setAttribute('data-theme', t);
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', t === 'dark' ? '#141618' : '#f0f1f3');
  }
  // A chave antiga (oxigenio_prof_theme) era gravada sem a pessoa escolher; a nova só guarda a escolha feita no botão.
  const savedTheme = localStorage.getItem('oxigenio_prof_tema') || localStorage.getItem('oxigenio_student_theme');
  applyTheme(savedTheme);
  document.getElementById('btnProfTheme')?.addEventListener('click', () => {
    const next = document.documentElement.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
    applyTheme(next);
    localStorage.setItem('oxigenio_prof_tema', next);
  });

  document.querySelectorAll('[data-toggle-password]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const input = document.getElementById(btn.dataset.togglePassword);
      if (!input) return;
      const show = input.type === 'password';
      input.type = show ? 'text' : 'password';
      btn.textContent = show ? 'Ocultar' : 'Mostrar';
    });
  });

  function switchTab(tab) {
    state.activeTab = tab;
    const panels = {
      students: 'profTabStudents',
      templates: 'profTabTemplates',
      exercises: 'profTabExercises',
      classes: 'profTabClasses',
      profile: 'profTabProfile',
    };
    Object.entries(panels).forEach(([key, id]) => {
      document.getElementById(id)?.classList.toggle('hidden', key !== tab);
    });
    if (tab !== 'students') {
      document.getElementById('profStudentDetail')?.classList.add('hidden');
    } else if (state.selectedStudent) {
      document.getElementById('profTabStudents')?.classList.add('hidden');
      document.getElementById('profStudentDetail')?.classList.remove('hidden');
    }
    document.querySelectorAll('[data-prof-tab]').forEach((btn) => {
      const isCurrent = btn.dataset.profTab === tab;
      btn.classList.toggle('active', isCurrent);
      btn.setAttribute('aria-selected', isCurrent ? 'true' : 'false');
    });
  }

  document.querySelectorAll('[data-prof-tab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (btn.dataset.profTab === 'students' && state.activeTab === 'students') {
        state.selectedStudent = null;
      }
      switchTab(btn.dataset.profTab);
    });
  });

  function statusLabel(status) {
    const map = { active: 'Ativo', expired: 'Vencido', pending: 'Pendente', blocked: 'Bloqueado' };
    return map[status] || status || '—';
  }

  function renderStats() {
    const st = state.data?.stats || {};
    document.getElementById('profStatsRow').innerHTML = `
      <div class="student-stat-card">
        <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="8" r="3.5"/><path d="M5 20v-1a7 7 0 0 1 14 0v1"/></svg>
        <span class="student-stat-label">Alunos Ativos</span>
        <strong>${Number(st.activeStudents || 0)}</strong>
        <small class="muted">de ${Number(st.totalStudents || 0)} alunos</small>
      </div>
      <div class="student-stat-card">
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01"/></svg>
        <span class="student-stat-label">Pendências de Treino</span>
        <strong>${Number(st.noWorkoutCount || 0) + Number(st.expiredWorkoutCount || 0)}</strong>
        <small class="muted">${Number(st.noWorkoutCount || 0)} sem ficha · ${Number(st.expiredWorkoutCount || 0)} vencido(s) · ${Number(st.pendingRequestsCount || 0)} pedido(s)</small>
      </div>
      <div class="student-stat-card">
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 5H3v14h3m12-14h3v14h-3M6 3h3v18H6zm9 0h3v18h-3zm-6 9h6"/></svg>
        <span class="student-stat-label">Exercícios &amp; Modelos</span>
        <strong>${Number(st.catalogCount || 0)}</strong>
        <small class="muted">${Number(st.videosCount || 0)} vídeos · ${Number(st.templatesCount || 0)} modelos</small>
      </div>
    `;
  }

  function renderPendingRequestsBox() {
    const box = document.getElementById('profPendingRequestsBox');
    const list = document.getElementById('profPendingRequestsList');
    const counter = document.getElementById('profRequestsCounter');
    if (!box || !list) return;
    const reqs = state.data?.workoutRequests || [];
    box.classList.toggle('hidden', reqs.length === 0);
    if (counter) counter.textContent = `${reqs.length} pendente(s)`;
    const reasonMap = {
      trocar_ficha: 'Trocar / renovar ficha',
      aumentar_carga: 'Evoluir intensidade',
      desconforto: 'Desconforto / substituição',
      objetivo: 'Mudança de objetivo',
      outro: 'Solicitação',
    };
    list.innerHTML = reqs.map((r) => `
      <li style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;">
        <div>
          <strong>${esc(r.member_name || `Aluno #${r.member_id}`)}</strong> · ${esc(reasonMap[r.reason] || r.reason)}
          ${r.workout_title ? ` (${esc(r.workout_title)})` : ''}
          ${r.notes ? `<div class="muted">${esc(r.notes)}</div>` : ''}
        </div>
        <div class="inline-actions">
          <button type="button" class="btn btn-secondary btn-sm" data-open-student="${r.member_id}">Abrir ficha</button>
          <button type="button" class="btn btn-primary btn-sm" data-resolve-wr="${r.id}">Atendido</button>
        </div>
      </li>
    `).join('');
  }

  function renderStudents() {
    renderPendingRequestsBox();
    const query = String(document.getElementById('profStudentSearch')?.value || '').trim().toLowerCase();
    const list = (state.data?.students || []).filter((s) => {
      if (state.studentFilter === 'no_workout' && Number(s.active_workouts_count || 0) !== 0) return false;
      if (state.studentFilter === 'expired' && !s.workout_expired) return false;
      if (state.studentFilter === 'requests' && Number(s.pending_workout_requests || 0) === 0) return false;
      if (state.studentFilter === 'parq_risk' && Number(s.parq_risk_flag || 0) !== 1) return false;
      if (!query) return true;
      return `${s.name || ''} ${s.phone || ''} ${s.plan_name || ''}`.toLowerCase().includes(query);
    });
    const el = document.getElementById('profStudentsList');
    el.innerHTML = list.length
      ? list
          .map((s) => {
            const flags = [];
            if (Number(s.active_workouts_count || 0) === 0 && s.status === 'active') {
              flags.push('<span class="badge badge-pending">Sem treino</span>');
            }
            if (s.workout_expired) {
              flags.push('<span class="badge badge-pending">Treino vencido</span>');
            }
            if (Number(s.pending_workout_requests || 0) > 0) {
              flags.push('<span class="badge badge-active">Pedido de troca</span>');
            }
            if (Number(s.parq_risk_flag || 0) === 1) {
              flags.push('<span class="badge badge-blocked">⚠ PAR-Q</span>');
            }
            return `
          <div class="prof-card">
            <div class="prof-card-head">
              <strong>${esc(s.name)}</strong>
              <span class="badge ${s.status === 'active' ? 'badge-active' : s.status === 'pending' ? 'badge-pending' : 'badge-blocked'}">${esc(statusLabel(s.status))}</span>
            </div>
            <div class="prof-card-meta">${esc(s.plan_name || 'Sem plano')} · ${Number(s.active_workouts_count || 0)} ficha(s) ativa(s)</div>
            ${flags.length ? `<div style="display:flex;flex-wrap:wrap;gap:4px;margin:4px 0;">${flags.join('')}</div>` : ''}
            <button type="button" class="btn btn-primary btn-sm" data-open-student="${s.id}">Gerenciar treinos e avaliação</button>
          </div>`;
          })
          .join('')
      : '<p class="muted">Nenhum aluno encontrado.</p>';
  }

  function buildProfRowPreviewHtml(key) {
    const catalog = state.data?.exerciseCatalog || [];
    const cat = catalog.find((ex) => ex.key === key);
    if (!cat) {
      return '<div class="prof-ex-preview-empty">Escolha um exercício acima para conferir o vídeo de execução.</div>';
    }
    const safeKey = esc(cat.key);
    const tipsHtml = cat.tips ? `<small class="muted">${esc(cat.tips)}</small>` : '';
    if (cat.has_video) {
      return `
        <div class="prof-ex-media">
          <video class="prof-ex-thumb" src="/api/exercise-catalog/${encodeURIComponent(cat.key)}/video?v=mk2" autoplay loop muted playsinline preload="metadata" data-preview-ex-video="${safeKey}" title="Toque para ampliar"></video>
          <div class="prof-ex-media-info">
            <span class="badge badge-active">Com vídeo</span>
            ${tipsHtml}
          </div>
          <button type="button" class="btn btn-secondary btn-sm" data-preview-ex-video="${safeKey}">▶ Ver vídeo</button>
        </div>`;
    }
    return `
      <div class="prof-ex-media">
        ${cat.has_gif ? `<img class="prof-ex-thumb" src="/api/exercise-catalog/${encodeURIComponent(cat.key)}/gif" alt="" loading="lazy" data-preview-ex-video="${safeKey}" onerror="this.style.display='none'" />` : ''}
        <div class="prof-ex-media-info">
          <span class="badge badge-pending">Sem vídeo</span>
          ${tipsHtml}
        </div>
        <button type="button" class="btn btn-secondary btn-sm" data-preview-ex-video="${safeKey}">👁 Conferir</button>
      </div>`;
  }

  function openProfExercisePreviewModal(key) {
    const cat = (state.data?.exerciseCatalog || []).find((ex) => ex.key === key);
    const modal = document.getElementById('profExercisePreviewModal');
    const player = document.getElementById('profPreviewModalVideo');
    const gifImg = document.getElementById('profPreviewModalGif');
    const emptyEl = document.getElementById('profPreviewModalEmpty');
    if (!modal || !player) return;

    document.getElementById('profPreviewTitle').textContent = cat?.name || key || 'Exercício';
    document.getElementById('profPreviewMeta').textContent = [cat?.muscle_group, cat?.equipment].filter(Boolean).join(' · ');
    document.getElementById('profPreviewModalTips').textContent = cat?.tips ? `Dicas: ${cat.tips}` : '';

    player.pause();
    player.removeAttribute('src');
    player.classList.add('hidden');
    gifImg.removeAttribute('src');
    gifImg.classList.add('hidden');
    emptyEl.classList.add('hidden');

    const showFallback = () => {
      player.pause();
      player.removeAttribute('src');
      player.classList.add('hidden');
      if (cat?.has_gif && cat?.key) {
        gifImg.onerror = () => {
          gifImg.classList.add('hidden');
          emptyEl.classList.remove('hidden');
        };
        gifImg.src = `/api/exercise-catalog/${encodeURIComponent(cat.key)}/gif`;
        gifImg.classList.remove('hidden');
      } else {
        emptyEl.classList.remove('hidden');
      }
    };

    if (cat?.has_video) {
      player.onerror = showFallback;
      player.src = `/api/exercise-catalog/${encodeURIComponent(cat.key)}/video?v=mk2`;
      player.classList.remove('hidden');
      player.load();
    } else {
      showFallback();
    }

    modal.classList.remove('hidden');
    document.getElementById('btnProfClosePreviewModal')?.focus();
  }

  function closeProfExercisePreviewModal() {
    const modal = document.getElementById('profExercisePreviewModal');
    const player = document.getElementById('profPreviewModalVideo');
    const gifImg = document.getElementById('profPreviewModalGif');
    if (player) {
      player.pause();
      player.removeAttribute('src');
      player.load();
    }
    if (gifImg) gifImg.removeAttribute('src');
    modal?.classList.add('hidden');
  }

  function buildExerciseRowHtml(row = {}) {
    const catalog = state.data?.exerciseCatalog || [];
    const options = catalog
      .map((ex) => `<option value="${esc(ex.key)}" ${ex.key === row.exercise_key ? 'selected' : ''}>${esc(ex.name)} (${esc(ex.muscle_group || 'Geral')})</option>`)
      .join('');
    return `
      <div class="prof-ex-row">
        <select data-ex-key required><option value="">Escolha o exercício...</option>${options}</select>
        <input type="number" data-ex-sets min="1" max="20" value="${Number(row.sets || 3)}" placeholder="Séries" title="Séries" />
        <input type="text" data-ex-reps value="${esc(row.reps || '10-12')}" placeholder="Reps" title="Repetições" />
        <input type="number" data-ex-rest min="0" max="600" value="${Number(row.rest_seconds ?? row.rest_sec ?? 60)}" placeholder="Desc(s)" title="Descanso em segundos" />
        <input type="text" data-ex-notes value="${esc(row.notes || '')}" placeholder="Obs. (opcional)" />
        <button type="button" class="btn btn-danger btn-sm" data-remove-ex-row aria-label="Remover exercício">✕</button>
        <div class="prof-ex-media-slot">${buildProfRowPreviewHtml(row.exercise_key)}</div>
      </div>`;
  }

  function collectExerciseRows(containerId) {
    const catalog = state.data?.exerciseCatalog || [];
    return [...document.querySelectorAll(`#${containerId} .prof-ex-row`)]
      .map((row) => {
        const key = row.querySelector('[data-ex-key]')?.value || '';
        const cat = catalog.find((c) => c.key === key);
        const rest = Number(row.querySelector('[data-ex-rest]')?.value ?? 60);
        return {
          exercise_key: key,
          exercise_name: cat?.name || key,
          muscle_group: cat?.muscle_group || 'Geral',
          sets: Number(row.querySelector('[data-ex-sets]')?.value || 3),
          reps: row.querySelector('[data-ex-reps]')?.value?.trim() || '10-12',
          rest_seconds: rest,
          rest_sec: rest,
          notes: row.querySelector('[data-ex-notes]')?.value?.trim() || null,
        };
      })
      .filter((r) => r.exercise_key);
  }

  async function openStudentDetail(memberId) {
    const student = (state.data?.students || []).find((s) => Number(s.id) === Number(memberId));
    if (!student) return;
    state.selectedStudent = student;
    document.getElementById('profTabStudents').classList.add('hidden');
    document.getElementById('profStudentDetail').classList.remove('hidden');
    document.getElementById('profDetailName').textContent = student.name;
    document.getElementById('profDetailMeta').textContent = `${student.plan_name || 'Sem plano'} · ${statusLabel(student.status)}${student.phone ? ` · ${student.phone}` : ''}`;
    document.getElementById('profWorkoutForm').classList.add('hidden');

    const tplSelect = document.getElementById('pwTemplateSelect');
    tplSelect.innerHTML = `<option value="">Montar do zero...</option>${(state.data?.workoutTemplates || [])
      .map((t) => `<option value="${t.id}">${esc(t.title)}${t.goal ? ` (${esc(t.goal)})` : ''}</option>`)
      .join('')}`;

    const cloneSrc = document.getElementById('profCloneSourceMember');
    if (cloneSrc) {
      const others = (state.data?.students || []).filter((s) => Number(s.id) !== Number(student.id) && Number(s.active_workouts_count || 0) > 0);
      cloneSrc.innerHTML = `<option value="">Escolha o aluno...</option>${others.map((s) => `<option value="${s.id}">${esc(s.name)} (${s.active_workouts_count} ficha(s))</option>`).join('')}`;
      const cw = document.getElementById('profCloneSourceWorkout');
      if (cw) cw.innerHTML = '<option value="">Selecione primeiro o aluno...</option>';
    }

    await Promise.all([
      loadMemberWorkouts(student.id),
      loadMemberAssessments(student.id),
      loadMemberOverview(student.id),
    ]);
  }

  async function loadMemberOverview(memberId) {
    const parqBox = document.getElementById('profParqAlertBox');
    const reqBox = document.getElementById('profMemberReqBox');
    const loadsList = document.getElementById('profMemberLoadsList');
    try {
      const ov = await api(`/api/professor/members/${memberId}/overview`);
      if (parqBox) {
        if (ov.parq?.risk_flag) {
          const flagged = ov.parq.answers && typeof ov.parq.answers === 'object'
            ? Object.entries(ov.parq.answers).filter(([, v]) => Boolean(v)).map(([k]) => k).join(', ')
            : '';
          parqBox.innerHTML = `<div class="prof-subcard" style="border-color:var(--danger,#ef4444);background:rgba(239,68,68,0.12);">
            <strong>⚠️ Atenção PAR-Q:</strong> Este aluno marcou restrição de saúde ao assinar o PAR-Q${flagged ? ` (${esc(flagged)})` : ''}. Ajuste cargas e exercícios com cuidado.
          </div>`;
        } else if (ov.parq?.signed_at) {
          parqBox.innerHTML = `<span class="badge badge-active">✓ PAR-Q assinado sem restrições</span>`;
        } else {
          parqBox.innerHTML = `<span class="badge badge-pending">PAR-Q ainda pendente de assinatura no Portal do Aluno</span>`;
        }
      }
      if (reqBox) {
        const reqs = ov.pendingRequests || [];
        reqBox.classList.toggle('hidden', reqs.length === 0);
        reqBox.innerHTML = reqs.length
          ? `<strong>📋 Solicitação de troca de treino:</strong><ul class="simple-list" style="margin:6px 0 0;">${reqs.map((r) => `
              <li style="display:flex;justify-content:space-between;align-items:center;gap:8px;">
                <span>${esc(r.reason)}${r.notes ? ` — ${esc(r.notes)}` : ''}</span>
                <button type="button" class="btn btn-primary btn-sm" data-resolve-wr="${r.id}">Marcar atendido</button>
              </li>`).join('')}</ul>`
          : '';
      }
      if (loadsList) {
        const loads = (ov.exerciseLoads || []).filter((l) => l.load_kg || l.best_kg != null);
        loadsList.innerHTML = loads.length
          ? loads.map((l) => `<li><strong>${esc(l.exercise_name)}</strong> (${esc(l.workout_title)}): atual <strong>${esc(l.load_kg || '—')}</strong>${l.best_kg != null ? ` · PR: ${l.best_kg} kg (${l.updates_count} reg.)` : ''}</li>`).join('')
          : '<li class="muted">Nenhuma carga registrada pelo aluno ainda.</li>';
      }
    } catch {}
  }

  async function loadMemberWorkouts(memberId) {
    const workouts = await api(`/api/professor/members/${memberId}/workouts`);
    state.memberWorkouts = workouts;
    const container = document.getElementById('profMemberWorkouts');
    container.innerHTML = workouts.length
      ? workouts
          .map(
            (w) => `
          <div class="prof-subcard">
            <div class="prof-card-head">
              <div>
                <strong>${esc(w.title)}</strong>
                ${w.goal ? `<div class="prof-card-meta">${esc(w.goal)}</div>` : ''}
              </div>
              <div class="inline-actions">
                <button type="button" class="btn btn-secondary btn-sm" data-edit-workout="${w.id}">Editar</button>
                <button type="button" class="btn btn-danger btn-sm" data-delete-workout="${w.id}">Excluir</button>
              </div>
            </div>
            <ul class="simple-list" style="margin-top:8px;">
              ${(w.exercises || [])
                .map((ex) => `<li><strong>${esc(ex.exercise_name || ex.exercise_key)}</strong> — ${Number(ex.sets || 3)}x ${esc(ex.reps || '10-12')}${ex.rest_sec ? ` (${ex.rest_sec}s)` : ''}</li>`)
                .join('') || '<li class="muted">Sem exercícios</li>'}
            </ul>
          </div>`,
          )
          .join('')
      : '<p class="muted">Este aluno ainda não possui fichas de treino.</p>';
  }

  async function loadMemberAssessments(memberId) {
    const rows = await api(`/api/professor/members/${memberId}/assessments`);
    document.getElementById('profAssessmentsList').innerHTML = rows.length
      ? rows
          .map((a) => {
            const parts = [
              a.weight_kg != null ? `${a.weight_kg} kg` : null,
              a.height_cm != null ? `${a.height_cm} cm` : null,
              a.bmi != null ? `IMC ${a.bmi}` : null,
              a.body_fat_pct != null ? `${a.body_fat_pct}% GC` : null,
              a.lean_mass_kg != null ? `Massa magra ${a.lean_mass_kg} kg` : null,
              a.waist_cm != null ? `Cint. ${a.waist_cm}cm` : null,
              a.abdomen_cm != null ? `Abd. ${a.abdomen_cm}cm` : null,
              a.hip_cm != null ? `Quad. ${a.hip_cm}cm` : null,
              (a.arm_right_cm ?? a.arm_cm) != null ? `Braço D/E ${a.arm_right_cm ?? a.arm_cm}/${a.arm_left_cm ?? '—'}cm` : null,
              (a.thigh_right_cm ?? a.thigh_cm) != null ? `Coxa D/E ${a.thigh_right_cm ?? a.thigh_cm}/${a.thigh_left_cm ?? '—'}cm` : null,
            ].filter(Boolean).join(' · ');
            return `<li><strong>${esc((a.assessed_at || '').slice(0, 10))}</strong> · ${esc(parts || '—')}${a.notes ? ` <span class="muted">(${esc(a.notes)})</span>` : ''}</li>`;
          })
          .join('')
      : '<li class="muted">Nenhuma avaliação física registrada.</li>';
  }

  function openWorkoutForm(workout = null) {
    const form = document.getElementById('profWorkoutForm');
    form.classList.remove('hidden');
    form.dataset.templateId = workout?.template_id ? String(workout.template_id) : '';
    document.getElementById('profWorkoutFormTitle').textContent = workout ? `Editar: ${workout.title}` : 'Montar Novo Treino';
    document.getElementById('pwId').value = workout ? String(workout.id) : '';
    document.getElementById('pwTemplateSelect').value = '';
    document.getElementById('pwTitle').value = workout?.title || '';
    document.getElementById('pwGoal').value = workout?.goal || '';
    document.getElementById('pwNotes').value = workout?.notes || '';
    const rows = workout?.exercises?.length ? workout.exercises : [{}];
    document.getElementById('pwExercisesList').innerHTML = rows.map(buildExerciseRowHtml).join('');
    form.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }

  function renderTemplates() {
    const list = state.data?.workoutTemplates || [];
    document.getElementById('profTemplatesList').innerHTML = list.length
      ? list
          .map(
            (t) => `
          <div class="prof-card">
            <div class="prof-card-head">
              <strong>${esc(t.title)}</strong>
              <div class="inline-actions">
                <button type="button" class="btn btn-secondary btn-sm" data-edit-tpl="${t.id}">Editar</button>
                <button type="button" class="btn btn-danger btn-sm" data-delete-tpl="${t.id}">Excluir</button>
              </div>
            </div>
            <div class="prof-card-meta">${esc(t.goal || 'Sem objetivo')} · ${(t.exercises || []).length} exercício(s)</div>
          </div>`,
          )
          .join('')
      : '<p class="muted">Nenhum modelo de treino cadastrado ainda.</p>';
  }

  function renderExercises() {
    const query = String(document.getElementById('profExSearch')?.value || '').trim().toLowerCase();
    const onlyNoVideo = Boolean(document.getElementById('profExOnlyNoVideo')?.checked);
    const list = (state.data?.exerciseCatalog || []).filter((ex) => {
      if (onlyNoVideo && ex.has_video) return false;
      if (query && !`${ex.name || ''} ${ex.muscle_group || ''}`.toLowerCase().includes(query)) return false;
      return true;
    });
    document.getElementById('profExercisesGrid').innerHTML = list.length
      ? list
          .map(
            (ex) => `
          <div class="prof-card">
            <div class="prof-card-head">
              <div>
                <strong>${esc(ex.name)}</strong>
                <div class="prof-card-meta">${esc(ex.muscle_group || 'Geral')}</div>
              </div>
              <span class="badge ${ex.has_video ? 'badge-active' : 'badge-pending'}">${ex.has_video ? 'Com vídeo' : 'Sem vídeo'}</span>
            </div>
            <div class="inline-actions">
              <button type="button" class="btn btn-primary btn-sm" data-ex-video="${esc(ex.key)}">${ex.has_video ? 'Ver / Regravar vídeo' : 'Gravar vídeo'}</button>
              <button type="button" class="btn btn-secondary btn-sm" data-edit-ex="${esc(ex.key)}">Editar</button>
            </div>
          </div>`,
          )
          .join('')
      : '<p class="muted">Nenhum exercício encontrado.</p>';
  }

  function renderClasses() {
    const classes = state.data?.classes || [];
    document.getElementById('profClassesGrid').innerHTML = classes.length
      ? classes
          .map(
            (c) => `
          <div class="prof-card">
            <div class="prof-card-head">
              <strong>${esc(c.name)}</strong>
              <span class="badge badge-neutral">${Number(c.enrolled_count || 0)}/${Number(c.capacity || 0)}</span>
            </div>
            <div class="prof-card-meta">${esc(c.modality_name || 'Geral')} · ${esc(c.schedule)}</div>
            <button type="button" class="btn btn-secondary btn-sm" data-prof-class="${c.id}">Ver alunos da turma</button>
          </div>`,
          )
          .join('')
      : '<p class="muted">Nenhuma turma cadastrada.</p>';
  }

  function openVideoPanel(key) {
    const ex = (state.data?.exerciseCatalog || []).find((e) => e.key === key);
    if (!ex) return;
    state.videoExerciseKey = key;
    const panel = document.getElementById('profVideoPanel');
    const player = document.getElementById('profVideoPlayer');
    const status = document.getElementById('profVideoStatus');
    const delBtn = document.getElementById('btnProfDeleteVideo');
    document.getElementById('profVideoExName').textContent = `${ex.name} (${ex.muscle_group || 'Geral'})`;
    if (ex.has_video) {
      player.src = `/api/exercise-catalog/${encodeURIComponent(key)}/video?t=${Date.now()}`;
      player.classList.remove('hidden');
      delBtn.classList.remove('hidden');
      status.textContent = 'Vídeo cadastrado. Você pode gravar outro para substituir.';
    } else {
      player.removeAttribute('src');
      player.classList.add('hidden');
      delBtn.classList.add('hidden');
      status.textContent = 'Nenhum vídeo cadastrado ainda. Toque abaixo para gravar com a câmera.';
    }
    panel.classList.remove('hidden');
    panel.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }

  async function loadDashboard() {
    const data = await api('/api/professor/dashboard');
    state.data = data;
    document.getElementById('profLoginView').classList.add('hidden');
    document.getElementById('profPortalView').classList.remove('hidden');
    const profName = data.professor?.name || 'Professor';
    document.getElementById('profHeaderName').textContent = profName;
    const initialsEl = document.getElementById('profHeaderInitials');
    if (initialsEl) {
      initialsEl.textContent = profName.trim().split(/\s+/).slice(0, 2).map((w) => w[0] || '').join('').toUpperCase() || 'P';
    }
    document.getElementById('profGymHeader').textContent = data.gymName || 'Academia Oxigênio';
    document.getElementById('profProfileMeta').textContent = `${data.professor?.name || ''} · ${data.professor?.phone || data.professor?.email || ''}`;
    document.getElementById('profCurrentPassWrap').classList.toggle('hidden', !data.professor?.has_portal_password);
    renderStats();
    renderStudents();
    renderTemplates();
    renderExercises();
    renderClasses();
  }

  async function init() {
    try {
      const st = await api('/api/professor/auth/status');
      if (st.gymName) document.getElementById('profLoginGymName').textContent = st.gymName;
      if (st.authenticated) {
        await loadDashboard();
        switchTab('students');
      }
    } catch {}
  }

  document.getElementById('profLoginForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = e.currentTarget.querySelector('button[type="submit"]');
    await withBusyButton(btn, async () => {
      try {
        await api('/api/professor/auth/login', {
          method: 'POST',
          body: JSON.stringify({
            identifier: document.getElementById('profLoginIdentifier').value.trim(),
            secret: document.getElementById('profLoginSecret').value.trim(),
          }),
        });
        await loadDashboard();
        switchTab('students');
      } catch (err) {
        showToast(err.message, true);
      }
    }, 'Entrando...');
  });

  document.getElementById('btnProfLogout')?.addEventListener('click', async () => {
    await api('/api/professor/auth/logout', { method: 'POST' }).catch(() => {});
    window.location.reload();
  });

  document.getElementById('profStudentSearch')?.addEventListener('input', renderStudents);
  document.getElementById('profStudentFilterPills')?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-prof-filter]');
    if (!btn) return;
    state.studentFilter = btn.dataset.profFilter || 'all';
    document.querySelectorAll('#profStudentFilterPills [data-prof-filter]').forEach((b) => {
      const act = b.dataset.profFilter === state.studentFilter;
      b.classList.toggle('btn-primary', act);
      b.classList.toggle('btn-secondary', !act);
    });
    renderStudents();
  });
  document.getElementById('profPendingRequestsList')?.addEventListener('click', async (e) => {
    const openBtn = e.target.closest('[data-open-student]');
    if (openBtn) {
      openStudentDetail(Number(openBtn.dataset.openStudent));
      return;
    }
    const resBtn = e.target.closest('[data-resolve-wr]');
    if (resBtn) {
      await api(`/api/professor/workout-requests/${Number(resBtn.dataset.resolveWr)}/resolve`, { method: 'POST', body: JSON.stringify({}) });
      showToast('Solicitação marcada como atendida!');
      await loadDashboard();
    }
  });
  document.getElementById('profMemberReqBox')?.addEventListener('click', async (e) => {
    const resBtn = e.target.closest('[data-resolve-wr]');
    if (!resBtn || !state.selectedStudent) return;
    await api(`/api/professor/workout-requests/${Number(resBtn.dataset.resolveWr)}/resolve`, { method: 'POST', body: JSON.stringify({}) });
    showToast('Solicitação marcada como atendida!');
    await Promise.all([loadDashboard(), loadMemberOverview(state.selectedStudent.id)]);
  });
  document.getElementById('profCloneSourceMember')?.addEventListener('change', async (e) => {
    const srcId = Number(e.target.value);
    const cw = document.getElementById('profCloneSourceWorkout');
    if (!cw) return;
    if (!srcId) {
      cw.innerHTML = '<option value="">Selecione primeiro o aluno...</option>';
      return;
    }
    const wks = await api(`/api/professor/members/${srcId}/workouts`);
    cw.innerHTML = wks.length
      ? wks.map((w) => `<option value="${w.id}">${esc(w.title)}${w.goal ? ` (${esc(w.goal)})` : ''}</option>`).join('')
      : '<option value="">Sem fichas disponíveis</option>';
  });
  document.getElementById('btnProfCloneWorkout')?.addEventListener('click', async () => {
    if (!state.selectedStudent) return;
    const sourceWorkoutId = Number(document.getElementById('profCloneSourceWorkout')?.value || 0);
    if (!sourceWorkoutId) {
      showToast('Selecione a ficha para clonar.', true);
      return;
    }
    try {
      await api(`/api/professor/members/${state.selectedStudent.id}/workouts/clone`, {
        method: 'POST',
        body: JSON.stringify({ source_workout_id: sourceWorkoutId }),
      });
      await loadMemberWorkouts(state.selectedStudent.id);
      showToast('Ficha clonada com sucesso!');
    } catch (err) {
      showToast(err.message, true);
    }
  });
  document.getElementById('profStudentsList')?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-open-student]');
    if (btn) openStudentDetail(Number(btn.dataset.openStudent));
  });
  document.getElementById('btnProfBackStudents')?.addEventListener('click', () => {
    state.selectedStudent = null;
    document.getElementById('profStudentDetail').classList.add('hidden');
    document.getElementById('profTabStudents').classList.remove('hidden');
  });

  document.getElementById('btnProfNewWorkout')?.addEventListener('click', () => openWorkoutForm(null));
  const applyPackage = async (pkg) => {
    const student = state.selectedStudent;
    if (!student) return;
    try {
      const res = await api(`/api/professor/members/${student.id}/workouts/apply-abc`, {
        method: 'POST',
        body: JSON.stringify({ package: pkg }),
      });
      await loadMemberWorkouts(student.id);
      showToast(res.createdCount ? `Pacote ${pkg} aplicado (${res.createdCount} treino(s) adicionados)!` : `Este aluno já possui todos os treinos ${pkg}.`);
    } catch (err) {
      showToast(err.message, true);
    }
  };
  document.getElementById('btnProfApplyAbc')?.addEventListener('click', () => applyPackage('ABC'));
  document.getElementById('btnProfApplyAbcde')?.addEventListener('click', () => applyPackage('ABCDE'));
  document.getElementById('btnProfCancelWorkout')?.addEventListener('click', () => document.getElementById('profWorkoutForm').classList.add('hidden'));
  document.getElementById('btnProfAddExRow')?.addEventListener('click', () => {
    document.getElementById('pwExercisesList').insertAdjacentHTML('beforeend', buildExerciseRowHtml({}));
  });
  document.getElementById('pwTemplateSelect')?.addEventListener('change', (e) => {
    const tpl = (state.data?.workoutTemplates || []).find((t) => String(t.id) === e.target.value);
    const formEl = document.getElementById('profWorkoutForm');
    if (formEl) formEl.dataset.templateId = tpl?.id ? String(tpl.id) : '';
    if (!tpl) return;
    document.getElementById('pwTitle').value = tpl.title || '';
    document.getElementById('pwGoal').value = tpl.goal || '';
    document.getElementById('pwNotes').value = tpl.notes || '';
    const rows = tpl.exercises?.length ? tpl.exercises : [{}];
    document.getElementById('pwExercisesList').innerHTML = rows.map(buildExerciseRowHtml).join('');
  });

  document.addEventListener('change', (e) => {
    const sel = e.target.closest('.prof-ex-row select[data-ex-key]');
    if (!sel) return;
    const slot = sel.closest('.prof-ex-row')?.querySelector('.prof-ex-media-slot');
    if (slot) slot.innerHTML = buildProfRowPreviewHtml(sel.value);
  });

  document.addEventListener('click', (e) => {
    const previewBtn = e.target.closest('[data-preview-ex-video]');
    if (previewBtn) {
      openProfExercisePreviewModal(previewBtn.dataset.previewExVideo);
      return;
    }
    const rem = e.target.closest('[data-remove-ex-row]');
    if (rem) rem.closest('.prof-ex-row')?.remove();
  });

  document.getElementById('btnProfClosePreviewModal')?.addEventListener('click', closeProfExercisePreviewModal);
  document.getElementById('profExercisePreviewModal')?.addEventListener('click', (e) => {
    if (e.target.id === 'profExercisePreviewModal') closeProfExercisePreviewModal();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !document.getElementById('profExercisePreviewModal')?.classList.contains('hidden')) {
      closeProfExercisePreviewModal();
    }
  });

  document.getElementById('profMemberWorkouts')?.addEventListener('click', async (e) => {
    const editBtn = e.target.closest('[data-edit-workout]');
    if (editBtn) {
      const w = state.memberWorkouts.find((x) => Number(x.id) === Number(editBtn.dataset.editWorkout));
      if (w) openWorkoutForm(w);
      return;
    }
    const delBtn = e.target.closest('[data-delete-workout]');
    if (delBtn && confirm('Excluir esta ficha de treino?')) {
      try {
        await api(`/api/professor/workouts/${Number(delBtn.dataset.deleteWorkout)}`, { method: 'DELETE' });
        showToast('Ficha excluída.');
        await Promise.all([loadMemberWorkouts(state.selectedStudent.id), loadDashboard()]);
      } catch (err) {
        showToast(err.message, true);
      }
    }
  });

  document.getElementById('profWorkoutForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!state.selectedStudent) return;
    const btn = e.currentTarget.querySelector('button[type="submit"]');
    await withBusyButton(btn, async () => {
      try {
        const id = document.getElementById('pwId').value.trim();
        const templateId = Number(document.getElementById('profWorkoutForm')?.dataset.templateId || 0) || null;
        const payload = {
          title: document.getElementById('pwTitle').value.trim(),
          goal: document.getElementById('pwGoal').value.trim() || null,
          notes: document.getElementById('pwNotes').value.trim() || null,
          template_id: templateId,
          exercises: collectExerciseRows('pwExercisesList'),
        };
        if (id) {
          await api(`/api/professor/workouts/${id}`, { method: 'PUT', body: JSON.stringify(payload) });
          showToast('Treino atualizado!');
        } else {
          await api(`/api/professor/members/${state.selectedStudent.id}/workouts`, { method: 'POST', body: JSON.stringify(payload) });
          showToast('Treino salvo para o aluno!');
        }
        document.getElementById('profWorkoutForm').classList.add('hidden');
        await Promise.all([loadMemberWorkouts(state.selectedStudent.id), loadDashboard()]);
      } catch (err) {
        showToast(err.message, true);
      }
    });
  });

  document.getElementById('profAssessmentForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!state.selectedStudent) return;
    const btn = e.currentTarget.querySelector('button[type="submit"]');
    await withBusyButton(btn, async () => {
      try {
        await api(`/api/professor/members/${state.selectedStudent.id}/assessments`, {
          method: 'POST',
          body: JSON.stringify({
            weight_kg: document.getElementById('paWeight').value || null,
            height_cm: document.getElementById('paHeight').value || null,
            body_fat_pct: document.getElementById('paBodyFat').value || null,
            chest_cm: document.getElementById('paChest')?.value || null,
            waist_cm: document.getElementById('paWaist')?.value || null,
            abdomen_cm: document.getElementById('paAbdomen')?.value || null,
            hip_cm: document.getElementById('paHip')?.value || null,
            arm_right_cm: document.getElementById('paArmRight')?.value || null,
            arm_left_cm: document.getElementById('paArmLeft')?.value || null,
            thigh_right_cm: document.getElementById('paThighRight')?.value || null,
            thigh_left_cm: document.getElementById('paThighLeft')?.value || null,
            calf_cm: document.getElementById('paCalf')?.value || null,
            notes: document.getElementById('paNotes').value.trim() || null,
          }),
        });
        e.target.reset();
        showToast('Avaliação registrada!');
        await loadMemberAssessments(state.selectedStudent.id);
      } catch (err) {
        showToast(err.message, true);
      }
    });
  });

  // Modelos
  function openTemplateForm(tpl = null) {
    const form = document.getElementById('profTemplateForm');
    form.classList.remove('hidden');
    document.getElementById('profTplFormTitle').textContent = tpl ? `Editar Modelo: ${tpl.title}` : 'Novo Modelo';
    document.getElementById('ptId').value = tpl ? String(tpl.id) : '';
    document.getElementById('ptTitle').value = tpl?.title || '';
    document.getElementById('ptGoal').value = tpl?.goal || '';
    document.getElementById('ptNotes').value = tpl?.notes || '';
    const rows = tpl?.exercises?.length ? tpl.exercises : [{}];
    document.getElementById('ptExercisesList').innerHTML = rows.map(buildExerciseRowHtml).join('');
  }

  document.getElementById('btnProfNewTemplate')?.addEventListener('click', () => openTemplateForm(null));
  document.getElementById('btnProfCancelTpl')?.addEventListener('click', () => document.getElementById('profTemplateForm').classList.add('hidden'));
  document.getElementById('btnProfAddTplEx')?.addEventListener('click', () => {
    document.getElementById('ptExercisesList').insertAdjacentHTML('beforeend', buildExerciseRowHtml({}));
  });
  document.getElementById('profTemplatesList')?.addEventListener('click', async (e) => {
    const editBtn = e.target.closest('[data-edit-tpl]');
    if (editBtn) {
      const tpl = (state.data?.workoutTemplates || []).find((t) => Number(t.id) === Number(editBtn.dataset.editTpl));
      if (tpl) openTemplateForm(tpl);
      return;
    }
    const delBtn = e.target.closest('[data-delete-tpl]');
    if (delBtn && confirm('Excluir este modelo de treino?')) {
      try {
        await api(`/api/professor/workout-templates/${Number(delBtn.dataset.deleteTpl)}`, { method: 'DELETE' });
        showToast('Modelo excluído.');
        await loadDashboard();
      } catch (err) {
        showToast(err.message, true);
      }
    }
  });
  document.getElementById('profTemplateForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = e.currentTarget.querySelector('button[type="submit"]');
    await withBusyButton(btn, async () => {
      try {
        const id = document.getElementById('ptId').value.trim();
        const payload = {
          title: document.getElementById('ptTitle').value.trim(),
          goal: document.getElementById('ptGoal').value.trim() || null,
          notes: document.getElementById('ptNotes').value.trim() || null,
          exercises: collectExerciseRows('ptExercisesList'),
        };
        if (id) {
          const updated = await api(`/api/professor/workout-templates/${id}`, { method: 'PUT', body: JSON.stringify(payload) });
          const synced = Number(updated?.syncedWorkoutsCount || 0);
          showToast(synced > 0 ? `Modelo atualizado e aplicado em ${synced} treino(s) de alunos!` : 'Modelo atualizado!');
        } else {
          await api('/api/professor/workout-templates', { method: 'POST', body: JSON.stringify(payload) });
          showToast('Modelo criado!');
        }
        document.getElementById('profTemplateForm').classList.add('hidden');
        await loadDashboard();
      } catch (err) {
        showToast(err.message, true);
      }
    });
  });

  // Exercícios & Vídeos
  document.getElementById('profExSearch')?.addEventListener('input', renderExercises);
  document.getElementById('profExOnlyNoVideo')?.addEventListener('change', renderExercises);
  document.getElementById('btnProfNewExercise')?.addEventListener('click', () => {
    document.getElementById('profExerciseForm').classList.remove('hidden');
    document.getElementById('profExFormTitle').textContent = 'Novo Exercício';
    document.getElementById('peKey').value = '';
    document.getElementById('peName').value = '';
    document.getElementById('peMuscle').value = '';
    document.getElementById('peUsesEq').checked = true;
    document.getElementById('peEquipment').value = '';
    document.getElementById('peEqWrap').classList.remove('hidden');
    document.getElementById('peTips').value = '';
  });
  document.getElementById('peUsesEq')?.addEventListener('change', (e) => {
    document.getElementById('peEqWrap')?.classList.toggle('hidden', !e.target.checked);
  });
  document.getElementById('btnProfCancelEx')?.addEventListener('click', () => document.getElementById('profExerciseForm').classList.add('hidden'));
  document.getElementById('profExerciseForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = e.currentTarget.querySelector('button[type="submit"]');
    await withBusyButton(btn, async () => {
      try {
        const key = document.getElementById('peKey').value.trim();
        const usesEq = Boolean(document.getElementById('peUsesEq')?.checked);
        const payload = {
          name: document.getElementById('peName').value.trim(),
          muscle_group: document.getElementById('peMuscle').value.trim(),
          uses_equipment: usesEq,
          equipment: usesEq ? document.getElementById('peEquipment').value.trim() : 'Peso corporal',
          tips: document.getElementById('peTips').value.trim() || null,
        };
        if (key) {
          await api(`/api/professor/exercise-catalog/${encodeURIComponent(key)}`, { method: 'PUT', body: JSON.stringify(payload) });
          showToast('Exercício atualizado!');
        } else {
          await api('/api/professor/exercise-catalog', { method: 'POST', body: JSON.stringify(payload) });
          showToast('Exercício adicionado ao catálogo!');
        }
        document.getElementById('profExerciseForm').classList.add('hidden');
        await loadDashboard();
      } catch (err) {
        showToast(err.message, true);
      }
    });
  });

  document.getElementById('profExercisesGrid')?.addEventListener('click', (e) => {
    const vidBtn = e.target.closest('[data-ex-video]');
    if (vidBtn) {
      openVideoPanel(vidBtn.dataset.exVideo);
      return;
    }
    const editBtn = e.target.closest('[data-edit-ex]');
    if (editBtn) {
      const ex = (state.data?.exerciseCatalog || []).find((x) => x.key === editBtn.dataset.editEx);
      if (!ex) return;
      document.getElementById('profExerciseForm').classList.remove('hidden');
      document.getElementById('profExFormTitle').textContent = `Editar: ${ex.name}`;
      document.getElementById('peKey').value = ex.key;
      document.getElementById('peName').value = ex.name || '';
      document.getElementById('peMuscle').value = ex.muscle_group || '';
      const usesEq = Number(ex.uses_equipment ?? 1) === 1;
      document.getElementById('peUsesEq').checked = usesEq;
      document.getElementById('peEquipment').value = ex.equipment || '';
      document.getElementById('peEqWrap').classList.toggle('hidden', !usesEq);
      document.getElementById('peTips').value = ex.tips || '';
    }
  });

  document.getElementById('btnProfCloseVideo')?.addEventListener('click', () => {
    document.getElementById('profVideoPanel').classList.add('hidden');
    document.getElementById('profVideoPlayer').pause();
  });
  document.getElementById('btnProfRecordVideo')?.addEventListener('click', () => {
    document.getElementById('profVideoFileInput').click();
  });
  document.getElementById('profVideoFileInput')?.addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file || !state.videoExerciseKey) return;
    if (file.size > 30 * 1024 * 1024) {
      showToast('O vídeo deve ter no máximo 30 MB.', true);
      e.target.value = '';
      return;
    }
    const status = document.getElementById('profVideoStatus');
    status.textContent = 'Enviando vídeo... 0%';
    try {
      await new Promise((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        xhr.open('PUT', `/api/professor/exercise-catalog/${encodeURIComponent(state.videoExerciseKey)}/video`);
        xhr.withCredentials = true;
        xhr.setRequestHeader('Content-Type', 'application/octet-stream');
        xhr.upload.onprogress = (ev) => {
          if (ev.lengthComputable) {
            const pct = Math.min(99, Math.round((ev.loaded / ev.total) * 100));
            status.textContent = `Enviando vídeo... ${pct}%`;
          }
        };
        xhr.onload = () => {
          if (xhr.status >= 200 && xhr.status < 300) {
            resolve();
          } else {
            let errMsg = `Erro (${xhr.status})`;
            try { errMsg = JSON.parse(xhr.responseText)?.error || errMsg; } catch {}
            reject(new Error(errMsg));
          }
        };
        xhr.onerror = () => reject(new Error('Falha de conexão ao enviar vídeo.'));
        xhr.send(file);
      });
      showToast('Vídeo salvo com sucesso!');
      await loadDashboard();
      openVideoPanel(state.videoExerciseKey);
    } catch (err) {
      status.textContent = err.message;
      showToast(err.message, true);
    } finally {
      e.target.value = '';
    }
  });
  document.getElementById('btnProfDeleteVideo')?.addEventListener('click', async () => {
    if (!state.videoExerciseKey || !confirm('Remover o vídeo deste exercício?')) return;
    try {
      await api(`/api/professor/exercise-catalog/${encodeURIComponent(state.videoExerciseKey)}/video`, { method: 'DELETE' });
      showToast('Vídeo removido.');
      await loadDashboard();
      openVideoPanel(state.videoExerciseKey);
    } catch (err) {
      showToast(err.message, true);
    }
  });

  // Turmas
  document.getElementById('profClassesGrid')?.addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-prof-class]');
    if (!btn) return;
    try {
      const data = await api(`/api/professor/classes/${Number(btn.dataset.profClass)}/members`);
      document.getElementById('profClassRosterTitle').textContent = `${data.class.name} (${data.class.schedule})`;
      document.getElementById('profClassRosterList').innerHTML = (data.members || []).length
        ? data.members.map((m) => `<li><strong>${esc(m.name)}</strong> · ${esc(statusLabel(m.status))}${m.phone ? ` · ${esc(m.phone)}` : ''}</li>`).join('')
        : '<li class="muted">Nenhum aluno matriculado nesta turma.</li>';
      document.getElementById('profClassRosterBox').classList.remove('hidden');
      document.getElementById('profClassRosterBox').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    } catch (err) {
      showToast(err.message, true);
    }
  });
  document.getElementById('btnProfCloseRoster')?.addEventListener('click', () => {
    document.getElementById('profClassRosterBox').classList.add('hidden');
  });

  // Senha pessoal
  document.getElementById('profPasswordForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = e.currentTarget.querySelector('button[type="submit"]');
    await withBusyButton(btn, async () => {
      try {
        await api('/api/professor/me/password', {
          method: 'PUT',
          body: JSON.stringify({
            current_password: document.getElementById('profCurrentPass').value,
            new_password: document.getElementById('profNewPass').value,
          }),
        });
        e.target.reset();
        showToast('Senha atualizada!');
        await loadDashboard();
      } catch (err) {
        showToast(err.message, true);
      }
    });
  });

  function syncOfflineBanner() {
    document.getElementById('profOfflineBanner')?.classList.toggle('hidden', navigator.onLine !== false);
  }
  window.addEventListener('online', syncOfflineBanner);
  window.addEventListener('offline', syncOfflineBanner);
  syncOfflineBanner();
  function urlBase64ToUint8Array(base64String) {
    const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
    const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
    const rawData = atob(base64);
    const outputArray = new Uint8Array(rawData.length);
    for (let i = 0; i < rawData.length; i += 1) outputArray[i] = rawData.charCodeAt(i);
    return outputArray;
  }

  async function setupProfPushButton() {
    const btn = document.getElementById('btnProfEnablePush');
    if (!btn || !('serviceWorker' in navigator)) return;
    const isIos = /iphone|ipad|ipod/i.test(navigator.userAgent || '');
    const isStandalone = window.matchMedia?.('(display-mode: standalone)').matches || window.navigator.standalone === true;
    if (!('PushManager' in window) || !('Notification' in window)) {
      if (isIos && !isStandalone) {
        btn.classList.remove('hidden');
        btn.addEventListener('click', () => showToast('No iPhone, toque em Compartilhar → "Adicionar à Tela de Início" e abra pelo app para ativar notificações.'));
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
      try {
        if (isIos && !isStandalone) {
          showToast('No iPhone, toque em Compartilhar → "Adicionar à Tela de Início" e abra pelo ícone instalado.');
          return;
        }
        const permission = await Notification.requestPermission();
        if (permission !== 'granted') {
          showToast('Permissão de notificações não concedida.', true);
          return;
        }
        const reg = await navigator.serviceWorker.ready;
        const existing = await reg.pushManager.getSubscription();
        const sub = existing || await reg.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: urlBase64ToUint8Array((await api('/api/public/push-vapid-key')).publicKey),
        });
        await api('/api/professor/push-subscribe', {
          method: 'POST',
          body: JSON.stringify({ subscription: sub.toJSON() }),
        });
        await syncLabel();
        showToast('Notificações ativadas!');
      } catch (err) {
        showToast(err.message || 'Erro ao ativar notificações.', true);
      }
    });
  }

  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('/sw.js', { updateViaCache: 'none' }).catch(() => {});
    setupProfPushButton();
  }

  init();
})();
