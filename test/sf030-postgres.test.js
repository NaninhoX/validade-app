'use strict';
// SF-030: duas conexões de verdade em PostgreSQL. O PGlite dos outros testes tem uma conexão só e não prova nada sobre disputa.
// Só roda com PG_TESTE_URL apontando para um banco descartável nesta máquina, com nome terminado em _teste. O banco é apagado a cada caso.
//   PG_TESTE_URL=postgres://teste@127.0.0.1:55432/sf030_teste node --test test/sf030-postgres.test.js
const { test } = require('node:test');
const assert = require('node:assert/strict');
const url = process.env.PG_TESTE_URL;
for (const v of ['DATABASE_URL', 'POSTGRES_URL', 'VERCEL', 'STOCKFLOW_LOJA', 'SESSION_SECRET', 'ADMIN_INICIAL', 'REQUIRE_LOGIN']) delete process.env[v];
if (url) { const u = new URL(url); if (!['127.0.0.1', 'localhost'].includes(u.hostname) || !/_teste$/.test(u.pathname)) throw new Error('PG_TESTE_URL precisa ser um banco local terminado em _teste'); }
const { open } = require('../lib/db');
const S = require('../lib/service'), X = require('../lib/excel'), P = require('../lib/planograma'), C = require('../lib/conferencias'), AUD = require('../lib/auditoria');
const EAN = '7891000000017', L = { ean: EAN, lote: 'L1', validade: '2030-10-10' };
const RODADAS = Number(process.env.PG_TESTE_RODADAS) || 15;
const pausa = ms => new Promise(r => setTimeout(r, ms));
const caso = (nome, fn) => test(nome, { skip: url ? false : 'defina PG_TESTE_URL' }, fn);

let a, b, travou = 0;          // a e b: dois servidores independentes, cada um com as suas conexões
if (url) {
  test.before(async () => {
    a = await open({ url }); b = await open({ url });
    const pid = async d => (await d.get('SELECT pg_backend_pid() AS p')).p;
    const pa = await pid(a), pb = await pid(b);
    assert.notEqual(pa, pb);
    console.log(`# ${(await a.get('SELECT version() AS v')).v}`); console.log(`# conexões ${pa} e ${pb}`);
  });
  test.after(async () => { console.log(`# travamentos (40P01) vistos por quem chamou: ${travou}`); await a?.close(); await b?.close(); });
}

const limpa = () => a.run('TRUNCATE produtos, lotes, eventos, config, planogramas, planograma_feitos, conferencias, conferencia_itens, conferencia_ops, produto_codigos RESTART IDENTITY');
const recebe = async (endereco, qtd, mais = {}) => (await S.leitura(a, { ...L, nome: 'FICTÍCIO', tipo: 'RECEBIMENTO', endereco, qtd, operador: 'ANA', ...mais })).lote;
const saldo = async id => (await a.get('SELECT qtd FROM lotes WHERE id=?', [id])).qtd;
const total = async () => Number((await a.get('SELECT COALESCE(SUM(qtd),0) AS n FROM lotes')).n);

// O saldo de cada lote é a soma dos movimentos que valem. Se um lado apagou o outro, a conta não fecha.
async function confere(contexto) {
  const erros = await a.all(`SELECT l.id, l.endereco, l.qtd, COALESCE(SUM(e.delta),0)::int AS movimentos FROM lotes l LEFT JOIN eventos e ON e.lote_id=l.id AND e.desfeito=0
    GROUP BY l.id HAVING l.qtd <> COALESCE(SUM(e.delta),0) OR l.qtd < 0`);
  assert.deepEqual(erros, [], contexto);
  const quebrado = await a.all(`SELECT id, lote_id, qtd_antes, delta, qtd_depois FROM eventos WHERE qtd_antes + delta <> qtd_depois`);
  assert.deepEqual(quebrado, [], contexto);
}
// Só recusa explicada (4xx) é aceitável. Travamento ou erro de banco que chega a quem chamou é defeito.
async function disputa(contexto, ...fns) {
  const rs = await Promise.allSettled(fns.map(f => f()));
  for (const r of rs) if (r.status === 'rejected') {
    if (r.reason.code === '40P01') travou++;
    assert.ok(r.reason.status >= 400 && r.reason.status < 500, `${contexto}: ${r.reason.code || ''} ${r.reason.stack}`);
  }
  await confere(contexto);
  return rs.map(r => (r.status === 'fulfilled' ? 'ok' : r.reason.status));
}
// Repete invertendo quem sai na frente e variando o atraso, para o encontro cair em pontos diferentes.
async function rodadas(fn) {
  const vistos = {};
  for (let i = 0; i < RODADAS; i++) {
    await limpa();
    const r = String(await fn(i, async (x, y) => { const at = (i % 5) * 2; return i % 2 ? [async () => { await pausa(at); return x(); }, y] : [x, async () => { await pausa(at); return y(); }]; }));
    vistos[r] = (vistos[r] || 0) + 1;
  }
  console.log('#   resultados:', JSON.stringify(vistos));
}

