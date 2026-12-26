'use strict';
// SF-055, compilação 3 (M04): no painel, a resposta de um pedido antigo não pode cobrir a de um pedido mais novo. A ordem das respostas é controlada aqui.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
const src = fs.readFileSync(path.join(__dirname, '../public/dashboard.js'), 'utf8'), i = src.indexOf('const FOLGA_CARTAO'), f = src.indexOf('const semResposta');
assert.ok(i > 0 && f > i);
function abre() {
  const pedidos = [], relogios = []; let mostrado = 0;
  const cria = vm.runInNewContext(src.slice(i, f) + ';consultaGeral', { Promise, api: () => new Promise((ok, no) => pedidos.push({ ok, no })), setTimeout: fn => relogios.push(fn) - 1, clearTimeout: n => { relogios[n] = () => {}; } });
  const c = cria('/api/x'); c.avisa = () => { mostrado++; };
  return { c, pedidos, vence: n => relogios[n](), ve: () => [c.estado, c.dados], assenta: () => new Promise(r => setImmediate(r)), mostrado: () => mostrado };
}
test('M04: A estoura o prazo, B responde e A chega por último: fica B', async () => {
  const t = abre(); t.vence(0); assert.equal(t.c.estado, 'falhou'); t.c.pede(); t.pedidos[1].ok('B'); await t.assenta(); const n = t.mostrado();
  t.pedidos[0].ok('A'); await t.assenta(); assert.deepEqual(t.ve(), ['ok', 'B']); assert.equal(t.mostrado(), n, 'nem redesenha');
});
test('M04: a resposta atrasada ainda vale enquanto for a única; a mais nova a substitui', async () => {
  const t = abre(); t.vence(0); t.pedidos[0].ok('A'); await t.assenta(); assert.deepEqual(t.ve(), ['ok', 'A']);
  const u = abre(); u.vence(0); u.c.pede(); u.pedidos[0].ok('A'); await u.assenta(); assert.deepEqual(u.ve(), ['ok', 'A']); u.pedidos[1].ok('B'); await u.assenta(); assert.deepEqual(u.ve(), ['ok', 'B']);
});
test('M04: falha antiga ou nova não apaga o que já chegou, e falha sozinha aparece como falha', async () => {
  const t = abre(); t.vence(0); t.c.pede(); t.pedidos[1].ok('B'); await t.assenta(); t.pedidos[0].no(new Error('x')); await t.assenta(); assert.deepEqual(t.ve(), ['ok', 'B']);
  const u = abre(); u.vence(0); u.c.pede(); u.pedidos[0].ok('A'); await u.assenta(); u.pedidos[1].no(new Error('x')); await u.assenta(); assert.deepEqual(u.ve(), ['ok', 'A']);
  const v = abre(); v.pedidos[0].no(new Error('x')); await v.assenta(); assert.deepEqual(v.ve(), ['falhou', null]);
});
