'use strict';
// V-73 Recibo do Salvo: cada grupo com caso feito à mão, contagem única por unidade e só leitura.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
process.env.PGLITE_DIR = 'memory://';
for (const v of ['DATABASE_URL', 'POSTGRES_URL', 'VERCEL', 'STOCKFLOW_LOJA', 'SESSION_SECRET', 'ADMIN_INICIAL', 'REQUIRE_LOGIN', 'ANTHROPIC_API_KEY', 'APP_TZ']) delete process.env[v];
const { obter } = require('../lib/db');
const S = require('../lib/service');
const U = require('../lib/util');
const R = require('../lib/ciclo/recibo');
const ean13 = require('../lib/demo').ean13;

test.after(async () => (await obter()).close());

const MES = U.hojeISO().slice(0, 7);
const VALIDA = U.hojeISO(new Date(Date.now() + 60 * 864e5));
let n = 0;
const novoEan = () => ean13('789' + String(100000000 + ++n));
const ler = async d => S.leitura(await obter(), { operador: 'ANA', ...d });
const entra = async (qtd, extra = {}) => (await ler({ tipo: 'RECEBIMENTO', ean: novoEan(), nome: 'Produto ' + n, preco: 10, lote: 'L' + n, validade: VALIDA, endereco: '1-A-1', qtd, ...extra })).lote;
const sai = (l, qtd, motivo = 'Venda') => ler({ tipo: 'BAIXA', lote_id: l.id, qtd, motivo, causa: ['RMA', 'Avaria', 'Retirada Preventiva'].includes(motivo) ? 'Giro baixo' : undefined });
const etiqueta = l => ler({ tipo: 'ETIQUETA', lote_id: l.id, desconto: 20 });
const tudo = async (mes = MES) => R.recibo(await obter(), { mes });
// unidades por grupo de um produto
async function grupos(ean, mes) {
  const r = await tudo(mes), out = {};
  for (const g of r.grupos) for (const x of g.lotes) if (r.lotes[x.i].ean === ean) out[g.id] = (out[g.id] || 0) + x.unidades;
  return out;
}
const item = async (ean, grupo, mes) => { const r = await tudo(mes); return r.grupos.find(g => g.id === grupo).lotes.find(x => r.lotes[x.i].ean === ean); };

const daTrilha = async (l, mes = MES) => R.trilha(await obter(), { ean: l.ean, lote: l.lote, validade: l.validade, mes });

// evento e lote gravados à mão, para datas que o app não aceita
async function ev(l, ts, tipo, delta, motivo = null, extra = {}) {
  await (await obter()).run('INSERT INTO eventos(ts,tipo,lote_id,ean,lote,validade,endereco,delta,operador,motivo,grupo,historico) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)',
    [ts, tipo, l.id, l.ean, l.lote, l.validade, l.endereco, delta, 'ANA', motivo, 'g' + Math.random(), extra.historico || 0]);
}
async function loteNaMao({ preco = 10, preco_em = '2025-01-01T12:00:00.000Z', validade = '2027-12-31', nome } = {}) {
  const db = await obter(), ean = novoEan();
  await db.run('INSERT INTO produtos(ean,ean_key,nome,preco,preco_em) VALUES(?,?,?,?,?)', [ean, ean, nome || 'Produto ' + n, preco, preco_em]);
  await db.run('INSERT INTO lotes(ean,lote,validade,endereco,qtd,atualizado_em) VALUES(?,?,?,?,0,?)', [ean, 'M' + n, validade, '1-A-1', preco_em || '2025-01-01']);
  return db.get('SELECT * FROM lotes WHERE ean=?', [ean]);
}

test('banco vazio: tudo zero; mês padrão é o atual; mês ruim ou futuro é 400', async () => {
  const db = await obter();
  const r = await R.recibo(db);
  assert.equal(r.mes, MES);
  assert.deepEqual(r.total, { unidades: 0, saidas: 0, na_loja: 0, lotes: 0 });
  assert.equal(r.grupos.length, R.GRUPOS.length);
  for (const mes of ['', 'abc', '2026-13', '2026-00', '2026-1', '2026-01-01', ['2026-01'], 202601, '2999-01', "2026-01' OR 1=1"]) {
    await assert.rejects(R.recibo(db, { mes }), e => e.status === 400, String(mes));
  }
  const [metodo, regex, op] = R.ROTAS[0];
  assert.equal(metodo, 'GET'); assert.ok(regex.test('/api/ciclo/recibo')); assert.equal(op.admin, true);
});

