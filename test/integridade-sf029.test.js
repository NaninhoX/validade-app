'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
process.env.PGLITE_DIR = 'memory://';
for (const v of ['DATABASE_URL', 'POSTGRES_URL', 'VERCEL', 'STOCKFLOW_LOJA', 'SESSION_SECRET', 'ADMIN_INICIAL', 'REQUIRE_LOGIN']) delete process.env[v];
const { obter } = require('../lib/db');
const S = require('../lib/service');
const P = require('../lib/planograma');
const C = require('../lib/conferencias');
const A = '7891000000017', B = '7891000000024', operador = 'TESTE';
const dados = { ean: A, lote: 'L1', validade: '2030-10-10', endereco: '3-A-1', qtd: 10 };
let db;
const le = d => S.leitura(db, { operador, ...d });
const origem = async () => db.get("SELECT * FROM lotes WHERE endereco='3-A-1' AND ean=?", [A]);
const total = async () => Number((await db.get('SELECT sum(qtd) AS n FROM lotes')).n);
const pausa = () => new Promise(r => setTimeout(r, 5));
async function plano(g = 3) {
  const p = await P.criar(db, operador), doc = structuredClone(p.doc), a = doc.gondolas[g].A;
  [a[1], a[0]] = [a[0], a[1]];
  const s = await P.salvar(db, p.id, { versao: p.versao, doc });
  await P.publicar(db, p.id, { versao: s.versao }, operador);
  await pausa();
  await P.aplicar(db, p.id, await P.previa(db, p.id), operador);
  return p.id;
}
test.beforeEach(async () => {
  db ||= await obter();
  await db.run('TRUNCATE produtos, lotes, eventos, config, planogramas, planograma_feitos, planograma_larguras, conferencias, conferencia_itens, conferencia_ops RESTART IDENTITY');
  for (const ean of [A, B]) await S.upsertProduto(db, { ean, nome: 'FICTÍCIO ' + ean, preco: 10 });
  await S.setGondolasCfg(db, { 3: { modulos: 2, lados: 'A' }, 4: { modulos: 2, lados: 'A' } });
  await le({ ...dados, tipo: 'RECEBIMENTO' });
});
test.after(() => db?.close());

test('Contagem da lista inicial confirmada após a mudança não devolve estoque à origem', async () => {
  const lote_id = (await origem()).id;
  await plano();
  await assert.rejects(le({ tipo: 'CONTAGEM', lote_id, qtd: 10, layout: '' }), { status: 409 });
  assert.equal((await origem()).qtd, 0);
  assert.equal(await total(), 10);
});

test('Conferência antiga não acumula nova leitura depois que o plano move o lote', async () => {
  const c = await C.abrir(db, { tipo: 'VALIDADE', operador });
  const add = client_id => C.adicionarItem(db, c.id, { ...dados, client_id }, operador);
  await add('anterior');
  await db.run("UPDATE conferencias SET fechada_em='legado' WHERE id=?", [c.id]);
  await plano();
  await db.run('UPDATE conferencias SET fechada_em=NULL WHERE id=?', [c.id]);
  await assert.rejects(add('nova'), { status: 409 });
  assert.equal((await add('anterior')).duplicado, true);
  assert.equal(await db.get("SELECT 1 FROM conferencia_ops WHERE client_id='nova'"), null);
  assert.equal(await total(), 10);
});

test('Recebimento legado e transferência para destino reorganizado são recusados', async () => {
  await le({ ...dados, tipo: 'RECEBIMENTO', ean: B, endereco: '4-A-1' });
  const ts = new Date().toISOString();
  await plano(4);
  await assert.rejects(le({ ...dados, tipo: 'RECEBIMENTO', endereco: '4-A-1', ts }), { status: 409 });
  await assert.rejects(le({ tipo: 'TRANSFERENCIA', lote_id: (await origem()).id, qtd: 5, endereco_destino: '4-A-2', layout: '' }), { status: 409 });
  assert.equal(await total(), 20);
});

test('Reorganização em outra gôndola não invalida uma lista feita após o estorno', async () => {
  await le({ ...dados, tipo: 'RECEBIMENTO', ean: B, endereco: '4-A-1' });
  const id = await plano();
  await P.estornar(db, id, operador);
  await P.descartar(db, id);
  const layout = await S.getLayoutVersao(db);
  await plano(4);
  await le({ tipo: 'CONTAGEM', lote_id: (await origem()).id, qtd: 9, layout });
  assert.equal(await total(), 19);
});

