'use strict';
// A tela do coletor segue antes da resposta do servidor: nada pode se perder, somar duas vezes ou ser recusado em silêncio.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const fonte = fs.readFileSync(path.join(__dirname, '..', 'public', 'coletor.js'), 'utf8');
const item = id => ({ client_id: id, operador: 'ANA', ean: '123' });
const tique = () => new Promise(ok => setTimeout(ok, 5));

function aparelho(api, { online = true } = {}) {
  const map = new Map(), avisos = [];
  const get = (k, d) => map.has(k) ? JSON.parse(map.get(k)) : d;
  const context = vm.createContext({
    lsGet: get, lsSet: (k, v) => map.set(k, JSON.stringify(v)), localStorage: { setItem: (k, v) => map.set(k, v) },
    api, navigator: { onLine: online }, S: { login: true, op: 'ANA' }, $: () => null, toast: msg => avisos.push(msg), setTimeout, clearTimeout,
  });
  const fila = vm.runInContext(fonte + '\nFila;', context);
  const tardias = [];
  const lanca = (body, espera = 20) => { fila.guarda(body); return fila.despacha(body, { espera, tarde: r => tardias.push([body.client_id, r]), rotulo: '2 × Ração' }); };
  const ids = () => get('fila', []).map(x => x.client_id);
  return { fila, lanca, ids, get, avisos, tardias, context };
}
// servidor que só responde quando o teste mandar
function lento() {
  const pedidos = [];
  const api = (_p, { body }) => new Promise((ok, erro) => pedidos.push({ id: body.client_id, ok, erro }));
  return { api, pedidos };
}

test('servidor lento: a tela é liberada com a leitura já gravada no aparelho, e ela só sai depois da resposta', async () => {
  const s = lento(), a = aparelho(s.api);
  assert.equal(await a.lanca(item('a')), null);
  assert.deepEqual(a.ids(), ['a']);
  s.pedidos[0].ok({ ok: true, grupo: 'g', avisos: [] });
  await tique();
  assert.deepEqual(a.ids(), []);
  assert.equal(a.tardias[0][1].r.grupo, 'g');
});

test('bipes em sequência durante um envio: cada um sai uma vez, em ordem', async () => {
  const s = lento(), a = aparelho(s.api);
  const esperas = ['a', 'b', 'c'].map(id => a.lanca(item(id)));
  for (let i = 0; i < 3; i++) { await tique(); assert.equal(s.pedidos.length, i + 1); s.pedidos[i].ok({ ok: true, avisos: [] }); }
  await Promise.all(esperas); await tique();
  assert.deepEqual(s.pedidos.map(p => p.id), ['a', 'b', 'c']);
  assert.deepEqual(a.ids(), []);
});

test('resposta rápida volta para quem lançou', async () => {
  const a = aparelho(async () => ({ ok: true, grupo: 'g', avisos: [] }));
  assert.equal((await a.lanca(item('a'), 1000)).r.grupo, 'g');
  assert.deepEqual(a.tardias, []);
});

test('recusa depois de a tela seguir aparece com o nome do item e avisa quem lançou', async () => {
  const s = lento(), a = aparelho(s.api);
  await a.lanca(item('a'));
  s.pedidos[0].erro(Object.assign(new Error('saldo insuficiente'), { status: 400, dados: { erro: 'saldo insuficiente' } }));
  await tique();
  assert.equal(a.tardias[0][1].erro.message, 'saldo insuficiente');
  assert.equal(a.get('rejeitados', [])[0].rotulo, '2 × Ração');
  assert.deepEqual(a.ids(), []);
});

test('recusa na hora pode ser descartada da lista (a tela ainda mostra o formulário)', async () => {
  const a = aparelho(async () => { throw Object.assign(new Error('não'), { status: 400, dados: { erro: 'não' } }); });
  const r = await a.lanca(item('a'), 1000);
  assert.equal(r.erro.message, 'não');
  a.fila.descarta(item('a'));
  assert.deepEqual(a.get('rejeitados', []), []);
});