test('venda e perda, com e sem etiqueta, outro motivo e o que ficou', async () => {
  const a = await entra(10);
  await sai(a, 2);                        // antes da etiqueta
  await etiqueta(a);
  await sai(a, 3, 'Liquidação');
  await sai(a, 1, 'RMA');
  assert.deepEqual(await grupos(a.ean), { venda_sem_aviso: 2, venda_aviso: 3, perda_aviso: 1, na_loja: 4 });
  const b = await entra(9);
  await sai(b, 1, 'RMA'); await sai(b, 2, 'Avaria'); await sai(b, 1, 'Retirada Preventiva');

  await sai(b, 1, 'Furto'); await sai(b, 1, 'Doação'); await sai(b, 1, 'Outro');
  assert.deepEqual(await grupos(b.ean), { perda_sem_aviso: 2, avaria: 2, outra: 3, na_loja: 2 });
  await etiqueta(b); await sai(b, 1, 'Avaria');                    // com etiqueta, quebra continua sendo quebra
  assert.deepEqual(await grupos(b.ean), { perda_sem_aviso: 2, avaria: 3, outra: 3, na_loja: 1 });
  assert.equal((await item(a.ean, 'venda_aviso')).valor, 30);
  const r = await tudo(), l = r.lotes.find(x => x.ean === a.ean);
  assert.equal(l.trilha, undefined);
  l.trilha = (await daTrilha(l)).trilha;
  assert.deepEqual(l.trilha.map(e => [e.tipo, e.qtd]), [['RECEBIMENTO', 10], ['BAIXA', -2], ['ETIQUETA', 0], ['BAIXA', -3], ['BAIXA', -1]]);
  assert.equal(l.trilha[1].dia, U.hojeISO());
});

test('soma dos grupos de saída é o total de unidades que saíram', async () => {
  const r = await tudo(), db = await obter();
  const fora = Number((await db.get("SELECT SUM(-delta) AS n FROM eventos WHERE tipo='BAIXA' AND desfeito=0")).n);
  assert.equal(r.total.saidas, fora);
  assert.equal(r.grupos.filter(g => g.id !== 'na_loja').reduce((s, g) => s + g.unidades, 0), fora);
  assert.equal(r.total.na_loja, Number((await db.get('SELECT SUM(qtd) AS n FROM lotes')).n));
  assert.equal(r.total.unidades, r.total.saidas + r.total.na_loja);
  for (const g of r.grupos) assert.equal(g.lotes.reduce((s, x) => s + x.unidades, 0), g.unidades);
});

test('lançamento desfeito não conta, nem a etiqueta desfeita', async () => {
  const a = await entra(5);
  const e = await etiqueta(a);
  await S.desfazer(await obter(), e.grupo);
  const v = await sai(a, 4);
  await S.desfazer(await obter(), v.grupo);
  await sai(a, 1);
  assert.deepEqual(await grupos(a.ean), { venda_sem_aviso: 1, na_loja: 4 });
});

test('transferência não duplica e a etiqueta acompanha o lote', async () => {
  const a = await entra(6);
  await etiqueta(a);
  const t = await ler({ tipo: 'TRANSFERENCIA', lote_id: a.id, qtd: 4, endereco_destino: '2-A-1' });
  await sai(t.lote, 4);
  assert.deepEqual(await grupos(a.ean), { venda_aviso: 4, na_loja: 2 });
  assert.equal((await tudo()).lotes.filter(l => l.ean === a.ean).length, 1);
});

test('mistura de caixas conta cada unidade uma vez', async () => {
  const a = await entra(5);
  const b = (await ler({ tipo: 'RECEBIMENTO', ean: a.ean, lote: 'OUTRO', validade: VALIDA, endereco: '1-A-1', qtd: 5 })).lote;
  await etiqueta(a);
  await S.misturar(await obter(), { origem_id: a.id, destino_id: b.id, qtd: 2, operador: 'ANA' });
  await sai(b, 6);                       // o aviso é do lote de onde a venda foi lançada
  assert.deepEqual(await grupos(a.ean), { venda_sem_aviso: 6, na_loja: 4 });
});

