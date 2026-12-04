(() => {
  if (/\/(new\/)?validation\//i.test(location.pathname)) return;

  let lastStepSignature = '';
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
    const direct = document.querySelector('button[type="submit"], input[type="submit"]');
    if (direct && !direct.disabled) return direct;
    const buttons = Array.from(document.querySelectorAll('form button, button'));
    return buttons.find((b) => !b.disabled && /^(continuar|entrar|acessar|login|sign in|continue|next)$/i.test((b.textContent || '').trim())) || null;
  }

  function isAutofilled(input) {
    try {
      return Boolean(input && input.matches(':-webkit-autofill'));
    } catch {
      return false;
    }
  }

  async function tryWellhubLogin() {
    if (hasCaptchaGate()) return false;

    const emailInput = document.querySelector('input[type="email"], input[name="username"], input[name*="email" i], input[autocomplete="username"], form input[type="text"]');
    const passInput = document.querySelector('input[type="password"]');
    if (!emailInput && !passInput) return false;

    const cfg = await chrome.storage.local.get({
      wellhubAutoLogin: true,
      wellhubEmail: '',
      wellhubPassword: '',
      wellhubLastLoginAt: 0,
    });
    if (cfg.wellhubAutoLogin === false) return false;
    if (Date.now() - Number(cfg.wellhubLastLoginAt || 0) < 45_000) return false;

    // Preenche apenas se ainda estiver vazio e configurado na extensão; caso contrário usa o preenchimento salvo do Chrome
    if (emailInput && !emailInput.value && cfg.wellhubEmail) {
      setReactInputValue(emailInput, cfg.wellhubEmail);
    }
    if (passInput && !passInput.value && cfg.wellhubPassword) {
      setReactInputValue(passInput, cfg.wellhubPassword);
    }

    const emailReady = !emailInput || Boolean(String(emailInput.value || '').trim()) || isAutofilled(emailInput);
    const passReady = !passInput || Boolean(String(passInput.value || '').trim()) || isAutofilled(passInput);
    if (!emailReady || !passReady) return false;

    const submitBtn = findSubmitButton();
    if (!submitBtn) return false;

    const sig = `${location.pathname}|${Boolean(emailInput)}|${Boolean(passInput)}`;
    if (sig === lastStepSignature) return false;
    lastStepSignature = sig;

    if (passInput) {
      await chrome.storage.local.set({ wellhubLastLoginAt: Date.now() });
    }
    setTimeout(() => {
      submitBtn.click();
    }, 400);
    return true;
  }

  // Aguarda ~1.5s para o Chrome preencher login/senha salvos antes de tentar enviar
  setTimeout(() => {
    tryWellhubLogin().catch(() => {});
    timer = setInterval(() => {
      tryWellhubLogin().catch(() => {});
    }, 1500);
    setTimeout(() => {
      if (timer) clearInterval(timer);
    }, 120_000);
  }, 1500);
})();