async function plano(qtd = 10) {
  await S.setGondolasCfg(a, { 3: { modulos: 3, lados: 'AB' } });
  const l = await recebe('3-A-1', qtd);
  const p = await P.criar(a, 'GER'), doc = structuredClone(p.doc);
  for (const lados of Object.values(doc.gondolas)) for (const mods of Object.values(lados)) mods.push(mods.shift());
  const s = await P.salvar(a, p.id, { versao: p.versao, doc });
  const pub = await P.publicar(a, p.id, { versao: s.versao }, 'GER');
  return { l, id: p.id, versao: pub.versao, previa: await P.previa(a, p.id) };
}

caso('venda no meio de duas contagens: a segunda não recria o que saiu; reenvio não duplica', () => rodadas(async (i, ordem) => {
  const l = await recebe('3-A-1', 10), v = (await S.esperadoNoEndereco(a, '3-A-1')).itens[0];
  const venda = { lote_id: l.id, tipo: 'BAIXA', motivo: 'Venda', qtd: 4, operador: 'BIA', client_id: 'v' + i };
  const conta = { lote_id: l.id, tipo: 'CONTAGEM', qtd: 10, operador: 'ANA', client_id: 'c' + i, saldo_visto: v.qtd, atualizado_visto: v.atualizado_em };
  const r = await disputa('venda x contagem', ...await ordem(() => S.leitura(a, conta), () => S.leitura(b, venda)));
  assert.equal(await saldo(l.id), 6);
  await disputa('reenvio', () => S.leitura(b, venda), () => S.leitura(a, venda));
  assert.equal(await saldo(l.id), 6);
  return r;
}));

caso('mesmo lançamento enviado pelas duas conexões ao mesmo tempo vale uma vez', () => rodadas(async i => {
  const l = await recebe('3-A-1', 10), venda = { lote_id: l.id, tipo: 'BAIXA', motivo: 'Venda', qtd: 4, operador: 'BIA', client_id: 'x' + i };
  const r = await disputa('reenvio simultâneo', () => S.leitura(a, venda), () => S.leitura(b, venda));
  assert.deepEqual(r, ['ok', 'ok']); assert.equal(await saldo(l.id), 6);
  return r;
}));

caso('mover dez de A para B e contagem antiga de A: nada em dobro', () => rodadas(async (i, ordem) => {
  const l = await recebe('3-A-1', 10), v = (await S.esperadoNoEndereco(a, '3-A-1')).itens[0];
  const r = await disputa('move x conta', ...await ordem(
    () => S.leitura(a, { lote_id: l.id, tipo: 'TRANSFERENCIA', qtd: 10, endereco_destino: '4-A-1', operador: 'ANA' }),
    () => S.leitura(b, { lote_id: l.id, tipo: 'CONTAGEM', qtd: 10, operador: 'BIA', saldo_visto: v.qtd, atualizado_visto: v.atualizado_em })));
  assert.equal(await total(), 10);
  return r;
}));

caso('transferências cruzadas entre os mesmos dois lotes', () => rodadas(async (i, ordem) => {
  const x = await recebe('3-A-1', 10), y = await recebe('4-A-1', 10);
  const move = (d, de, para) => () => S.leitura(d, { ...(i % 3 ? { lote_id: de.id } : { ...L, endereco: de.endereco }), tipo: 'TRANSFERENCIA', qtd: 3, endereco_destino: para.endereco, operador: 'ANA' });
  const r = await disputa('cruzadas', ...await ordem(move(a, x, y), move(b, y, x)));
  assert.deepEqual([r, await total(), await saldo(x.id)], [['ok', 'ok'], 20, 10]);
  return r;
}));

