'use strict';
// V-74 Ensaio de Desconto: pares, sorteio, critério imutável, desfecho por lote, estatística feita à mão e só leitura.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
process.env.PGLITE_DIR = 'memory://';
for (const v of ['DATABASE_URL', 'POSTGRES_URL', 'VERCEL', 'STOCKFLOW_LOJA', 'SESSION_SECRET', 'ADMIN_INICIAL', 'REQUIRE_LOGIN', 'ANTHROPIC_API_KEY', 'APP_TZ']) delete process.env[v];
const { obter } = require('../lib/db');
const S = require('../lib/service');
const U = require('../lib/util');
const C = require('../lib/ciclo');
const E = require('../lib/ciclo/ensaio');
const ean13 = require('../lib/demo').ean13;

test.after(async () => (await obter()).close());

const dia = n => U.hojeISO(new Date(Date.now() + n * 864e5));
let n = 0;
const ler = async d => S.leitura(await obter(), { operador: 'ANA', ...d });
async function entra(extra = {}) {
  n++;
  return (await ler({ tipo: 'RECEBIMENTO', ean: ean13('789' + String(200000000 + n)), nome: 'Produto ' + n, preco: 10, lote: 'L' + n, validade: dia(45), endereco: '1-A-1', qtd: 6, ...extra })).lote;
}
// dois lotes do mesmo produto, em endereços diferentes
async function par(extra = {}) {
  const x = await entra({ endereco: '2-A-1', ...extra });
  const y = await entra({ ean: x.ean, endereco: '3-B-2', ...extra });
  return [x, y];
}
const sai = (l, qtd, motivo = 'Venda') => ler({ tipo: 'BAIXA', lote_id: l.id, qtd, motivo, causa: ['RMA', 'Avaria', 'Retirada Preventiva'].includes(motivo) ? 'Giro baixo' : undefined });
const cola = (lote_id, desconto) => ler({ tipo: 'ETIQUETA', lote_id, desconto });
async function zera() {
  const db = await obter();
  for (const t of ['ciclo_ensaio_lotes', 'ciclo_ensaios', 'eventos', 'lotes', 'produtos']) await db.run('DELETE FROM ' + t);
  await C.mudaChaves(db, { ensaio: true });
}
let pedidos = 0;
async function abre(duplas, extra = {}, opts) {
  return E.abrir(await obter(), { client_id: 'c' + ++pedidos, por: 'CHEFE', desconto_a: 20, desconto_b: 30, pares: duplas.map(d => d.map(l => Number(l.id))), ...extra }, opts);
}
const ve = async () => (await E.andamento(await obter())).aberto;
const doLote = (a, l) => a.lotes.find(x => x.onde.some(o => o.lote_id === Number(l.id)) || x.lote === l.lote);
const TABELAS = ['produtos', 'lotes', 'eventos', 'usuarios', 'precos_historico', 'config'];
const foto = async () => { const db = await obter(); return JSON.stringify(await Promise.all(TABELAS.map(t => db.all(`SELECT * FROM ${t} ORDER BY 1`)))); };
// passa o relógio para depois de tudo vencer
async function noFuturo(dias, fn) {
  const R = global.Date;
  global.Date = class extends R { constructor(...a) { super(...(a.length ? a : [R.now() + dias * 864e5])); } static now() { return R.now() + dias * 864e5; } };
  try { return await fn(); } finally { global.Date = R; }
}

test('contas de quantos pares: 7x3, 6,5x3,5 e 6x4 em cada 10', () => {
  assert.deepEqual(E.PARES.map(p => p.pares), [24, 43, 97]);
  assert.equal(E.paresNecessarios(0.3, 0.7), 24);
  assert.equal(E.paresNecessarios(0.75, 0.25), 15);
  assert.equal(E.MINIMO, 24);
});

