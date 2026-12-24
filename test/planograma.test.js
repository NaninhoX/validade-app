'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

process.env.PGLITE_DIR = 'memory://';
for (const v of ['DATABASE_URL', 'POSTGRES_URL', 'VERCEL', 'STOCKFLOW_LOJA', 'ADMIN_INICIAL', 'REQUIRE_LOGIN']) delete process.env[v];

const { obter } = require('../lib/db');
const S = require('../lib/service');
const U = require('../lib/util');
const P = require('../lib/planograma');

const A = '7891000000017', B = '7891000000024', C = '7891000000031';
const mais = d => U.hojeISO(new Date(Date.now() + d * 864e5));
const V = mais(100), V2 = mais(200);

let db;
async function novoDb() {
  db = db || await obter();
  await db.run('TRUNCATE produtos, lotes, eventos, usuarios, config, planogramas, planograma_feitos, planograma_larguras RESTART IDENTITY');
  for (const [ean, nome] of [[A, 'RAÇÃO A'], [B, 'AREIA B'], [C, 'PETISCO C']]) await S.upsertProduto(db, { ean, nome, preco: 10 });
  await S.setGondolasCfg(db, { 3: { modulos: 3, lados: 'AB' }, 4: { modulos: 2, lados: 'A' } });
  return db;
}
test.after(() => db && db.close());

const entra = (ean, endereco, qtd, lote = 'L1', validade = V) => S.leitura(db, { tipo: 'RECEBIMENTO', ean, lote, validade, endereco, qtd, operador: 'ANA' });
const saldos = async () => Object.fromEntries((await db.all('SELECT ean,lote,validade,endereco,qtd FROM lotes WHERE qtd>0 ORDER BY ean,lote,validade,endereco'))
  .map(l => [`${l.ean.slice(-2)} ${l.lote} ${l.validade === V ? 'v1' : 'v2'} ${l.endereco}`, l.qtd]));
const totais = async () => db.all('SELECT ean,lote,validade,SUM(qtd) AS q FROM lotes GROUP BY ean,lote,validade ORDER BY ean,lote,validade');
const novoPlano = async () => (await P.criar(db, 'GER'));
const salvar = async (p, mexer) => { const doc = structuredClone(p.doc); mexer(doc); const r = await P.salvar(db, p.id, { versao: p.versao, doc }); return { ...p, doc, versao: r.versao }; };
const troca = (lista, i, j) => { [lista[i], lista[j]] = [lista[j], lista[i]]; };
const publicar = p => P.publicar(db, p.id, { versao: p.versao }, 'GER');
const aplicar = async p => P.aplicar(db, p.id, { assinatura: (await P.previa(db, p.id)).assinatura }, 'GER');

test('criação: o rascunho nasce do estoque atual, um só em aberto', async () => {
  await novoDb();
  await entra(A, '3-A-1', 12); await entra(B, '3-A-2', 5); await entra(C, '3-F', 2); await entra(C, '19', 1);
  const p = await novoPlano();
  assert.equal(p.status, 'rascunho');
  assert.deepEqual(Object.keys(p.doc.gondolas), ['3', '4']);
  assert.deepEqual(Object.keys(p.doc.gondolas[4]), ['A']);
  assert.equal(p.doc.gondolas[3].A.length, 3);
  const m = p.doc.gondolas[3].A[0];
  assert.equal(m.origem, '3-A-1');
  assert.equal(m.largura, 140);
  assert.deepEqual(m.prateleiras.flatMap(x => x.itens).map(i => [i.ean, i.de, i.frentes]), [[A, '3-A-1', 2]]);
  assert.equal((await novoPlano()).id, p.id);
});

test('reordenação é salva; identidade do módulo não muda; versão velha recebe 409', async () => {
  await novoDb();
  await entra(A, '3-A-1', 12);
  const p = await novoPlano();
  const p2 = await salvar(p, d => troca(d.gondolas[3].A, 0, 2));
  assert.equal(p2.versao, p.versao + 1);
  const lido = (await P.atual(db, true)).plano;
  assert.deepEqual(lido.doc.gondolas[3].A.map(m => m.id), ['m3A3', 'm3A2', 'm3A1']);
  await assert.rejects(() => salvar(p, d => troca(d.gondolas[3].A, 0, 1)), e => e.status === 409);
});

