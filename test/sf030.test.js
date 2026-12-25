'use strict';
// SF-030: a pessoa não é recusada pela própria leitura; o que outra pessoa fez no meio continua protegido.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
process.env.PGLITE_DIR = 'memory://';
for (const v of ['DATABASE_URL', 'POSTGRES_URL', 'VERCEL', 'STOCKFLOW_LOJA', 'SESSION_SECRET', 'ADMIN_INICIAL', 'REQUIRE_LOGIN']) delete process.env[v];
const { obter } = require('../lib/db');
const S = require('../lib/service'), P = require('../lib/planograma'), C = require('../lib/conferencias');
const EAN = '7891000000017', L = { ean: EAN, lote: 'L1', validade: '2030-10-10', endereco: '3-A-1' };
const fonte = f => fs.readFileSync(path.join(__dirname, '../public', f), 'utf8');
const pausa = () => new Promise(r => setTimeout(r, 5));
let db;
const outra = async d => { await pausa(); const r = await S.leitura(db, { operador: 'OUTRA', lote_id: 1, ...d }); await pausa(); return r; };
const saldo = async () => (await db.get('SELECT qtd FROM lotes WHERE id=1')).qtd;

test.beforeEach(async () => {
  db ||= await obter();
  await db.run('TRUNCATE produtos, lotes, eventos, config, planogramas, planograma_feitos, conferencias, conferencia_itens, conferencia_ops RESTART IDENTITY');
  await S.upsertProduto(db, { ean: EAN, nome: 'FICTÍCIO', preco: 10 });
  await outra({ ...L, lote_id: undefined, tipo: 'RECEBIMENTO', qtd: 10 });
});
test.after(() => db?.close());

// Coletor de verdade (public/coletor.js) ligado ao servidor de verdade, com a rede controlada pelo teste.
async function aparelho(endereco = '3-A-1') {
  const map = new Map(), navigator = { onLine: true };
  const get = (k, d) => (map.has(k) ? JSON.parse(map.get(k)) : d), set = (k, v) => map.set(k, JSON.stringify(v));
  const ctx = vm.createContext({
    lsGet: get, lsSet: set, localStorage: { setItem: (k, v) => map.set(k, v) }, navigator, S: { login: true, op: 'ANA' }, $: () => null, toast() {}, setTimeout, clearTimeout,
    uuid: () => crypto.randomUUID(), agoraLojaISO: () => new Date().toISOString(), esc: String, window: {}, kEan: String,
    api: async (_p, { body }) => {
      const { conferir_operador, ...d } = body;
      try { return await S.leitura(db, d); } catch (e) { throw Object.assign(e, { dados: { erro: e.message } }); }
    },
  });
  const { Fila, Coletor } = vm.runInContext(fonte('coletor.js').replace('return { html, ligar };', 'return { lancar, comLayout, saldoVisto, saldoDaEntrada, loteDaEntrada: typeof loteDaEntrada === "function" ? loteDaEntrada : () => null };') + '\n({ Fila, Coletor })', ctx);
  const tela = { ...(await S.esperadoNoEndereco(db, endereco)).itens[0] };   // o que a ronda mostra; só a quantidade muda depois de cada toque
  const faz = async (d, novo) => { await pausa(); const r = await Coletor.lancar(Coletor.comLayout({ lote_id: tela.id, ...d }, ''), { espera: 2000, lotes: d.endereco_destino ? [tela, { ...tela, endereco: d.endereco_destino }] : [tela] }); if (novo !== undefined) tela.qtd = novo; await pausa(); return r; };
  return {
    Fila, Coletor, tela, faz,
    conta: q => faz({ tipo: 'CONTAGEM', ean: EAN, qtd: q, ...Coletor.saldoVisto(tela) }, q),
    // aba Entrada: produto como o aparelho o guardou (sem rede pode vir sem lotes)
    entra: async (tipo, qtd, produto) => {
      const body = Coletor.comLayout({ ...L, tipo, qtd }, '');
      Object.assign(body, Coletor.saldoDaEntrada(body, produto));
      await pausa(); await Coletor.lancar(body, { espera: 2000, lotes: [L] }); await pausa();
    },
    rede: async on => { navigator.onLine = on; if (on) await Fila.enviar(); },
    recusas: () => Array.from(Fila.rejeitados(), r => r.erro),
  };
}

