'use strict';
// Ganhos de velocidade: nenhum número muda em relação ao caminho completo.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { execFileSync } = require('node:child_process');
const path = require('node:path');

process.env.PGLITE_DIR = 'memory://';
for (const v of ['DATABASE_URL', 'POSTGRES_URL', 'VERCEL', 'STOCKFLOW_LOJA', 'SESSION_SECRET', 'ADMIN_INICIAL', 'REQUIRE_LOGIN']) delete process.env[v];

const { obter } = require('../lib/db');
const S = require('../lib/service');
const U = require('../lib/util');
const A = require('../lib/auth');

const mais = d => U.hojeISO(new Date(Date.now() + d * 864e5));
let db, srv;
const get = async u => (await fetch(`http://127.0.0.1:${srv.address().port}${u}`)).json();

test.before(async () => {
  db = await obter();
  await A.salvarUsuario(db, { nome: 'ANA', pin: '482915', papel: 'operador' });
  // validades vencidas e futuras, ração e não ração, sem preço, sem marca, vendas, liquidação e "vendido" da planilha antiga
  for (let i = 0; i < 40; i++) {
    const ean = String(7891000000100 + i);
    await S.upsertProduto(db, { ean, nome: (i % 3 ? 'AREIA ' : 'RACAO ') + i, preco: i % 7 === 0 ? null : 3.33 + i * 1.17, marca: i % 5 ? 'M' + (i % 6) : null });
    const d = { tipo: 'RECEBIMENTO', ean, lote: 'L' + i, validade: mais([-20, 5, 25, 55, 85, 200, 700][i % 7]), endereco: `${1 + (i % 4)}-${i % 2 ? 'A' : 'B'}-${1 + (i % 3)}`, qtd: 5 + (i % 9), operador: 'ANA' };
    const r = await S.leitura(db, d);
    if (i % 4 === 0) await S.leitura(db, { tipo: 'BAIXA', motivo: i % 8 ? 'Venda' : 'Liquidação', lote_id: r.lote.id, qtd: 2, operador: 'ANA' });
    if (i % 11 === 1) await db.run("UPDATE lotes SET acao='✅ Vendido' WHERE id=?", [r.lote.id]);
    if (i % 6 === 2) await S.leitura(db, { tipo: 'CONTAGEM', lote_id: r.lote.id, qtd: 3, motivo: 'Ronda: corrigido', operador: 'ANA' });
  }
  await S.setSetores(db, { 1: { A: { resp: ['ANA'] }, B: { resp: ['ANA'] } }, 2: { A: { resp: ['ANA'] } } });
  srv = http.createServer((q, r) => require('../lib/app').handler(q, r));
  await new Promise(ok => srv.listen(0, '127.0.0.1', ok));
});
test.after(async () => { srv.close(); await db.close(); });

test('B1: mapa?resumo=1 é o mesmo mapa sem os itens', async () => {
  const cheio = await get('/api/mapa'), curto = await get('/api/mapa?resumo=1');
  assert.ok(cheio.gondolas.length && cheio.gondolas[0].celulas[0].itens.length);
  for (const g of cheio.gondolas) for (const c of g.celulas) delete c.itens;
  assert.deepEqual(curto, cheio);
});

test('B2: perda evitada do resumo igual à calculada sozinha', async () => {
  const [so, res] = [await S.evitada(db), (await S.resumo(db)).evitada];
  assert.ok(so.evitada > 0 && so.legado.lotes > 0 && so.com_desconto.unidades > 0);
  assert.deepEqual(res, so);
});

test('B3: placar soma o mesmo que o mapa completo', async () => {
  const m = await S.mapa(db), [p] = await S.placar(db);
  const celulas = m.gondolas.flatMap(g => g.celulas.filter(c => (m.setores[g.id] || {})[c.lado]));
  for (const k of ['lotes', 'vencidos']) assert.equal(p[k], celulas.reduce((s, c) => s + c[k], 0));
  assert.equal(p.risco, +celulas.reduce((s, c) => s + c.risco, 0).toFixed(2));
  assert.ok(p.ronda7_lotes > 0);
});

test('B4: exceljs não carrega junto com o servidor', () => {
  const saida = execFileSync(process.execPath, ['-e', "require('./lib/app'); console.log(Object.keys(require.cache).some(k => /exceljs/.test(k)))"], { cwd: path.join(__dirname, '..') });
  assert.equal(String(saida).trim(), 'false');
});

test('B5: /api/marcas devolve a mesma lista de /api/lotes', async () => {
  const { marcas } = await get('/api/lotes?limite=1');
  assert.ok(marcas.length > 2);
  assert.deepEqual(await get('/api/marcas'), { marcas });
});
