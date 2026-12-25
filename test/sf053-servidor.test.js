'use strict';
// SF-053: ajustes pedidos pela revisão independente antes de levar o servidor à loja legada.
for (const k of ['DATABASE_URL', 'POSTGRES_URL', 'VERCEL', 'STOCKFLOW_LOJA', 'SESSION_SECRET', 'ANTHROPIC_API_KEY', 'REQUIRE_LOGIN']) delete process.env[k];
process.env.PGLITE_DIR = 'memory://';
const test = require('node:test'), assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path');
const { obter } = require('../lib/db'), S = require('../lib/service');

test('o empacotador da nuvem enxerga cada módulo do ciclo: nenhum require montado em tempo de execução', () => {
  const pasta = path.join(__dirname, '../lib'), arquivos = fs.readdirSync(pasta, { recursive: true }).filter(f => f.endsWith('.js'));
  for (const f of arquivos) assert.doesNotMatch(fs.readFileSync(path.join(pasta, f), 'utf8'), /require\(\s*(?!['"][^'"]+['"]\s*\))/, f);
  const { MODULOS } = require('../lib/ciclo');
  if (MODULOS) for (const n of MODULOS) assert.ok(arquivos.includes(path.join('ciclo', n + '.js')), n);
});

test('loja legada: produto que já estava fora da estrutura não impede salvar as gôndolas; tirar endereço ocupado continua recusado', async () => {
  const db = await obter(), cfg = { 1: { nome: 'Gôndola 1', lados: 'AB', modulos: 5 }, 2: { nome: 'Gôndola 2', lados: 'AB', modulos: 5 } };
  await S.salvarEstrutura(db, cfg);
  const entra = (id, endereco) => S.leitura(db, { client_id: id, tipo: 'RECEBIMENTO', ean: '7891000000017', nome: 'Ração fictícia', preco: 10, lote: 'L1', qtd: 3, endereco, operador: 'TESTE', validade: '2028-06-30' });
  await entra('a', '1-A-7'); await entra('b', '2-B-5');
  const atual = await S.getGondolasCfg(db);
  await S.salvarEstrutura(db, atual);                                                             // nada mudou: grava
  await S.salvarEstrutura(db, { ...atual, 1: { ...atual[1], nome: 'Corredor novo' } });
  assert.equal((await S.getGondolasCfg(db))[1].nome, 'Corredor novo');
  await assert.rejects(S.salvarEstrutura(db, { ...atual, 2: { ...atual[2], modulos: 4, porLado: undefined } }), e => e.status === 409 && /2-B-5/.test(e.message));
  const { 1: _, ...semUm } = atual;
  await assert.rejects(S.salvarEstrutura(db, semUm), e => e.status === 409 && /1-A-7/.test(e.message));     // a gôndola inteira não some com produto nela
  assert.deepEqual((await db.all('SELECT endereco, qtd FROM lotes ORDER BY endereco')).map(l => [l.endereco, l.qtd]), [['1-A-7', 3], ['2-B-5', 3]]);
});
