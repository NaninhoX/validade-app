'use strict';
// Correções da revisão do layout: teto de quantidade, versão do layout, conferência aberta, estorno e deadlock.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

process.env.PGLITE_DIR = 'memory://';
for (const v of ['DATABASE_URL', 'POSTGRES_URL', 'VERCEL', 'STOCKFLOW_LOJA', 'SESSION_SECRET', 'ADMIN_INICIAL', 'REQUIRE_LOGIN']) delete process.env[v];

const { obter } = require('../lib/db');
const S = require('../lib/service');
const U = require('../lib/util');
const P = require('../lib/planograma');
const C = require('../lib/conferencias');

const A = '7891000000017', B = '7891000000024';
const mais = d => U.hojeISO(new Date(Date.now() + d * 864e5));
const V = mais(100);
const dorme = () => new Promise(r => setTimeout(r, 5));

let db;
async function novo() {
  db = db || await obter();
  await db.run('TRUNCATE produtos, lotes, eventos, usuarios, config, planogramas, planograma_feitos, planograma_larguras, conferencias, conferencia_itens, conferencia_ops RESTART IDENTITY');
  for (const [ean, nome] of [[A, 'RAÇÃO A'], [B, 'AREIA B']]) await S.upsertProduto(db, { ean, nome, preco: 10 });
  await S.setGondolasCfg(db, { 3: { modulos: 3, lados: 'AB' }, 4: { modulos: 2, lados: 'A' } });
}
test.after(() => db && db.close());

const entra = (ean, endereco, qtd, o = {}) => S.leitura(db, { tipo: 'RECEBIMENTO', ean, lote: 'L1', validade: V, endereco, qtd, operador: 'ANA', ...o });
const le = d => S.leitura(db, { operador: 'ANA', ...d });
const idLote = async (ean, end) => Number((await db.get('SELECT id FROM lotes WHERE ean=? AND endereco=? ORDER BY id LIMIT 1', [ean, end])).id);
const total = async () => Number((await db.get('SELECT SUM(qtd) AS q FROM lotes')).q);
// troca os módulos 1 e 2 da gôndola (lado A), publica e devolve o plano
async function publicado(g = 3, mexer) {
  let p = await P.criar(db, 'GER');
  const doc = structuredClone(p.doc), l = doc.gondolas[g].A;
  if (mexer) mexer(doc); else [l[0], l[1]] = [l[1], l[0]];
  const s = await P.salvar(db, p.id, { versao: p.versao, doc });
  return P.publicar(db, p.id, { versao: s.versao }, 'GER');
}
const aplica = async p => { await dorme(); await P.aplicar(db, p.id, { assinatura: (await P.previa(db, p.id)).assinatura }, 'GER'); await dorme(); };
const recusa = (fn, status, texto) => assert.rejects(fn, e => { assert.equal(e.status, status, e.message); assert.match(e.message, texto); return true; });

test('A1: código de barras no campo de quantidade vira 400, não erro do banco', async () => {
  await novo();
  await recusa(() => entra(A, '3-A-1', 7891000000017), 400, /quantidade grande demais/);
  await entra(A, '3-A-1', 99999);
  await recusa(async () => le({ tipo: 'CONTAGEM', lote_id: await idLote(A, '3-A-1'), qtd: 100000 }), 400, /grande demais/);
  await recusa(() => S.ajusteTotal(db, { ean: A, endereco: '3-A-1', qtd_total: 3e9, operador: 'ANA' }), 400, /grande demais/);
});

test('A2: versão do layout muda ao aplicar e estornar, e sai nas três leituras', async () => {
  await novo();
  await entra(A, '3-A-1', 10);
  const srv = http.createServer((q, r) => require('../lib/app').handler(q, r));
  await new Promise(ok => srv.listen(0, '127.0.0.1', ok));
  const versoes = async () => Promise.all(['/api/config', '/api/enderecos/3-A-1', '/api/produto/' + A]
    .map(async u => (await (await fetch(`http://127.0.0.1:${srv.address().port}${u}`)).json()).layout));
  try {
    assert.deepEqual(await versoes(), ['', '', '']);
    const p = await publicado();
    await aplica(p);
    assert.deepEqual(await versoes(), Array(3).fill(`plano-${p.id}-1`));
    await P.estornar(db, p.id, 'GER');
    assert.deepEqual(await versoes(), Array(3).fill(`plano-${p.id}-1:estorno`));
  } finally { srv.close(); }
});

