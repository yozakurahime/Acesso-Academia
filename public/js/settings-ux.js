// --- Multi-leitor, RBAC, Auditoria & Backup ---
document.getElementById('btnSyncAllReaders')?.addEventListener('click', async (e) => {
  await withLoading(e.currentTarget, async () => {
    try {
      const res = await api('/api/devices/readers/sync-all', { method: 'POST' });
      if (res.queuedForEdge) {
        showToast('Sincronização enviada para o agente local (Edge)! Os avisos antigos foram limpos.');
        await loadMembers().catch(() => {});
      } else {
        showToast(`Sincronização concluída: ${res.totalSynced ?? 0} face(s), ${res.totalErrors ?? 0} erro(s).`, (res.totalErrors ?? 0) > 0);
      }
    } catch (err) {
      showToast(err.message, true);
    }
  });
});

document.getElementById('btnSyncReaderClocks')?.addEventListener('click', async (e) => {
  await withLoading(e.currentTarget, async () => {
    try {
      const res = await api('/api/devices/readers/sync-clocks', { method: 'POST' });
      const okCount = (res.results || []).filter((r) => r.ok).length;
      const errCount = (res.results || []).filter((r) => !r.ok).length;
      showToast(
        errCount > 0
          ? `Relógios: ${okCount} sincronizado(s), ${errCount} falha(s).`
          : `Relógios sincronizados em ${okCount} leitor(es)!`,
        errCount > 0,
      );
    } catch (err) {
      showToast(err.message, true);
    }
  });
});

document.getElementById('btnSaveTurnstileNotices')?.addEventListener('click', async (e) => {
  await withLoading(e.currentTarget, async () => {
    try {
      await api('/api/settings', {
        method: 'PUT',
        body: JSON.stringify({
          turnstile_notices: document.getElementById('sTurnstileNotices')?.value || '',
        }),
      });
      showToast('Avisos da catraca salvos!');
      await loadSettings();
    } catch (err) {
      showToast(err.message, true);
    }
  });
});

let rbacUsers = [];

async function loadRbacUsers() {
  const body = document.getElementById('rbacUsersBody');
  if (!body) return;
  const users = await api('/api/auth/users');
  rbacUsers = users;
  fillAuditActorFilter();
  const me = String(authUiState.username || '').toLowerCase();
  body.innerHTML = users.length
    ? users.map((u) => {
        const isMe = String(u.username).toLowerCase() === me;
        return `<tr>
        <td><strong>${escapeHtml(u.display_name || u.username)}</strong>${isMe ? ' <span class="muted">(você)</span>' : ''}</td>
        <td>${escapeHtml(u.username)}</td>
        <td>${escapeHtml(ROLE_LABELS_PT[u.role] || u.role)}</td>
        <td><span class="badge ${u.active ? 'badge-active' : 'badge-blocked'}">${u.active ? 'Ativo' : 'Inativo'}</span></td>
        <td class="inline-actions">${isMe ? '' : `
          <button type="button" class="btn btn-secondary btn-sm" data-password-rbac-user="${u.id}">Nova senha</button>
          <button type="button" class="btn btn-secondary btn-sm" data-toggle-rbac-user="${u.id}" data-next-active="${u.active ? 0 : 1}">${u.active ? 'Desativar' : 'Ativar'}</button>
          <button type="button" class="btn btn-danger btn-sm" data-del-rbac-user="${u.id}">Excluir</button>`}
        </td>
      </tr>`;
      }).join('')
    : '<tr><td colspan="5" class="empty-cell">Nenhuma conta individual ainda. Crie a primeira acima.</td></tr>';
}

document.getElementById('rbacUserForm')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  await withLoading(e.currentTarget, async () => {
    try {
      await api('/api/auth/users', {
        method: 'POST',
        body: JSON.stringify({
          display_name: document.getElementById('rbacDisplayName').value.trim(),
          username: document.getElementById('rbacUsername').value.trim(),
          password: document.getElementById('rbacPassword').value,
          role: document.getElementById('rbacRole').value,
        }),
      });
      e.target.reset();
      showToast('Conta criada.');
      await loadRbacUsers();
    } catch (err) {
      showToast(err.message, true);
    }
  });
});

