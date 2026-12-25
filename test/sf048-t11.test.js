'use strict';
// SF-048 T11: "Copiar link" do mapa 3D. No app instalado, location é https://localhost, que não abre em outro aparelho.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const Geom = require('../public/geom');

const FONTE = fs.readFileSync(path.join(__dirname, '../public/mapa.js'), 'utf8') + '\n;Mapa';

// Abre o mapa em 3D com DOM mínimo e toca em "Copiar link", se ele for oferecido.
async function copiaLink(SFApp) {
  const no = () => ({ innerHTML: '', ouvintes: {}, clientWidth: 0, style: {}, classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
    addEventListener(t, f) { this.ouvintes[t] = f; }, setAttribute() {}, removeAttribute() {}, toggleAttribute() {} });
  const view = no(), nos = new Map(), copiados = [];
  const $ = sel => {
    if (sel[0] === '#' && !view.innerHTML.includes(`id="${sel.slice(1)}"`)) return null;
    if (!nos.has(sel)) nos.set(sel, no());
    return nos.get(sel);
  };
  const ctx = {
    $, $$: () => [], Geom, window: { SFApp, addEventListener() {} }, SFApp,
    document: { addEventListener() {} }, innerWidth: 1280, ResizeObserver: class { observe() {} disconnect() {} },
    location: { origin: 'https://localhost', pathname: '/index.html' },
    navigator: { clipboard: { writeText: async t => { copiados.push(t); } } },
    btoa, toast() {}, prompt() {}, ico: () => '', esc: String, setAreas() {}, setTimeout, clearTimeout,
    lsGet: (k, v) => (k === 'mapaVista' ? '3d' : v), lsSet() {},
    Mapa3D: { monta: () => true, cena() {}, aplica() {}, estado: () => ({ z: 1 }), ativo: () => false, cfg: () => ({}) },
    api: async url => (url === '/api/mapa' ? { gondolas: [], gondolas_cfg: {}, universal: true, layout: { largura: 800, altura: 500, escala: 0.5, gondolas: [], caminhos: [] } } : { faixas: [] }),
  };
  const Mapa = vm.runInNewContext(FONTE, ctx);
  await Mapa.render(view, { admin: false });
  assert.match(view.innerHTML, /id="rota3d"/, 'a barra do 3D não apareceu');
  const oferecido = view.innerHTML.includes('id="link3d"');
  if (oferecido) await $('#link3d').ouvintes.click();
  return { oferecido, link: copiados[0] };
}
const ponto = link => JSON.parse(atob(link.split('?v=')[1]));

test('no navegador o link continua sendo o endereço da barra', async () => {
  const r = await copiaLink(undefined);
  assert.ok(r.link.startsWith('https://localhost/index.html#/mapa?v='), r.link);
  assert.deepEqual(ponto(r.link).c, { z: 1 });
});

test('no app instalado o link leva ao servidor da loja', async () => {
  const r = await copiaLink({ servidor: () => 'https://loja.exemplo.test' });
  assert.ok(r.link.startsWith('https://loja.exemplo.test/#/mapa?v='), r.link);
  assert.deepEqual(ponto(r.link).c, { z: 1 });
});

test('no app sem servidor o botão não é oferecido', async () => {
  assert.equal((await copiaLink({ servidor: () => null })).oferecido, false);
});
