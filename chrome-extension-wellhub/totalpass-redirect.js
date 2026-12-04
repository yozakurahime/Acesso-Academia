(() => {
  const TARGET_URL = 'https://booking.totalpass.com/br/check-ins';
  const isHomePath = () => /^\/br(\/(home|dashboard)?)?\/?$/i.test(location.pathname);

  let redirected = false;
  let loginSubmitted = false;
  let emailWatchNotified = false;
  let timer = null;

  function setReactInputValue(input, value) {
    if (!input) return;
    const proto = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value');
    if (proto?.set) {
      proto.set.call(input, value);
    } else {
      input.value = value;
    }
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
  }

  function hasCaptchaGate() {
    return Boolean(document.querySelector(
      'iframe[src*="recaptcha"], iframe[src*="hcaptcha"], iframe[src*="turnstile"], .g-recaptcha, .cf-turnstile, [data-sitekey]',
    ));
  }

  function findSubmitButton() {
    const direct = document.querySelector('button[type="submit"], input[type="submit"], form button:not([type="button"])');
    if (direct && !direct.disabled) return direct;
    const buttons = Array.from(document.querySelectorAll('form button, button'));
    return buttons.find((b) => !b.disabled && /^(continuar|entrar|acessar|enviar|avan[çc]ar|pr[óo]ximo|receber|login|sign in|continue|next)$/i.test((b.textContent || '').trim())) || null;
  }

  async function tryAutoLogin() {
    const emailInput = document.querySelector('input[type="email"], input[name*="email" i], input[placeholder*="e-mail" i], input[placeholder*="email" i]');
    const passInput = document.querySelector('input[type="password"]');
    const bodyText = String(document.body?.innerText || '').toLowerCase();
    const isLinkSentScreen = /enviamos um link|verifique seu e-?mail|link de acesso|check your email|magic link/i.test(bodyText);

    if (isLinkSentScreen && !emailWatchNotified) {
      emailWatchNotified = true;
      const data = await chrome.storage.local.get({ totalpassAutoLogin: true, totalpassLoginRequestedAt: 0 });
      if (data.totalpassAutoLogin !== false && Date.now() - Number(data.totalpassLoginRequestedAt || 0) > 15000) {
        await chrome.storage.local.set({ totalpassLoginRequestedAt: Date.now() });
        chrome.runtime.sendMessage({ type: 'TOTALPASS_LOGIN_REQUESTED' }).catch(() => {});
      }
      return false;
    }

    if (!emailInput || loginSubmitted) return false;
    if (hasCaptchaGate()) return false;

    const data = await chrome.storage.local.get({
      totalpassAutoLogin: true,
      totalpassEmail: '',
      totalpassPassword: '',
      totalpassLoginRequestedAt: 0,
    });
    if (data.totalpassAutoLogin === false || !data.totalpassEmail) {
      return false;
    }
    if (passInput && !data.totalpassPassword) {
      return false;
    }
    if (Date.now() - Number(data.totalpassLoginRequestedAt || 0) < 90_000) {
      return false;
    }

    const submitBtn = findSubmitButton();
    if (!submitBtn || submitBtn.disabled) return false;

    loginSubmitted = true;
    setReactInputValue(emailInput, data.totalpassEmail);
    if (passInput && data.totalpassPassword) {
      setReactInputValue(passInput, data.totalpassPassword);
    }
    await chrome.storage.local.set({ totalpassLoginRequestedAt: Date.now() });
    setTimeout(() => {
      submitBtn.click();
      chrome.runtime.sendMessage({ type: 'TOTALPASS_LOGIN_REQUESTED' }).catch(() => {});
    }, 300);
    return true;
  }

  function tryRedirect() {
    if (redirected) return true;
    const hasLoginInput = Boolean(document.querySelector('input[type="password"], input[type="email"]'));
    if (hasLoginInput) {
      tryAutoLogin().catch(() => {});
      return false;
    }

    if (!isHomePath()) {
      tryAutoLogin().catch(() => {});
      return false;
    }

    const checkinsLink = document.querySelector('a[href*="/check-ins"]');
    if (!checkinsLink) return false;

    redirected = true;
    if (timer) clearInterval(timer);
    window.location.replace(TARGET_URL);
    return true;
  }

  if (!tryRedirect()) {
    timer = setInterval(tryRedirect, 1000);
    setTimeout(() => {
      if (timer) clearInterval(timer);
    }, 180_000);
  }
})();
