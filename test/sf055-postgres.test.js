'use strict';
// SF-055: disputas entre duas conexões de verdade em PostgreSQL (atribuir missão, decidir Disputa, PIN e correção de lote).
// Só roda com PG_SF055_TESTE_URL apontando para um banco descartável nesta máquina, com nome terminado em _teste. As tabelas são apagadas a cada caso.
//   PG_SF055_TESTE_URL=postgres://teste@127.0.0.1:55432/sf055_teste node --test test/sf055-postgres.test.js
const { test } = require('node:test');
const assert = require('node:assert/strict');
const url = process.env.PG_SF055_TESTE_URL;
for (const v of ['DATABASE_URL', 'POSTGRES_URL', 'VERCEL', 'STOCKFLOW_LOJA', 'SESSION_SECRET', 'ADMIN_INICIAL', 'REQUIRE_LOGIN', 'DEMO', 'DEMO_INICIAL', 'ANTHROPIC_API_KEY', 'APP_TZ']) delete process.env[v];
if (url) {
  const u = new URL(url);
  if (!/^postgres(ql)?:$/.test(u.protocol) || !['127.0.0.1', 'localhost'].includes(u.hostname) || !/_teste$/.test(u.pathname) || u.search || u.hash)
    throw new Error('PG_SF055_TESTE_URL precisa ser um banco local terminado em _teste');
}
const { open } = require('../lib/db');
const S = require('../lib/service'), U = require('../lib/util'), A = require('../lib/auth'), M = require('../lib/missoes');
const C = require('../lib/conferencias'), CIC = require('../lib/ciclo'), D = require('../lib/ciclo/disputa');

const RODADAS = Number(process.env.PG_SF055_TESTE_RODADAS) || 10;
const EAN = '7891000000017', VALIDADE = '2030-10-10';
const pausa = ms => new Promise(r => setTimeout(r, ms));
const caso = (nome, fn) => test(nome, { skip: url ? false : 'defina PG_SF055_TESTE_URL' }, fn);

let a, b, travou = 0;          // a e b: dois servidores independentes, cada um com as suas conexões
if (url) {
  test.before(async () => {
    a = await open({ url }); b = await open({ url });
    const pid = async d => (await d.get('SELECT pg_backend_pid() AS p')).p;
    const pa = await pid(a), pb = await pid(b);
    assert.notEqual(pa, pb);
    console.log(`# ${(await a.get('SELECT version() AS v')).v}`); console.log(`# conexões ${pa} e ${pb}`);
  });
  test.after(async () => { console.log(`# travamentos (40P01) vistos por quem chamou: ${travou}`); await a?.close(); await b?.close(); });
}

const limpa = () => a.run(`TRUNCATE produtos, lotes, eventos, config, planogramas, planograma_feitos, conferencias, conferencia_itens, conferencia_ops,
  conferencia_removidos, produto_codigos, precos_historico, usuarios, aparelhos_pin, sessoes_encerradas,
  ciclo_rondas, ciclo_previsoes, ciclo_achados, ciclo_disputas, ciclo_disputa_sorteios, ciclo_regras, ciclo_memoria RESTART IDENTITY`);
const contar = async sql => Number((await a.get(sql)).n);

// Só recusa explicada (4xx) é aceitável. Travamento ou erro de banco que chega a quem chamou é defeito.
async function disputa(contexto, ...fns) {
  const rs = await Promise.allSettled(fns.map(f => f()));
  for (const r of rs) if (r.status === 'rejected') {
    if (r.reason.code === '40P01') travou++;
    assert.ok(r.reason.status >= 400 && r.reason.status < 500, `${contexto}: ${r.reason.code || ''} ${r.reason.stack}`);
  }
  return rs;
}
const resumo = rs => rs.map(r => (r.status === 'fulfilled' ? 'ok' : r.reason.status));
// Repete invertendo quem sai na frente e variando o atraso (os dois sentidos passam por todos os atrasos).
async function rodadas(fn) {
  const vistos = {};
  for (let i = 0; i < RODADAS; i++) {
    await limpa();
    const at = (Math.floor(i / 2) % 5) * 3;
    const atrasa = f => async () => { await pausa(at); return f(); };
    const ordem = (x, y) => (i % 2 ? [atrasa(x), y] : [x, atrasa(y)]);
    const r = String(await fn(i, ordem));
    vistos[r] = (vistos[r] || 0) + 1;
  }
  console.log('#   resultados:', JSON.stringify(vistos));
}

