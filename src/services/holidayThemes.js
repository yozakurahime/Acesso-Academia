// Calendário comemorativo de Goiânia (GO), Estado de Goiás e Brasil para a tela da catraca.

function pad2(n) {
  return String(n).padStart(2, '0');
}

export function formatIsoDate(year, month, day) {
  return `${Number(year)}-${pad2(month)}-${pad2(day)}`;
}

export function addIsoDays(isoDate, deltaDays) {
  const m = String(isoDate || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return null;
  const dt = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + Number(deltaDays || 0)));
  return formatIsoDate(dt.getUTCFullYear(), dt.getUTCMonth() + 1, dt.getUTCDate());
}

/**
 * Calcula o domingo de Páscoa no calendário gregoriano (algoritmo de Meeus/Jones/Butcher).
 */
export function computeEasterDate(year) {
  const y = Number(year);
  const a = y % 19;
  const b = Math.floor(y / 100);
  const c = y % 100;
  const d = Math.floor(b / 4);
  const e = b % 4;
  const f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4);
  const k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31);
  const day = ((h + l - 7 * m + 114) % 31) + 1;
  return formatIsoDate(y, month, day);
}

/**
 * Calcula o N-ésimo domingo de um mês (ex.: 2º domingo de maio = Dia das Mães).
 */
export function computeNthSunday(year, month, nth = 2) {
  const firstDow = new Date(Date.UTC(Number(year), Number(month) - 1, 1)).getUTCDay();
  const firstSundayDay = firstDow === 0 ? 1 : (8 - firstDow);
  const targetDay = firstSundayDay + (nth - 1) * 7;
  return formatIsoDate(year, month, targetDay);
}

export function getLocalIsoDateBrazil(now = new Date()) {
  try {
    return new Intl.DateTimeFormat('sv-SE', { timeZone: 'America/Sao_Paulo' }).format(now);
  } catch {
    return formatIsoDate(now.getFullYear(), now.getMonth() + 1, now.getDate());
  }
}

