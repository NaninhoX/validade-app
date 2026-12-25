'use strict';
// SF-047 A: medidas, gôndolas e planta do mapa são gravadas juntas, ou nada muda.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
for (const k of ['DATABASE_URL', 'POSTGRES_URL', 'VERCEL', 'SESSION_SECRET', 'STOCKFLOW_LOJA', 'ADMIN_INICIAL', 'REQUIRE_LOGIN', 'DEMO', 'DEMO_INICIAL']) delete process.env[k];
process.env.PGLITE_DIR = 'memory://';
const S = require('../lib/service'), C = require('../lib/personalizacao'), U = require('../lib/util');
const { obter } = require('../lib/db');
const { handler } = require('../lib/app');

let db, srv, base;
test.before(async () => {
  db = await obter();
  srv = http.createServer((q, r) => handler(q, r));
  await new Promise(ok => srv.listen(0, '127.0.0.1', ok));
  base = 'http://127.0.0.1:' + srv.address().port;
});
test.after(async () => { await new Promise(ok => srv.close(ok)); await db.close(); });
test.beforeEach(async () => {
  await db.run('TRUNCATE config, planogramas, produtos, lotes, eventos, precos_historico RESTART IDENTITY');
  U.setAreas([19], [9, 10]);
  await C.iniciar(db, { gondolas: 3, lados: 'AB', modulos: 3 });
});

const api = async (metodo, url, body) => {
  const r = await fetch(base + url, { method: metodo, headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'validade' }, body: body && JSON.stringify(body) });
  return { status: r.status, json: await r.json() };
};
const ler = async () => (await api('GET', '/api/mapa')).json;
const guardado = () => db.all("SELECT chave, valor FROM config WHERE chave IN ('dimensoes','gondolas_cfg','layout') ORDER BY chave");
const recebe = (endereco, qtd = 5) => S.leitura(db, { tipo: 'RECEBIMENTO', ean: '7891000000017', nome: 'Sabonete fictício', lote: 'A', validade: U.hojeISO(new Date(Date.now() + 50 * 864e5)), qtd, endereco, operador: 'TESTE' });
const saldo = () => db.all('SELECT endereco, qtd, atualizado_em FROM lotes ORDER BY id');
// Uma edição que mexe nas três partes: medida padrão, gôndola nova e sua caixa na planta.
function edita(m, x = 500) {
  const gondolas = structuredClone(m.gondolas_cfg), layout = structuredClone(m.layout);
  gondolas[4] = { tipo: 'gondola', lados: 'A', modulos: 2 };
  layout.gondolas.push({ id: 4, x, y: 250, w: 100, h: 60, rot: 0 });
  return { revisao: m.revisao_mapa, dimensoes: { ...m.dimensoes, modulo_c: 120 }, gondolas, layout };
}

test('o mapa informa a revisão e grava as três partes num pedido', async () => {
  const m = await ler();
  assert.match(m.revisao_mapa, /^[0-9a-f]{24}$/);
  const r = await api('PUT', '/api/mapa', edita(m));
  assert.equal(r.status, 200, r.json.erro);
  const novo = await ler();
  assert.equal(novo.dimensoes.modulo_c, 120);
  assert.equal(novo.gondolas_cfg[4].modulos, 2);
  assert.ok(novo.layout.gondolas.some(g => g.id === 4));
  assert.equal(novo.revisao_mapa, r.json.revisao_mapa);
  assert.notEqual(novo.revisao_mapa, m.revisao_mapa);
  assert.deepEqual([r.json.dimensoes, r.json.gondolas_cfg, r.json.layout], [novo.dimensoes, novo.gondolas_cfg, novo.layout]);
});