document.getElementById('rbacUsersBody')?.addEventListener('click', async (e) => {
  const passwordBtn = e.target.closest('[data-password-rbac-user]');
  if (passwordBtn) {
    const user = rbacUsers.find((u) => u.id === Number(passwordBtn.dataset.passwordRbacUser));
    if (user) openPasswordModal({ id: user.id, name: user.display_name || user.username });
    return;
  }
  const toggleBtn = e.target.closest('[data-toggle-rbac-user]');
  if (toggleBtn) {
    await withLoading(toggleBtn, async () => {
      try {
        await api(`/api/auth/users/${toggleBtn.dataset.toggleRbacUser}`, {
          method: 'PUT',
          body: JSON.stringify({ active: Number(toggleBtn.dataset.nextActive) }),
        });
        showToast('Conta atualizada.');
        await loadRbacUsers();
      } catch (err) {
        showToast(err.message, true);
      }
    });
    return;
  }
  const delBtn = e.target.closest('[data-del-rbac-user]');
  if (delBtn && window.confirm('Excluir esta conta?')) {
    await withLoading(delBtn, async () => {
      try {
        await api(`/api/auth/users/${delBtn.dataset.delRbacUser}`, { method: 'DELETE' });
        showToast('Conta excluída.');
        await loadRbacUsers();
      } catch (err) {
        showToast(err.message, true);
      }
    });
  }
});

let auditActiveCategory = '';
let auditSearchQuery = '';
let auditSearchTimer = null;
let auditActor = '';

const AUDIT_ACTION_LABELS = {
  'payment.create': 'Recebeu mensalidade',
  'payment.delete': 'Excluiu pagamento',
  'debt.pay': 'Recebeu débito',
  'debt.cancel': 'Cancelou débito',
  'receipt.approve': 'Aprovou comprovante',
  'online_charge.create': 'Gerou cobrança online',
  'point_order.create': 'Enviou à maquininha',
  'point_order.cancel': 'Cancelou cobrança da maquininha',
  'subscription.create': 'Criou assinatura',
  'subscription.cancel': 'Cancelou assinatura',
  'sale.create': 'Vendeu produto',
  'day_pass.create': 'Recebeu diária',
  'day_pass.point_order': 'Enviou diária à maquininha',
  'membership_charge.create': 'Lançou mensalidade',
  'membership_charge.delete': 'Excluiu mensalidade em aberto',
  'cash.open': 'Abriu o caixa',
  'cash.close': 'Fechou o caixa',
  'cash.supply': 'Suprimento de caixa',
  'cash.withdraw': 'Sangria de caixa',
  'member.create': 'Cadastrou aluno',
  'member.update': 'Alterou cadastro',
  'member.discount': 'Mudou desconto fixo',
  'member.cancel': 'Cancelou matrícula',
  'enrollment.cancel': 'Cancelou matrícula',
  'member.delete': 'Excluiu aluno',
  'member.status': 'Mudou situação do aluno',
  'member.plan_enrollment': 'Alterou plano ou vencimento',
  'member.access_role.update': 'Mudou tipo de acesso',
  'member.freeze': 'Trancou matrícula',
  'member.unfreeze': 'Destrancou matrícula',
  'access.manual_release': 'Liberou a catraca',
  'access.manual_exit': 'Registrou saída manual',
  'turnstile.manual_release': 'Liberou a catraca',
  'user.create': 'Criou conta',
  'user.update': 'Alterou conta',
  'user.delete': 'Excluiu conta',
  'auth.login': 'Entrou',
  'auth.login_failed': 'Senha incorreta',
  'auth.switch_operator': 'Trocou de operador',
  'auth.password_change': 'Trocou a própria senha',
  'auth.setup': 'Alterou o login do sistema',
  'settings.update': 'Alterou configurações',
};
const AUDIT_ENTITY_LABELS = {
  auth: '', settings: '', cash_session: 'Caixa', member: 'Aluno', payment: 'Pagamento', member_debt: 'Débito',
  membership_charge: 'Mensalidade', sale: 'Venda', point_order: 'Maquininha', gateway_charge: 'Cobrança',
  subscription: 'Assinatura', app_user: 'Conta', turnstile: 'Catraca', reader: 'Leitor',
};
const AUDIT_STATUS_LABELS = { active: 'Ativo', blocked: 'Bloqueado', pending: 'Pendente' };