export const THEME_STYLE_PRESETS = {
  natal: {
    label: 'Natal (Vermelho, Verde e Neve)',
    logoUrl: '/oxigenio-natal.jpg',
    particleMode: 'snow',
    palette: {
      accent: '#ef4444',
      accentWarm: '#22c55e',
      orbA: 'rgba(220, 38, 38, 0.34)',
      orbB: 'rgba(22, 163, 74, 0.30)',
      bgTint: 'rgba(220, 38, 38, 0.16)',
      border: 'rgba(250, 204, 21, 0.34)',
    },
  },
  gold: {
    label: 'Festa / Dourado & Champanhe',
    logoUrl: '/oxigenio.jpg',
    particleMode: 'gold_sparks',
    palette: {
      accent: '#f59e0b',
      accentWarm: '#fde68a',
      orbA: 'rgba(245, 158, 11, 0.34)',
      orbB: 'rgba(253, 224, 71, 0.24)',
      bgTint: 'rgba(245, 158, 11, 0.15)',
      border: 'rgba(253, 224, 71, 0.38)',
    },
  },
  goiania: {
    label: 'Goiânia / Cerrado (Esmeralda & Ouro)',
    logoUrl: '/oxigenio.jpg',
    particleMode: 'gold_sparks',
    palette: {
      accent: '#10b981',
      accentWarm: '#fbbf24',
      orbA: 'rgba(16, 185, 129, 0.34)',
      orbB: 'rgba(245, 158, 11, 0.26)',
      bgTint: 'rgba(16, 185, 129, 0.15)',
      border: 'rgba(52, 211, 153, 0.36)',
    },
  },
  brasil: {
    label: 'Brasil (Verde & Amarelo)',
    logoUrl: '/oxigenio.jpg',
    particleMode: 'confetti_embers',
    palette: {
      accent: '#22c55e',
      accentWarm: '#facc15',
      orbA: 'rgba(34, 197, 94, 0.34)',
      orbB: 'rgba(250, 204, 21, 0.28)',
      bgTint: 'rgba(22, 163, 74, 0.15)',
      border: 'rgba(250, 204, 21, 0.36)',
    },
  },
  carnaval: {
    label: 'Carnaval / Energia (Roxo, Rosa & Ouro)',
    logoUrl: '/oxigenio.jpg',
    particleMode: 'confetti_embers',
    palette: {
      accent: '#d946ef',
      accentWarm: '#f59e0b',
      orbA: 'rgba(217, 70, 239, 0.34)',
      orbB: 'rgba(56, 189, 248, 0.28)',
      bgTint: 'rgba(192, 38, 211, 0.15)',
      border: 'rgba(232, 121, 249, 0.38)',
    },
  },
  rosa: {
    label: 'Rosa / Carinho (Pink & Coral)',
    logoUrl: '/oxigenio.jpg',
    particleMode: 'petals',
    palette: {
      accent: '#ec4899',
      accentWarm: '#fb7185',
      orbA: 'rgba(236, 72, 153, 0.34)',
      orbB: 'rgba(251, 113, 133, 0.26)',
      bgTint: 'rgba(236, 72, 153, 0.15)',
      border: 'rgba(244, 114, 182, 0.38)',
    },
  },
  azul_fe: {
    label: 'Azul-Real & Luz (Devoção / Paz)',
    logoUrl: '/oxigenio.jpg',
    particleMode: 'gold_sparks',
    palette: {
      accent: '#3b82f6',
      accentWarm: '#fde047',
      orbA: 'rgba(59, 130, 246, 0.34)',
      orbB: 'rgba(250, 204, 21, 0.24)',
      bgTint: 'rgba(37, 99, 235, 0.16)',
      border: 'rgba(96, 165, 250, 0.38)',
    },
  },
  junino: {
    label: 'Arraiá / São João (Fogueira & Bandeirinhas)',
    logoUrl: '/oxigenio.jpg',
    particleMode: 'confetti_embers',
    palette: {
      accent: '#f97316',
      accentWarm: '#facc15',
      orbA: 'rgba(249, 115, 22, 0.36)',
      orbB: 'rgba(234, 179, 8, 0.28)',
      bgTint: 'rgba(234, 88, 12, 0.16)',
      border: 'rgba(251, 191, 36, 0.38)',
    },
  },
  halloween: {
    label: 'Halloween (Roxo Sombrio & Abóbora)',
    logoUrl: '/oxigenio.jpg',
    particleMode: 'embers',
    palette: {
      accent: '#9333ea',
      accentWarm: '#f97316',
      orbA: 'rgba(147, 51, 234, 0.36)',
      orbB: 'rgba(249, 115, 22, 0.28)',
      bgTint: 'rgba(126, 34, 206, 0.16)',
      border: 'rgba(192, 132, 252, 0.38)',
    },
  },
  sereno: {
    label: 'Sereno (Azul-Noturno & Prata)',
    logoUrl: '/oxigenio.jpg',
    particleMode: 'gold_sparks',
    palette: {
      accent: '#64748b',
      accentWarm: '#cbd5e1',
      orbA: 'rgba(100, 116, 139, 0.30)',
      orbB: 'rgba(148, 163, 184, 0.22)',
      bgTint: 'rgba(71, 85, 105, 0.15)',
      border: 'rgba(203, 213, 225, 0.30)',
    },
  },
};

export const DEFAULT_TURNSTILE_THEME = {
  id: 'default',
  name: 'Padrão Oxigênio',
  scope: 'padrao',
  badge: '',
  greeting: '',
  logoUrl: '/oxigenio.jpg',
  particleMode: 'embers',
  palette: {
    accent: '#ff6a00',
    accentWarm: '#ff9d42',
    orbA: 'rgba(255, 130, 36, 0.34)',
    orbB: 'rgba(255, 92, 0, 0.30)',
    bgTint: 'rgba(255, 106, 0, 0.18)',
    border: 'rgba(255, 255, 255, 0.16)',
  },
  quotes: [],
};