caso('misturar nos dois sentidos e contra transferência e desfazer', () => rodadas(async (i, ordem) => {
  const x = await recebe('3-A-1', 10), y = await recebe('3-A-1', 10, { lote: 'L2' }), z = await recebe('4-A-1', 10);
  const g = (await S.leitura(a, { lote_id: x.id, tipo: 'TRANSFERENCIA', qtd: 2, endereco_destino: '4-A-1', operador: 'ANA' })).grupo;
  const mist = (d, o, de) => () => S.misturar(d, { origem_id: o.id, destino_id: de.id, qtd: 3, operador: 'ANA' });
  const r1 = await disputa('mistura cruzada', ...await ordem(mist(a, x, y), mist(b, y, x)));
  const r2 = await disputa('desfazer x mistura', ...await ordem(() => S.desfazer(a, g, 'ANA'), mist(b, x, z)));
  const r3 = await disputa('mistura x transferência', ...await ordem(mist(a, z, x), () => S.leitura(b, { lote_id: x.id, tipo: 'TRANSFERENCIA', qtd: 1, endereco_destino: '4-A-1', operador: 'BIA' })));
  assert.deepEqual([r1, r2, r3].flat(), Array(6).fill('ok')); assert.equal(await total(), 30);
  return [r1, r2, r3];
}));

caso('desfazer duas vezes ao mesmo tempo devolve uma vez', () => rodadas(async () => {
  const l = await recebe('3-A-1', 10), g = (await S.leitura(a, { lote_id: l.id, tipo: 'BAIXA', motivo: 'Venda', qtd: 4, operador: 'BIA' })).grupo;
  const r = await disputa('desfazer x desfazer', () => S.desfazer(a, g, 'ANA'), () => S.desfazer(b, g, 'BIA'));
  assert.equal(await saldo(l.id), 10); assert.deepEqual(r.map(String).sort(), ['404', 'ok']);
  return r;
}));

caso('aplicar o layout contra leitura, chegada, edição, descarte e outra aplicação', () => rodadas(async (i, ordem) => {
  const { l, id, previa, versao } = await plano(), aplica = d => () => P.aplicar(d, id, previa, 'GER');
  const v = (await S.esperadoNoEndereco(a, '3-A-1'));
  const outros = [
    () => S.leitura(b, { lote_id: l.id, tipo: 'BAIXA', motivo: 'Venda', qtd: 4, operador: 'BIA', layout: v.layout }),
    () => S.leitura(b, { lote_id: l.id, tipo: 'CONTAGEM', qtd: 10, operador: 'BIA', layout: v.layout, saldo_visto: 10, atualizado_visto: v.itens[0].atualizado_em }),
    () => S.leitura(b, { ...L, lote: 'NOVO', endereco: '3-A-1', tipo: 'RECEBIMENTO', qtd: 5, operador: 'BIA', layout: v.layout }),
    () => P.reabrir(b, id), () => P.descartar(b, id), () => P.salvar(b, id, { versao, doc: {} }), aplica(b),
    () => S.ajusteTotal(b, { ean: EAN, endereco: '3-A-1', qtd_total: 10, operador: 'BIA' }),
  ];
  const k = i % outros.length, r = await disputa('aplicar x ' + k, ...await ordem(aplica(a), outros[k]));
  assert.equal(await total(), 10 + (k === 0 && !(await a.get("SELECT 1 AS x FROM eventos WHERE tipo='BAIXA'")) ? 0 : k === 0 ? -4 : 0) + (await a.get("SELECT 1 AS x FROM eventos WHERE lote='NOVO' AND tipo='RECEBIMENTO'") ? 5 : 0));
  return k + ':' + r;
}));

caso('estornar contra venda no destino e contra outro estorno', () => rodadas(async (i, ordem) => {
  const { id, previa } = await plano();
  await P.aplicar(a, id, previa, 'GER');
  const d = await a.get('SELECT id, endereco FROM lotes WHERE qtd>0'), { layout } = await S.esperadoNoEndereco(a, d.endereco);
  const outro = i % 3 === 2 ? () => P.estornar(b, id, 'GER') : () => S.leitura(b, { lote_id: d.id, tipo: 'BAIXA', motivo: 'Venda', qtd: 4, operador: 'BIA', layout });
  const r = await disputa('estornar', ...await ordem(() => P.estornar(a, id, 'GER'), outro));
  assert.equal(await total(), await a.get("SELECT 1 AS x FROM eventos WHERE tipo='BAIXA'") ? 6 : 10);
  return r;
}));

