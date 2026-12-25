'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');

for (const k of ['DATABASE_URL', 'POSTGRES_URL', 'VERCEL', 'STOCKFLOW_LOJA', 'PGLITE_DIR', 'ADMIN_INICIAL', 'DEMO_INICIAL', 'ANTHROPIC_API_KEY'])
  delete process.env[k];

const { open } = require('../lib/db');
const R = require('../lib/rules');
const S = require('../lib/service');
const U = require('../lib/util');

test('categoria legada reconhece espaços, caixa e acentos sem sobrepor categoria explícita', () => {
  assert.equal(R.ehRacao('Alimento de teste', '  rAção úmida  '), true);
  assert.equal(R.ehRacao('Ração seca de teste', ' \t '), true);
  assert.equal(R.ehRacao('Ração seca de teste', '  Acessório  '), false);
  assert.equal(R.ehRacao('Alimento de teste', null), false);
});

test('prévia, gravação e etiquetas aplicam a mesma exceção por faixa e preservam o legado', async t => {
  const db = await open({ url: '', dir: 'memory://' });
  t.after(() => db.close());
  const hoje = Date.parse(U.hojeISO() + 'T12:00:00Z');
  const porDia = dias => new Date(hoje + dias * 864e5).toISOString().slice(0, 10);
  const endereco = '1-A-1', operador = 'TESTE';
  const produtos = [
    { ean: '7891000000017', nome: 'Alimento de teste', categoria: '  rAção  úmida ' },
    { ean: '7891000000024', nome: 'Ração no nome de teste', categoria: '   ' },
    { ean: '7891000000031', nome: 'Ração no nome, categoria explícita de teste', categoria: ' HIGIÊNE ' },
    { ean: '7891000000048', nome: 'Produto sem exceção de teste', categoria: 'Acessório' },
  ];
  for (const p of produtos) await S.upsertProduto(db, { ...p, preco: 100 });
  // 60/61 são os dois lados da fronteira de exceção; 0/1 separam retirada de oferta.
  for (const [lote, i, dias] of [
    ['RA-60', 0, 60], ['RA-61', 0, 61], ['VAZIA', 1, 31], ['HI-60', 2, 60],
    ['HI-61', 2, 61], ['HOJE', 2, 0], ['AMANHA', 2, 1], ['SEM-REGRA', 3, 60],
  ]) {
    await S.leitura(db, {
      tipo: 'RECEBIMENTO', ean: produtos[i].ean, lote, qtd: 1,
      validade: porDia(dias), endereco, operador,
    });
  }
  const estado = async () => Object.fromEntries((await S.lotesAtivos(db)).map(l => [l.lote, l]));
  const pct = lotes => Object.fromEntries(Object.entries(lotes).map(([k, v]) => [k, v.desconto]));
  const antes = await estado();
  const esperadoAntes = { 'RA-60': 20, 'RA-61': 20, VAZIA: 20, 'HI-60': 30, 'HI-61': 30, HOJE: 0, AMANHA: 50, 'SEM-REGRA': 30 };
  assert.deepEqual(pct(antes), esperadoAntes);
  assert.equal(antes.HOJE.status, 'Vencido');
  assert.equal(antes.HOJE.estrategia, 'Retirar da loja');
  assert.equal(antes.HOJE.etiquetar, false);
  assert.equal(antes['RA-60'].categoria, produtos[0].categoria); // classificação não regrava o cadastro
  assert.equal(antes['HI-60'].racao, false);                   // nome não prevalece sobre categoria explícita

  const anteriores = await S.getFaixas(db);
  const faixas = structuredClone(anteriores).map(f => ({ ...f, categorias: [] }));
  faixas.find(f => f.ate === 60).categorias = [
    { nome: 'RAÇÃO úmida', pct: 0 }, { nome: 'higiene', pct: 25 },
  ];
  const movAntes = await S.eventos(db);
  assert.deepEqual(await S.previaFaixas(db, { faixas }), { lotes: 8, mudam: 2, etiquetas: 1, status: 0 });
  assert.deepEqual(pct(await estado()), esperadoAntes);
  assert.deepEqual(await S.getFaixas(db), anteriores);
  assert.deepEqual(await S.eventos(db), movAntes);

  const salvo = await S.configurar(db, { anteriores, faixas });
  assert.deepEqual(pct(await estado()), { ...esperadoAntes, 'RA-60': 0, 'HI-60': 25 });
  const etiquetas = Object.fromEntries((await S.etiquetas(db)).map(({ desconto, itens }) => [desconto, itens.map(l => l.lote).sort()]));
  assert.deepEqual(etiquetas, { 20: ['RA-61', 'VAZIA'], 25: ['HI-60'], 30: ['HI-61', 'SEM-REGRA'], 50: ['AMANHA'] });
  assert.deepEqual(await S.eventos(db), movAntes);

  // Desativar o legado muda o fallback, não a exceção explícita nem a proteção de vencidos.
  const semLegado = salvo.faixas.map(f => ({ ...f, legadoRacao: false }));
  assert.deepEqual(await S.previaFaixas(db, { faixas: semLegado }), { lotes: 8, mudam: 2, etiquetas: 2, status: 0 });
  await S.configurar(db, { anteriores: salvo.faixas, faixas: semLegado });
  assert.deepEqual(pct(await estado()), { ...esperadoAntes, 'RA-60': 0, 'RA-61': 30, VAZIA: 30, 'HI-60': 25 });
  assert.deepEqual(await S.eventos(db), movAntes);
});
