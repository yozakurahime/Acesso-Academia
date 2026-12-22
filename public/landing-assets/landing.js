const CLASSES_PREVIEW = 8;

function formatBrl(cents) {
  return (Number(cents || 0) / 100).toLocaleString('pt-BR', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

function periodUnit(days) {
  const d = Number(days || 30);
  if (d >= 360) return 'ano';
  if (d >= 175) return 'semestre';
  if (d >= 85) return 'trimestre';
  if (d >= 55) return 'bimestre';
  if (d === 1) return 'dia';
  if (d >= 25 && d <= 35) return 'mês';
  return `${d} dias`;
}

function planCategory(days) {
  const d = Number(days || 30);
  if (d <= 35) return 'mensal';
  if (d <= 120) return 'pacote';
  return 'anual';
}

function escapeText(str) {
  return String(str || '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

function updateLiveGymStatus() {
  const pill = document.getElementById('liveStatusPill');
  const textEl = document.getElementById('liveStatusText');
  if (!pill || !textEl) return;

  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/Sao_Paulo',
      weekday: 'short',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).formatToParts(new Date());

    const weekday = parts.find((p) => p.type === 'weekday')?.value || '';
    const hour = Number(parts.find((p) => p.type === 'hour')?.value || 0);
    const minute = Number(parts.find((p) => p.type === 'minute')?.value || 0);
    const totalMin = hour * 60 + minute;

    const isSun = weekday === 'Sun';
    const isSat = weekday === 'Sat';
    const isOpen = isSun
      ? false
      : isSat
        ? (totalMin >= 7 * 60 && totalMin < 12 * 60)
        : (totalMin >= 5 * 60 && totalMin < 22 * 60);

    pill.classList.toggle('is-open', isOpen);
    if (isOpen) {
      textEl.textContent = isSat ? 'Aberta agora, até as 12h' : 'Aberta agora, até as 22h';
    } else if (isSun || (isSat && totalMin >= 12 * 60)) {
      textEl.textContent = 'Fechada agora. Abre segunda às 5h';
    } else if (isSat && totalMin < 7 * 60) {
      textEl.textContent = 'Fechada agora. Abre hoje às 7h';
    } else {
      textEl.textContent = totalMin < 5 * 60
        ? 'Fechada agora. Abre hoje às 5h'
        : (weekday === 'Fri' ? 'Fechada agora. Abre sábado às 7h' : 'Fechada agora. Abre amanhã às 5h');
    }

    const dayGroup = isSun ? 'sunday' : isSat ? 'saturday' : 'weekday';
    const todayRow = document.querySelector(`#hoursList li[data-day-group="${dayGroup}"]`);
    todayRow?.classList.add('is-today');
    // Posição do marcador "agora" na barra, que vai das 5h às 22h.
    if (totalMin >= 5 * 60 && totalMin <= 22 * 60) {
      todayRow?.style.setProperty('--agora', String(totalMin / 60));
      todayRow?.classList.add('has-now');
    }
  } catch {
    // Fallback estático mantido.
  }
}

function initMobileMenu() {
  const btn = document.getElementById('mobileMenuBtn');
  const drawer = document.getElementById('mobileNavDrawer');
  if (!btn || !drawer) return;

  const setOpen = (open) => {
    drawer.classList.toggle('hidden', !open);
    btn.setAttribute('aria-expanded', open ? 'true' : 'false');
    btn.setAttribute('aria-label', open ? 'Fechar menu' : 'Abrir menu');
  };

  btn.addEventListener('click', () => {
    const isHidden = drawer.classList.contains('hidden');
    setOpen(isHidden);
  });

  drawer.addEventListener('click', (e) => {
    if (e.target.closest('a')) setOpen(false);
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !drawer.classList.contains('hidden')) setOpen(false);
  });
}

function renderInteractivePlans(plans) {
  const grid = document.getElementById('plansGrid');
  const filterWrap = document.getElementById('plansFilter');
  if (!grid || !Array.isArray(plans) || plans.length === 0) return;

  let activeFilter = 'all';

  const render = () => {
    const visible = plans.filter((p) => activeFilter === 'all' || planCategory(p.duration_days) === activeFilter);
    grid.innerHTML = visible.map((p) => {
      const cleanName = String(p.name || 'Plano').trim();
      const isFeatured = /muscula[cç][aã]o\s+completo\s*\(mensal\)/i.test(cleanName);
      const unit = periodUnit(p.duration_days);
      const priceStr = formatBrl(p.price_cents);
      const tag = isFeatured ? 'Mais procurado' : (p.duration_days >= 360 ? 'Anual' : Number(p.duration_days) === 1 ? 'Avulso' : (p.duration_days >= 55 ? `${p.duration_days} dias` : 'Mensal'));
      const enrollHref = `/matricula?plan=${encodeURIComponent(p.id)}`;
      return `
        <article class="plan-card glass${isFeatured ? ' featured' : ''}">
          <span class="plan-tag">${escapeText(tag)}</span>
          <h3>${escapeText(cleanName)}</h3>
          <div class="plan-price">R$ ${escapeText(priceStr)} <span>/ ${escapeText(unit)}</span></div>
          <p class="plan-desc">Sem taxa de matrícula e sem fidelidade.</p>
          <a class="btn ${isFeatured ? 'btn-primary' : 'btn-secondary'}" href="${enrollHref}">Matricular online</a>
        </article>
      `;
    }).join('');
  };

  if (filterWrap) {
    filterWrap.hidden = false;
    filterWrap.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-plan-filter]');
      if (!btn) return;
      activeFilter = btn.dataset.planFilter || 'all';
      filterWrap.querySelectorAll('[data-plan-filter]').forEach((b) => {
        const isAct = b.dataset.planFilter === activeFilter;
        b.setAttribute('aria-pressed', String(isAct));
      });
      render();
      moveThumb(filterWrap);
    });
  }

  render();
  if (filterWrap) initThumb(filterWrap);
}

