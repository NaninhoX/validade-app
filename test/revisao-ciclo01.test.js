'use strict';
// Regressões da revisão do Ciclo 01 (19/12/2026): reenvio legado, apagar conferência sem estorno parcial,
// dono da conferência, data antiga e autoria do estorno. Base em memória, dados fictícios.
const test = require('node:test');
const assert = require('node:assert/strict');
const { open } = require('../lib/db');
const S = require('../lib/service'), C = require('../lib/conferencias'), U = require('../lib/util');
const EAN = '7891000000017';
const dia = d => U.hojeISO(new Date(Date.now() + d * 864e5));
const base = { ean: EAN, endereco: '3-A-1', operador: 'ANA' };

let compartilhado;
async function novoDb() {
  if (!compartilhado) compartilhado = await open({ dir: 'memory://' });
  const db = compartilhado;
  await db.run('TRUNCATE produtos, lotes, eventos, usuarios, config, conferencias, conferencia_itens, conferencia_ops RESTART IDENTITY');
  await S.upsertProduto(db, { ean: EAN, nome: 'RAÇÃO FICTÍCIA 1KG', preco: 20, categoria: 'RAÇÃO' });
  U.setAreas([19]);
  return db;
}
test.after(() => compartilhado && compartilhado.close());

test('reenvio de lançamento gravado antes da assinatura continua duplicado; conteúdo novo ainda gera conflito', async () => {
  const db = await novoDb();
  const d = { ...base, tipo: 'RECEBIMENTO', lote: 'L1', validade: dia(90), qtd: 3, client_id: 'fila-antiga' };
  await S.leitura(db, d);
  await db.run("UPDATE eventos SET pedido_hash=NULL WHERE client_id='fila-antiga'");   // evento de antes da atualização
  assert.equal((await S.leitura(db, d)).duplicado, true);
  assert.equal((await db.get("SELECT qtd FROM lotes WHERE lote='L1'")).qtd, 3);
  await S.leitura(db, { ...d, client_id: 'novo' });
  await assert.rejects(S.leitura(db, { ...d, client_id: 'novo', qtd: 30 }), e => e.status === 409);
});

test('data do aparelho: mais de 31 dias atrás vai para revisão; reenvio já aplicado não é recusado pela data', async () => {
  const db = await novoDb();
  const antigo = new Date(Date.now() - 40 * 864e5).toISOString();
  await assert.rejects(S.leitura(db, { ...base, tipo: 'RECEBIMENTO', lote: 'L2', validade: dia(90), qtd: 1, ts: antigo }), /muito antiga/);
  const ok = new Date(Date.now() - 20 * 864e5).toISOString();
  const d = { ...base, tipo: 'RECEBIMENTO', lote: 'L3', validade: dia(90), qtd: 1, ts: ok, client_id: 'fila-20d' };
  await S.leitura(db, d);
  assert.equal((await S.leitura(db, d)).duplicado, true);
});

async function conferenciaComNaoAchei(db) {
  await S.leitura(db, { ...base, tipo: 'RECEBIMENTO', lote: 'LA', validade: dia(10), qtd: 5 });
  await S.leitura(db, { ...base, tipo: 'RECEBIMENTO', lote: 'LB', validade: dia(200), qtd: 5 });
  await S.leitura(db, { ...base, tipo: 'RECEBIMENTO', lote: 'LZ', validade: dia(15), qtd: 2 });
  const c = await C.abrir(db, { tipo: 'VALIDADE', operador: 'ANA', endereco: '3-A-1' });
  await C.adicionarItem(db, c.id, { ean: EAN, lote: 'LB', validade: dia(200), endereco: '3-A-1', qtd: 4, client_id: 'it-lb' }, 'ANA');
  const falt = (await C.faltantes(db, c.id)).modulos[0].faltam;
  await C.resolverFaltantes(db, c.id, { itens: falt.map(l => ({ lote_id: l.id, acao: l.lote === 'LA' ? 'vendido' : 'nao_achei' })) }, 'ANA');
  return c;
}

test('apagar conferência com "não achei" recusa antes de mexer no estoque', async () => {
  const db = await novoDb();
  const c = await conferenciaComNaoAchei(db);
  const antes = await db.all('SELECT id, qtd FROM lotes ORDER BY id');
  const evAntes = await db.all('SELECT id, desfeito FROM eventos ORDER BY id');
  await assert.rejects(C.apagar(db, c.id, { autor: 'GERENTE', admin: true }), /não foi apagada/);
  assert.deepEqual(await db.all('SELECT id, qtd FROM lotes ORDER BY id'), antes);
  assert.deepEqual(await db.all('SELECT id, desfeito FROM eventos ORDER BY id'), evAntes);
  assert.equal((await C.obter(db, c.id)).aberta, true);
});

