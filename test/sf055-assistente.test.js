'use strict';
// SF-055: o assistente mostra o topo da fila de missões. Ele só lê, respeita de quem é cada tarefa e nasce ligado.
for (const k of ['DATABASE_URL', 'POSTGRES_URL', 'VERCEL', 'STOCKFLOW_LOJA', 'SESSION_SECRET', 'ANTHROPIC_API_KEY', 'REQUIRE_LOGIN']) delete process.env[k];
process.env.PGLITE_DIR = 'memory://';
const test = require('node:test'), assert = require('node:assert/strict'), http = require('node:http');
const M = require('../lib/missoes'), S = require('../lib/service'), U = require('../lib/util'), A = require('../lib/auth'), CI = require('../lib/ciclo');
const { open, obter } = require('../lib/db');

const data = n => U.hojeISO(new Date(Date.now() + 86400000 * n));
const CAMPOS = ['abertas', 'calculado_em', 'conferir', 'dia', 'itens', 'ligado', 'retirar', 'sem_responsavel'];
let seq = 0;

async function banco(t) {
  const db = await open({ url: '', dir: 'memory://' }); t.after(() => db.close());
  for (const n of ['ANA', 'BIA']) await A.salvarUsuario(db, { nome: n });
  return db;
}
const entra = async (db, lote, dias, extra = {}) => (await S.leitura(db, { client_id: 'c' + (++seq), tipo: 'RECEBIMENTO', ean: '7891000000017', nome: 'Bola fictícia', preco: 10, lote, qtd: 10, validade: data(dias), endereco: '1-A-1', operador: 'ANA', ...extra })).lote;
const retira = (db, l, qtd) => S.leitura(db, { client_id: 'c' + (++seq), tipo: 'BAIXA', motivo: 'RMA', causa: 'Giro baixo', lote_id: l.id, qtd, operador: 'ANA' });
const confere = (db, l) => S.leitura(db, { client_id: 'c' + (++seq), tipo: 'CONTAGEM', lote_id: l.id, qtd: l.qtd, motivo: 'Validade: conferido', operador: 'ANA' });
async function atribui(db, lote, nome) {
  const { itens, dia } = await M.listar(db, true), i = itens.find(x => x.lote === lote && x.estado !== 'Concluída');
  await M.atribuir(db, { id: i.id, dia, nome, anterior: i.responsavel }, 'GESTOR');
}
const lotes = r => r.itens.map(i => i.lote);
const foto = async db => JSON.stringify(await Promise.all(['eventos', 'lotes', 'config'].map(t => db.all(`SELECT * FROM ${t} ORDER BY ${t === 'config' ? 'chave' : 'id'}`))));
function semLixo(v, caminho = 'r') {
  if (v && typeof v === 'object') return Object.entries(v).forEach(([k, x]) => semLixo(x, caminho + '.' + k));
  assert.ok(v !== undefined && !Number.isNaN(v), caminho + ' veio ' + v);
  if (typeof v === 'string') assert.doesNotMatch(v, /undefined|NaN/, caminho);
}

test('loja sem nada em aberto: ligado, contagens zero, mesmo formato', async t => {
  const db = await banco(t);
  await entra(db, 'LONGE', 900);
  const r = await M.proximas(db, false, 'ANA');
  assert.deepEqual(Object.keys(r).sort(), CAMPOS);
  assert.deepEqual([r.ligado, r.dia, r.abertas, r.retirar, r.conferir, r.sem_responsavel, r.itens], [true, U.hojeISO(), 0, 0, 0, 0, []]);
  assert.ok(!Number.isNaN(Date.parse(r.calculado_em)));
});

test('operador: retirada antes de conferência, o dele antes do livre, o de outro nunca aparece nem conta', async t => {
  const db = await banco(t);
  await entra(db, 'R-LIVRE', -2, { preco: 100 });
  await entra(db, 'R-MEU', -1, { preco: 1 });
  await entra(db, 'R-BIA', -3, { preco: 1000 });
  await entra(db, 'C-LIVRE', 3, { preco: 500 });
  await entra(db, 'C-MEU', 5, { preco: 1 });
  await entra(db, 'C-BIA', 2, { preco: 900 });
  for (const [l, n] of [['R-MEU', 'ANA'], ['C-MEU', 'ANA'], ['R-BIA', 'BIA'], ['C-BIA', 'BIA']]) await atribui(db, l, n);
  const r = await M.proximas(db, false, 'ANA', 99);
  assert.deepEqual(lotes(r), ['R-MEU', 'R-LIVRE', 'C-MEU', 'C-LIVRE']);
  assert.deepEqual([r.abertas, r.retirar, r.conferir, r.sem_responsavel], [4, 2, 2, 2]);
  const tres = await M.proximas(db, false, 'ANA');
  assert.deepEqual(lotes(tres), ['R-MEU', 'R-LIVRE', 'C-MEU']);
  assert.equal(tres.abertas, 4, 'a contagem é da fila inteira, não dos três mostrados');
  const g = await M.proximas(db, true, 'GESTOR', 99);
  assert.deepEqual([g.abertas, g.retirar, g.conferir, g.sem_responsavel], [6, 3, 3, 2]);
  assert.deepEqual(lotes(g).slice(0, 3), ['R-BIA', 'R-LIVRE', 'R-MEU'], 'retiradas primeiro, por risco');
  assert.ok(g.itens.slice(3).every(i => i.tipo === 'conferir'));
});