// ---------- 1. missões ----------
caso('dois administradores atribuem a mesma missão a pessoas diferentes: um vence, o outro recebe 409', () => rodadas(async (i, ordem) => {
  for (const nome of ['ANA', 'BIA']) await A.salvarUsuario(a, { nome });
  const ontem = U.hojeISO(new Date(Date.now() - 864e5));
  await S.leitura(a, { tipo: 'RECEBIMENTO', ean: EAN, nome: 'FICTÍCIO', lote: 'L1', validade: ontem, endereco: '1-A-1', qtd: 5, operador: 'ANA' });
  const fila = await M.listar(a, true), missao = fila.itens.find(x => x.tipo === 'retirar');
  assert.ok(missao, 'o lote vencido fictício precisa virar missão');
  const pede = (db, nome, autor) => () => M.atribuir(db, { dia: fila.dia, id: missao.id, nome, anterior: '' }, autor);
  const nomes = ['ANA', 'BIA'];
  const [f1, f2] = ordem(pede(a, 'ANA', 'CHEFE A'), pede(b, 'BIA', 'CHEFE B'));
  const rs = await disputa('atribuir x atribuir', f1, f2);
  assert.deepEqual(resumo(rs).map(String).sort(), ['409', 'ok']);
  const vencedor = rs[0].status === 'fulfilled' ? 0 : 1;
  assert.equal((await M.listar(b, true)).itens.find(x => x.id === missao.id).responsavel, nomes[vencedor]);
  const salvo = JSON.parse((await a.get("SELECT valor FROM config WHERE chave='missoes_turno_v1'")).valor).atribuicoes[missao.id];
  assert.deepEqual([salvo.nome, salvo.por], [nomes[vencedor], vencedor ? 'CHEFE B' : 'CHEFE A']);
  return nomes[vencedor];
}));

// ---------- 2. Disputa ----------
const iso = n => new Date(Date.now() + n * 864e5).toISOString();
async function insere(db, tabela, colunas, linhas) {
  for (let i = 0; i < linhas.length; i += 100) {
    const parte = linhas.slice(i, i + 100);
    await db.run(`INSERT INTO ${tabela}(${colunas}) VALUES ${parte.map(l => `(${l.map(() => '?').join(',')})`).join(',')}`, parte.flat());
  }
}
let seq = 0;
// Uma ronda fictícia já fechada no Diário, com a regra que o sorteio der. Quantidade fixa de achados: o resultado não depende de sorte.
async function ronda({ quando = 0, taxa, n, versao }) {
  const client_id = 'cli-' + ++seq, id = 'r-' + client_id, ts = iso(quando);
  const regra = versao ?? (await D.regraDaRonda(a, client_id)).versao;
  const lado = regra >= 1000000 ? 'testada' : 'atual', p = typeof taxa === 'function' ? taxa(lado) : taxa;
  await a.run('INSERT INTO ciclo_rondas(id,client_id,regra_versao,iniciada_em,encerrada_em,operador) VALUES(?,?,?,?,?,?)', [id, client_id, regra, ts, ts, 'ANA']);
  const ends = Array.from({ length: n }, (_, i) => `${1 + (i % 9)}-A-${1 + Math.floor(i / 9)}`);
  await insere(a, 'ciclo_previsoes', 'ronda_id,endereco,posicao,nota,sorteado', ends.map((e, i) => [id, e, i + 1, 1, 0]));
  await insere(a, 'ciclo_achados', 'ronda_id,endereco,visitado_em,achado,tipos,sabido', ends.map((e, i) => [id, e, ts, i < p * n ? 1 : 0, '[]', 0]));
  return lado;
}
// Deixa um teste que a regra nova venceu, sem resposta.
async function disputaVencida() {
  await CIC.mudaChaves(a, { disputa: true, diario: true });
  const segunda = -((new Date(U.hojeISO() + 'T12:00:00Z').getUTCDay() + 6) % 7);
  for (let s = 1; s <= 4; s++) for (let i = 0; i < 8; i++) await ronda({ quando: segunda - 7 * s + (i % 5), taxa: 0.4, n: 10, versao: 1 });
  const { id } = await D.abrir(a, { client_id: 'abre-' + ++seq, por: 'CHEFE', campo: 'nunca_contado', valor: 6 });
  const { minimo } = await a.get('SELECT minimo FROM ciclo_disputas WHERE id=?', [id]);
  const visitas = { atual: 0, testada: 0 };
  while (visitas.atual < minimo + 40 || visitas.testada < minimo + 40) visitas[await ronda({ taxa: l => (l === 'testada' ? 0.8 : 0.2), n: 20 })] += 20;
  assert.equal((await D.encerrar(a, { id, por: 'CHEFE' })).desfecho, 'venceu');
  return id;
}
const decide = (db, id, sim, por) => () => D.aprovar(db, { id, aprovar: sim, por });
async function estadoDecisao(id) {
  const d = await a.get('SELECT decisao, versao_nova, decidida_por FROM ciclo_disputas WHERE id=?', [id]);
  return { ...d, versoes: (await a.all('SELECT versao FROM ciclo_regras ORDER BY versao')).map(r => r.versao) };
}