test('A2: lista antiga é recusada no lote que o plano mexeu; reenvio continua duplicado', async () => {
  await novo();
  await entra(A, '3-A-1', 10);
  await entra(B, '4-A-1', 6);
  const antiga = await idLote(A, '3-A-1'), fora = await idLote(B, '4-A-1');
  const envio = { tipo: 'BAIXA', motivo: 'Venda', lote_id: antiga, qtd: 1, layout: '', client_id: 'c1' };
  await le(envio);
  const p = await publicado();
  await aplica(p);
  assert.equal((await le(envio)).duplicado, true);
  const msg = /layout da loja mudou/;
  for (const d of [{ tipo: 'CONTAGEM', lote_id: antiga, qtd: 9 }, { tipo: 'AJUSTE', lote_id: antiga, qtd: 9 }, { tipo: 'ETIQUETA', lote_id: antiga, desconto: 30 },
    { tipo: 'BAIXA', motivo: 'Venda', lote_id: antiga, qtd: 1 }, { tipo: 'TRANSFERENCIA', lote_id: antiga, qtd: 1, endereco_destino: '4-A-2' },
    { tipo: 'RECEBIMENTO', ean: B, lote: 'L9', validade: V, endereco: '3-A-1', qtd: 2 }]) await recusa(async () => le({ ...d, layout: '' }), 409, msg);
  await recusa(() => S.retirar(db, { client_id: 'r1', lote_id: antiga, qtd: 1, operador: 'ANA', conferencia: {}, layout: '' }), 409, msg);
  assert.equal(await total(), 15);
  await le({ tipo: 'CONTAGEM', lote_id: fora, qtd: 6, layout: '' });                               // lote que plano nenhum tocou
  await le({ tipo: 'CONTAGEM', lote_id: await idLote(A, '3-A-2'), qtd: 9, layout: `plano-${p.id}-1`, ts: new Date(Date.now() - 2 * 3600e3).toISOString() });   // versão atual: não olha a hora
});

test('A2: aparelho antigo, contagem feita antes do estorno e enviada depois é recusada', async () => {
  await novo();
  await entra(A, '3-A-1', 10);
  const p = await publicado();
  await aplica(p);
  const destino = await idLote(A, '3-A-2'), ts = new Date().toISOString();
  await dorme();
  await P.estornar(db, p.id, 'GER');
  await recusa(async () => le({ tipo: 'CONTAGEM', lote_id: destino, qtd: 10, ts }), 409, /layout da loja mudou/);
  assert.equal(await total(), 10);
});

test('A3: conferência de validade aberta segura o aplicar e o estornar', async () => {
  await novo();
  await entra(A, '3-A-1', 10);
  const c = await C.abrir(db, { tipo: 'VALIDADE', operador: 'ANA' });
  await C.adicionarItem(db, c.id, { ean: A, lote: 'L1', validade: V, endereco: '3-A-1', qtd: 10, client_id: 'k1' }, 'ANA');
  const p = await publicado();
  await recusa(() => aplica(p), 409, new RegExp(`conferência de validade #${c.id}`));
  await C.fechar(db, c.id);
  await aplica(p);
  const d = await C.abrir(db, { tipo: 'VALIDADE', operador: 'ANA' });
  await C.adicionarItem(db, d.id, { ean: A, lote: 'L1', validade: V, endereco: '3-A-2', qtd: 10, client_id: 'k2' }, 'ANA');
  await recusa(() => P.estornar(db, p.id, 'GER'), 409, new RegExp(`#${d.id}`));
});

test('A3: editar item lido antes de o plano mover o lote não dobra o saldo', async () => {
  await novo();
  await entra(A, '3-A-1', 10);
  const c = await C.abrir(db, { tipo: 'VALIDADE', operador: 'ANA' });
  const r = await C.adicionarItem(db, c.id, { ean: A, lote: 'L1', validade: V, endereco: '3-A-1', qtd: 10, client_id: 'k3' }, 'ANA');
  const p = await publicado();
  await db.run("UPDATE conferencias SET fechada_em='x' WHERE id=?", [c.id]);   // simula o plano aplicado antes desta trava
  await aplica(p);
  await db.run('UPDATE conferencias SET fechada_em=NULL WHERE id=?', [c.id]);
  await recusa(() => C.editarItem(db, c.id, r.item.id, { qtd: 11 }, 'ANA'), 409, /layout da loja moveu/);
  assert.equal(await total(), 10);
});

