'use strict';
// SF-047 A e B em PostgreSQL de verdade, com duas conexões. Só roda com PG_SF047_TESTE_URL num banco local descartável chamado sf047_teste.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const url = process.env.PG_SF047_TESTE_URL;
for (const k of ['DATABASE_URL', 'POSTGRES_URL', 'VERCEL', 'SESSION_SECRET', 'STOCKFLOW_LOJA', 'ADMIN_INICIAL', 'REQUIRE_LOGIN', 'DEMO', 'DEMO_INICIAL']) delete process.env[k];
if (url) {
  const u = new URL(url);
  if (u.protocol !== 'postgres:' || u.hostname !== '127.0.0.1' || !u.port || u.pathname !== '/sf047_teste' || u.search || u.hash)
    throw new Error('PG_SF047_TESTE_URL precisa apontar para 127.0.0.1, com porta, e banco sf047_teste');
}
const S = require('../lib/service'), C = require('../lib/personalizacao'), CF = require('../lib/conferencias');
const { open } = require('../lib/db');
const caso = (nome, fn) => test(nome, { skip: url ? false : 'defina PG_SF047_TESTE_URL' }, fn);
let a, b;
if (url) {
  test.before(async () => {
    a = await open({ url }); b = await open({ url });
    const [pa, pb] = [await a.get('SELECT pg_backend_pid() AS pid'), await b.get('SELECT pg_backend_pid() AS pid')];
    assert.notEqual(pa.pid, pb.pid);
    console.log('# ' + (await a.get('SELECT version() AS v')).v);
  });
  test.after(async () => { await a?.close(); await b?.close(); });
}
const preparar = async () => {
  await a.run('TRUNCATE produtos, lotes, eventos, config, planogramas, planograma_feitos, conferencias, conferencia_itens, conferencia_ops, produto_codigos, precos_historico RESTART IDENTITY');
  await C.iniciar(a, { gondolas: 3, lados: 'AB', modulos: 3 });
};
const pausa = ms => new Promise(ok => setTimeout(ok, ms));
const edita = (m, x) => {
  const gondolas = structuredClone(m.gondolas_cfg), layout = structuredClone(m.layout);
  gondolas[3].modulos = x; layout.gondolas[0].x = 100 + x;
  return { revisao: m.revisao_mapa, dimensoes: { ...m.dimensoes, modulo_c: 100 + x }, gondolas, layout };
};
const coerente = m => { const x = m.dimensoes.modulo_c - 100; assert.deepEqual([m.gondolas_cfg[3].modulos, m.layout.gondolas[0].x], [x, 100 + x]); return x; };
const conta = rs => rs.map(r => (r.status === 'fulfilled' ? 'ok' : r.reason.status || r.reason.stack)).sort();

caso('PG: dois editores do mapa ao mesmo tempo, um grava e o outro recebe conflito, sem mistura', async () => {
  for (let i = 0; i < 12; i++) {
    await preparar();
    const m = await S.mapa(a);
    const rs = await Promise.allSettled([S.salvarMapa(a, edita(m, 4)), S.salvarMapa(b, edita(m, 5))]);
    assert.deepEqual(conta(rs), [409, 'ok']);
    assert.equal(coerente(await S.mapa(b)), rs[0].status === 'fulfilled' ? 4 : 5);
  }
});

caso('PG: o mesmo pedido enviado duas vezes ao mesmo tempo confirma nas duas', async () => {
  for (let i = 0; i < 6; i++) {
    await preparar();
    const e = edita(await S.mapa(a), 6), rs = await Promise.all([S.salvarMapa(a, e), S.salvarMapa(b, e)]);
    assert.equal(rs[0].revisao_mapa, rs[1].revisao_mapa);
    assert.equal(coerente(await S.mapa(a)), 6);
  }
});

