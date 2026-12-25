'use strict';
// SF-048 T9: dentro do app (window.SFApp) imprimir não faz nada e download por blob não salva.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const fonte = nome => fs.readFileSync(path.join(__dirname, '..', 'public', nome + '.js'), 'utf8');

const IMPRIMIR = 'Para imprimir, abra esta tela no computador da loja.';
const SALVAR = 'Para salvar o arquivo, abra esta tela no computador da loja.';

function no() {
  return {
    attrs: {}, dataset: {}, style: {}, value: '', textContent: '', innerHTML: '', disabled: false, files: [], acoes: {}, filhos: [],
    classList: { add() {}, toggle() {} },
    addEventListener(e, fn) { this.acoes[e] = fn; },
    setAttribute(k, v) { this.attrs[k] = v; },
    removeAttribute(k) { delete this.attrs[k]; },
    appendChild(f) { this.filhos.push(f); return f; },
    insertAdjacentHTML() {}, remove() {}, click() {},
  };
}

// globais mínimos; `app` liga o window.SFApp
function ambiente(app, extra = {}) {
  const caixa = new Map(), toasts = [], feito = { impressoes: 0, downloads: 0 };
  const $ = s => { if (!caixa.has(s)) caixa.set(s, no()); return caixa.get(s); };
  const body = no();
  const window = { print: () => { feito.impressoes++; }, addEventListener() {} };
  if (app) window.SFApp = {};
  const ctx = {
    $, $$: () => [], window, esc: String, brl: String, int: String, ico: () => '', nomeLoja: () => 'Loja Fictícia',
    toast: m => toasts.push(m), URLSearchParams, location: { search: '' }, history: { replaceState() {} },
    document: { body, querySelector: $, createElement: () => Object.assign(no(), { click() { feito.downloads++; } }), addEventListener() {} },
    Blob: class {}, URL: { createObjectURL: () => 'blob:x', revokeObjectURL() {} }, setTimeout: () => 0, clearTimeout() {},
    addEventListener() {}, uuid: () => 'x', ...extra,
  };
  return { ctx, $, toasts, feito, body };
}
const tick = () => new Promise(ok => setImmediate(ok));
const toque = el => { let impedido = false; el.acoes.click({ preventDefault() { impedido = true; } }); return impedido; };

const semanal = () => {
  const k = { atual: 1, delta: null };
  return { hoje: '2026-01-01', periodo: {}, comparacao: {}, kpis: { vencido_valor: k, vencido_lotes: k, valor_risco: k, rondas: k, divergencia: k },
    rondas: {}, marcas: { itens: [] }, gondolas: { itens: [] }, tendencia: [], historico: {}, pendentes: { total: 0 }, decisoes: [] };
};
const diario = () => ({ hoje: '2026-01-01', totais: {}, retirar: { itens: [] }, etiquetar: { itens: [] }, ronda: { enderecos: [] }, marcas: [] });
const rma = () => ({ de: '2026-01-01', ate: '2026-01-02', totais: {}, itens: [] });

