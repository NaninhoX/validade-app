'use strict';
// SF-047 C: o pedido do app do celular e a resposta ficam presos à loja certa, mesmo que o destino mude depois da conferência.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
for (const k of ['DATABASE_URL', 'POSTGRES_URL', 'VERCEL', 'SESSION_SECRET', 'ADMIN_INICIAL', 'DEMO', 'DEMO_INICIAL']) delete process.env[k];
process.env.PGLITE_DIR = 'memory://'; process.env.REQUIRE_LOGIN = '1'; process.env.STOCKFLOW_LOJA = 'loja-b';
const { handler } = require('../lib/app');
const { obter } = require('../lib/db');
const A = require('../lib/auth');
const APP = 'https://localhost', srv = http.createServer((q, r) => handler(q, r));
let base, db;
test.before(async () => {
  db = await obter();
  await new Promise(ok => srv.listen(0, '127.0.0.1', ok)); base = 'http://127.0.0.1:' + srv.address().port;
  await fetch(base + '/api/ping');                       // a primeira visita associa a base vazia à loja
  await A.salvarUsuario(db, { nome: 'ANA', pin: '246810', papel: 'admin' });
});
test.after(async () => { await new Promise(ok => srv.close(ok)); await db.close(); });
const pede = (c, { m = 'GET', h = {}, b } = {}) => fetch(base + c, { method: m, headers: { 'X-Requested-With': 'validade', 'Content-Type': 'application/json', ...h }, body: b && JSON.stringify(b) });
const entra = (h, pin = '246810') => pede('/api/login', { m: 'POST', h, b: { nome: 'ANA', pin } });
const falhas = async () => (await db.get("SELECT falhas FROM usuarios WHERE nome='ANA'")).falhas;

test('login do app para outra loja é recusado sem avaliar o PIN nem gastar tentativa', async () => {
  for (const h of [{ Origin: APP, 'X-StockFlow-Loja': 'loja-a' }, { Origin: APP }]) for (const pin of ['246810', '000000']) {
    const r = await entra(h, pin), j = await r.json();
    assert.equal(r.status, 403); assert.match(j.erro, /Loja diferente/); assert.equal(j.token, undefined);
  }
  assert.equal(await falhas(), 0);
  assert.ok((await (await entra({ Origin: APP, 'X-StockFlow-Loja': 'loja-b' })).json()).token);
});

test('leitura do app para outra loja é recusada mesmo com sessão boa', async () => {
  const { token } = await (await entra({ Origin: APP, 'X-StockFlow-Loja': 'loja-b' })).json();
  const h = { Origin: APP, Authorization: 'Bearer ' + token };
  for (const rota of ['/api/catalogo', '/api/eu', '/api/lotes']) {
    assert.equal((await pede(rota, { h: { ...h, 'X-StockFlow-Loja': 'loja-a' } })).status, 403, rota);
    assert.equal((await pede(rota, { h: { ...h, 'X-StockFlow-Loja': 'loja-b' } })).status, 200, rota);
  }
});

test('navegador e programa antigo continuam entrando', async () => {
  assert.equal((await entra({})).status, 200);
  assert.equal((await entra({ 'X-StockFlow-Loja': 'loja-velha' })).status, 200);
});

test('toda resposta diz de que loja veio, inclusive erro, e o app consegue ler', async () => {
  for (const r of [await pede('/api/ping', { h: { Origin: APP } }), await pede('/api/lotes', { h: { Origin: APP, 'X-StockFlow-Loja': 'loja-b' } }), await entra({ Origin: APP, 'X-StockFlow-Loja': 'loja-a' })]) {
    assert.equal(r.headers.get('x-stockflow-loja'), 'loja=loja-b');
    assert.match(r.headers.get('access-control-expose-headers'), /X-StockFlow-Loja/);
  }
});

// ---------- catálogo do aparelho ----------
function local(extra = {}) {
  const abertos = [], ls = new Map();
  const indexedDB = { open() { const r = { result: { fechado: false, close() { this.fechado = true; }, transaction() { throw new Error('sem uso'); } } }; abertos.push(r); queueMicrotask(() => r.onsuccess()); return r; } };
  const window = { indexedDB, ...extra };
  const ctx = { window, indexedDB, navigator: { onLine: false }, queueMicrotask, lsGet: (k, v) => (ls.has(k) ? ls.get(k) : v), lsSet: (k, v) => ls.set(k, v) };
  const L = vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../public/offline.js'), 'utf8') + '\nLocal', ctx);
  return { L, abertos, ls };
}
test('catálogo: a tela solta o banco quando outra vai apagá-lo, e reabre depois', async () => {
  const { L, abertos } = local();
  await L.get('x');
  assert.equal(abertos.length, 1);
  abertos[0].result.onversionchange();
  assert.equal(abertos[0].result.fechado, true);
  await L.get('x');
  assert.equal(abertos.length, 2);
});
test('catálogo: com limpeza pendente nada é lido nem gravado', async () => {
  const { L, abertos, ls } = local({ SFApp: { limpando: () => true } });
  ls.set('kv:catalogo', ['da outra loja']);
  assert.equal(await L.get('catalogo'), undefined);
  await L.set('catalogo', ['novo']);
  assert.equal(abertos.length, 0);
  assert.deepEqual(ls.get('kv:catalogo'), ['da outra loja']);
});
