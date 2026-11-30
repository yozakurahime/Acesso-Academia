const DEFAULT_CONFIG = {
  enabled: true,
  autoConfirm: true,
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

const WELLHUB_URL = 'https://partners.gympass.com/validation/academia-oxigenio--3';
const TOTALPASS_URL = 'https://booking.totalpass.com/br/check-ins';
const isWellhubTab = (url = '') => /partners\.(gympass|wellhub)\.com\/(new\/)?validation\//i.test(url);
const isTotalpassTab = (url = '') => /booking\.totalpass\.com\/br\/check-ins/i.test(url);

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
  if (alarm?.name === 'oxigenio_partner_tick') tickPartnerTabs().catch(() => {});
});
setInterval(() => {
  tickPartnerTabs().catch(() => {});
}, 2500);

chrome.tabs?.onCreated?.addListener(() => checkRequiredTabs().catch(() => {}));
chrome.tabs?.onRemoved?.addListener(() => checkRequiredTabs().catch(() => {}));
chrome.tabs?.onUpdated?.addListener((_tabId, info) => {
  if (info.url || info.status === 'complete') checkRequiredTabs().catch(() => {});
});
checkRequiredTabs().catch(() => {});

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