test('A4: validade confirmada depois de aplicar impede o estorno', async () => {
  await novo();
  await le({ tipo: 'RECEBIMENTO', ean: A, lote: 'L1', validade_confirmar: true, endereco: '3-A-1', qtd: 10 });
  const p = await publicado();
  await aplica(p);
  await S.confirmarValidade(db, { lote_id: await idLote(A, '3-A-2'), validade: mais(12), operador: 'ANA' });
  await recusa(() => P.estornar(db, p.id, 'GER'), 409, /validade ou o endereço/);
});

test('A4: venda depois de aplicar explica o saldo', async () => {
  await novo();
  await entra(A, '3-A-1', 10);
  const p = await publicado();
  await aplica(p);
  await le({ tipo: 'BAIXA', motivo: 'Venda', lote_id: await idLote(A, '3-A-2'), qtd: 1 });
  await recusa(() => P.estornar(db, p.id, 'GER'), 409, /há 9 un\. e a mudança levou 10/);
});

const moduloNovo = doc => doc.gondolas[4].A.push({ id: 'novo1', nome: '', largura: 100, origem: null, absorveu: [], prateleiras: [{ altura: 40, itens: [] }] });

test('A4: estorno volta só as gôndolas que o plano mudou e só o último plano', async () => {
  await novo();
  await entra(A, '3-A-1', 10);
  await entra(B, '4-A-1', 6);
  const p1 = await publicado();
  await aplica(p1);
  const p2 = await publicado(4, moduloNovo);
  await aplica(p2);
  await recusa(() => P.estornar(db, p1.id, 'GER'), 409, /último layout/);
  const cfg = await S.getGondolasCfg(db);
  cfg[3].nome = 'Gatos';
  cfg[20] = { tipo: 'area', nome: 'Sacaria', pallets: [{ id: 1 }] };
  await S.setGondolasCfg(db, cfg);
  await P.estornar(db, p2.id, 'GER');
  const d = await S.getGondolasCfg(db);
  assert.equal(d[4].modulos, 2);
  assert.equal(d[3].nome, 'Gatos');
  assert.ok(d[20]);
});

test('A4: gôndola reconfigurada depois do plano fica como está; reversão antiga ainda estorna', async () => {
  await novo();
  await entra(B, '4-A-1', 6);
  const p = await publicado(4, moduloNovo);
  await aplica(p);
  const cfg = await S.getGondolasCfg(db);
  cfg[4].nome = 'Novo nome';
  await S.setGondolasCfg(db, cfg);
  await P.estornar(db, p.id, 'GER');
  assert.equal((await S.getGondolasCfg(db))[4].modulos, 3);

  await aplica(await P.atual(db, true).then(x => x.plano));
  const rev = JSON.parse((await db.get('SELECT reversao FROM planogramas WHERE id=?', [p.id])).reversao);
  delete rev.gondolas_mudadas;
  rev.gondolas = { 4: { tipo: 'gondola', lados: 'A', modulos: 2, nomes: {} } };
  await db.run('UPDATE planogramas SET reversao=? WHERE id=?', [JSON.stringify(rev), p.id]);
  await P.estornar(db, p.id, 'GER');
  const d = await S.getGondolasCfg(db);
  assert.equal(d[4].modulos, 2);
  assert.equal(d[4].nome, 'Novo nome');
  assert.ok(d[3]);
});

test('A5: deadlock repete a leitura uma vez', async () => {
  await novo();
  let falhas = 1;
  const teimoso = { ...db, tx: fn => (falhas-- > 0 ? Promise.reject(Object.assign(new Error('deadlock'), { code: '40P01' })) : db.tx(fn)) };
  const r = await S.leitura(teimoso, { tipo: 'RECEBIMENTO', ean: A, lote: 'L1', validade: V, endereco: '3-A-1', qtd: 1, operador: 'ANA' });
  assert.equal(r.ok, true);
  assert.equal(await total(), 1);
});
