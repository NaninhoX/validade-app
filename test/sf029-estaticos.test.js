const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { handler } = require('../lib/app');
test('SF-029 | gzip só quando aceito, mantendo casca e aviso de demonstração', async t => {
  const srv = http.createServer((q,r)=>handler(q,r,{estaticos:true,demo:true}));
  await new Promise(ok=>srv.listen(0,'127.0.0.1',ok));
  t.after(()=>srv.close());
  for (const recurso of ['/', '/app.css', '/dashboard.js']) {
    const url = 'http://127.0.0.1:'+srv.address().port+recurso;
    const ler = codec => fetch(url,{headers:{'Accept-Encoding':codec}});
    const a = await ler('br, gzip;q=0'), b = await ler('gzip, deflate');
    assert.equal(a.headers.get('content-encoding'),null);
    assert.equal(b.headers.get('content-encoding'),'gzip');
    assert.equal(b.headers.get('vary'),'Accept-Encoding');
    const texto = await a.text();
    assert.equal(await b.text(),texto);
    assert.ok(Number(b.headers.get('content-length')) < Buffer.byteLength(texto));
    if (recurso === '/') assert.match(texto,/data-demo/);
  }
});