test('falta na contagem não vira venda nem perda; o que reaparece anula a falta', async () => {
  const a = await entra(10);
  await ler({ tipo: 'CONTAGEM', lote_id: a.id, qtd: 7 });
  assert.deepEqual(await grupos(a.ean), { contagem: 3, na_loja: 7 });
  await ler({ tipo: 'CONTAGEM', lote_id: a.id, qtd: 9 });
  assert.deepEqual(await grupos(a.ean), { contagem: 1, na_loja: 9 });
});

test('correção de lote pela conferência e validade confirmada continuam sendo o mesmo lote', async () => {
  const a = await entra(8);
  await etiqueta(a);
  // o mesmo caminho da conferência de validade: zera o lote errado e recebe no certo
  await ler({ tipo: 'AJUSTE', lote_id: a.id, qtd: 0, motivo: `Corrigido para o lote CERTO (${VALIDA})` });
  const novo = (await ler({ tipo: 'RECEBIMENTO', ean: a.ean, lote: 'CERTO', validade: VALIDA, endereco: '1-A-1', qtd: 8, obs: 'Conferência #1' })).lote;
  await sai(novo, 3);
  assert.deepEqual(await grupos(a.ean), { venda_aviso: 3, na_loja: 5 });
  assert.equal((await tudo()).lotes.filter(l => l.ean === a.ean).length, 1);
  // a trilha é a mesma pelo lote certo e pelo errado, com o que houve antes da correção
  const certa = await daTrilha(novo);
  assert.deepEqual(certa.trilha.map(e => e.tipo), ['RECEBIMENTO', 'ETIQUETA', 'AJUSTE', 'RECEBIMENTO', 'BAIXA']);
  assert.deepEqual(await daTrilha(a), certa);
  const c = await entra(4);
  const d = (await ler({ tipo: 'RECEBIMENTO', ean: c.ean, lote: c.lote, validade: '', validade_confirmar: true, endereco: '1-A-1', qtd: 2 })).lote;
  const outra = U.hojeISO(new Date(Date.now() + 90 * 864e5));
  if (d.id !== c.id) await S.confirmarValidade(await obter(), { lote_id: d.id, validade: outra, operador: 'ANA' });
  const g = await grupos(c.ean);
  assert.equal(Object.values(g).reduce((s, x) => s + x, 0), 6);
  assert.equal(g.contagem, undefined);
});

test('lote que começa por planilha importada, ou já saindo, não dá para dizer', async () => {
  const a = await loteNaMao();
  await ev(a, '2025-03-02T15:00:00.000Z', 'IMPORT', 5);
  await ev(a, '2025-03-05T15:00:00.000Z', 'ETIQUETA', 0, 'Etiquetado 20%');
  await ev(a, '2025-03-06T15:00:00.000Z', 'BAIXA', -2, 'Venda');
  await ev(a, '2025-03-07T15:00:00.000Z', 'CONTAGEM', -1);
  assert.deepEqual(await grupos(a.ean, '2025-03'), { nao_da: 3, na_loja: 2 });
  const b = await loteNaMao();
  await ev({ ...b, id: null }, '2025-03-10T15:00:00.000Z', 'BAIXA', -4, 'Venda', { historico: 1 });
  assert.deepEqual(await grupos(b.ean, '2025-03'), { nao_da: 4 });
  const c = await loteNaMao();
  await ev(c, '2025-03-11T15:00:00.000Z', 'BAIXA', -1, 'RMA');
  assert.deepEqual(await grupos(c.ean, '2025-03'), { nao_da: 1 });
});