test('veredito: conta à mão nos limites de 5%', () => {
  const v = (ok1, ok2, num, extra = {}) => E.veredito({ a: { n: num, ok: ok1 }, b: { n: num, ok: ok2 }, naHora: true, ...extra });
  // n=50, 30x20: p=0,5; erro=raiz(0,25*0,04)=0,1; z=0,2/0,1=2,00 → passa de 1,96
  assert.equal(v(30, 20, 50).vencedor, 'a');
  assert.ok(Math.abs(v(30, 20, 50).z - 2) < 1e-9);
  assert.equal(v(20, 30, 50).vencedor, 'b');
  // 29x20: z≈1,80 → não passa
  assert.equal(v(29, 20, 50).pode, true);
  assert.equal(v(29, 20, 50).vencedor, null);
  // n=24: 18x11 z≈2,07; 18x12 z≈1,79
  assert.equal(v(18, 11, 24).vencedor, 'a');
  assert.equal(v(18, 12, 24).vencedor, null);
  assert.equal(v(24, 24, 24).vencedor, null);        // todos iguais: erro zero
  assert.equal(v(0, 0, 24).vencedor, null);
});

test('poucos casos ou antes da hora nunca dão vencedor, e dizem quantos faltam', () => {
  for (let num = 0; num < E.MINIMO; num++) {
    const r = E.veredito({ a: { n: num, ok: num }, b: { n: num, ok: 0 }, naHora: true });
    assert.deepEqual([r.pode, r.vencedor, r.faltam.a], [false, null, E.MINIMO - num]);
  }
  const cedo = E.veredito({ a: { n: 100, ok: 100 }, b: { n: 100, ok: 0 } });
  assert.deepEqual([cedo.pode, cedo.vencedor], [false, null]);
  assert.deepEqual(E.veredito({ a: { n: 30, ok: 1 }, b: { n: 20, ok: 1 }, naHora: true }).faltam, { a: 0, b: 4 });
  for (const x of [undefined, {}, { n: 1, ok: 2 }, { n: -1, ok: -1 }, { n: 1.5, ok: 1 }, { n: '30', ok: 1 }]) {
    assert.throws(() => E.veredito({ a: x, b: { n: 1, ok: 1 } }), e => e.status === 400);
  }
});

test('desligado: não sugere nem abre; rotas só de administrador', async () => {
  const db = await obter();
  await assert.rejects(E.sugerir(db), e => e.status === 409);
  await assert.rejects(E.abrir(db, { client_id: 'x', por: 'A', desconto_a: 20, desconto_b: 30, pares: [[1, 2]] }), e => e.status === 409);
  const r = await E.andamento(db);
  assert.deepEqual([r.ligado, r.aberto], [false, null]);
  assert.equal(E.ROTAS.length, 4);
  for (const [, regex, op] of E.ROTAS) { assert.equal(op.admin, true); assert.ok(C.ROTAS.some(x => x[1] === regex)); }
});