test('apagar conferência: só o dono ou um administrador, e o estorno guarda o autor', async () => {
  const db = await novoDb();
  await S.leitura(db, { ...base, tipo: 'RECEBIMENTO', lote: 'LB', validade: dia(200), qtd: 5 });
  const c = await C.abrir(db, { tipo: 'VALIDADE', operador: 'ANA', endereco: '3-A-1' });
  await C.adicionarItem(db, c.id, { ean: EAN, lote: 'LB', validade: dia(200), endereco: '3-A-1', qtd: 4, client_id: 'it-1' }, 'ANA');
  assert.equal((await db.get("SELECT qtd FROM lotes WHERE lote='LB'")).qtd, 4);
  await assert.rejects(C.autoriza(db, c.id, null, { nome: 'BIA', admin: false }), e => e.status === 403);
  await C.apagar(db, c.id, { autor: 'GERENTE', admin: true });
  assert.equal((await db.get("SELECT qtd FROM lotes WHERE lote='LB'")).qtd, 5);
  const est = await db.all("SELECT DISTINCT estornado_por FROM eventos WHERE desfeito=1");
  assert.deepEqual(est.map(e => e.estornado_por), ['GERENTE']);
  const c2 = await C.abrir(db, { tipo: 'VALIDADE', operador: 'ANA', endereco: '3-A-1' });
  await C.adicionarItem(db, c2.id, { ean: EAN, lote: 'LB', validade: dia(200), endereco: '3-A-1', qtd: 5, client_id: 'it-2' }, 'ANA');
  await C.autoriza(db, c2.id, null, { nome: 'ana', admin: false });   // dono, com outra caixa no nome
  await C.apagar(db, c2.id, { autor: 'ana' });
});

test('remover item da conferência registra quem estornou', async () => {
  const db = await novoDb();
  await S.leitura(db, { ...base, tipo: 'RECEBIMENTO', lote: 'LB', validade: dia(200), qtd: 5 });
  const c = await C.abrir(db, { tipo: 'VALIDADE', operador: 'ANA', endereco: '3-A-1' });
  const r = await C.adicionarItem(db, c.id, { ean: EAN, lote: 'LB', validade: dia(200), endereco: '3-A-1', qtd: 3, client_id: 'it-3' }, 'ANA');
  await C.removerItem(db, c.id, 'it-3', 'ANA');
  assert.equal((await db.get("SELECT qtd FROM lotes WHERE lote='LB'")).qtd, 5);
  assert.deepEqual((await db.all("SELECT DISTINCT estornado_por FROM eventos WHERE desfeito=1")).map(e => e.estornado_por), ['ANA']);
  assert.ok(r);
});

// ---- Variante B: achados do parecer preliminar do DeepSeek (19/12/2026) ----
const espera = ms => new Promise(r => setTimeout(r, ms));
async function confAna(db, lotes) {
  for (const [l, v, q] of lotes) await S.leitura(db, { ...base, tipo: 'RECEBIMENTO', lote: l, validade: dia(v), qtd: q });
  return C.abrir(db, { tipo: 'VALIDADE', operador: 'ANA', endereco: '3-A-1' });
}
const item = (db, c, l, v, q, cid, op) => C.adicionarItem(db, c.id, { ean: EAN, lote: l, validade: dia(v), endereco: '3-A-1', qtd: q, client_id: cid }, op);

test('B: item que chega durante o apagar não deixa estoque mexido sem conferência', async () => {
  const db = await novoDb();
  const c = await confAna(db, [['LB', 200, 5], ['LC', 300, 5]]);
  await item(db, c, 'LB', 200, 4, 'it-ana', 'ANA');
  const original = S.desfazer; let pend = null;
  S.desfazer = async (...a) => { if (!pend) { pend = item(db, c, 'LC', 300, 2, 'it-bia', 'BIA').catch(e => e); await espera(30); } return original(...a); };
  try { await C.apagar(db, c.id, { autor: 'GERENTE' }); } finally { S.desfazer = original; }
  const r = await pend;
  // PGlite trava a base inteira: o item espera e acha a conferência apagada (404). No Postgres, a leitura
  // de antes da trava pode passar e a trava recusa (409). Os dois são recusa; o que importa é o estoque abaixo.
  assert.ok([404, 409].includes(r.status), String(r.status));
  assert.equal((await db.get("SELECT qtd FROM lotes WHERE lote='LC'")).qtd, 5);
  assert.equal((await db.get("SELECT qtd FROM lotes WHERE lote='LB'")).qtd, 5);
  assert.equal(Number((await db.get('SELECT COUNT(*) n FROM conferencia_ops')).n), 0);
});