const BUILTIN_DEFINITIONS = [
  {
    id: 'ano_novo',
    name: 'Ano Novo (Confraternização Universal)',
    scope: 'nacional',
    style: 'gold',
    badge: '🎆 Feliz Ano Novo',
    greeting: '✨ Feliz Ano Novo! Comece o ciclo com foco, saúde e energia na Oxigênio!',
    quotes: [
      'Novo ano, novas metas: cada treino conta para a sua melhor versão!',
      'Disciplina hoje garante os resultados que você quer ver o ano inteiro.',
    ],
    windowFn: (y) => [
      { start: `${y}-01-01`, end: `${y}-01-04` },
      { start: `${y}-12-27`, end: `${y}-12-31` },
    ],
  },
  {
    id: 'carnaval',
    name: 'Carnaval',
    scope: 'comemorativa',
    style: 'carnaval',
    badge: '🎭 Clima de Carnaval',
    greeting: '🎭 Carnaval com energia total! Garanta o treino antes de curtir a folia!',
    quotes: [
      'Treino em dia deixa a energia lá no alto para aproveitar o Carnaval!',
    ],
    windowFn: (y) => {
      const easter = computeEasterDate(y);
      return [{ start: addIsoDays(easter, -50), end: addIsoDays(easter, -46) }];
    },
  },
  {
    id: 'dia_mulher',
    name: 'Dia Internacional da Mulher',
    scope: 'comemorativa',
    style: 'rosa',
    badge: '💜 Dia da Mulher',
    greeting: '💐 8 de Março · Parabéns a todas as mulheres pela força, garra e inspiração!',
    quotes: [
      'Força, saúde e confiança em cada série. Feliz Dia da Mulher!',
    ],
    windowFn: (y) => [{ start: `${y}-03-08`, end: `${y}-03-08` }],
  },
  {
    id: 'pascoa',
    name: 'Sexta-feira Santa e Páscoa',
    scope: 'nacional',
    style: 'azul_fe',
    badge: '🕊️ Feliz Páscoa',
    greeting: '✨ Boa Páscoa! Saúde, paz e renovação para você e toda a sua família.',
    quotes: [
      'Equilíbrio é aproveitar os bons momentos e cuidar da saúde todo dia.',
    ],
    windowFn: (y) => {
      const easter = computeEasterDate(y);
      return [{ start: addIsoDays(easter, -2), end: easter }];
    },
  },
  {
    id: 'tiradentes',
    name: 'Tiradentes',
    scope: 'nacional',
    style: 'brasil',
    badge: '🇧🇷 Feriado de Tiradentes',
    greeting: '🇧🇷 21 de Abril · Tiradentes · Feriado também é dia de cuidar da saúde!',
    windowFn: (y) => [{ start: `${y}-04-21`, end: `${y}-04-21` }],
  },
  {
    id: 'dia_trabalho',
    name: 'Dia do Trabalhador',
    scope: 'nacional',
    style: 'gold',
    badge: '💪 1º de Maio',
    greeting: '💪 Feliz Dia do Trabalhador! Seu esforço dentro e fora da academia faz a diferença.',
    windowFn: (y) => [{ start: `${y}-05-01`, end: `${y}-05-01` }],
  },
  {
    id: 'dia_maes',
    name: 'Dia das Mães',
    scope: 'comemorativa',
    style: 'rosa',
    badge: '💐 Dia das Mães',
    greeting: '💐 Feliz Dia das Mães! Saúde, força e carinho para todas as mamães!',
    windowFn: (y) => {
      const sunday = computeNthSunday(y, 5, 2);
      return [{ start: addIsoDays(sunday, -1), end: sunday }];
    },
  },
  {
    id: 'nossa_senhora_auxiliadora',
    name: 'Padroeira de Goiânia (N. Sra. Auxiliadora)',
    scope: 'goiania',
    style: 'azul_fe',
    badge: '🙏 Padroeira de Goiânia',
    greeting: '🙏 24 de Maio · Dia de N. Sra. Auxiliadora, Padroeira de Goiânia!',
    quotes: [
      'Feriado municipal em Goiânia: confira o funcionamento especial nos avisos ao lado.',
    ],
    windowFn: (y) => [{ start: `${y}-05-24`, end: `${y}-05-24` }],
  },
  {
    id: 'corpus_christi',
    name: 'Corpus Christi',
    scope: 'goiania',
    style: 'azul_fe',
    badge: '🕊️ Corpus Christi',
    greeting: '🕊️ Corpus Christi · Bom feriado e excelente treino na Academia Oxigênio!',
    windowFn: (y) => {
      const cc = addIsoDays(computeEasterDate(y), 60);
      return [{ start: cc, end: cc }];
    },
  },
  {
    id: 'namorados',
    name: 'Dia dos Namorados',
    scope: 'comemorativa',
    style: 'rosa',
    badge: '❤️ Dia dos Namorados',
    greeting: '❤️ Feliz Dia dos Namorados! Casal que treina junto evolui junto!',
    windowFn: (y) => [{ start: `${y}-06-12`, end: `${y}-06-12` }],
  },
  {
    id: 'sao_joao',
    name: 'São João / Arraiá Goiano',
    scope: 'comemorativa',
    style: 'junino',
    badge: '🔥 Clima de Arraiá',
    greeting: '🔥 Arraiá da Oxigênio! Muita animação e treino forte pra aquecer!',
    windowFn: (y) => [{ start: `${y}-06-23`, end: `${y}-06-24` }],
  },
  {
    id: 'fundacao_goias',
    name: 'Fundação do Estado de Goiás',
    scope: 'goias',
    style: 'goiania',
    badge: '🌿 Dia de Goiás',
    greeting: '🌿 26 de Julho · Fundação de Goiás · Orgulho da nossa terra!',
    windowFn: (y) => [{ start: `${y}-07-26`, end: `${y}-07-26` }],
  },
  {
    id: 'dia_pais',
    name: 'Dia dos Pais',
    scope: 'comemorativa',
    style: 'azul_fe',
    badge: '🏋️ Dia dos Pais',
    greeting: '🏋️ Feliz Dia dos Pais! Exemplo de força, saúde e determinação!',
    windowFn: (y) => {
      const sunday = computeNthSunday(y, 8, 2);
      return [{ start: addIsoDays(sunday, -1), end: sunday }];
    },
  },
  {
    id: 'independencia',
    name: 'Independência do Brasil',
    scope: 'nacional',
    style: 'brasil',
    badge: '🇧🇷 7 de Setembro',
    greeting: '🇧🇷 Independência do Brasil · Vamos com tudo no treino de hoje!',
    windowFn: (y) => [{ start: `${y}-09-07`, end: `${y}-09-07` }],
  },
  {
    id: 'aparecida',
    name: 'N. Sra. Aparecida e Dia das Crianças',
    scope: 'nacional',
    style: 'azul_fe',
    badge: '✨ 12 de Outubro',
    greeting: '✨ 12 de Outubro · N. Sra. Aparecida e Dia das Crianças! Saúde e alegria!',
    windowFn: (y) => [{ start: `${y}-10-12`, end: `${y}-10-12` }],
  },
  {
    id: 'outubro_rosa',
    name: 'Outubro Rosa (Prevenção)',
    scope: 'comemorativa',
    style: 'rosa',
    badge: '🎗️ Outubro Rosa',
    greeting: '🎗️ Outubro Rosa · Exercício e prevenção salvam vidas. Cuide-se!',
    windowFn: (y) => [{ start: `${y}-10-18`, end: `${y}-10-20` }],
  },
  {
    id: 'aniversario_goiania',
    name: 'Aniversário de Goiânia',
    scope: 'goiania',
    style: 'goiania',
    badge: '🌳 Parabéns, Goiânia!',
    greeting: '🌳 24 de Outubro · Parabéns, Goiânia! Orgulho de treinar na capital do Cerrado!',
    quotes: [
      'Goiânia faz aniversário e quem ganha saúde é você aqui na Oxigênio!',
    ],
    windowFn: (y) => [{ start: `${y}-10-22`, end: `${y}-10-24` }],
  },
  {
    id: 'halloween',
    name: 'Halloween',
    scope: 'comemorativa',
    style: 'halloween',
    badge: '🎃 Halloween Oxigênio',
    greeting: '🎃 Treino de arrepiar na Oxigênio! Nada de preguiça hoje!',
    windowFn: (y) => [{ start: `${y}-10-30`, end: `${y}-10-31` }],
  },
  {
    id: 'finados',
    name: 'Finados',
    scope: 'nacional',
    style: 'sereno',
    badge: '🕯️ 2 de Novembro',
    greeting: '🕯️ 2 de Novembro · Finados · Respeito, paz e reflexão.',
    windowFn: (y) => [{ start: `${y}-11-02`, end: `${y}-11-02` }],
  },
  {
    id: 'proclamacao',
    name: 'Proclamação da República',
    scope: 'nacional',
    style: 'brasil',
    badge: '🇧🇷 15 de Novembro',
    greeting: '🇧🇷 15 de Novembro · Proclamação da República!',
    windowFn: (y) => [{ start: `${y}-11-15`, end: `${y}-11-15` }],
  },
  {
    id: 'novembro_azul',
    name: 'Novembro Azul (Saúde do Homem)',
    scope: 'comemorativa',
    style: 'azul_fe',
    badge: '💙 Novembro Azul',
    greeting: '💙 Novembro Azul · Saúde, treino e prevenção caminham juntos!',
    windowFn: (y) => [{ start: `${y}-11-17`, end: `${y}-11-17` }],
  },
  {
    id: 'consciencia_negra',
    name: 'Dia Nacional da Consciência Negra',
    scope: 'nacional',
    style: 'gold',
    badge: '✊🏾 Consciência Negra',
    greeting: '✊🏾 20 de Novembro · Dia Nacional da Consciência Negra · Respeito e união.',
    windowFn: (y) => [{ start: `${y}-11-20`, end: `${y}-11-20` }],
  },
  {
    id: 'natal',
    name: 'Natal',
    scope: 'nacional',
    style: 'natal',
    badge: '🎄 Clima de Natal',
    greeting: '🎄 Feliz Natal! Saúde, alegria e ótimos treinos na Academia Oxigênio!',
    quotes: [
      'Presente de Natal pra você mesmo: terminar o ano forte e com saúde!',
      'Em dezembro o ritmo não para: cada treino renova a sua energia!',
    ],
    windowFn: (y) => [{ start: `${y}-12-01`, end: `${y}-12-26` }],
  },
];

