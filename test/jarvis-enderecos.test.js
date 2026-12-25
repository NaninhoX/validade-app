'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
for (const k of ['DATABASE_URL', 'POSTGRES_URL', 'VERCEL', 'SESSION_SECRET', 'STOCKFLOW_LOJA', 'ADMIN_INICIAL', 'REQUIRE_LOGIN', 'DEMO', 'DEMO_INICIAL']) delete process.env[k];
process.env.PGLITE_DIR = 'memory://';
const S = require('../lib/service'), C = require('../lib/personalizacao'), U = require('../lib/util');
const { obter } = require('../lib/db');
const { handler } = require('../lib/app');
const ean = '7891000000017';
const validadeFutura = () => U.hojeISO(new Date(Date.now() + 50 * 864e5));
const pedido = (endereco, mais = {}) => ({
  tipo: 'RECEBIMENTO', ean, nome: 'Sabonete fictício', lote: 'A', validade: validadeFutura(), qtd: 5,
  endereco, operador: 'TESTE', ...mais,
});
let db;
test.before(async () => { db = await obter(); });
test.beforeEach(async () => {
  await db.run('TRUNCATE config, planogramas, produtos, lotes, eventos, precos_historico RESTART IDENTITY');
  U.setAreas([19], [9, 10]);
});
test.after(() => db?.close());
const iniciar = () => C.iniciar(db, { gondolas: 3, lados: 'AB', modulos: 3 });
const recebe = (endereco, mais) => S.leitura(db, pedido(endereco, mais));
const saldos = async () => (await db.all('SELECT endereco, qtd FROM lotes WHERE qtd>0 ORDER BY endereco')).map(l => [l.endereco, l.qtd]);

test('a API não cria produto, lote ou evento para uma gôndola inexistente da loja nova', async () => {
  await iniciar();
  const srv = http.createServer((q, r) => handler(q, r));
  await new Promise((ok, erro) => srv.once('error', erro).listen(0, '127.0.0.1', ok));
  try {
    const enviar = body => fetch('http://127.0.0.1:' + srv.address().port + '/api/leituras', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'validade' }, body: JSON.stringify(body),
    });
    const recusa = await enviar(pedido('4-A-1', { client_id: 'endereco-inexistente' }));
    assert.equal(recusa.status, 409);
    assert.match((await recusa.json()).erro, /4-A-1.*mapa atual/);
    for (const tabela of ['produtos', 'lotes', 'eventos']) assert.equal((await db.get('SELECT COUNT(*) AS n FROM ' + tabela)).n, 0);
    const recebido = await enviar(pedido('3-A-3', { client_id: 'endereco-existente' }));
    assert.equal(recebido.status, 200);
    assert.equal((await recebido.json()).lote.endereco, '3-A-3');
  } finally { await new Promise(ok => srv.close(ok)); }
});

test('endereços novos respeitam lado, módulo por lado, ponta e pallet cadastrados', async () => {
  await iniciar();
  const cfg = await S.getGondolasCfg(db);
  cfg[1] = { ...cfg[1], porLado: { A: 10, B: 2 }, pontas: 'PEPD' };
  cfg[2].lados = 'A';
  cfg[3] = { tipo: 'area', pallets: [{ id: 1 }, { id: 4 }] };
  await S.salvarEstrutura(db, cfg);
  // Uma visão antiga do mapa não pode validar nem invalidar destinos da loja universal.
  U.setAreas([19], [9, 10]);
  for (const end of ['1-A-10', '1-B-2', '1-PE', '1-PD-2', '2-F', '3', '3-P4']) {
    assert.equal((await recebe(end)).lote.endereco, end);
  }
  for (const end of ['1-B-3', '2-B-1', '2-A-4', '3-P2', '3-A-1']) {
    await assert.rejects(recebe(end), { status: 409 });
  }
  for (const end of ['1-A-11', '1-F', '2-PE']) await assert.rejects(recebe(end), { status: 400 });
  assert.equal((await saldos()).length, 7);
});

test('histórico pode ser contado, baixado e movido para um endereço válido, mas não recebe estoque novo', async () => {
  await iniciar();
  const ghost = '5-A-1';
  const salvo = await recebe('1-A-1');
  await db.run('UPDATE lotes SET endereco=? WHERE id=?', [ghost, salvo.lote.id]); // simula dado anterior à regra
  await assert.rejects(recebe(ghost), { status: 409 });
  await assert.rejects(recebe(null, { lote_id: salvo.lote.id }), { status: 409 });
  await assert.rejects(recebe('2-B-4', { tipo: 'CONTAGEM', lote: 'NOVO' }), { status: 409 });
  const mover = { tipo: 'TRANSFERENCIA', lote_id: salvo.lote.id, operador: 'TESTE', qtd: 2 };
  await assert.rejects(S.leitura(db, { ...mover, endereco_destino: '2-A-4' }), { status: 409 });
  assert.deepEqual(await saldos(), [[ghost, 5]]);
  await S.leitura(db, pedido(ghost, { tipo: 'CONTAGEM', qtd: 4 }));
  await S.leitura(db, pedido(ghost, { tipo: 'BAIXA', motivo: 'Venda', qtd: 1 }));
  await S.leitura(db, { ...mover, endereco_destino: '3-A-2' });
  assert.deepEqual(await saldos(), [['3-A-2', 2], [ghost, 1]]);
});

