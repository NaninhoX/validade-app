'use strict';
// SF-030: relógio errado no aparelho não muda a ordem dos lançamentos, e a auditoria não apaga o que aconteceu durante a contagem.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
process.env.PGLITE_DIR = 'memory://';
for (const v of ['DATABASE_URL', 'POSTGRES_URL', 'VERCEL', 'STOCKFLOW_LOJA', 'SESSION_SECRET', 'ADMIN_INICIAL', 'REQUIRE_LOGIN']) delete process.env[v];
const { obter } = require('../lib/db');
const S = require('../lib/service'), AUD = require('../lib/auditoria');
const EAN = '7891000000017', L = { ean: EAN, lote: 'L1', validade: '2030-10-10', endereco: '3-A-1' }, MIN = 60000;
const pausa = () => new Promise(r => setTimeout(r, 5));
let db;
test.beforeEach(async () => {
  db ||= await obter();
  await db.run('TRUNCATE produtos, lotes, eventos, config, planogramas, planograma_feitos, conferencias, conferencia_itens, conferencia_ops RESTART IDENTITY');
  await S.upsertProduto(db, { ean: EAN, nome: 'FICTÍCIO', preco: 10 });
});
test.after(() => db?.close());

// public/common.js de verdade num aparelho cujo relógio está `erro` ms fora do certo
function aparelho(erro) {
  const guardado = new Map(), a = { erro, demora: 0, resposta: () => new Response('{"ok":true}', { headers: { Date: new Date().toUTCString() } }) };
  class Relogio extends Date { constructor(...x) { x.length ? super(...x) : super(Relogio.now()); } static now() { return Date.now() + a.erro; } }
  const ctx = vm.createContext({
    Date: Relogio, setTimeout, clearTimeout, AbortController, ArrayBuffer, location: { pathname: '/coletor', hash: '' }, window: {}, document: { addEventListener() {} }, navigator: {},
    localStorage: { getItem: k => guardado.get(k) ?? null, setItem: (k, v) => guardado.set(k, v) },
    fetch: async () => { a.erro += a.demora; return a.resposta(); },
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../public/common.js'), 'utf8') + '\nthis.fora = { api, agoraLojaISO };', ctx);
  a.desvio = () => Date.parse(ctx.fora.agoraLojaISO()) - Date.now();
  return Object.assign(a, ctx.fora);
}
const perto = (v, alvo) => assert.ok(Math.abs(v - alvo) < 2000, `${v} deveria estar perto de ${alvo}`);

test('aparelho atrasado ou adiantado usa a hora do servidor, também depois sem rede', async () => {
  for (const erro of [-10 * MIN, 4 * MIN, -40 * 24 * 60 * MIN]) {
    const a = aparelho(erro);
    perto(a.desvio(), erro);                       // antes de falar com o servidor não há como saber
    await a.api('/api/config'); perto(a.desvio(), 0);
    a.resposta = () => { throw new Error('sem rede'); };
    await assert.rejects(a.api('/api/leituras', { method: 'POST', body: {} })); perto(a.desvio(), 0);
  }
});

test('diferença pequena, resposta lenta, sem hora ou de outra página não mexe no relógio; acertar o aparelho zera', async () => {
  const a = aparelho(-3000); await a.api('/x'); perto(a.desvio(), -3000);
  const b = aparelho(-10 * MIN);
  b.demora = 20000; await b.api('/x'); perto(b.desvio(), b.erro); b.demora = 0;
  b.resposta = () => new Response('{}'); await b.api('/x'); perto(b.desvio(), b.erro);
  b.resposta = () => new Response('<html>portal</html>', { headers: { Date: new Date().toUTCString() } }); await assert.rejects(b.api('/x')); perto(b.desvio(), b.erro);
  b.resposta = () => new Response('{}', { headers: { Date: new Date().toUTCString() } }); await b.api('/x'); perto(b.desvio(), 0);
  b.erro = 0; await b.api('/x'); perto(b.desvio(), 0);
});

test('recebimento de aparelho 10 minutos atrasado não é apagado pela contagem feita antes dele', async () => {
  const a = aparelho(-10 * MIN); await a.api('/api/config');
  await S.leitura(db, { ...L, tipo: 'RECEBIMENTO', qtd: 10, operador: 'ANA', ts: new Date(Date.now() - 30 * MIN).toISOString() });
  const conta = new Date(Date.now() - 5 * MIN).toISOString();
  await S.leitura(db, { ...L, tipo: 'RECEBIMENTO', qtd: 5, operador: 'BIA', ts: a.agoraLojaISO() });
  await assert.rejects(S.leitura(db, { ...L, tipo: 'CONTAGEM', qtd: 10, operador: 'ANA', ts: conta }), { status: 409 });
  assert.equal((await db.get('SELECT qtd FROM lotes')).qtd, 15);
});

test('503 feito pelo próprio programa do computador não apaga a correção', async () => {
  const a = aparelho(-10 * MIN); await a.api('/x'); perto(a.desvio(), 0);
  a.resposta = () => new Response('{"erro":"Sem conexão","rede":true}', { status: 503, headers: { Date: new Date(Date.now() + a.erro).toUTCString() } });
  await assert.rejects(a.api('/x', { tentativas: 0 })); perto(a.desvio(), 0);
});

test('coletor e conferência gravam a hora corrigida; ronda antiga nunca termina antes de começar', () => {
  const ler = f => fs.readFileSync(path.join(__dirname, '../public', f), 'utf8');
  for (const f of ['coletor.js', 'conferencias.js']) assert.doesNotMatch(ler(f), /\b(ts|criado|fim|em)\s*[:=]\s*(new Date\(\)|Date\.now\(\))/, f);
  assert.match(ler('coletor.js'), /ts: agoraLojaISO\(\)/);
  assert.match(ler('coletor.js'), /turno\.fim = Math\.max\(turno\.criado, agoraLoja\(\)\)/);
});

// ---------- auditoria ----------
const recebe = async (lote, qtd) => { await pausa(); return (await S.leitura(db, { ...L, lote, tipo: 'RECEBIMENTO', qtd, operador: 'ANA' })).lote; };
const vende = async (l, qtd) => { await pausa(); return S.leitura(db, { lote_id: l.id, tipo: 'BAIXA', motivo: 'Venda', qtd, operador: 'BIA' }); };
const abre = () => AUD.cego(db, { endereco: '3-A-1', operador: 'ANA' });
const conclui = (lista, conta, extras) => AUD.concluir(db, { endereco: '3-A-1', operador: 'ANA', extras, itens: lista.lotes.map(l => ({ lote_id: l.id, qtd: conta[l.id], versao: l.versao })) });
const saldos = async () => (await db.all('SELECT qtd FROM lotes ORDER BY id')).map(l => l.qtd);
const gravou = async () => (await db.get("SELECT COUNT(*) AS n FROM eventos WHERE motivo LIKE 'Auditoria:%'")).n;

test('auditoria: venda durante a contagem pede só aquele lote de novo e não grava nada', async () => {
  const x = await recebe('L1', 10), y = await recebe('L2', 7);
  const lista = await abre();
  assert.ok(lista.lotes.every(l => /^[a-p]{24}$/.test(l.versao)));
  await vende(y, 4);
  await assert.rejects(conclui(lista, { [x.id]: 9, [y.id]: 7 }), e => { assert.deepEqual([e.status, e.dados], [409, { mudaram: [y.id] }]); return true; });
  assert.deepEqual([await saldos(), await gravou()], [[10, 3], 0]);
  const nova = await abre();
  assert.equal(nova.lotes[0].versao, lista.lotes[0].versao);        // o que não mudou continua valendo
  await conclui(nova, { [x.id]: 9, [y.id]: 3 });
  assert.deepEqual([await saldos(), await gravou()], [[9, 3], 2]);
});

test('auditoria: lote que chegou, que acabou, venda desfeita e lista aberta vazia', async () => {
  const x = await recebe('L1', 10); let lista = await abre();
  const y = await recebe('L2', 7);
  await assert.rejects(conclui(lista, { [x.id]: 10 }), e => e.status === 409 && String(e.dados.mudaram) === String([y.id]));
  lista = await abre(); await vende(y, 7);
  await assert.rejects(conclui(lista, { [x.id]: 10, [y.id]: 7 }), e => e.status === 409 && String(e.dados.mudaram) === String([y.id]));
  lista = await abre(); const v = await vende(x, 1); await pausa(); await S.desfazer(db, v.grupo, 'BIA');
  await assert.rejects(conclui(lista, { [x.id]: 9 }), { status: 409 });
  assert.deepEqual([await saldos(), await gravou()], [[10, 0], 0]);
  await assert.rejects(conclui({ lotes: [] }, {}), e => e.status === 409 && String(e.dados.mudaram) === String([x.id]));
});

test('auditoria: erro no último lote desfaz os anteriores e o endereço continua pendente', async () => {
  const x = await recebe('L1', 10), lista = await abre();
  await assert.rejects(conclui(lista, { [x.id]: 9 }, [{ ean: EAN, lote: 'ACHADO', validade: '2030-12-12', qtd: 100000 }]));
  assert.deepEqual([await saldos(), await gravou()], [[10], 0]);
  await conclui(lista, { [x.id]: 9 });
  assert.deepEqual(await saldos(), [9]);
});

test('auditoria desfeita pode ser refeita na mesma semana, com a mesma quantidade ou com outra', async () => {
  const x = await recebe('L1', 10);
  for (const q of [9, 9, 8]) {
    const antes = (await saldos())[0]; await conclui(await abre(), { [x.id]: q }); assert.deepEqual(await saldos(), [q]);
    await pausa(); const e = await db.get("SELECT grupo FROM eventos WHERE motivo LIKE 'Auditoria:%' AND desfeito=0");
    await S.desfazer(db, e.grupo, 'GER'); await pausa(); assert.deepEqual(await saldos(), [antes]);
  }
});

test('auditoria: tela antiga, sem a versão de cada lote, é recusada pela rota', async () => {
  const x = await recebe('L1', 10), rota = AUD.ROTAS.find(r => r[0] === 'POST')[3];
  const c = itens => ({ db, body: { endereco: '3-A-1', itens }, operador: 'ANA', q: new URLSearchParams() });
  assert.throws(() => rota(c([{ lote_id: x.id, qtd: 10 }])), { status: 409 });
  const { lotes } = await abre(); await rota(c([{ lote_id: x.id, qtd: 9, versao: lotes[0].versao }]));
  assert.deepEqual(await saldos(), [9]);
});

test('auditoria na tela: recontar só o lote que mudou, mantendo o que já foi digitado', async () => {
  const x = await recebe('L1', 10), y = await recebe('L2', 7);
  const campos = {}, avisos = [], el = {}; let clique, html = '';
  const raiz = {
    set innerHTML(h) { html = h; for (const k of Object.keys(campos)) delete campos[k]; for (const m of h.matchAll(/data-aud-q="(\d+)"/g)) campos[m[1]] = { dataset: { audQ: m[1] }, value: '', focus() {} }; },
    get innerHTML() { return html; }, addEventListener: (_, f) => { clique = f; },
  };
  const ctx = vm.createContext({
    S: { op: 'ANA' }, esc: String, brData: String, descEndereco: String, ico: () => '', confirm: () => true, toast: m => avisos.push(m), encodeURIComponent,
    $: s => (s.startsWith('#aq') ? campos[s.slice(3)] : (el[s] = { disabled: false, hidden: true, value: '', focus() {} })), $$: () => Object.values(campos),
    api: async (p, o) => {
      try { return p.includes('/endereco/') ? await abre() : p.includes('concluir') ? await AUD.concluir(db, { ...structuredClone(o.body), operador: 'ANA' }) : await AUD.auditoria(db, { operador: 'ANA' }); }
      catch (e) { throw Object.assign(new Error(e.message), { status: e.status, dados: { erro: e.message, ...e.dados } }); }
    },
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../public/auditoria.js'), 'utf8') + '\nAuditoria', ctx).liga(raiz);
  const toca = b => clique({ target: { closest: () => ({ id: '', dataset: {}, ...b }) } });
  await toca({ dataset: { audAbrir: '3-A-1' } });
  campos[x.id].value = '9'; campos[y.id].value = '7'; await vende(y, 3);
  await toca({ id: 'audFim' });
  assert.deepEqual([campos[x.id].value, campos[y.id].value, html.match(/Mudou agora/g).length, avisos.length], ['9', '', 1, 1]);
  assert.deepEqual([await saldos(), await gravou()], [[10, 4], 0]);
  campos[y.id].value = '4'; await toca({ id: 'audFim' });
  assert.deepEqual([await saldos(), await gravou()], [[9, 4], 2]);
});

test('auditoria: venda no mesmo milissegundo também exige recontagem', async () => {
  const ts = new Date(Date.now() - 60000).toISOString();
  const { lote } = await S.leitura(db, { ...L, tipo: 'RECEBIMENTO', operador: 'ANA', qtd: 5, ts });
  const lista = await abre();
  await S.leitura(db, { lote_id: lote.id, tipo: 'BAIXA', motivo: 'Venda', operador: 'BIA', qtd: 1, ts });
  await assert.rejects(conclui(lista, { [lote.id]: 5 }), e => e.status === 409 && e.dados.mudaram[0] === lote.id);
  assert.deepEqual([await saldos(), await gravou()], [[4], 0]);
});

test('auditoria: dois extras do mesmo lote recusam a lista inteira', async () => {
  await recebe('L1', 5);
  const lista = await abre();
  await assert.rejects(conclui(lista, { 1: 4 }, [
    { ...L, lote: 'L2', qtd: 2 }, { ...L, lote: 'l2', qtd: 3 },
  ]), { status: 400 });
  assert.deepEqual([await saldos(), await gravou()], [[5], 0]);
});