test('sem rede libera na hora e guarda; na volta envia uma vez só', async () => {
  const enviados = [];
  const a = aparelho(async (_p, { body }) => { enviados.push(body.client_id); return { ok: true, avisos: [] }; }, { online: false });
  const inicio = Date.now();
  assert.equal(await a.lanca(item('a'), 5000), null);
  assert.ok(Date.now() - inicio < 1000);
  assert.deepEqual(a.ids(), ['a']);
  a.context.navigator.onLine = true;
  await Promise.all([a.fila.enviar(), a.fila.enviar()]);
  assert.deepEqual(enviados, ['a']);
  assert.deepEqual(a.ids(), []);
});

test('falha de rede no meio mantém o lançamento e os seguintes na fila', async () => {
  const a = aparelho(async () => { throw new Error('rede'); });
  assert.equal(await a.lanca(item('a'), 5000), null);
  await a.lanca(item('b'), 5000);
  assert.deepEqual(a.ids(), ['a', 'b']);
  assert.deepEqual(a.get('rejeitados', []), []);
});

// api() de verdade contra um servidor que aceita a conexão e não responde, ou para no meio da resposta
async function apiContra(responde) {
  const srv = require('node:http').createServer(responde);
  await new Promise(ok => srv.listen(0, '127.0.0.1', ok));
  const base = `http://127.0.0.1:${srv.address().port}`;
  const context = vm.createContext({ fetch: (p, o) => fetch(base + p, o), AbortController, setTimeout, clearTimeout, ArrayBuffer, localStorage: { getItem: () => null }, location: { pathname: '/', hash: '' }, document: {}, window: {} });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'public', 'common.js'), 'utf8') + '\nthis.api = api;', context);
  return { api: context.api, fecha: () => { srv.closeAllConnections(); srv.close(); } };
}
for (const [nome, responde] of [['não responde', () => {}], ['para no meio da resposta', (_q, r) => { r.writeHead(200, { 'Content-Type': 'application/json' }); r.write('{"ok":'); }]]) {
  test(`servidor que ${nome}: o envio desiste no tempo limite e a fila guarda para repetir`, async () => {
    const s = await apiContra(responde);
    try { await assert.rejects(s.api('/api/leituras', { method: 'POST', body: {}, tentativas: 0, limite: 150 }), e => e.rede === true && !e.status); }
    finally { s.fecha(); }
  });
}

test('página de bloqueio com 200 conta como falta de rede: nada sai do aparelho', async () => {
  const s = await apiContra((_q, r) => { r.writeHead(200, { 'Content-Type': 'text/html' }); r.end('<html>Site bloqueado</html>'); });
  try {
    await assert.rejects(s.api('/api/leituras', { method: 'POST', body: {}, tentativas: 0 }), e => e.rede === true && !e.status);
    const a = aparelho(s.api);
    a.fila.guarda(item('a')); await a.fila.enviar();
    assert.deepEqual(a.ids(), ['a']);
  } finally { s.fecha(); }
  const b = aparelho(async () => null);                                    // resposta sem confirmação
  b.fila.guarda(item('b')); await b.fila.enviar();
  assert.deepEqual(b.ids(), ['b']);
});

test('402 ou 404 da hospedagem não vira recusa; recusa do StockFlow pode ser tentada de novo', async () => {
  const a = aparelho(async () => { throw Object.assign(new Error('erro 402'), { status: 402, dados: null }); });
  a.fila.guarda(item('a')); a.fila.guarda(item('b')); await a.fila.enviar();
  assert.deepEqual(a.ids(), ['a', 'b']);
  assert.deepEqual(a.get('rejeitados', []), []);

  let recusa = true;
  const c = aparelho(async () => { if (recusa) throw Object.assign(new Error('saldo insuficiente'), { status: 409, dados: { erro: 'saldo insuficiente' } }); return { ok: true }; });
  c.fila.guarda(item('c')); await c.fila.enviar();
  assert.equal(c.get('rejeitados', []).length, 1);
  recusa = false; c.fila.refaz(item('c')); await c.fila.enviar();
  assert.deepEqual([c.ids(), c.get('rejeitados', [])], [[], []]);
});
