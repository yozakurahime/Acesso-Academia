const DEFAULT_CONFIG = {
  enabled: true,
  autoConfirm: true,
  autoOpenPartnerTabs: true,
  refreshSeconds: 4,
  apiUrl: 'https://sistema.academiaoxigenio.com',
  username: '',
  password: '',
};

async function getConfig() {
  const saved = await chrome.storage.local.get(DEFAULT_CONFIG);
  return { ...DEFAULT_CONFIG, ...saved };
}

async function postSyncToTarget(cleanUrl, items, cfg, allowRelogin = true, provider = 'wellhub', timeoutMs = 8000) {
  const resp = await fetch(`${cleanUrl}/api/partners/wellhub/extension-sync`, {
    method: 'POST',
    credentials: 'include',
    signal: AbortSignal.timeout(timeoutMs),
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ provider, items }),
  });

  if (resp.status === 401 && allowRelogin && cfg.username && cfg.password) {
    const loginResp = await fetch(`${cleanUrl}/api/auth/login`, {
      method: 'POST',
      credentials: 'include',
      signal: AbortSignal.timeout(timeoutMs),
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: cfg.username,
        password: cfg.password,
        rememberSession: true,
      }),
    });
    if (!loginResp.ok) {
      throw new Error('Falha ao autenticar no sistema Oxigênio (verifique usuário/senha).');
    }
    return postSyncToTarget(cleanUrl, items, cfg, false, provider, timeoutMs);
  }

  if (!resp.ok) {
    const err = await resp.json().catch(() => ({}));
    const e = new Error(err.error || `Erro HTTP ${resp.status} ao sincronizar.`);
    e.status = resp.status;
    throw e;
  }

  return resp.json();
}

async function postSync(baseUrl, items, cfg, allowRelogin = true, provider = 'wellhub') {
  const cleanUrl = String(baseUrl || DEFAULT_CONFIG.apiUrl).replace(/\/+$/, '');
  const isLocal = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(cleanUrl);
  if (!isLocal) {
    try {
      return await postSyncToTarget('http://localhost:3000', items, cfg, allowRelogin, provider, 1500);
    } catch {
      // Se o servidor não estiver local ou sem sessão local, segue para a URL configurada
    }
  }
  return postSyncToTarget(cleanUrl, items, cfg, allowRelogin, provider, 8000);
}

const WELLHUB_URL = 'https://partners.gympass.com/new/validation/5d1c1ebf-fc65-4526-86e7-7257621cd470';
const TOTALPASS_URL = 'https://booking.totalpass.com/br/check-ins';
const GMAIL_TOTALPASS_SEARCH_URL = 'https://mail.google.com/mail/u/0/#search/totalpass+newer_than%3A1d';
const isWellhubTab = (url = '') => /partners\.(gympass|wellhub)\.com\/(new\/)?validation\//i.test(url);
const isAnyWellhubTab = (url = '') => /(partners|auth)\.(gympass|wellhub)\.com/i.test(url);
const isTotalpassTab = (url = '') => /booking\.totalpass\.com\/br\/check-ins/i.test(url);
const isAnyTotalpassTab = (url = '') => /booking\.totalpass\.com/i.test(url);
const isGmailTab = (url = '') => /mail\.google\.com/i.test(url);

let tempGmailTabId = null;
let gmailPollTimer = null;
let lastAutoOpenWellhubAt = 0;
let lastAutoOpenTotalpassAt = 0;

async function startGmailTotalpassLookup() {
  if (gmailPollTimer) {
    clearInterval(gmailPollTimer);
    gmailPollTimer = null;
  }
  const tabs = await chrome.tabs.query({});
  let gmailTab = tabs.find((t) => isGmailTab(t.url || ''));
  if (!gmailTab) {
    gmailTab = await chrome.tabs.create({ url: GMAIL_TOTALPASS_SEARCH_URL, active: false });
    tempGmailTabId = gmailTab?.id || null;
  } else {
    tempGmailTabId = null;
  }

  let attempts = 0;
  gmailPollTimer = setInterval(async () => {
    attempts += 1;
    if (attempts > 36) {
      clearInterval(gmailPollTimer);
      gmailPollTimer = null;
      return;
    }
    const allTabs = await chrome.tabs.query({});
    const target = allTabs.find((t) => isGmailTab(t.url || ''));
    if (target?.id) {
      chrome.tabs.sendMessage(target.id, { type: 'OXIGENIO_FIND_TOTALPASS_LINK' }).catch(() => {});
    }
  }, 2500);
}

async function checkRequiredTabs() {
  const cfg = await getConfig();
  const tabs = await chrome.tabs.query({});
  let wellhubOpen = false;
  let totalpassOpen = false;
  for (const t of tabs) {
    const u = t.url || '';
    const isPartner = isWellhubTab(u) || isTotalpassTab(u);
    if (isWellhubTab(u)) wellhubOpen = true;
    if (isTotalpassTab(u)) totalpassOpen = true;
    if (isPartner && t.id && t.autoDiscardable !== false) {
      chrome.tabs.update(t.id, { autoDiscardable: false }).catch(() => {});
    }
  }
  const missing = cfg.enabled && (!wellhubOpen || !totalpassOpen);
  await chrome.action.setBadgeText({ text: missing ? '!' : '' }).catch(() => {});
  if (missing) {
    await chrome.action.setBadgeBackgroundColor({ color: '#dc2626' }).catch(() => {});
  }
  return { enabled: cfg.enabled, wellhubOpen, totalpassOpen };
}