caso('aplicar um plano enquanto o outro é estornado; plano vazio aplica e estorna sem mexer no estoque', () => rodadas(async (i, ordem) => {
  const { l, id, previa } = await plano();
  await P.aplicar(a, id, previa, 'GER');
  const p = await P.criar(a, 'GER'), doc = structuredClone(p.doc);
  for (const lados of Object.values(doc.gondolas)) for (const mods of Object.values(lados)) if (i % 3) mods.push(mods.shift()); else mods.unshift(mods.splice(1, 1)[0]);   // de três em três, troca só módulos sem estoque
  const s = await P.salvar(a, p.id, { versao: p.versao, doc }); await P.publicar(a, p.id, { versao: s.versao }, 'GER');
  const outra = await P.previa(a, p.id);
  assert.equal(outra.lotes > 0, i % 3 > 0);
  const r = await disputa('aplicar 2 x estornar 1', ...await ordem(() => P.aplicar(a, p.id, outra, 'GER'), () => P.estornar(b, id, 'GER')));
  assert.equal(await total(), 10);
  if (r[0] === 'ok' && r[1] === 409) {                 // o segundo entrou: só ele pode voltar
    await P.estornar(a, p.id, 'GER'); await confere('estorno do segundo');
    await P.estornar(b, id, 'GER'); await confere('estorno do primeiro');
    assert.equal(await saldo(l.id), 10);
  }
  return (i % 3 ? 'move:' : 'vazio:') + r;
}));

caso('juntar códigos contra aplicar, estornar, leitura, desfazer e conferência: nenhum lote fica com o código apagado', () => rodadas(async (i, ordem) => {
  const E2 = '7891000000024', k = i % 5, { l, id, previa } = await plano();
  const o = await recebe('3-A-1', 10, { ean: E2 });
  const nova = await P.previa(a, id), junta = () => S.vincularCodigo(b, { de: E2, para: L.ean, operador: 'GER' });
  if (k === 1) await P.aplicar(a, id, nova, 'GER');
  const venda = k === 3 ? await S.leitura(a, { lote_id: o.id, tipo: 'BAIXA', motivo: 'Venda', qtd: 4, operador: 'ANA' }) : null;
  const conf = k === 4 ? await C.abrir(a, { tipo: i % 2 ? 'VALIDADE' : 'RECEBIMENTO', operador: 'ANA' }) : null;
  const outro = [() => P.aplicar(a, id, nova, 'GER'), () => P.estornar(a, id, 'GER'), () => S.leitura(a, { ...L, ean: E2, tipo: 'RECEBIMENTO', endereco: '3-B-2', qtd: 5, operador: 'ANA' }),
    () => S.desfazer(a, venda.grupo, 'ANA'), () => C.adicionarItem(a, conf.id, { ...L, ean: E2, endereco: '3-A-1', qtd: 9, client_id: 'j' + i }, 'ANA')][k];
  const r = await disputa('juntar códigos ' + k, ...await ordem(outro, junta));
  assert.deepEqual(await a.all('SELECT l.id, l.ean FROM lotes l LEFT JOIN produtos p ON p.ean=l.ean WHERE p.ean IS NULL'), [], 'lote sem produto ' + k);
  assert.deepEqual(await a.all('SELECT i.ean FROM conferencia_itens i LEFT JOIN produtos p ON p.ean=i.ean WHERE p.ean IS NULL'), [], 'item sem produto');
  if (k === 4) assert.equal(r[0], 'ok', 'a conferência não pode perder o item');
  assert.ok(l.id && previa); return k + ':' + r;
}));

caso('importar planilha com substituir contra aplicar e contra recebimento: o estoque é o da planilha, com ou sem o que veio depois', async () => {
  const wb = new (require('exceljs').Workbook)(), ws = wb.addWorksheet('FIFO');
  ws.addRow(['Código', 'Nome do Produto', 'Lote', 'Qtd', 'Validade', 'Endereço']); ws.addRow([L.ean, 'FICTÍCIO', L.lote, 10, '10/10/2030', '3-A-1']);
  const arquivo = Buffer.from(await wb.xlsx.writeBuffer());
  await rodadas(async (i, ordem) => {
    const { id, previa } = await plano(), planilha = () => X.importar(b, arquivo, { substituir: true });
    if (i % 4 < 2) {
      const r = await disputa('importar x aplicar', ...await ordem(() => P.aplicar(a, id, previa, 'GER'), planilha));
      assert.equal(await total(), 10); return 'aplicar:' + r;
    }
    const r = await disputa('importar x recebimento', ...await ordem(() => recebe('3-A-2', 5), planilha));
    assert.ok([10, 15].includes(await total())); assert.equal((await a.get("SELECT COALESCE(SUM(qtd),0)::int AS n FROM lotes WHERE endereco='3-A-1'")).n, 10); return 'recebimento:' + r + ' total ' + await total();
  });
});

