'use strict';
// SF-055, compilação 3: parecer do Codex sobre a compilação 2 (B06, B07, B08 e A05), com banco em memória.
// As disputas com duas conexões estão em sf055-postgres.test.js.
const test = require('node:test');
const assert = require('node:assert/strict');
for (const v of ['DATABASE_URL', 'POSTGRES_URL', 'VERCEL', 'STOCKFLOW_LOJA', 'SESSION_SECRET', 'REQUIRE_LOGIN']) delete process.env[v];
const { open } = require('../lib/db'), S = require('../lib/service'), C = require('../lib/conferencias');
const EAN = '7891000000017', V = '2030-10-10', END = '1-A-1', P = { ean: EAN, nome: 'FICTÍCIO', validade: V, endereco: END };
const ANA = { nome: 'ANA', admin: false }, BIA = { nome: 'BIA', admin: true };

let banco = null;                    // um banco só, esvaziado a cada caso: abrir um por caso levava mais de um minuto
test.after(() => banco?.close());
async function loja(t, lotes = {}) {
  const db = banco ||= await open({ url: '', dir: 'memory://' });
  await db.run('TRUNCATE produtos, lotes, eventos, config, conferencias, conferencia_itens, conferencia_ops, conferencia_removidos, produto_codigos, precos_historico RESTART IDENTITY');
  const recebe = (lote, qtd, d = {}) => S.leitura(db, { ...P, tipo: 'RECEBIMENTO', lote, qtd, operador: 'BIA', ...d });
  for (const [l, q] of Object.entries(lotes)) await recebe(l, q);
  const c = await C.abrir(db, { tipo: 'VALIDADE', operador: 'ANA' });
  const id = async (lote, end = END) => Number((await db.get('SELECT id FROM lotes WHERE lote=? AND endereco=?', [lote, end])).id);
  const le = (cid, lote, qtd, d = {}, quem = 'ANA') => C.adicionarItem(db, c.id, { ...P, lote, qtd, client_id: cid, ...d }, quem);
  const vende = async (lote, qtd) => S.leitura(db, { tipo: 'BAIXA', lote_id: await id(lote), qtd, motivo: 'Venda', operador: 'BIA' });
  const saldos = async () => Object.fromEntries((await db.all('SELECT lote, endereco, qtd FROM lotes WHERE qtd<>0 ORDER BY lote, endereco')).map(l => [l.lote + (l.endereco === END ? '' : '@' + l.endereco), Number(l.qtd)]));
  const linha = async ref => (await C.detalhe(db, c.id)).itens.find(i => i.client_id === ref);
  const fecha = async () => { for (const l of await db.all('SELECT l.lote, l.qtd, COALESCE(SUM(e.delta),0) AS s FROM lotes l LEFT JOIN eventos e ON e.lote_id=l.id AND e.desfeito=0 GROUP BY l.id, l.lote, l.qtd')) assert.equal(Number(l.qtd), Number(l.s), l.lote); };
  return { db, c, recebe, id, le, vende, saldos, linha, fecha, edita: (d, ref = 'i1', quem = ANA) => C.editarItem(db, c.id, ref, d, quem.nome, quem) };
}
const recusa = e => { assert.equal(e.status, 409, e.stack); assert.ok(!e.dados?.pergunta, 'não pergunta: manda contar de novo'); return true; };