test('ronda: confere, corrige e corrige outra vez na mesma tela', async () => {
  const a = await aparelho();
  for (const q of [10, 9, 8]) { await a.conta(q); assert.equal(await saldo(), q); }
  assert.deepEqual(a.recusas(), []);
});

test('ronda: etiqueta ou move parte e depois confere', async () => {
  const a = await aparelho();
  await a.faz({ tipo: 'ETIQUETA', desconto: 20 });
  await a.conta(10);
  await a.faz({ tipo: 'TRANSFERENCIA', qtd: 4, endereco_destino: '4-A-1' }, 6);
  await a.conta(5);
  assert.equal(await saldo(), 5);
  assert.deepEqual(a.recusas(), []);
});

test('sem rede: etiqueta, confere e corrige sobem em ordem quando a conexão volta', async () => {
  const a = await aparelho();
  await a.rede(false);
  await a.faz({ tipo: 'ETIQUETA', desconto: 20 });
  await a.conta(10); await a.conta(7);
  assert.equal(await saldo(), 10);
  assert.equal(a.Fila.ler().length, 3);
  await a.rede(true);
  assert.equal(await saldo(), 7);
  assert.deepEqual(a.recusas(), []);
});

test('venda de outra pessoa no meio continua recusada em toda sequência', async () => {
  const venda = { tipo: 'BAIXA', qtd: 4, motivo: 'Venda' };
  const casos = {
    'antes da primeira contagem': async a => { await outra(venda); await a.conta(10).catch(() => {}); },
    'entre duas contagens': async a => { await a.conta(10); await outra(venda); await a.conta(9).catch(() => {}); },
    'antes de etiquetar': async a => { await outra(venda); await a.faz({ tipo: 'ETIQUETA', desconto: 20 }); await a.conta(10).catch(() => {}); },
    'depois de etiquetar': async a => { await a.faz({ tipo: 'ETIQUETA', desconto: 20 }); await outra(venda); await a.conta(10).catch(() => {}); },
    'com o aparelho sem rede': async a => { await a.rede(false); await a.conta(10); await a.conta(9); await outra(venda); await a.rede(true); },
    'move 4 sem rede e confere 6': async a => { await a.rede(false); await a.faz({ tipo: 'TRANSFERENCIA', qtd: 4, endereco_destino: '4-A-1' }, 6); await a.conta(6); await outra(venda); await a.rede(true); return 2; },
    'recebe 4 sem rede e conta 14': async a => { const p = await S.infoProduto(db, EAN); await a.rede(false); await a.entra('RECEBIMENTO', 4, p); await a.entra('CONTAGEM', 14, p); await outra(venda); await a.rede(true); return 10; },
    'mesma sequência, produto guardado sem lotes': async a => { await a.rede(false); await a.entra('RECEBIMENTO', 4); await a.entra('CONTAGEM', 14); await outra(venda); await a.rede(true); return 10; },
    'venda entre dois lançamentos próprios': async a => { await a.faz({ tipo: 'ETIQUETA', desconto: 20 }); await outra(venda); await a.faz({ tipo: 'ETIQUETA', desconto: 20 }); await a.conta(10).catch(() => {}); },
    'venda desfeita por quem vendeu': async a => { await a.rede(false); await a.faz({ tipo: 'ETIQUETA', desconto: 20 }); await a.conta(9); const r = await outra(venda); await S.desfazer(db, r.grupo, 'OUTRA'); await a.rede(true); return 10; },
  };
  for (const [nome, faz] of Object.entries(casos)) {
    await db.run('TRUNCATE lotes, eventos RESTART IDENTITY');
    await outra({ ...L, lote_id: undefined, tipo: 'RECEBIMENTO', qtd: 10 });
    const a = await aparelho();
    const esperado = await faz(a) ?? 6;
    assert.equal(await saldo(), esperado, nome);
    assert.ok(a.recusas().length >= 1, nome);
  }
});

test('lançamento anterior estornado ou desconhecido não serve de referência', async () => {
  const visto = (await S.esperadoNoEndereco(db, '3-A-1')).itens[0];
  const d = { tipo: 'CONTAGEM', lote_id: 1, qtd: 9, operador: 'ANA', saldo_visto: 10, atualizado_visto: visto.atualizado_em };
  const r = await outra({ tipo: 'CONTAGEM', qtd: 8, client_id: 'c1' });
  await S.desfazer(db, r.grupo, 'ANA');
  for (const depois_de of [['c1'], ['nao-existe'], 'c1', [], null]) await assert.rejects(S.leitura(db, { ...d, depois_de }), { status: 409 });
  await assert.rejects(S.leitura(db, d), { status: 409 });
  assert.equal(await saldo(), 10);
});

