'use strict';
// SF-048: a letra sobre as cores do mapa é sempre a de maior contraste; a cor continua a da legenda.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const src = fs.readFileSync(path.join(__dirname, '../public/mapa.js'), 'utf8');
const f = new Function(src.slice(src.indexOf('  const hex = '), src.indexOf('  const METRICAS')) + 'return { luz, tinta, RISCO, OCUP, rampa, hex };')();
const contraste = c => { const a = f.luz(c), b = f.luz(f.hex(f.tinta(c))); return (Math.max(a, b) + .05) / (Math.min(a, b) + .05); };
test('letra legível em todas as cores que o mapa pinta', () => {
  const cores = [f.RISCO, f.OCUP].flatMap(r => Array.from({ length: 101 }, (_, i) => f.rampa(r, i / 100)));
  cores.push(...[...require('../lib/rules').FAIXAS_PADRAO.map(x => x.cor), '#7c6bd6', '#94a3b8'].map(f.hex));
  const pior = Math.min(...cores.map(contraste));
  assert.ok(pior >= 4.5, 'pior contraste: ' + pior.toFixed(2));   // letra é negrito; antes havia cor com 2,09
  assert.equal(f.tinta(f.hex('#0a58d6')), '#ffffff'); assert.equal(f.tinta(f.hex('#f3d25c')), '#14161a');
  console.log('# pior contraste ' + pior.toFixed(2));
});