// ---------- B06: o destino mudou depois da contagem dele, antes da contagem da origem ----------
const MEXE = {
  'venda de 2': [m => m.vende('L2', 2), { L1: 10, L2: 2 }],
  'venda das 4': [m => m.vende('L2', 4), { L1: 10 }],
  'recebimento de 3': [m => m.recebe('L2', 3), { L1: 10, L2: 7 }],
  'transferência de 1': [async m => S.leitura(m.db, { tipo: 'TRANSFERENCIA', lote_id: await m.id('L2'), qtd: 1, endereco_destino: '1-A-2', operador: 'BIA' }), { L1: 10, L2: 3, 'L2@1-A-2': 1 }],
};
for (const [nome, [mexe, antes]] of Object.entries(MEXE)) for (const modo of [undefined, 'corrigir', 'novo'])
  test(`B06: ${nome} no destino antes de contar a origem, resposta ${modo || 'nenhuma'}: recusa e preserva`, async t => {
    const m = await loja(t, { L1: 10, L2: 4 });
    await m.le('i2', 'L2', 4); await mexe(m); await m.le('i1', 'L1', 10); assert.deepEqual(await m.saldos(), antes);
    await assert.rejects(m.edita({ lote: 'L2', modo, lote_id: modo === 'corrigir' ? await m.id('L1') : undefined }), recusa);
    assert.deepEqual(await m.saldos(), antes); await m.fecha();
    assert.deepEqual([(await m.linha('i1')).qtd, (await m.linha('i2')).qtd], [10, 4], 'as linhas ficam como estavam');
  });
test('B06: venda desfeita antes da junção não deixa o saldo mudar; venda antiga desfeita depois da contagem recusa', async t => {
  const m = await loja(t, { L1: 10, L2: 4 }), v = await m.vende('L2', 1);
  await m.le('i2', 'L2', 3); await S.desfazer(m.db, v.grupo, 'BIA'); await m.le('i1', 'L1', 10);
  await assert.rejects(m.edita({ lote: 'L2', modo: 'corrigir', lote_id: await m.id('L1') }), recusa); assert.deepEqual(await m.saldos(), { L1: 10, L2: 4 });
});
test('B06: recebimento antigo estornado depois da contagem do destino também recusa', async t => {
  const m = await loja(t, { L1: 10, L2: 4 }), r = await m.recebe('L2', 2);
  await m.le('i2', 'L2', 6); await S.desfazer(m.db, r.grupo, 'BIA'); await m.le('i1', 'L1', 10); assert.deepEqual(await m.saldos(), { L1: 10, L2: 4 });
  await assert.rejects(m.edita({ lote: 'L2', modo: 'corrigir', lote_id: await m.id('L1') }), recusa); assert.deepEqual(await m.saldos(), { L1: 10, L2: 4 });
});
test('B06: sem movimento de fora, juntar continua valendo: 14 no destino e zero na origem, também com autores diferentes', async t => {
  for (const quem of ['ANA', 'BIA']) {
    const m = await loja(t, { L1: 10, L2: 4 }); await m.le('i2', 'L2', 4, {}, quem); await m.le('i1', 'L1', 10);
    await m.edita({ lote: 'L2', modo: 'corrigir', lote_id: await m.id('L1') }); assert.deepEqual(await m.saldos(), { L2: 14 }); await m.fecha();
    await m.le('i4', 'L2', 1); assert.deepEqual(await m.saldos(), { L2: 15 }, 'a linha junta continua recebendo leitura');
  }
});
test('B06: destino já juntado antes e vendido depois recusa a terceira junção', async t => {
  const m = await loja(t, { L1: 10, L2: 4, L3: 5 }); await m.le('i2', 'L2', 4); await m.le('i1', 'L1', 10);
  await m.edita({ lote: 'L2', modo: 'corrigir', lote_id: await m.id('L1') }); await m.vende('L2', 6); await m.le('i3', 'L3', 5);
  await assert.rejects(m.edita({ lote: 'L2', modo: 'corrigir', lote_id: await m.id('L3') }, 'i3'), recusa); assert.deepEqual(await m.saldos(), { L2: 8, L3: 5 });
});
test('B06: voltar a linha para o lote antigo não apaga o que chegou nele depois da correção', async t => {
  const m = await loja(t, { L1: 10 }); await m.le('i1', 'L1', 10); await m.edita({ lote: 'L2', modo: 'corrigir', lote_id: await m.id('L1') });
  await m.recebe('L1', 5); await m.le('i4', 'L2', 1); assert.deepEqual(await m.saldos(), { L1: 5, L2: 11 });
  await assert.rejects(m.edita({ lote: 'L1' }), recusa); assert.deepEqual(await m.saldos(), { L1: 5, L2: 11 }); await m.fecha();
});