test('B: saldo que muda no meio do apagar não deixa estorno pela metade', async () => {
  const db = await novoDb();
  const c = await confAna(db, [['LB', 200, 5], ['LC', 300, 5]]);
  await item(db, c, 'LC', 300, 8, 'i1', 'ANA');
  await item(db, c, 'LB', 200, 4, 'i2', 'ANA');
  const original = S.desfazer; let n = 0, pend = null;
  S.desfazer = async (...a) => {
    if (++n === 2) { pend = S.leitura(db, { ...base, tipo: 'BAIXA', motivo: 'Venda', lote: 'LC', validade: dia(300), qtd: 7 }).catch(e => e); await espera(30); }
    return original(...a);
  };
  try { await C.apagar(db, c.id, { autor: 'GERENTE' }); } finally { S.desfazer = original; }
  const baixa = await pend;
  assert.equal(baixa.status, 409);                       // a venda chegou depois: o saldo já não comporta 7
  assert.equal((await db.get("SELECT qtd FROM lotes WHERE lote='LB'")).qtd, 5);
  assert.equal((await db.get("SELECT qtd FROM lotes WHERE lote='LC'")).qtd, 5);
  assert.equal(await db.get('SELECT id FROM conferencias WHERE id=?', [c.id]), null);
});

test('B: editar ou remover item exige quem leu, o dono ou admin; sem nome recusa', async () => {
  const db = await novoDb();
  const c = await confAna(db, [['LB', 200, 5], ['LC', 300, 5]]);
  await item(db, c, 'LB', 200, 4, 'it-a', 'ANA');
  await item(db, c, 'LC', 300, 3, 'it-b', 'BIA');
  for (const nome of ['BIA', '', undefined]) await assert.rejects(C.autoriza(db, c.id, 'it-a', { nome, admin: false }), e => e.status === 403);
  await assert.rejects(C.autoriza(db, c.id, null, { nome: 'BIA' }), e => e.status === 403);     // admin ausente não vale como admin
  await C.autoriza(db, c.id, 'it-b', { nome: 'bia', admin: false });                            // quem leu sozinho
  await C.autoriza(db, c.id, 'it-b', { nome: 'ANA', admin: false });                            // dono da conferência
  await C.autoriza(db, c.id, 'it-a', { nome: 'GERENTE', admin: true });
  await item(db, c, 'LC', 300, 1, 'it-c', 'ANA');                                               // ANA soma na linha da BIA
  await assert.rejects(C.autoriza(db, c.id, 'it-b', { nome: 'BIA', admin: false }), e => e.status === 403);
});

test('B: edição que falha no relançamento não deixa o item estornado', async () => {
  const db = await novoDb();
  const c = await confAna(db, [['LB', 200, 5]]);
  await item(db, c, 'LB', 200, 4, 'it-a', 'ANA');
  const antes = await db.all('SELECT id, qtd FROM lotes ORDER BY id');
  const evAntes = await db.all('SELECT id, desfeito FROM eventos ORDER BY id');
  const original = S.leitura;
  S.leitura = async () => { throw Object.assign(new Error('falha simulada no relançamento'), { status: 500 }); };
  try { await assert.rejects(C.editarItem(db, c.id, 'it-a', { qtd: 2 }, 'ANA'), /falha simulada/); } finally { S.leitura = original; }
  assert.deepEqual(await db.all('SELECT id, qtd FROM lotes ORDER BY id'), antes);
  assert.deepEqual(await db.all('SELECT id, desfeito FROM eventos ORDER BY id'), evAntes);
});

