'use strict';
// SF-048 T2: recusado de outra pessoa não se descarta, sessão vencida aparece na tela e texto do servidor sai escapado.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const fonte = fs.readFileSync(path.join(__dirname, '..', 'public', 'coletor.js'), 'utf8');
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const tique = () => new Promise(ok => setTimeout(ok, 10));
const elemento = () => {
  const ouve = {};
  return {
    hidden: false, value: '', textContent: '', innerHTML: '', className: '', dataset: {}, style: {}, options: [], ouve,
    firstElementChild: { style: {} }, classList: { add() {}, remove() {}, toggle() {} },
    addEventListener: (t, f) => { ouve[t] = f; }, setAttribute() {}, removeAttribute() {}, contains: () => false,
    focus() {}, select() {}, scrollIntoView() {}, querySelector: () => null, querySelectorAll: () => [], closest: () => null,
  };
};
const item = (id, operador = 'ANA') => ({ client_id: id, operador, ean: '123' });

function aparelho(api, { op = 'ANA', login = true, guardado = {} } = {}) {
  const map = new Map(Object.entries(guardado).map(([k, v]) => [k, JSON.stringify(v)]));
  const get = (k, d) => map.has(k) ? JSON.parse(map.get(k)) : d;
  const els = { '#sync': elemento(), '#syncTxt': elemento(), '#sessao': elemento(), '#rejeitados': elemento() };
  const avisos = [], idas = [], S = { login, op };
  const context = vm.createContext({
    lsGet: get, lsSet: (k, v) => map.set(k, JSON.stringify(v)), localStorage: { setItem: (k, v) => map.set(k, v) },
    api, navigator: { onLine: true }, S, $: s => els[s] || null, esc, toast: msg => avisos.push(msg),
    irPara: p => idas.push(p), location: { pathname: '/', hash: '#/coletor' },
    window: { addEventListener() {} }, setInterval() {}, setTimeout, clearTimeout,
  });
  const fila = vm.runInContext(fonte + '\nFila;', context);
  return { fila, get, els, avisos, idas, S };
}

const recusados = [{ body: item('r1'), erro: 'saldo insuficiente' }];

test('recusado de outra pessoa não é descartado nem reenviado, e a mensagem diz de quem é', async () => {
  const ids = [];
  const a = aparelho(async (_p, { body }) => { ids.push(body.client_id); return { ok: true }; }, { op: 'BIA', guardado: { rejeitados: recusados } });
  a.fila.descarta(recusados[0].body);
  a.fila.refaz(recusados[0].body);
  await tique();
  assert.deepEqual(a.get('rejeitados', []), recusados);
  assert.deepEqual(a.get('fila', []), []);
  assert.deepEqual(ids, []);
  assert.equal(a.avisos.length, 2);
  for (const msg of a.avisos) assert.match(msg, /ANA/);
});

test('o próprio autor e o aparelho sem login continuam descartando e tentando de novo', async () => {
  for (const opcoes of [{ op: 'ANA' }, { op: 'BIA', login: false }]) {
    const d = aparelho(async () => ({ ok: true }), { ...opcoes, guardado: { rejeitados: recusados } });
    d.fila.descarta(recusados[0].body);
    assert.deepEqual(d.get('rejeitados', []), []);
    const ids = [];
    const r = aparelho(async (_p, { body }) => { ids.push(body.client_id); return { ok: true }; }, { ...opcoes, guardado: { rejeitados: recusados } });
    r.fila.refaz(recusados[0].body);
    await tique();
    assert.deepEqual(r.get('rejeitados', []), []);
    assert.deepEqual(ids, ['r1']);
  }
});

test('sessão vencida: fila intacta, um aviso só, login apenas por toque, e tudo some quando volta', async () => {
  let vencida = true;
  const a = aparelho(async () => {
    if (vencida) throw Object.assign(new Error('Faça login.'), { status: 401, dados: { erro: 'Faça login.' } });
    return { ok: true };
  });
  const aviso = 'Sua sessão terminou. Entre de novo para enviar 2 lançamento(s).';
  a.fila.guarda(item('a')); a.fila.guarda(item('b'));
  a.fila.inicia();
  await a.fila.enviar(); await tique();
  await a.fila.enviar(); await tique();
  assert.deepEqual(a.get('fila', []), [item('a'), item('b')]);
  assert.deepEqual(a.get('rejeitados', []), []);
  assert.deepEqual(a.avisos, [aviso]);
  assert.equal(a.els['#sessao'].hidden, false);
  assert.ok(a.els['#sessao'].innerHTML.includes(aviso));
  assert.match(a.els['#sessao'].innerHTML, /<button[^>]*>Entrar de novo<\/button>/);
  assert.match(a.els['#syncTxt'].textContent, /Entrar de novo/);
  assert.match(a.els['#sync'].className, /\boff\b/);
  assert.deepEqual(a.idas, [], 'nunca redireciona sozinho');

  const destino = '/login?volta=' + encodeURIComponent('/#/coletor');
  a.els['#sessao'].onclick({ target: { closest: () => ({}) } });
  await a.els['#sync'].ouve.click();
  assert.deepEqual(a.idas, [destino, destino]);

  vencida = false;
  await a.fila.enviar(); await tique();
  assert.deepEqual(a.get('fila', []), []);
  assert.equal(a.els['#sessao'].hidden, true);
  assert.equal(a.els['#syncTxt'].textContent, 'Online');

  vencida = true;                                                  // outro vencimento avisa de novo
  a.fila.guarda(item('c'));
  await a.fila.enviar(); await tique();
  assert.equal(a.avisos.filter(m => m.startsWith('Sua sessão terminou')).length, 2);
});

test('nome de gôndola vindo do servidor entra escapado na ronda do dia', () => {
  const ruim = '<img src=x onerror=alert(1)>';
  const turno = { dia: new Date().toLocaleDateString('en-CA'), n: 1, fim: null, cobertura: 1, semEnd: 0, setores: {}, nomes: { 3: ruim }, tally: {},
    itens: [{ e: '3-A-1', g: 3, lotes: 1, dias: 1, ok: true, feito: false, pulou: false }] };
  const map = new Map([['turno', turno], ['coletorModo', 'ronda']]);
  const els = {}, nada = () => new Promise(() => {});
  const context = vm.createContext({
    lsGet: (k, d) => map.has(k) ? map.get(k) : d, lsSet: (k, v) => map.set(k, v),
    $: s => (els[s] ||= elemento()), $$: () => [], esc, api: nada, ico: () => '', brl: String, int: String,
    brData: x => x, descEndereco: () => '', parseEndereco: () => ({ valido: false }), AREAS: [19], LADO_TXT: {},
    S: { login: true, op: 'ANA', admin: true }, navigator: { onLine: true }, window: {}, VagaCega: { marca: () => '' }, Auditoria: { liga() {}, abre() {} }, document: { activeElement: null },
    matchMedia: () => ({ matches: true }), Offline: { pronto: nada }, setTimeout, clearTimeout,
  });
  vm.runInContext(fonte + '\nColetor;', context).ligar();
  assert.ok(els['#rDia'].innerHTML.includes(esc(ruim)));
  assert.ok(!els['#rDia'].innerHTML.includes(ruim));
});