for (const app of [true, false]) {
  const onde = app ? 'no app' : 'fora do app';

  for (const [nome, dados] of [['briefing', diario], ['briefing-semanal', semanal], ['rma', rma]]) {
    test(`${nome} ${onde}: imprimir`, async () => {
      const t = ambiente(app, { api: async () => dados() });
      vm.runInNewContext(fonte(nome), t.ctx); await tick();
      toque(t.$('#imprime'));
      assert.equal(t.feito.impressoes, app ? 0 : 1);
      assert.equal(t.$('#relAjuda').textContent === IMPRIMIR, app);
    });
  }

  test(`rma ${onde}: CSV`, async () => {
    const t = ambiente(app, { api: async () => rma() });
    vm.runInNewContext(fonte('rma'), t.ctx); await tick();
    assert.equal(toque(t.$('#csv')), app);
    assert.equal(t.$('#relAjuda').textContent === SALVAR, app);
  });

  test(`conferencia ${onde}: imprimir e CSV avisam num status dentro da barra, que não sai no papel`, async () => {
    const t = ambiente(app, { api: () => new Promise(() => {}), location: { search: '?id=1' } });
    vm.runInNewContext(fonte('conferencia'), t.ctx);
    const aviso = () => t.$('.barra').filhos;
    toque(t.$('#imprime'));
    assert.equal(t.feito.impressoes, app ? 0 : 1);
    if (app) assert.equal(aviso()[0].textContent, IMPRIMIR);
    assert.equal(t.$('#csv').acoes.click ? toque(t.$('#csv')) : false, app);
    assert.equal(t.$('#csv').href, '/api/conferencias/1.csv');
    if (!app) return assert.equal(aviso().length, 0);
    assert.equal(aviso().length, 1);                              // o mesmo elemento é reaproveitado
    assert.equal(aviso()[0].textContent, SALVAR);
    assert.equal(aviso()[0].attrs.role, 'status');
  });

  test(`estoque ${onde}: exportar seleção`, async () => {
    const lote = { id: 1, lote: 'A', qtd: 1, dias: 10, ean: '1' };
    const t = ambiente(app, { E: {}, preencheQuem() {}, confTxt: () => ({ cls: '', txt: '' }), CSS: { escape: String }, pill: () => '', brData: String, addr: () => '', colocadoTxt: () => '', quandoCurto: String, parseEndereco: () => ({}),
      api: async () => ({ itens: [{ ean: '1', nome: 'P', lotes: [lote] }], total: 1, total_lotes: 1, quem: [] }) });
    const tela = vm.runInNewContext(fonte('estoque') + '\nEstGrp', t.ctx);
    await tela.carrega(true);
    tela.liga();
    const barra = s => t.$('#selBar').acoes.click({ target: { closest: () => ({ dataset: { s } }) } });
    barra('todos'); barra('csv');
    assert.equal(t.feito.downloads, app ? 0 : 1);
    assert.deepEqual(t.toasts, [app ? SALVAR : '1 lote exportado']);
  });

  test(`planograma ${onde}: imprimir plano`, async () => {
    const PAGINAS = {};
    const t = ambiente(app, { PAGINAS, matchMedia: () => ({ matches: false, addEventListener() {} }), lsGet: (k, v) => v,
      api: async () => ({ plano: null, admin: false }) });
    vm.runInNewContext(fonte('planograma'), t.ctx);
    await PAGINAS.planograma(); PAGINAS.planograma.ligar();
    const b = { dataset: { a: 'imprimir' }, closest: () => null };
    await t.$('.pl').acoes.click({ target: { closest: s => (s === '[data-a]' ? b : null) } });
    assert.equal(t.feito.impressoes, app ? 0 : 1);
    assert.deepEqual(t.toasts, app ? [IMPRIMIR] : []);
    assert.equal(b.disabled, false);
  });

  test(`recibo ${onde}: imprimir`, () => {
    let secao;
    const t = ambiente(app, { Aprender: { secao: s => { secao = s; } } });
    let classe = 0;
    t.body.classList.add = () => { classe++; };
    vm.runInNewContext(fonte('ciclo/recibo'), t.ctx);
    const el = no(), filhos = { '.rec-corpo': no(), select: no(), '[data-imprimir]': no() };
    el.querySelector = s => filhos[s];
    secao.ligar(el);
    toque(filhos['[data-imprimir]']);
    assert.equal(t.feito.impressoes, app ? 0 : 1);
    assert.equal(classe, app ? 0 : 1);
    assert.deepEqual(t.toasts, app ? [IMPRIMIR] : []);
  });

  test(`rede ${onde}: baixar arquivo`, async () => {
    let secao;
    const t = ambiente(app, { Aprender: { secao: s => { secao = s; } }, api: async () => ({ regras: [] }) });
    vm.runInNewContext(fonte('ciclo/rede'), t.ctx);
    const baixar = no(), previa = Object.assign(no(), { querySelector: () => baixar }), ver = no();
    secao.ligar({ querySelector: s => ({ '[data-rede-ver]': ver, '[data-rede-previa]': previa })[s] || null });
    await ver.acoes.click();
    toque(baixar);
    assert.equal(t.feito.downloads, app ? 0 : 1);
    assert.deepEqual(t.toasts, app ? [SALVAR] : []);
  });
}
