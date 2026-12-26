'use strict';
// SF-055, compilação 2: os quatro bloqueios de saldo do parecer do Codex (B01 a B04), a repetição depois de juntar linhas (M01) e a visibilidade das missões (A03).
// Cada caso parte de L1 com 10 unidades recebidas em 1-A-1 e conferidas na linha i1. A disputa de verdade, com duas conexões, está em sf055-postgres.test.js.
const test = require('node:test');
const assert = require('node:assert/strict');
for (const v of ['DATABASE_URL', 'POSTGRES_URL', 'VERCEL', 'STOCKFLOW_LOJA', 'SESSION_SECRET', 'REQUIRE_LOGIN']) delete process.env[v];
const { open } = require('../lib/db'), S = require('../lib/service'), C = require('../lib/conferencias');
const EAN = '7891000000017', V = '2030-10-10', END = '1-A-1', P = { ean: EAN, nome: 'FICTÍCIO', validade: V, endereco: END };
const ANA = { nome: 'ANA', admin: false }, BIA = { nome: 'BIA', admin: false };

async function massa(t) {
  const db = await open({ url: '', dir: 'memory://' }); t.after(() => db.close());
  const recebe = (lote, qtd, d = {}) => S.leitura(db, { ...P, tipo: 'RECEBIMENTO', lote, qtd, operador: 'BIA', ...d });
  await recebe('L1', 10);
  const c = await C.abrir(db, { tipo: 'VALIDADE', operador: 'ANA' });
  const le = (cid, lote, qtd, d = {}, quem = 'ANA') => C.adicionarItem(db, c.id, { ...P, lote, qtd, client_id: cid, ...d }, quem);
  await le('i1', 'L1', 10);
  const id = async (lote, end = END) => Number((await db.get('SELECT id FROM lotes WHERE lote=? AND endereco=?', [lote, end])).id);
  const saldos = async () => Object.fromEntries((await db.all('SELECT lote, endereco, qtd FROM lotes WHERE qtd<>0 ORDER BY lote, endereco')).map(l => [l.lote + (l.endereco === END ? '' : '@' + l.endereco), Number(l.qtd)]));
  const linhas = async () => (await C.detalhe(db, c.id)).itens.map(i => [i.lote, i.endereco, i.qtd]);
  // o saldo de cada lote tem de ser a soma do que não foi desfeito
  const fecha = async () => { for (const l of await db.all('SELECT l.id, l.lote, l.qtd, COALESCE(SUM(e.delta),0) AS s FROM lotes l LEFT JOIN eventos e ON e.lote_id=l.id AND e.desfeito=0 GROUP BY l.id, l.lote, l.qtd')) assert.equal(Number(l.qtd), Number(l.s), 'saldo e histórico não fecham em ' + l.lote); };
  return { db, c, recebe, le, id, saldos, linhas, fecha, edita: (d, ref = 'i1', quem = ANA) => C.editarItem(db, c.id, ref, d, quem.nome, quem) };
}
const pergunta = de => e => { assert.equal(e.status, 409, e.message); assert.equal(e.dados?.pergunta, 'lote_diferente'); if (de) assert.deepEqual(e.dados.candidatos.map(x => [x.lote, x.endereco, x.qtd]), de); return true; };

