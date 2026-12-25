'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
for (const k of ['DATABASE_URL','POSTGRES_URL','VERCEL','SESSION_SECRET','STOCKFLOW_LOJA','ADMIN_INICIAL','REQUIRE_LOGIN']) delete process.env[k];
process.env.PGLITE_DIR = 'memory://';
const { open } = require('../lib/db');
const S = require('../lib/service'), P = require('../lib/planograma'), C = require('../lib/personalizacao');
let db;
const preparar = plano => db.run("INSERT INTO config(chave,valor) VALUES('assinatura',?) ON CONFLICT(chave) DO UPDATE SET valor=excluded.valor", [JSON.stringify({ plano })]);
const medidas = { quantidade: 6, altura: 35 };
const pedido = { gondola: null, versao: 0, medidas };
test.before(async () => { db = await open({ dir: 'memory://' }); });
test.beforeEach(async () => { await db.run('TRUNCATE config, planogramas, lotes, eventos'); });
test.after(() => db?.close());

test('primeira abertura cria só a planta pedida e não substitui uma existente', async () => {
  const d = { gondolas: 2, modulos: 3, lados: 'A' };
  await C.iniciar(db, d);
  assert.equal((await S.getLayout(db)).gondolas.length, 2);
  await assert.rejects(C.iniciar(db, d), { status: 409 });
  const p = await P.criar(db, 'ANA');
  assert.deepEqual(Object.keys(p.doc.gondolas), ['1','2']);
  assert.deepEqual(Object.keys(p.doc.gondolas[1]), ['A']);
  assert.equal(p.doc.gondolas[1].A.length, 3);
  assert.equal(p.doc.gondolas[1].A[0].prateleiras.length, 4);
});
test('limites da planta e gôndola 19 comum em loja nova', async () => {
  for (const d of [{ gondolas:41 }, { modulos: 0 }, { lados:'X' }, { gondolas: 40, modulos: 6 }]) {
    assert.throws(() => C.estrutura({ gondolas: 1, modulos: 2, lados: 'AB', ...d }), { status: 400 });
  }
  await C.iniciar(db, { gondolas: 19, modulos: 2, lados: 'AB' });
  assert.deepEqual(S.areasDe(await S.getGondolasCfg(db)), []);
  assert.equal((await P.criar(db, 'ANA')).doc.gondolas[19].B.length, 2);
});
test('rotas administrativas, plano ausente ou inválido, tentativa de trocar o próprio plano', async () => {
  assert.ok(C.ROTAS.every(r => r[2].admin));
  assert.equal((await C.ler(db)).plano.nome, 'Essencial');
  await assert.rejects(C.salvar(db, { ...pedido, plano: 'rede' }), { status: 400 });
  for (const id of ['essencial','inexistente','constructor']) {
    await preparar(id);
    await assert.rejects(C.salvar(db, pedido), { status: 403 });
  }
});
test('Profissional guarda padrão, valida valores e recusa versão antiga e exceção', async () => {
  await preparar('profissional');
  for (const m of [null, { quantidade: 0, altura: 40 }, { quantidade: 3, altura: 251 }, { quantidade: 2.5, altura: 20 }]) {
    await assert.rejects(C.salvar(db, { ...pedido, medidas: m }), { status: 400 });
  }
  await C.salvar(db, pedido);
  await assert.rejects(C.salvar(db, pedido), { status: 409 });
  await assert.rejects(C.salvar(db, { ...pedido, versao: 1, gondola: 1 }), { status: 403 });
  assert.deepEqual((await C.ler(db)).padrao, medidas);
});
test('Rede permite exceção, volta ao padrão e preserva rascunho e dados após redução de plano', async () => {
  await C.iniciar(db, { gondolas: 2, modulos: 3, lados: 'AB' });
  await preparar('rede');
  await C.salvar(db, pedido);
  await assert.rejects(C.salvar(db, { ...pedido, versao: 1, gondola: 3 }), { status: 400 });
  await C.salvar(db, { versao: 1, gondola: 2, medidas: { quantidade: 2, altura: 75 } });
  await preparar('essencial');
  const p = await P.criar(db, 'ANA');
  assert.equal(p.doc.gondolas[1].A[0].prateleiras.length, 6);
  assert.equal(p.doc.gondolas[2].B[0].prateleiras[1].altura, 75);
  await assert.rejects(C.salvar(db, { versao: 2, gondola: 2, medidas: null }), { status: 403 });
  await preparar('rede');
  await C.salvar(db, { versao: 2, gondola: 2, medidas: null });
  assert.deepEqual((await C.ler(db)).excecoes, {});
  assert.deepEqual((await P.criar(db,'ANA')).doc, p.doc);
  assert.equal((await db.all('SELECT * FROM eventos')).length, 0);
});