test('entradas absurdas são recusadas e não mudam o plano', async () => {
  await novoDb();
  await entra(A, '3-A-1', 12);
  const p = await novoPlano();
  const ruins = [
    d => { d.gondolas[3].A[0].largura = -5; }, d => { d.gondolas[3].A[0].largura = 1e9; }, d => { d.gondolas[3].A[0].largura = 'abc'; },
    d => { d.gondolas[3].A[0].prateleiras = []; }, d => { d.gondolas[3].A[0].prateleiras[0].itens[0].frentes = 0; },
    d => { d.gondolas[3].A[0].prateleiras[0].itens[0].frentes = 2.5; }, d => { d.gondolas[3].A[0].prateleiras[0].itens[0].ean = C; },
    d => { d.gondolas[3].A[0].prateleiras[0].itens = []; }, d => { d.gondolas[3].A[1].id = d.gondolas[3].A[0].id; },
    d => { d.gondolas[3].A[1].origem = '3-A-1'; }, d => { d.gondolas[3].A[1].origem = '40-A-9'; },
    d => { d.gondolas[3].A.push(...Array.from({ length: 8 }, (_, i) => ({ id: 'x' + i, largura: 100, origem: null, prateleiras: [{ altura: 40, itens: [] }] }))); },
    d => { d.gondolas[99] = { A: [] }; }, d => { delete d.gondolas[4]; }, d => { d.gondolas[4].B = []; }, d => { d.gondolas = null; },
  ];
  for (const [i, mexer] of ruins.entries()) await assert.rejects(() => salvar(p, mexer), e => e.status === 400, 'caso ' + i);
  assert.equal((await P.atual(db, true)).plano.versao, p.versao);
  await assert.rejects(() => P.salvarLargura(db, { ean: A, cm: 0 }), e => e.status === 400);
  await assert.rejects(() => P.salvarLargura(db, { padrao: 'x' }), e => e.status === 400);
  await assert.rejects(() => P.publicar(db, 999, { versao: 1 }), e => e.status === 404);
  await assert.rejects(() => publicar(p), /igual à loja/);
});

test('publicar gera a lista em ordem e não mexe no estoque; operador só vê o publicado e marca feito', async () => {
  await novoDb();
  await entra(A, '3-A-1', 12); await entra(B, '3-A-2', 5);
  let p = await novoPlano();
  assert.equal((await P.atual(db, false)).plano, null);
  p = await salvar(p, d => {
    const m = d.gondolas[3].A;
    troca(m, 0, 2);                                              // módulo do A vai para 3-A-3
    const it = m[1].prateleiras.flatMap(x => x.itens)[0];        // B sai do módulo 2 para o módulo que está na posição 1
    m[1].prateleiras.forEach(x => { x.itens = []; });
    m[0].prateleiras[1].itens.push(it);
  });
  const antes = await saldos();
  const pub = await publicar(p);
  assert.deepEqual(await saldos(), antes);
  assert.equal((await db.all('SELECT 1 FROM eventos')).length, 2);
  assert.deepEqual(pub.mudancas.map(m => [m.tipo, m.de, m.para]), [['modulo', '3-A-1', '3-A-3'], ['modulo', '3-A-3', '3-A-1'], ['produto', '3-A-2', '3-A-1']]);
  assert.equal(pub.mudancas[0].produtos[0].qtd, 12);
  assert.equal(pub.mudancas[2].qtd, 5);
  const op = (await P.atual(db, false)).plano;
  assert.equal(op.status, 'publicado');
  assert.equal(op.base, undefined);
  const chave = pub.mudancas[0].chave;
  await P.marcar(db, p.id, { chave }, 'ZE'); await P.marcar(db, p.id, { chave }, 'BIA');
  assert.equal((await P.atual(db, false)).plano.feitos[chave].por, 'ZE');
  await P.marcar(db, p.id, { chave, feito: false }, 'ZE');
  assert.deepEqual((await P.atual(db, false)).plano.feitos, {});
  await assert.rejects(() => P.marcar(db, p.id, { chave: 'nada' }, 'ZE'), e => e.status === 404);
  await assert.rejects(() => P.salvar(db, p.id, { versao: pub.versao, doc: p.doc }), e => e.status === 409);
  assert.equal((await P.reabrir(db, p.id)).status, 'rascunho');
  assert.equal((await P.descartar(db, p.id)).status, 'descartado');
});

