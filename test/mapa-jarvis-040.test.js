'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const G = require('../public/geom');

test('loja universal pequena escolhe a primeira numeração livre e respeita o limite', () => {
  assert.equal(G.proximoLivre(new Set(), 40, true), 1);
  assert.equal(G.proximoLivre(new Set([1, 2, 3]), 40, true), 4);
  assert.equal(G.proximoLivre(new Set([1, 3]), 40, true), 2);
  assert.equal(G.proximoLivre(new Set([1, 2, 3]), 3, true), null);
  assert.equal(G.proximoLivre(new Set([1, 2, 3]), 40), 20);
  assert.equal(G.proximoLivre(new Set([1, 2]), 2), null);
});

test('cópia mantém geometria assimétrica, pontas, altura e medidas sem compartilhar referências', () => {
  const cfg = { tipo: 'gondola', nome: 'Corredor lateral', lados: 'AB', modulos: 10,
    porLado: { A: 10, B: 2 }, pontas: 'PEPD', frente: 'E', altura: 125,
    dim: { modulo_c: 125, modulo_l: 40 }, nomes: { 'A-10': 'Último' }, resp: ['fictício'] };
  const copia = G.copiaCfg(cfg);
  assert.deepEqual(copia.porLado, { A: 10, B: 2 });
  assert.deepEqual([copia.pontas, copia.frente, copia.altura], ['PEPD', 'E', 125]);
  assert.equal(copia.resp, undefined);
  const geo = G.geometria({ cfg: copia });
  assert.deepEqual([geo.n, geo.L, geo.T], [10, 1330, 100]);
  copia.porLado.B = 4; copia.dim.modulo_c = 200; copia.nomes['A-10'] = 'novo';
  assert.deepEqual([cfg.porLado.B, cfg.dim.modulo_c, cfg.nomes['A-10']], [2, 125, 'Último']);
});

test('módulos assimétricos se alinham pela ponta de referência e ignoram lados removidos', () => {
  const cfg = { lados: 'AB', modulos: 5, porLado: { A: 10, B: 2 } };
  const geo = G.geometria({ cfg });
  assert.equal(geo.n, 10);
  assert.equal(G.modulosDe(cfg, 'B'), 2);
  assert.deepEqual([G.colunaModulo(geo, 1, false), G.colunaModulo(geo, 2, false), G.colunaModulo(geo, 10, false)], [9, 8, 0]);
  assert.deepEqual([G.colunaModulo(geo, 1, true), G.colunaModulo(geo, 2, true)], [0, 1]);
  const soB = G.geometria({ cfg: { ...cfg, lados: 'B' } });
  assert.equal(soB.n, 2); assert.equal(soB.L, 360);
});

test('posicionamento não sobrepõe móveis nem sai do perímetro', () => {
  const lim = { x: 0, y: 0, w: 300, h: 100 };
  const ocupados = [{ x: 0, y: 0, w: 100, h: 100 }, { x: 100, y: 0, w: 80, h: 60 }];
  const tamanho = { w: 100, h: 100 }, pos = G.posicaoLivre(tamanho, ocupados, lim);
  assert.ok(pos);
  const real = { ...pos, ...tamanho };
  assert.ok(ocupados.every(x => !G.sobrepoe(x, real)));
  assert.ok(real.x + real.w <= lim.w && real.y + real.h <= lim.h);
  assert.equal(G.posicaoLivre({ w: 150, h: 100 }, ocupados, lim), null);
  assert.equal(G.posicaoLivre({ w: 301, h: 10 }, [], lim), null);
  assert.deepEqual(G.posicaoLivre({ w: 100, h: 100 }, [], { x: 0, y: 0, w: 100, h: 100 }), { x: 0, y: 0 });
});

test('rótulo não tenta imprimir linha longa em módulo estreito', () => {
  const titulo = 'Produtos com nome extenso';
  assert.equal(G.cortaTexto(titulo, 10, 10), '');
  assert.match(G.cortaTexto(titulo, 60, 10), /…$/u);
  assert.equal(G.cortaTexto('B10', 100, 10), 'B10');
});

