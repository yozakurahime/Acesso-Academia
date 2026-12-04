(() => {
  const MAX_AGE_MS = 4 * 60 * 1000;
  let scanning = false;
  let lastRefreshClickAt = 0;

  function parseRowTimestampMs(row) {
    const timeEl = row.querySelector('td.xW span[title], td.xW span, td.xW');
    const title = String(timeEl?.getAttribute?.('title') || '').trim();
    const text = String(timeEl?.textContent || '').trim();
    const raw = `${title} ${text}`.trim();

    // Se só tem "HH:MM" no texto (e-mail de hoje) ou data + HH:MM no title
    const hmMatch = raw.match(/\b(\d{1,2}):(\d{2})\b/);
    if (!hmMatch) return null;

    const hours = Number(hmMatch[1]);
    const minutes = Number(hmMatch[2]);
    const now = new Date();

    // Se o title menciona dia diferente de hoje (ex: "3 de dez."), não é de agora
    const dayMatch = title.match(/\b(\d{1,2})\s+de\s+/i);
    if (dayMatch && Number(dayMatch[1]) !== now.getDate()) {
      return 0;
    }

    const candidate = new Date(now.getFullYear(), now.getMonth(), now.getDate(), hours, minutes, 59, 999);
    return candidate.getTime();
  }

  function findMagicLinkInDocument() {
    const bodies = Array.from(document.querySelectorAll('div.a3s'));
    const searchRoots = bodies.length ? [bodies[bodies.length - 1]] : [document];
    for (const root of searchRoots) {
      const anchors = Array.from(root.querySelectorAll('a[href]'));
      for (let i = anchors.length - 1; i >= 0; i -= 1) {
        const a = anchors[i];
        const href = String(a.href || '').trim();
        if (!href || !/^https?:\/\//i.test(href)) continue;
        if (/unsubscribe|descadastrar|privacidade|privacy|termos|terms|suporte|support|instagram|facebook|linkedin/i.test(href)) {
          continue;
        }
        if (/totalpass\.com/i.test(href) && (/token|auth|magic|login|verify|session|callback|booking\.totalpass\.com/i.test(href) || /acessar|entrar|confirmar|login|check-?in/i.test(a.textContent || ''))) {
          return href;
        }
      }
    }
    return null;
  }

  async function scanGmailForTotalpass() {
    if (scanning) return false;
    scanning = true;
    try {
      const state = await chrome.storage.local.get({
        totalpassAutoLogin: true,
        totalpassLoginRequestedAt: 0,
        lastClickedTotalpassLink: '',
      });
      if (state.totalpassAutoLogin === false) return false;
      const requestedAt = Number(state.totalpassLoginRequestedAt || 0);
      const age = Date.now() - requestedAt;
      if (!requestedAt || age > MAX_AGE_MS) return false;

      // Se já estiver com um e-mail aberto, só usa o link se for inédito
      const magicUrl = findMagicLinkInDocument();
      if (magicUrl && magicUrl !== state.lastClickedTotalpassLink) {
        await chrome.storage.local.set({
          lastClickedTotalpassLink: magicUrl,
          totalpassLoginRequestedAt: 0,
        });
        await chrome.runtime.sendMessage({ type: 'TOTALPASS_MAGIC_LINK', url: magicUrl }).catch(() => {});
        return true;
      }

      // Na lista de e-mails, só abre se o e-mail mais recente tiver chegado próximo/depois do pedido de login
      const rows = Array.from(document.querySelectorAll('tr.zA'));
      const totalpassRows = rows.filter((row) => /totalpass/i.test(row.innerText || '') && !/enviado|sent/i.test(row.getAttribute('aria-label') || ''));
      const freshRow = totalpassRows.find((row) => {
        const ts = parseRowTimestampMs(row);
        if (ts === null) return false;
        return ts >= requestedAt - 90_000;
      });

      if (freshRow) {
        freshRow.click();
        setTimeout(() => {
          scanGmailForTotalpass().catch(() => {});
        }, 1200);
        return false;
      }

      // Ainda não chegou o novo e-mail: clica em Atualizar no Gmail a cada ~6s
      if (Date.now() - lastRefreshClickAt > 6000) {
        lastRefreshClickAt = Date.now();
        const refreshBtn = document.querySelector('div[aria-label*="Atualizar" i], div[aria-label*="Refresh" i], button[aria-label*="Atualizar" i], button[aria-label*="Refresh" i]');
        refreshBtn?.click();
      }
      return false;
    } finally {
      scanning = false;
    }
  }

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (message?.type === 'OXIGENIO_FIND_TOTALPASS_LINK') {
      scanGmailForTotalpass()
        .then((found) => sendResponse({ ok: true, found }))
        .catch(() => sendResponse({ ok: false, found: false }));
      return true;
    }
    return false;
  });

  setInterval(() => {
    scanGmailForTotalpass().catch(() => {});
  }, 2500);
})();
