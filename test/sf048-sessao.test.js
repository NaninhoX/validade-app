'use strict';
// SF-048: sessão recusada pelo servidor em qualquer pedido fica marcada no aparelho; a abertura sem rede não volta com a pessoa.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
function tela({ status = 401, corpo = { erro: 'Faça login', login: true }, pagina = '/', falha = false }) {
  const dados = { eu: JSON.stringify({ loja: 'norte', usuario: { nome: 'ANA' } }), fila: '[{"client_id":"1"}]' };
  const localStorage = { getItem: k => dados[k] ?? null, setItem: (k, v) => { dados[k] = String(v); }, removeItem: k => { delete dados[k]; } };
  const ctx = { localStorage, window: { addEventListener() {} }, document: { addEventListener() {}, querySelector: () => null, querySelectorAll: () => [], documentElement: { dataset: {}, classList: { toggle() {}, add() {} } }, getElementById: () => null }, navigator: { onLine: true },
    location: { pathname: pagina, hash: '', href: '' }, matchMedia: () => ({ matches: false, addEventListener() {} }), setTimeout, clearTimeout, AbortController, Intl, URL,
    fetch: async () => { if (falha) throw new Error('rede'); return { ok: false, status, headers: { get: () => null }, json: async () => { if (corpo === null) throw new Error('html'); return corpo; } }; } };
  const api = vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../public/common.js'), 'utf8') + '\napi', ctx);
  return { api, dados, eu: () => JSON.parse(dados.eu) };
}
const pede = (t, o) => Promise.race([t.api('/api/lotes', { tentativas: 0, ...o }).catch(e => e), new Promise(ok => setTimeout(ok, 30))]);

test('401 do StockFlow marca a sessão como encerrada, com ou sem ida ao login, e guarda a fila', async () => {
  for (const o of [{}, { semRedirect: true }]) {
    const t = tela({}); await pede(t, o);
    assert.deepEqual(t.eu(), { loja: 'norte', encerrada: true }); assert.equal(t.dados.fila, '[{"client_id":"1"}]');
  }
});
test('PIN errado, 403, 5xx, portal do Wi-Fi e falta de rede não encerram a sessão guardada', async () => {
  for (const c of [{ pagina: '/login' }, { pagina: '/login.html' }, { status: 403, corpo: { erro: 'Loja diferente' } }, { status: 500, corpo: { erro: 'x' } }, { corpo: null }, { corpo: { erro: 'proxy' } }, { falha: true }]) {
    const t = tela(c); await pede(t, { semRedirect: true });
    assert.equal(t.eu().usuario?.nome, 'ANA', JSON.stringify(c));
  }
});