test('pares parecidos, sem repetir lote; fora os vencidos, a confirmar, etiquetados, misturados e sem oferta', async () => {
  await zera();
  const bons = await par();
  const impar = await entra({ ean: bons[0].ean, endereco: '4-A-1' });
  await par({ validade: dia(-1) });                                   // vencidos
  await par({ validade: dia(0) });                                    // vence hoje
  await par({ validade: dia(300) });                                  // ainda sem oferta
  const marcado = await par(); await cola(marcado[0].id, 20); await cola(marcado[1].id, 30);
  const duv = await par(); await (await obter()).run('UPDATE lotes SET validade_confirmar=1 WHERE id IN (?,?)', duv.map(l => l.id));
  const mist = await par(); await (await obter()).run('UPDATE lotes SET validade_alerta=? WHERE id IN (?,?)', [dia(5), ...mist.map(l => l.id)]);
  const juntos = await entra(); await entra({ ean: juntos.ean, lote: 'OUTRO' });           // mesmo produto no mesmo endereço
  await entra({ categoria: 'X' });                                    // sozinho
  const dois = await entra(); await ler({ tipo: 'TRANSFERENCIA', lote_id: dois.id, qtd: 2, endereco_destino: '5-A-1' });   // em dois endereços
  await ler({ tipo: 'RECEBIMENTO', ean: dois.ean, lote: 'Z', validade: dia(45), endereco: '6-A-1', qtd: 4 });
  const { pares } = await E.sugerir(await obter());
  const ids = pares.flatMap(p => p.lotes.map(l => l.lote_id));
  assert.equal(new Set(ids).size, ids.length);
  assert.equal(pares.length, 1);
  assert.equal(ids.filter(i => [...bons, impar].some(l => Number(l.id) === i)).length, 2);

  const base = { lote: 'a', validade: 'v', ean: '1', endereco: '1-A-1', categoria: 'RACAO', preco: 100, dias: 40, qtd: 10 };
  const p = m => E.parecidos(base, { ...base, ean: '2', lote: 'b', endereco: '2-A-1', ...m });
  assert.equal(p({}), true);
  assert.equal(p({ preco: 80, dias: 47, qtd: 7 }), true);
  for (const m of [{ preco: 79 }, { preco: null }, { categoria: 'OUTRA' }, { categoria: null }, { dias: 48 }, { qtd: 6 }]) assert.equal(p(m), false, JSON.stringify(m));
});

test('sorteio reproduz pela semente gravada, não depende da ordem pedida e usa os dois lados', async () => {
  await zera();
  const duplas = [];
  for (let i = 0; i < 12; i++) duplas.push(await par());
  await abre(duplas.map(d => [d[1], d[0]]).reverse(), {}, { semente: 'abc' });
  const a = await ve();
  const ids = duplas.map(d => d.map(l => Number(l.id)));
  const esperado = E.sortear(ids, 'abc');
  assert.deepEqual(E.sortear(ids, 'abc'), esperado);
  for (const [i, [x, y]] of esperado.entries()) {
    const doPar = a.lotes.filter(l => l.par === i + 1);
    assert.deepEqual(doPar.map(l => [l.lado, l.onde[0].lote_id]), [['a', x], ['b', y]]);
  }
  assert.equal(a.semente, 'abc');
  const primeiros = new Set(esperado.map((p, i) => p[0] === ids[i][0]));
  assert.equal(primeiros.size, 2, 'o primeiro lote não fica sempre com o mesmo lado');
});

test('abrir: entradas absurdas, um aberto por vez, repetição por client_id e critério que não muda', async () => {
  await zera();
  const db = await obter(), d = await par(), ids = d.map(l => Number(l.id));
  const ok = { client_id: 'r1', por: 'CHEFE', desconto_a: 20, desconto_b: 30, pares: [ids] };
  for (const m of [{ desconto_a: 0 }, { desconto_a: 91 }, { desconto_b: 20 }, { desconto_a: 20.5 }, { desconto_a: '' }, { desconto_a: null }, { desconto_a: true }, { desconto_a: [20] },
    { pares: [] }, { pares: 'x' }, { pares: [[ids[0]]] }, { pares: [[ids[0], ids[0]]] }, { pares: [ids, ids] }, { pares: [['1', '2']] }, { pares: [[-1, 2]] }, { client_id: '' }, { client_id: {} }, { por: '' }]) {
    await assert.rejects(E.abrir(db, { ...ok, ...m }), e => e.status === 400, JSON.stringify(m));
  }
  await assert.rejects(E.abrir(db, null), e => e.status === 400);
  await assert.rejects(E.abrir(db, { ...ok, pares: [[ids[0], 999999]] }), e => e.status === 409);
  const um = await E.abrir(db, ok), outra = await E.abrir(db, ok);
  assert.deepEqual([outra.id, outra.repetido], [um.id, true]);
  await assert.rejects(E.abrir(db, { ...ok, desconto_a: 25 }), e => e.status === 409);
  const novos = await par();
  await assert.rejects(abre([novos]), e => e.status === 409 && /aberto/.test(e.message));
  await assert.rejects(db.run("INSERT INTO ciclo_ensaios(id,client_id,pedido,desconto_a,desconto_b,criterio,prazo,minimo,semente,ev_marca,criado_em,por) VALUES('z','z','z',1,2,'c','p',1,'s',0,'c','p')"));
  const linha = () => db.get('SELECT desconto_a,desconto_b,criterio,prazo,minimo,semente,criado_em,por,client_id FROM ciclo_ensaios WHERE id=?', [um.id]);
  const antes = await linha();
  assert.equal(antes.prazo, dia(46));
  assert.equal(antes.minimo, 24);
  await cola(ids[0], 20); await ve();
  const fim = await E.encerrar(db, { id: um.id, por: 'CHEFE' });
  assert.deepEqual(await linha(), antes);
  assert.equal(fim.veredito.pode, false);
  const denovo = await E.encerrar(db, { id: um.id, por: 'OUTRA' });
  assert.deepEqual([denovo.repetido, denovo.encerrado_por, denovo.encerrado_em], [true, 'CHEFE', fim.encerrado_em]);
  await assert.rejects(E.encerrar(db, { id: 'nao', por: 'A' }), e => e.status === 404);
  await assert.rejects(E.encerrar(db, {}), e => e.status === 400);
  await abre([novos]);                                                 // encerrado, pode abrir outro
});