test('troca cruzada com o mesmo lote nos dois endereços: saldo certo, soma preservada, repetição e estorno', async () => {
  await novoDb();
  await entra(A, '3-A-1', 12); await entra(B, '3-A-1', 4);
  await entra(A, '3-A-2', 3); await entra(C, '3-A-2', 7);
  const original = await saldos(), total = await totais();
  let p = await novoPlano();
  p = await salvar(p, d => troca(d.gondolas[3].A, 0, 1));
  await publicar(p);
  const prev = await P.previa(db, p.id);
  assert.equal(prev.lotes, 4);
  assert.equal(prev.mudou, false);
  await assert.rejects(() => P.aplicar(db, p.id, {}, 'GER'), e => e.status === 409 && e.dados.lotes === 4);
  assert.deepEqual(await saldos(), original);
  const r = await P.aplicar(db, p.id, { assinatura: prev.assinatura }, 'GER');
  assert.deepEqual(await saldos(), {
    '17 L1 v1 3-A-1': 3, '17 L1 v1 3-A-2': 12, '24 L1 v1 3-A-2': 4, '31 L1 v1 3-A-1': 7,
  });
  assert.deepEqual(await totais(), total);
  const evs = await db.all('SELECT * FROM eventos WHERE grupo=?', [r.grupo]);
  assert.equal(evs.length, 6);
  assert.ok(evs.every(e => e.operador === 'GER' && e.client_id.startsWith(r.grupo + ':')));
  assert.equal(evs.reduce((s, e) => s + e.delta, 0), 0);

  const rep = await P.aplicar(db, p.id, { assinatura: prev.assinatura }, 'GER');
  assert.equal(rep.duplicado, true);
  assert.equal((await db.all('SELECT 1 FROM eventos WHERE grupo=?', [r.grupo])).length, 6);

  await P.estornar(db, p.id, 'GER');
  assert.deepEqual(await saldos(), original);
  assert.equal((await P.estornar(db, p.id, 'GER')).duplicado, true);
  assert.deepEqual(await saldos(), original);
  // o pedido antigo, chegando atrasado depois do estorno, não aplica de novo
  await assert.rejects(() => P.aplicar(db, p.id, { assinatura: prev.assinatura }, 'GER'), e => e.status === 409);
  assert.deepEqual(await saldos(), original);
  await aplicar(p);
  assert.deepEqual(await totais(), total);
});

test('ciclo de três módulos e juntar lotes iguais preservam o saldo', async () => {
  await novoDb();
  await entra(A, '3-A-1', 1); await entra(A, '3-A-2', 2); await entra(A, '3-A-3', 4); await entra(B, '3-B-1', 6, 'X', V2); await entra(B, '3-B-2', 5, 'X', V2);
  const total = await totais();
  let p = await novoPlano();
  p = await salvar(p, d => {
    d.gondolas[3].A.unshift(d.gondolas[3].A.pop());                       // 1→2, 2→3, 3→1
    const [um, dois] = d.gondolas[3].B;                                    // junta os dois primeiros do lado B
    um.prateleiras[1].itens.push(...dois.prateleiras.flatMap(x => x.itens));
    um.absorveu.push(dois.origem);
    um.largura = 280;
    d.gondolas[3].B.splice(1, 1);
  });
  const pub = await publicar(p);
  assert.ok(pub.mudancas.some(m => m.tipo === 'retirar'));
  await aplicar(p);
  assert.deepEqual(await saldos(), { '17 L1 v1 3-A-1': 4, '17 L1 v1 3-A-2': 1, '17 L1 v1 3-A-3': 2, '24 X v2 3-B-1': 11 });
  assert.deepEqual(await totais(), total);
});

test('dividir e duplicar repartem o estoque pelas frentes sem perder unidade', async () => {
  await novoDb();
  await entra(A, '3-A-1', 10);
  const total = await totais();
  let p = await novoPlano();
  p = await salvar(p, d => {
    const m = d.gondolas[3].A;
    const it = m[0].prateleiras.flatMap(x => x.itens)[0];
    const copia = (id, frentes) => ({ id, nome: '', largura: 100, origem: null, absorveu: [], prateleiras: [{ altura: 40, itens: [{ ...it, id: id + 'i', frentes }] }] });
    m.push(copia('c1', it.frentes), copia('c2', it.frentes));
  });
  await publicar(p); await aplicar(p);
  assert.deepEqual(await saldos(), { '17 L1 v1 3-A-1': 4, '17 L1 v1 3-A-4': 3, '17 L1 v1 3-A-5': 3 });
  assert.deepEqual(await totais(), total);
  assert.equal((await S.getGondolasCfg(db))[3].modulos, 5);
  await P.estornar(db, p.id, 'GER');
  assert.equal((await S.getGondolasCfg(db))[3].modulos, 3);
  assert.deepEqual(await saldos(), { '17 L1 v1 3-A-1': 10 });
  assert.deepEqual(P.repartir(7, [1, 1, 1]), [3, 2, 2]);
});