function parseAuditDetails(raw) {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : { text: String(parsed) };
  } catch {
    return { text: String(raw) };
  }
}

function describeAuditDetails(d) {
  const parts = [];
  const money = (key, label) => { if (d[key] != null) parts.push(`${label}${fmtMoney(d[key])}`); };
  money('amount_cents', '');
  if (d.method) parts.push(methodName(d.method));
  if (d.quantity > 1) parts.push(`${d.quantity} unidades`);
  money('discount_cents', 'Desconto de ');
  money('debt_cents', 'Ficou devendo ');
  if (d.to_percent != null) parts.push(`De ${d.from_percent}% para ${d.to_percent}%`);
  money('opening_cents', 'Saldo inicial ');
  money('expected_cents', 'Esperado ');
  money('closing_cents', 'Conferido ');
  if (d.difference_cents) money('difference_cents', 'Diferença ');
  if (d.status) parts.push(AUDIT_STATUS_LABELS[d.status] || d.status);
  if (d.ends_on) parts.push(`Vence em ${String(d.ends_on).split('-').reverse().join('/')}`);
  if (d.role) parts.push(ROLE_LABELS_PT[d.role] || d.role);
  if (d.active === 0) parts.push('Desativada');
  if (d.password_reset) parts.push('Nova senha');
  if (d.reason) parts.push(`Motivo: ${d.reason}`);
  if (d.description) parts.push(d.description);
  if (d.text) parts.push(d.text);
  return parts;
}

function fillAuditActorFilter() {
  const select = document.getElementById('auditActorFilter');
  if (!select) return;
  const people = new Map();
  for (const op of authUiState.operators || []) people.set(op.username.toLowerCase(), op.displayName || op.username);
  for (const u of rbacUsers) people.set(u.username.toLowerCase(), u.display_name || u.username);
  select.innerHTML = '<option value="">Todos os funcionários</option>' + [...people]
    .map(([username, name]) => `<option value="${escapeHtml(username)}">${escapeHtml(name)}</option>`)
    .join('');
  select.value = people.has(auditActor) ? auditActor : '';
}

document.getElementById('auditActorFilter')?.addEventListener('change', (e) => {
  auditActor = e.target.value;
  loadAuditLogs().catch((err) => showToast(err.message, true));
});

function renderHardwareHealthTable(report) {
  const body = document.getElementById('hardwareHealthBody');
  const meta = document.getElementById('hardwareHealthMeta');
  if (!body) return;
  const dbInfo = report?.db || report?.cloudDb || null;
  const dbLabel = dbInfo
    ? `Banco: ${dbInfo.driver || 'sqlite'}${dbInfo.isWal ? ' (WAL)' : ''}`
    : '';
  const checkedLabel = report?.checkedAt ? ` · Verificado em ${fmtDateTime(report.checkedAt)}` : '';
  if (meta) {
    meta.textContent = `Status ao vivo das catracas e leitores.${dbLabel ? ` ${dbLabel}` : ''}${checkedLabel}`;
  }

  const rows = [];
  for (const t of report?.turnstiles || []) {
    const statusBadge = t.connected
      ? '<span class="badge badge-active">Online</span>'
      : '<span class="badge badge-blocked">Offline</span>';
    const queueParts = [];
    if (Number(t.queueDepth || 0) > 0) queueParts.push(`Fila: ${t.queueDepth}`);
    if (Number(t.queuedReleasesCount || 0) > 0) queueParts.push(`Enfileirados: ${t.queuedReleasesCount}`);
    queueParts.push(`Reconexões: ${Number(t.reconnectCount || 0)}`);
    if (t.lastDisconnectReason) {
      const when = t.lastDisconnectAt ? fmtDateTime(t.lastDisconnectAt) : '';
      queueParts.push(`Última queda: ${t.lastDisconnectReason}${when ? ` (${when})` : ''}`);
    }
    rows.push(`<tr>
      <td><strong>${escapeHtml(t.name || 'Catraca')}</strong></td>
      <td>${escapeHtml(`${t.ip}:${t.port}`)}</td>
      <td>${escapeHtml(t.protocol || t.driver || 'toletus')}</td>
      <td>${statusBadge}</td>
      <td>${t.latencyMs != null ? `${t.latencyMs} ms` : '—'}</td>
      <td>${escapeHtml(queueParts.join(' · '))}</td>
      <td>${escapeHtml(t.error || (t.offlineSince ? `Offline desde ${fmtDateTime(t.offlineSince)}` : 'OK'))}</td>
    </tr>`);
  }
  for (const r of report?.readers || []) {
    const statusBadge = r.connected
      ? '<span class="badge badge-active">Online</span>'
      : '<span class="badge badge-blocked">Offline</span>';
    rows.push(`<tr>
      <td><strong>${escapeHtml(r.name || 'Leitor Facial')}</strong></td>
      <td>${escapeHtml(`${r.ip}:${r.port}`)}</td>
      <td>controlid</td>
      <td>${statusBadge}</td>
      <td>${r.latencyMs != null ? `${r.latencyMs} ms` : '—'}</td>
      <td>—</td>
      <td>${escapeHtml(r.error || (r.offlineSince ? `Offline desde ${fmtDateTime(r.offlineSince)}` : 'OK'))}</td>
    </tr>`);
  }
  body.innerHTML = rows.length
    ? rows.join('')
    : '<tr><td colspan="7" class="empty-cell">Nenhum dado de hardware recebido ainda (verifique se o servidor local está ativo).</td></tr>';
}