test('etiqueta certa conta; errada, ausente ou trocada saem da conta', async () => {
  await zera();
  const duplas = [await par(), await par(), await par()];
  await abre(duplas);
  let a = await ve();
  assert.ok(a.lotes.every(l => l.situacao === 'colar'));
  const [certo, errado, sem, trocado, desfeito, semVenda] = a.lotes;
  const id = l => l.onde[0].lote_id;
  const vende = async l => sai({ id: id(l) }, 6);
  await cola(id(certo), certo.desconto); await vende(certo);
  await cola(id(errado), 45); await vende(errado);
  await vende(sem);
  await cola(id(trocado), 45); await cola(id(trocado), trocado.desconto);
  const engano = await cola(id(desfeito), 45); await S.desfazer(await obter(), engano.grupo, 'ANA'); await cola(id(desfeito), desfeito.desconto);
  await cola(id(semVenda), semVenda.desconto);
  a = await ve();
  const s = l => { const x = a.lotes.find(y => y.par === l.par && y.lado === l.lado); return [x.situacao, x.motivo]; };
  assert.deepEqual(s(certo), ['vendeu', null]);
  assert.deepEqual(s(errado), ['fora', 'outra_etiqueta']);
  assert.deepEqual(s(sem), ['fora', 'sem_etiqueta']);
  assert.deepEqual(s(trocado), ['fora', 'outra_etiqueta']);
  assert.deepEqual(s(desfeito), ['aberto', null]);
  assert.deepEqual(s(semVenda), ['aberto', null]);
  const g = a.lados[certo.lado];
  assert.equal(g.reais, 6 * 10 * (1 - certo.desconto / 100));
  assert.equal(a.lados.a.n + a.lados.b.n, 1);
  assert.equal(a.veredito.pode, false);
});

