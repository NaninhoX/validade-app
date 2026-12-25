'use strict';
// SF-047 D: rótulos do mapa 3D não ficam um por cima do outro, e nenhum some.
const test = require('node:test');
const assert = require('node:assert/strict');
const G = require('../public/geom');
const r = (x, y, mais = {}) => ({ x, y, w: 160, h: 30, cw: 30, ch: 16, peso: 0, dist: 100, ...mais });
const caixa = (t, s) => ({ x: t.x - (s.curto ? t.cw : t.w) / 2, y: t.y - s.dy - (s.curto ? t.ch : t.h), w: s.curto ? t.cw : t.w, h: s.curto ? t.ch : t.h });

test('sem sobreposição todos ficam completos e no lugar', () => {
  for (const s of G.arrumaRotulos([r(100, 50), r(300, 50), r(100, 120)])) assert.deepEqual([s.curto, s.dy], [false, 0]);
  assert.deepEqual(G.arrumaRotulos([]), []);
});
test('selecionada vem antes do alerta, que vem antes da mais próxima', () => {
  const s = G.arrumaRotulos([r(100, 50, { dist: 1 }), r(110, 50, { peso: 1, dist: 50 }), r(120, 50, { peso: 2, dist: 90 })]);
  assert.deepEqual(s.map(x => x.curto), [true, true, false]);
  assert.ok(s[2].z > s[1].z && s[1].z > s[0].z);
  const semPeso = G.arrumaRotulos([r(100, 50, { dist: 9 }), r(110, 50, { dist: 3 })]);
  assert.deepEqual(semPeso.map(x => x.curto), [true, false]);
});
test('40 gôndolas: todas têm rótulo, a selecionada fica completa e na frente, e quase nada se sobrepõe', () => {
  const l = Array.from({ length: 40 }, (_, i) => r(60 + (i % 8) * 60, 60 + Math.floor(i / 8) * 34, { dist: i, peso: i === 27 ? 2 : i % 9 === 0 ? 1 : 0 }));
  const s = G.arrumaRotulos(l), cx = l.map((t, i) => caixa(t, s[i]));
  assert.equal(s.length, 40); assert.ok(s.every(Boolean));
  assert.equal(s[27].curto, false);
  assert.equal(Math.max(...s.map(x => x.z)), s[27].z);
  let pares = 0; for (let i = 0; i < 40; i++) for (let j = 0; j < i; j++) if (G.sobrepoe(cx[i], cx[j])) pares++;
  assert.ok(pares <= 3,   // sem a arrumação são 65
     'sobreposições restantes: ' + pares);
});
