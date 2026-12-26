'use strict';
// SF-055: corrigir o lote de uma linha da conferência de Validade não pode deixar as mesmas unidades em dois lotes.
// A regra é a mesma da leitura: se o app já tinha o produto ali com outro lote, quem confere diz se é o mesmo lote corrigido ou um lote novo.
const test = require('node:test');
const assert = require('node:assert/strict');
for (const v of ['DATABASE_URL', 'POSTGRES_URL', 'VERCEL', 'STOCKFLOW_LOJA', 'SESSION_SECRET', 'REQUIRE_LOGIN']) delete process.env[v];
const { open } = require('../lib/db'), S = require('../lib/service'), C = require('../lib/conferencias');
const EAN = '7891000000017', V = '2030-10-10', V2 = '2031-01-15';

async function loja(t, qtd = 10) {
  const db = await open({ url: '', dir: 'memory://' }); t.after(() => db.close());
  if (qtd) await S.leitura(db, { tipo: 'RECEBIMENTO', ean: EAN, nome: 'FICTÍCIO', lote: 'L1', validade: V, endereco: '1-A-1', qtd, operador: 'ANA' });
  const c = await C.abrir(db, { tipo: 'VALIDADE', operador: 'ANA' });
  const saldos = async () => Object.fromEntries((await db.all('SELECT lote, qtd FROM lotes ORDER BY id')).map(l => [l.lote, Number(l.qtd)]));
  return { db, c, saldos, bipa: (d = {}) => C.adicionarItem(db, c.id, { ean: EAN, nome: 'FICTÍCIO', lote: 'L1', validade: V, endereco: '1-A-1', qtd: 10, client_id: 'i1', ...d }, 'ANA'),
    edita: d => C.editarItem(db, c.id, 'i1', d, 'ANA') };
}

test('trocar o lote de unidades que o app já tinha: pergunta e não muda nada até responder', async t => {
  const { db, c, saldos, bipa, edita } = await loja(t); await bipa();
  await assert.rejects(edita({ lote: 'L2' }), e => {
    assert.equal(e.status, 409); assert.equal(e.dados.pergunta, 'lote_diferente');
    assert.deepEqual(e.dados.candidatos.map(x => [x.lote, x.qtd]), [['L1', 10]]); assert.equal(e.dados.total, 10); return true;
  });
  assert.deepEqual(await saldos(), { L1: 10 });
  assert.equal((await C.detalhe(db, c.id)).itens[0].lote, 'L1');
});

test('mesmo lote com o dado corrigido: o saldo muda de lote, sem dobrar, e apagar a conferência devolve tudo', async t => {
  const { db, c, saldos, bipa, edita } = await loja(t); await bipa();
  const de = Number((await db.get("SELECT id FROM lotes WHERE lote='L1'")).id);
  await edita({ lote: 'L2', modo: 'corrigir', lote_id: de });
  assert.deepEqual(await saldos(), { L1: 0, L2: 10 });
  assert.deepEqual((await C.detalhe(db, c.id)).itens.map(i => [i.lote, i.qtd]), [['L2', 10]]);
  await edita({ qtd: 9 }); assert.deepEqual(await saldos(), { L1: 0, L2: 9 }, 'mudar só a quantidade não pergunta de novo');
  await C.apagar(db, c.id, { autor: 'ANA' }); assert.deepEqual(await saldos(), { L1: 10, L2: 0 });
});

test('lote novo de verdade: os dois ficam, porque a pessoa disse que são dois', async t => {
  const { saldos, bipa, edita } = await loja(t); await bipa();
  await edita({ lote: 'L2', modo: 'novo' }); assert.deepEqual(await saldos(), { L1: 10, L2: 10 });
});

test('corrigir só a validade segue a mesma regra', async t => {
  const { db, bipa, edita } = await loja(t); await bipa();
  await assert.rejects(edita({ validade: V2 }), e => e.dados?.pergunta === 'lote_diferente');
  await edita({ validade: V2, modo: 'corrigir', lote_id: Number((await db.get('SELECT id FROM lotes')).id) });
  assert.deepEqual((await db.all('SELECT validade, qtd FROM lotes ORDER BY id')).map(l => [l.validade, Number(l.qtd)]), [[V, 0], [V2, 10]]);
});

test('lote criado nesta conferência não pergunta; com os dois lotes já no app, pergunta', async t => {
  const a = await loja(t, 0); await a.bipa({ modo: 'novo' }); await a.edita({ lote: 'L2' });
  assert.deepEqual(await a.saldos(), { L1: 0, L2: 10 });
  const b = await loja(t);
  await S.leitura(b.db, { tipo: 'RECEBIMENTO', ean: EAN, lote: 'L2', validade: V, endereco: '1-A-1', qtd: 4, operador: 'ANA' });
  // os dois lotes já existiam: as unidades podem ser as mesmas, então pergunta; dizendo que são dois, cada um fica com o seu
  await b.bipa({ lote: 'L2', qtd: 4 }); await assert.rejects(b.edita({ lote: 'L1', qtd: 10 }), e => e.dados?.pergunta === 'lote_diferente'); await b.edita({ lote: 'L1', qtd: 10, modo: 'novo' });
  assert.deepEqual(await b.saldos(), { L1: 10, L2: 4 });
});