test('Estorno preserva a pendência de validade alterada depois da aplicação', async () => {
  const id = await plano();
  await db.run("UPDATE lotes SET validade_confirmar=1 WHERE endereco='3-A-2'");
  await P.estornar(db, id, operador);
  assert.equal((await db.get("SELECT validade_confirmar AS v FROM lotes WHERE endereco='3-A-2'")).v, 1);
});

test('Estorno legado não desfaz nomes e módulos ajustados posteriormente', async () => {
  const id = await plano();
  const rev = JSON.parse((await db.get('SELECT reversao FROM planogramas WHERE id=?', [id])).reversao);
  delete rev.gondolas_mudadas;
  rev.gondolas = { 3: { modulos: 2, nomes: {} } };
  await db.run('UPDATE planogramas SET reversao=? WHERE id=?', [JSON.stringify(rev), id]);
  const cfg = await S.getGondolasCfg(db);
  cfg[3].modulos = 3;
  cfg[3].nomes = { 'A-1': 'Novo' };
  await S.setGondolasCfg(db, cfg);
  await P.estornar(db, id, operador);
  assert.equal((await S.getGondolasCfg(db))[3].nomes['A-1'], 'Novo');
});

for (const tipo of ['BAIXA', 'TRANSFERENCIA']) test('Contagem offline preserva saldo após ' + tipo, async () => {
  const l = await origem(), ts = new Date().toISOString();
  await pausa();
  await le({ tipo, lote_id: l.id, qtd: 4, motivo: 'Venda', endereco_destino: '4-A-1' });
  const d = { tipo: 'CONTAGEM', lote_id: l.id, qtd: 10 };
  await assert.rejects(le({ ...d, saldo_visto: l.qtd, atualizado_visto: l.atualizado_em }), { status: 409 });
  await assert.rejects(le({ ...d, ts }), { status: 409 });
  assert.equal((await origem()).qtd, 6);
  const nova = { ...d, qtd: 6, saldo_visto: 6, atualizado_visto: (await origem()).atualizado_em, client_id: 'recontagem' };
  await le(nova);
  assert.equal((await le(nova)).duplicado, true);
});

test('Conferência recusa 100 mil em uma ou várias leituras', async () => {
  const c = await C.abrir(db, { tipo: 'CONTAGEM', operador });
  const add = qtd => C.adicionarItem(db, c.id, { ...dados, qtd }, operador);
  await assert.rejects(add(100000), { status: 400 });
  await add(60000);
  await assert.rejects(add(40000), { status: 400 });
  assert.equal((await db.get('SELECT qtd FROM conferencia_itens WHERE conferencia_id=?', [c.id])).qtd, 60000);
});

test('Validade não soma o novo bip sobre saldo anterior à venda', async () => {
  const c = await C.abrir(db, { tipo: 'VALIDADE', operador });
  await C.adicionarItem(db, c.id, { ...dados, client_id: 'inicial' }, operador);
  await le({ tipo: 'BAIXA', lote_id: (await origem()).id, qtd: 4, motivo: 'Venda' });
  await pausa();
  await assert.rejects(C.adicionarItem(db, c.id, { ...dados, qtd: 1, client_id: 'depois' }, operador), { status: 409 });
  assert.equal((await origem()).qtd, 6);
  assert.equal((await db.get('SELECT qtd FROM conferencia_itens WHERE conferencia_id=?', [c.id])).qtd, 10);
  assert.equal(await db.get("SELECT 1 FROM conferencia_ops WHERE client_id='depois'"), null);
});

test('Aplicação e estorno sem movimento ainda dão referência para a próxima lista', async () => {
  await le({ ...dados, tipo: 'RECEBIMENTO', ean: B, endereco: '4-A-1' });
  await plano();
  const p = await P.criar(db, operador), doc = structuredClone(p.doc);
  doc.gondolas[4].A.push({ id: 'novo1', nome: '', largura: 100, origem: null, absorveu: [], prateleiras: [{ altura: 40, itens: [] }] });
  const s = await P.salvar(db, p.id, { versao: p.versao, doc });
  await P.publicar(db, p.id, { versao: s.versao }, operador);
  await pausa();
  const aplicacao = await P.aplicar(db, p.id, await P.previa(db, p.id), operador);
  assert.equal(await db.get('SELECT 1 FROM eventos WHERE grupo=?', [aplicacao.grupo]), null);
  const v1 = await S.getLayoutVersao(db);
  await P.estornar(db, p.id, operador);
  const v2 = await S.getLayoutVersao(db);
  await P.descartar(db, p.id);
  await plano(4);
  const l = await db.get("SELECT id FROM lotes WHERE endereco='3-A-2'");
  for (const layout of [v1, v2]) await le({ tipo: 'CONTAGEM', lote_id: l.id, qtd: 10, layout });
  assert.equal(await total(), 20);
});
