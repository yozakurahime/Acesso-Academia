(function initOxigenioNameAutocorrect(global) {
  'use strict';

  const PREPOSITIONS = new Set(['da', 'de', 'do', 'das', 'dos', 'e', 'del', 'di', 'du', 'van', 'von']);

  // Nomes, sobrenomes com acentuacao/cedilha e erros comuns de digitacao (chave em minusculas ASCII)
  const CORRECTION_MAP = {
    // Primeiros nomes com acento / cedilha
    andre: 'André',
    andreia: 'Andréia',
    andressa: 'Andressa',
    angelica: 'Angélica',
    antonio: 'Antônio',
    antonia: 'Antônia',
    barbara: 'Bárbara',
    cassia: 'Cássia',
    cassio: 'Cássio',
    cecilia: 'Cecília',
    celia: 'Célia',
    celio: 'Célio',
    cesar: 'César',
    claudia: 'Cláudia',
    claudio: 'Cláudio',
    debora: 'Débora',
    eliane: 'Eliane',
    eloisa: 'Eloísa',
    emilia: 'Emília',
    emilio: 'Emílio',
    fabia: 'Fábia',
    fabio: 'Fábio',
    fabricio: 'Fabrício',
    fabricia: 'Fabrícia',
    fatima: 'Fátima',
    felix: 'Félix',
    flavia: 'Flávia',
    flavio: 'Flávio',
    gloria: 'Glória',
    heloisa: 'Heloísa',
    ines: 'Inês',
    isaias: 'Isaías',
    italo: 'Ítalo',
    joao: 'João',
    jose: 'José',
    julia: 'Júlia',
    julio: 'Júlio',
    jorge: 'Jorge',
    lais: 'Laís',
    leticia: 'Letícia',
    livia: 'Lívia',
    lucia: 'Lúcia',
    lucio: 'Lúcio',
    luiz: 'Luiz',
    marcia: 'Márcia',
    marcio: 'Márcio',
    mario: 'Mário',
    marilia: 'Marília',
    mauricio: 'Maurício',
    monica: 'Mônica',
    natalia: 'Natália',
    otavio: 'Otávio',
    patricia: 'Patrícia',
    patricio: 'Patrício',
    paulo: 'Paulo',
    raissa: 'Raíssa',
    regio: 'Régio',
    renata: 'Renata',
    renato: 'Renato',
    rogerio: 'Rogério',
    romario: 'Romário',
    rubia: 'Rúbia',
    sebastiao: 'Sebastião',
    sergio: 'Sérgio',
    silvia: 'Sílvia',
    silvio: 'Sílvio',
    sonia: 'Sônia',
    tania: 'Tânia',
    thais: 'Thaís',
    valeria: 'Valéria',
    valerio: 'Valério',
    veronica: 'Verônica',
    vinicius: 'Vinícius',
    virginia: 'Virgínia',
    vitor: 'Vítor',
    vitoria: 'Vitória',

    // Sobrenomes com acento / cedilha / til
    anunciacao: 'Anunciação',
    araujo: 'Araújo',
    assuncao: 'Assunção',
    brandao: 'Brandão',
    camara: 'Câmara',
    camoes: 'Camões',
    conceicao: 'Conceição',
    correa: 'Corrêa',
    encarnacao: 'Encarnação',
    estevao: 'Estêvão',
    falcao: 'Falcão',
    franca: 'França',
    galvao: 'Galvão',
    goncalves: 'Gonçalves',
    guimaraes: 'Guimarães',
    gusmao: 'Gusmão',
    jordao: 'Jordão',
    leitao: 'Leitão',
    lourenco: 'Lourenço',
    magalhaes: 'Magalhães',
    mendonca: 'Mendonça',
    mourao: 'Mourão',
    nobrega: 'Nóbrega',
    sa: 'Sá',
    salomao: 'Salomão',
    simoes: 'Simões',

    // Erros comuns de digitacao de alta confianca
    almeda: 'Almeida',
    amnda: 'Amanda',
    andarde: 'Andrade',
    antono: 'Antônio',
    carolna: 'Carolina',
    eduado: 'Eduardo',
    ferando: 'Fernando',
    fereira: 'Ferreira',
    feriera: 'Ferreira',
    fernadna: 'Fernanda',
    ferndanda: 'Fernanda',
    gabirel: 'Gabriel',
    gabrriel: 'Gabriel',
    goncalvez: 'Gonçalves',
    goncalvs: 'Gonçalves',
    guilhreme: 'Guilherme',
    gustvo: 'Gustavo',
    jsoe: 'José',
    julina: 'Juliana',
    julinana: 'Juliana',
    letica: 'Letícia',
    marocs: 'Marcos',
    martns: 'Martins',
    montiero: 'Monteiro',
    nacimento: 'Nascimento',
    nascimeto: 'Nascimento',
    olivera: 'Oliveira',
    patrica: 'Patrícia',
    periera: 'Pereira',
    rafeal: 'Rafael',
    ribero: 'Ribeiro',
    rodrgo: 'Rodrigo',
    rodrigeus: 'Rodrigues',
    rodriguz: 'Rodrigues',
    satos: 'Santos',
    sliva: 'Silva',
    sntos: 'Santos',
    souaz: 'Souza',
    suoza: 'Souza',
    vincius: 'Vinícius',
    vinicus: 'Vinícius',
  };

  // Nomes e sobrenomes validos que NAO devem ser partidos ao meio
  const SINGLE_KNOWN_NAMES = new Set([
    'adriana', 'adriano', 'alessandra', 'alessandro', 'alexandre', 'almeida',
    'alves', 'amanda', 'amorim', 'andrade', 'aparecida', 'aparecido',
    'arantes', 'azevedo', 'barbosa', 'barreto', 'batista', 'beatriz',
    'bernardo', 'bianca', 'borges', 'bruna', 'bruno', 'bueno',
    'cabral', 'caetano', 'camargo', 'camila', 'campos', 'cardoso',
    'carla', 'carlos', 'carolina', 'carvalho', 'castro', 'cavalcante',
    'cavalcanti', 'chagas', 'chaves', 'clara', 'coelho', 'costa',
    'coutinho', 'cristina', 'cunha', 'daniel', 'daniela', 'dantas',
    'davila', 'dias', 'diego', 'domingos', 'domingues', 'duarte',
    'eduardo', 'evangelista', 'fagundes', 'farias', 'felipe', 'fernanda',
    'fernandes', 'fernando', 'ferraz', 'ferreira', 'figueiredo', 'flores',
    'fonseca', 'fontes', 'franco', 'freire', 'freitas', 'furtado',
    'gabriel', 'gabriela', 'garcia', 'gisele', 'gomes', 'guedes',
    'guerra', 'guilherme', 'gustavo', 'helena', 'henrique', 'hugo',
    'igor', 'isabela', 'isabella', 'isadora', 'juliana', 'junqueira',
    'karina', 'kethyllyn', 'lacerda', 'larissa', 'laura', 'leandro',
    'leite', 'leonardo', 'lima', 'lira', 'lopes', 'lucas',
    'luciana', 'luciano', 'luiza', 'machado', 'maia', 'marcelo',
    'marcos', 'maria', 'mariana', 'marinho', 'martins', 'mateus',
    'matheus', 'medeiros', 'meireles', 'melo', 'mendes', 'menezes',
    'mesquita', 'miranda', 'monteiro', 'morais', 'moreira', 'mota',
    'moura', 'muniz', 'murilo', 'nascimento', 'neres', 'neves',
    'nogueira', 'nunes', 'oliveira', 'pacheco', 'paiva', 'paula',
    'pedro', 'pedrosa', 'peixoto', 'pereira', 'pimenta', 'pimentel',
    'pinheiro', 'pires', 'pontes', 'portela', 'prado', 'priscila',
    'queiroz', 'rafael', 'rafaela', 'ramos', 'rangel', 'reis',
    'resende', 'rezende', 'ribeiro', 'ricardo', 'roberto', 'rocha',
    'rodrigo', 'rodrigues', 'rosa', 'sales', 'salles', 'samuel',
    'santana', 'santos', 'saraiva', 'silva', 'silveira', 'simone',
    'siqueira', 'soares', 'sousa', 'souza', 'tavares', 'teixeira',
    'thiago', 'tiago', 'toledo', 'torres', 'trindade', 'valadares',
    'valente', 'vanessa', 'vargas', 'vasconcelos', 'veloso', 'viana',
    'vieira', 'viviane', 'wellington', 'wellyngton', 'xavier',
  ]);

  // Sub-conjunto de palavras (>= 4 caracteres) seguras para separar nomes colados sem espaco
  const SPLIT_PARTS = new Set([
    ...Object.keys(CORRECTION_MAP).filter((k) => k.length >= 4),
    ...Array.from(SINGLE_KNOWN_NAMES).filter((k) => k.length >= 4),
  ]);

  function stripAccents(str) {
    return String(str || '')
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '');
  }

  function smartTitleWord(rawWord, index) {
    if (!rawWord) return '';
    const lower = rawWord.toLocaleLowerCase('pt-BR');
    if (index > 0 && PREPOSITIONS.has(lower)) {
      return lower;
    }
    // Trata apostrofo (ex: D'Avila -> D'Avila) ou hifen (ex: Jean-Pierre)
    if (rawWord.includes('-')) {
      return rawWord
        .split('-')
        .map((part, partIdx) => smartTitleWord(part, index === 0 && partIdx === 0 ? 0 : 1))
        .join('-');
    }
    if (/^[dD]'[A-Za-zÀ-ÿ]+$/.test(rawWord)) {
      const rest = rawWord.slice(2);
      return `D'${rest.charAt(0).toLocaleUpperCase('pt-BR')}${rest.slice(1).toLocaleLowerCase('pt-BR')}`;
    }
    return `${lower.charAt(0).toLocaleUpperCase('pt-BR')}${lower.slice(1)}`;
  }

  function resolveSingleToken(token, index, ignoredSet) {
    const asciiLower = stripAccents(token).toLowerCase();
    if (!asciiLower) return { words: [token], meaningful: null };

    if (ignoredSet && ignoredSet.has(asciiLower)) {
      return {
        words: [smartTitleWord(token, index)],
        meaningful: null,
      };
    }

    if (Object.prototype.hasOwnProperty.call(CORRECTION_MAP, asciiLower)) {
      const corrected = index > 0 && PREPOSITIONS.has(asciiLower) ? asciiLower : CORRECTION_MAP[asciiLower];
      const changed = corrected !== token && corrected.toLocaleLowerCase('pt-BR') !== token.toLocaleLowerCase('pt-BR');
      return {
        words: [corrected],
        meaningful: changed ? { from: token, to: corrected, key: asciiLower } : null,
      };
    }

    // Separacao de palavras conhecidas coladas (ex: freitasfreire -> Freitas Freire)
    if (asciiLower.length >= 9 && !SINGLE_KNOWN_NAMES.has(asciiLower) && /^[a-z]+$/.test(asciiLower)) {
      for (let i = 4; i <= asciiLower.length - 4; i += 1) {
        const leftKey = asciiLower.slice(0, i);
        const rightKey = asciiLower.slice(i);
        if (SPLIT_PARTS.has(leftKey) && SPLIT_PARTS.has(rightKey)) {
          const leftWord = CORRECTION_MAP[leftKey] || smartTitleWord(leftKey, index);
          const rightWord = CORRECTION_MAP[rightKey] || smartTitleWord(rightKey, index + 1);
          const joined = `${leftWord} ${rightWord}`;
          return {
            words: [leftWord, rightWord],
            meaningful: { from: token, to: joined, key: asciiLower },
          };
        }
      }
    }

    return {
      words: [smartTitleWord(token, index)],
      meaningful: null,
    };
  }

  function correctPersonName(raw, { preserveTrailingSpace = false, ignoredWords = null } = {}) {
    const text = String(raw || '');
    const hadTrailingSpace = preserveTrailingSpace && /\s$/.test(text);
    const collapsed = text.replace(/\s+/g, ' ').trim();
    if (!collapsed) {
      return {
        value: '',
        changed: text !== '',
        meaningfulChanges: [],
      };
    }

    const ignoredSet = ignoredWords && typeof ignoredWords.has === 'function' ? ignoredWords : null;
    const rawTokens = collapsed.split(' ');
    const outWords = [];
    const meaningfulChanges = [];

    for (const token of rawTokens) {
      const resolved = resolveSingleToken(token, outWords.length, ignoredSet);
      for (const w of resolved.words) outWords.push(w);
      if (resolved.meaningful) meaningfulChanges.push(resolved.meaningful);
    }

    const finalValue = `${outWords.join(' ')}${hadTrailingSpace ? ' ' : ''}`;
    return {
      value: finalValue,
      changed: finalValue !== text,
      meaningfulChanges,
    };
  }

  function findFeedbackHost(input) {
    const label = input.closest('label');
    if (label && label.parentNode) return label;
    return input;
  }

  function attachNameAutocorrect(input) {
    if (!input || input.dataset.nameAutocorrectAttached === '1') return;
    input.dataset.nameAutocorrectAttached = '1';
    input.setAttribute('lang', 'pt-BR');
    input.setAttribute('spellcheck', 'true');
    input.setAttribute('autocapitalize', 'words');
    input.setAttribute('autocorrect', 'on');

    const ignoredWords = new Set();
    let isComposing = false;
    let lastSnapshot = null;
    let pillEl = null;

    const ensurePill = () => {
      if (pillEl && pillEl.isConnected) return pillEl;
      pillEl = document.createElement('div');
      pillEl.className = 'name-autocorrect-pill hidden';
      pillEl.setAttribute('role', 'status');
      pillEl.setAttribute('aria-live', 'polite');
      const host = findFeedbackHost(input);
      if (host.tagName === 'LABEL' || host.classList?.contains('field')) {
        host.appendChild(pillEl);
      } else {
        host.insertAdjacentElement('afterend', pillEl);
      }
      return pillEl;
    };

    const hidePill = () => {
      if (pillEl) {
        pillEl.classList.add('hidden');
        pillEl.innerHTML = '';
      }
      lastSnapshot = null;
    };

    const showPill = (changes, previousValue) => {
      const el = ensurePill();
      const lastChange = changes[changes.length - 1];
      lastSnapshot = { previousValue, keys: changes.map((c) => c.key) };
      el.innerHTML = '';

      const textSpan = document.createElement('span');
      textSpan.textContent = `Corrigido: "${lastChange.from}" → "${lastChange.to}"`;

      const undoBtn = document.createElement('button');
      undoBtn.type = 'button';
      undoBtn.className = 'name-autocorrect-undo';
      undoBtn.textContent = 'Desfazer';
      undoBtn.addEventListener('pointerdown', (ev) => ev.preventDefault());
      undoBtn.addEventListener('mousedown', (ev) => ev.preventDefault());
      undoBtn.addEventListener('click', () => {
        if (!lastSnapshot) return;
        for (const k of lastSnapshot.keys) ignoredWords.add(k);
        input.value = lastSnapshot.previousValue;
        hidePill();
        input.focus();
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });

      el.append(textSpan, undoBtn);
      el.classList.remove('hidden');
    };

    const applyCorrection = ({ preserveTrailingSpace }) => {
      const before = input.value;
      if (!before || !before.trim()) {
        hidePill();
        return;
      }
      const res = correctPersonName(before, { preserveTrailingSpace, ignoredWords });
      if (!res.changed) return;

      const atEnd = input.selectionStart === before.length && input.selectionEnd === before.length;
      input.value = res.value;
      if (atEnd && typeof input.setSelectionRange === 'function') {
        try {
          input.setSelectionRange(res.value.length, res.value.length);
        } catch {}
      }
      if (res.meaningfulChanges.length > 0) {
        showPill(res.meaningfulChanges, before);
      }
    };

    input.addEventListener('compositionstart', () => {
      isComposing = true;
    });
    input.addEventListener('compositionend', () => {
      isComposing = false;
    });

    input.addEventListener('input', () => {
      if (isComposing) return;
      const val = input.value;
      if (!val.trim()) {
        ignoredWords.clear();
        hidePill();
        return;
      }
      // Corrige palavras completas ao pressionar espaco no final do texto
      if (/\s$/.test(val) && input.selectionStart === val.length) {
        applyCorrection({ preserveTrailingSpace: true });
      }
    });

    input.addEventListener('blur', () => {
      applyCorrection({ preserveTrailingSpace: false });
    });

    input.form?.addEventListener('reset', () => {
      ignoredWords.clear();
      hidePill();
    });
  }

  const DEFAULT_SELECTOR = [
    '#mName',
    '#mGuardianName',
    '#profName',
    '#profGuardianName',
    '#visName',
    '#stName',
    '#instName',
    '#nameInput',
    '#guardianNameInput',
    '[data-name-autocorrect="1"]',
  ].join(', ');

  function attachAllDefaultNameFields(root = global.document) {
    if (!root || typeof root.querySelectorAll !== 'function') return 0;
    const nodes = root.querySelectorAll(DEFAULT_SELECTOR);
    nodes.forEach((node) => attachNameAutocorrect(node));
    return nodes.length;
  }

  global.OxigenioNameAutocorrect = {
    correctPersonName,
    attachNameAutocorrect,
    attachAllDefaultNameFields,
  };

  if (global.document) {
    if (global.document.readyState === 'loading') {
      global.document.addEventListener('DOMContentLoaded', () => attachAllDefaultNameFields());
    } else {
      attachAllDefaultNameFields();
    }
  }
})(typeof window !== 'undefined' ? window : globalThis);