window.renderHardwareHealthTable = renderHardwareHealthTable;

async function loadHardwareHealth() {
  const report = await api('/api/hardware/health');
  renderHardwareHealthTable(report);
  if (typeof renderHardwareAlertBanner === 'function') {
    renderHardwareAlertBanner(report);
  }
}

document.getElementById('btnRefreshHardwareHealth')?.addEventListener('click', (e) => {
  withLoading(e.currentTarget, () => loadHardwareHealth().catch((err) => showToast(err.message, true)));
});

async function loadAuditLogs() {
  const body = document.getElementById('auditLogsBody');
  if (!body) return;
  const params = new URLSearchParams({ limit: '80' });
  if (auditActiveCategory) params.set('category', auditActiveCategory);
  if (auditActor) params.set('actor_user', auditActor);
  if (auditSearchQuery) params.set('search', auditSearchQuery);
  const rows = await api(`/api/audit-logs?${params.toString()}`);
  body.innerHTML = rows.length
    ? rows.map((r) => {
        const d = parseAuditDetails(r.details);
        const target = d.member_name || d.name || d.customer_name || d.product || d.display_name || d.username
          || [AUDIT_ENTITY_LABELS[r.entity] ?? r.entity, r.entity_id].filter(Boolean).join(' #') || '—';
        const known = AUDIT_ACTION_LABELS[r.action];
        const parts = describeAuditDetails(d);
        const summary = parts.length ? parts : [known ? '—' : r.details || '—'];
        return `<tr>
        <td>${escapeHtml(fmtDateTime(r.created_at))}</td>
        <td>${escapeHtml(r.actor_name || r.actor_user || 'sistema')}</td>
        <td>${escapeHtml(known || r.action)}</td>
        <td>${escapeHtml(target)}</td>
        <td>${summary.map(escapeHtml).join('<br>')}</td>
      </tr>`;
      }).join('')
    : '<tr><td colspan="5" class="empty-cell">Nenhum registro de auditoria.</td></tr>';
}

document.getElementById('btnRefreshAudit')?.addEventListener('click', (e) => {
  withLoading(e.currentTarget, () => loadAuditLogs().catch((err) => showToast(err.message, true)));
});

document.getElementById('auditFilterPills')?.addEventListener('click', (e) => {
  const btn = e.target.closest('button[data-audit-category]');
  if (!btn) return;
  auditActiveCategory = btn.dataset.auditCategory || '';
  document.querySelectorAll('#auditFilterPills button[data-audit-category]').forEach((b) => {
    const isActive = (b.dataset.auditCategory || '') === auditActiveCategory;
    b.classList.toggle('btn-primary', isActive);
    b.classList.toggle('btn-secondary', !isActive);
  });
  loadAuditLogs().catch((err) => showToast(err.message, true));
});