caso('um administrador aprova e o outro recusa a mesma Disputa: uma decisão vale, sem versão órfã', () => rodadas(async (i, ordem) => {
  const id = await disputaVencida();
  // troca também quem aprova, para as duas decisões poderem sair na frente
  const simEmA = Math.floor(i / 2) % 2 === 0;
  const fns = ordem(decide(a, id, simEmA, 'CHEFE A'), decide(b, id, !simEmA, 'CHEFE B'));
  const rs = await disputa('aprovar x recusar', ...fns);
  assert.deepEqual(resumo(rs).map(String).sort(), ['409', 'ok']);
  const ganhou = rs.find(r => r.status === 'fulfilled').value, e = await estadoDecisao(id);
  assert.equal(e.decisao, ganhou.decisao);
  assert.deepEqual(e.versoes, e.decisao === 'aprovada' ? [2] : []);
  assert.equal(e.versao_nova, e.decisao === 'aprovada' ? 2 : null);
  return e.decisao;
}));

caso('dois administradores aprovam a mesma Disputa juntos: uma versão só', () => rodadas(async (i, ordem) => {
  const id = await disputaVencida();
  const rs = await disputa('aprovar x aprovar', ...ordem(decide(a, id, true, 'CHEFE A'), decide(b, id, true, 'CHEFE B')));
  assert.deepEqual(resumo(rs), ['ok', 'ok']);
  assert.equal(rs.filter(r => r.value.repetido).length, 1);
  const e = await estadoDecisao(id);
  assert.deepEqual([e.decisao, e.versao_nova, e.versoes], ['aprovada', 2, [2]]);
  return e.decidida_por;
}));

// ---------- 3. PIN ----------
const NOME = 'ANA', PIN = '123456', NOVO_PIN = '654321', ERRADO = '000000';
const entra = (db, codigo, pin = PIN) => A.login(db, NOME, pin, codigo);
async function comAparelho() {
  await A.salvarUsuario(a, { nome: NOME, pin: PIN });
  return (await entra(a, '')).aparelho;
}

caso('tentativas erradas simultâneas de aparelho desconhecido respeitam o limite e o reconhecido entra no bloqueio', () => rodadas(async (i, ordem) => {
  const aparelho = await comAparelho();
  const tentativa = db => () => entra(db, '', ERRADO);
  const fns = Array.from({ length: 6 }, () => ordem(tentativa(a), tentativa(b))).flat();
  // o aparelho reconhecido entra no meio da rajada
  fns.splice(i % fns.length, 0, () => entra(i % 2 ? a : b, aparelho));
  const rs = await disputa('rajada de PIN', ...fns);
  assert.equal(rs.filter(r => r.status === 'fulfilled').length, 1, 'só o reconhecido entra');
  const status = rs.filter(r => r.status === 'rejected').map(r => r.reason.status);
  assert.deepEqual([status.filter(s => s === 401).length, status.filter(s => s === 429).length], [4, 8]);
  await assert.rejects(entra(b, ''), { status: 429 }, 'PIN certo de desconhecido continua bloqueado');
  assert.equal((await entra(b, aparelho)).nome, NOME);
  assert.equal((await entra(a, aparelho)).nome, NOME);
  assert.ok((await a.get('SELECT bloqueado_ate FROM usuarios WHERE nome=?', [NOME])).bloqueado_ate > U.agoraISO());
  return status.filter(s => s === 401).length;
}));

