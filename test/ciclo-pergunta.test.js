'use strict';
// V-78 Pergunta do Dia: uma por dia, o lote que mais pesa, sem repetir em 14 dias, e nada muda no estoque.
const { test } = require('node:test');
const assert = require('node:assert/strict');
process.env.PGLITE_DIR = 'memory://';
for (const v of ['DATABASE_URL', 'POSTGRES_URL', 'VERCEL', 'STOCKFLOW_LOJA', 'SESSION_SECRET', 'ADMIN_INICIAL', 'REQUIRE_LOGIN']) delete process.env[v];
const { obter } = require('../lib/db');
const S = require('../lib/service');
const U = require('../lib/util');
const C = require('../lib/ciclo');
const PD = require('../lib/ciclo/pergunta');

const E1 = '7891000000017', E2 = '7891000000024', E3 = '7891000000031';
const mais = d => U.hojeISO(new Date(Date.now() + d * 864e5));
const atras = d => new Date(Date.now() - d * 864e5).toISOString();
let db, n = 0;
async function zera({ ligada = true } = {}) {
  db ||= await obter();
  await db.run('TRUNCATE produtos, lotes, eventos, usuarios, config, ciclo_perguntas RESTART IDENTITY');
  for (const [ean, nome, preco] of [[E1, 'RAÇÃO A', 100], [E2, 'AREIA B', 20], [E3, 'PETISCO C', 5]]) await S.upsertProduto(db, { ean, nome, preco });
  if (ligada) await C.mudaChaves(db, { pergunta: true });
}
test.after(() => db?.close());

const op = 'ANA';
const le = d => S.leitura(db, { operador: op, ...d });
// lote recebido há `dias` dias (o app não o vê desde então)
async function lote({ ean = E1, nome = 'L1', validade = mais(20), endereco = '3-B-2', qtd = 10, dias = 100, ...resto } = {}) {
  const id = (await le({ tipo: 'RECEBIMENTO', ean, lote: nome, validade, endereco, qtd, ...resto })).lote.id;
  if (dias) await db.run('UPDATE eventos SET ts=? WHERE lote_id=?', [atras(dias), id]);
  return id;
}
const linha = () => db.get('SELECT * FROM ciclo_perguntas ORDER BY dia DESC LIMIT 1');
const responde = (resposta, extra = {}) => PD.responder(db, { dia: U.hojeISO(), resposta, client_id: 'c' + ++n, por: op, ...extra });
const foto = async () => JSON.stringify(await Promise.all(['produtos', 'lotes', 'eventos', 'usuarios', 'config'].map(t => db.all(`SELECT * FROM ${t} ORDER BY 1`))));
const recusa = (p, status) => assert.rejects(p, e => e.status === status);
const rota = (metodo, caminho) => C.ROTAS.find(([m, re]) => m === metodo && re.test(caminho));

test('desligada não pergunta nada nem grava; ligar faz aparecer', async () => {
  await zera({ ligada: false }); await lote();
  assert.equal(await PD.doDia(db), null);
  assert.equal(await linha(), null);
  await recusa(responde('sim'), 409);
  await C.mudaChaves(db, { pergunta: true });
  assert.equal((await PD.doDia(db)).lote, 'L1');
});

test('uma por dia, a mesma para todos, mesmo com pedidos juntos', async () => {
  await zera(); await lote(); await lote({ ean: E2, nome: 'L2', endereco: '3-A-1' });
  const todos = await Promise.all(Array.from({ length: 6 }, () => PD.doDia(db)));
  assert.equal((await db.get('SELECT COUNT(*) AS n FROM ciclo_perguntas')).n, 1);
  for (const p of todos) assert.deepEqual(p, todos[0]);
  await lote({ nome: 'CARO', qtd: 500 });        // entrou algo mais pesado: a de hoje não troca
  assert.deepEqual(await PD.doDia(db), todos[0]);
});