// ---- Variante C: parecer do DeepSeek sobre a variante B (21/12/2026) ----
const EAN2 = '7891000000024';
async function moduloComFaltantes(db) {
  await S.upsertProduto(db, { ean: EAN2, nome: 'PETISCO FICTÍCIO', preco: 10, categoria: 'PETISCO' });
  const val = dia(120);
  for (const [ean, lote] of [[EAN, 'L1'], [EAN, 'L2'], [EAN2, 'M1']]) await S.leitura(db, { tipo: 'RECEBIMENTO', ean, lote, validade: val, endereco: '3-A-1', qtd: 4, operador: 'ANA' });
  const c = await C.abrir(db, { tipo: 'VALIDADE', operador: 'ANA', endereco: '3-A-1' });
  await C.adicionarItem(db, c.id, { client_id: 'f1', ean: EAN, lote: 'L1', validade: val, qtd: 4 }, 'ANA');
  const falt = (await C.faltantes(db, c.id)).modulos[0].faltam;
  const id = n => falt.find(l => l.lote === n).id;
  return { c, itens: [{ lote_id: id('L2'), acao: 'nao_achei' }, { lote_id: id('M1'), acao: 'vendido' }] };
}
const saldo = async (db, l) => Number((await db.get('SELECT qtd FROM lotes WHERE lote=?', [l])).qtd);

test('C: fechar o módulo é tudo ou nada', async () => {
  const db = await novoDb();
  const { c, itens } = await moduloComFaltantes(db);
  const original = S.leitura; let n = 0;
  S.leitura = async (...a) => { if (++n === 2) throw Object.assign(new Error('falha simulada no segundo lote'), { status: 500 }); return original(...a); };
  try { await assert.rejects(C.resolverFaltantes(db, c.id, { itens }, 'ANA'), /falha simulada/); } finally { S.leitura = original; }
  assert.equal(await saldo(db, 'L2'), 4);
  assert.equal(await saldo(db, 'M1'), 4);
  assert.equal((await C.resolverFaltantes(db, c.id, { itens }, 'ANA')).resolvidos, 2);          // repetir depois resolve tudo
});

test('C: apagar durante o fechar o módulo não deixa baixa sem conferência', async () => {
  const db = await novoDb();
  const { c, itens } = await moduloComFaltantes(db);
  const original = S.leitura; let n = 0, pend = null;
  S.leitura = async (...a) => { if (++n === 1) { pend = C.apagar(db, c.id, { autor: 'GERENTE' }).catch(e => e); await espera(30); } return original(...a); };
  try { await C.resolverFaltantes(db, c.id, { itens }, 'ANA'); } finally { S.leitura = original; }
  await pend;
  const existe = !!(await db.get('SELECT 1 x FROM conferencias WHERE id=?', [c.id]));
  const ativas = Number((await db.get('SELECT COUNT(*) n FROM eventos WHERE client_id LIKE ? AND desfeito=0', [`conf-${c.id}-f-%`])).n);
  assert.ok(existe || ativas === 0, `conferência existe=${existe}, baixas ativas=${ativas}`);
});

test('C: a permissão do item é conferida de novo dentro da transação', async () => {
  const db = await novoDb();
  const val = dia(120);
  await S.leitura(db, { ...base, tipo: 'RECEBIMENTO', lote: 'L1', validade: val, qtd: 4 });
  const c = await C.abrir(db, { tipo: 'VALIDADE', operador: 'ANA', endereco: '3-A-1' });
  await C.adicionarItem(db, c.id, { client_id: 'bia1', ean: EAN, lote: 'L1', validade: val, endereco: '3-A-1', qtd: 2 }, 'BIA');
  const bia = { nome: 'BIA', admin: false };
  await C.autoriza(db, c.id, 'bia1', bia);                                                      // antes da soma, passa
  await C.adicionarItem(db, c.id, { client_id: 'ana1', ean: EAN, lote: 'L1', validade: val, endereco: '3-A-1', qtd: 1 }, 'ANA');
  await assert.rejects(C.editarItem(db, c.id, 'bia1', { qtd: 1 }, 'BIA', bia), e => e.status === 403);
  await assert.rejects(C.removerItem(db, c.id, 'bia1', 'BIA', bia), e => e.status === 403);
  const linha = await db.get("SELECT qtd, por FROM conferencia_itens WHERE client_id='bia1'");
  assert.equal(Number(linha.qtd), 3);
  assert.deepEqual(JSON.parse(linha.por), { BIA: 2, ANA: 1 });
  await assert.rejects(C.apagar(db, c.id, { autor: 'BIA', quem: bia }), e => e.status === 403);
});

