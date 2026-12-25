'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
for (const k of ['DATABASE_URL','POSTGRES_URL','VERCEL','SESSION_SECRET','STOCKFLOW_LOJA','ADMIN_INICIAL','REQUIRE_LOGIN']) delete process.env[k];
process.env.PGLITE_DIR = 'memory://';
const S = require('../lib/service'), P = require('../lib/planograma'), C = require('../lib/personalizacao'), U = require('../lib/util');
const R = require('../lib/rules');
const ean = '7891000000017', operador = 'TESTE', estrutura = { gondolas: 2, lados: 'AB', modulos: 3 };
let db;
test.before(async () => { db = await require('../lib/db').obter(); });
test.beforeEach(async () => {
  await db.run('TRUNCATE config, planogramas, produtos, lotes, eventos, precos_historico RESTART IDENTITY');
  U.setAreas([19]);
});
test.after(() => db?.close());
async function recebe(endereco, dias = 8) {
  const validade = U.hojeISO(new Date(Date.now() + dias * 86400000));
  await S.leitura(db, { tipo: 'RECEBIMENTO', lote: 'A', ean, nome: 'Sabonete', preco: 10, categoria: 'HIGIÊNE', validade, operador, qtd: 5, endereco });
}
test('loja nova neutra, categoria sem diferença de acento, simulação e alteração sem movimento', async () => {
  await C.iniciar(db, estrutura);
  await recebe('1-A-1');
  const anteriores = await S.getFaixas(db), faixas = structuredClone(anteriores);
  assert.ok(faixas.every(f => !f.legadoRacao && !f.desconto));
  faixas[1].desconto = 10;
  faixas[1].categorias = [{ nome: ' Higiene ', pct: 25 }];
  const previa = await S.previaFaixas(db, { faixas });
  assert.deepEqual(previa, { lotes: 1, mudam: 1, status: 0, etiquetas: 1 });
  assert.equal((await S.lotesAtivos(db))[0].desconto, 0);
  await S.configurar(db, { anteriores, faixas, validade_minima: 20 });
  const [item] = await S.lotesAtivos(db);
  assert.deepEqual([item.desconto, item.preco_desc, item.qtd], [25,7.5,5]);
  assert.equal((await db.all('SELECT * FROM eventos')).length,1);
  await assert.rejects(S.configurar(db,{ anteriores,faixas }),{ status:409 });
  await assert.rejects(S.configurar(db,{ faixas:R.FAIXAS_PADRAO }),{ status:409 });
  await S.upsertProduto(db, { ean, nome:'Sabonete', limpar_categoria:true });
  assert.equal((await S.lotesAtivos(db))[0].desconto,10);
});
test('regra anterior, exceção zero, vencido protegido e validação atômica', async () => {
  const faixas = structuredClone(R.FAIXAS_PADRAO);
  assert.equal(R.descontoPct(faixas[3],true,'Ração seca'),20);
  faixas[3].categorias = [{ nome:'Ração seca', pct:0 }];
  assert.equal(R.descontoPct(faixas[3],true,'racao seca'),0);
  assert.equal(R.descontoPct(faixas[3],true,'Ração úmida'),20);
  await assert.rejects(S.configurar(db,{faixas,validade_minima:366}),{status:400});
  assert.deepEqual(await S.getFaixas(db),R.FAIXAS_PADRAO);
  for(const f of [{ ate:1 }, { desconto:50 }, { categorias:[{ nome:'Higiene', pct:1 }] }]){
    const dados = structuredClone(faixas); Object.assign(dados[0],f);
    await assert.rejects(S.setFaixas(db,dados),{status:400});
  }
  faixas[3].categorias.push({ nome:'racao  seca', pct:10 });
  await assert.rejects(S.setFaixas(db,faixas),{status:400});
});
test('gôndola com lados independentes, décimo módulo, pontas e proteção de estoque', async () => {
  await C.iniciar(db,estrutura);
  const cfg = await S.getGondolasCfg(db);
  cfg[1].porLado = { A: 10, B: 2 }; cfg[1].pontas = 'PEPD';
  await S.salvarEstrutura(db,cfg);
  assert.equal(U.parseEndereco('1-A-10').valido,true);
  assert.equal(U.parseEndereco('1-A-11').valido,false);
  assert.equal(U.parseEndereco('1-PE').valido,true);
  assert.equal(U.parseEndereco('9-F').valido,true);
  assert.deepEqual((await S.enderecamento(db)).areas,[]);
  await recebe('1-A-10');
  const p = await P.criar(db,operador);
  assert.equal(p.doc.gondolas[1].A.length,10);
  assert.equal(p.doc.gondolas[1].B.length,2);
  cfg[1].porLado.A = 9;
  await assert.rejects(S.salvarEstrutura(db,cfg), {status:409});
  assert.equal((await S.getGondolasCfg(db))[1].porLado.A,10);
  assert.equal((await S.lotesAtivos(db))[0].qtd,5);
});
test('loja existente mantém pontas e pallets herdados', async () => {
  const a = await S.enderecamento(db);
  assert.deepEqual(a.pontas,[9,10]);
  assert.deepEqual(a.areas,[19]);
  assert.equal(U.parseEndereco('19-P1').valido,true);
  assert.equal(U.parseEndereco('9-PE').valido,true);
});