caso('PG: mapa novo disputa com chegada de produto e com programa antigo, sem endereço fantasma', async () => {
  const visto = new Set();
  for (let i = 0; i < 12; i++) {
    await preparar();
    const m = await S.mapa(a), tira = edita(m, 2);
    const recebe = () => S.leitura(b, { tipo: 'RECEBIMENTO', ean: '7891000000017', nome: 'FICTÍCIO', lote: 'L', qtd: 5, validade: '2030-10-10', endereco: '3-A-3', operador: 'TESTE' });
    const rs = await Promise.allSettled(i % 2 ? [pausa(15).then(() => S.salvarMapa(a, tira)), recebe()] : [S.salvarMapa(a, tira), pausa(15).then(recebe)]);
    assert.deepEqual(conta(rs), [409, 'ok']);
    const mapaGanhou = rs[0].status === 'fulfilled'; visto.add(mapaGanhou);
    assert.equal((await S.getGondolasCfg(a))[3].modulos, mapaGanhou ? 2 : 3);
    assert.equal(Number((await a.get('SELECT COALESCE(SUM(qtd),0) AS n FROM lotes')).n), mapaGanhou ? 0 : 5);
  }
  assert.equal(visto.size, 2);
  await preparar();
  const m = await S.mapa(a);
  const rs = await Promise.allSettled([S.salvarMapa(a, edita(m, 4)), S.comEstoqueTravado(b, t => S.setDimensoes(t, { ...m.dimensoes, ponta_c: 77 }))]);
  assert.equal(rs[1].status, 'fulfilled');
  assert.equal((await S.getDimensoes(a)).ponta_c, 77);
});

caso('PG: dois aparelhos trocam o endereço da conferência; só um vale e a nota não o desfaz', async () => {
  for (let i = 0; i < 16; i++) {
    await preparar();
    const { id } = await CF.abrir(a, { tipo: 'CONTAGEM', operador: 'ANA', endereco: '1-A-1' });
    const rs = await Promise.allSettled([CF.atualizar(a, id, { endereco: '1-A-2', endereco_versao: 0 }), CF.atualizar(b, id, { endereco: '1-A-3', endereco_versao: 0 }), CF.atualizar(i % 2 ? a : b, id, { nota: '55' })]);
    assert.deepEqual(conta(rs.slice(0, 2)), [409, 'ok']); assert.equal(rs[2].status, 'fulfilled');
    const c = await CF.obter(a, id);
    assert.deepEqual([c.endereco, c.endereco_versao, c.nota], [rs[0].status === 'fulfilled' ? '1-A-2' : '1-A-3', 1, '55']);
  }
});

caso('PG: trocar o endereço enquanto outra pessoa bipa ou fecha não trava nem perde leitura', async () => {
  for (let i = 0; i < 8; i++) {
    await preparar();
    await S.upsertProduto(a, { ean: '7891000000017', nome: 'FICTÍCIO', operador: 'ANA' });
    const { id } = await CF.abrir(a, { tipo: 'VALIDADE', operador: 'ANA', endereco: '1-A-1' });
    const le = n => CF.adicionarItem(b, id, { client_id: `${i}-${n}`, ean: '7891000000017', qtd: 1, lote: 'L' + n, validade: '2030-10-10', endereco: `1-B-${n}`, modo: 'novo' }, 'LIA');
    const rs = await Promise.allSettled([le(1), CF.atualizar(a, id, { endereco: '1-A-2', endereco_versao: 0 }), le(2)]);
    assert.deepEqual(conta(rs), ['ok', 'ok', 'ok']);
    const fim = await Promise.allSettled([CF.fechar(b, id), CF.atualizar(a, id, { endereco: '1-A-3', endereco_versao: 1 })]);
    assert.equal(fim[0].status, 'fulfilled');
    assert.deepEqual((await a.all('SELECT endereco, qtd FROM conferencia_itens ORDER BY endereco')).map(x => [x.endereco, Number(x.qtd)]), [['1-B-1', 1], ['1-B-2', 1]]);
  }
});