test('resposta que não vale é recusada inteira: lote de outro produto, de outro endereço ou que não é o da linha', async t => {
  const { db, saldos, bipa, edita } = await loja(t); await bipa();
  await S.leitura(db, { tipo: 'RECEBIMENTO', ean: '7891000000024', nome: 'OUTRO', lote: 'X', validade: V, endereco: '1-A-1', qtd: 3, operador: 'ANA' });
  await S.leitura(db, { tipo: 'RECEBIMENTO', ean: EAN, lote: 'L3', validade: V, endereco: '1-A-1', qtd: 7, operador: 'ANA' });
  for (const lote of ['X', 'L3']) {
    const { id } = await db.get('SELECT id FROM lotes WHERE lote=?', [lote]);
    await assert.rejects(edita({ lote: 'L2', modo: 'corrigir', lote_id: Number(id) }), e => e.status >= 400 && e.status < 500, lote);
  }
  assert.deepEqual(await saldos(), { L1: 10, X: 3, L3: 7 });
});

// A disputa de verdade está em sf055-postgres.test.js. Aqui fica a ordem: primeiro a trava dos lotes, depois a pergunta se alguém mexeu.
test('a correção trava os lotes da linha antes de conferir se houve movimento', async t => {
  const { db, bipa, edita } = await loja(t); await bipa();
  const ordem = [], tx = db.tx;
  db.tx = fn => tx(x => { for (const m of ['all', 'get']) { const f = x[m]; x[m] = (q, a) => { if (/FROM lotes WHERE id IN .*FOR UPDATE/.test(q)) ordem.push('trava'); if (/COALESCE\(obs,''\)<>\?/.test(q)) ordem.push('confere'); return f(q, a); }; } return fn(x); });
  await edita({ qtd: 8 }); assert.deepEqual(ordem.slice(0, 2), ['trava', 'confere']);      // o estorno trava de novo depois
});

// ---------- no aparelho: a correção espera a resposta na mesma lista das leituras ----------
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
const URL_I1 = '/api/conferencias/7/itens/i1';
function tela({ api, decide = async () => null, dados = {} }) {
  const enviados = [], S = { login: true, op: 'ANA', identificado: true, loja: 'x' };
  const ctx = { S, location: { hash: '' }, navigator: { onLine: true }, agoraLoja: Date.now, window: { addEventListener() {} }, document: {}, setInterval() {}, setTimeout() {}, toast() {}, int: String, $: () => null, Catalogo: { get: () => null }, confirm: () => true, uuid: () => 'u' + Math.random(),
    api: async (u, o = {}) => { enviados.push([o.method || 'GET', u, structuredClone(o.body)]); return api(u, o); }, CadProduto: { decide },
    lsGet: (k, d) => structuredClone(dados[k] ?? d), lsSet: (k, v) => { dados[k] = structuredClone(v); }, localStorage: { setItem: (k, v) => { dados[k] = JSON.parse(v); }, removeItem: k => { delete dados[k]; } },
    Fila: { adiavel: e => !e.status || e.status >= 500, atualiza() {}, sessao() {}, vencida: () => false } };
  const src = fs.readFileSync(path.join(__dirname, '../public/conferencias.js'), 'utf8').replace('return { burst, lista,', 'return { decidePendentes, poe: a => { ativo = a; }, burst, lista,').replace('  function desenha() {', '  function desenha() { return;');
  const C = vm.runInNewContext(src + '\nConferencias', ctx);
  C.poe({ id: 7, c: { id: 7, tipo: 'VALIDADE', aberta: true }, rows: [{ cid: 'i1', ean: EAN, qtd: 10 }], nomes: {}, histo: [] });
  return { C, dados, enviados: () => enviados.filter(e => e[0] !== 'GET') };
}
const correcao = (metodo = 'PUT', body = { qtd: 10, lote: 'L2', validade: V }, id = 'e1') => ({ conf: 7, metodo, url: URL_I1, filaId: id, autorFila: 'ANA', ean: EAN, body });
const pergunta = () => { throw Object.assign(new Error('outro lote'), { status: 409, dados: { pergunta: 'lote_diferente', candidatos: [{ id: 5, lote: 'L1' }], lote: 'L2', validade: V, total: 10 } }); };

test('a pergunta da correção espera no aparelho, e a resposta volta para a mesma linha', async () => {
  const a = tela({ dados: { confFila: [correcao()] }, api: async (u, o) => (/PUT|PATCH/.test(o.method) && !o.body.modo ? pergunta() : {}), decide: async () => ({ modo: 'corrigir', lote_id: 5 }) });
  await a.C.sincronizar();
  assert.equal(a.dados.confPendCad.length, 1); assert.deepEqual(a.dados.confRecusadas ?? [], [], 'não vira recusa');
  await a.C.decidePendentes();
  const [, ultimo] = a.enviados();
  assert.deepEqual([ultimo[0], ultimo[1], ultimo[2].modo, ultimo[2].lote_id, ultimo[2].lote], ['PATCH', URL_I1, 'corrigir', 5, 'L2']);
  assert.deepEqual([a.dados.confPendCad, a.dados.confFila], [[], []]);
});

test('com a correção sem resposta, mudar a quantidade não apaga a correção; remover a cancela e chega ao servidor', async () => {
  const espera = () => ({ ...correcao(), body: { ...correcao().body, ean: EAN, client_id: 'i1' }, decisao: { total: 10 } });
  const a = tela({ dados: { confPendCad: [espera()], confFila: [correcao('PUT', { qtd: 6 }, 'e2')] }, api: async () => ({}) });
  await a.C.sincronizar();
  assert.deepEqual(a.enviados(), []); assert.deepEqual(a.dados.confPendCad.map(o => [o.body.lote, o.body.qtd, o.decisao.total]), [['L2', 6, 6]]);
  const b = tela({ dados: { confPendCad: [espera()], confFila: [correcao('DELETE', undefined, 'e2')] }, api: async () => ({}) });
  await b.C.sincronizar();
  assert.deepEqual(b.enviados().map(e => [e[0], e[1]]), [['DELETE', URL_I1]]); assert.deepEqual(b.dados.confPendCad, []);
});