// ---------- B07: programa antigo, sem identificador ----------
for (const [nome, corpo] of [['só quantidade', q => ({ qtd: q })], ['formulário inteiro', q => ({ qtd: q, lote: 'L1', validade: V, endereco: END })]])
  test(`B07: 10, 9, 8, leitura de 5 e o primeiro pedido de volta (${nome}): fica 13`, async t => {
    const m = await loja(t, { L1: 10 }); await m.le('i1', 'L1', 10);
    await m.edita(corpo(9)); await m.edita(corpo(8)); await m.le('i9', 'L1', 5); assert.deepEqual(await m.saldos(), { L1: 13 });
    for (const q of [9, 8]) await assert.rejects(m.edita(corpo(q)), e => e.status === 409 && e.dados.linha_mudou && e.dados.qtd === 13);
    assert.deepEqual(await m.saldos(), { L1: 13 }); await m.fecha();
  });
test('B07: sem leitura no meio, o pedido antigo também não volta; o reenvio simples só confirma', async t => {
  const m = await loja(t, { L1: 10 }); await m.le('i1', 'L1', 10);
  await m.edita({ qtd: 9 }); assert.equal((await m.edita({ qtd: 9 })).repetido, true); await m.edita({ qtd: 8 });
  await assert.rejects(m.edita({ qtd: 9 }), e => e.status === 409); assert.deepEqual(await m.saldos(), { L1: 8 });
  await m.edita({ qtd: 7 }); assert.deepEqual(await m.saldos(), { L1: 7 }, 'valor novo continua valendo');
});
test('B07: com outra pessoa entre os envios, o programa antigo não passa por cima do que não viu', async t => {
  const m = await loja(t, { L1: 10 }); await m.le('i1', 'L1', 10); await m.edita({ qtd: 9 });
  await assert.rejects(m.edita({ qtd: 8 }, 'i1', BIA), e => e.status === 409 && /remova a linha/.test(e.message), 'BIA também não viu');
  await m.edita({ qtd: 8, versao_vista: (await m.linha('i1')).versao }, 'i1', BIA); await assert.rejects(m.edita({ qtd: 9 }), e => e.status === 409); await assert.rejects(m.edita({ qtd: 6 }), e => e.status === 409 && e.dados.linha_mudou, 'pedido nunca visto, mas a última mudança é de outra pessoa');
  assert.deepEqual(await m.saldos(), { L1: 8 });
});
test('B07: junção, remoção, fechamento e conferência apagada', async t => {
  const m = await loja(t, { L1: 10, L2: 4 }); await m.le('i2', 'L2', 4); await m.le('i1', 'L1', 10);
  await m.edita({ qtd: 9 }); const junta = { lote: 'L2', modo: 'corrigir', lote_id: await m.id('L1') }; await m.edita(junta); await m.le('i9', 'L2', 1);
  assert.deepEqual(await m.saldos(), { L2: 14 }); assert.equal((await m.edita(junta)).repetido, true, 'a linha não existe mais: o pedido já valeu');
  await assert.rejects(m.edita({ qtd: 9 }), e => [404, 409].includes(e.status)); assert.deepEqual(await m.saldos(), { L2: 14 });
  await m.edita({ qtd: 13 }, 'i2'); await C.fechar(m.db, m.c.id, null, ANA); assert.equal((await m.edita({ qtd: 13 }, 'i2')).repetido, true); await assert.rejects(m.edita({ qtd: 12 }, 'i2'), e => e.status === 409);
  const n = await loja(t, { L1: 10 }); await n.le('i1', 'L1', 10); await n.edita({ qtd: 9 }); await C.removerItem(n.db, n.c.id, 'i1', 'ANA', ANA);
  await n.edita({ qtd: 9 }).catch(e => assert.ok([404, 409].includes(e.status))); assert.deepEqual(await n.saldos(), { L1: 10 });
  await C.apagar(n.db, n.c.id, { autor: 'ANA' }); assert.equal(Number((await n.db.get('SELECT COUNT(*) AS n FROM conferencia_ops')).n), 0);
});