caso('troca de PIN junto com a entrada de um aparelho reconhecido não deixa reconhecimento antigo', () => rodadas(async (i, ordem) => {
  const aparelho = await comAparelho();
  const fns = ordem(() => A.salvarUsuario(a, { nome: NOME, pin: NOVO_PIN }), () => entra(b, aparelho));
  const rs = await disputa('troca de PIN x entrada', ...fns);
  const troca = rs[0], login = rs[1];
  assert.equal(troca.status, 'fulfilled');
  assert.equal(await contar('SELECT COUNT(*) AS n FROM aparelhos_pin'), 0);
  if (login.status === 'fulfilled') {                              // entrou antes da troca: a sessão dessa entrada cai
    const req = { headers: { authorization: 'Bearer ' + A.tokenSessao(NOME, login.value.versao) } };
    assert.equal(await A.usuarioDaRequisicao(a, req), null);
  } else assert.equal(login.reason.status, 401);
  await assert.rejects(entra(a, aparelho), { status: 401 });
  const nova = await entra(b, aparelho, NOVO_PIN);
  assert.match(nova.aparelho || '', /^[a-f0-9]{64}$/, 'o código antigo não é mais reconhecido');
  assert.notEqual(nova.aparelho, aparelho);
  return resumo(rs);
}));

// ---------- 4. correção de lote x venda ----------
caso('corrigir o lote na conferência junto com uma venda do lote antigo: nada em dobro', () => rodadas(async (i, ordem) => {
  await S.leitura(a, { tipo: 'RECEBIMENTO', ean: EAN, nome: 'FICTÍCIO', lote: 'L1', validade: VALIDADE, endereco: '1-A-1', qtd: 10, operador: 'ANA' });
  const c = await C.abrir(a, { tipo: 'VALIDADE', operador: 'ANA' });
  await C.adicionarItem(a, c.id, { ean: EAN, nome: 'FICTÍCIO', lote: 'L1', validade: VALIDADE, endereco: '1-A-1', qtd: 10, client_id: 'i1' }, 'ANA');
  const antigo = Number((await a.get("SELECT id FROM lotes WHERE lote='L1'")).id);
  const corrige = () => C.editarItem(a, c.id, 'i1', { lote: 'L2', modo: 'corrigir', lote_id: antigo }, 'ANA');
  const vende = () => S.leitura(b, { lote_id: antigo, tipo: 'BAIXA', motivo: 'Venda', qtd: 4, operador: 'BIA', client_id: 'v' + i });
  const rs = await disputa('correção x venda', ...ordem(corrige, vende));
  const [correcao, venda] = resumo(rs);
  const lotes = await a.all('SELECT lote, qtd FROM lotes ORDER BY id');
  const situacao = `correção ${correcao}, venda ${venda}, lotes ${JSON.stringify(lotes)}`;
  assert.ok(lotes.every(l => Number(l.qtd) >= 0), situacao);
  assert.ok(correcao === 'ok' || venda === 'ok', situacao);
  assert.equal(lotes.reduce((s, l) => s + Number(l.qtd), 0), venda === 'ok' ? 6 : 10, 'unidade vendida não pode voltar: ' + situacao);
  assert.deepEqual(await a.all(`SELECT l.id, l.qtd, COALESCE(SUM(e.delta),0)::int AS movimentos FROM lotes l LEFT JOIN eventos e ON e.lote_id=l.id AND e.desfeito=0
    GROUP BY l.id HAVING l.qtd <> COALESCE(SUM(e.delta),0)`), [], situacao);
  return [correcao, venda];
}));

// ---------- 5. compilação 2: destino que ainda não existe (B04) ----------
const L = (lote, mais = {}) => ({ ean: EAN, nome: 'FICTÍCIO', lote, validade: VALIDADE, endereco: '1-A-1', ...mais });
const recebe = (db, lote, qtd, mais) => S.leitura(db, { ...L(lote, mais), tipo: 'RECEBIMENTO', qtd, operador: 'BIA' });
const idDe = async lote => Number((await a.get('SELECT id FROM lotes WHERE lote=? ORDER BY id LIMIT 1', [lote])).id);
async function partida({ i2 = false } = {}) {      // L1 com 10 recebidas e conferidas na linha i1
  await recebe(a, 'L1', 10);
  const c = await C.abrir(a, { tipo: 'VALIDADE', operador: 'ANA' }), le = (cid, lote, qtd, mais) => C.adicionarItem(a, c.id, { ...L(lote), qtd, client_id: cid, ...mais }, 'ANA');
  await le('i1', 'L1', 10); if (i2) await le('i2', 'L2', 4, { modo: 'novo' });
  const l1 = await idDe('L1');
  return { c, le, l1, corrige: (db = a, mais = {}) => C.editarItem(db, c.id, 'i1', { lote: 'L2', modo: 'corrigir', lote_id: l1, ...mais }, 'ANA') };
}
const saldos = async () => Object.fromEntries((await a.all('SELECT lote, SUM(qtd)::int AS q FROM lotes GROUP BY lote HAVING SUM(qtd)<>0 ORDER BY lote')).map(l => [l.lote, l.q]));
async function fecham(contexto) {
  assert.deepEqual(await a.all('SELECT id FROM lotes WHERE qtd<0'), [], contexto);
  assert.deepEqual(await a.all(`SELECT l.lote, l.qtd, COALESCE(SUM(e.delta),0)::int AS movimentos FROM lotes l LEFT JOIN eventos e ON e.lote_id=l.id AND e.desfeito=0 GROUP BY l.id HAVING l.qtd <> COALESCE(SUM(e.delta),0)`), [], 'saldo e histórico não fecham: ' + contexto);
}
// para a conexão no primeiro comando que casa com `re` e só segue quando `solta` for chamada
function barreira(db, re) {
  const tx = db.tx; let chegou, solta, usada = false; const parou = new Promise(ok => { chegou = ok; }), livre = new Promise(ok => { solta = ok; });
  db.tx = fn => tx(t => { for (const k of ['get', 'all', 'run']) { const f = t[k]; t[k] = async (q, p) => { const r = await f(q, p); if (!usada && re.test(q)) { usada = true; chegou(r); await livre; } return r; }; } return fn(t); });
  return { parou, solta, tira: () => { db.tx = tx; } };
}