document.getElementById('auditSearchInput')?.addEventListener('input', (e) => {
  auditSearchQuery = String(e.target.value || '').trim();
  clearTimeout(auditSearchTimer);
  auditSearchTimer = setTimeout(() => {
    loadAuditLogs().catch(() => {});
  }, 180);
});

async function loadBackups() {
  const list = document.getElementById('backupsList');
  if (!list) return;
  const files = await api('/api/backups');
  list.innerHTML = files.length
    ? files.map((f) => {
        const name = typeof f === 'string' ? f : f.filename;
        const sizeKb = typeof f === 'object' && f.size ? ` (${Math.round(f.size / 1024)} KB)` : '';
        return `<li style="display:flex;justify-content:space-between;align-items:center;gap:8px;">
          <span>${escapeHtml(name)}${escapeHtml(sizeKb)}</span>
          <a class="btn btn-secondary btn-sm" href="/api/backups/${encodeURIComponent(name)}" download>Baixar</a>
        </li>`;
      }).join('')
    : '<li class="muted">Nenhum backup disponível.</li>';
}

document.getElementById('btnCreateBackup')?.addEventListener('click', async (e) => {
  await withLoading(e.currentTarget, async () => {
    try {
      const res = await api('/api/backups', { method: 'POST' });
      const driveNote = res.gdrive?.ok
        ? ' e enviado ao Google Drive!'
        : (res.gdrive?.error ? ` (aviso Drive: ${res.gdrive.error})` : '');
      showToast(`Backup gerado: ${res.filename || 'OK'}${driveNote}`, Boolean(res.gdrive?.error));
      await Promise.all([loadBackups(), loadSettings()]);
    } catch (err) {
      showToast(err.message, true);
    }
  });
});

function toggleGdriveModeFields() {
  const mode = document.getElementById('gdriveMode')?.value || 'api';
  const isLocal = mode === 'local';
  document.getElementById('gdriveLocalDirWrap')?.classList.toggle('hidden', !isLocal);
  document.getElementById('gdriveApiFields')?.classList.toggle('hidden', isLocal);
  document.getElementById('btnGdriveConnect')?.classList.toggle('hidden', isLocal);
}

document.getElementById('gdriveMode')?.addEventListener('change', toggleGdriveModeFields);

async function saveGdriveSettingsFromForm() {
  const payload = {
    backup_gdrive_enabled: document.getElementById('gdriveEnabled')?.checked ? 'true' : 'false',
    backup_gdrive_mode: document.getElementById('gdriveMode')?.value || 'api',
    backup_gdrive_local_dir: document.getElementById('gdriveLocalDir')?.value.trim() || '',
    backup_gdrive_folder_id: document.getElementById('gdriveFolderId')?.value.trim() || '',
    backup_gdrive_client_id: document.getElementById('gdriveClientId')?.value.trim() || '',
  };
  const secret = document.getElementById('gdriveClientSecret')?.value.trim();
  if (secret) payload.backup_gdrive_client_secret = secret;
  const refresh = document.getElementById('gdriveRefreshToken')?.value.trim();
  if (refresh) payload.backup_gdrive_refresh_token = refresh;
  const sa = document.getElementById('gdriveServiceAccount')?.value.trim();
  if (sa) payload.backup_gdrive_service_account_json = sa;
  await api('/api/settings', { method: 'PUT', body: JSON.stringify(payload) });
}

document.getElementById('gdriveBackupForm')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  await withLoading(e.currentTarget, async () => {
    try {
      await saveGdriveSettingsFromForm();
      showToast('Configuração do Google Drive salva.');
      await loadSettings();
    } catch (err) {
      showToast(err.message, true);
    }
  });
});

document.getElementById('btnGdriveConnect')?.addEventListener('click', async (e) => {
  await withLoading(e.currentTarget, async () => {
    try {
      await saveGdriveSettingsFromForm();
      const { url } = await api('/api/backups/gdrive/auth-url');
      window.location.href = url;
    } catch (err) {
      showToast(err.message, true);
    }
  });
});

