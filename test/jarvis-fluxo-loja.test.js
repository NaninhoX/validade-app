'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const fonte = nome => fs.readFileSync(path.join(__dirname, '..', 'public', nome + '.js'), 'utf8');
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

function modal(faixas, cache = null) {
  const elementos = new Map(), handlers = new Map();
  const elemento = nome => {
    if (!elementos.has(nome)) elementos.set(nome, {
      value: '', focus() {}, addEventListener: (e, fn) => handlers.set(nome + ':' + e, fn),
    });
    return elementos.get(nome);
  };
  const dlg = {
    attrs: {}, innerHTML: '', setAttribute(k, v) { this.attrs[k] = v; },
    showModal() {}, close() {}, remove() {}, addEventListener(e, fn) { handlers.set('dlg:' + e, fn); },
  };
  const ctx = {
    S: { cfg: faixas ? { faixas } : null }, lsGet: () => cache, $: elemento, $$: () => [],
    document: { body: { appendChild() {} }, createElement: () => dlg },
    navigator: { onLine: false }, Catalogo: { porFinal: () => [] },
    esc, brData: String, setTimeout, clearTimeout, toast() {},
  };
  const cad = vm.runInNewContext(fonte('cadastro') + '\nCadProduto', ctx);
  return { cad, dlg, handlers };
}

test('novo cadastro explica categoria e sugere as regras sem depender de API', async () => {
  const { cad, dlg, handlers } = modal([
    { categorias: [{ nome: '  Higiene  ' }, { nome: 'Ração úmida' }] },
    { categorias: [{ nome: 'hIGIÊNE' }, { nome: 'Brinquedos & jogos' }] },
  ]);
  const r = cad.abre({ ean: '7891000000017' });
  assert.match(dlg.innerHTML, /aria-describedby="cadCategoriaDica"/);
  assert.match(dlg.innerHTML, /categoria do produto para aplicar as regras de desconto/);
  assert.match(dlg.innerHTML, /list="cadCategorias"/);
  assert.match(dlg.innerHTML, /<datalist id="cadCategorias"><option value="Brinquedos &amp; jogos"><\/option><option value="Higiene"><\/option><option value="Ração úmida"><\/option><\/datalist>/);
  assert.equal(dlg.attrs['aria-labelledby'], 'cadTitulo');
  handlers.get('#cadNao:click')();
  assert.equal(await r, null);

  const comCache = modal(null, { faixas: [{ categorias: [{ nome: 'Higiene' }] }] });
  const doCache = comCache.cad.abre({ ean: '7891000000017' });
  assert.match(comCache.dlg.innerHTML, /<option value="Higiene"><\/option>/);
  comCache.handlers.get('#cadNao:click')();
  await doCache;

  const semRegra = modal([]);
  const p = semRegra.cad.abre({ ean: '7891000000017' });
  assert.doesNotMatch(semRegra.dlg.innerHTML, /<datalist/);
  assert.match(semRegra.dlg.innerHTML, /deixar vazio e preencher depois/);
  semRegra.handlers.get('#cadNao:click')();
  await p;
});

test('decisão de lote explica o efeito no saldo e começa na opção segura', async () => {
  const { cad, dlg, handlers } = modal([]);
  const r = cad.decide({ nome: 'Sabonete fictício', dados: {
    pergunta: 'lote_diferente', lote: 'X', validade: '2030-01-01', total: 3, endereco: '1-A-1',
    candidatos: [{ id: 1, lote: 'Y', validade: '2030-01-01', qtd: 2, endereco: '1-A-1' }],
  } });
  assert.match(dlg.innerHTML, /saldo anterior será substituído/);
  assert.match(dlg.innerHTML, /deixe a leitura pendente/);
  assert.match(dlg.innerHTML, /id="cadNao" autofocus>Agora não/);
  assert.equal(dlg.attrs['aria-describedby'], 'cadLoteDica');
  handlers.get('#cadNao:click')();
  assert.equal(await r, null);
});

function endereco(api, config=null) {
  const nav = { onLine: true };
  const S = { op: 'LIA TESTE', loja: 'ficticia', cfg: config };
  const ctx = {
    api, S, navigator: nav,
    window: { addEventListener() {} }, setInterval() {}, setTimeout() {},
    parseEndereco: s => {
      const m = /^(\d+)-([AB])-(\d+)$/.exec(s);
      return m ? { valido: +m[3] <= 10, gondola: +m[1], lado: m[2], nivel: +m[3] } : { valido: false };
    },
  };
  const src = fonte('conferencias').replace('return { burst, lista,', 'return { ligarEndereco, problemaEndereco, burst, lista,');
  const c = vm.runInNewContext(src + '\nConferencias', ctx);
  const novaTela = id => {
    const eventos = {}, attrs = new Map(), classes = new Set();
    const en = {
      value: '', isConnected: true,
      addEventListener: (e, fn) => eventos[e] = fn,
      setAttribute: (k, v) => attrs.set(k, v), removeAttribute: k => attrs.delete(k),
    };
    const aviso = { textContent: '', classList: { toggle: (k, v) => v ? classes.add(k) : classes.delete(k) } };
    c.ligarEndereco(en, aviso, { id });
    return { eventos, en, aviso, attrs, classes };
  };
  return { nav, S, ...novaTela(1), novaTela, problemaEndereco: c.problemaEndereco };
}