test('operador sem nome não ganha tarefa de ninguém', async t => {
  const db = await banco(t);
  await entra(db, 'BIA', -1); await atribui(db, 'BIA', 'BIA');
  for (const eu of ['', undefined]) assert.equal((await M.proximas(db, false, eu)).abertas, 0, String(eu));
});

test('concluída não entra; parcial entra com as unidades já retiradas', async t => {
  const db = await banco(t);
  const parcial = await entra(db, 'PARCIAL', -2), toda = await entra(db, 'TODA', -4), conf = await entra(db, 'CONF', 4);
  await retira(db, parcial, 6); await retira(db, toda, 10); await confere(db, conf);
  const r = await M.proximas(db, true, 'GESTOR', 99);
  assert.deepEqual(lotes(r), ['PARCIAL']);
  assert.deepEqual([r.itens[0].estado, r.itens[0].unidades, r.itens[0].qtd, r.abertas, r.retirar, r.conferir], ['Parcial', 6, 4, 1, 1, 0]);
  const antiga = await M.listar(db, true);
  assert.equal(antiga.itens.filter(i => i.estado === 'Concluída').length, 2);
  semLixo(JSON.parse(JSON.stringify(antiga)));
});

test('motivos escritos como a loja fala, sem undefined nem NaN', async t => {
  const db = await banco(t);
  await entra(db, 'V1', -1); await entra(db, 'V3', -3); await entra(db, 'HOJE', 0); await entra(db, 'EM1', 1); await entra(db, 'EM5', 5);
  const misto = await entra(db, 'MISTO', 40);
  await db.run('UPDATE lotes SET validade_alerta=? WHERE id=?', [data(-1), misto.id]);
  await entra(db, 'SEMDATA', 0, { validade: null, validade_confirmar: true });
  await entra(db, 'SEMPRECO', -1, { ean: '7891000000024', nome: 'Sem preço fictício', preco: undefined });
  const r = await M.proximas(db, true, 'GESTOR', 99);
  const m = Object.fromEntries(r.itens.map(i => [i.lote, i.motivo]));
  assert.deepEqual(m, { V1: 'Vencido há 1 dia', V3: 'Vencido há 3 dias', HOJE: 'Vence hoje', EM1: 'Vence em 1 dia', EM5: 'Vence em 5 dias', MISTO: 'Lotes misturados', SEMDATA: 'Validade a confirmar', SEMPRECO: 'Vencido há 1 dia' });
  semLixo(JSON.parse(JSON.stringify(r)));
});

test('empate de risco e validade: a ordem se repete, desempatada pelo id', async t => {
  const db = await banco(t);
  for (const l of ['E1', 'E2', 'E3', 'E4', 'E5']) await entra(db, l, -1);
  const ids = async eu => (await M.proximas(db, eu === 'GESTOR', eu, 99)).itens.map(i => i.id);
  const primeira = await ids('GESTOR');
  assert.deepEqual(primeira, [...primeira].sort());
  for (let n = 0; n < 4; n++) { assert.deepEqual(await ids('GESTOR'), primeira); assert.deepEqual(await ids('ANA'), primeira); }
});

test('chave do assistente nasce ligada; desligada não devolve item; consultar não grava', async t => {
  const db = await banco(t);
  await entra(db, 'A', -1);
  assert.equal((await CI.chaves(db)).assistente, true);
  let antes = await foto(db);
  assert.equal((await M.proximas(db, false, 'ANA')).itens.length, 1);
  await M.listar(db, true);
  assert.equal(await foto(db), antes);
  await CI.mudaChaves(db, { assistente: false });
  antes = await foto(db);
  const r = await M.proximas(db, true, 'GESTOR');
  assert.deepEqual([r.ligado, r.abertas, r.itens], [false, 0, []]);
  assert.equal(await foto(db), antes);
  assert.equal((await M.listar(db, true)).itens.length, 1, 'a fila antiga não depende da chave');
});