function renderInteractiveClasses(classes) {
  const grid = document.getElementById('classesGrid');
  const filterWrap = document.getElementById('classesFilter');
  if (!grid || !Array.isArray(classes) || classes.length === 0) return;

  const modalityNames = [...new Set(classes.map((c) => String(c.modality_name || 'Modalidade').trim()))];
  let activeModality = 'all';
  let showAll = false;
  const moreBtn = document.getElementById('classesMore');

  const render = () => {
    const visible = classes.filter((c) => activeModality === 'all' || String(c.modality_name || 'Modalidade').trim() === activeModality);
    const shown = showAll ? visible : visible.slice(0, CLASSES_PREVIEW);
    if (moreBtn) {
      moreBtn.hidden = shown.length === visible.length;
      moreBtn.textContent = `Mostrar todas as ${visible.length} turmas`;
    }
    grid.innerHTML = shown.map((c) => {
      const modName = String(c.modality_name || 'Modalidade').trim();
      const spots = c.spots_left;
      const closed = Number(c.allow_new_enrollments ?? 1) === 0;
      let badgeClass = 'is-open';
      let badgeText = 'Vagas disponíveis';
      if (c.online_enrollment_mode === 'reception_only') {
        badgeClass = 'is-low';
        badgeText = 'Consultar recepção';
      } else if (closed || spots === 0) {
        badgeClass = 'is-full';
        badgeText = 'Turma lotada';
      } else if (Number.isFinite(spots)) {
        badgeClass = spots <= 3 ? 'is-low' : 'is-open';
        badgeText = `${spots} ${spots === 1 ? 'vaga' : 'vagas'}`;
      }
      const actionHref = (closed || spots === 0 || c.online_enrollment_mode === 'reception_only')
        ? `https://wa.me/5562981020169?text=${encodeURIComponent(`Olá! Gostaria de consultar vaga na turma ${c.name} (${c.schedule || ''}).`)}`
        : `/matricula`;
      const isWa = actionHref.startsWith('https://wa.me');
      return `
        <article class="class-row">
          <div class="class-name"><h3>${escapeText(c.name)}</h3><p>${escapeText(modName)}</p></div>
          <p class="class-schedule">${escapeText(c.schedule || 'Horário a confirmar')}</p>
          <span class="spots-badge ${badgeClass}">${escapeText(badgeText)}</span>
          <a class="btn btn-secondary btn-sm" href="${actionHref}"${isWa ? ' target="_blank" rel="noopener"' : ''}>${isWa ? 'Consultar' : 'Matricular'}</a>
        </article>
      `;
    }).join('');
  };

  moreBtn?.addEventListener('click', () => {
    showAll = true;
    render();
    // O botão some: leva o foco para a primeira turma recém-exibida.
    grid.children[CLASSES_PREVIEW]?.querySelector('a')?.focus({ preventScroll: true });
  });

  if (filterWrap && modalityNames.length > 0) {
    filterWrap.hidden = false;
    filterWrap.innerHTML = [
      '<button type="button" class="filter" aria-pressed="true" data-class-filter="all">Todas</button>',
      ...modalityNames.map((m) => `<button type="button" class="filter" aria-pressed="false" data-class-filter="${escapeText(m)}">${escapeText(m)}</button>`),
    ].join('');
    filterWrap.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-class-filter]');
      if (!btn) return;
      activeModality = btn.dataset.classFilter || 'all';
      showAll = false;
      filterWrap.querySelectorAll('[data-class-filter]').forEach((b) => {
        const isAct = b.dataset.classFilter === activeModality;
        b.setAttribute('aria-pressed', String(isAct));
      });
      render();
      moveThumb(filterWrap);
    });
  }

  render();
  if (filterWrap) initThumb(filterWrap);
}