test('falha em qualquer parte desfaz todas e não mexe no estoque', async () => {
  await recebe('1-A-1');
  const antes = await guardado(), lotes = await saldo(), m = await ler();
  const quebras = {
    dimensoes: e => { e.dimensoes.modulo_c = 9999; },
    gondolas: e => { e.gondolas[4].porLado = { A: 99 }; },
    layout: e => { e.layout.gondolas.push({ ...e.layout.gondolas[0] }); },
  };
  for (const [parte, quebra] of Object.entries(quebras)) {
    const e = edita(m); quebra(e);
    assert.equal((await api('PUT', '/api/mapa', e)).status, 400, parte);
    assert.deepEqual(await guardado(), antes, parte);
  }
  // Queda do banco em cada gravação, e não só recusa de validação.
  for (const chave of ['dimensoes', 'gondolas_cfg', 'layout']) {
    const comQueda = { kind: null, tx: fn => db.tx(t => {
      const q = { ...t, run: (sql, a = []) => (/INSERT INTO config/.test(sql) && a[0] === chave ? Promise.reject(new Error('queda em ' + chave)) : t.run(sql, a)) };
      q.tx = f => f(q);
      return fn(q);
    }) };
    await assert.rejects(S.salvarMapa(comQueda, edita(m)), new RegExp('queda em ' + chave));
    assert.deepEqual(await guardado(), antes, chave);
  }
  assert.deepEqual(await saldo(), lotes);
  assert.equal((await api('PUT', '/api/mapa', edita(m))).status, 200);
  assert.deepEqual(await saldo(), lotes);
});

test('resposta perdida: repetir o mesmo pedido confirma sem conflito', async () => {
  const e = edita(await ler());
  const um = await api('PUT', '/api/mapa', e), depois = await guardado(), dois = await api('PUT', '/api/mapa', e);
  assert.deepEqual([um.status, dois.status], [200, 200]);
  assert.deepEqual(dois.json, um.json);
  assert.deepEqual(await guardado(), depois);
});

test('dois administradores: o segundo recebe conflito e não apaga o trabalho do primeiro', async () => {
  const m = await ler();
  const rs = await Promise.all([api('PUT', '/api/mapa', edita(m, 500)), api('PUT', '/api/mapa', edita(m, 700))]);
  assert.deepEqual(rs.map(r => r.status).sort(), [200, 409]);
  const perdeu = rs.find(r => r.status === 409), venceu = rs.find(r => r.status === 200);
  assert.equal(perdeu.json.mapa_mudou, true);
  assert.deepEqual((await ler()).layout, venceu.json.layout);
});

test('gravação de programa antigo também muda a revisão', async () => {
  const m = await ler();
  assert.equal((await api('PUT', '/api/dimensoes', { ...m.dimensoes, ponta_c: 90 })).status, 200);
  assert.equal((await api('PUT', '/api/mapa', edita(m))).status, 409);
  assert.equal((await ler()).dimensoes.ponta_c, 90);
  assert.equal((await api('PUT', '/api/layout', m.layout)).status, 200);
  assert.equal((await api('PUT', '/api/gondolas', m.gondolas_cfg)).status, 200);
});

test('sem revisão o pedido é recusado, e endereço ocupado não sai do mapa', async () => {
  await recebe('3-A-3');
  const m = await ler(), antes = await guardado();
  const semRevisao = edita(m); delete semRevisao.revisao;
  assert.equal((await api('PUT', '/api/mapa', semRevisao)).status, 400);
  const tira = edita(m); delete tira.gondolas[3];
  const r = await api('PUT', '/api/mapa', tira);
  assert.equal(r.status, 409);
  assert.match(r.json.erro, /Há produtos em 3-A-3/);
  assert.equal(r.json.mapa_mudou, undefined);
  assert.deepEqual(await guardado(), antes);
});

test('partes que não mudaram podem ser omitidas', async () => {
  const m = await ler(), e = edita(m);
  const r = await api('PUT', '/api/mapa', { revisao: e.revisao, layout: { ...m.layout, largura: 900 } });
  assert.equal(r.status, 200, r.json.erro);
  assert.deepEqual([r.json.dimensoes, r.json.gondolas_cfg, r.json.layout.largura], [m.dimensoes, m.gondolas_cfg, 900]);
});

test('só administrador grava o mapa', () => {
  const rotas = fs.readFileSync(path.join(__dirname, '../lib/app.js'), 'utf8');
  assert.match(rotas, /\['PUT', \/\^\\\/api\\\/mapa\$\/, \{ admin: true \}/);
});
