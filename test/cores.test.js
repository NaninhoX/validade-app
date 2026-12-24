'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { FAIXAS_PADRAO } = require('../lib/rules');
const ler = f => fs.readFileSync(path.join(__dirname, '..', 'public', f), 'utf8');

const lum = c => { const l = [1, 3, 5].map(i => parseInt(c.slice(i, i + 2), 16) / 255).map(v => (v <= .04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4)); return l[0] * .2126 + l[1] * .7152 + l[2] * .0722; };
const contraste = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((m, n) => n - m); return (x + .05) / (y + .05); };

test('selo de validade: texto legível (4,5:1) em todas as faixas', () => {
  const fonte = ler('common.js').match(/const corSelo = [\s\S]*?\n\};/)[0];
  const corSelo = new Function(fonte + 'return corSelo;')();
  for (const f of FAIXAS_PADRAO) {
    const [, c, t] = corSelo(f.cor).match(/--c:(#\w+);--ct:(#\w+)/);
    assert.equal(c, f.cor);
    assert.ok(contraste(c, t === '#fff' ? '#ffffff' : t) >= 4.5, `${f.status}: ${contraste(c, t === '#fff' ? '#ffffff' : t).toFixed(2)}`);
  }
  assert.doesNotMatch(corSelo('red;background:url(x)'), /url/);        // cor inválida do servidor não vira estilo
});

test('muro de validade usa a mesma cor na Visão geral e no Modo TV', () => {
  for (const f of ['dashboard.js', 'tv.js']) assert.match(ler(f), /corMuro\(/);
});