test('lote movido, vendido em partes e desfeito; misturado, perda, contagem, entrada; prazo e nada de fora muda', async () => {
  await zera();
  const duplas = [];
  for (let i = 0; i < 4; i++) duplas.push(await par());
  const extra = await entra({ ean: duplas[1][0].ean, lote: 'FORA', endereco: '7-A-1' });
  await abre(duplas);
  const inicio = await ve();
  const [movido, partes, misto, perdido, contado, entrou, parado, vencido] = inicio.lotes;
  const id = l => l.onde[0].lote_id;
  for (const l of inicio.lotes) await cola(id(l), l.desconto);
  // movido: metade para outro endereço, vende dos dois
  await ler({ tipo: 'TRANSFERENCIA', lote_id: id(movido), qtd: 3, endereco_destino: '8-A-1' });
  const onde = (await ve()).lotes[0].onde;
  assert.equal(onde.length, 2);
  for (const o of onde) await sai({ id: o.lote_id }, o.qtd, 'Liquidação');
  // em partes, com uma venda desfeita no meio
  await sai({ id: id(partes) }, 2);
  const v = await sai({ id: id(partes) }, 4);
  await S.desfazer(await obter(), v.grupo, 'ANA');
  let a = await ve();
  assert.deepEqual([a.lotes[1].situacao, a.lotes[1].vendidas], ['aberto', 2]);
  await sai({ id: id(partes) }, 4);
  // misturado

  await S.misturar(await obter(), { origem_id: id(misto), destino_id: Number(extra.id), qtd: 1, operador: 'ANA' });
  await sai({ id: id(perdido) }, 5); await sai({ id: id(perdido) }, 1, 'RMA');
  await ler({ tipo: 'CONTAGEM', lote_id: id(contado), qtd: 4 });
  await ler({ tipo: 'RECEBIMENTO', lote_id: id(entrou), qtd: 3 });
  await sai({ id: id(parado) }, 1);
  a = await ve();
  const s = i => [a.lotes[i].situacao, a.lotes[i].motivo];
  assert.deepEqual(s(0), ['vendeu', null]);
  assert.deepEqual(s(1), ['vendeu', null]);
  assert.deepEqual(s(2), ['fora', 'misturado']);
  assert.deepEqual(s(3), ['sobrou', null]);
  assert.equal(a.lotes[3].sobrou, 1);
  assert.deepEqual(s(4), ['fora', 'contagem']);
  assert.deepEqual(s(5), ['fora', 'entrou']);
  assert.deepEqual(s(6), ['aberto', null]);
  assert.deepEqual(s(7), ['aberto', null]);
  assert.ok(vencido);

  // no prazo, o que ficou na prateleira vira desfecho; venda depois da validade não salva o lote
  const antes = await foto();
  await noFuturo(46, async () => {
    a = await ve();
    assert.deepEqual([a.lotes[6].situacao, a.lotes[7].situacao], ['sobrou', 'sobrou']);
    assert.equal(a.veredito.na_hora, true);
    assert.equal(a.veredito.pode, false);
    assert.ok(a.veredito.faltam.a > 0);
    await E.encerrar(await obter(), { id: a.id, por: 'CHEFE' });
  });
  assert.equal(await foto(), antes, 'ler e encerrar não mexem fora das próprias tabelas');
});

test('contagem que volta ao mesmo saldo não tira o lote; desligar pausa sem apagar; abrir e sugerir só leem', async () => {
  await zera();
  const d = await par();
  let antes = await foto();
  await E.sugerir(await obter());
  const { id } = await abre([d]);
  await E.andamento(await obter());
  assert.equal(await foto(), antes);
  const l = (await ve()).lotes[0], lid = l.onde[0].lote_id;
  await cola(lid, l.desconto);
  await ler({ tipo: 'CONTAGEM', lote_id: lid, qtd: 4 });
  await ler({ tipo: 'CONTAGEM', lote_id: lid, qtd: 6 });
  assert.equal((await ve()).lotes[0].situacao, 'aberto');
  const db = await obter();
  await C.mudaChaves(db, { ensaio: false });
  antes = await foto();
  const p = await ve();
  assert.deepEqual([p.id, p.pausado, p.lotes], [id, true, undefined]);
  await assert.rejects(E.encerrar(db, { id, por: 'A' }), e => e.status === 409);
  assert.equal(await foto(), antes);
  await C.mudaChaves(db, { ensaio: true });
  assert.equal((await ve()).lotes.length, 2);
});