caso('duas pessoas auditam o mesmo endereço vazio e acham lotes diferentes: só uma grava', () => rodadas(async (i, ordem) => {
  await a.run('INSERT INTO config(chave,valor) VALUES(?,?)', ['auditoria_plano:' + AUD.semanaISO(), JSON.stringify({ semana: AUD.semanaISO(), n: 5, itens: [{ endereco: '3-A-1', auditor: null, ultimo_contador: null }] })]);
  await S.upsertProduto(a, { ean: L.ean, nome: 'FICTÍCIO' });
  const acha = (d, operador, lote) => () => AUD.concluir(d, { endereco: '3-A-1', operador, itens: [], extras: [{ ean: L.ean, lote, validade: '2030-10-10', qtd: 5 }] });
  const r = await disputa('auditoria dupla', ...await ordem(acha(a, 'ANA', 'X1'), acha(b, 'BIA', 'X2')));
  assert.equal(await total(), 5); return r;
}));

caso('conferência de validade contra venda, contra a mesma leitura e contra aplicar o layout', () => rodadas(async (i, ordem) => {
  const { l, id, previa } = await plano();
  const c = await C.abrir(a, { tipo: 'VALIDADE', operador: 'ANA' });
  const bipa = (d, cid) => () => C.adicionarItem(d, c.id, { ...L, endereco: '3-A-1', qtd: 10, client_id: cid, ts: new Date().toISOString() }, 'ANA');
  const outro = [() => S.leitura(b, { lote_id: l.id, tipo: 'BAIXA', motivo: 'Venda', qtd: 4, operador: 'BIA', layout: '' }), bipa(b, 'i1'), () => P.aplicar(b, id, previa, 'GER')][i % 3];
  const r = await disputa('conferência x ' + i % 3, ...await ordem(bipa(a, 'i1'), outro));
  // venda antes: a contagem feita agora vale por cima (10); venda depois: 6. Nunca 14 nem 20.
  assert.ok([6, 10].includes(await total()), 'total ' + await total());
  return i % 3 + ':' + r;
}));

caso('auditoria contra venda: ou grava tudo, ou pede para recontar e não grava nada', () => rodadas(async (i, ordem) => {
  const l = await recebe('3-A-1', 10), m = await recebe('3-A-1', 7, { lote: 'L2', validade: '2030-11-11' });
  const cego = await AUD.cego(a, { endereco: '3-A-1', operador: 'ANA' }), conta = { [l.id]: 10, [m.id]: 7 };
  const r = await disputa('auditoria x venda', ...await ordem(
    () => AUD.concluir(a, { endereco: '3-A-1', operador: 'ANA', itens: cego.lotes.map(x => ({ lote_id: x.id, qtd: conta[x.id], versao: x.versao })) }),
    () => S.leitura(b, { lote_id: m.id, tipo: 'BAIXA', motivo: 'Venda', qtd: 4, operador: 'BIA' })));
  assert.equal(await saldo(m.id), 3);
  const n = (await a.get("SELECT COUNT(*) AS n FROM eventos WHERE motivo LIKE 'Auditoria:%'")).n;
  assert.ok([0, 2].includes(Number(n)), 'gravou pela metade: ' + n);
  return [...r, n];
}));