document.getElementById('btnGdriveSyncNow')?.addEventListener('click', async (e) => {
  await withLoading(e.currentTarget, async () => {
    try {
      await saveGdriveSettingsFromForm();
      const res = await api('/api/backups/gdrive/sync', { method: 'POST' });
      showToast(`Backup enviado para o Google Drive: ${res.gdrive?.filename || 'OK'}`);
      await Promise.all([loadBackups(), loadSettings()]);
    } catch (err) {
      showToast(err.message, true);
    }
  });
});


// ===== SETTINGS WORKSPACE UX/UI =====
let activeSettingsCategory = 'general';
let lastFocusedWaTemplate = null;

let activeSettingsSubIndex = 0;

function getCategorySubCards(category) {
  return [...document.querySelectorAll(`#settingsContent .settings-card[data-settings-cat="${category}"]`)].filter(
    (card) => !card.classList.contains('hidden') && !card.classList.contains('role-hidden'),
  );
}

function renderSettingsSubNav(category, subIndex = 0) {
  const subNav = document.getElementById('settingsSubNav');
  const cards = getCategorySubCards(category);
  document.querySelectorAll('#settingsContent .settings-card').forEach((card) => {
    card.classList.remove('settings-sub-hidden');
  });
  if (!subNav || cards.length <= 1) {
    if (subNav) {
      subNav.classList.add('hidden');
      subNav.innerHTML = '';
    }
    activeSettingsSubIndex = 0;
    return;
  }
  const safeIdx = Math.max(0, Math.min(subIndex, cards.length - 1));
  activeSettingsSubIndex = safeIdx;
  subNav.classList.remove('hidden');
  subNav.innerHTML = cards
    .map((card, idx) => {
      const title = card.querySelector('h3')?.textContent?.trim() || `Seção ${idx + 1}`;
      return `<button type="button" class="settings-subnav-btn ${idx === safeIdx ? 'active' : ''}" role="tab" aria-selected="${idx === safeIdx ? 'true' : 'false'}" data-settings-sub="${idx}">${escapeHtml(title)}</button>`;
    })
    .join('');
  cards.forEach((card, idx) => {
    card.classList.toggle('settings-sub-hidden', idx !== safeIdx);
  });
}

function activateSettingsCategory(category = 'general', subIndex = 0) {
  const navBtns = [...document.querySelectorAll('#settingsNav .settings-nav-btn')];
  if (navBtns.find((btn) => btn.dataset.settingsCat === category)?.classList.contains('role-hidden')) {
    category = navBtns.find((btn) => !btn.classList.contains('role-hidden'))?.dataset.settingsCat || category;
    subIndex = 0;
  }
  activeSettingsCategory = category;
  const searchInput = document.getElementById('settingsSearchInput');
  if (searchInput && searchInput.value) {
    searchInput.value = '';
    document.getElementById('btnClearSettingsSearch')?.classList.add('hidden');
  }
  document.getElementById('settingsSearchEmpty')?.classList.add('hidden');

  document.querySelectorAll('#settingsNav .settings-nav-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.settingsCat === category);
  });
  document.querySelectorAll('#settingsContent [data-settings-cat]').forEach((el) => {
    el.classList.toggle('settings-cat-hidden', el.dataset.settingsCat !== category);
  });
  renderSettingsSubNav(category, subIndex);
  if (category === 'devices') {
    loadOnce(loadDevices).catch(() => {});
    loadHardwareHealth().catch(() => {});
    if (typeof loadTurnstileThemes === 'function') loadTurnstileThemes().catch(() => {});
  } else if (category === 'structure') Promise.all([loadOnce(loadGymStructure), loadOnce(loadPlans)]).catch(() => {});
  else if (category === 'whatsapp') loadWhatsappStatus().catch(() => {});
  else if (category === 'system') {
    Promise.all([loadRbacUsers().catch(() => {}), loadAuditLogs().catch(() => {}), loadBackups().catch(() => {}), loadUpdateAccess().catch(() => {})]).catch(() => {});
  }
}