test('preço é o do dia; sem registro fica à parte', async () => {
  const db = await obter();
  const a = await loteNaMao({ preco: 30, preco_em: '2025-04-20T12:00:00.000Z' });
  await db.run('INSERT INTO precos_historico(ean,preco_antes,preco_depois,por,em) VALUES(?,?,?,?,?)', [a.ean, 10, 20, 'ANA', '2025-04-10T12:00:00.000Z']);
  await db.run('INSERT INTO precos_historico(ean,preco_antes,preco_depois,por,em) VALUES(?,?,?,?,?)', [a.ean, 20, 30, 'ANA', '2025-04-20T12:00:00.000Z']);
  await ev(a, '2025-04-01T12:00:00.000Z', 'RECEBIMENTO', 9);
  await ev(a, '2025-04-05T12:00:00.000Z', 'BAIXA', -1, 'Venda');     // 10
  await ev(a, '2025-04-15T12:00:00.000Z', 'BAIXA', -1, 'Venda');     // 20
  await ev(a, '2025-04-25T12:00:00.000Z', 'BAIXA', -1, 'Venda');     // 30
  assert.equal((await item(a.ean, 'venda_sem_aviso', '2025-04')).valor, 60);
  // cadastro sem data de preço (planilha): não se supõe
  const b = await loteNaMao({ preco: 99, preco_em: null });
  await ev(b, '2025-04-02T12:00:00.000Z', 'RECEBIMENTO', 3);
  await ev(b, '2025-04-03T12:00:00.000Z', 'BAIXA', -2, 'Venda');
  assert.deepEqual(await item(b.ean, 'venda_sem_aviso', '2025-04').then(x => [x.unidades, x.valor, x.sem_preco_un]), [2, 0, 2]);
  // preço definido só depois do dia da venda
  const c = await loteNaMao({ preco: 50, preco_em: '2025-06-01T12:00:00.000Z' });
  await ev(c, '2025-04-02T12:00:00.000Z', 'RECEBIMENTO', 1);
  await ev(c, '2025-04-03T12:00:00.000Z', 'BAIXA', -1, 'Venda');
  assert.equal((await item(c.ean, 'venda_sem_aviso', '2025-04')).sem_preco_un, 1);
});

test('trilha: parâmetros ruins são 400, lote que não existe é 404, só administrador', async () => {
  const db = await obter(), a = await entra(1);
  const bom = { ean: a.ean, lote: a.lote, validade: a.validade, mes: MES };
  for (const ruim of [{ ean: null }, { ean: '' }, { ean: "1' OR 1=1" }, { ean: '1'.repeat(21) }, { lote: null }, { lote: 'x'.repeat(201) },
    { validade: null }, { validade: '2027-02-30' }, { validade: '31/12/2027' }, { mes: '2999-01' }, { mes: '' }]) {
    await assert.rejects(R.trilha(db, { ...bom, ...ruim }), e => e.status === 400, JSON.stringify(ruim));
  }
  await assert.rejects(R.trilha(db, { ...bom, lote: 'NAO-HA' }), e => e.status === 404);
  await assert.rejects(R.trilha(db, { ...bom, mes: '2020-01' }), e => e.status === 404);
  const [, regex, op, rota] = R.ROTAS[1];
  assert.ok(regex.test('/api/ciclo/recibo/trilha')); assert.equal(op.admin, true);
  assert.equal((await rota({ db, q: new URLSearchParams(bom) })).trilha.length, 1);
});

test('venda depois da validade é separada', async () => {
  const a = await loteNaMao({ validade: '2025-05-10' });
  await ev(a, '2025-05-01T12:00:00.000Z', 'RECEBIMENTO', 3);
  await ev(a, '2025-05-10T20:00:00.000Z', 'BAIXA', -1, 'Venda');     // no dia da validade ainda vale
  await ev(a, '2025-05-11T12:00:00.000Z', 'BAIXA', -1, 'Venda');
  assert.deepEqual(await grupos(a.ean, '2025-05'), { venda_sem_aviso: 1, venda_vencido: 1, na_loja: 1 });
});

test('virada de mês segue o fuso da loja e o mês passado não muda com o que vem depois', async () => {
  const a = await loteNaMao();
  await ev(a, '2025-07-10T12:00:00.000Z', 'RECEBIMENTO', 5);
  await ev(a, '2025-08-01T02:59:00.000Z', 'BAIXA', -1, 'Venda');     // 31/07 23:59 na loja
  await ev(a, '2025-08-01T03:01:00.000Z', 'BAIXA', -2, 'Venda');     // 01/08 00:01
  assert.deepEqual(await grupos(a.ean, '2025-07'), { venda_sem_aviso: 1, na_loja: 4 });
  assert.deepEqual(await grupos(a.ean, '2025-08'), { venda_sem_aviso: 2, na_loja: 2 });
  assert.deepEqual(await grupos(a.ean, '2025-09'), {});
});

