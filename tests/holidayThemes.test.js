import test from 'node:test';
import assert from 'node:assert/strict';
import {
  computeEasterDate,
  listTurnstileThemesForYear,
  resolveActiveTurnstileTheme,
} from '../src/services/holidayThemes.js';

test('calcula datas móveis e feriados oficiais de Goiânia, Goiás e Brasil corretamente', () => {
  assert.equal(computeEasterDate(2026), '2026-04-05');
  assert.equal(computeEasterDate(2027), '2027-03-28');

  // Carnaval 2026 (Easter - 50..46 => 14..18/02/2026)
  assert.equal(resolveActiveTurnstileTheme({}, '2026-02-17').theme.id, 'carnaval');
  // Padroeira de Goiânia (24/05)
  assert.equal(resolveActiveTurnstileTheme({}, '2026-05-24').theme.id, 'nossa_senhora_auxiliadora');
  // Corpus Christi 2026 (Easter + 60 => 04/06/2026)
  assert.equal(resolveActiveTurnstileTheme({}, '2026-06-04').theme.id, 'corpus_christi');
  // Fundação de Goiás (26/07)
  assert.equal(resolveActiveTurnstileTheme({}, '2026-07-26').theme.id, 'fundacao_goias');
  // Aniversário de Goiânia (24/10)
  const goiania = resolveActiveTurnstileTheme({}, '2026-10-24');
  assert.equal(goiania.theme.id, 'aniversario_goiania');
  assert.match(goiania.theme.badge, /Goiânia/);
  // Consciência Negra (20/11)
  assert.equal(resolveActiveTurnstileTheme({}, '2026-11-20').theme.id, 'consciencia_negra');
  // Natal em dezembro usa logo festivo com gorro + neve
  const natal = resolveActiveTurnstileTheme({}, '2026-12-07');
  assert.equal(natal.theme.id, 'natal');
  assert.equal(natal.theme.logoUrl, '/oxigenio-natal.jpg');
  assert.equal(natal.theme.particleMode, 'snow');
  // Ano Novo na virada
  assert.equal(resolveActiveTurnstileTheme({}, '2026-12-31').theme.id, 'ano_novo');
  assert.equal(resolveActiveTurnstileTheme({}, '2027-01-01').theme.id, 'ano_novo');
  // Dia comum sem data comemorativa cai no tema padrão
  assert.equal(resolveActiveTurnstileTheme({}, '2026-08-18').theme.id, 'default');
});

test('respeita modo manual, desativado e datas comemorativas personalizadas', () => {
  const customJson = JSON.stringify([
    {
      id: 'desafio_oxigenio',
      name: 'Desafio 30 Dias Oxigênio',
      startDate: '2026-08-10',
      endDate: '2026-08-20',
      style: 'gold',
      badge: '🏆 Desafio 30 Dias',
      greeting: '🏆 Semana do Desafio Oxigênio! Foco total!',
    },
  ]);

  const customAuto = resolveActiveTurnstileTheme({ turnstile_holiday_custom_json: customJson }, '2026-08-15');
  assert.equal(customAuto.theme.id, 'desafio_oxigenio');
  assert.equal(customAuto.theme.isCustom, true);

  const manual = resolveActiveTurnstileTheme({
    turnstile_theme_mode: 'manual',
    turnstile_theme_manual_id: 'aniversario_goiania',
  }, '2026-12-07');
  assert.equal(manual.mode, 'manual');
  assert.equal(manual.theme.id, 'aniversario_goiania');
  assert.equal(manual.theme.logoUrl, '/themes/oxigenio-goiania.jpg');
  assert.equal(manual.theme.scene, 'goiania_ipe');
  assert.equal(manual.theme.garland, 'ipe');

  const off = resolveActiveTurnstileTheme({ turnstile_theme_mode: 'off' }, '2026-12-25');
  assert.equal(off.mode, 'off');
  assert.equal(off.theme.id, 'default');

  const annualList = listTurnstileThemesForYear({ turnstile_holiday_custom_json: customJson }, 2026);
  assert.ok(annualList.some((t) => t.id === 'nossa_senhora_auxiliadora'));
  assert.ok(annualList.some((t) => t.id === 'aniversario_goiania'));
  assert.ok(annualList.some((t) => t.id === 'desafio_oxigenio'));
});