test('o dia vira no fuso da loja, não no do servidor', async t => {
  await zera(); await lote({ validade: '2027-03-20', dias: 0 }); await lote({ ean: E2, nome: 'L2', endereco: '3-A-1', validade: '2027-03-20', dias: 0 });
  await db.run('UPDATE eventos SET ts=?', ['2026-09-01T12:00:00.000Z']);
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2027-03-11T02:30:00Z') });      // 23h30 do dia 10 na loja
  const a = await PD.doDia(db);
  assert.equal(a.dia, '2027-03-10');
  t.mock.timers.setTime(Date.parse('2027-03-11T02:59:00Z'));
  assert.deepEqual(await PD.doDia(db), a);
  t.mock.timers.setTime(Date.parse('2027-03-11T03:01:00Z'));
  const b = await PD.doDia(db);
  assert.equal(b.dia, '2027-03-11');
  assert.notEqual(b.lote, a.lote);
  await recusa(PD.responder(db, { dia: a.dia, resposta: 'sim', client_id: 'ontem' }), 409);
});

test('escolhe pela dúvida vezes a consequência', async () => {
  const primeiro = async monta => { await zera(); await monta(); return (await PD.doDia(db))?.lote; };
  // mesma dúvida: mais dinheiro, depois mais perto de vencer, depois mais unidades
  assert.equal(await primeiro(async () => { await lote({ ean: E3, nome: 'BARATO', endereco: '3-A-1' }); await lote({ nome: 'CARO' }); }), 'CARO');
  assert.equal(await primeiro(async () => { await lote({ nome: 'LONGE', validade: mais(400), endereco: '3-A-1' }); await lote({ nome: 'PERTO' }); }), 'PERTO');
  assert.equal(await primeiro(async () => { await lote({ nome: 'POUCO', qtd: 2, endereco: '3-A-1' }); await lote({ nome: 'MUITO', qtd: 40 }); }), 'MUITO');
  // mesma consequência: há mais tempo sem ver
  assert.equal(await primeiro(async () => { await lote({ nome: 'RECENTE', dias: 40, endereco: '3-A-1' }); await lote({ nome: 'ANTIGO', dias: 80 }); }), 'ANTIGO');
  // validade a confirmar ganha de quem só está um pouco esquecido, e vira pergunta de validade
  assert.equal(await primeiro(async () => { await lote({ nome: 'VISTO', dias: 40, endereco: '3-A-1' }); await lote({ nome: 'PROV', validade: '', validade_confirmar: true, dias: 0 }); }), 'PROV');
  assert.equal((await PD.doDia(db)).tipo, 'validade');
  // histórico de divergência no endereço desempata
  assert.equal(await primeiro(async () => {
    await lote({ nome: 'CERTO', dias: 40, endereco: '3-A-1' }); await lote({ ean: E2, nome: 'ERRA', dias: 40, endereco: '4-A-1', qtd: 50 });
    for (let i = 0; i < 3; i++) await db.run("INSERT INTO eventos(ts,tipo,ean,endereco,delta) VALUES(?,'CONTAGEM',?,?,-1)", [atras(50), E3, '4-A-1']);
  }), 'ERRA');
});

test('sem dúvida que valha, não pergunta nada', async () => {
  await zera(); assert.equal(await PD.doDia(db), null);                  // loja vazia
  await lote({ dias: 0 });                                               // visto hoje
  await lote({ nome: 'L2', dias: 10, endereco: '3-A-1' });               // visto há pouco
  await lote({ ean: E3, nome: 'L3', validade: mais(900), qtd: 1, endereco: '3-A-2' });   // quase nada a perder
  const s = await lote({ nome: 'SEMEND', endereco: '4-A-1' });
  await db.run("UPDATE lotes SET endereco='' WHERE id=?", [s]);              // não há onde conferir
  assert.equal(await PD.doDia(db), null);
  assert.equal(await linha(), null);
});

test('loja sem preço nenhum ainda pergunta, pelas unidades', async () => {
  await zera(); await db.run('UPDATE produtos SET preco=NULL'); await lote({ qtd: 40 });
  assert.equal((await PD.doDia(db)).lote, 'L1');
});