// Marcador que desliza até o filtro ativo.
function moveThumb(wrap) {
  const thumb = wrap.querySelector('.filter-thumb');
  const active = wrap.querySelector('[aria-pressed="true"]');
  if (!thumb || !active) return;
  thumb.style.width = `${active.offsetWidth}px`;
  thumb.style.height = `${active.offsetHeight}px`;
  thumb.style.transform = `translate(${active.offsetLeft}px, ${active.offsetTop}px)`;
}

function initThumb(wrap) {
  if (wrap.querySelector('.filter-thumb')) return;
  const thumb = document.createElement('span');
  thumb.className = 'filter-thumb';
  wrap.prepend(thumb);
  wrap.classList.add('has-thumb');
  moveThumb(wrap);
  new ResizeObserver(() => moveThumb(wrap)).observe(wrap);
}

const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

function initReveal() {
  if (reducedMotion || !('IntersectionObserver' in window)) return;
  const observer = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      entry.target.classList.remove('is-waiting');
      observer.unobserve(entry.target);
    }
  }, { rootMargin: '0px 0px -8% 0px' });
  document.querySelectorAll('[data-reveal]').forEach((el) => {
    // Só esconde o que ainda está abaixo da tela: nada pisca nem some sem JS.
    if (el.getBoundingClientRect().top < window.innerHeight) return;
    el.classList.add('is-waiting');
    observer.observe(el);
  });
}

// A barra rola até o lugar ao abrir a página e continua rolando com a rolagem.
async function initBarbell() {
  const canvas = document.getElementById('heroCanvas');
  const stage = document.getElementById('heroStage');
  if (!canvas || !stage || reducedMotion || navigator.connection?.saveData) return;

  const small = window.matchMedia('(max-width: 860px)').matches;
  const [prefix, step] = small ? ['p', 2] : ['g', 1];
  const REST = 20;
  const LAST = small ? 34 : 35;
  const urls = [];
  for (let i = 0; i <= LAST; i += step) urls.push(`/landing-assets/barra/${prefix}${String(i).padStart(2, '0')}.webp`);

  let frames;
  try {
    frames = await Promise.all(urls.map(async (src) => {
      const img = new Image();
      img.src = src;
      await img.decode();
      return img;
    }));
  } catch {
    return; // Fica a imagem parada.
  }

  canvas.width = frames[0].naturalWidth;
  canvas.height = frames[0].naturalHeight;
  const ctx = canvas.getContext('2d');
  let drawn = -1;
  const draw = (pos) => {
    const index = Math.max(0, Math.min(frames.length - 1, Math.round(pos / step)));
    if (index === drawn) return;
    drawn = index;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(frames[index], 0, 0);
  };
  const target = () => {
    const progress = Math.min(1, Math.max(0, window.scrollY / (stage.offsetHeight * 0.9)));
    return REST + (LAST - REST) * progress;
  };

  draw(0);
  stage.classList.add('is-rolling');

  let pos = 0;
  let running = false;
  let introStart = null;
  const tick = (now) => {
    const goal = target();
    if (introStart === null) introStart = now;
    const t = Math.min(1, (now - introStart) / 1900);
    if (t < 1) {
      pos = goal * (1 - (1 - t) ** 3);
    } else {
      pos += (goal - pos) * 0.14;
    }
    draw(pos);
    if (t < 1 || Math.abs(goal - pos) > 0.05) {
      requestAnimationFrame(tick);
    } else {
      running = false;
    }
  };
  const start = () => {
    if (running) return;
    running = true;
    requestAnimationFrame(tick);
  };
  window.addEventListener('scroll', start, { passive: true });
  start();
}

