'use strict';
// SF-048 T3: depois de um 401 (PIN trocado, pessoa desativada, sessão vencida), a abertura sem rede não volta com aquela pessoa.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');

const fonte = f => fs.readFileSync(path.join(__dirname, '../public', f), 'utf8');
const comum = fonte('common.js'), painel = fonte('dashboard.js');
const corta = (src, ini, fim) => { const i = src.indexOf(ini), f = src.indexOf(fim, i); assert.ok(i >= 0 && f > i, ini); return src.slice(i, f); };
// código real: armazenamento + api() do common.js e a abertura do painel
const CODIGO = corta(comum, 'function lsGet(', '// ---------- ícones') + '\n' + corta(painel, '(async () => {\n  for (const [id, ic]', "\nsetInterval(() => { if (!document.hidden");

const EU = { loja: 'norte', nome_loja: 'Loja Fictícia', login: true, usuario: { nome: 'ANA FICTICIA', papel: 'operador' }, operadores: [] };
const LOCAIS = { fila: [{ id: 'f1' }], confFila: [{ id: 'c1', autorFila: 'ANA FICTICIA' }], confRondas: [{ id: 'r1' }], confPendCad: [{ id: 'p1' }], turno: { criado: 't' }, conferencias: [{ id: 'L1' }], catV: 'v1', 'kv:catalogo': [{ ean: '1' }] };

// qualquer elemento da tela: aceita tudo e não faz nada
const elemento = () => new Proxy(function () {}, {
  get: (t, k) => (k in t ? t[k] : k === 'then' ? undefined : k === Symbol.toPrimitive ? () => '' : (t[k] = elemento())),
  set: (t, k, v) => { t[k] = v; return true; },
  apply: () => elemento(),
});
const resposta = (status, corpo) => async () => ({ ok: status < 300, status, headers: { get: () => null }, json: async () => { if (typeof corpo === 'string') throw new SyntaxError('não é JSON'); return corpo; } });
const semRede = async () => { throw new TypeError('Failed to fetch'); };

async function abre(ls, fetch, app = true) {
  const location = { reload() { this.recarregou = true; }, replace(p) { this.href = p; }, pathname: '/', hash: '#/coletor', search: '', href: '/', protocol: 'http:' };
  const window = { addEventListener() {}, ...(app ? { SFApp: { pagina: p => p, saiu() {} } } : {}) };
  const S = {};
  vm.runInNewContext(CODIGO, { navigator: { onLine: true }, innerHeight: 740, innerWidth: 360, Event: class { constructor(t) { this.type = t; } },
    window, SFApp: window.SFApp, location, S, fetch, AbortController, encodeURIComponent,
    setTimeout: (ok, ms) => ms >= 15000 ? 0 : setImmediate(ok), clearTimeout() {},
    localStorage: { getItem: k => (ls.has(k) ? ls.get(k) : null), setItem: (k, v) => ls.set(k, String(v)), removeItem: k => ls.delete(k) },
    document: { documentElement: { dataset: {}, classList: elemento() }, addEventListener() {}, dispatchEvent() {} },
    $: () => elemento(), $$: () => [], view: {}, ico: () => '', html: elemento(), toast() {}, aplicaDens() {}, alternaMais() {}, fechaMais() {}, rota() {}, aquece() {}, setAreas() {},
    carregaResumo: async () => {}, Fila: { inicia() { S.fila = true; }, atualiza() {} }, Conferencias: { sincronizar() { S.sincronizou = true; } }, history: {},
  });
  for (let i = 0; i < 50; i++) await new Promise(setImmediate);
  return { S, location };
}
const aparelho = () => new Map(Object.entries({ eu: EU, ...LOCAIS }).map(([k, v]) => [k, JSON.stringify(v)]));
const eu = ls => JSON.parse(ls.get('eu'));
const intactos = ls => { for (const [k, v] of Object.entries(LOCAIS)) assert.deepEqual(JSON.parse(ls.get(k)), v, k); };
const RECUSA = resposta(401, { erro: 'Faça login', login: true });

test('401 em /api/eu marca encerrada, leva ao login e a abertura sem rede não entra mais', async () => {
  const ls = aparelho();
  const a = await abre(ls, RECUSA);
  assert.equal(a.location.href, '/login?volta=' + encodeURIComponent('/#/coletor'));
  assert.deepEqual(eu(ls), { loja: 'norte', encerrada: true });
  intactos(ls);

  const b = await abre(ls, semRede);
  assert.equal(b.location.href, '/login');
  assert.ok(!b.S.identificado);
  intactos(ls);
});

test('novo login (/api/eu aceito) limpa a marca e volta a abrir sem rede', async () => {
  const ls = aparelho();
  await abre(ls, RECUSA);
  await abre(ls, resposta(200, EU));
  assert.deepEqual(eu(ls), EU);
  assert.equal((await abre(ls, semRede)).S.op, 'ANA FICTICIA');
});

for (const [nome, fetch] of [
  ['falha de rede', semRede],
  ['erro 500', resposta(500, { erro: 'erro interno' })],
  ['erro 503', resposta(503, '<html>fora do ar</html>')],
  ['403 de loja diferente', resposta(403, { erro: 'Loja diferente.' })],
  ['200 ilegível', resposta(200, '<html>portal</html>')],
  ['401 ilegível', resposta(401, '<html>portal</html>')],
]) test(nome + ' não conta como encerramento', async () => {
  const ls = aparelho();
  await abre(ls, fetch);
  assert.deepEqual(eu(ls), EU);
  intactos(ls);
});

test('401 sem identificação guardada não cria vínculo de loja', async () => {
  const ls = new Map();
  const a = await abre(ls, RECUSA, false);
  assert.match(a.location.href, /^\/login\?volta=/);
  assert.equal(ls.has('eu'), false);
});

function instalado() {
  const ls = aparelho();
  ls.set('sf:loja', EU.loja);
  ls.set('sf:sessao', 'teste');
  return ls;
}
test('SF-054: abre antes da rede e só inicia as filas com a mesma identidade', async () => {
  let solta;
  const espera = new Promise(ok => { solta = ok; });
  const { S } = await abre(instalado(), async () => { await espera; return resposta(200, EU)(); });
  assert.equal(S.op, EU.usuario.nome);
  assert.ok(!S.fila && !S.sincronizou);
  solta();
  assert.equal(await S.confirmando, true);
  assert.ok(S.fila && S.sincronizou);
});
for (const [caso, servidor, destino] of [
  ['mudou papel', resposta(200, { ...EU, usuario: { ...EU.usuario, papel: 'admin' } }), 'reload'],
  ['mudou pessoa', resposta(200, { ...EU, usuario: { ...EU.usuario, nome: 'BIA' } }), 'reload'],
  ['mudou loja', resposta(200, { ...EU, loja: 'sul' }), '/conectar'],
  ['recusa', RECUSA, '/login'],
  ['sem rede', semRede, '/'],
]) test('SF-054: não envia pendências quando ' + caso, async () => {
  const ls = instalado(), { S, location } = await abre(ls, servidor);
  assert.ok(!S.fila && !S.sincronizou);
  if (destino === 'reload') assert.ok(location.recarregou);
  else assert.equal(location.href.split('?')[0].replace('.html',''), destino);
  if (caso === 'recusa') assert.ok(eu(ls).encerrada);
  if (caso === 'sem rede') assert.equal(S.op, EU.usuario.nome);
  intactos(ls);
});