async function tickPartnerTabs() {
  const cfg = await getConfig();
  if (!cfg.enabled) return;
  const tabs = await chrome.tabs.query({});
  for (const t of tabs) {
    if (!t.id) continue;
    const u = t.url || '';
    if (isWellhubTab(u) || isTotalpassTab(u)) {
      if (t.autoDiscardable !== false) {
        chrome.tabs.update(t.id, { autoDiscardable: false }).catch(() => {});
      }
      chrome.tabs.sendMessage(t.id, { type: 'OXIGENIO_TICK_SCAN' }).catch(() => {});
    }
  }
}

chrome.alarms?.create?.('oxigenio_partner_tick', { periodInMinutes: 0.5 });
chrome.alarms?.onAlarm?.addListener((alarm) => {
  if (alarm?.name === 'oxigenio_partner_tick') {
    tickPartnerTabs().catch(() => {});
    ensurePartnerTabsOpen().catch(() => {});
  }
});
setInterval(() => {
  tickPartnerTabs().catch(() => {});
  ensurePartnerTabsOpen().catch(() => {});
}, 2500);

chrome.tabs?.onCreated?.addListener(() => checkRequiredTabs().catch(() => {}));
chrome.tabs?.onRemoved?.addListener(() => {
  checkRequiredTabs().catch(() => {});
  setTimeout(() => ensurePartnerTabsOpen().catch(() => {}), 3000);
});
chrome.tabs?.onUpdated?.addListener((_tabId, info) => {
  if (info.url || info.status === 'complete') checkRequiredTabs().catch(() => {});
});
checkRequiredTabs().catch(() => {});

async function ensurePartnerTabsOpen() {
  const cfg = await getConfig();
  if (!cfg.enabled || cfg.autoOpenPartnerTabs === false) return;
  const tabs = await chrome.tabs.query({});
  const hasAnyWellhub = tabs.some((t) => isAnyWellhubTab(t.url || ''));
  const hasAnyTotalpass = tabs.some((t) => isAnyTotalpassTab(t.url || ''));
  const now = Date.now();

  if (!hasAnyWellhub && now - lastAutoOpenWellhubAt > 30_000) {
    lastAutoOpenWellhubAt = now;
    await chrome.tabs.create({ url: WELLHUB_URL, active: false }).catch(() => {});
  }
  if (!hasAnyTotalpass && now - lastAutoOpenTotalpassAt > 30_000) {
    lastAutoOpenTotalpassAt = now;
    await chrome.tabs.create({ url: TOTALPASS_URL, active: false }).catch(() => {});
  }
}

chrome.runtime?.onStartup?.addListener(() => {
  setTimeout(() => {
    ensurePartnerTabsOpen().catch(() => {});
  }, 6000);
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.type === 'CHECK_PARTNER_TABS') {
    checkRequiredTabs()
      .then((res) => sendResponse(res))
      .catch(() => sendResponse({ enabled: true, wellhubOpen: true, totalpassOpen: true }));
    return true;
  }
  if (message?.type === 'OPEN_PARTNER_TAB') {
    const url = message.provider === 'totalpass' ? TOTALPASS_URL : WELLHUB_URL;
    chrome.tabs.create({ url }).then(() => sendResponse({ ok: true })).catch(() => sendResponse({ ok: false }));
    return true;
  }
  if (message?.type === 'TOTALPASS_LOGIN_REQUESTED') {
    setTimeout(() => {
      startGmailTotalpassLookup().catch(() => {});
    }, 3500);
    sendResponse({ ok: true });
    return false;
  }
  if (message?.type === 'TOTALPASS_MAGIC_LINK' && message.url) {
    if (gmailPollTimer) {
      clearInterval(gmailPollTimer);
      gmailPollTimer = null;
    }
    (async () => {
      const tabs = await chrome.tabs.query({});
      const tpTab = tabs.find((t) => isAnyTotalpassTab(t.url || ''));
      if (tpTab?.id) {
        await chrome.tabs.update(tpTab.id, { url: message.url });
      } else {
        await chrome.tabs.create({ url: message.url });
      }
      if (tempGmailTabId) {
        const closeId = tempGmailTabId;
        tempGmailTabId = null;
        setTimeout(() => chrome.tabs.remove(closeId).catch(() => {}), 1500);
      }
      sendResponse({ ok: true });
    })().catch(() => sendResponse({ ok: false }));
    return true;
  }
  if (message?.type !== 'WELLHUB_SYNC_CHECKINS') return false;

  (async () => {
    const cfg = await getConfig();
    if (!cfg.enabled) {
      sendResponse({ ok: false, skipped: true });
      return;
    }
    const items = Array.isArray(message.items) ? message.items : [];
    const provider = message.provider === 'totalpass' ? 'totalpass' : 'wellhub';
    if (!items.length) {
      sendResponse({ ok: true, syncedCount: 0, matched: [], unmatched: [] });
      return;
    }

    const result = await postSync(cfg.apiUrl, items, cfg, true, provider);
    await chrome.storage.local.set({
      lastSyncAt: new Date().toLocaleTimeString('pt-BR'),
      lastError: '',
      lastMatched: (result.matched || []).slice(0, 15),
      lastUnmatched: (result.unmatched || []).slice(0, 15),
    });
    sendResponse(result);
  })().catch(async (err) => {
    await chrome.storage.local.set({
      lastSyncAt: new Date().toLocaleTimeString('pt-BR'),
      lastError: err?.message || 'Erro desconhecido ao sincronizar.',
    });
    sendResponse({ ok: false, error: err?.message || 'Erro ao sincronizar.' });
  });

  return true;
});