function getSettingsSearchHaystack(el) {
  if (!el.dataset.searchCache) {
    el.dataset.searchCache = `${el.dataset.settingsKeywords || ''} ${el.textContent || ''}`.toLowerCase();
  }
  return el.dataset.searchCache;
}

function filterSettingsContent(rawQuery) {
  const query = String(rawQuery || '').trim().toLowerCase();
  const clearBtn = document.getElementById('btnClearSettingsSearch');
  const emptyEl = document.getElementById('settingsSearchEmpty');
  if (clearBtn) clearBtn.classList.toggle('hidden', !query);

  if (!query) {
    activateSettingsCategory(activeSettingsCategory, activeSettingsSubIndex);
    return;
  }

  document.getElementById('settingsSubNav')?.classList.add('hidden');
  document.querySelectorAll('#settingsContent .settings-card').forEach((card) => {
    card.classList.remove('settings-sub-hidden');
  });

  document.querySelectorAll('#settingsNav .settings-nav-btn').forEach((btn) => {
    btn.classList.remove('active');
  });

  let visibleCards = 0;
  document.querySelectorAll('#settingsContent > [data-settings-cat]').forEach((block) => {
    if (block.classList.contains('hidden') || block.classList.contains('role-hidden')) {
      block.classList.add('settings-cat-hidden');
      return;
    }
    const nestedCards = block.querySelectorAll('.settings-card');
    if (nestedCards.length > 0) {
      let anyNestedVisible = false;
      nestedCards.forEach((card) => {
        if (card.classList.contains('hidden') || card.classList.contains('role-hidden')) {
          card.classList.add('settings-cat-hidden');
          return;
        }
        const hay = getSettingsSearchHaystack(card);
        const match = hay.includes(query);
        card.classList.toggle('settings-cat-hidden', !match);
        if (match) {
          anyNestedVisible = true;
          visibleCards += 1;
        }
      });
      block.classList.toggle('settings-cat-hidden', !anyNestedVisible);
      return;
    }

    const hay = getSettingsSearchHaystack(block);
    const match = hay.includes(query);
    block.classList.toggle('settings-cat-hidden', !match);
    if (match) visibleCards += 1;
  });

  if (emptyEl) emptyEl.classList.toggle('hidden', visibleCards > 0);
}

document.getElementById('settingsNav')?.addEventListener('click', (e) => {
  const btn = e.target.closest('.settings-nav-btn[data-settings-cat]');
  if (!btn) return;
  activateSettingsCategory(btn.dataset.settingsCat, 0);
});

document.getElementById('settingsSubNav')?.addEventListener('click', (e) => {
  const btn = e.target.closest('.settings-subnav-btn[data-settings-sub]');
  if (!btn) return;
  const idx = Number(btn.dataset.settingsSub) || 0;
  activateSettingsCategory(activeSettingsCategory, idx);
});

let settingsSearchTimer = null;
document.getElementById('settingsSearchInput')?.addEventListener('input', (e) => {
  const val = e.target.value;
  clearTimeout(settingsSearchTimer);
  settingsSearchTimer = setTimeout(() => filterSettingsContent(val), 120);
});

document.getElementById('btnClearSettingsSearch')?.addEventListener('click', () => {
  activateSettingsCategory(activeSettingsCategory);
  document.getElementById('settingsSearchInput')?.focus();
});

['waTplPayment', 'waTplDue', 'waTplInactive'].forEach((id) => {
  document.getElementById(id)?.addEventListener('focus', (e) => {
    lastFocusedWaTemplate = e.target;
  });
});

document.querySelectorAll('.wa-placeholder-chip').forEach((chip) => {
  chip.addEventListener('click', () => {
    const token = chip.dataset.placeholder || chip.textContent || '';
    const target = lastFocusedWaTemplate || document.getElementById('waTplDue');
    if (!target) return;
    const start = target.selectionStart ?? target.value.length;
    const end = target.selectionEnd ?? target.value.length;
    target.value = `${target.value.slice(0, start)}${token}${target.value.slice(end)}`;
    target.focus();
    const nextPos = start + token.length;
    if (typeof target.setSelectionRange === 'function') {
      target.setSelectionRange(nextPos, nextPos);
    }
  });
});

activateSettingsCategory('general');

