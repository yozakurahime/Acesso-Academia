import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

function loadNameAutocorrect() {
  const code = fs.readFileSync(new URL('../public/js/name-autocorrect.js', import.meta.url), 'utf8');
  const context = {
    globalThis: {},
    document: null,
  };
  context.globalThis = context;
  vm.runInNewContext(code, context);
  return context.OxigenioNameAutocorrect;
}

test('OxigenioNameAutocorrect aplica Title Case, preposicoes em minusculo, acentos e erros comuns', () => {
  const { correctPersonName } = loadNameAutocorrect();

  const res1 = correctPersonName('maria   clara de souza');
  assert.equal(res1.value, 'Maria Clara de Souza');
  assert.equal(res1.meaningfulChanges.length, 0);

  const res2 = correctPersonName('jose joao cassio goncalves araujo conceicao');
  assert.equal(res2.value, 'José João Cássio Gonçalves Araújo Conceição');
  assert.equal(res2.meaningfulChanges.length, 6);

  const res3 = correctPersonName('vinicus olivera');
  assert.equal(res3.value, 'Vinícius Oliveira');
  assert.equal(res3.meaningfulChanges.length, 2);

  // Primeira palavra sendo preposicao recebe inicial maiuscula
  assert.equal(correctPersonName('da silva').value, 'Da Silva');
});

test('OxigenioNameAutocorrect separa sobrenomes colados conhecidos sem alterar nomes incomuns', () => {
  const { correctPersonName } = loadNameAutocorrect();

  const glued = correctPersonName('cassio freitasfreire');
  assert.equal(glued.value, 'Cássio Freitas Freire');
  assert.deepEqual(
    Array.from(glued.meaningfulChanges, (c) => c.to),
    ['Cássio', 'Freitas Freire'],
  );

  // Nomes incomuns devem apenas ganhar capitalizacao sem serem trocados
  const unusual = correctPersonName('kethyllyn wellyngton');
  assert.equal(unusual.value, 'Kethyllyn Wellyngton');
  assert.equal(unusual.meaningfulChanges.length, 0);
});

test('OxigenioNameAutocorrect respeita ignoredWords (Desfazer) e preserveTrailingSpace', () => {
  const { correctPersonName } = loadNameAutocorrect();

  const ignored = new Set(['cassio']);
  const undone = correctPersonName('cassio freitas', { ignoredWords: ignored });
  assert.equal(undone.value, 'Cassio Freitas');
  assert.equal(undone.meaningfulChanges.length, 0);

  const typing = correctPersonName('jose ', { preserveTrailingSpace: true });
  assert.equal(typing.value, 'José ');
  assert.equal(typing.changed, true);
});