test('o mesmo lote não volta em 14 dias', async () => {
  await zera(); await lote({ qtd: 100 }); await lote({ nome: 'L2', endereco: '3-A-1' });
  assert.equal((await PD.doDia(db)).lote, 'L1');
  await db.run('UPDATE ciclo_perguntas SET dia=?', [mais(-13)]);
  assert.equal((await PD.doDia(db)).lote, 'L2');
  await db.run('DELETE FROM ciclo_perguntas WHERE dia=?', [U.hojeISO()]);
  await db.run('UPDATE ciclo_perguntas SET dia=?', [mais(-14)]);
  assert.equal((await PD.doDia(db)).lote, 'L1');
});

test('lote que acabou, mudou de lugar, foi juntado ou já foi contado: some e não conta no acerto', async () => {
  const casos = {
    acabou: id => le({ tipo: 'BAIXA', lote_id: id, qtd: 10, motivo: 'Venda' }),
    mudou: id => le({ tipo: 'TRANSFERENCIA', lote_id: id, qtd: 10, endereco_destino: '4-A-1' }),
    juntado: async (id, outro) => S.misturar(db, { origem_id: id, destino_id: outro, qtd: 10, operador: op }),
    contado: id => le({ tipo: 'CONTAGEM', lote_id: id, qtd: 10 }),
    apagado: id => db.run('DELETE FROM lotes WHERE id=?', [id]),
  };
  for (const [nome, faz] of Object.entries(casos)) {
    await zera();
    const id = await lote({ qtd: 10 }), outro = await lote({ nome: 'L2', endereco: '3-B-2', qtd: 1, dias: 1 });
    assert.equal((await PD.doDia(db)).lote, 'L1', nome);
    await new Promise(ok => setTimeout(ok, 5));
    await faz(id, outro);
    assert.equal(await PD.doDia(db), null, nome);                        // e não sorteia outra no mesmo dia
    assert.deepEqual(await responde('nao_achei'), { ok: true, mudou: true }, nome);
    assert.equal((await linha()).valeu, null, nome);
  }
});

test('validade já confirmada antes da resposta encerra a pergunta', async () => {
  await zera();
  const id = await lote({ validade: '', validade_confirmar: true });
  assert.equal((await PD.doDia(db)).tipo, 'validade');
  await S.confirmarValidade(db, { lote_id: id, validade: mais(60), operador: op });
  assert.equal(await PD.doDia(db), null);
});

test('resposta grava uma vez; repetir o envio não duplica; nada fora de ciclo_perguntas muda', async () => {
  await zera(); await lote(); await PD.doDia(db);
  const antes = await foto();
  const envio = { resposta: 'nao', client_id: 'x1' };
  const [a, b] = await Promise.all([responde('nao', envio), responde('nao', envio)]);
  assert.equal([a, b].filter(r => r.duplicado).length, 1);
  assert.deepEqual(await responde('nao', envio), { ok: true, duplicado: true });
  await recusa(responde('sim', { client_id: 'x1' }), 409);              // mesmo envio, outra resposta
  await recusa(responde('sim'), 409);                                    // outro aparelho, depois
  const r = await linha();
  assert.deepEqual([r.resposta, r.por, r.valeu, r.client_id], ['nao', op, 1, 'x1']);
  assert.equal(await PD.doDia(db), null);
  assert.equal(await foto(), antes);
});

test('o que conta como pergunta que valeu', async () => {
  for (const [resposta, valeu] of [['sim', 0], ['nao', 1], ['nao_achei', 1], ['agora_nao', null]]) {
    await zera(); await lote(); await PD.doDia(db);
    await responde(resposta);
    assert.equal((await linha()).valeu, valeu, resposta);
  }
});