test('endereço informa sintaxe inválida, confirmação ou falha sem descartar a leitura', async () => {
  const reqs = [];
  const { nav, eventos, en, aviso, attrs } = endereco(async (...args) => {
    reqs.push(args);
    if (!nav.onLine) throw { rede: true };
    if (en.value === '1-A-2') throw new Error('Sessão já finalizada');
  });
  en.value = 'inválido';
  eventos.input();
  assert.equal(attrs.get('aria-invalid'), 'true');
  await eventos.change();
  assert.equal(reqs.length, 0);
  en.value = '1-A-10';
  eventos.input();
  assert.equal(attrs.has('aria-invalid'), false);
  await eventos.change();
  assert.equal(reqs[0][1].body.endereco, '1-A-10');
  assert.equal(reqs[0][1].body.operador, 'LIA TESTE');
  assert.match(aviso.textContent, /atualizado/);
  en.value = '1-A-2';
  await eventos.change();
  assert.match(aviso.textContent, /não confirmado: Sessão já finalizada/);
  assert.equal(en.value, '1-A-2');
  nav.onLine = false;
  en.value = '1-A-1';
  await eventos.change();
  assert.match(aviso.textContent, /acompanha a próxima leitura/);
  assert.match(aviso.textContent, /ainda não foi atualizada/);
  assert.equal(en.value, '1-A-1');
});

test('PUTs da mesma sessão são serializados e somente o destino mais recente pendente é enviado', async () => {
  const pedidos = [], saldo = {};
  const t = endereco((url, { body }) => new Promise((resolve, reject) => pedidos.push({
    url, body, resolve: () => { saldo[url] = body.endereco; resolve(); }, reject,
  })));
  function mudar(tela, v) {
    tela.en.value = v; tela.eventos.input(); return tela.eventos.change();
  }
  const primeira = mudar(t, '1-A-1');
  const descartada = mudar(t, '1-A-2');
  // Sai e volta à mesma conferência enquanto o primeiro PUT ainda está em voo.
  t.en.isConnected = false;
  const nova = t.novaTela(1);
  const ultima = mudar(nova, '1-A-10');
  assert.equal(pedidos.length, 1); await descartada;
  pedidos[0].resolve(); await primeira;
  assert.equal(pedidos.length, 2); assert.equal(pedidos[1].body.endereco, '1-A-10');
  pedidos[1].resolve(); await ultima;
  assert.equal(saldo['/api/conferencias/1'], '1-A-10');
  assert.match(nova.aviso.textContent, /atualizado/);
});

test('PUT de outra conferência é independente; erro anterior não derruba o endereço novo', async () => {
  const pedidos = [];
  const t = endereco((url, {body}) => new Promise((ok, erro) => pedidos.push({url, body, ok, erro})));
  const outra = t.novaTela(2);
  t.en.value = '1-A-1'; const a = t.eventos.change();
  t.en.value = '1-A-2'; const b = t.eventos.change();
  outra.en.value = '1-A-10'; const c = outra.eventos.change();
  assert.deepEqual(pedidos.map(p => p.url), ['/api/conferencias/1', '/api/conferencias/2']);
  pedidos[1].ok(); await c;
  pedidos[0].erro(new Error('falha na primeira alteração')); await a;
  assert.equal(pedidos.length, 3); assert.equal(pedidos[2].body.endereco, '1-A-2');
  pedidos[2].ok(); await b;
  assert.match(t.aviso.textContent, /atualizado/);
  assert.match(outra.aviso.textContent, /atualizado/);
});

test('mudança de operador impede envio pendente com a nova sessão', async () => {
  const pedidos = [];
  const t = endereco((url, {body}) => new Promise(ok => pedidos.push({url, body, ok})));
  t.en.value = '1-A-1'; const a = t.eventos.change();
  t.en.value = '1-A-2'; const b = t.eventos.change();
  t.S.op = 'NOA TESTE';
  pedidos[0].ok(); await a; await b;
  assert.equal(pedidos.length, 1);
  assert.match(t.aviso.textContent, /A sessão mudou/);
});

test('aviso recente de código inválido não é substituído pela confirmação em voo', async () => {
  const resolvers = [];
  const { eventos, en, aviso } = endereco(() => new Promise(ok => resolvers.push(ok)));
  en.value = '1-A-1'; const a = eventos.change();
  en.value = 'inválido'; eventos.input();
  resolvers[0](); await a;
  assert.match(aviso.textContent, /Código inválido/);
});

test('cache universal verifica lado e módulo; legado e ausência de cache preservam sintaxe antiga', () => {
  const t = endereco(async()=>{}, { universal:true, estrutura: {1:{ lados:'A', modulos:2, porLado:{ A:10 } }}, areas: [] });
  assert.equal(t.problemaEndereco('1-A-10'), '');
  assert.match(t.problemaEndereco('1-B-1'), /mapa/);
  assert.match(t.problemaEndereco('2-A-1'), /mapa/);
  assert.equal(t.problemaEndereco(''), '');
  t.S.cfg = null;
  assert.equal(t.problemaEndereco('2-A-1'), '');
  t.S.cfg = { universal:false, estrutura:{} };
  assert.equal(t.problemaEndereco('2-A-1'), '');
});
