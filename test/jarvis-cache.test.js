'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const V = Number(/^const VERSAO = (\d+);/m.exec(require('node:fs').readFileSync(require('node:path').join(__dirname, '../public/sw.js'), 'utf8'))[1]);   // geração atual da casca
const publica = path.resolve(__dirname, '../public');
const codigo = fs.readFileSync(path.join(publica, 'sw.js'), 'utf8');
const origem = 'https://loja-ficticia.example';
const txt = x => new Response(x, { headers: { 'Content-Type': 'text/plain' } });
const rota = r => new URL(r.url || r, origem).pathname;

function worker({ antigas = {}, rede = async () => { throw new Error('Sem rede (simulada)'); } } = {}) {
  const escutas = new Map(), dados = new Map(Object.entries(antigas).map(([chave, corpo]) =>
    [chave, new Map(Object.entries(corpo).map(([p, t]) => [p, txt(t)]))]));
  const instalados = [], apagados = [], requisicoes = [];
  let forcou = 0, assumiu = 0;
  const get = chave => {
    if (!dados.has(chave)) dados.set(chave, new Map());
    const itens = dados.get(chave);
    return { addAll: async reqs => {
      for (const r of reqs) {
        instalados.push([chave, rota(r), r.cache]);
        itens.set(rota(r), txt(`v${V}:` + rota(r)));
      }
    }, match: async r => itens.get(rota(r))?.clone(),
    put: async (r, x) => { itens.set(rota(r), x); } };
  };
  const self = {
    addEventListener: (tipo, ouvir) => escutas.set(tipo, ouvir),
    skipWaiting: () => { forcou++; },
    clients: { claim: async () => { assumiu++; } },
  };
  vm.runInNewContext(codigo, {
    self, URL, location: { origin: origem },
    Request: class extends Request { constructor(u, opts) { super(new URL(u, origem), opts); } },
    fetch: async req => { requisicoes.push(req); return rede(req); },
    caches: {
      open: async k => get(k),
      keys: async () => [...dados.keys()],
      delete: async k => { apagados.push(k); return dados.delete(k); },
      match: () => { throw Error('Não misture gerações de Cache Storage'); },
    },
    get indexedDB() { throw Error('Não toque na fila ou no catálogo IndexedDB'); },
    get localStorage() { throw Error('Não toque em histórico ou sessão'); },
  });
  const ciclo = tipo => {
    let tarefa;
    escutas.get(tipo)({ waitUntil: p => { tarefa = p; } });
    return tarefa;
  };
  const le = (url, opts = {}) => {
    let resposta;
    escutas.get('fetch')({
      request: { url: new URL(url, origem).href, method: 'GET', mode: 'same-origin', ...opts },
      respondWith: p => { resposta = p; },
    });
    return resposta;
  };
  return { ciclo, le, dados, instalados, apagados, requisicoes,
    ativacoes: () => ({ forcou, assumiu }) };
}

test('a casca atual revalida e inclui todos os scripts, estilos e ícones da página atual', async () => {
  const w = worker();
  await w.ciclo('install');
  assert.deepEqual(w.ativacoes(), { forcou: 0, assumiu: 0 });
  const caminhos = new Set(w.instalados.map(([, p]) => p));
  const html = fs.readFileSync(path.join(publica, 'index.html'), 'utf8');
  const arquivosHtml = [...html.matchAll(/<script[^>]+src="([^"]+)"|<link[^>]+href="([^"]+)"/g)]
    .map(m => '/' + (m[1] || m[2]).replace(/^\//, ''));
  const manifest = JSON.parse(fs.readFileSync(path.join(publica, 'manifest.webmanifest'), 'utf8'));
  const icones = manifest.icons.map(x => '/' + x.src);
  for (const p of ['/', ...arquivosHtml, ...icones, '/coletor', '/redirect.js'])
    assert.ok(caminhos.has(p), 'Falta na casca: ' + p);
  for (const [k, p, cache] of w.instalados) {
    assert.equal(k, `validade-v${V}`);
    assert.equal(cache, 'reload');
    const arq = p === '/' ? 'index.html' : p === '/coletor' ? 'coletor.html' : p.slice(1);
    assert.ok(fs.existsSync(path.join(publica, arq)), 'Arquivo da casca não existe: ' + p);
  }
  assert.ok(!caminhos.has('/login'));
  assert.ok(!caminhos.has('/login.js'));
});

test('ativação só limpa cascas anteriores do StockFlow, sem tocar na fila', async () => {
  const w = worker({ antigas: { 'validade-v72': {}, 'validade-v74': {}, [`validade-v${V + 1}`]: {}, outroApp: {}, 'validade-dados': {} } });
  await w.ciclo('install');
  assert.equal(w.apagados.length, 0, 'fechar ou atualizar a aba antiga precede a ativação');
  await w.ciclo('activate');
  assert.deepEqual(w.apagados, ['validade-v72', 'validade-v74']);
  assert.deepEqual([...w.dados.keys()], [`validade-v${V + 1}`, 'outroApp', 'validade-dados', `validade-v${V}`]);
  assert.deepEqual(w.ativacoes(), { forcou: 0, assumiu: 1 });
});

test('offline serve a casca desta geração e nunca intercepta login, API, fila ou outras origens', async () => {
  const w = worker({ antigas: { 'validade-v74': { '/dashboard.js': 'antigo' }, outroApp: {} } });
  await w.ciclo('install');
  assert.equal(await (await w.le('/dashboard.js?v=teste')).text(), `v${V}:/dashboard.js`);
  assert.equal(await (await w.le('/', { mode: 'navigate' })).text(), `v${V}:/`);
  assert.equal(await (await w.le('/coletor', { mode: 'navigate' })).text(), `v${V}:/coletor`);
  assert.equal(w.le('/api/eu'), undefined);
  assert.equal(w.le('/api/leituras', { method: 'POST' }), undefined);
  assert.equal(w.le('/api/export.xlsx'), undefined);
  assert.equal(w.le('/login', { mode: 'navigate' }), undefined);
  assert.equal(w.le('/dashboard.js', { method: 'POST' }), undefined);
  assert.equal(w.le('https://outro.example/common.js'), undefined);
  assert.equal(w.le('/area-privada', { mode: 'navigate' }), undefined);
  assert.equal(w.requisicoes.length, 0);
});

test('rotas de impressão são rede primeiro e só guardam HTML estático público', async () => {
  let online = true, privado = false;
  const w = worker({ rede: async () => {
    if (!online) throw Error('Sem rede');
    return new Response(privado ? 'privado' : 'estático', { headers: {
      'Cache-Control': privado ? 'max-age=0, private, no-store' : 'no-cache',
    } });
  } });
  await w.ciclo('install');
  assert.equal(await (await w.le('/briefing?dia=1', { mode: 'navigate' })).text(), 'estático');
  privado = true;
  assert.equal(await (await w.le('/briefing?dia=2', { mode: 'navigate' })).text(), 'privado');
  online = false;
  assert.equal(await (await w.le('/briefing?dia=3', { mode: 'navigate' })).text(), 'estático');
  assert.equal(await (await w.le('/conferencia', { mode: 'navigate' })).text(), `v${V}:/`);
});