test('B01: trocar lote e endereço juntos pergunta, e corrigir não dobra', async t => {
  const m = await massa(t);
  await assert.rejects(m.edita({ lote: 'L2', endereco: '1-A-2' }), pergunta([['L1', END, 10]]));
  assert.deepEqual([await m.saldos(), await m.linhas()], [{ L1: 10 }, [['L1', END, 10]]], 'nada muda até a resposta');
  await m.edita({ lote: 'L2', endereco: '1-A-2', modo: 'corrigir', lote_id: await m.id('L1') });
  assert.deepEqual(await m.saldos(), { 'L2@1-A-2': 10 }); await m.fecha();
  await C.apagar(m.db, m.c.id, { autor: 'ANA' }); assert.deepEqual(await m.saldos(), { L1: 10 }); await m.fecha();
});
test('B01: só o endereço, só a validade e endereço vazio seguem a mesma regra; lote novo de verdade preserva o antigo', async t => {
  for (const [d, depois] of [[{ endereco: '1-A-2' }, { 'L1@1-A-2': 10 }], [{ endereco: '' }, { 'L1@': 10 }], [{ validade: '2031-01-15' }, { L1: 10 }]]) {
    const m = await massa(t);
    await assert.rejects(m.edita(d), pergunta(), JSON.stringify(d)); assert.deepEqual(await m.saldos(), { L1: 10 });
    await m.edita({ ...d, modo: 'corrigir', lote_id: await m.id('L1') }); assert.deepEqual(await m.saldos(), depois, JSON.stringify(d)); await m.fecha();
  }
  const n = await massa(t); await n.edita({ lote: 'L2', endereco: '1-A-2', modo: 'novo' });
  assert.deepEqual(await n.saldos(), { L1: 10, 'L2@1-A-2': 10 }); await n.fecha();
});
test('B01: a resposta só vale para o lote da própria linha', async t => {
  const m = await massa(t); await m.recebe('L3', 7, { endereco: '1-A-2' });
  for (const lote_id of [await m.id('L3', '1-A-2'), 9999, null]) await assert.rejects(m.edita({ lote: 'L2', endereco: '1-A-2', modo: 'corrigir', lote_id }), e => e.status === 409);
  assert.deepEqual(await m.saldos(), { L1: 10, 'L3@1-A-2': 7 });
});

test('B02: corrigir para um lote já contado nesta conferência junta as linhas e o estoque', async t => {
  const m = await massa(t); await m.le('i2', 'L2', 4, { modo: 'novo' });
  await assert.rejects(m.edita({ lote: 'L2' }), pergunta([['L1', END, 10]])); assert.deepEqual(await m.saldos(), { L1: 10, L2: 4 });
  await m.edita({ lote: 'L2', modo: 'corrigir', lote_id: await m.id('L1') });
  assert.deepEqual([await m.linhas(), await m.saldos()], [[['L2', END, 14]], { L2: 14 }]); await m.fecha();
  await m.edita({ qtd: 12 }, 'i2'); assert.deepEqual(await m.saldos(), { L2: 12 }, 'a linha junta continua editável'); await m.fecha();
  await C.removerItem(m.db, m.c.id, 'i2', 'ANA', { nome: 'ANA', admin: true }); assert.deepEqual(await m.saldos(), { L1: 10 }, 'remover devolve tudo'); await m.fecha();
});
test('B02: destino que já existia na loja: nada é zerado sem a pessoa dizer que são as mesmas unidades', async t => {
  const a = await massa(t); await a.recebe('L2', 4);
  // o recebimento veio depois da leitura de i1: nem pergunta, manda conferir
  await assert.rejects(a.edita({ lote: 'L2' }), e => e.status === 409 && !e.dados?.pergunta); assert.deepEqual(await a.saldos(), { L1: 10, L2: 4 });
  for (const [modo, depois] of [['novo', { L1: 10, L2: 6 }], ['corrigir', { L2: 6 }]]) {
    const db = await open({ url: '', dir: 'memory://' }); t.after(() => db.close());
    for (const [lote, qtd] of [['L1', 10], ['L2', 4]]) await S.leitura(db, { ...P, tipo: 'RECEBIMENTO', lote, qtd, operador: 'BIA' });
    const c = await C.abrir(db, { tipo: 'VALIDADE', operador: 'ANA' }); await C.adicionarItem(db, c.id, { ...P, lote: 'L1', qtd: 6, client_id: 'x' }, 'ANA');
    await assert.rejects(C.editarItem(db, c.id, 'x', { lote: 'L2' }, 'ANA', ANA), pergunta([['L1', END, 10]]));
    await C.editarItem(db, c.id, 'x', { lote: 'L2', modo, lote_id: 1 }, 'ANA', ANA);
    assert.deepEqual(Object.fromEntries((await db.all('SELECT lote, qtd FROM lotes WHERE qtd<>0 ORDER BY lote')).map(l => [l.lote, Number(l.qtd)])), depois, modo);
  }
});
test('B02: autoria e avisos seguem as unidades quando as linhas se juntam', async t => {
  const m = await massa(t); await m.le('i2', 'L2', 4, { modo: 'novo' }, 'BIA');
  await m.db.run("UPDATE lotes SET validade_alerta='2030-05-05' WHERE lote='L1'");
  await m.edita({ lote: 'L2', modo: 'corrigir', lote_id: await m.id('L1') });
  assert.deepEqual((await C.detalhe(m.db, m.c.id)).itens[0].por, { BIA: 4, ANA: 10 });
  assert.equal((await m.db.get("SELECT validade_alerta FROM lotes WHERE lote='L2'")).validade_alerta, '2030-05-05', 'o alerta mais curto acompanha');
});