function hydrateTheme(def, windowObj = null) {
  const preset = THEME_STYLE_PRESETS[def.style] || THEME_STYLE_PRESETS.gold;
  return {
    id: def.id,
    name: def.name,
    scope: def.scope || 'comemorativa',
    style: def.style || 'gold',
    badge: def.badge || def.name,
    greeting: def.greeting || '',
    logoUrl: def.logoUrl || preset.logoUrl || '/oxigenio.jpg',
    particleMode: preset.particleMode || 'embers',
    palette: preset.palette,
    quotes: Array.isArray(def.quotes) ? def.quotes : [],
    startDate: windowObj?.start || def.startDate || null,
    endDate: windowObj?.end || def.endDate || null,
    isCustom: Boolean(def.isCustom),
  };
}

export function parseCustomTurnstileThemes(rawJson) {
  if (!rawJson) return [];
  let parsed = rawJson;
  if (typeof rawJson === 'string') {
    try {
      parsed = JSON.parse(rawJson);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(parsed)) return [];
  const out = [];
  for (const item of parsed) {
    if (!item || typeof item !== 'object') continue;
    const name = String(item.name || '').trim().slice(0, 80);
    const startDate = String(item.startDate || '').trim();
    const endDate = String(item.endDate || startDate).trim();
    if (!name || !/^\d{4}-\d{2}-\d{2}$/.test(startDate) || !/^\d{4}-\d{2}-\d{2}$/.test(endDate)) continue;
    const rawId = String(item.id || '').trim() || `custom_${startDate}_${name.toLowerCase().replace(/[^a-z0-9]+/g, '_').slice(0, 24)}`;
    const style = Object.hasOwn(THEME_STYLE_PRESETS, item.style) ? item.style : 'gold';
    const [sDate, eDate] = startDate <= endDate ? [startDate, endDate] : [endDate, startDate];
    out.push({
      id: rawId,
      name,
      scope: 'personalizada',
      style,
      badge: String(item.badge || `🎉 ${name}`).trim().slice(0, 60),
      greeting: String(item.greeting || `${name} na Academia Oxigênio! Bom treino!`).trim().slice(0, 180),
      startDate: sDate,
      endDate: eDate,
      isCustom: true,
    });
  }
  return out.slice(0, 30);
}

function windowSpanDays(startIso, endIso) {
  const s = Date.parse(`${startIso}T00:00:00Z`);
  const e = Date.parse(`${endIso}T00:00:00Z`);
  if (!Number.isFinite(s) || !Number.isFinite(e)) return 999;
  return Math.max(0, Math.round((e - s) / 86400000));
}

export function listTurnstileThemesForYear(settings = {}, year = null) {
  const targetYear = Number(year) || Number(getLocalIsoDateBrazil().slice(0, 4));
  const builtin = [];
  for (const def of BUILTIN_DEFINITIONS) {
    const windows = def.windowFn(targetYear);
    // Para listagem anual, mostra a janela principal do ano (ano_novo exibe 31/12-01/01 ou início/fim)
    const primary = def.id === 'ano_novo'
      ? { start: `${targetYear}-12-27`, end: `${targetYear}-12-31` }
      : windows[0];
    builtin.push(hydrateTheme(def, primary));
  }
  const custom = parseCustomTurnstileThemes(settings.turnstile_holiday_custom_json)
    .map((item) => hydrateTheme(item, { start: item.startDate, end: item.endDate }));
  return [...builtin, ...custom].sort((a, b) => String(a.startDate || '').localeCompare(String(b.startDate || '')));
}

export function resolveActiveTurnstileTheme(settings = {}, dateIso = getLocalIsoDateBrazil()) {
  const cleanDate = /^\d{4}-\d{2}-\d{2}$/.test(String(dateIso || ''))
    ? String(dateIso)
    : getLocalIsoDateBrazil();
  const modeRaw = String(settings.turnstile_theme_mode || 'auto').trim().toLowerCase();
  const mode = ['auto', 'manual', 'off'].includes(modeRaw) ? modeRaw : 'auto';
  const year = Number(cleanDate.slice(0, 4));
  const customList = parseCustomTurnstileThemes(settings.turnstile_holiday_custom_json);

  if (mode === 'off') {
    return { mode, date: cleanDate, theme: { ...DEFAULT_TURNSTILE_THEME } };
  }

  if (mode === 'manual') {
    const wantedId = String(settings.turnstile_theme_manual_id || '').trim();
    if (!wantedId || wantedId === 'default') {
      return { mode, date: cleanDate, theme: { ...DEFAULT_TURNSTILE_THEME } };
    }
    const customMatch = customList.find((c) => c.id === wantedId);
    if (customMatch) {
      return { mode, date: cleanDate, theme: hydrateTheme(customMatch, { start: customMatch.startDate, end: customMatch.endDate }) };
    }
    const builtinMatch = BUILTIN_DEFINITIONS.find((d) => d.id === wantedId);
    if (builtinMatch) {
      const windows = builtinMatch.windowFn(year);
      return { mode, date: cleanDate, theme: hydrateTheme(builtinMatch, windows[0]) };
    }
    return { mode, date: cleanDate, theme: { ...DEFAULT_TURNSTILE_THEME } };
  }

  // Modo automático: eventos personalizados têm prioridade; depois, feriados/datas (janela mais específica primeiro)
  const matchingCustom = customList
    .filter((c) => cleanDate >= c.startDate && cleanDate <= c.endDate)
    .sort((a, b) => windowSpanDays(a.startDate, a.endDate) - windowSpanDays(b.startDate, b.endDate));
  if (matchingCustom.length > 0) {
    const chosen = matchingCustom[0];
    return { mode, date: cleanDate, theme: hydrateTheme(chosen, { start: chosen.startDate, end: chosen.endDate }) };
  }

  const matchingBuiltin = [];
  for (const def of BUILTIN_DEFINITIONS) {
    for (const w of def.windowFn(year)) {
      if (cleanDate >= w.start && cleanDate <= w.end) {
        matchingBuiltin.push({ def, w, span: windowSpanDays(w.start, w.end) });
      }
    }
  }
  if (matchingBuiltin.length > 0) {
    matchingBuiltin.sort((a, b) => a.span - b.span);
    const chosen = matchingBuiltin[0];
    return { mode, date: cleanDate, theme: hydrateTheme(chosen.def, chosen.w) };
  }

  return { mode, date: cleanDate, theme: { ...DEFAULT_TURNSTILE_THEME } };
}
