'use strict';
// SF-049: pedido malformado recebe recusa; não derruba o servidor.
process.env.PGLITE_DIR = 'memory://';
for (const k of ['DATABASE_URL', 'POSTGRES_URL', 'VERCEL', 'STOCKFLOW_LOJA', 'REQUIRE_LOGIN']) delete process.env[k];
const test = require('node:test'), assert = require('node:assert/strict'), http = require('node:http'), net = require('node:net');
const { handler } = require('../lib/app');
test('caminhos que não são endereço recebem 400 e o servidor continua de pé', async () => {
  const srv = http.createServer((q, r) => handler(q, r, { estaticos: true })); await new Promise(ok => srv.listen(0, '127.0.0.1', ok));
  const pede = alvo => new Promise((ok, erro) => { let t = ''; const c = net.connect(srv.address().port, '127.0.0.1', () => c.write(`GET ${alvo} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`)); c.on('data', d => { t += d; }); c.on('end', () => ok(t.split('\r\n')[0])); c.on('error', erro); setTimeout(() => erro(new Error('sem resposta: ' + alvo)), 5000).unref(); });
  for (const alvo of ['//', '//[', '/%E0%A4%A', '/icon.svg%']) assert.match(await pede(alvo), / 400 /, alvo);
  assert.match(await pede('/icon.svg'), / 200 /);
  srv.closeAllConnections(); srv.close();
});
