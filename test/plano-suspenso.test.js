'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

test('no site e na loja do computador, só aplicar e estornar ficam suspensos', () => {
  const s = fs.readFileSync(path.join(__dirname, '../lib/app.js'), 'utf8');
  assert.match(s, /const planoSuspenso = !!\(process\.env\.VERCEL \|\| process\.env\.STOCKFLOW_LOJA\);/);
  const m = s.match(/if \(planoSuspenso && metodo === 'POST' && \/(.+?)\/\.test\(url\.pathname\)\) throw new HttpError\(503/);
  assert.ok(m);
  const re = new RegExp(m[1]);
  for (const r of ['/api/planograma/3/aplicar', '/api/planograma/12/estornar']) assert.ok(re.test(r), r);
  for (const r of ['/api/planograma', '/api/planograma/3/publicar', '/api/planograma/3/previa', '/api/leitura']) assert.ok(!re.test(r), r);
});