test('tela: registra a seção de administrador e escapa o que vem do banco', async () => {
  const secoes = [], mau = '<img src=x onerror=alert(1)>';
  const ctx = { Aprender: { secao: s => secoes.push(s), carrega() {} }, api: async () => dados,
    esc: s => String(s ?? '').replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`), int: String, brl: String, uuid: () => 'u', toast() {}, confirm: () => true };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../public/ciclo/ensaio.js'), 'utf8'), ctx);
  const [s] = secoes;
  assert.deepEqual([s.id, s.ordem, s.admin], ['ensaio', 700, true]);
  let dados = { ligado: false, aberto: null };
  assert.match(await s.html(), /ligue “Comparar dois descontos”/);
  await zera();
  const d = await par({ nome: mau });
  await abre([d]);
  dados = await E.andamento(await obter());
  const h = await s.html();
  assert.ok(!h.includes('<img'));
  assert.match(h, /Cole a etiqueta de 20%/);
  assert.match(h, /Cole a etiqueta de 30%/);
  assert.match(h, /informe a validade/);
  dados = { ligado: true, minimo: 24, pares: E.PARES, aberto: null, anteriores: [] };
  assert.match(await s.html(), /24 pares/);
});

test('lote em teste mostra o desconto sorteado em toda tela, sem mexer na nota da ronda', async () => {
  await zera();
  const db = await obter(), [x, y] = await par(), solto = await entra({ endereco: '4-A-1' });
  const nota = async l => S.exposicaoLote((await S.lotesAtivos(db)).find(r => r.id === l.id), 0);
  const antes = [await nota(x), await nota(y)];
  const faixa = (await S.lotesAtivos(db)).find(r => r.id === x.id).desconto;
  await abre([[x, y]], { desconto_a: faixa === 15 ? 16 : 15, desconto_b: faixa === 35 ? 36 : 35 });
  const a = await ve(), certo = l => doLote(a, l).desconto;
  for (const l of [x, y]) {
    const r = (await S.esperadoNoEndereco(db, l.endereco)).itens.find(i => i.id === l.id);
    assert.deepEqual([r.desconto, r.desconto_faixa, r.etiquetar, r.etiquetado, r.em_teste], [certo(l), faixa, true, false, true]);
    assert.equal(r.preco_desc, +(10 * (1 - certo(l) / 100)).toFixed(2));
  }
  assert.notEqual(certo(x), certo(y));
  assert.deepEqual([await nota(x), await nota(y)], antes);
  assert.equal((await S.lotesAtivos(db)).find(r => r.id === solto.id).desconto, faixa);      // fora do teste: a faixa da loja
  await cola(x.id, certo(x));
  const colado = (await S.lotesAtivos(db)).find(r => r.id === x.id);
  assert.deepEqual([colado.etiquetar, colado.etiquetado, colado.estrategia], [false, true, `Oferta ${certo(x)}%`]);
  await C.mudaChaves(db, { ensaio: false });                                                   // desligado: volta à faixa
  assert.equal((await S.lotesAtivos(db)).find(r => r.id === y.id).desconto, faixa);
});

test('se o Ensaio falhar, as telas e a ronda seguem com o desconto da loja', async t => {
  await zera();
  const db = await obter(), [x] = await par();
  const normal = (await S.lotesAtivos(db)).map(l => [l.id, l.desconto]);
  t.mock.method(console, 'error', () => {});
  await db.run('ALTER TABLE ciclo_ensaio_lotes RENAME TO ciclo_ensaio_fora');
  try {
    assert.deepEqual((await S.lotesAtivos(db)).map(l => [l.id, l.desconto]), normal);
    // dentro de transação, a falha não pode derrubar o que vem depois
    const n = await db.tx(async q => { await S.lotesAtivos(q); return (await q.get('SELECT COUNT(*)::int AS n FROM lotes')).n; });
    assert.ok(n > 0);
    assert.ok((await S.ronda(db, { n: 5 })).enderecos.length > 0);
    assert.ok(x.id);
  } finally { await db.run('ALTER TABLE ciclo_ensaio_fora RENAME TO ciclo_ensaio_lotes'); }
});