test('pelo HTTP com login: 401, sessão de operador e de administrador, nome com acento, chave só do admin', async t => {
  process.env.REQUIRE_LOGIN = '1';
  const db = await obter();
  const { handler } = require('../lib/app');
  const srv = http.createServer((q, s) => handler(q, s));
  await new Promise(ok => srv.listen(0, '127.0.0.1', ok));
  t.after(async () => { srv.closeAllConnections(); srv.close(); delete process.env.REQUIRE_LOGIN; await db.close(); });
  const base = 'http://127.0.0.1:' + srv.address().port;
  const chama = async (url, { cookie, method = 'GET', body } = {}) => {
    const r = await fetch(base + url, { method, headers: { ...(cookie && { cookie }), ...(method !== 'GET' && { 'x-requested-with': 'validade', 'content-type': 'application/json' }) }, body: body && JSON.stringify(body) });
    return { status: r.status, dados: await r.json(), cookie: (r.headers.get('set-cookie') || '').split(';')[0] };
  };
  await A.salvarUsuario(db, { nome: 'Chefe', pin: '111111', papel: 'admin' });
  await A.salvarUsuario(db, { nome: ' Ândrio   José ', pin: '222222', papel: 'operador' });
  await A.salvarUsuario(db, { nome: 'Bia', pin: '333333', papel: 'operador' });
  for (const [l, d] of [['LIVRE', -5], ['ANDRIO', -1], ['BIA', -3]]) await entra(db, l, d);

  for (const u of ['/api/missoes', '/api/missoes?proxima=1']) {
    assert.equal((await chama(u)).status, 401, u);
    assert.equal((await chama(u, { cookie: 'vs=abc.def' })).status, 401, u);
  }
  const entraCom = async (nome, pin) => { const r = await chama('/api/login', { method: 'POST', body: { nome, pin } }); assert.equal(r.status, 200, JSON.stringify(r.dados)); return r.cookie; };
  const chefe = await entraCom('chefe', '111111'), andrio = await entraCom('andrio jose', '222222');

  const fila = (await chama('/api/missoes', { cookie: chefe })).dados;
  assert.deepEqual(Object.keys(fila).sort(), ['dia', 'itens', 'operadores']);
  for (const [lote, nome] of [['ANDRIO', 'ÂNDRIO JOSÉ'], ['BIA', 'BIA']]) {
    const i = fila.itens.find(x => x.lote === lote);
    const r = await chama('/api/missoes', { cookie: chefe, method: 'POST', body: { id: i.id, dia: fila.dia, nome, anterior: '' } });
    assert.equal(r.status, 200, JSON.stringify(r.dados));
  }
  const antes = await foto(db);
  const op = (await chama('/api/missoes?proxima=1', { cookie: andrio })).dados;
  assert.deepEqual(Object.keys(op).sort(), CAMPOS);
  assert.deepEqual(lotes(op), ['ANDRIO', 'LIVRE']);
  assert.deepEqual([op.abertas, op.retirar, op.conferir, op.sem_responsavel], [2, 2, 0, 1]);
  assert.equal(op.itens[0].responsavel, 'ÂNDRIO JOSÉ');
  const g = (await chama('/api/missoes?proxima=1', { cookie: chefe })).dados;
  assert.deepEqual([g.abertas, g.sem_responsavel, g.itens.length], [3, 1, 3]);
  const velha = (await chama('/api/missoes', { cookie: andrio })).dados;
  assert.deepEqual([lotes(velha).sort(), velha.operadores], [['ANDRIO', 'LIVRE'], []], 'a lista antiga também não mostra a tarefa de outra pessoa');
  semLixo(op); semLixo(g);
  assert.equal(await foto(db), antes, 'consultar não grava');

  const desliga = cookie => chama('/api/ciclo', { cookie, method: 'PUT', body: { assistente: false } });
  assert.equal((await desliga(andrio)).status, 403);
  assert.equal((await desliga()).status, 401);
  assert.equal((await chama('/api/missoes?proxima=1', { cookie: andrio })).dados.ligado, true);
  assert.equal((await desliga(chefe)).status, 200);
  for (const cookie of [andrio, chefe]) {
    const r = (await chama('/api/missoes?proxima=1', { cookie })).dados;
    assert.deepEqual([r.ligado, r.itens], [false, []]);
  }
});