caso('B04: recebimento confirmado depois da consulta que não achou o destino: a correção é recusada e nada se perde', async () => {
  for (const mais of [{}, { modo: 'novo', lote_id: undefined }]) {
    await limpa(); const m = await partida(), pausa1 = barreira(a, /^SELECT id FROM lotes WHERE ean=/);
    try {
      const correcao = m.corrige(a, mais).then(() => 'ok', e => e.status);
      assert.equal(await pausa1.parou, null, 'a consulta ainda não via o destino');
      await recebe(b, 'L2', 4); pausa1.solta();
      assert.equal(await correcao, 409); assert.deepEqual(await saldos(), { L1: 10, L2: 4 }); await fecham('B04');
    } finally { pausa1.solta(); pausa1.tira(); }
  }
});
caso('B04, ordem inversa: o recebimento espera a correção terminar e soma depois dela', async () => {
  await limpa(); const m = await partida(), p = barreira(a, /INSERT INTO lotes/);
  try {
    const correcao = m.corrige(); await p.parou;
    let chegou = false; const entrada = recebe(b, 'L2', 4).then(() => { chegou = true; });
    await pausa(250); assert.equal(chegou, false, 'o recebimento devia estar esperando'); p.solta();
    await Promise.all([correcao, entrada]); assert.deepEqual(await saldos(), { L2: 14 }); await fecham('B04 inverso');
  } finally { p.solta(); p.tira(); }
});
caso('B04: destino que existe zerado e dois aparelhos criando o mesmo destino', () => rodadas(async (i, ordem) => {
  const m = await partida(), zerado = i % 4 > 1;
  if (zerado) { await recebe(a, 'L2', 1); await S.leitura(a, { tipo: 'BAIXA', motivo: 'Venda', qtd: 1, lote_id: await idDe('L2'), operador: 'BIA' }); }
  const rs = await disputa('criação dupla', ...ordem(() => m.corrige(), () => recebe(b, 'L2', 4))), [x, y] = resumo(rs), s = await saldos();
  assert.equal(y, 'ok'); assert.deepEqual(s, x === 'ok' ? { L2: 14 } : { L1: 10, L2: 4 }, JSON.stringify([x, y, s])); await fecham('criação dupla');
  return [zerado ? 'zerado' : 'novo', x, y];
}));

caso('B03: o mesmo pedido pelas duas conexões vale uma vez, e leitura posterior nunca volta atrás', () => rodadas(async (i, ordem) => {
  const m = await partida(), id = { edicao_id: 'ed-' + i, qtd_vista: 10 };
  const rs = await disputa('repetição', ...ordem(() => m.corrige(a, id), () => m.corrige(b, id))); assert.deepEqual(resumo(rs), ['ok', 'ok']); assert.deepEqual(await saldos(), { L2: 10 });
  assert.equal(rs.filter(r => r.value.repetido).length, 1); assert.equal(await contar("SELECT COUNT(*) n FROM eventos WHERE tipo='AJUSTE' AND desfeito=0"), 1);
  const r2 = await disputa('repetição x leitura', ...ordem(() => m.le('i3', 'L2', 3), () => m.corrige(b, id))); assert.deepEqual(resumo(r2), ['ok', 'ok']); assert.deepEqual(await saldos(), { L2: 13 }); await fecham('repetição');
  return resumo(r2);
}));

