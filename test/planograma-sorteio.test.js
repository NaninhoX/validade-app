'use strict';
// Conferência independente do planograma: sorteia estoques e reorganizações, e exige que nenhum saldo apareça ou suma.
process.env.PGLITE_DIR = 'memory://';
for (const v of ['DATABASE_URL', 'POSTGRES_URL', 'VERCEL', 'STOCKFLOW_LOJA', 'ADMIN_INICIAL', 'REQUIRE_LOGIN']) delete process.env[v];
const test = require('node:test');
const assert = require('node:assert/strict');
const { obter } = require('../lib/db');
const S = require('../lib/service');
const U = require('../lib/util');
const P = require('../lib/planograma');
let sem = 20261223;
const sorteia = n => { sem = (sem * 1103515245 + 12345) % 2147483648; return Math.floor(sem / 2147483648 * n); };
const dia = d => U.hojeISO(new Date(Date.now() + d * 864e5));
const EANS = ['7891000000017', '7891000000024', '7891000000031'], ENDS = ['3-A-1', '3-A-2', '3-A-3', '3-B-1', '3-B-2', '4-A-1', '4-A-2', '3-F', '19'];
const foto = async db => db.all('SELECT ean,lote,validade,endereco,qtd,acao FROM lotes WHERE qtd<>0 ORDER BY ean,lote,validade,endereco');
const total = async db => db.all('SELECT ean,lote,validade,SUM(qtd) q FROM lotes GROUP BY ean,lote,validade HAVING SUM(qtd)<>0 ORDER BY ean,lote,validade');
let db;
test.after(() => db && db.close());
async function zera() {
  db = db || await obter();
  await db.run('TRUNCATE produtos, lotes, eventos, usuarios, config, planogramas, planograma_feitos, planograma_larguras RESTART IDENTITY');
  for (const ean of EANS) await S.upsertProduto(db, { ean, nome: 'P' + ean.slice(-2), preco: 10 });
  await S.setGondolasCfg(db, { 3: { modulos: 3, lados: 'AB' }, 4: { modulos: 2, lados: 'A' } });
}
const poe = (ean, lote, validade, endereco, qtd) => S.leitura(db, { tipo: 'RECEBIMENTO', ean, lote, validade, endereco, qtd, operador: 'ANA' });
async function planeja(mexe) {
  const p = await P.criar(db, 'GER'), doc = structuredClone(p.doc); mexe(doc);
  const s = await P.salvar(db, p.id, { versao: p.versao, doc });
  await P.publicar(db, p.id, { versao: s.versao }, 'GER');
  return p.id;
}
const aplica = async id => P.aplicar(db, id, { assinatura: (await P.previa(db, id)).assinatura }, 'GER');

test('20 reorganizações sorteadas: soma igual, endereço certo, eventos batem, repetir não duplica, estorno devolve tudo', async () => {
  for (let v = 0; v < 20; v++) {
    await zera();
    for (let i = 0; i < 14; i++) await poe(EANS[sorteia(3)], 'L' + sorteia(2), dia(60 + 60 * sorteia(2)), ENDS[sorteia(ENDS.length)], 1 + sorteia(9));
    const antes = await foto(db), soma = await total(db);
    const novo = {};
    const id = await planeja(doc => {                                        // embaralha os módulos entre todas as faces, mantendo a contagem de cada uma
      const faces = Object.entries(doc.gondolas).flatMap(([g, ls]) => Object.keys(ls).map(l => [g, l]));
      const mods = faces.flatMap(([g, l]) => doc.gondolas[g][l]);
      for (let i = mods.length - 1; i > 0; i--) { const j = sorteia(i + 1); [mods[i], mods[j]] = [mods[j], mods[i]]; }
      for (const [g, l] of faces) { const n = doc.gondolas[g][l].length; doc.gondolas[g][l] = mods.splice(0, n); doc.gondolas[g][l].forEach((m, k) => { if (m.origem) novo[m.origem] = `${g}-${l}-${k + 1}`; }); }
    });
    assert.deepEqual(await foto(db), antes, 'publicar não mexe no estoque');
    await aplica(id);
    const esperado = {}; for (const l of antes) { const k = [l.ean, l.lote, l.validade, novo[l.endereco] || l.endereco].join('|'); esperado[k] = (esperado[k] || 0) + l.qtd; }
    const depois = await foto(db);
    assert.deepEqual(Object.fromEntries(depois.map(l => [[l.ean, l.lote, l.validade, l.endereco].join('|'), l.qtd])), esperado, 'rodada ' + v);
    assert.deepEqual(await total(db), soma);
    for (const e of await db.all("SELECT * FROM eventos WHERE grupo LIKE 'plano-%'")) assert.equal(e.qtd_antes + e.delta, e.qtd_depois);
    const linha = await db.get('SELECT reversao FROM planogramas WHERE id=?', [id]), n = (await db.get('SELECT COUNT(*) n FROM eventos')).n;
    assert.equal((await P.aplicar(db, id, { assinatura: JSON.parse(linha.reversao).assinatura }, 'GER')).duplicado, true);
    assert.equal((await db.get('SELECT COUNT(*) n FROM eventos')).n, n);
    await P.estornar(db, id, 'GER');
    assert.deepEqual(await foto(db), antes, 'estorno, rodada ' + v);
  }
});
test('Movimentações não desfaz pela metade uma mudança de layout', async () => {
  await zera(); await poe(EANS[0], 'L1', dia(90), '3-A-1', 5);
  const id = await planeja(d => { const f = d.gondolas[3].A; [f[0], f[1]] = [f[1], f[0]]; }); const r = await aplica(id);
  await assert.rejects(S.desfazer(db, r.grupo, 'GER'), e => e.status === 409 && /Layout/.test(e.message));
});
test('contagem guardada sem rede antes da mudança é recusada e não dobra o estoque; contagem nova passa', async () => {
  await zera(); await poe(EANS[0], 'L1', dia(90), '3-A-1', 5);
  const l = await db.get('SELECT id FROM lotes'), ts = new Date().toISOString(), soma = await total(db);
  await new Promise(ok => setTimeout(ok, 5));
  const id = await planeja(d => { const f = d.gondolas[3].A; [f[0], f[1]] = [f[1], f[0]]; }); await aplica(id);
  const conta = (lote_id, quando, client_id) => S.leitura(db, { tipo: 'CONTAGEM', lote_id, qtd: 5, operador: 'BIA', client_id, ts: quando });
  await assert.rejects(conta(l.id, ts, 'velha-1'), e => e.status === 409 && /layout/.test(e.message));
  assert.deepEqual(await total(db), soma);
  await new Promise(ok => setTimeout(ok, 5));
  const novo = await db.get("SELECT id FROM lotes WHERE endereco='3-A-2'");
  await conta(novo.id, new Date().toISOString(), 'nova-1'); assert.deepEqual(await total(db), soma);
});