// ---- Variante D: decisão (22/12/2026), só o dono ou um administrador fecha o módulo ----
test('D: fechar o módulo exige o dono da conferência ou um administrador', async () => {
  const db = await novoDb();
  const { c, itens } = await moduloComFaltantes(db);
  for (const quem of [{ nome: 'BIA', admin: false }, { nome: '', admin: false }, { nome: 'BIA' }])
    await assert.rejects(C.resolverFaltantes(db, c.id, { itens }, 'BIA', quem), e => e.status === 403 && /fechar o módulo/.test(e.message));
  assert.equal(await saldo(db, 'L2'), 4);
  assert.equal(await saldo(db, 'M1'), 4);
  assert.equal((await C.resolverFaltantes(db, c.id, { itens: [itens[0]] }, 'ana', { nome: 'ana', admin: false })).resolvidos, 1);   // dona
  assert.equal((await C.resolverFaltantes(db, c.id, { itens: [itens[1]] }, 'GERENTE', { nome: 'GERENTE', admin: true })).resolvidos, 1);
  assert.equal(await saldo(db, 'L2'), 0);
  assert.equal(await saldo(db, 'M1'), 0);
});

// ---- Variante E: achados do Codex e do DeepSeek sobre a D (22/12/2026) ----
test('E: finalizar a conferência exige o dono ou um administrador', async () => {
  const db = await novoDb();
  const { c } = await moduloComFaltantes(db);
  await assert.rejects(C.fechar(db, c.id, undefined, { nome: 'BIA', admin: false }), e => e.status === 403 && e.dados.sem_permissao === true && /finalizá-la/.test(e.message));
  assert.equal((await C.obter(db, c.id)).aberta, true);
  assert.equal((await C.fechar(db, c.id, undefined, { nome: 'ANA', admin: false })).aberta, false);
});

test('E: "vendido" estornado pode ser resolvido de novo, quantas vezes for preciso', async () => {
  const db = await novoDb();
  const { c, itens } = await moduloComFaltantes(db);
  const m1 = { itens: [itens[1]] };
  for (let i = 0; i < 3; i++) {
    assert.equal((await C.resolverFaltantes(db, c.id, m1, 'ANA')).resolvidos, 1);
    assert.equal(await saldo(db, 'M1'), 0, `rodada ${i}`);
    assert.equal((await C.resolverFaltantes(db, c.id, m1, 'ANA')).resolvidos, 0);              // reenvio sem estorno não baixa de novo
    const g = await db.get("SELECT grupo FROM eventos WHERE client_id LIKE 'conf-%-f-%' AND desfeito=0");
    await S.desfazer(db, g.grupo, 'GERENTE');
    assert.equal(await saldo(db, 'M1'), 4);
  }
});

test('E: ação inválida ou lote repetido recusa o pedido inteiro, sem mexer no estoque', async () => {
  const db = await novoDb();
  const { c, itens } = await moduloComFaltantes(db);
  for (const ruim of [{ ...itens[1], acao: 'vendidoo' }, { lote_id: itens[1].lote_id }, null, { ...itens[0], acao: 'vendido' }])
    await assert.rejects(C.resolverFaltantes(db, c.id, { itens: [itens[0], ruim] }, 'ANA'), e => e.status === 400);
  assert.equal(await saldo(db, 'L2'), 4);
  assert.equal(await saldo(db, 'M1'), 4);
  const r = await C.resolverFaltantes(db, c.id, { itens: [{ lote_id: 999999, acao: 'vendido' }] }, 'ANA');
  assert.deepEqual([r.resolvidos, r.ignorados], [0, 1]);
});

test('E: chave única em conflito repete a transação inteira uma vez', async () => {
  const db = await novoDb();
  const { c, itens } = await moduloComFaltantes(db);
  const original = S.leitura; let n = 0;
  S.leitura = async (t, d) => {
    const r = await original(t, d);
    if (++n === 2) await t.run('INSERT INTO produtos SELECT * FROM produtos LIMIT 1');           // 23505 de verdade, com a transação abortada
    return r;
  };
  try { assert.equal((await C.resolverFaltantes(db, c.id, { itens }, 'ANA')).resolvidos, 2); } finally { S.leitura = original; }
  assert.equal(n, 4);
  assert.equal(await saldo(db, 'L2'), 0);
  assert.equal(await saldo(db, 'M1'), 0);
  assert.equal(Number((await db.get("SELECT COUNT(*) n FROM eventos WHERE client_id LIKE 'conf-%-f-%'")).n), 2);
});