// ---------- 6. a correção contra cada operação da loja ----------
const quantos = async lote => Number((await a.get('SELECT COALESCE(SUM(qtd),0) AS n FROM lotes WHERE lote=?', [lote])).n);
const RIVAIS = {
  'venda do lote antigo': { faz: m => S.leitura(b, { tipo: 'BAIXA', motivo: 'Venda', qtd: 4, lote_id: m.l1, operador: 'BIA' }), soma: -4 },
  'recebimento no lote antigo': { faz: () => recebe(b, 'L1', 4), soma: 4 },
  'recebimento no destino': { faz: () => recebe(b, 'L2', 4), soma: 4 },
  'transferência do lote antigo': { faz: m => S.leitura(b, { tipo: 'TRANSFERENCIA', qtd: 3, lote_id: m.l1, endereco_destino: '1-A-2', operador: 'BIA' }), soma: 0 },
  'mistura com outro lote': { antes: () => recebe(a, 'L5', 5), faz: async m => S.misturar(b, { origem_id: await idDe('L5'), destino_id: m.l1, qtd: 2, operador: 'BIA' }), soma: 0, extra: 5 },
  'outra conferência lendo o lote antigo': { faz: async () => { const o = await C.abrir(b, { tipo: 'VALIDADE', operador: 'BIA' }); return C.adicionarItem(b, o.id, { ...L('L1'), qtd: 10, client_id: 'o1' }, 'BIA'); } },
  'outra conferência lendo o destino': { faz: async () => { const o = await C.abrir(b, { tipo: 'VALIDADE', operador: 'BIA' }); return C.adicionarItem(b, o.id, { ...L('L2'), qtd: 6, client_id: 'o2', modo: 'novo' }, 'BIA'); } },
  'mais uma leitura na mesma conferência': { faz: m => C.adicionarItem(b, m.c.id, { ...L('L2'), qtd: 3, client_id: 'i9', modo: 'novo' }, 'BIA'), soma: 3 },
  'outra edição da mesma linha': { faz: m => C.editarItem(b, m.c.id, 'i1', { qtd: 7, qtd_vista: 10 }, 'ANA') },
  'desfazer a leitura da linha': { faz: async m => S.desfazer(b, JSON.parse((await b.get("SELECT grupos FROM conferencia_itens WHERE client_id='i1'"))?.grupos || '["x"]')[0], 'BIA') },
  'remover a linha': { faz: m => C.removerItem(b, m.c.id, 'i1', 'ANA') },
  'apagar a conferência': { faz: m => C.apagar(b, m.c.id, { autor: 'ANA' }), soma: 0 },
  'fechar o módulo': { antes: () => recebe(a, 'L7', 2), faz: async m => { const f = await C.faltantes(b, m.c.id), x = f.modulos[0]?.faltam.find(l => l.lote === 'L7'); return C.resolverFaltantes(b, m.c.id, { itens: [{ lote_id: x.id, acao: 'nao_achei', visto_ate: x.visto_ate, qtd: x.qtd }] }, 'ANA'); }, extra: 2 },
};
for (const [nome, r] of Object.entries(RIVAIS)) for (const i2 of [false, true]) caso(`correção x ${nome}${i2 ? ', juntando linhas' : ''}`, () => rodadas(async (i, ordem) => {
  const inicio = 10 + (i2 ? 4 : 0) + (r.extra || 0); if (r.antes) await r.antes();
  const m = await partida({ i2 }), rs = await disputa(nome, ...ordem(() => m.corrige(), () => r.faz(m))), [x, y] = resumo(rs), s = await saldos(), ctx = JSON.stringify({ nome, i2, x, y, s });
  await fecham(ctx); assert.ok(x === 'ok' || y === 'ok', 'nenhuma das duas valeu: ' + ctx);
  if (r.soma !== undefined && nome !== 'apagar a conferência') assert.equal(Object.values(s).reduce((t, q) => t + q, 0), inicio + (y === 'ok' ? r.soma : 0), 'soma errada: ' + ctx);
  // duas pessoas lendo as mesmas unidades: nenhuma ordem pode deixar mais do que havia
  if (/^outra conferência/.test(nome)) assert.ok(Object.values(s).reduce((t, q) => t + q, 0) <= inicio, 'as mesmas unidades em dois lotes: ' + ctx);
  if (nome === 'apagar a conferência' && y === 'ok') assert.deepEqual(s, { L1: 10 }, ctx);
  // a conferência e o estoque contam a mesma coisa, a não ser que outra operação tenha mexido no lote depois
  if (x === 'ok' && y !== 'ok') assert.equal(await quantos('L2'), i2 ? 14 : 10, ctx);
  return [x, y];
}));