// Vidro líquido: a borda do painel desvia o que está atrás, como uma lente.
// Só o Chromium aceita filtro SVG em backdrop-filter; nos demais fica o vidro fosco do CSS.
function initLiquidGlass() {
  const isChromium = navigator.userAgentData?.brands?.some((b) => b.brand === 'Chromium');
  if (!isChromium || window.matchMedia('(prefers-reduced-transparency: reduce)').matches) return;

  const NS = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('width', '0');
  svg.setAttribute('height', '0');
  svg.setAttribute('aria-hidden', 'true');
  svg.style.position = 'absolute';
  document.body.append(svg);

  const buildMap = (w, h, radius) => {
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    const image = ctx.createImageData(w, h);
    const band = Math.min(26, h / 2);
    const r = Math.min(radius, w / 2, h / 2);
    for (let y = 0; y < h; y += 1) {
      for (let x = 0; x < w; x += 1) {
        const px = x + 0.5 - w / 2;
        const py = y + 0.5 - h / 2;
        const qx = Math.abs(px) - (w / 2 - r);
        const qy = Math.abs(py) - (h / 2 - r);
        const cx = Math.max(qx, 0);
        const cy = Math.max(qy, 0);
        const corner = Math.hypot(cx, cy);
        const depth = r - corner - Math.min(Math.max(qx, qy), 0);
        const force = Math.max(0, 1 - depth / band) ** 2;
        let nx = 0;
        let ny = 0;
        if (corner > 0) {
          nx = (cx / corner) * Math.sign(px);
          ny = (cy / corner) * Math.sign(py);
        } else if (qx > qy) {
          nx = Math.sign(px);
        } else {
          ny = Math.sign(py);
        }
        const i = (y * w + x) * 4;
        image.data[i] = 128 - nx * force * 127;
        image.data[i + 1] = 128 - ny * force * 127;
        image.data[i + 2] = 128;
        image.data[i + 3] = 255;
      }
    }
    ctx.putImageData(image, 0, 0);
    return canvas.toDataURL();
  };

  document.querySelectorAll('[data-liquid]').forEach((el, n) => {
    const id = `vidro-${n}`;
    const filter = document.createElementNS(NS, 'filter');
    filter.id = id;
    for (const [k, v] of Object.entries({ x: 0, y: 0, filterUnits: 'userSpaceOnUse', primitiveUnits: 'userSpaceOnUse', 'color-interpolation-filters': 'sRGB' })) filter.setAttribute(k, v);
    const map = document.createElementNS(NS, 'feImage');
    map.setAttribute('result', 'mapa');
    const move = document.createElementNS(NS, 'feDisplacementMap');
    for (const [k, v] of Object.entries({ in: 'SourceGraphic', in2: 'mapa', scale: 70, xChannelSelector: 'R', yChannelSelector: 'G' })) move.setAttribute(k, v);
    filter.append(map, move);
    svg.append(filter);

    let timer;
    const update = () => {
      const w = Math.round(el.offsetWidth);
      const h = Math.round(el.offsetHeight);
      if (!w || !h) return;
      for (const node of [filter, map]) {
        node.setAttribute('width', w);
        node.setAttribute('height', h);
      }
      map.setAttribute('href', buildMap(w, h, parseFloat(getComputedStyle(el).borderTopLeftRadius) || 0));
      el.style.backdropFilter = `blur(5px) url(#${id}) saturate(1.5)`;
    };
    update();
    new ResizeObserver(() => {
      clearTimeout(timer);
      timer = setTimeout(update, 120);
    }).observe(el);
  });
}

updateLiveGymStatus();
initMobileMenu();
initReveal();
initLiquidGlass();
if (document.readyState === 'complete') initBarbell();
else window.addEventListener('load', initBarbell, { once: true });

(async () => {
  try {
    const res = await fetch('/api/public/enrollment-options', { cache: 'no-store' });
    if (res.ok) {
      const data = await res.json();
      renderInteractivePlans(data?.plans);
      renderInteractiveClasses(data?.classes);
      return;
    }
  } catch {
    // Tenta fallback para /api/public/plans abaixo.
  }

  try {
    const res = await fetch('/api/public/plans', { cache: 'no-store' });
    if (!res.ok) return;
    const data = await res.json();
    renderInteractivePlans(data?.plans);
  } catch {
    // Mantém os cards estáticos de fallback.
  }
})();
