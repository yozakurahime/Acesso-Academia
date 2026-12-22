// ---- Atualizacao automatica: chave de leitura de cada maquina ----
const UPDATE_ACCESS_NAMES = { cloud: 'Servidor (nuvem)', edge: 'Computador da academia' };
const UPDATE_ACCESS_STATES = {
  ready: ['badge-active', 'Pronto'],
  waiting_key: ['badge-pending', 'Falta cadastrar a chave'],
  checking: ['badge-pending', 'Conferindo'],
  error: ['badge-blocked', 'Com erro'],
  no_git: ['badge-blocked', 'Sem atualização automática'],
  unavailable: ['badge-pending', 'Sem informação ainda'],
};

function renderUpdateAccess(machines) {
  const list = document.getElementById('updateAccessList');
  const summary = document.getElementById('updateAccessSummary');
  if (!list || !summary) return;
  list.innerHTML = machines.map((m) => {
    const [badge, text] = UPDATE_ACCESS_STATES[m.state] || UPDATE_ACCESS_STATES.unavailable;
    const seenAt = m.reportedAt || m.checkedAt;
    const showKey = m.publicKey && m.state !== 'ready';
    return `<li data-update-machine="${escapeHtml(m.id)}" style="display:block;">
      <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;">
        <strong>${escapeHtml(UPDATE_ACCESS_NAMES[m.id] || m.id)}</strong>
        <span class="badge ${badge}">${text}</span>
      </div>
      ${seenAt ? `<small class="muted">Conferido em ${escapeHtml(new Date(seenAt).toLocaleString('pt-BR'))}</small>` : ''}
      ${m.error ? `<p class="muted" style="margin:6px 0 0;">${escapeHtml(m.error)}</p>` : ''}
      ${showKey ? `<div class="inline-actions" style="margin-top:8px;flex-wrap:wrap;">
        <input type="text" readonly aria-label="Chave de ${escapeHtml(UPDATE_ACCESS_NAMES[m.id] || m.id)}" value="${escapeHtml(m.publicKey)}" style="flex:1;min-width:200px;" />
        <button type="button" class="btn btn-primary btn-sm" data-copy-update-key>Copiar chave</button>
        <a class="btn btn-secondary btn-sm" href="https://github.com/${escapeHtml(m.repo)}/settings/keys/new" target="_blank" rel="noopener">Abrir GitHub</a>
      </div>` : ''}
    </li>`;
  }).join('');
  summary.textContent = machines.every((m) => m.state === 'ready')
    ? 'Tudo pronto: a atualização continua funcionando com o código fechado no GitHub.'
    : 'Não feche o código no GitHub ainda. No GitHub, cole cada chave no campo "Key" e deixe "Allow write access" desmarcado.';
}

async function loadUpdateAccess({ refresh = false } = {}) {
  if (!document.getElementById('updateAccessList')) return;
  const { machines } = await api(`/api/update-access${refresh ? '?refresh=1' : ''}`);
  renderUpdateAccess(machines);
}

document.getElementById('btnRefreshUpdateAccess')?.addEventListener('click', (e) => {
  withLoading(e.currentTarget, () => loadUpdateAccess({ refresh: true }).catch((err) => showToast(err.message, true)));
});

document.getElementById('updateAccessList')?.addEventListener('click', async (e) => {
  const btn = e.target.closest('[data-copy-update-key]');
  if (!btn) return;
  const input = btn.parentElement.querySelector('input');
  try {
    await navigator.clipboard.writeText(input.value);
    showToast('Chave copiada!');
  } catch {
    input.select();
    showToast('Não foi possível copiar. A chave está selecionada: use Ctrl+C.', true);
  }
});