test('entrada "Contar" repetida sem rede, com o produto guardado no aparelho', async () => {
  const a = await aparelho(), produto = await S.infoProduto(db, EAN);
  await a.rede(false);
  await a.entra('CONTAGEM', 8, produto); await a.entra('CONTAGEM', 7, produto);
  await a.rede(true);
  assert.equal(await saldo(), 7);
  await a.rede(false);
  await a.entra('RECEBIMENTO', 5, produto); await a.entra('CONTAGEM', 11, produto);
  await a.rede(true);
  assert.equal(await saldo(), 11);
  assert.deepEqual(a.recusas(), []);
});

test('venda antiga desfeita por quem vendeu, depois de a tela abrir, recusa a contagem', async () => {
  const v = await outra({ tipo: 'BAIXA', qtd: 4, motivo: 'Venda' }), a = await aparelho();
  await a.faz({ tipo: 'ETIQUETA', desconto: 20 });
  await a.rede(false); await a.conta(6);
  await S.desfazer(db, v.grupo, 'OUTRA');
  await a.rede(true);
  assert.equal(await saldo(), 10);
  assert.equal(a.recusas().length, 1);
});

test('contagem própria aceita no meio não esconde a de outra pessoa', async () => {
  const v = (await S.esperadoNoEndereco(db, '3-A-1')).itens[0];
  await outra({ tipo: 'CONTAGEM', qtd: 7 });
  const ts = new Date().toISOString();                 // contagem cega mais velha que a de outra pessoa é recusada (SF-035)
  await S.leitura(db, { lote_id: v.id, operador: 'ANA', tipo: 'CONTAGEM', qtd: 10, client_id: 'c1', ts });
  await assert.rejects(S.leitura(db, { lote_id: v.id, operador: 'ANA', tipo: 'CONTAGEM', qtd: 9, client_id: 'c2', depois_de: ['c1'], ...{ saldo_visto: v.qtd, atualizado_visto: v.atualizado_em } }), { status: 409 });
});