caso('conexão derrubada no meio de aplicar 600 lotes: nada fica pela metade; com 20 ms por comando cabe no prazo', async () => {
  await limpa();
  await S.setGondolasCfg(a, Object.fromEntries([3, 4, 5, 6, 7, 8].map(g => [g, { modulos: 5, lados: 'AB' }])));
  await a.run("INSERT INTO produtos(ean,ean_key,nome,preco) SELECT (7891000000000+i)::text,(7891000000000+i)::text,'FICTICIO '||i,10 FROM generate_series(0,599) i");
  await a.run(`INSERT INTO lotes(ean,lote,validade,endereco,qtd,atualizado_em) SELECT (7891000000000+i)::text,'L','2030-10-10',(3+i%6)||'-'||(CASE WHEN (i/6)%2=0 THEN 'A' ELSE 'B' END)||'-'||((i/12)%5+1),1+i%9,'2026-12-01T00:00:00.000Z' FROM generate_series(0,599) i`);
  const p = await P.criar(a, 'GER'), doc = structuredClone(p.doc);
  for (const lados of Object.values(doc.gondolas)) for (const mods of Object.values(lados)) mods.push(mods.shift());
  const s = await P.salvar(a, p.id, { versao: p.versao, doc }); await P.publicar(a, p.id, { versao: s.versao }, 'GER');
  const previa = await P.previa(a, p.id), foto = () => a.all('SELECT endereco, ean, qtd FROM lotes WHERE qtd>0 ORDER BY endereco, ean'), antes = await foto(), soma = await total();
  const espia = (d, ao) => ({ ...d, tx: fn => d.tx(t => { const e = { ...t }; for (const k of ['all', 'get', 'run']) e[k] = async (sql, ar) => { await ao(sql, t); return t[k](sql, ar); }; return fn(e); }) });

  await assert.rejects(P.aplicar(espia(b, async (sql, t) => { if (sql.includes('INSERT INTO eventos')) await a.run('SELECT pg_terminate_backend(?)', [(await t.get('SELECT pg_backend_pid() AS p')).p]); }), p.id, previa, 'GER'));
  assert.deepEqual(await foto(), antes);
  assert.equal((await a.get('SELECT COUNT(*) AS n FROM eventos')).n, 0);

  const lenta = espia(b, () => pausa(20)), mede = async fn => { const t0 = Date.now(); await fn(); return Date.now() - t0; };
  const ta = await mede(() => P.aplicar(lenta, p.id, previa, 'GER'));
  assert.equal(await total(), soma); assert.notDeepEqual(await foto(), antes);
  const te = await mede(() => P.estornar(lenta, p.id, 'GER'));
  assert.deepEqual(await foto(), antes);
  console.log(`# 600 lotes com 20 ms por comando: aplicar ${ta} ms, estornar ${te} ms`);
  assert.ok(ta < 10000 && te < 10000, `${ta} e ${te} ms`);
});

caso('duas pessoas corrigindo a mesma origem para destinos diferentes', () => rodadas(async (i, ordem) => {
  const endereco = '3-A-1', origem = await recebe(endereco, 5);
  async function prepara(db, operador, lote) {
    const c = await C.abrir(db, { tipo: 'VALIDADE', operador, endereco });
    const envia = extra => C.adicionarItem(db, c.id, { ...L, lote, qtd: 5, client_id: 'corr-' + lote, ...extra }, operador);
    await assert.rejects(envia({}), e => e.status === 409 && e.dados.candidatos[0].id === origem.id);
    return () => envia({ modo: 'corrigir', lote_id: origem.id });
  }
  const ana = await prepara(a, 'ANA', 'B'), bia = await prepara(b, 'BIA', 'C');
  const res = await disputa('correção', ...await ordem(ana, bia));
  assert.equal(await total(), 5);
  assert.ok(res.includes(409) && res.includes('ok'));
  return res;
}));

caso('duas origens com o mesmo destino ainda ausente preservam o total', () => rodadas(async (i, ordem) => {
  const endereco = '3-A-1';
  const x = await recebe(endereco, 5), y = await recebe(endereco, 7, { lote: 'C' });
  async function prepara(db, operador, origem) {
    const c = await C.abrir(db, { tipo: 'VALIDADE', operador, endereco });
    const envia = extra => C.adicionarItem(db, c.id, { ...L, lote: 'B', qtd: origem.qtd, client_id: 'dest-' + operador, ...extra }, operador);
    await assert.rejects(envia({}), { status: 409 });
    return () => envia({ modo: 'corrigir', lote_id: origem.id });
  }
  const ana = await prepara(a, 'ANA', x), bia = await prepara(b, 'BIA', y);
  const res = await disputa('mesmo destino', ...await ordem(ana, bia));
  assert.equal(await total(), 12);
  assert.ok(res.includes(409) && res.includes('ok'));
  return res;
}));