test('B07: linha que nunca mudou não deixa dúvida: outra pessoa autorizada corrige pelo programa antigo', async t => {
  const m = await loja(t, { L1: 10 }); await m.le('i1', 'L1', 10); await m.edita({ qtd: 8 }, 'i1', BIA); assert.deepEqual(await m.saldos(), { L1: 8 });
});

// ---------- B08: a tela mostrava outra linha ----------
const form = (d, vista) => ({ qtd: 10, lote: 'L1', validade: V, endereco: END, edicao_id: 'e' + Math.random(), qtd_vista: 10, ...(vista ? { versao_vista: vista } : {}), ...d });
for (const [nome, troca, ficou] of [['lote', { lote: 'L2' }, { L2: 10 }], ['endereço', { endereco: '1-A-2' }, { 'L1@1-A-2': 10 }], ['validade', { validade: '2031-01-15' }, { L1: 10 }]])
  for (const comVersao of [true, false]) for (const quem of [ANA, BIA])
    test(`B08: ${nome} já corrigido em outro aparelho (${comVersao ? 'com' : 'sem'} versão, ${quem.nome}): a tela velha não desfaz`, async t => {
      const m = await loja(t, { L1: 10 }); await m.le('i1', 'L1', 10); const vista = comVersao ? (await m.linha('i1')).versao : undefined;
      await m.edita(form({ ...troca, modo: 'corrigir', lote_id: await m.id('L1') }, vista));
      await assert.rejects(m.edita(form({ qtd: 8 }, vista), 'i1', quem), e => e.status === 409 && e.dados.linha_mudou);
      assert.deepEqual(await m.saldos(), ficou); assert.equal((await m.linha('i1')).qtd, 10); await m.fecha();
    });
test('B08: mudou e voltou ao valor original: a versão ainda acusa', async t => {
  const m = await loja(t, { L1: 10 }); await m.le('i1', 'L1', 10); const v = (await m.linha('i1')).versao; assert.ok(v);
  await m.edita({ qtd: 9, edicao_id: 'a', qtd_vista: 10, versao_vista: v }); const v2 = (await m.linha('i1')).versao; await m.edita({ qtd: 10, edicao_id: 'b', qtd_vista: 9, versao_vista: v2 });
  await assert.rejects(m.edita({ qtd: 8, edicao_id: 'c', qtd_vista: 10, versao_vista: v }), e => e.status === 409 && e.dados.linha_mudou); assert.deepEqual(await m.saldos(), { L1: 10 });
});
test('B08: a resposta traz a versão nova; duas correções seguidas no mesmo aparelho valem e a repetição confirma primeiro', async t => {
  const m = await loja(t, { L1: 10 }), r0 = await m.le('i1', 'L1', 10);
  const p1 = form({ qtd: 9 }, r0.item.versao), r1 = await m.edita(p1); assert.ok(r1.versao && r1.versao !== r0.item.versao);
  const r2 = await m.edita({ qtd: 7, edicao_id: 'z', qtd_vista: 9, versao_vista: r1.versao }); assert.deepEqual(await m.saldos(), { L1: 7 });
  const rep = await m.edita(p1); assert.deepEqual([rep.repetido, rep.versao], [true, r1.versao], 'a repetição devolve a versão que ela deixou'); assert.notEqual(r2.versao, r1.versao);
  assert.ok(!('mudanca' in (await m.linha('i1'))), 'o controle interno não sai para a tela');
});
test('B08: a pergunta respondida depois de a linha mudar é recusada', async t => {
  const m = await loja(t, { L1: 10 }); await m.le('i1', 'L1', 10); const v = (await m.linha('i1')).versao, p = form({ lote: 'L2', edicao_id: 'q' }, v);
  await assert.rejects(m.edita(p), e => e.dados?.pergunta === 'lote_diferente'); await m.edita({ endereco: '1-A-2', modo: 'corrigir', lote_id: await m.id('L1'), edicao_id: 'w', versao_vista: v }, 'i1', BIA);
  await assert.rejects(m.edita({ ...p, modo: 'corrigir', lote_id: await m.id('L1') }), e => e.status === 409 && e.dados.linha_mudou); assert.deepEqual(await m.saldos(), { 'L1@1-A-2': 10 });
});
test('B08: leitura repetida pela rede devolve a versão que ela deixou, só enquanto nada veio depois', async t => {
  const m = await loja(t, { L1: 10 }), r = await m.le('i1', 'L1', 10); assert.equal((await m.le('i1', 'L1', 10)).versao, r.item.versao);
  await m.le('i2', 'L1', 1); assert.ok(!(await m.le('i1', 'L1', 10)).versao);
});