test('todo lançamento de lote nas telas do coletor diz em quais lotes mexe', () => {
  const chamadas = fs.readFileSync(path.join(__dirname, '../public/coletor.js'), 'utf8').split(/(?:await|return) lancar\(/).slice(1).map(c => c.slice(0, 520));
  assert.equal(chamadas.length, 6);
  for (const c of chamadas) assert.match(c, /\blotes: \[/, c.slice(0, 90));
  assert.match(chamadas.find(c => c.includes("'TRANSFERENCIA'")), /lotes: \[it, \{ \.\.\.it, endereco: dest \}\]/);
});

test('sem rede: duas baixas próprias e contagem, com ou sem os lotes guardados', async () => {
  for (const guardado of [true, false]) {
    await db.run('TRUNCATE lotes, eventos RESTART IDENTITY');
    await outra({ ...L, lote_id: undefined, tipo: 'RECEBIMENTO', qtd: 10 });
    const a = await aparelho(), produto = guardado ? await S.infoProduto(db, EAN) : undefined;
    await a.rede(false);
    for (const qtd of [2, 3]) await a.faz({ tipo: 'BAIXA', qtd, motivo: 'Venda' });
    await a.entra('CONTAGEM', 4, produto);
    await a.rede(true);
    assert.equal(await saldo(), 4);
    assert.deepEqual(a.recusas(), []);
  }
});

test('sem rede: move para endereço que já tem o lote e confere o destino pela lista guardada', async () => {
  await outra({ ...L, lote_id: undefined, tipo: 'RECEBIMENTO', qtd: 3, endereco: '4-A-1' });
  const a = await aparelho(), destino = { ...(await S.esperadoNoEndereco(db, '4-A-1')).itens[0] };
  const confere = async () => { await a.Coletor.lancar({ tipo: 'CONTAGEM', lote_id: destino.id, ean: EAN, qtd: 7, layout: '', ...a.Coletor.saldoVisto(destino) }, { espera: 2000, lotes: [destino] }); };
  await a.rede(false);
  await a.faz({ tipo: 'TRANSFERENCIA', qtd: 4, endereco_destino: '4-A-1' }, 6); await confere();
  await a.rede(true);
  assert.deepEqual(a.recusas(), []);
  assert.deepEqual((await db.all('SELECT qtd FROM lotes ORDER BY id')).map(l => l.qtd), [6, 7]);
});

test('lançamento próprio recusado no meio não quebra a sequência', async () => {
  const a = await aparelho();
  await a.faz({ tipo: 'ETIQUETA', desconto: 20 });
  await assert.rejects(a.faz({ tipo: 'TRANSFERENCIA', qtd: 4, endereco_destino: '3-A-1' }), { status: 400 });
  await a.conta(9);
  assert.equal(await saldo(), 9);
});

test('conferência sem rede: remover e ler de novo um lote novo continua valendo', async () => {
  const c = await C.abrir(db, { tipo: 'VALIDADE', operador: 'ANA' }), novo = { ...L, lote: 'NOVO', qtd: 5, modo: 'novo' };
  const x = await C.adicionarItem(db, c.id, { ...novo, client_id: 'n1' }, 'ANA'), ts = new Date().toISOString();
  await pausa();
  await C.removerItem(db, c.id, x.item.id, 'ANA');
  await C.adicionarItem(db, c.id, { ...novo, ts, client_id: 'n2' }, 'ANA');
  assert.equal((await db.get("SELECT qtd FROM lotes WHERE lote='NOVO'")).qtd, 5);
});

test('contagem feita antes de um recebimento não apaga o que chegou', async () => {
  const c = await C.abrir(db, { tipo: 'VALIDADE', operador: 'ANA' }), ts = new Date().toISOString();
  await outra({ tipo: 'RECEBIMENTO', qtd: 5, ...L, lote_id: undefined });
  await assert.rejects(S.leitura(db, { tipo: 'CONTAGEM', lote_id: 1, qtd: 10, operador: 'ANA', ts }), { status: 409 });
  await assert.rejects(C.adicionarItem(db, c.id, { ...L, qtd: 10, ts, client_id: 'x' }, 'ANA'), { status: 409 });
  assert.equal(await saldo(), 15);
  assert.equal((await C.adicionarItem(db, c.id, { ...L, qtd: 15, ts: new Date().toISOString(), client_id: 'y' }, 'ANA')).estoque.depois, 15);
});

test('recebeu e depois contou sem rede: os dois sobem juntos e a contagem vale', async () => {
  const t1 = new Date().toISOString(); await pausa(); const t2 = new Date().toISOString(); await pausa();
  await outra({ ...L, lote_id: undefined, tipo: 'RECEBIMENTO', qtd: 5, ts: t1 });
  await S.leitura(db, { tipo: 'CONTAGEM', lote_id: 1, qtd: 14, operador: 'ANA', ts: t2 });
  assert.equal(await saldo(), 14);
});

test('conferência se repete uma vez depois de um deadlock', async () => {
  const c = await C.abrir(db, { tipo: 'VALIDADE', operador: 'ANA' }), tx = db.tx;
  let n = 0;
  db.tx = async f => { if (n++ === 0) { await tx(f).catch(() => {}); throw Object.assign(new Error('deadlock detected'), { code: '40P01' }); } return tx(f); };
  try { await C.adicionarItem(db, c.id, { ...L, qtd: 9, client_id: 'd' }, 'ANA'); } finally { db.tx = tx; }
  assert.equal(await saldo(), 9);
});

// Falha só o fechamento da transação de fora: o banco desfaz tudo e a operação precisa repetir do zero.
async function tropeca(code, vezes, f) {
  const tx = db.tx; let n = 0;
  db.tx = async g => { if (n++ < vezes) { await tx(async t => { await g(t); throw new Error('desfaz'); }).catch(e => { if (e.message !== 'desfaz') throw e; }); throw Object.assign(new Error('banco'), { code }); } return tx(g); };
  try { return await f(); } finally { db.tx = tx; }
}
const contas = async () => [(await db.all('SELECT qtd FROM lotes ORDER BY id')).map(l => l.qtd).join(), Number((await db.get('SELECT COALESCE(SUM(delta),0) AS n FROM eventos WHERE desfeito=0')).n)];

test('operações de estoque repetem até duas vezes quando o banco recusa, e gravam uma vez só', async () => {
  const E2 = '7891000000024';
  const receb = async (lote, qtd, mais) => (await outra({ ...L, lote_id: undefined, lote, tipo: 'RECEBIMENTO', qtd, ...mais })).lote;
  const casos = {
    leitura: () => S.leitura(db, { lote_id: 1, tipo: 'BAIXA', motivo: 'Venda', qtd: 3, operador: 'BIA' }),
    misturar: async () => { const o = await receb('L2', 5); return () => S.misturar(db, { origem_id: o.id, destino_id: 1, qtd: 2, operador: 'BIA' }); },
    confirmarValidade: async () => { const o = await receb('L3', 5, { validade: '', validade_confirmar: true }); return () => S.confirmarValidade(db, { lote_id: o.id, validade: '2030-12-12', operador: 'BIA' }); },
    ajusteTotal: () => S.ajusteTotal(db, { ean: EAN, endereco: '3-A-1', qtd_total: 4, operador: 'BIA' }),
    desfazer: async () => { const v = await S.leitura(db, { lote_id: 1, tipo: 'BAIXA', motivo: 'Venda', qtd: 3, operador: 'BIA' }); return () => S.desfazer(db, v.grupo, 'BIA'); },
    vincularCodigo: async () => { await receb('L1', 5, { ean: E2, nome: 'OUTRO' }); return () => S.vincularCodigo(db, { de: E2, para: EAN, operador: 'BIA' }); },
  };
  for (const [nome, prepara] of Object.entries(casos)) {
    const roda = async (code, vezes) => {
      await db.run('TRUNCATE produtos, lotes, eventos, produto_codigos RESTART IDENTITY');
      await S.upsertProduto(db, { ean: EAN, nome: 'FICTÍCIO', preco: 10 }); await receb('L1', 10); await pausa();
      const pronto = prepara.constructor.name === 'AsyncFunction' ? await prepara() : prepara;
      await pausa(); await tropeca(code, vezes, pronto);
      const c = await contas(); assert.equal(c[0].split(',').reduce((s, q) => s + Number(q), 0), c[1], nome); return c;
    };
    const certo = await roda('', 0);
    for (const code of ['40P01', '23505']) for (const vezes of [1, 2]) assert.deepEqual(await roda(code, vezes), certo, `${nome} ${code} ${vezes}`);
    await assert.rejects(roda('40P01', 3), { code: '40P01' }, nome);        // não insiste para sempre
    await assert.rejects(roda('22003', 1), { code: '22003' }, nome);        // outro erro não repete
  }
});

test('quem mexe em lote trava a tabela do layout antes dos lotes', async () => {
  const fontes = { 'service.js': ['vincularCodigo', 'leitura', 'misturar', 'confirmarValidade', 'ajusteTotal', 'desfazer'], 'planograma.js': ['aplicar', 'estornar'], 'auditoria.js': ['concluirTx'], 'excel.js': ['importar'] };
  for (const [arq, funcoes] of Object.entries(fontes)) {
    const s = fs.readFileSync(path.join(__dirname, '../lib', arq), 'utf8');
    for (const f of funcoes) {
      const i = s.indexOf(`async function ${f}(`); assert.ok(i >= 0, f);
      const corpo = s.slice(i, s.indexOf('\n}', i)), trava = corpo.search(/travaLeitura\(|travaPlano\(|travaEstoque\(/), lote = corpo.search(/(FROM|UPDATE|INTO) (lotes|eventos)[^`']*(FOR UPDATE|SET|VALUES)/);
      assert.ok(trava >= 0 && (lote < 0 || trava < lote), `${arq} ${f}`);
    }
  }
});

test('conferência: apagar, editar e remover travam a tabela do layout logo depois da conferência', () => {
  const s = fs.readFileSync(path.join(__dirname, '../lib/conferencias.js'), 'utf8');
  assert.match(s, /const travada = [\s\S]{0,260}FOR UPDATE', \[c0\.id\]\); await S\.travaLeitura\(t\); return fn\(/);
});

test('código juntado a outro produto no meio do caminho: nada fica com o código apagado', async () => {
  const E2 = '7891000000024', E3 = '7891000000031', antes = f => { let n = 0; return { ...db, tx: async g => { if (!n++) await f(); return db.tx(g); } }; };
  const orfaos = async () => (await db.all('SELECT x.ean FROM (SELECT ean FROM lotes UNION ALL SELECT ean FROM conferencia_itens) x LEFT JOIN produtos p ON p.ean=x.ean WHERE p.ean IS NULL')).length;
  for (const alias of [true, false]) for (const tipo of ['RECEBIMENTO', 'VALIDADE']) {
    await outra({ ...L, lote_id: undefined, ean: E2, nome: 'OUTRO', tipo: 'RECEBIMENTO', qtd: 5 });
    const c = await C.abrir(db, { tipo, operador: 'ANA' }), chega = antes(() => S.vincularCodigo(db, { de: E2, para: EAN, alias, operador: 'GER' }));
    const item = C.adicionarItem(chega, c.id, { ...L, ean: E2, qtd: 20, client_id: tipo + alias }, 'ANA');
    if (alias) assert.equal((await item).item.ean, EAN); else await assert.rejects(item, { status: 422 });
    assert.equal(await orfaos(), 0, tipo + alias); await db.run('DELETE FROM produto_codigos');
  }
  await outra({ ...L, lote_id: undefined, ean: E2, nome: 'OUTRO', tipo: 'RECEBIMENTO', qtd: 5 }); await S.upsertProduto(db, { ean: E3, nome: 'TERCEIRO' });
  await assert.rejects(S.vincularCodigo(antes(() => S.vincularCodigo(db, { de: EAN, para: E3, operador: 'GER' })), { de: E2, para: EAN, operador: 'GER' }), { status: 409 });
  assert.equal(await orfaos(), 0);
});

test('toda ação do plano trava a tabela antes da linha', async () => {
  await S.setGondolasCfg(db, { 3: { modulos: 2, lados: 'A' } });
  const tx = db.tx, passos = [];
  db.tx = f => tx(t => { const g = ['get', 'run', 'all']; for (const k of g) { const o = t[k]; t[k] = (sql, a) => { passos.push(sql); return o(sql, a); }; } return f(t); });
  const confere = async (nome, f) => {
    passos.length = 0;
    const r = await f();
    const tabela = passos.findIndex(s => /LOCK TABLE planogramas/.test(s)), linha = passos.findIndex(s => /FROM planogramas WHERE id=\? FOR UPDATE/.test(s));
    assert.ok(tabela >= 0 && linha > tabela, nome);
    return r;
  };
  try {
    const p = await P.criar(db, 'ANA'), doc = structuredClone(p.doc), a = doc.gondolas[3].A;
    [a[0], a[1]] = [a[1], a[0]];
    let v = await confere('salvar', () => P.salvar(db, p.id, { versao: p.versao, doc }));
    v = await confere('publicar', () => P.publicar(db, p.id, { versao: v.versao }, 'ANA'));
    v = await confere('reabrir', () => P.reabrir(db, p.id));
    await P.publicar(db, p.id, { versao: v.versao }, 'ANA');
    const previa = await P.previa(db, p.id);
    await confere('aplicar', () => P.aplicar(db, p.id, previa, 'ANA'));
    await confere('estornar', () => P.estornar(db, p.id, 'ANA'));
    await confere('descartar', () => P.descartar(db, p.id));
  } finally { db.tx = tx; }
});

test('conferência: leitura vencida não oferece "Tentar de novo"', () => {
  const s = fonte('conferencias.js'), venceu = vm.runInNewContext(s.match(/const venceu = (.+);/)[1]);
  for (const f of ['service.js', 'conferencias.js']) {
    const msgs = [...fs.readFileSync(path.join(__dirname, '../lib', f), 'utf8').matchAll(/HttpError\(409, '([^']*(?:conte de novo|layout da loja m|leia o produto de novo)[^']*)'/gi)].map(m => m[1]);
    assert.ok(msgs.length, f);
    for (const m of msgs) assert.ok(venceu({ motivo: m }), m);
  }
  assert.equal(venceu({ motivo: 'quantidade inválida' }), false);
});

test('coletor: etiqueta própria não esconde uma venda no mesmo milissegundo da entrada', async () => {
  const ts = (await db.get('SELECT atualizado_em FROM lotes WHERE id=1')).atualizado_em;
  await outra({ tipo: 'BAIXA', motivo: 'Venda', qtd: 1, ts });
  await S.leitura(db, { lote_id: 1, tipo: 'ETIQUETA', desconto: 20, operador: 'ANA', client_id: 'etq' });
  await assert.rejects(S.leitura(db, { lote_id: 1, tipo: 'CONTAGEM', qtd: 10, operador: 'ANA',
    saldo_visto: 10, atualizado_visto: ts, depois_de: ['etq'] }), { status: 409 });
  assert.equal(await saldo(), 9);
});
