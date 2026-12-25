'use strict';
// Encaixes do ciclo de automelhoria (SF-035): módulos registrados, chaves com padrão seguro e telas na lista offline.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path');
process.env.PGLITE_DIR = 'memory://';
for (const v of ['DATABASE_URL', 'POSTGRES_URL', 'VERCEL', 'STOCKFLOW_LOJA', 'SESSION_SECRET', 'ADMIN_INICIAL', 'REQUIRE_LOGIN']) delete process.env[v];
const { obter } = require('../lib/db');
const C = require('../lib/ciclo');
const pub = f => fs.readFileSync(path.join(__dirname, '../public', f), 'utf8');
test.after(async () => (await obter()).close());

test('o que muda a rotina nasce desligado; valor estragado volta ao padrão', async () => {
  const db = await obter();
  assert.deepEqual(await C.chaves(db), C.PADRAO);
  assert.deepEqual(Object.entries(C.PADRAO).filter(([, v]) => v).map(([k]) => k), ['diario', 'alarme', 'assistente']);
  await db.run("INSERT INTO config(chave,valor) VALUES('ciclo','{quebrado')");
  assert.deepEqual(await C.chaves(db), C.PADRAO);
  assert.equal((await C.mudaChaves(db, { vagacega: true })).vagacega, true);
  assert.equal(await C.ligado(db, 'vagacega'), true);
  assert.equal(await C.ligado(db, 'pergunta'), false);
});

test('chave desconhecida ou valor que não é sim ou não é recusado', async () => {
  const db = await obter();
  for (const d of [{}, null, { outra: true }, { diario: 1 }, { diario: 'false' }, JSON.parse('{"__proto__":true}')]) await assert.rejects(C.mudaChaves(db, d), e => e.status === 400);
});

test('só administrador muda as chaves', () => {
  const put = C.ROTAS.find(r => r[0] === 'PUT' && r[1].test('/api/ciclo'));
  assert.equal(put[2].admin, true);
});

test('todo módulo tem servidor, tela na página e tela guardada para abrir sem rede', () => {
  const html = pub('index.html'), sw = pub('sw.js');
  for (const m of ['base', ...C.MODULOS]) {
    assert.ok(html.includes(`<script src="ciclo/${m}.js">`), m + ' na página');
    assert.ok(sw.includes(`'/ciclo/${m}.js'`), m + ' offline');
    assert.ok(fs.existsSync(path.join(__dirname, '../public/ciclo', m + '.js')));
  }
});