test('remover ou desfazer com a tela velha não apaga a leitura que outro aparelho pôs na linha', async t => {
  const m = await loja(t, { L1: 10 }); await m.le('i1', 'L1', 10); const v = (await m.linha('i1')).versao; await m.le('i2', 'L1', 3, {}, 'BIA'); assert.deepEqual(await m.saldos(), { L1: 13 });
  const tira = vista => C.removerItem(m.db, m.c.id, 'i1', 'ANA', ANA, { versao_vista: vista });
  await assert.rejects(tira(v), e => e.status === 409 && e.dados.linha_mudou && e.dados.qtd === 13); assert.deepEqual(await m.saldos(), { L1: 13 });
  await tira((await m.linha('i1')).versao); assert.deepEqual(await m.saldos(), { L1: 10 }); await tira(v); assert.deepEqual(await m.saldos(), { L1: 10 }, 'repetir a remoção que valeu só confirma'); await m.fecha();
});

// ---------- A05: etiqueta ----------
const etiqueta = async (m, lote, pct) => pct && m.db.run('UPDATE lotes SET acao=? WHERE lote=?', [`Etiquetado ${pct}%`, lote]);
for (const [a, b, fim] of [[0, 40, null], [40, 0, null], [10, 40, 'Etiquetado 10%'], [40, 10, 'Etiquetado 10%'], [40, 40, 'Etiquetado 40%'], [0, 0, null]])
  test(`A05: juntar etiqueta ${a}% com ${b}% dá ${fim || 'nova conferência'}, e remover devolve as duas`, async t => {
    const m = await loja(t, { L1: 10, L2: 4 }); await etiqueta(m, 'L1', a); await etiqueta(m, 'L2', b); await m.le('i2', 'L2', 4); await m.le('i1', 'L1', 10);
    await m.edita({ lote: 'L2', modo: 'corrigir', lote_id: await m.id('L1') });
    const acao = async l => (await m.db.get('SELECT acao FROM lotes WHERE lote=?', [l])).acao; assert.equal(await acao('L2'), fim); assert.deepEqual(await m.saldos(), { L2: 14 });
    await C.apagar(m.db, m.c.id, { autor: 'ANA' }); assert.deepEqual([await m.saldos(), await acao('L1'), await acao('L2')], [{ L1: 10, L2: 4 }, a ? `Etiquetado ${a}%` : null, b ? `Etiquetado ${b}%` : null]);
  });
test('A05: destino vazio fica com a etiqueta de quem chegou', async t => {
  const m = await loja(t, { L1: 10 }); await etiqueta(m, 'L1', 40); await m.le('i1', 'L1', 10); await m.edita({ lote: 'L2', modo: 'corrigir', lote_id: await m.id('L1') });
  assert.equal((await m.db.get("SELECT acao FROM lotes WHERE lote='L2'")).acao, 'Etiquetado 40%');
});
