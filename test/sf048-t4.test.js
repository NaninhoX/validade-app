'use strict';
// SF-048 T4: o celular reenvia a remoção de um item quando a resposta se perde. O reenvio confirma, sem novo efeito.
const test = require('node:test');
const assert = require('node:assert/strict');
for (const k of ['DATABASE_URL', 'POSTGRES_URL', 'VERCEL', 'SESSION_SECRET', 'STOCKFLOW_LOJA', 'REQUIRE_LOGIN']) delete process.env[k];
process.env.PGLITE_DIR = 'memory://';
const S = require('../lib/service');
const U = require('../lib/util');
const CF = require('../lib/conferencias');
const { open } = require('../lib/db');

const EAN = '7891000000017', EAN2 = '7891000000024';
const ANA = { nome: 'ANA', admin: false }, BIA = { nome: 'BIA', admin: false }, LIA = { nome: 'LIA', admin: false };
let db;
test.before(async () => { db = await open({ dir: 'memory://' }); U.setAreas([19]); });
test.after(() => db.close());
test.beforeEach(async () => {
  await db.run('TRUNCATE produtos, lotes, eventos, config, conferencias, conferencia_itens, conferencia_ops RESTART IDENTITY');
  await db.run('TRUNCATE conferencia_removidos').catch(() => {});   // não existe antes da correção
  await S.upsertProduto(db, { ean: EAN, nome: 'Ração fictícia', preco: 20 });
  await S.upsertProduto(db, { ean: EAN2, nome: 'Bola fictícia', preco: 10 });
});

const mais = d => { const x = new Date(); x.setDate(x.getDate() + d); return U.hojeISO(x); };
const abre = (tipo = 'CONTAGEM') => CF.abrir(db, { tipo, operador: 'ANA', endereco: '1-A-1' });
const le = (c, cid, ean = EAN, qtd = 2, extra = {}, op = 'ANA') => CF.adicionarItem(db, c.id, { client_id: cid, ean, qtd, ...extra }, op);
const foto = async () => ({
  lotes: await db.all('SELECT * FROM lotes ORDER BY id'), eventos: await db.all('SELECT * FROM eventos ORDER BY id'),
  itens: await db.all('SELECT * FROM conferencia_itens ORDER BY id'),
});
const naoAchou = e => e.status === 404 && e.message === 'item não encontrado';

test('VALIDADE: reenviar a remoção confirma sem novo efeito em saldo, eventos ou autoria', async () => {
  const c = await abre('VALIDADE');
  await le(c, 'v1', EAN, 5, { lote: 'L1', validade: mais(60), modo: 'novo' });
  await le(c, 'v2', EAN2, 3, { lote: 'L2', validade: mais(90), modo: 'novo' });
  const antes = await foto();
  assert.deepEqual(antes.lotes.map(l => Number(l.qtd)), [5, 3]);

  await CF.removerItem(db, c.id, 'v1', 'ANA', ANA);
  const depois = await foto();
  assert.deepEqual(depois.lotes.map(l => Number(l.qtd)), [0, 3]);
  assert.ok(depois.eventos.length >= antes.eventos.length);
  assert.equal(depois.itens.length, 1);

  const r = await CF.removerItem(db, c.id, 'v1', 'ANA', ANA);
  assert.equal(r.ok, true);
  assert.equal(r.conferencia.linhas, 1);
  assert.deepEqual(await foto(), depois);
});

test('reenvio por id, sem "quem", e de item da lista esperada (sem registro nas leituras)', async () => {
  const c = await abre();
  const { item } = await le(c, 'a1');
  await CF.removerItem(db, c.id, item.id);
  assert.equal((await CF.removerItem(db, c.id, item.id)).ok, true);
  assert.equal((await CF.removerItem(db, c.id, 'a1')).ok, true);          // o mesmo item pelo outro nome
  await CF.carregarEsperado(db, c.id, { linhas: [{ ean: EAN2, qtd: 4 }] });
  const esp = (await CF.detalhe(db, c.id)).itens[0];
  await CF.removerItem(db, c.id, esp.client_id, 'ANA', ANA);
  assert.equal((await CF.removerItem(db, c.id, esp.client_id, 'ANA', ANA)).ok, true);
});

test('o que nunca foi uma linha desta conferência continua 404', async () => {
  const c = await abre(), outra = await abre();
  const { item } = await le(c, 'a1');
  await le(c, 'a2');                                                       // somada na linha a1: nunca foi linha própria
  await le(outra, 'b1');
  await assert.rejects(CF.removerItem(db, c.id, 'a2', 'ANA', ANA), naoAchou);
  await assert.rejects(CF.removerItem(db, c.id, 'nunca', 'ANA', ANA), naoAchou);
  await assert.rejects(CF.removerItem(db, c.id, 'b1', 'ANA', ANA), naoAchou);
  await CF.removerItem(db, c.id, 'a1', 'ANA', ANA);
  await assert.rejects(CF.removerItem(db, c.id, 'a2', 'ANA', ANA), naoAchou);
  await assert.rejects(CF.removerItem(db, outra.id, 'a1', 'ANA', ANA), naoAchou);
  await assert.rejects(CF.removerItem(db, outra.id, item.id, 'ANA', ANA), naoAchou);
});

test('quem leu reenvia a própria remoção; terceiro e conferência fechada seguem como antes', async () => {
  const c = await abre();
  await le(c, 'b1', EAN, 1, {}, 'BIA');
  await le(c, 'a1', EAN2);
  await CF.removerItem(db, c.id, 'b1', 'BIA', BIA);
  assert.equal((await CF.removerItem(db, c.id, 'b1', 'BIA', BIA)).ok, true);
  // ANA abriu a conferência, mas não removeu: confirmar esconderia uma linha que voltou com outra chave
  await assert.rejects(CF.removerItem(db, c.id, 'b1', 'ANA', ANA), naoAchou);
  await assert.rejects(CF.removerItem(db, c.id, 'b1', 'LIA', LIA), naoAchou);
  await assert.rejects(CF.removerItem(db, c.id, 'a1', 'LIA', LIA), { status: 403 });
  await CF.fechar(db, c.id);
  await assert.rejects(CF.removerItem(db, c.id, 'b1', 'ANA', ANA), { status: 409 });
});
