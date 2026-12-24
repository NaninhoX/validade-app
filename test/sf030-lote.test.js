'use strict';
// SF-030: aplicar e estornar gravam em bloco. Com 600 lotes o número de comandos cabe no limite do site e o resultado não muda.
const { test } = require('node:test');
const assert = require('node:assert/strict');
process.env.PGLITE_DIR = 'memory://';
for (const v of ['DATABASE_URL', 'POSTGRES_URL', 'VERCEL', 'STOCKFLOW_LOJA', 'SESSION_SECRET', 'ADMIN_INICIAL', 'REQUIRE_LOGIN']) delete process.env[v];
const { obter } = require('../lib/db');
const S = require('../lib/service'), P = require('../lib/planograma');

let db, comandos = 0, falha = null;   // falha(sql) verdadeiro derruba o comando no meio da transação
test.before(async () => {
  db = await obter();
  const tx = db.tx;
  db.tx = fn => tx(t => {
    for (const k of ['all', 'get', 'run']) {
      const original = t[k];
      t[k] = (sql, args) => { comandos++; if (falha && falha(sql)) return Promise.reject(new Error('falha simulada')); return original(sql, args); };
    }
    return fn(t);
  });
});
test.after(() => db?.close());

// 600 lotes em 60 módulos; um terço com etiqueta, alerta ou validade a confirmar. O plano gira os módulos de cada lado.
async function cenario() {
  await db.run('TRUNCATE produtos, lotes, eventos, config, planogramas, planograma_feitos, conferencias, conferencia_itens, conferencia_ops RESTART IDENTITY');
  await S.setGondolasCfg(db, Object.fromEntries([3, 4, 5, 6, 7, 8].map(g => [g, { modulos: 5, lados: 'AB' }])));
  for (let i = 0; i < 600; i++) {
    const ean = String(7891000000000 + i);
    await S.upsertProduto(db, { ean, nome: 'FICTÍCIO ' + i, preco: 10 });
    await db.run("INSERT INTO lotes(ean,lote,validade,endereco,qtd,acao,validade_alerta,validade_confirmar,atualizado_em) VALUES(?,'L','2030-10-10',?,?,?,?,?,'2026-12-01T00:00:00.000Z')",
      [ean, `${3 + i % 6}-${'AB'[Math.floor(i / 6) % 2]}-${Math.floor(i / 12) % 5 + 1}`, 1 + i % 9, i % 9 ? null : 'DESCONTO 20', i % 7 ? null : '2029-01-01', i % 11 ? 0 : 1]);
  }
  const p = await P.criar(db, 'GER'), doc = structuredClone(p.doc);
  for (const lados of Object.values(doc.gondolas)) for (const mods of Object.values(lados)) mods.push(mods.shift());
  const s = await P.salvar(db, p.id, { versao: p.versao, doc });
  await P.publicar(db, p.id, { versao: s.versao }, 'GER');
  return { id: p.id, previa: await P.previa(db, p.id) };
}

const estado = () => db.all('SELECT id, ean, endereco, qtd, acao, validade_alerta, validade_confirmar FROM lotes ORDER BY id');
const tudo = async () => ({
  lotes: await db.all('SELECT * FROM lotes ORDER BY id'), eventos: await db.all('SELECT * FROM eventos ORDER BY id'),
  plano: await db.all('SELECT * FROM planogramas ORDER BY id'), config: await db.all('SELECT * FROM config ORDER BY chave'),
});
const soma = async () => (await db.get('SELECT SUM(qtd) AS n FROM lotes')).n;

test('600 lotes: poucos comandos, soma igual e estorno devolve cada lote como era', async () => {
  const { id, previa } = await cenario();
  const antes = await estado(), total = await soma();

  comandos = 0;
  assert.equal((await P.aplicar(db, id, previa, 'GER')).lotes, 600);
  assert.ok(comandos < 60, `aplicar: ${comandos} comandos`);
  assert.equal(await soma(), total);
  assert.equal((await db.get('SELECT COUNT(*) AS n FROM eventos')).n, 1200);

  comandos = 0;
  assert.equal((await P.estornar(db, id, 'GER')).desfeitos, 1200);
  assert.ok(comandos < 60, `estornar: ${comandos} comandos`);
  assert.equal(await soma(), total);
  const depois = await estado();
  assert.deepEqual(depois.slice(0, antes.length), antes);
  for (const l of depois.slice(antes.length)) assert.deepEqual([l.qtd, l.acao, l.validade_alerta, l.validade_confirmar], [0, null, null, 0]);
});

test('falha numa fatia posterior não deixa nada gravado, ao aplicar e ao estornar', async () => {
  const { id, previa } = await cenario();
  const naSegunda = trecho => { let n = 0; return sql => sql.includes(trecho) && ++n === 2; };

  let antes = await tudo();
  falha = naSegunda('INSERT INTO eventos');
  await assert.rejects(() => P.aplicar(db, id, previa, 'GER'), /falha simulada/);
  falha = null;
  assert.deepEqual(await tudo(), antes);

  await P.aplicar(db, id, previa, 'GER');
  antes = await tudo();
  falha = naSegunda('SET acao=v.acao');   // última gravação em bloco: saldos e eventos já foram
  await assert.rejects(() => P.estornar(db, id, 'GER'), /falha simulada/);
  falha = null;
  assert.deepEqual(await tudo(), antes);
});

test('uma unidade vendida no destino: estorno recusa com 409 e nada muda', async () => {
  const { id, previa } = await cenario();
  await P.aplicar(db, id, previa, 'GER');
  // o primeiro evento da aplicação é o último a ser conferido: os outros 1199 passam antes dele
  const e = await db.get("SELECT lote_id, endereco, delta FROM eventos WHERE tipo='TRANSF_ENTRADA' ORDER BY id LIMIT 1");
  await S.leitura(db, { tipo: 'BAIXA', motivo: 'RMA', causa: 'Giro baixo', lote_id: e.lote_id, qtd: 1, operador: 'ANA' });
  const antes = await tudo();
  await assert.rejects(() => P.estornar(db, id, 'GER'),
    x => x.status === 409 && x.message.includes(`em ${e.endereco} `) && x.message.includes(`há ${e.delta - 1} un. e a mudança levou ${e.delta}`));
  assert.deepEqual(await tudo(), antes);
});
