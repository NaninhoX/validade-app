'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { open } = require('../lib/db');
const S = require('../lib/service');
const C = require('../lib/personalizacao');
const U = require('../lib/util');
const DEMO = require('../lib/demo');

delete process.env.VERCEL;
async function abrir(t) {
  const db = await open({ url: '', dir: 'memory://' });
  t.after(() => db.close());
  return db;
}

async function verificarSemeadura(db, permitidos) {
  const r = await DEMO.semearUmaVez(db);
  assert.equal(r.produtos, 32);
  assert.ok(r.lotes > 20);
  const lotes = await db.all('SELECT endereco FROM lotes ORDER BY id');
  assert.equal(lotes.length, r.lotes);
  for (const { endereco } of lotes) {
    assert.ok(permitidos.includes(endereco), 'Fora da estrutura: ' + endereco);
    assert.equal(U.parseEndereco(endereco).valido, true, endereco);
  }
  assert.deepEqual(await DEMO.semearUmaVez(db), { pulado: true });
  assert.equal((await db.get('SELECT COUNT(*) AS n FROM lotes')).n, r.lotes);
  return lotes.map(l => l.endereco);
}

test('demo: loja de três gôndolas como na fumaça usa somente a estrutura cadastrada', async t => {
  const db = await abrir(t);
  await C.iniciar(db, { gondolas: 3, lados: 'AB', modulos: 3 });
  const permitidos = [1, 2, 3].flatMap(g =>
    ['A-1', 'A-2', 'A-3', 'B-1', 'B-2', 'B-3', 'F', 'C'].map(s => g + '-' + s));
  await verificarSemeadura(db, permitidos);
});

test('demo: respeita assimetria, lado único, pontas e pallets configurados', async t => {
  const db = await abrir(t);
  await C.iniciar(db, { gondolas: 3, lados: 'AB', modulos: 3 });
  await S.salvarEstrutura(db, {
    1: { tipo: 'gondola', lados: 'AB', porLado: { A: 10, B: 2 }, pontas: 'PEPD' },
    2: { tipo: 'gondola', lados: 'B', modulos: 1 },
    3: { tipo: 'area', pallets: [{ id: 7 }] },
  });
  const a = Array.from({ length: 10 }, (_, i) => '1-A-' + (i + 1));
  const vistos = await verificarSemeadura(db, [
    ...a, '1-B-1', '1-B-2', '1-PE', '1-PD', '2-B-1', '2-F', '2-C', '3-P7',
  ]);
  assert.ok(vistos.includes('1-A-10'));
  assert.ok(vistos.includes('1-PE') || vistos.includes('1-PD'));
  assert.ok(vistos.includes('3-P7'));
});

test('demo: configuração universal vazia falha antes de gravar', async t => {
  const db = await abrir(t);
  await C.iniciar(db, { gondolas: 1, lados: 'A', modulos: 1 });
  await S.salvarEstrutura(db, {});
  await assert.rejects(DEMO.semearUmaVez(db), { status: 400, message: /Configure um endereço/ });
  for (const tabela of ['produtos', 'lotes', 'eventos']) {
    assert.equal((await db.get('SELECT COUNT(*) AS n FROM ' + tabela)).n, 0);
  }
  assert.equal(await db.get("SELECT valor FROM config WHERE chave='demo_carregada'"), null);
});

function enderecosLegadosPadrao() {
  return Array.from({ length: 18 }, (_, i) => {
    const g = i + 1;
    const faces = ['A', 'B'].flatMap(l => Array.from({ length: 5 }, (_, n) => `${g}-${l}-${n + 1}`));
    return faces.concat((g === 9 || g === 10 ? ['PE', 'PD'] : ['F', 'C']).map(l => g + '-' + l));
  }).flat();
}

test('demo: sem estrutura universal a base histórica mantém 18 gôndolas e pontas 9/10', async t => {
  const db = await abrir(t);
  const vistos = await verificarSemeadura(db, enderecosLegadosPadrao());
  assert.equal(vistos[0], '9-B-1');
  assert.ok(vistos.includes('10-PD'));
});

test('demo: configuração parcial legada substitui o padrão somente nas gôndolas alteradas', async t => {
  const db = await abrir(t);
  await S.setGondolasCfg(db, { 10: { tipo: 'gondola', lados: 'B', modulos: 1, pontas: 'FC' } });
  const vistos = await verificarSemeadura(db, [
    ...enderecosLegadosPadrao().filter(e => !e.startsWith('10-')), '10-B-1', '10-F', '10-C',
  ]);
  assert.ok(vistos.includes('10-F') || vistos.includes('10-C'));
  assert.ok(vistos.some(e => !e.startsWith('10-')));
});