test('nova remessa sem endereço autorizado continua disponível e legado não vira universal', async () => {
  await iniciar();
  assert.equal((await recebe('', { sem_endereco: true })).lote.endereco, '');
  await assert.rejects(recebe('', { lote: 'NÃO-AUTORIZADO' }), { status: 400 });
  await db.run('TRUNCATE config, lotes, eventos');
  U.setAreas([19], [9, 10]);
  assert.equal((await recebe('18-B-7')).lote.endereco, '18-B-7');
  assert.equal((await recebe('10-PD')).lote.endereco, '10-PD');
  assert.equal((await recebe('19-P12')).lote.endereco, '19-P12');
});

test('reduzir estrutura e receber ao mesmo tempo nunca deixa o estoque fora do mapa', async () => {
  await iniciar();
  const cfg = await S.getGondolasCfg(db);
  cfg[1].modulos = 2;
  const resultados = await Promise.allSettled([S.salvarEstrutura(db, cfg), recebe('1-A-3')]);
  const [mudou, entrou] = resultados.map(x => x.status === 'fulfilled');
  assert.notEqual(mudou, entrou);
  assert.equal(resultados.find(x => x.status === 'rejected').reason.status, 409);
  assert.equal((await S.getGondolasCfg(db))[1].modulos, mudou ? 2 : 3);
  assert.deepEqual(await saldos(), entrou ? [['1-A-3', 5]] : []);
});

test('misturar caixas não leva estoque para um endereço histórico de outra gôndola', async () => {
  await iniciar();
  const origem = (await recebe('1-A-1')).lote;
  const destino = (await recebe('2-A-1', { lote: 'B' })).lote;
  await db.run('UPDATE lotes SET endereco=? WHERE id=?', ['5-A-1', destino.id]); // simula dado anterior à regra
  const mistura = { origem_id: origem.id, destino_id: destino.id, qtd: 1, operador: 'TESTE', client_id: 'mistura-historico' };
  await assert.rejects(S.misturar(db, mistura), { status: 409 });
  assert.deepEqual(await saldos(), [['1-A-1', 5], ['5-A-1', 5]]);
  await S.misturar(db, { ...mistura, origem_id: destino.id, destino_id: origem.id });
  assert.deepEqual(await saldos(), [['1-A-1', 6], ['5-A-1', 4]]);
});

test('reenvio do mesmo client_id não duplica nem deixa de confirmar após o endereço sair do mapa', async () => {
  await iniciar();
  const entrada = pedido('1-A-3', { client_id: 'confirmacao-historica' });
  const salvo = await S.leitura(db, entrada);
  await S.leitura(db, { tipo: 'BAIXA', lote_id: salvo.lote.id, qtd: 5, motivo: 'Venda', operador: 'TESTE' });
  const cfg = await S.getGondolasCfg(db);
  cfg[1].modulos = 2;
  await S.salvarEstrutura(db, cfg);
  const reenvio = await S.leitura(db, entrada);
  assert.equal(reenvio.duplicado, true);
  assert.equal(reenvio.grupo, salvo.grupo);
  await assert.rejects(S.leitura(db, { ...entrada, client_id: 'estoque-novo-fora-do-mapa' }), { status: 409 });
  assert.deepEqual(await saldos(), []);
  assert.equal((await db.get('SELECT COUNT(*) AS n FROM eventos')).n, 2);
});

test('contagem e ajuste não recriam saldo em um módulo retirado; redução e conferência sem aumento continuam', async () => {
  await iniciar();
  const salvo = await recebe('1-A-3');
  const ajustar = (tipo, qtd, mais = {}) => S.leitura(db, { tipo, qtd, lote_id: salvo.lote.id, operador: 'TESTE', ...mais });
  // Simula lote pré-regra em endereço já ausente, mas com mercadoria a sanear.
  await db.run('UPDATE lotes SET endereco=? WHERE id=?', ['1-A-4', salvo.lote.id]);
  await assert.rejects(ajustar('CONTAGEM', 6), { status: 409 });
  await ajustar('CONTAGEM', 5);
  await ajustar('AJUSTE', 3);
  await ajustar('CONTAGEM', 0);
  await assert.rejects(ajustar('AJUSTE', 3), { status: 409 });
  await assert.rejects(S.leitura(db, pedido('1-A-4', { tipo: 'CONTAGEM', qtd: 1 })), { status: 409 });
  assert.deepEqual(await saldos(), []);
});

test('desfazer uma baixa não pode repor saldo em módulo removido', async () => {
  await iniciar();
  const salvo = await recebe('1-A-3');
  const venda = await S.leitura(db, { tipo: 'BAIXA', lote_id: salvo.lote.id, qtd: 5, motivo: 'Venda', operador: 'TESTE' });
  const cfg = await S.getGondolasCfg(db);
  cfg[1].modulos = 2;
  await S.salvarEstrutura(db, cfg);
  await assert.rejects(S.desfazer(db, venda.grupo, 'TESTE'), { status: 409 });
  assert.deepEqual(await saldos(), []);
  assert.equal((await db.get('SELECT desfeito FROM eventos WHERE grupo=?', [venda.grupo])).desfeito, 0);
});

test('desfazer transferência para origem que saiu do mapa recusa e não esvazia o destino', async () => {
  await iniciar();
  const origem = await recebe('1-A-3');
  const transf = await S.leitura(db, { tipo: 'TRANSFERENCIA', lote_id: origem.lote.id, endereco_destino: '2-B-2', qtd: 5, operador: 'TESTE' });
  const cfg = await S.getGondolasCfg(db);
  cfg[1].modulos = 2;
  await S.salvarEstrutura(db, cfg);
  await assert.rejects(S.desfazer(db, transf.grupo, 'TESTE'), { status: 409 });
  assert.deepEqual(await saldos(), [['2-B-2', 5]]);
  assert.equal((await db.get('SELECT COUNT(*) AS n FROM eventos WHERE grupo=? AND desfeito=0', [transf.grupo])).n, 2);
});
