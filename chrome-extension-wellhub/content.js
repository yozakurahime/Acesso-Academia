(() => {
  const DEFAULTS = {
    enabled: true,
    autoConfirm: true,
    refreshSeconds: 4,
  };

  const isTotalpass = location.hostname.includes('totalpass.com');
  const provider = isTotalpass ? 'totalpass' : 'wellhub';
  const providerLabel = isTotalpass ? 'TotalPass' : 'Wellhub';

  let cfg = { ...DEFAULTS };
  let sentNamesToday = new Set();
  let lastRefreshAt = 0;
  let lastConfirmClickAt = 0;
  let tpPhase = 'validate';
  let tpPhaseAt = Date.now();
  let badgeEl = null;
  let lastBadgeText = '';
  let scanTimer = null;

  function ensureBadge() {
    if (badgeEl && document.body?.contains(badgeEl)) return badgeEl;
    if (!document.body) return null;
    badgeEl = document.createElement('div');
    badgeEl.id = 'oxigenio-wellhub-badge';
    badgeEl.style.cssText = [
      'position:fixed',
      'bottom:16px',
      'right:16px',
      'z-index:999999',
      'background:#111827',
      'color:#f9fafb',
      'padding:10px 14px',
      'border-radius:10px',
      'font:600 12px/1.4 system-ui,-apple-system,sans-serif',
      'box-shadow:0 8px 24px rgba(0,0,0,.25)',
      'border:1px solid rgba(255,255,255,.15)',
      'max-width:310px',
      'pointer-events:none',
    ].join(';');
    document.body.appendChild(badgeEl);
    return badgeEl;
  }

  function updateBadge(text, isError = false) {
    const el = ensureBadge();
    if (!el) return;
    const border = isError ? '#ef4444' : '#10b981';
    if (el.style.borderColor !== border) el.style.borderColor = border;
    if (lastBadgeText !== text) {
      lastBadgeText = text;
      el.textContent = text;
    }
  }

  function findSectionCardByTitle(titles, excludeTitles) {
    const targets = titles.map((t) => t.toLowerCase());
    const excludes = excludeTitles.map((t) => t.toLowerCase());
    const candidates = [...document.querySelectorAll('h1,h2,h3,h4,h5,p,span,strong,div')];
    for (const el of candidates) {
      if (el.closest('#oxigenio-wellhub-badge')) continue;
      const txt = (el.textContent || '').replace(/\s+/g, ' ').trim().toLowerCase();
      if (!targets.some((t) => txt.includes(t)) || txt.length > 70) continue;
      let card = el.parentElement;
      for (let i = 0; i < 8 && card && card !== document.body; i += 1) {
        const cardText = (card.textContent || '').toLowerCase();
        if (excludes.some((ex) => cardText.includes(ex))) break;
        const rect = card.getBoundingClientRect();
        if (rect.width > 220 && rect.height > 120) return card;
        card = card.parentElement;
      }
    }
    return null;
  }

  function findPendingCard() {
    return findSectionCardByTitle(
      ['Check-ins para confirmar', 'Check-ins para validar'],
      ['Check-ins confirmados', 'Check-ins validados'],
    );
  }

  function findConfirmedCard() {
    return findSectionCardByTitle(
      ['Check-ins confirmados', 'Check-ins validados'],
      ['Check-ins para confirmar', 'Check-ins para validar'],
    );
  }

  function findTotalpassTabs() {
    const tabs = [...document.querySelectorAll('[role="tablist"] [role="tab"]')];
    if (tabs.length < 2) return null;
    const validateTab = tabs.find((t) => /validar/i.test(t.textContent || '')) || tabs[0];
    const historyTab = tabs.find((t) => /hist[oó]rico|validad/i.test(t.textContent || '')) || tabs[1];
    const activeTab = tabs.find((t) => t.getAttribute('aria-selected') === 'true') || null;
    return { validateTab, historyTab, activeTab };
  }

  function clickRefreshButtons() {
    const now = Date.now();
    const intervalMs = Math.max(3, Number(cfg.refreshSeconds) || 4) * 1000;

    if (isTotalpass) {
      const tabs = findTotalpassTabs();
      const hasPendingValidate = document.querySelectorAll('button[data-testid="buttonValidate"]:not(:disabled)').length > 0;
      if (tpPhase === 'validate') {
        if (tabs && tabs.activeTab && tabs.activeTab !== tabs.validateTab && performance.now() < 4000) {
          tabs.validateTab.click();
          tpPhaseAt = now;
          return;
        }
        if (!hasPendingValidate && now - lastConfirmClickAt > 1800 && now - tpPhaseAt >= Math.max(4000, intervalMs)) {
          if (tabs?.historyTab) {
            tabs.historyTab.click();
            tpPhase = 'history';
            tpPhaseAt = now;
            updateBadge('Oxigênio Bot (TotalPass): Lendo histórico (CPFs)...');
            scheduleScan(700);
          } else if (performance.now() > Math.max(6000, intervalMs)) {
            location.reload();
          }
        }
        return;
      }

      if (tpPhase === 'history') {
        if (now - tpPhaseAt >= 2600 && now - lastConfirmClickAt > 1800) {
          if (tabs?.validateTab && tabs.activeTab !== tabs.validateTab) {
            tabs.validateTab.click();
          }
          tpPhase = 'validate';
          tpPhaseAt = now;
          location.reload();
        }
        return;
      }
      return;
    }

    if (now - lastRefreshAt < intervalMs) return;
    lastRefreshAt = now;

    [findPendingCard(), findConfirmedCard()].forEach((card) => {
      if (!card) return;
      const clickables = [...card.querySelectorAll('button, [role="button"], svg')];
      const refreshTarget = clickables.find((el) => {
        const txt = (el.textContent || '').replace(/\s+/g, ' ').trim().toLowerCase();
        if (txt === 'atualizar' || txt === 'refresh') return true;
        const label = `${el.getAttribute('aria-label') || ''} ${el.getAttribute('title') || ''}`.toLowerCase();
        if (label.includes('atualiz') || label.includes('refresh') || label.includes('reload')) return true;
        if (txt) return false;
        const rect = el.getBoundingClientRect();
        return rect.width >= 12 && rect.width <= 44 && rect.height >= 12 && rect.height <= 44;
      });
      if (refreshTarget) {
        const btn = refreshTarget.closest('button, [role="button"]') || refreshTarget;
        if (!btn.disabled) {
          btn.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
        }
      }
    });
  }

  function tryAutoConfirmPending() {
    if (!cfg.autoConfirm) return false;
    const now = Date.now();
    if (now - lastConfirmClickAt < 1200) return true;

    const dialogBtns = [...document.querySelectorAll('[role="dialog"] button')].filter((btn) => {
      if (btn.disabled || btn.getAttribute('aria-disabled') === 'true') return false;
      const txt = (btn.textContent || '').replace(/\s+/g, ' ').trim().toLowerCase();
      return /^(confirmar|aceitar|validar|sim|ok|confirm|accept)$/.test(txt);
    });

    const tpValidateBtns = [...document.querySelectorAll('button[data-testid="buttonValidate"]')].filter(
      (btn) => !btn.disabled && btn.getAttribute('aria-disabled') !== 'true',
    );

    const confirmBtns = dialogBtns.length
      ? dialogBtns
      : tpValidateBtns.length
        ? tpValidateBtns
        : [...document.querySelectorAll('button')].filter((btn) => {
            if (
              btn.disabled ||
              btn.getAttribute('aria-disabled') === 'true' ||
              btn.getAttribute('role') === 'tab' ||
              btn.closest('[role="tablist"]') ||
              btn.closest('#oxigenio-wellhub-badge')
            ) {
              return false;
            }
            const txt = (btn.textContent || '').replace(/\s+/g, ' ').trim().toLowerCase();
            return /^(confirmar|aceitar|validar|confirm|accept)$/.test(txt);
          });

    if (confirmBtns.length > 0) {
      const btn = confirmBtns[0];
      lastConfirmClickAt = now;
      console.log(`[Oxigênio Bot] Clicando em "${(btn.textContent || '').trim()}"`, btn.dataset?.testid || '');
      try { btn.focus(); } catch {}
      btn.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true }));
      btn.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
      btn.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, cancelable: true }));
      btn.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true }));
      btn.click();
      updateBadge(`Oxigênio Bot (${providerLabel}): Validando check-in...`);
      if (isTotalpass && btn.dataset?.testid === 'buttonValidate') {
        const card = btn.closest('.css-fwvxvs, [role="row"], li, div[style]') || btn.parentElement?.parentElement;
        const name = (card?.querySelector('[data-testid="nameItem"]')?.textContent || '').trim();
        if (name) {
          const cardText = (card?.innerText || '').trim();
          const cpfMatch = cardText.match(/\b\d{3}\.\d{3}\.\d{3}-\d{2}\b|\b\d{11}\b/);
          const cpf = cpfMatch ? cpfMatch[0].replace(/\D/g, '') : '';
          const timeText = (card?.querySelector('[data-testid="hourItem"]')?.textContent || cardText.match(/\d{1,2}[h:]\d{2}/)?.[0] || '').trim();
          const modality = (card?.querySelector('[data-testid="modalityItem"]')?.textContent || '').trim();
          syncItemsToSystem([{ name, cpf, modality, time_text: timeText }]);
        }
      }
      scheduleScan(650);
      return true;
    }
    return false;
  }

  function extractTotalpassCheckins() {
    const nowDate = new Date();
    const todayBr = new Intl.DateTimeFormat('pt-BR', { timeZone: 'America/Sao_Paulo' }).format(nowDate);
    const todayShort = `${todayBr.slice(0, 6)}${todayBr.slice(8)}`;
    const isTodayText = (txt) => {
      const low = String(txt || '').toLowerCase();
      if (!low) return true;
      if (low.includes(todayBr) || low.includes(todayShort) || low.includes('hoje')) return true;
      return !/\d{2}\/\d{2}\/\d{2,4}/.test(low);
    };
    const items = [];
    const seen = new Set();

    // 1) Linhas estruturadas da tabela MUI (Historico de visitas / Validar Check-in)
    const tableRows = [...document.querySelectorAll('tbody[data-testid="tableBody"] tr.MuiTableRow-root, table tbody tr')];
    for (const row of tableRows) {
      const dateText = (row.querySelector('[data-testid="dateTimeBodyCell"]')?.innerText || row.innerText || '').trim();
      if (!isTodayText(dateText)) continue;

      const statusText = (row.querySelector('[data-testid="statusChip"] .MuiChip-label')?.textContent || row.innerText || '').trim().toLowerCase();
      if (statusText && statusText.includes('expirado')) continue;

      const nameCell = row.querySelector('[data-testid="nameDocumentBodyCell"]') || row.querySelector('td');
      if (!nameCell) continue;
      const ps = [...nameCell.querySelectorAll('p')];
      const name = (ps[0]?.textContent || nameCell.innerText.split('\n')[0] || '').trim();
      const cpfRaw = (ps[1]?.textContent || row.innerText.match(/\b\d{3}\.\d{3}\.\d{3}-\d{2}\b|\b\d{11}\b/)?.[0] || '').replace(/\D/g, '');
      const modalityCell = row.querySelector('[data-testid="modalityBodyCell"]') || row.querySelectorAll('td')[1];
      const modality = (modalityCell?.innerText || '').replace(/\s+/g, ' ').trim();
      const key = (cpfRaw || name).toLowerCase();
      if (!key || seen.has(key)) continue;
      seen.add(key);
      items.push({
        name,
        cpf: cpfRaw,
        modality: /\d{2}\/\d{2}\/\d{4}|\d{2}:\d{2}/.test(modality) ? '' : modality,
        time_text: dateText.replace(/\s+/g, ' '),
      });
    }

    // 2) Cards/itens dentro da aba "Validar Check-in" (div[data-testid="validateTab"])
    const nameEls = [...document.querySelectorAll('[data-testid="validateTab"] [data-testid="nameItem"], #tabpanel-0 [data-testid="nameItem"]')];
    for (const nameEl of nameEls) {
      const card = nameEl.closest('.css-fwvxvs, [role="row"], li, div[style]') || nameEl.parentElement?.parentElement?.parentElement;
      const candidateName = (nameEl.textContent || '').trim();
      if (!candidateName) continue;
      const cardText = (card?.innerText || '').trim();
      if (!isTodayText(cardText)) continue;
      // Se ainda tem o botao Validar habilitado e autoConfirm esta ativo, deixa validar primeiro
      if (cfg.autoConfirm && card?.querySelector('button[data-testid="buttonValidate"]:not(:disabled)')) {
        continue;
      }
      const cpfMatch = cardText.match(/\b\d{3}\.\d{3}\.\d{3}-\d{2}\b|\b\d{11}\b/);
      const cpfDigits = cpfMatch ? cpfMatch[0].replace(/\D/g, '') : '';
      const modalityEl = card?.querySelector('[data-testid="modalityItem"], p:nth-of-type(2)');
      const modality = (modalityEl?.textContent || '').trim();
      const key = (cpfDigits || candidateName).toLowerCase();
      if (!key || seen.has(key)) continue;
      seen.add(key);
      items.push({
        name: candidateName,
        cpf: cpfDigits,
        modality: /\d{2}[h:]\d{2}|\d{3}\.\d{3}/.test(modality) ? '' : modality,
        time_text: cardText.match(/\d{1,2}[h:]\d{2}/)?.[0] || '',
      });
    }

    return items;
  }

  function extractConfirmedCheckins() {
    if (isTotalpass) return extractTotalpassCheckins();

    const confirmedCard = findConfirmedCard();
    if (!confirmedCard) return [];

    const lines = (confirmedCard.innerText || '')
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean);

    const timeRegex = /^(?:\d{1,2}\s+de\s+[a-zç.]+\s*,?\s*\d{1,2}:\d{2}|\d{1,2}:\d{2}|validado\s+[aà]s\s+\d{1,2}[h:]\d{2})$/i;
    const headerIgnore = /^(check-ins confirmados|check-ins validados|ver check-ins de hoje|atualizar|nenhum check-in.*|atualize para novos check-ins|\d+)$/i;
    const items = [];
    const seen = new Set();

    for (let i = 0; i < lines.length; i += 1) {
      if (!timeRegex.test(lines[i])) continue;
      const prev1 = lines[i - 1] || '';
      const prev2 = lines[i - 2] || '';
      const candidateName = prev2 && !headerIgnore.test(prev2) && !timeRegex.test(prev2) ? prev2 : prev1;
      const modality = candidateName === prev2 ? prev1 : '';
      if (!candidateName || candidateName.length < 3 || headerIgnore.test(candidateName) || /\d/.test(candidateName)) {
        continue;
      }
      const key = candidateName.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);

      // Tenta capturar ID do usuario Wellhub/Gympass no DOM (link, atributo data-* ou texto "ID: ...")
      let wellhubId = '';
      const nameNode = [...confirmedCard.querySelectorAll('*')].find(
        (el) => el.childElementCount === 0 && (el.textContent || '').trim() === candidateName,
      );
      const cardNode = nameNode?.closest('li, tr, [role="row"], article, div[data-testid], div') || confirmedCard;
      const attrId = cardNode?.getAttribute?.('data-user-id')
        || cardNode?.getAttribute?.('data-wellhub-id')
        || cardNode?.getAttribute?.('data-gympass-id')
        || cardNode?.querySelector?.('[data-user-id], [data-wellhub-id], [data-gympass-id]')?.getAttribute?.('data-user-id');
      if (attrId) {
        wellhubId = String(attrId).trim();
      } else {
        const userLink = cardNode?.querySelector?.('a[href*="/users/"], a[href*="/member/"], a[href*="/check-ins/"]');
        const hrefMatch = userLink?.getAttribute('href')?.match(/\/(?:users|member|check-ins)\/([A-Za-z0-9_-]+)/);
        if (hrefMatch) wellhubId = hrefMatch[1];
        else {
          const idMatch = (cardNode?.innerText || '').match(/\b(?:gympass|wellhub)?\s*id[:\s#]+([A-Za-z0-9_-]{5,32})\b/i);
          if (idMatch) wellhubId = idMatch[1];
        }
      }

      items.push({
        name: candidateName,
        modality,
        ...(wellhubId ? { wellhub_id: wellhubId } : {}),
        time_text: lines[i],
      });
    }

    return items;
  }

  function scheduleScan(delayMs = 1000) {
    if (scanTimer) return;
    scanTimer = setTimeout(() => {
      scanTimer = null;
      scanAndSync();
    }, delayMs);
  }

  function syncItemsToSystem(items) {
    const pendingToSend = (items || []).filter((item) => {
      const k = (item.cpf || item.name || '').toLowerCase();
      return k && !sentNamesToday.has(k);
    });
    if (!pendingToSend.length) return false;

    chrome.runtime.sendMessage({ type: 'WELLHUB_SYNC_CHECKINS', provider, items: pendingToSend }, (res) => {
      if (chrome.runtime.lastError) {
        updateBadge(`Oxigênio Bot (${providerLabel}): ${chrome.runtime.lastError.message}`, true);
        return;
      }
      if (!res || res.error) {
        updateBadge(`Oxigênio Bot (${providerLabel}): ${res?.error || 'Falha ao sincronizar'}`, true);
        return;
      }
      pendingToSend.forEach((item) => {
        const k = (item.cpf || item.name || '').toLowerCase();
        if (k) sentNamesToday.add(k);
      });
      const createdCount = Number(res.createdCount || 0);
      const createdSuffix = createdCount > 0 ? ` · 📸 ${createdCount} novo(s) — pedir foto!` : '';
      updateBadge(`Oxigênio Bot (${providerLabel}): ${res.matched?.length || 0} liberado(s)${createdSuffix} · ${res.unmatched?.length || 0} não encontrado(s)`);
    });
    return true;
  }

  function scanAndSync() {
    if (!document.body) return;
    if (!cfg.enabled) {
      updateBadge(`Oxigênio Bot (${providerLabel}): Pausado`);
      return;
    }

    clickRefreshButtons();
    const validatingNow = tryAutoConfirmPending();

    const confirmed = extractConfirmedCheckins();
    const sent = syncItemsToSystem(confirmed);
    if (!sent) {
      if (!validatingNow) {
        updateBadge(`Oxigênio Bot (${providerLabel}): Vigiando (${confirmed.length} na tela)`);
      }
      return;
    }
  }

  async function init() {
    const stored = await chrome.storage.local.get(DEFAULTS);
    cfg = { ...DEFAULTS, ...stored };

    chrome.storage.onChanged.addListener((changes) => {
      for (const [k, v] of Object.entries(changes)) {
        if (k in cfg) cfg[k] = v.newValue;
      }
      if (changes.enabled?.newValue === true) sentNamesToday.clear();
    });

    if (document.body) {
      const observer = new MutationObserver((mutations) => {
        const onlyBadge = mutations.every((m) => m.target?.id === 'oxigenio-wellhub-badge' || m.target?.closest?.('#oxigenio-wellhub-badge'));
        if (!onlyBadge) scheduleScan(350);
      });
      observer.observe(document.body, { childList: true, subtree: true });
    }
    chrome.runtime.onMessage.addListener((msg) => {
      if (msg?.type === 'OXIGENIO_TICK_SCAN') scanAndSync();
    });
    setInterval(scanAndSync, 2000);
    setTimeout(scanAndSync, 450);
  }

  init();
})();
