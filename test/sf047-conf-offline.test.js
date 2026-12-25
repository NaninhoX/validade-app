'use strict';
// SF-047 E: conferência criada sem rede. Ao subir ela ganha número do servidor; nada do que esperava a pessoa pode sumir.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');
for (const k of ['DATABASE_URL', 'POSTGRES_URL', 'VERCEL', 'SESSION_SECRET', 'STOCKFLOW_LOJA', 'ADMIN_INICIAL', 'REQUIRE_LOGIN', 'DEMO', 'DEMO_INICIAL']) delete process.env[k];
process.env.PGLITE_DIR = 'memory://';
const CF = require('../lib/conferencias'), S0 = require('../lib/service');
const { obter } = require('../lib/db');
let db;
test.before(async () => { db = await obter(); });
test.after(() => db.close());
test.beforeEach(() => db.run('TRUNCATE produtos, lotes, eventos, config, conferencias, conferencia_itens, conferencia_ops RESTART IDENTITY'));
const EAN = '7891000000017', NOVO = '7891000000024';

function aparelho(dados = {}) {
  const S = { login: true, op: 'ANA', identificado: true, loja: '' }, nav = { onLine: true }, avisos = [];
  const api = async (url, o = {}) => {
    if (!nav.onLine) throw Object.assign(new Error('sem rede'), { rede: true });
    let m;
    try {
      if (url === '/api/conferencias') return await CF.abrir(db, o.body);
      if ((m = /^\/api\/conferencias\/(\d+)\/itens$/.exec(url))) return await CF.adicionarItem(db, m[1], o.body, 'ANA');
      if ((m = /^\/api\/conferencias\/(\d+)\/fechar$/.exec(url))) return await CF.fechar(db, m[1], o.body.ts);
      if ((m = /^\/api\/conferencias\/(\d+)$/.exec(url)) && o.method === 'PUT') return await CF.atualizar(db, m[1], o.body);
      throw Object.assign(new Error('rota não encontrada: ' + url), { status: 404 });
    } catch (e) { e.dados = { ...e.dados, erro: e.message }; throw e; }
  };
  const no = () => ({ textContent: '', classList: { toggle() {} }, append() {}, addEventListener() {} });
  const ctx = { api, S, navigator: nav, agoraLoja: Date.now, agoraLojaISO: () => new Date().toISOString(), uuid: () => crypto.randomUUID(), window: { addEventListener() {} }, document: { createElement: no },
    setInterval() {}, setTimeout() {}, toast: t => avisos.push(t), location: { hash: '' }, $: () => null, parseEndereco: () => ({ valido: true }),
    lsGet: (k, d) => structuredClone(dados[k] ?? d), lsSet: (k, v) => { dados[k] = structuredClone(v); },
    localStorage: { setItem: (k, v) => { dados[k] = JSON.parse(v); }, removeItem: k => { delete dados[k]; } }, Fila: { adiavel: e => !e.status || e.status === 401 || e.status >= 500, atualiza() {} } };
  const src = fs.readFileSync(path.join(__dirname, '../public/conferencias.js'), 'utf8').replace('return { burst, lista,', 'return { ligarEndereco, pendDe, recusadasDe, temPend, burst, lista,');
  const C = vm.runInNewContext(src + '\nConferencias', ctx);
  const op = (metodo, url, body, x = {}) => ({ conf: 'Labc', metodo, url, body: { operador: 'ANA', ...body }, filaId: crypto.randomUUID(), autorFila: 'ANA', ...x });
  return { C, dados, nav, avisos, no,
    cria: tipo => op('POST', '/api/conferencias', { tipo, client_id: 'c1' }, { criar: true }),
    le: (id, body) => op('POST', '/api/conferencias/Labc/itens', { client_id: id, qtd: 1, ...body }),
    fecha: x => op('POST', '/api/conferencias/Labc/fechar', { ts: new Date().toISOString() }, x) };
}
const produto = () => S0.upsertProduto(db, { ean: EAN, nome: 'Sabonete fictício', operador: 'ANA' });
const aberta = async id => (await CF.obter(db, id)).aberta;