// ---------- 7. compilação 3: B06, B08, A04 e recusa no meio ----------
const edita = (db, c, d, ref = 'i1', quem = 'ANA') => C.editarItem(db, c.id, ref, d, quem);
const vende = (db, id, qtd) => S.leitura(db, { tipo: 'BAIXA', motivo: 'Venda', qtd, lote_id: id, operador: 'BIA' });
async function duasLinhas() {                      // L1 com 10 e L2 com 4 já na loja, as duas contadas (L2 primeiro)
  await recebe(a, 'L1', 10); await recebe(a, 'L2', 4);
  const c = await C.abrir(a, { tipo: 'VALIDADE', operador: 'ANA' }), le = (cid, lote, qtd) => C.adicionarItem(a, c.id, { ...L(lote), qtd, client_id: cid }, 'ANA');
  await le('i2', 'L2', 4); return { c, le, l1: await idDe('L1'), l2: await idDe('L2'), junta: { lote: 'L2', modo: 'corrigir', lote_id: await idDe('L1') } };
}
for (const [nome, mexe, soma] of [['venda de 2', m => vende(b, m.l2, 2), -2], ['venda das 4', m => vende(b, m.l2, 4), -4], ['recebimento de 3', () => recebe(b, 'L2', 3), 3]]) {
  caso(`B06: ${nome} no destino, já confirmado por outra conexão entre as duas contagens: 409 e nada muda`, async () => {
    await limpa(); const m = await duasLinhas(); await mexe(m); await m.le('i1', 'L1', 10); const antes = await saldos();
    for (const d of [{ lote: 'L2' }, m.junta, { lote: 'L2', modo: 'novo' }]) await assert.rejects(edita(a, m.c, d), e => e.status === 409 && !e.dados?.pergunta);
    assert.deepEqual(await saldos(), antes); await fecham(nome);
  });
  caso(`B06: ${nome} chega com a junção no meio: espera, e nenhuma unidade volta nem some`, async () => {
    await limpa(); const m = await duasLinhas(); await m.le('i1', 'L1', 10); const p = barreira(a, /FROM lotes WHERE id IN .*FOR UPDATE/);
    try {
      const junta = edita(a, m.c, m.junta); await p.parou; let chegou = false; const outro = mexe(m).then(() => { chegou = true; });
      await pausa(250); assert.equal(chegou, false, 'devia esperar a junção'); p.solta(); await Promise.all([junta, outro]);
      assert.deepEqual(await saldos(), { L2: 14 + soma }); await fecham(nome);
    } finally { p.solta(); p.tira(); }
  });
  caso(`B06: ${nome} e junção ao mesmo tempo`, () => rodadas(async (i, ordem) => {
    const m = await duasLinhas(); await m.le('i1', 'L1', 10);
    const r = resumo(await disputa(nome, ...ordem(() => edita(a, m.c, m.junta), () => mexe(m)))), s = await saldos();
    assert.equal(r[1], 'ok'); assert.equal(Object.values(s).reduce((x, y) => x + y, 0), 14 + soma, JSON.stringify([r, s])); await fecham(nome); return r;
  }));
}
caso('B08: dois aparelhos com a mesma tela: vale o primeiro, o outro recebe 409, nas duas ordens', () => rodadas(async (i, ordem) => {
  const m = await partida(), v = (await C.detalhe(a, m.c.id)).itens[0].versao, form = { qtd: 8, lote: 'L1', validade: VALIDADE, endereco: '1-A-1' };
  const r = resumo(await disputa('duas telas', ...ordem(() => m.corrige(a, { edicao_id: 'x' + i, qtd_vista: 10, versao_vista: v }), () => edita(b, m.c, { ...form, edicao_id: 'y' + i, qtd_vista: 10, versao_vista: v }, 'i1', i % 4 > 1 ? 'BIA' : 'ANA'))));
  assert.deepEqual([...r].map(String).sort(), ['409', 'ok']); assert.deepEqual(await saldos(), r[0] === 'ok' ? { L2: 10 } : { L1: 8 }); await fecham('duas telas'); return r;
}));
async function duasConferencias() {
  await recebe(a, 'L1', 10); await recebe(a, 'L3', 6);
  const abre = async (op, lote, qtd) => { const c = await C.abrir(a, { tipo: 'VALIDADE', operador: op }); await C.adicionarItem(a, c.id, { ...L(lote), qtd, client_id: 'l-' + lote }, op); return c; };
  const c1 = await abre('ANA', 'L1', 10), c2 = await abre('BIA', 'L3', 6);
  return { um: (db, d = {}) => edita(db, c1, { qtd: 9, edicao_id: 'mesmo', ...d }, 'l-L1', 'ANA'), dois: (db, d = {}) => edita(db, c2, { qtd: 5, edicao_id: 'mesmo', ...d }, 'l-L3', 'BIA'), c1, c2 };
}
for (const primeiro of ['um', 'dois']) caso(`A04: o mesmo identificador em duas conferências, ${primeiro} na frente: um efeito só, e quem venceu pode repetir`, async () => {
  await limpa(); const m = await duasConferencias(), segundo = primeiro === 'um' ? 'dois' : 'um', p = barreira(a, /INSERT INTO conferencia_ops/);
  try {
    const x = m[primeiro](a); await p.parou; let fim = false; const y = m[segundo](b).then(() => 'ok', e => e).finally(() => { fim = true; });
    await pausa(250); assert.equal(fim, false, 'o segundo espera a reserva do primeiro'); p.solta(); await x; const e = await y;
    assert.equal(e.status, 409); assert.ok(!/ANA|BIA|L1|L3/.test(e.message + JSON.stringify(e.dados || {})), 'nada da outra conta aparece');
    assert.deepEqual(await saldos(), primeiro === 'um' ? { L1: 9, L3: 6 } : { L1: 10, L3: 5 }); assert.equal((await m[primeiro](b)).repetido, true); await assert.rejects(m[segundo](a), { status: 409 }); await fecham('A04');
  } finally { p.solta(); p.tira(); }
});
caso('A04: se quem reservou foi recusado, o outro usa o identificador; leitura com o mesmo código não se perde calada', async () => {
  await limpa(); const m = await duasConferencias(), p = barreira(a, /INSERT INTO conferencia_ops/);
  try {
    const x = m.um(a, { versao_vista: '9.velha' }).then(() => 'ok', e => e.status); await p.parou; const y = m.dois(b); p.solta(); assert.equal(await x, 409); await y; assert.deepEqual(await saldos(), { L1: 10, L3: 5 });
    await assert.rejects(C.adicionarItem(a, m.c1.id, { ...L('L1'), qtd: 1, client_id: 'ed:mesmo' }, 'ANA'), { status: 409 }); await assert.rejects(C.adicionarItem(a, m.c1.id, { ...L('L1'), qtd: 1, client_id: 'l-L3' }, 'ANA'), { status: 409 });
    await assert.rejects(m.dois(a, { qtd: 4 }), { status: 409 }); assert.deepEqual(await saldos(), { L1: 10, L3: 5 }); await fecham('A04 recusado');
  } finally { p.solta(); p.tira(); }
});
caso('A04: dois identificadores iguais ao mesmo tempo, sem barreira', () => rodadas(async (i, ordem) => {
  const m = await duasConferencias(), r = resumo(await disputa('mesmo id', ...ordem(() => m.um(a), () => m.dois(b))));
  assert.deepEqual([...r].map(String).sort(), ['409', 'ok']); await fecham('mesmo id'); return r;
}));
caso('falha no meio da correção: nada fica pela metade e o identificador continua livre', async () => {
  for (const re of [/^UPDATE conferencia_itens/, /^DELETE FROM conferencia_itens/, /^UPDATE conferencia_ops/, /^INSERT INTO eventos/]) {
    await limpa(); const m = await duasLinhas(); await m.le('i1', 'L1', 10); const tudo = async () => JSON.stringify([await saldos(), await a.all('SELECT id, desfeito, delta FROM eventos ORDER BY id'), await a.all('SELECT * FROM conferencia_itens ORDER BY id'), await a.all('SELECT * FROM conferencia_ops ORDER BY client_id')]);
    const antes = await tudo(), tx = a.tx, d = { ...m.junta, edicao_id: 'cai' };
    a.tx = fn => tx(t => { for (const k of ['get', 'run']) { const f = t[k]; t[k] = (q, p) => { if (re.test(q)) throw new Error('queda simulada'); return f(q, p); }; } return fn(t); });
    try { await assert.rejects(edita(a, m.c, d), /queda simulada/); } finally { a.tx = tx; }
    assert.equal(await tudo(), antes, String(re)); await edita(a, m.c, d); assert.deepEqual(await saldos(), { L2: 14 }); await fecham(String(re));
  }
});