test('estoque que mudou depois de publicar pede nova confirmação; o novo produto acompanha o módulo', async () => {
  await novoDb();
  await entra(A, '3-A-1', 6);
  let p = await novoPlano();
  p = await salvar(p, d => troca(d.gondolas[3].A, 0, 1));
  await publicar(p);
  const velha = (await P.previa(db, p.id)).assinatura;
  await entra(C, '3-A-1', 2);
  await assert.rejects(() => P.aplicar(db, p.id, { assinatura: velha }, 'GER'), e => e.status === 409 && e.dados.mudou && e.dados.lotes === 2);
  await aplicar(p);
  assert.deepEqual(await saldos(), { '17 L1 v1 3-A-2': 6, '31 L1 v1 3-A-2': 2 });
  // venda depois de aplicar que deixa o destino sem saldo: o estorno recusa e nada muda
  await S.leitura(db, { tipo: 'BAIXA', ean: A, lote: 'L1', validade: V, endereco: '3-A-2', qtd: 1, motivo: 'RMA', causa: 'Giro baixo', operador: 'ANA' });
  const antes = await saldos();
  await assert.rejects(() => P.estornar(db, p.id, 'GER'), e => e.status === 409);
  assert.deepEqual(await saldos(), antes);
  // o próximo plano reaproveita as prateleiras do aplicado
  assert.equal((await novoPlano()).doc.gondolas[3].A[1].origem, '3-A-2');
});

test('permissões: operador lê e marca feito; editar, publicar e aplicar são do admin', async () => {
  await novoDb();
  await entra(A, '3-A-1', 6);
  const Au = require('../lib/auth');
  await Au.salvarUsuario(db, { nome: 'GER', pin: '432100', papel: 'admin', ativo: true });
  await Au.salvarUsuario(db, { nome: 'ZE', pin: '123400', papel: 'operador', ativo: true });
  process.env.REQUIRE_LOGIN = '1';
  const { handler } = require('../lib/app');
  const server = http.createServer((q, r) => handler(q, r));
  await new Promise(ok => server.listen(0, '127.0.0.1', ok));
  const base = 'http://127.0.0.1:' + server.address().port;
  const pede = async (metodo, caminho, cookie, corpo) => {
    const r = await fetch(base + caminho, { method: metodo, headers: { 'X-Requested-With': 'validade', 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) }, body: corpo ? JSON.stringify(corpo) : undefined });
    return { status: r.status, dados: await r.json(), cookie: (r.headers.get('set-cookie') || '').split(';')[0] };
  };
  try {
    const ger = (await pede('POST', '/api/login', null, { nome: 'GER', pin: '432100' })).cookie;
    const ze = (await pede('POST', '/api/login', null, { nome: 'ZE', pin: '123400' })).cookie;
    assert.equal((await pede('GET', '/api/planograma')).status, 401);
    const criado = await pede('POST', '/api/planograma', ger, {});
    assert.equal(criado.status, 200);
    const id = criado.dados.id;
    assert.equal((await pede('GET', '/api/planograma', ze)).dados.plano, null);
    for (const [m, c] of [['POST', '/api/planograma'], ['PUT', `/api/planograma/${id}`], ['PUT', '/api/planograma/larguras'], ['POST', `/api/planograma/${id}/publicar`],
      ['POST', `/api/planograma/${id}/reabrir`], ['POST', `/api/planograma/${id}/descartar`], ['GET', `/api/planograma/${id}/previa`], ['POST', `/api/planograma/${id}/aplicar`], ['POST', `/api/planograma/${id}/estornar`]]) {
      assert.equal((await pede(m, c, ze, m === 'GET' ? undefined : {})).status, 403, m + ' ' + c);
    }
    const doc = criado.dados.doc; troca(doc.gondolas[3].A, 0, 1);
    assert.equal((await pede('PUT', `/api/planograma/${id}`, ger, { versao: 1, doc })).status, 200);
    const pub = await pede('POST', `/api/planograma/${id}/publicar`, ger, { versao: 2 });
    assert.equal(pub.status, 200);
    assert.equal((await pede('POST', `/api/planograma/${id}/feito`, ze, { chave: pub.dados.mudancas[0].chave })).status, 200);
    const visto = (await pede('GET', '/api/planograma', ze)).dados;
    assert.equal(visto.admin, false);
    assert.equal(visto.plano.feitos[pub.dados.mudancas[0].chave].por, 'ZE');
  } finally {
    delete process.env.REQUIRE_LOGIN;
    server.close();
  }
});