test('leitura sem cadastro, a decidir ou recusada continua à vista depois que a conferência ganha número', async () => {
  await produto();
  const a = aparelho();
  a.dados.confFila = [a.cria('VALIDADE'), a.le('r1', { ean: NOVO, lote: 'L1', validade: '2030-10-10' }), a.le('r2', { ean: EAN, lote: 'L2', validade: '2030-10-10' }), a.le('r3', { ean: EAN, lote: 'L3', validade: 'xx' })];
  await a.C.sincronizar();
  const sid = a.dados.confMapa.Labc;
  assert.deepEqual(a.dados.confFila, []);
  assert.deepEqual([...a.C.pendDe(sid)].map(o => o.body.client_id), ['r1', 'r2']);
  assert.deepEqual([...a.C.recusadasDe(sid)].map(x => x.o.body.client_id), ['r3']);
  assert.equal(a.C.pendDe('Labc').length, 2);
});

test('leituras que já estavam escondidas em aparelho com versão anterior reaparecem', async () => {
  const a = aparelho();
  Object.assign(a.dados, { confMapa: { Labc: 7 }, confPendCad: [a.le('velha', { ean: NOVO })], confFila: [a.le('na-fila', { ean: NOVO })] });
  assert.equal(a.C.pendDe(7).length, 1); assert.equal(a.C.pendDe(8).length, 0);
  assert.equal(a.C.temPend(7), true);
});

test('fechar sem rede não encerra a conferência se surgir leitura que a pessoa não viu', async () => {
  await produto();
  const a = aparelho(), ts = new Date().toISOString();
  a.dados['confCache:Labc'] = { c: { id: 'Labc', aberta: false, fechada_em: ts }, rows: [], nomes: {} };
  a.dados.confIndex = [{ id: 'Labc', aberta: false, fechada_em: ts }];
  a.dados.confFila = [a.cria('CONTAGEM'), a.le('r1', { ean: EAN }), a.le('r2', { ean: NOVO }), a.fecha()];
  await a.C.sincronizar();
  const sid = a.dados.confMapa.Labc;
  assert.equal(await aberta(sid), true); assert.deepEqual(a.dados.confFila, []);
  assert.equal(a.C.pendDe(sid).length, 1);
  assert.equal(a.dados['confCache:Labc'].c.aberta, true); assert.equal(a.dados.confIndex[0].aberta, true);
  assert.ok(a.avisos.some(t => /continua aberta/.test(t)));
});

test('fechar segue quando não há pendência, ou quando a pessoa já decidiu fechar mesmo assim', async () => {
  await produto();
  const a = aparelho();
  a.dados.confFila = [a.cria('CONTAGEM'), a.le('r1', { ean: EAN }), a.fecha()];
  await a.C.sincronizar(); assert.equal(await aberta(a.dados.confMapa.Labc), false);
  const b = aparelho();
  b.dados.confFila = [{ ...b.cria('CONTAGEM'), body: { tipo: 'CONTAGEM', client_id: 'c2', operador: 'ANA' } }, b.le('s1', { ean: EAN }), b.le('s2', { ean: NOVO }), b.fecha({ cientes: ['s2'] })];
  await b.C.sincronizar(); assert.equal(await aberta(b.dados.confMapa.Labc), false);
});

test('endereço mudado antes de subir vai para a fila, fica no rascunho e chega ao servidor em ordem', async () => {
  const a = aparelho(), c = { id: 'Labc', tipo: 'CONTAGEM', aberta: true, endereco: null };
  a.dados.confFila = [a.cria('CONTAGEM')]; a.dados['confCache:Labc'] = { c, rows: [], nomes: {} };
  a.nav.onLine = false;
  const eventos = {}, aviso = a.no();
  const en = { value: '', isConnected: true, focus() {}, addEventListener: (e, f) => { eventos[e] = f; }, setAttribute() {}, removeAttribute() {} };
  a.C.ligarEndereco(en, aviso, c);
  for (const v of ['1-A-1', '1-A-2']) { en.value = v; await eventos.change(); }
  assert.equal(c.endereco, '1-A-2'); assert.equal(a.dados['confCache:Labc'].c.endereco, '1-A-2');
  assert.match(aviso.textContent, /neste aparelho/);
  a.nav.onLine = true; await a.C.sincronizar();
  assert.deepEqual(a.dados.confFila, []); assert.deepEqual(a.dados.confRecusadas ?? [], []);
  assert.equal((await CF.obter(db, a.dados.confMapa.Labc)).endereco, '1-A-2');
});
