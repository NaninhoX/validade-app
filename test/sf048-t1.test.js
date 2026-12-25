'use strict';
// SF-048 T1: duas pessoas no mesmo aparelho, em sequência. Quem entra depois não apaga o que a outra ainda não enviou.
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
// Mesma ordem do index.html. A conferência consulta a permissão ao montar a tela offline.
const src = require('node:fs').readFileSync(require.resolve('../public/lista-nota.js'), 'utf8') + '\n' +
  require('node:fs').readFileSync(require.resolve('../public/conferencias.js'), 'utf8')
  .replace('return { burst, lista,', 'return { poe: a => { ativo = a; }, tentaRecusadas, descartaRecusadas, editaLinha, removeLinha, desfaz, burst, lista,');

const EAN = '7891000000017';
const item = (cid, autor, x = {}) => ({ conf: 'Labc', metodo: 'POST', url: '/api/conferencias/Labc/itens', body: { client_id: cid, ean: EAN, qtd: 1, operador: autor }, autorFila: autor, filaId: 'f-' + cid, ...x });
const rec = (cid, autor) => ({ o: item(cid, autor), motivo: 'inválido', em: 1 });
const apaga = (cid, autor) => ({ conf: 'Labc', metodo: 'DELETE', url: '/api/conferencias/Labc/itens/' + cid, autorFila: autor, filaId: 'd-' + cid });

function aparelho(dados = {}, S = {}) {
  S = { login: true, op: 'BIA', identificado: true, ...S };
  const nav = { onLine: false }, avisos = [], cliques = {}, els = {}, perguntas = [], dialogos = [];
  const el = sel => els[sel] ||= { value: '', textContent: '', innerHTML: '', classList: { toggle() {} }, append() {}, focus() {}, setAttribute() {}, removeAttribute() {},
    addEventListener: (e, f) => { if (e === 'click') cliques[sel] = f; } };
  const ctx = { S, navigator: nav, api: async () => { throw { rede: true }; }, agoraLoja: Date.now, agoraLojaISO: () => new Date().toISOString(), uuid: () => require('node:crypto').randomUUID(),
    window: { addEventListener() {} }, document: { body: { contains: () => true }, createElement: () => el('novo') }, setInterval() {}, setTimeout() {}, toast: t => avisos.push(t), location: { hash: '' },
    matchMedia: () => ({ matches: true }), confirm: m => { perguntas.push(m); return true; }, dialogo: async d => { dialogos.push(d); return { qtd: '9', endereco: '' }; },
    $: el, ico: () => '', int: String, esc: String, brData: String, parseData: v => v, parseEndereco: () => ({ valido: true }), Catalogo: { get: () => null },
    lsGet: (k, d) => structuredClone(dados[k] ?? d), lsSet: (k, v) => { dados[k] = structuredClone(v); },
    localStorage: { setItem: (k, v) => { dados[k] = JSON.parse(v); }, removeItem: k => { delete dados[k]; } }, Fila: { adiavel: () => true, atualiza() {} } };
  const C = vm.runInNewContext(src + '\nConferencias', ctx);
  return { C, dados, S, nav, avisos, cliques, perguntas, dialogos, view: el('view') };
}
const linha = () => ({ cid: 'a1', ean: EAN, nome: 'Sabonete', qtd: 2, lote: null, validade: null, endereco: null, t: 1 });
const tela = (a, x = {}) => { const t = { id: 'Labc', c: { id: 'Labc', tipo: 'CONTAGEM', aberta: true }, rows: [linha()], nomes: {}, histo: [], ultimo: null, ...x }; a.C.poe(t); return t; };
const cids = l => (l || []).map(x => (x.o || x).body.client_id);

test('descartar recusadas tira só as minhas e diz de quem são as que ficam', () => {
  const a = aparelho({ confRecusadas: [rec('a1', 'ANA'), rec('b1', 'BIA')] });
  tela(a); a.C.descartaRecusadas();
  assert.deepEqual(cids(a.dados.confRecusadas), ['a1']);
  assert.ok(a.avisos.some(t => /Ana/.test(t)), a.avisos.join());
});

test('tentar de novo reenvia só as minhas', () => {
  const a = aparelho({ confRecusadas: [rec('a1', 'ANA'), rec('b1', 'BIA')] });
  tela(a); a.C.tentaRecusadas();
  assert.deepEqual(cids(a.dados.confRecusadas), ['a1']);
  assert.deepEqual(cids(a.dados.confFila), ['b1']);
});