test('só lê: nada muda no banco', async () => {
  const db = await obter();
  const foto = async () => Promise.all(['lotes', 'eventos', 'produtos', 'precos_historico', 'config', 'usuarios'].map(t => db.all(`SELECT * FROM ${t} ORDER BY 1`)));
  const antes = await foto();
  await tudo(); await tudo('2025-04');
  assert.deepEqual(await foto(), antes);
});

// tela: roda o arquivo com os globais mínimos da página
function tela(resposta) {
  let secao;
  const ctx = { Aprender: { secao: s => { secao = s; } }, api: async () => { if (resposta instanceof Error) throw resposta; return resposta; }, ico: () => '' };
  const comum = fs.readFileSync(path.join(__dirname, '../public/common.js'), 'utf8').split('\n').filter(l => /^const (esc|brl|int) =/.test(l)).join('\n');
  vm.runInNewContext(comum + '\n' + fs.readFileSync(path.join(__dirname, '../public/ciclo/recibo.js'), 'utf8'), ctx);
  return secao;
}

test('tela: estado vazio, texto sem promessa e nome com HTML não vira código', async () => {
  const s = tela(await R.recibo(await obter(), { mes: '2020-01' }));
  assert.equal(s.ordem, 300); assert.equal(s.admin, true);
  assert.match(await s.html(), /Nenhum movimento/);
  const a = await loteNaMao({ nome: '<img src=x onerror=alert(1)>' });
  await ev(a, '2024-02-02T12:00:00.000Z', 'RECEBIMENTO', 1);
  const r = await tudo('2024-02');
  const html = await tela(r).html();
  assert.match(html, /Perdeu sem aviso/);
  assert.ok(!/salvo|economia|evitad/i.test(html));
  const codigo = fs.readFileSync(path.join(__dirname, '../public/ciclo/recibo.js'), 'utf8');
  assert.ok(codigo.includes('esc(l.nome)') && codigo.includes('esc(l.lote)') && codigo.includes('esc(texto)') && codigo.includes('esc(e.por)'));
  await assert.rejects(tela(Object.assign(new Error('x'), { status: 500 })).html());
});

test('5 mil lotes em tempo razoável', async t => {
  const db = await obter();
  await db.run("INSERT INTO produtos(ean,ean_key,nome,preco,preco_em) SELECT '55'||i,'55'||i,'Produto '||i,10,'2023-01-01T00:00:00.000Z' FROM generate_series(1,5000) i");
  await db.run("INSERT INTO lotes(ean,lote,validade,endereco,qtd,atualizado_em) SELECT '55'||i,'X','2027-01-01','1-A-1',6,'2023-06-01' FROM generate_series(1,5000) i");
  for (const [dia, tipo, delta, motivo] of [['01', 'RECEBIMENTO', 10, null], ['02', 'ETIQUETA', 0, 'Etiquetado 20%'], ['03', 'BAIXA', -3, 'Venda'], ['04', 'BAIXA', -1, 'RMA']]) {
    await db.run(`INSERT INTO eventos(ts,tipo,lote_id,ean,lote,validade,endereco,delta,operador,motivo,grupo)
      SELECT '2023-06-${dia}T12:00:00.000Z','${tipo}',id,ean,lote,validade,endereco,${delta},'ANA',?,'p'||id||'-${dia}' FROM lotes WHERE atualizado_em='2023-06-01'`, [motivo]);
  }
  const ini = Date.now();
  const r = await R.recibo(db, { mes: '2023-06' });
  const ms = Date.now() - ini;
  t.diagnostic(`5000 lotes, 20000 eventos: ${ms} ms, resposta ${(JSON.stringify(r).length / 1e6).toFixed(1)} MB`);
  assert.equal(r.total.lotes, 5000);
  const ini2 = Date.now();
  const t1 = await R.trilha(db, { ean: '5577', lote: 'X', validade: '2027-01-01', mes: '2023-06' });
  t.diagnostic(`trilha de um lote: ${Date.now() - ini2} ms, ${JSON.stringify(t1).length} bytes`);
  assert.equal(t1.trilha.length, 4);
  assert.ok(JSON.stringify(r).length < 1.6e6);
  assert.deepEqual(r.total, { unidades: 50000, saidas: 20000, na_loja: 30000, lotes: 5000 });
  assert.ok(ms < 8000, `demorou ${ms} ms`);
});
