'use strict';
// Prova em duas conexões reais. Só executar contra cluster descartável local e DB jarvis_enderecos_teste.
// Variável separada da suíte sf030-postgres para evitar TRUNCATE concorrente entre arquivos.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const url = process.env.PG_ENDERECOS_TESTE_URL;
for (const k of ['DATABASE_URL', 'POSTGRES_URL', 'VERCEL', 'SESSION_SECRET', 'STOCKFLOW_LOJA', 'ADMIN_INICIAL', 'REQUIRE_LOGIN', 'DEMO', 'DEMO_INICIAL']) delete process.env[k];
if (url) {
  const u = new URL(url);
  if (u.protocol !== 'postgres:' || u.hostname !== '127.0.0.1' || !u.port || u.pathname !== '/jarvis_enderecos_teste' || u.search || u.hash)
    throw new Error('PG_ENDERECOS_TESTE_URL precisa apontar para 127.0.0.1 com porta explícita e banco jarvis_enderecos_teste');
}
const S = require('../lib/service'), C = require('../lib/personalizacao'), U = require('../lib/util');
const { open } = require('../lib/db');
const EAN = '7891000000017', validade = '2030-10-10', operador = 'TESTE';
const caso = (nome, fn) => test(nome, { skip: url ? false : 'defina PG_ENDERECOS_TESTE_URL' }, fn);
let a, b;
if (url) {
  test.before(async () => {
    a = await open({ url }); b = await open({ url });
    const pa = await a.get('SELECT pg_backend_pid() AS pid, current_database() AS db');
    const pb = await b.get('SELECT pg_backend_pid() AS pid, current_database() AS db');
    assert.equal(pa.db, 'jarvis_enderecos_teste');
    assert.equal(pb.db, pa.db);
    assert.notEqual(pa.pid, pb.pid);
    console.log('# ' + (await a.get('SELECT version() AS v')).v);
    console.log('# sessões PostgreSQL independentes ' + pa.pid + ' / ' + pb.pid);
  });
  test.after(async () => { await a?.close(); await b?.close(); });
}
const pausa = ms => new Promise(ok => setTimeout(ok, ms));
const pedidos = () => ({ ean: EAN, nome: 'PRODUTO FICTÍCIO', lote: 'L-TESTE', qtd: 5, validade, operador });
const recebe = (db, endereco, mais = {}) => S.leitura(db, { ...pedidos(), tipo: 'RECEBIMENTO', endereco, ...mais });
async function preparar() {
  await a.run('TRUNCATE produtos, lotes, eventos, config, planogramas, planograma_feitos, conferencias, conferencia_itens, conferencia_ops, produto_codigos, precos_historico RESTART IDENTITY');
  await C.iniciar(a, { gondolas: 3, lados: 'AB', modulos: 3 });
}
async function saldo() {
  const rows = await a.all('SELECT endereco, qtd FROM lotes WHERE qtd>0 ORDER BY endereco');
  return rows.map(l => [l.endereco, Number(l.qtd)]);
}
async function confere() {
  const perdas = await a.all('SELECT l.id FROM lotes l LEFT JOIN eventos e ON e.lote_id=l.id AND e.desfeito=0 GROUP BY l.id HAVING l.qtd<>COALESCE(SUM(e.delta),0) OR l.qtd<0');
  assert.deepEqual(perdas, []);
  const incoerentes = await a.all('SELECT id FROM eventos WHERE qtd_antes + delta <> qtd_depois');
  assert.deepEqual(incoerentes, []);
}
async function disputa(i, muda, movimenta) {
  // Alterna o início e um pequeno atraso: o segundo processo deve ver a configuração já confirmada.
  const demora = 20 + (i % 3) * 10;
  const rs = await Promise.allSettled(i % 2 ? [pausa(demora).then(muda), movimenta()] : [muda(), pausa(demora).then(movimenta)]);
  for (const r of rs) if (r.status === 'rejected') assert.equal(r.reason.status, 409, r.reason.stack);
  assert.notEqual(rs[0].status, rs[1].status);
  await confere();
  return rs[0].status === 'fulfilled';
}
caso('PG real: reduzir módulo ocupado por chegada concorrente nunca grava endereço ausente', async () => {
  const vencedores = new Set();
  for (let i = 0; i < 8; i++) {
    await preparar();
    const cfg = await S.getGondolasCfg(a); cfg[1].modulos = 2;
    const mudou = await disputa(i, () => S.salvarEstrutura(a, cfg), () => recebe(b, '1-A-3'));
    vencedores.add(mudou);
    assert.equal((await S.getGondolasCfg(b))[1].modulos, mudou ? 2 : 3);
    assert.deepEqual(await saldo(), mudou ? [] : [['1-A-3', 5]]);
  }
  assert.equal(vencedores.size, 2, 'ambas as ordens de confirmação exercitadas');
});
caso('PG real: retirar pallet vazio contra transferência, conserva unidades e mapa', async () => {
  const vencedores = new Set();
  for (let i = 0; i < 8; i++) {
    await preparar();
    const cfg = await S.getGondolasCfg(a); cfg[3] = { tipo: 'area', pallets: [{ id: 1 }, { id: 2 }] };
    await S.salvarEstrutura(a, cfg);
    const origem = (await recebe(a, '1-A-1')).lote;
    cfg[3].pallets = [{ id: 1 }];
    const mudou = await disputa(i, () => S.salvarEstrutura(a, cfg), () => S.leitura(b, {
      tipo: 'TRANSFERENCIA', lote_id: origem.id, endereco_destino: '3-P2', qtd: 2, operador,
    }));
    vencedores.add(mudou);
    assert.deepEqual(await saldo(), mudou ? [['1-A-1', 5]] : [['1-A-1', 3], ['3-P2', 2]]);
    assert.equal((await S.getGondolasCfg(b))[3].pallets.length, mudou ? 1 : 2);
  }
  assert.equal(vencedores.size, 2);
});
caso('PG real: retirar origem zerada versus desfazer transferência não duplica nem perde', async () => {
  const vencedores = new Set();
  for (let i = 0; i < 8; i++) {
    await preparar();
    const origem = (await recebe(a, '1-A-3')).lote;
    const mov = await S.leitura(a, { tipo: 'TRANSFERENCIA', lote_id: origem.id, endereco_destino: '2-A-1', qtd: 5, operador });
    const cfg = await S.getGondolasCfg(a); cfg[1].modulos = 2;
    const mudou = await disputa(i, () => S.salvarEstrutura(a, cfg), () => S.desfazer(b, mov.grupo, operador));
    vencedores.add(mudou);
    assert.deepEqual(await saldo(), mudou ? [['2-A-1', 5]] : [['1-A-3', 5]]);
    assert.equal((await S.getGondolasCfg(b))[1].modulos, mudou ? 2 : 3);
  }
  assert.equal(vencedores.size, 2);
});
caso('PG real: reativar lote zerado por contagem versus retirar módulo, sem estoque órfão', async () => {
  const vencedores = new Set();
  for (let i = 0; i < 8; i++) {
    await preparar();
    const l = (await recebe(a, '1-A-3')).lote;
    await S.leitura(a, { tipo: 'BAIXA', lote_id: l.id, motivo: 'Venda', qtd: 5, operador });
    const cfg = await S.getGondolasCfg(a); cfg[1].modulos = 2;
    const mudou = await disputa(i, () => S.salvarEstrutura(a, cfg), () => S.leitura(b, { tipo: 'CONTAGEM', lote_id: l.id, qtd: 5, operador }));
    vencedores.add(mudou);
    assert.deepEqual(await saldo(), mudou ? [] : [['1-A-3', 5]]);
    assert.equal((await S.getGondolasCfg(b))[1].modulos, mudou ? 2 : 3);
  }
  assert.equal(vencedores.size, 2);
});
caso('PG real: reenvio simultâneo e após a retirada do endereço não duplica', async () => {
  await preparar();
  const body = { ...pedidos(), tipo: 'RECEBIMENTO', endereco: '1-A-3', client_id: 'um-so-pedido' };
  const [x,y] = await Promise.all([S.leitura(a,body), S.leitura(b,body)]);
  assert.equal(x.grupo, y.grupo);
  assert.equal([x,y].filter(r=>r.duplicado === true).length, 1);
  assert.deepEqual(await saldo(), [['1-A-3', 5]]);
  const l = await a.get("SELECT id FROM lotes WHERE endereco='1-A-3'");
  await S.leitura(a, { tipo: 'BAIXA', lote_id: l.id, motivo: 'Venda', qtd: 5, operador });
  const cfg = await S.getGondolasCfg(a); cfg[1].modulos = 2;
  await S.salvarEstrutura(a,cfg);
  const r = await S.leitura(b,body);
  assert.equal(r.duplicado,true);
  assert.equal(r.grupo,x.grupo);
  assert.deepEqual(await saldo(),[]);
  await confere();
});
