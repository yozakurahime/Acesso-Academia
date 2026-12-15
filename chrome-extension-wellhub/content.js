(() => {
  const DEFAULTS = {
    enabled: true,
    autoConfirm: true,
    refreshSeconds: 4,
  };

  const isTotalpass = location.hostname.includes('totalpass.com');
  const isClassicWellhub = () => !isTotalpass && /^\/validation(\/|$)/i.test(location.pathname);
  const provider = isTotalpass ? 'totalpass' : 'wellhub';
  const providerLabel = isTotalpass ? 'TotalPass' : (isClassicWellhub() ? 'Wellhub Clássico' : 'Wellhub');

  let cfg = { ...DEFAULTS };
  let sentNamesToday = new Set();
  let sentDateKey = '';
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

  const PENDING_SECTION_TITLES = [
    'Check-ins para confirmar',
    'Check-ins para validar',
    'Check-ins pendentes',
    'Aguardando validação',
    'Pending check-ins',
    'Check-ins to validate',
  ];
  const CONFIRMED_SECTION_TITLES = [
    'Check-ins confirmados',
    'Check-ins validados',
    'Validados hoje',
    'Histórico de check-ins',
    'Histórico',
    'Confirmed check-ins',
    'Validated check-ins',
  ];

  function findPendingCard() {
    return findSectionCardByTitle(PENDING_SECTION_TITLES, CONFIRMED_SECTION_TITLES);
  }

  function findConfirmedCard() {
    return findSectionCardByTitle(CONFIRMED_SECTION_TITLES, PENDING_SECTION_TITLES);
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
        const hasHistoryRows = document.querySelectorAll('tbody[data-testid="tableBody"] tr, table tbody tr').length > 0;
        const waitMs = hasHistoryRows ? 2600 : 4500;
        if (now - tpPhaseAt >= waitMs && now - lastConfirmClickAt > 1800) {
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

    let clickedAny = false;
    const isExplicitRefreshEl = (el) => {
      if (!el || el.disabled || el.getAttribute?.('aria-disabled') === 'true') return false;
      if (el.closest?.('#oxigenio-wellhub-badge, nav, [role="tablist"]')) return false;
      const txt = (el.textContent || '').replace(/\s+/g, ' ').trim().toLowerCase();
      if (/^(atualizar|refresh|recarregar)$/.test(txt)) return true;
      const meta = `${el.getAttribute?.('aria-label') || ''} ${el.getAttribute?.('title') || ''} ${el.getAttribute?.('data-testid') || ''}`.toLowerCase();
      return meta.includes('atualiz') || meta.includes('refresh') || meta.includes('reload');
    };

    [findPendingCard(), findConfirmedCard()].forEach((card) => {
      if (!card) return;
      const clickables = [...card.querySelectorAll('button, [role="button"]')];
      const refreshTarget = clickables.find((el) => isExplicitRefreshEl(el));
      if (refreshTarget) {
        clickedAny = true;
        try { refreshTarget.click(); } catch {}
        refreshTarget.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
      }
    });

    if (!clickedAny) {
      const pageRefresh = [...document.querySelectorAll('button, a, [role="button"]')].find((el) => isExplicitRefreshEl(el));
      if (pageRefresh) {
        clickedAny = true;
        try { pageRefresh.click(); } catch {}
        pageRefresh.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
      } else if (performance.now() > Math.max(7000, intervalMs * 2) && now - lastConfirmClickAt > 3000) {
        location.reload();
        return;
      }
    }

    // Recarga completa periódica (igual ao TotalPass) para evitar SPA/lista travada no Wellhub
    if (performance.now() >= Math.max(20000, intervalMs * 5) && now - lastConfirmClickAt > 3000) {
      location.reload();
    }
  }

  const WELLHUB_TIME_REGEX = /^(?:\d{1,2}\s+de\s+[a-zç.]+(?:\s+de\s+\d{4})?\s*,?\s*\d{1,2}[h:]\d{2}(?::\d{2})?|\d{2}\/\d{2}(?:\/\d{2,4})?(?:\s+(?:[àa]s\s+)?)?\d{1,2}:\d{2}(?::\d{2})?|\d{1,2}:\d{2}(?::\d{2})?|hoje\s*,?\s*\d{1,2}[h:]\d{2}|validado\s+[àa]s\s+\d{1,2}[h:]\d{2}|h[áa]\s+\d+\s+(?:min|minuto|minutos|seg|segundos?)|agora(?:\s+mesmo)?)$/i;
  const WELLHUB_HEADER_IGNORE = /^(check-ins confirmados|check-ins validados|check-ins para confirmar|check-ins para validar|validados hoje|ver check-ins de hoje|hist[oó]rico de check-ins|hist[oó]rico|atualizar|refresh|recarregar|confirmar|validar|aceitar|validado|confirmado|aprovado|pendente|aguardando|aguardando confirma[çc][aã]o|tempo restante.*|restante para confirmar|expira em.*|nenhum check-in.*|atualize para novos check-ins|\d+)$/i;

  function isTodayBrText(txt) {
    const low = String(txt || '').toLowerCase().trim();
    if (!low) return true;
    const nowDate = new Date();
    const todayBr = new Intl.DateTimeFormat('pt-BR', { timeZone: 'America/Sao_Paulo' }).format(nowDate);
    const todayShort = `${todayBr.slice(0, 6)}${todayBr.slice(8)}`;
    const todayDdMm = todayBr.slice(0, 5);
    if (low.includes(todayBr) || low.includes(todayShort) || low.includes('hoje') || /\bagora\b|h[áa]\s+\d+\s+(?:min|seg)/i.test(low)) {
      return true;
    }
    if (/\d{2}\/\d{2}\/\d{2,4}/.test(low)) return false;
    if (/\d{2}\/\d{2}/.test(low)) {
      return new RegExp(`(?:^|\\D)${todayDdMm.replace('/', '\\/')}(?:\\D|$)`).test(low);
    }
    const extDate = low.match(/\b(\d{1,2})\s+de\s+([a-zç]+)/i);
    if (extDate) {
      const todayDay = String(Number(todayBr.slice(0, 2)));
      const monthName = new Intl.DateTimeFormat('pt-BR', { timeZone: 'America/Sao_Paulo', month: 'short' })
        .format(nowDate)
        .replace('.', '')
        .toLowerCase();
      return String(Number(extDate[1])) === todayDay && extDate[2].toLowerCase().startsWith(monthName.slice(0, 3));
    }
    return true;
  }

  function extractWellhubIdFromNode(cardNode) {
    if (!cardNode) return '';
    const directAttr = cardNode.getAttribute?.('data-user-id')
      || cardNode.getAttribute?.('data-wellhub-id')
      || cardNode.getAttribute?.('data-gympass-id');
    if (directAttr) return String(directAttr).trim();
    const childWithId = cardNode.querySelector?.('[data-user-id], [data-wellhub-id], [data-gympass-id]');
    const childAttr = childWithId?.getAttribute?.('data-user-id')
      || childWithId?.getAttribute?.('data-wellhub-id')
      || childWithId?.getAttribute?.('data-gympass-id');
    if (childAttr) return String(childAttr).trim();
    const userLink = cardNode.querySelector?.('a[href*="/users/"], a[href*="/member/"], a[href*="/check-ins/"]');
    const hrefMatch = userLink?.getAttribute('href')?.match(/\/(?:users|member|check-ins)\/([A-Za-z0-9_-]+)/);
    if (hrefMatch) return hrefMatch[1];
    const idMatch = (cardNode.innerText || '').match(/\b(?:gympass|wellhub)?\s*id[:\s#]+([A-Za-z0-9_-]{5,32})\b/i);
    return idMatch ? idMatch[1] : '';
  }

  function extractWellhubItemFromNode(node) {
    if (!node) return null;
    const rawLines = (node.innerText || '')
      .split('\n')
      .map((l) => l.replace(/\s+/g, ' ').trim())
      .filter(Boolean);
    const cleaned = [];
    for (const line of rawLines) {
      if (WELLHUB_HEADER_IGNORE.test(line) || WELLHUB_TIME_REGEX.test(line)) continue;
      if (/^(confirmar|aceitar|validar|recusar|cancelar|aguardando|pendente|expirado)(\s+check-?in)?$/i.test(line)) continue;
      const noId = line.replace(/\b(?:gympass|wellhub)?\s*id[:\s#]+[A-Za-z0-9_-]{4,32}\b/gi, '').trim();
      if (!noId || noId.length < 3 || /^\d+$/.test(noId)) continue;
      cleaned.push(noId);
    }
    const name = cleaned.find((l) => !/\d/.test(l)) || '';
    if (!name) return null;
    const modality = cleaned.find((l) => l !== name && !/\d{2}:\d{2}|\d{2}\/\d{2}/.test(l)) || '';
    const timeText = rawLines.find((l) => WELLHUB_TIME_REGEX.test(l)) || '';
    const wellhubId = extractWellhubIdFromNode(node);
    return {
      name,
      modality,
      ...(wellhubId ? { wellhub_id: wellhubId } : {}),
      time_text: timeText,
    };
  }

  function isConfirmActionButton(btn, allowDialogOnly = false) {
    if (!btn || btn.disabled || btn.getAttribute('aria-disabled') === 'true') return false;
    if (btn.getAttribute('role') === 'tab' || btn.closest('[role="tablist"], nav, header, #oxigenio-wellhub-badge')) {
      return false;
    }
    if (btn.tagName === 'A') {
      const href = String(btn.getAttribute('href') || '').trim();
      if (href && href !== '#' && !href.startsWith('javascript:')) return false;
    }
    const txt = (btn.textContent || '').replace(/\s+/g, ' ').trim().toLowerCase();
    return allowDialogOnly
      ? /^(confirmar|aceitar|validar|sim|ok|confirm|accept)(\s+check-?in)?$/i.test(txt)
      : /^(confirmar|aceitar|validar|confirm|accept)(\s+check-?in)?$/i.test(txt);
  }

  function tryAutoConfirmPending() {
    if (!cfg.autoConfirm) return false;
    const now = Date.now();
    if (now - lastConfirmClickAt < 1200) return true;

    const dialogBtns = [...document.querySelectorAll('[role="dialog"] button, .modal button')].filter(
      (btn) => isConfirmActionButton(btn, true),
    );

    const tpValidateBtns = [...document.querySelectorAll('button[data-testid="buttonValidate"]')].filter(
      (btn) => !btn.disabled && btn.getAttribute('aria-disabled') !== 'true',
    );

    const confirmBtns = dialogBtns.length
      ? dialogBtns
      : tpValidateBtns.length
        ? tpValidateBtns
        : [...document.querySelectorAll('button, a[role="button"], [role="button"]')].filter(
            (btn) => isConfirmActionButton(btn, false),
          );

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
          const modality = (card?.querySelector('[data-testid="modalityItem"], [data-testid="planItem"]')?.textContent || '').trim()
            || extractTotalpassModalityFromText(cardText, name);
          syncItemsToSystem([{ name, cpf, modality, time_text: timeText }]);
        }
      } else if (!isTotalpass && !btn.closest('[role="dialog"], .modal')) {
        const card = btn.closest('tr, [role="row"], li, article, [data-testid]') || btn.closest('div');
        const item = extractWellhubItemFromNode(card);
        if (item?.name) syncItemsToSystem([item]);
      }
      scheduleScan(650);
      return true;
    }
    return false;
  }

  function extractTotalpassModalityFromText(rawText = '', name = '') {
    const cleanName = String(name || '').trim().toLowerCase();
    const lines = String(rawText || '')
      .split(/\n+/)
      .map((l) => l.replace(/\s+/g, ' ').trim())
      .filter((l) => l.length >= 3);
    const activityRegex = /nata[cç][aã]o|hidro|aqu[aá]tic|piscina|muscula[cç][aã]o|pilates|funcional|jiu|dan[cç]a/i;
    const direct = lines.find((l) => activityRegex.test(l) && l.toLowerCase() !== cleanName);
    if (direct) return direct;
    const fallback = lines.find((l) => {
      const low = l.toLowerCase();
      if (low === cleanName || (cleanName && low.includes(cleanName))) return false;
      if (/\d{2}\/\d{2}\/\d{4}|\d{1,2}[h:]\d{2}|\b\d{3}\.\d{3}\.\d{3}-\d{2}\b|\b\d{11}\b/.test(l)) return false;
      if (/^(validar|validado|confirmar|confirmado|expirado|pendente|ativo|check-?in)$/i.test(l)) return false;
      return true;
    });
    return fallback || '';
  }

  function extractTotalpassCheckins() {
    const items = [];
    const seen = new Set();

    // 1) Linhas estruturadas da tabela MUI (Historico de visitas / Validar Check-in)
    const tableRows = [...document.querySelectorAll('tbody[data-testid="tableBody"] tr.MuiTableRow-root, table tbody tr')];
    for (const row of tableRows) {
      const dateText = (row.querySelector('[data-testid="dateTimeBodyCell"]')?.innerText || row.innerText || '').trim();
      if (!isTodayBrText(dateText)) continue;

      const statusText = (row.querySelector('[data-testid="statusChip"] .MuiChip-label')?.textContent || row.innerText || '').trim().toLowerCase();
      if (statusText && statusText.includes('expirado')) continue;

      const nameCell = row.querySelector('[data-testid="nameDocumentBodyCell"]') || row.querySelector('td');
      if (!nameCell) continue;
      const ps = [...nameCell.querySelectorAll('p')];
      const name = (ps[0]?.textContent || nameCell.innerText.split('\n')[0] || '').trim();
      const cpfRaw = (ps[1]?.textContent || row.innerText.match(/\b\d{3}\.\d{3}\.\d{3}-\d{2}\b|\b\d{11}\b/)?.[0] || '').replace(/\D/g, '');
      const explicitModEl = row.querySelector('[data-testid="modalityBodyCell"], [data-testid="planBodyCell"], [data-testid="activityBodyCell"]');
      let modality = (explicitModEl?.innerText || '').replace(/\s+/g, ' ').trim();
      if (!modality || /\d{2}\/\d{2}\/\d{4}|\d{2}:\d{2}|\d{11}/.test(modality)) {
        const otherCellsText = [...row.querySelectorAll('td')]
          .filter((td) => td !== nameCell && !td.querySelector('[data-testid="statusChip"]'))
          .map((td) => td.innerText || '')
          .join('\n');
        modality = extractTotalpassModalityFromText(otherCellsText || row.innerText, name);
      }
      const key = (cpfRaw || name).toLowerCase();
      if (!key || seen.has(key)) continue;
      seen.add(key);
      items.push({
        name,
        cpf: cpfRaw,
        modality,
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
      if (!isTodayBrText(cardText)) continue;
      // Se ainda tem o botao Validar habilitado e autoConfirm esta ativo, deixa validar primeiro
      if (cfg.autoConfirm && card?.querySelector('button[data-testid="buttonValidate"]:not(:disabled)')) {
        continue;
      }
      const cpfMatch = cardText.match(/\b\d{3}\.\d{3}\.\d{3}-\d{2}\b|\b\d{11}\b/);
      const cpfDigits = cpfMatch ? cpfMatch[0].replace(/\D/g, '') : '';
      const modalityEl = card?.querySelector('[data-testid="modalityItem"], [data-testid="planItem"], [data-testid="activityItem"]');
      let modality = (modalityEl?.textContent || '').trim();
      if (!modality || /\d{2}[h:]\d{2}|\d{3}\.\d{3}/.test(modality)) {
        modality = extractTotalpassModalityFromText(cardText, candidateName);
      }
      const key = (cpfDigits || candidateName).toLowerCase();
      if (!key || seen.has(key)) continue;
      seen.add(key);
      items.push({
        name: candidateName,
        cpf: cpfDigits,
        modality,
        time_text: cardText.match(/\d{1,2}[h:]\d{2}/)?.[0] || '',
      });
    }

    return items;
  }

  function extractConfirmedCheckins() {
    if (isTotalpass) return extractTotalpassCheckins();

    const confirmedCard = findConfirmedCard();
    const items = [];
    const seen = new Set();

    if (confirmedCard) {
      const lines = (confirmedCard.innerText || '')
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean);

      for (let i = 0; i < lines.length; i += 1) {
        if (!WELLHUB_TIME_REGEX.test(lines[i]) || !isTodayBrText(lines[i])) continue;
        const prev1 = lines[i - 1] || '';
        const prev2 = lines[i - 2] || '';
        const candidateName = prev2 && !WELLHUB_HEADER_IGNORE.test(prev2) && !WELLHUB_TIME_REGEX.test(prev2) ? prev2 : prev1;
        const modality = candidateName === prev2 ? prev1 : '';
        if (!candidateName || candidateName.length < 3 || WELLHUB_HEADER_IGNORE.test(candidateName) || /\d/.test(candidateName)) {
          continue;
        }
        const key = candidateName.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);

        const nameNode = [...confirmedCard.querySelectorAll('*')].find(
          (el) => el.childElementCount === 0 && (el.textContent || '').trim() === candidateName,
        );
        const cardNode = nameNode?.closest('tr, [role="row"], li, article, [data-testid]') || nameNode?.closest('div') || confirmedCard;
        const wellhubId = extractWellhubIdFromNode(cardNode);

        items.push({
          name: candidateName,
          modality,
          ...(wellhubId ? { wellhub_id: wellhubId } : {}),
          time_text: lines[i],
        });
      }
    }

    if (isClassicWellhub() || items.length === 0) {
      const tableRows = [...document.querySelectorAll('table tbody tr')];
      for (const row of tableRows) {
        const rowText = (row.innerText || '').replace(/\s+/g, ' ').trim();
        if (!rowText || !isTodayBrText(rowText)) continue;
        if (/\b(?:pendente|aguardando|expirad[oa]|cancelad[oa]|recusad[oa]|negad[oa]|rejeitad[oa])\b/i.test(rowText)) {
          continue;
        }
        const hasPendingBtn = [...row.querySelectorAll('button, a[role="button"], [role="button"]')].some(
          (btn) => isConfirmActionButton(btn, false),
        );
        if (hasPendingBtn) continue;

        const inConfirmedSection = Boolean(confirmedCard && confirmedCard.contains(row));
        const hasConfirmedStatus = /\b(?:validad[oa]|confirmad[oa]|aprovad[oa]|aceit[oa])\b/i.test(rowText);
        const cells = [...row.querySelectorAll('td')];
        const cellTexts = cells.map((td) => (td.innerText || '').trim()).filter(Boolean);
        const hasTodayTimeMatch = cellTexts.some((txt) => WELLHUB_TIME_REGEX.test(txt) && isTodayBrText(txt))
          || /\b\d{1,2}:\d{2}\b/.test(rowText);
        if (!inConfirmedSection && !hasConfirmedStatus && !hasTodayTimeMatch) continue;

        let name = '';
        let modality = '';
        for (const cellText of cellTexts) {
          const firstLine = cellText.split('\n')[0]
            .replace(/\b(?:gympass|wellhub)?\s*id[:\s#]+[A-Za-z0-9_-]{4,32}\b/gi, '')
            .trim();
          if (!firstLine || firstLine.length < 3 || WELLHUB_HEADER_IGNORE.test(firstLine) || WELLHUB_TIME_REGEX.test(firstLine)) {
            continue;
          }
          if (/\d{2}\/\d{2}|\d{1,2}:\d{2}|^\d+$/.test(firstLine)) continue;
          if (/\b(?:validad[oa]|confirmad[oa]|aprovad[oa]|aceit[oa]|pendente|expirad[oa])\b/i.test(firstLine)) continue;
          if (!name && !/\d/.test(firstLine)) {
            name = firstLine;
          } else if (!modality) {
            modality = firstLine;
          }
        }
        if (!name) {
          const fallbackItem = extractWellhubItemFromNode(row);
          if (fallbackItem?.name) {
            name = fallbackItem.name;
            modality = fallbackItem.modality;
          }
        }
        if (!name) continue;
        const key = name.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);

        const wellhubId = extractWellhubIdFromNode(row);
        const timeMatch = cellTexts.find((txt) => WELLHUB_TIME_REGEX.test(txt)) || rowText.match(/\b\d{1,2}:\d{2}\b/)?.[0] || '';
        items.push({
          name,
          modality,
          ...(wellhubId ? { wellhub_id: wellhubId } : {}),
          time_text: timeMatch,
        });
      }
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

  function isExtensionContextAlive() {
    try {
      return Boolean(typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.id);
    } catch {
      return false;
    }
  }

  function syncItemsToSystem(items) {
    if (!isExtensionContextAlive()) {
      location.reload();
      return false;
    }
    const todayKey = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo' }).format(new Date());
    if (sentDateKey !== todayKey) {
      sentDateKey = todayKey;
      sentNamesToday.clear();
    }
    const pendingToSend = (items || []).filter((item) => {
      const k = (item.cpf || item.name || '').toLowerCase();
      return k && !sentNamesToday.has(k);
    });
    if (!pendingToSend.length) return false;

    try {
      chrome.runtime.sendMessage({ type: 'WELLHUB_SYNC_CHECKINS', provider, items: pendingToSend }, (res) => {
        if (!isExtensionContextAlive()) {
          location.reload();
          return;
        }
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
    } catch {
      location.reload();
      return false;
    }
    return true;
  }

  function scanAndSync() {
    if (!document.body) return;
    if (!isExtensionContextAlive()) {
      location.reload();
      return;
    }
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
