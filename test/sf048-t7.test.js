'use strict';
// SF-048 T7: "Conferir endereço" num lançamento recusado de outra pessoa é barrado antes de abrir qualquer coisa.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const fonte = fs.readFileSync(path.join(__dirname, '..', 'public', 'coletor.js'), 'utf8');
const elemento = () => {
  const ouve = {};
  return {
    hidden: false, value: '', textContent: '', innerHTML: '', className: '', dataset: {}, style: {}, options: [], ouve, focos: 0,
    firstElementChild: { style: {} }, classList: { add() {}, remove() {}, toggle() {} },
    addEventListener: (t, f) => { ouve[t] = f; }, setAttribute() {}, removeAttribute() {}, contains: () => false,
    focus() { this.focos++; }, select() {}, scrollIntoView() {}, querySelector: () => null, querySelectorAll: () => [], closest: () => null,
  };
};

// Toca em "Conferir endereço" na lista de recusados de um aparelho com a ANA como autora.
function conferir({ op, login = true }) {
  const recusados = [{ body: { client_id: 'r1', operador: 'ANA', ean: '' }, erro: 'O saldo mudou: conte de novo.', conflito: true }];
  const map = new Map([['rejeitados', recusados]]);
  const els = {}, avisos = [], nada = () => new Promise(() => {});
  const context = vm.createContext({
    lsGet: (k, d) => map.has(k) ? map.get(k) : d, lsSet: (k, v) => map.set(k, v),
    $: s => (els[s] ||= elemento()), $$: () => [], esc: String, int: String, brl: String, brData: String, api: nada, ico: () => '', toast: m => avisos.push(m),
    AREAS: [], LADO_TXT: {}, S: { login, op, admin: false }, navigator: { onLine: true }, window: {}, document: { activeElement: null },
    descEndereco: () => '', parseEndereco: () => ({ valido: false }), Auditoria: { liga() {}, abre() {} }, VagaCega: { marca: () => '' },
    matchMedia: () => ({ matches: true }), Offline: { pronto: nada }, setTimeout, clearTimeout,
  });
  vm.runInContext(fonte + '\nColetor;', context).ligar();
  const botao = { dataset: { revisar: 'r1' } };
  els['#sEan'] = elemento(); els['#sLista'] = elemento(); els['#sLista'].innerHTML = 'busca anterior';
  els['#rejeitados'].ouve.click({ target: { closest: () => botao } });
  return { busca: els['#sEan'], lista: els['#sLista'], avisos, map };
}

test('recusado de outra pessoa: nada abre, só o aviso de quem é', () => {
  const t = conferir({ op: 'BIA' });
  assert.equal(t.lista.innerHTML, 'busca anterior');
  assert.equal(t.busca.focos, 0);
  assert.equal(t.avisos.length, 1);
  assert.match(t.avisos[0], /ANA/);
  assert.equal(t.map.get('rejeitados').length, 1);
});

test('o autor e o aparelho sem login seguem para a conferência como antes', () => {
  for (const opcoes of [{ op: 'ANA' }, { op: 'BIA', login: false }]) {
    const t = conferir(opcoes);
    assert.equal(t.lista.innerHTML, '');
    assert.equal(t.busca.focos, 1);
    assert.match(t.avisos.at(-1), /Confira o endereço/);
  }
});