test('B03: reenviar a correção cuja resposta se perdeu não apaga a leitura feita depois', async t => {
  const m = await massa(t), pedido = { lote: 'L2', qtd: 10, modo: 'corrigir', lote_id: await m.id('L1'), edicao_id: 'ed-1', qtd_vista: 10 };
  await m.edita(pedido); await m.le('i3', 'L2', 3); assert.deepEqual(await m.saldos(), { L2: 13 });
  const eventos = async () => Number((await m.db.get('SELECT COUNT(*) AS n FROM eventos')).n), antes = await eventos();
  assert.equal((await m.edita(pedido)).repetido, true); assert.deepEqual([await m.saldos(), await eventos()], [{ L2: 13 }, antes], 'repetição confirma sem lançar de novo');
  await assert.rejects(m.edita({ ...pedido, qtd: 5 }), e => e.status === 409 && /já usado/.test(e.message), 'mesmo identificador com outro conteúdo');
  await assert.rejects(m.edita(pedido, 'i1', { nome: 'BIA', admin: true }), e => e.status === 409, 'identificador de outra pessoa');
  await assert.rejects(m.edita({ qtd: 11, edicao_id: 'ed-2', qtd_vista: 10 }), e => e.status === 409 && e.dados.linha_mudou && e.dados.qtd === 13, 'edição feita sobre a quantidade velha');
  assert.deepEqual(await m.saldos(), { L2: 13 }); await m.edita({ qtd: 11, edicao_id: 'ed-2', qtd_vista: 13 }); assert.deepEqual(await m.saldos(), { L2: 11 }, 'recusa não gasta o identificador'); await m.fecha();
});
test('B03: programa antigo, sem identificador, também não sobrescreve; e editar de novo continua valendo', async t => {
  const m = await massa(t), pedido = { lote: 'L2', qtd: 10, modo: 'novo' };
  await m.edita(pedido); await m.edita(pedido); await m.le('i3', 'L2', 3);
  await assert.rejects(m.edita(pedido), e => e.status === 409 && e.dados.linha_mudou); assert.deepEqual(await m.saldos(), { L1: 10, L2: 13 });
  for (const qtd of [12, 9, 11]) { await m.edita({ qtd }); assert.equal((await m.saldos()).L2, qtd); }
  // compilação 3: voltar a um pedido já usado não se distingue de um reenvio atrasado. Antes passava; agora a pessoa confere (B07).
  await assert.rejects(m.edita({ qtd: 12 }), e => e.status === 409 && e.dados.linha_mudou); assert.equal((await m.saldos()).L2, 11);
});
test('B03: edição que não mudava nada também não pode voltar depois', async t => {
  const m = await massa(t), nada = { qtd: 10, edicao_id: 'ed-0', qtd_vista: 10 };
  await m.edita(nada); await m.le('i3', 'L1', 3); assert.equal((await m.edita(nada)).repetido, true); assert.deepEqual(await m.saldos(), { L1: 13 });
});