test('resposta inválida ou envio torto é recusado sem gravar', async () => {
  await zera(); await lote(); await PD.doDia(db);
  for (const ruim of [{ resposta: 'talvez' }, { resposta: null }, { resposta: ['sim'] }, { client_id: '' }, { client_id: 7 }, { client_id: 'x'.repeat(200) }, { dia: 'hoje' }, { dia: undefined }])
    await recusa(responde('sim', ruim), 400);
  await recusa(PD.responder(db), 400);
  await recusa(responde('sim', { dia: '2001-01-01' }), 404);
  assert.equal((await linha()).resposta, null);
});

test('acerto: antes de 30 respostas não dá para dizer', async () => {
  await zera();
  const poe = (i, valeu) => db.run("INSERT INTO ciclo_perguntas(dia,lote_id,ean,lote,validade,endereco,tipo,duvida,criada_em,resposta,valeu) VALUES(?,?,'1','L','2027-01-01','1-A-1','presenca',1,'x','sim',?)", [mais(-i), i, valeu]);
  for (let i = 1; i <= 29; i++) await poe(i, i <= 12 ? 1 : 0);
  await poe(40, null);
  assert.deepEqual(await PD.acerto(db), { pronto: false, casos: 29, faltam: 1 });
  await poe(30, 0);
  assert.deepEqual(await PD.acerto(db), { pronto: true, casos: 30, valeram: 12, pct: 40 });
});

test('rotas: histórico só para administrador, sem nome de quem respondeu; HTML no nome vai como texto', async () => {
  await zera(); await S.upsertProduto(db, { ean: E1, nome: '<img src=x onerror=alert(1)>', preco: 100 }); await lote();
  assert.equal(!!rota('GET', '/api/ciclo/pergunta')[2].admin, false);
  assert.equal(!!rota('POST', '/api/ciclo/pergunta/responder')[2].admin, false);
  assert.equal(rota('GET', '/api/ciclo/pergunta/historico')[2].admin, true);
  const { pergunta } = await rota('GET', '/api/ciclo/pergunta')[3]({ db });
  assert.match(pergunta.nome, /<img[^>]*onerror/i);
  await rota('POST', '/api/ciclo/pergunta/responder')[3]({ db, operador: 'BIA', body: { dia: pergunta.dia, resposta: 'sim', client_id: 'r1', por: 'OUTRA' } });
  assert.equal((await linha()).por, 'BIA');
  const h = await rota('GET', '/api/ciclo/pergunta/historico')[3]({ db });
  assert.equal(h.ultimas.length, 1);
  assert.doesNotMatch(JSON.stringify(h), /BIA|"por"/);
});

test('tela: tudo que vem do banco passa por esc e o cartão não rouba o foco', () => {
  const js = require('node:fs').readFileSync(require.resolve('../public/ciclo/pergunta.js'), 'utf8');
  for (const campo of ['p.nome', 'p.lote', 'p.endereco']) assert.ok(!js.includes('${' + campo + '}<') && js.includes(`esc(${campo})`), campo);
  assert.doesNotMatch(js, /\.focus\(|autofocus/);
  assert.match(js, /mousedown', e => e\.preventDefault/);
});

test('5 mil lotes: escolhe em tempo de tela', async () => {
  await zera();
  await db.run(`INSERT INTO lotes(ean,lote,validade,endereco,qtd,atualizado_em) SELECT ?, 'L' || i, ?, ((i % 18) + 1) || '-A-' || ((i % 5) + 1), 1 + i % 30, ? FROM generate_series(1,5000) i`, [E1, mais(45), atras(100)]);
  await db.run("INSERT INTO eventos(ts,tipo,lote_id,ean,lote,endereco,delta) SELECT ?, 'CONTAGEM', id, ean, lote, endereco, CASE WHEN id % 7 = 0 THEN -1 ELSE 0 END FROM lotes", [atras(60)]);
  const t0 = performance.now();
  const p = await PD.doDia(db);
  const t1 = performance.now();
  await PD.doDia(db);
  const t2 = performance.now();
  console.log(`5 mil lotes: escolher ${Math.round(t1 - t0)} ms; pedir de novo ${Math.round(t2 - t1)} ms`);
  assert.ok(p);
  assert.ok(t1 - t0 < 5000);
});