async function descartaLocal(dados, S) {
  const c = { id: 'Labc', tipo: 'CONTAGEM', aberta: true, operador: 'ANA' };
  const a = aparelho({ 'confCache:Labc': { c, rows: [], nomes: {} }, confIndex: [c], ...dados }, S);
  await a.C.burst(a.view, 'Labc');
  await a.cliques['#cfApagar']();
  return a;
}
for (const chave of ['confFila', 'confPendCad', 'confRecusadas']) {
  test('conferência local com trabalho de outra pessoa não é descartada: ' + chave, async () => {
    const dele = chave === 'confRecusadas' ? rec('a1', 'ANA') : item('a1', 'ANA');
    const a = await descartaLocal({ [chave]: [dele] });
    assert.equal(a.dados[chave].length, 1);
    assert.ok(a.dados['confCache:Labc']); assert.equal(a.dados.confIndex.length, 1);
    assert.deepEqual(a.perguntas, []);
    assert.ok(a.avisos.some(t => /Ana/.test(t)), a.avisos.join());
  });
}
test('conferência local só com o meu trabalho continua podendo ser descartada', async () => {
  const a = await descartaLocal({ confFila: [item('b1', 'BIA')] });
  assert.deepEqual(a.dados.confFila, []); assert.equal(a.dados['confCache:Labc'], undefined);
});

for (const onde of ['confPendCad', 'confFila']) {
  test('linha com leitura de outra pessoa não é removida nem editada: ' + onde, async () => {
    const a = aparelho({ [onde]: [item('a1', 'ANA')] });
    const t = tela(a, { histo: [{ k: { ean: EAN }, n: 1 }] });
    a.C.removeLinha('a1');
    await a.C.editaLinha('a1');
    assert.equal(a.C.desfaz(), false);
    assert.equal(t.rows.length, 1); assert.equal(t.rows[0].qtd, 2); assert.equal(t.histo.length, 1);
    assert.equal(a.dados[onde].length, 1);
    assert.deepEqual([a.perguntas.length, a.dialogos.length], [0, 0]);
    assert.equal(a.avisos.filter(x => /Ana/.test(x)).length, 3, a.avisos.join());
  });
}

test('remoção que já estava na fila não apaga a espera de outra pessoa', async () => {
  const a = aparelho({ confPendCad: [item('a1', 'ANA'), item('b1', 'BIA')], confFila: [apaga('a1', 'BIA')] });
  a.nav.onLine = true; await a.C.sincronizar();
  assert.deepEqual(cids(a.dados.confPendCad), ['a1', 'b1']);
  assert.deepEqual(a.dados.confFila, []);
  assert.ok(a.avisos.some(t => /Ana/.test(t)), a.avisos.join());
});

test('sem login tudo continua como antes, para qualquer nome', async () => {
  const S = { login: false };
  let a = aparelho({ confRecusadas: [rec('a1', 'ANA'), rec('b1', 'BIA')] }, S);
  tela(a); a.C.tentaRecusadas(); assert.deepEqual(cids(a.dados.confFila), ['a1', 'b1']);
  a = aparelho({ confRecusadas: [rec('a1', 'ANA'), rec('b1', 'BIA')] }, S);
  tela(a); a.C.descartaRecusadas(); assert.deepEqual(a.dados.confRecusadas, []);
  a = await descartaLocal({ confFila: [item('a1', 'ANA')] }, S);
  assert.deepEqual(a.dados.confFila, []);
  a = aparelho({ confPendCad: [item('a1', 'ANA')] }, S);
  const t = tela(a); a.C.removeLinha('a1'); assert.equal(t.rows.length, 0);
  a.nav.onLine = true; await a.C.sincronizar(); assert.deepEqual(a.dados.confPendCad, []);
});

test('SF-054: no cache de outra conta a autorização antiga não libera os botões da nota', async () => {
  for (const [op, admin, permitido] of [['BIA', false, false], ['ANA', false, true], ['BIA', true, true]]) {
    const c = { id: 'Labc', tipo: 'CONTAGEM', aberta: true, operador: 'ANA', pode_finalizar: true };
    const a = aparelho({ 'confCache:Labc': { c, rows: [], nomes: {} }, confIndex: [c] }, { op, admin });
    await a.C.burst(a.view, 'Labc');
    for (const id of ['cfCarrega', 'cfChave']) assert.equal(a.view.innerHTML.includes('id="' + id + '"'), permitido);
    assert.match(a.view.innerHTML, /id="cfEnd"/);
  }
});