test('M01: depois de juntar as linhas, repetir o pedido confirma para quem fez e só para essa pessoa', async t => {
  for (const id of [{ edicao_id: 'ed-j', qtd_vista: 10 }, {}]) {
    const m = await massa(t); await m.le('i2', 'L2', 4, { modo: 'novo' });
    const pedido = { lote: 'L2', modo: 'corrigir', lote_id: await m.id('L1'), ...id };
    await m.edita(pedido); const r = await m.edita(pedido); assert.equal(r.repetido, true); assert.deepEqual([await m.linhas(), await m.saldos()], [[['L2', END, 14]], { L2: 14 }]);
    await assert.rejects(m.edita(pedido, 'i1', BIA), e => [403, 404, 409].includes(e.status)); await assert.rejects(m.edita({ qtd: 3 }, 'nunca-existiu'), e => e.status === 404);
  }
});

test('B04: o destino é travado mesmo quando ainda não existe, sempre depois dos lotes que existem', async t => {
  const m = await massa(t), ordem = [], tx = m.db.tx;
  m.db.tx = fn => tx(x => { for (const k of ['all', 'get', 'run']) { const f = x[k]; x[k] = (q, a) => { if (/FROM lotes WHERE id IN .*FOR UPDATE/.test(q)) ordem.push('existentes'); if (/INSERT INTO lotes/.test(q)) ordem.push('destino'); if (/COALESCE\(obs,''\)<>\?/.test(q)) ordem.push('confere'); return f(q, a); }; } return fn(x); });
  await m.edita({ lote: 'L2', modo: 'corrigir', lote_id: await m.id('L1') });
  assert.deepEqual(ordem.slice(0, 3), ['existentes', 'destino', 'confere']); assert.deepEqual(await m.saldos(), { L2: 10 });
});
test('leitura de lote novo que outra pessoa acabou de receber não apaga o recebimento', async t => {
  const m = await massa(t), tx = m.db.tx; let entrou = false;
  // o recebimento da outra conexão aparece entre a pergunta "existe?" e o lançamento
  m.db.tx = fn => tx(x => { const g = x.get; x.get = async (q, a) => { const r = await g(q, a); if (!entrou && /^SELECT \* FROM lotes WHERE ean=/.test(q) && a[1] === 'L9' && !r) { entrou = true; await S.leitura(x, { ...P, tipo: 'RECEBIMENTO', lote: 'L9', qtd: 4, operador: 'BIA' }); } return r; }; return fn(x); });
  await assert.rejects(m.le('i9', 'L9', 10, { modo: 'novo' }), e => e.status === 409); assert.equal(entrou, true);
});

test('A03: operador não recebe tarefa de outra pessoa em nenhuma das duas consultas', async t => {
  const M = require('../lib/missoes'), U = require('../lib/util'), db = await open({ url: '', dir: 'memory://' }); t.after(() => db.close());
  const dia = n => U.hojeISO(new Date(Date.now() + 864e5 * n));
  for (const nome of ['ANA', 'BIA']) await db.run("INSERT INTO usuarios(nome,ativo,criado_em) VALUES(?,1,'2026-01-01')", [nome]);
  for (const [lote, d] of [['DA-ANA', -3], ['DA-BIA', -4], ['LIVRE', -5]]) await S.leitura(db, { ...P, tipo: 'RECEBIMENTO', lote, qtd: 2, validade: dia(d), operador: 'GESTOR' });
  const todas = await M.listar(db, true); assert.equal(todas.itens.length, 3);
  for (const nome of ['ANA', 'BIA']) await M.atribuir(db, { id: todas.itens.find(i => i.lote === 'DA-' + nome).id, dia: todas.dia, nome, anterior: '' }, 'GESTOR');
  const velha = await M.listar(db, false, 'ANA'), nova = await M.proximas(db, false, 'ANA');
  assert.deepEqual(velha.itens.map(i => i.lote).sort(), ['DA-ANA', 'LIVRE']); assert.deepEqual(nova.itens.map(i => i.lote).sort(), ['DA-ANA', 'LIVRE']);
  assert.ok(!JSON.stringify([velha, nova]).includes('BIA')); assert.deepEqual(Object.keys(velha).sort(), ['dia', 'itens', 'operadores'], 'formato dos programas antigos');
  assert.equal((await M.listar(db, true, 'GESTOR')).itens.length, 3);
});