// Exercita a entrada pública da página em VM, com API e DOM mínimos; nenhuma rede/dado real.
async function montaPlano(gondolas, celular) {
  const el = { innerHTML: '', classList: { toggle() {} }, addEventListener() {} };
  const palco = { innerHTML: '', clientWidth: 1000 };
  const chips = { innerHTML: '' };
  const dados = { admin: true, plano_suspenso: true, plano: { status: 'rascunho', doc: { gondolas } },
    estoque: {}, produtos: {}, larguras: { padrao: 30, produtos: {} }, gondolas: { 2: { nome: 'Corredor fictício' } } };
  const ctx = {
    PAGINAS: {}, matchMedia: q => ({ matches: q.includes('max-width') ? celular : true, addEventListener() {} }),
    lsGet: (_, v) => v, $: q => q === '.pl' ? el : q === '#plPalco' ? palco : q === '#plChips' ? chips : null,
    $$: () => [], window: { addEventListener() {} }, document: { addEventListener() {} },
    api: async url => { assert.equal(url, '/api/planograma'); return dados; },
    ico: () => '', esc: s => String(s).replace(/[&<>"]/gu, c => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;' })[c]), setTimeout, clearTimeout,
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../public/planograma.js'), 'utf8'), ctx);
  assert.equal(await ctx.PAGINAS.planograma(), '<div class="pl"></div>');
  ctx.PAGINAS.planograma.ligar();
  return { html: el.innerHTML, palco: palco.innerHTML };
}

test('leitor celular suporta loja só com áreas, sem selector fantasma de módulos', async () => {
  const r = await montaPlano({}, true);
  assert.match(r.html, /não contém módulos/u); assert.match(r.html, /href="#\/mapa"/u); assert.doesNotMatch(r.html, /id="plMg"|data-pag=/u);
  assert.doesNotMatch(r.html, /data-a="aplicar"|data-a="estornar"/u);
});

test('leitor celular pula gôndolas e lados sem módulos e remove numerações fantasmas', async () => {
  const mod = { id: 'm2B1', largura: 140, prateleiras: [{ altura: 40, itens: [] }] };
  const r = await montaPlano({ 1: { A: [] }, 2: { A: [], B: [mod] } }, true);
  assert.match(r.html, /Gôndola 2 — Corredor fictício/u);
  assert.doesNotMatch(r.html, />Gôndola 1</u);
  assert.match(r.html, /lado B/u); assert.doesNotMatch(r.html, />lado A</u);
  assert.match(r.html, /Módulo 1 de 1/u);
  assert.match(r.html, /Como ler o módulo/u);
});

test('planograma de desktop orienta quando não há gôndola e mantém suspensão', async () => {
  const r = await montaPlano({}, false);
  assert.match(r.palco, /Nenhuma gôndola com módulos no plano/u);
  assert.match(r.html, /Aplicação e estorno suspensos/u);
  assert.doesNotMatch(r.html, /data-a="aplicar"|data-a="estornar"/u);
});


test('endereçamento local após PUT conserva regra universal e padrões de legado', () => {
  const cfg = {
    1: { tipo: 'gondola', lados: 'AB', modulos: 10, porLado: { A: 10, B: 2 }, pontas: 'PEPD' },
    6: { tipo: 'area', pallets: [{ id: 7 }] },
    10: { tipo: 'gondola', lados: 'B', modulos: 1, pontas: 'FC' },
  };
  const novo = G.enderecamento(cfg, true);
  assert.deepEqual(novo.areas, [6]); assert.deepEqual(novo.pontas, [1]);
  assert.deepEqual(novo.estrutura[1], { lados: 'AB', modulos: 10, porLado: { A: 10, B: 2 } });
  const antigo = G.enderecamento(cfg, false);
  assert.deepEqual(antigo.areas, [19, 6]); assert.deepEqual(antigo.pontas, [9, 1]);
  const semCfg = G.enderecamento({}, true);
  assert.deepEqual(semCfg, { areas: [], pontas: [], estrutura: {} });
});
