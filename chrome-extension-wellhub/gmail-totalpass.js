(() => {
  const MAX_AGE_MS = 3 * 60 * 1000;
  let scanning = false;

  function findMagicLinkInDocument() {
    const anchors = Array.from(document.querySelectorAll('div.a3s a[href], div[role="listitem"] a[href]'));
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
      const age = Date.now() - Number(state.totalpassLoginRequestedAt || 0);
      if (!state.totalpassLoginRequestedAt || age > MAX_AGE_MS) return false;

      const magicUrl = findMagicLinkInDocument();
      if (magicUrl && magicUrl !== state.lastClickedTotalpassLink) {
        await chrome.storage.local.set({
          lastClickedTotalpassLink: magicUrl,
          totalpassLoginRequestedAt: 0,
        });
        await chrome.runtime.sendMessage({ type: 'TOTALPASS_MAGIC_LINK', url: magicUrl }).catch(() => {});
        return true;
      }

      // Se estiver na lista da caixa de entrada/busca, abre o e-mail mais recente da TotalPass
      const rows = Array.from(document.querySelectorAll('tr.zA'));
      const targetRow = rows.find((row) => /totalpass/i.test(row.innerText || '') && !/enviado|sent/i.test(row.getAttribute('aria-label') || ''));
      if (targetRow) {
        targetRow.click();
        setTimeout(() => {
          scanGmailForTotalpass().catch(() => {});
        }, 1200);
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
