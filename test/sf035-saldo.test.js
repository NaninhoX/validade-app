'use strict';
// SF-035 J0: o que outra pessoa fez no meio não é apagado, e repetir um envio não move estoque duas vezes.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
process.env.PGLITE_DIR = 'memory://';
for (const v of ['DATABASE_URL', 'POSTGRES_URL', 'VERCEL', 'STOCKFLOW_LOJA', 'SESSION_SECRET', 'ADMIN_INICIAL', 'REQUIRE_LOGIN']) delete process.env[v];
const { obter } = require('../lib/db');
const S = require('../lib/service'), C = require('../lib/conferencias');
const EAN = '7891000000017', L = { ean: EAN, lote: 'L1', validade: '2030-10-10', endereco: '3-A-1' };
const fonte = f => fs.readFileSync(path.join(__dirname, '../public', f), 'utf8');
const pausa = () => new Promise(r => setTimeout(r, 5));
const agora = () => new Date().toISOString();
let db;
const faz = async d => { await pausa(); const r = await S.leitura(db, { operador: 'OUTRA', lote_id: 1, ...d }); await pausa(); return r; };
const receb = (lote, qtd) => faz({ ...L, lote_id: undefined, lote, tipo: 'RECEBIMENTO', qtd });
const venda = qtd => faz({ tipo: 'BAIXA', motivo: 'Venda', qtd });
const saldo = async (id = 1) => (await db.get('SELECT qtd FROM lotes WHERE id=?', [id])).qtd;

test.beforeEach(async () => {
  db ||= await obter();
  await db.run('TRUNCATE produtos, lotes, eventos, config, planogramas, planograma_feitos, conferencias, conferencia_itens, conferencia_ops RESTART IDENTITY');
  await S.upsertProduto(db, { ean: EAN, nome: 'FICTÍCIO', preco: 10 });
  await receb('L1', 10);
});
// estoque igual ao histórico, sempre
test.afterEach(async () => {
  const a = await db.get('SELECT COALESCE(SUM(qtd),0) AS n FROM lotes'), b = await db.get('SELECT COALESCE(SUM(delta),0) AS n FROM eventos WHERE desfeito=0');
  assert.equal(Number(a.n), Number(b.n), 'soma do estoque diferente do histórico');
});
test.after(() => db?.close());

// ---------- 1. Ajustar quantidade no painel ----------
async function painel(digita) {
  const tela = (await S.lotesAtivos(db))[0], avisos = [], cargas = [];
  const src = fonte('dashboard.js'), corta = ini => { const i = src.indexOf(ini); return src.slice(i, src.indexOf('\n}', i) + 2); };
  const ctx = vm.createContext({
    window: { __lotes: { 1: tela } }, S: { op: 'ANA', cfg: {} }, E: { offset: 0, total: 0, vista: 'lote' }, $: () => ({}),
    uuid: () => crypto.randomUUID(), toast: (m, c) => avisos.push([m, c]), dialogo: async () => ({ qtd: digita }),
    carregaResumo: () => cargas.push('resumo'), carregaEstoque: async () => cargas.push('lista'),
    api: async (_u, { body }) => S.leitura(db, body),
  });
  const acao = vm.runInContext(corta('async function enviar(') + '\n' + corta('async function acaoLote(') + '\nacaoLote', ctx);
  return { avisos, cargas, ajusta: () => acao({ target: { closest: () => ({ dataset: { act: 'ajuste', id: '1' } }) } }) };
}

test('painel: ajuste com tela velha não desfaz a venda, avisa e recarrega a lista', async () => {
  const p = await painel('4');
  await venda(3);
  await p.ajusta();
  assert.equal(await saldo(), 7);
  assert.match(p.avisos[0][0], /saldo mudou/i);
  assert.equal(p.avisos[0][1], 'bad');
  assert.ok(p.cargas.includes('lista'));
});

test('painel: ajuste com tela em dia vale', async () => {
  const p = await painel('4');
  await p.ajusta();
  assert.equal(await saldo(), 4);
  assert.equal(p.avisos[0][1], 'ok');
});

// ---------- 2. Contagem sem rede e sem saldo visto ----------
const cega = (ts, mais) => S.leitura(db, { ...L, tipo: 'CONTAGEM', qtd: 10, operador: 'BIA', ts, ...mais });

test('contagem sem saldo visto é recusada se outra origem mexeu depois', async () => {
  const casos = {
    mistura: async () => { await receb('L2', 10); const ts = agora(); await pausa(); await S.misturar(db, { origem_id: 1, destino_id: 2, qtd: 4, operador: 'ANA' }); return [ts, 6]; },
    ajuste: async () => { const ts = agora(); await faz({ tipo: 'AJUSTE', qtd: 2 }); return [ts, 2]; },
    contagem: async () => { const ts = agora(); await faz({ tipo: 'CONTAGEM', qtd: 7 }); return [ts, 7]; },
    'ajuste desfeito por outra pessoa': async () => { const r = await faz({ tipo: 'AJUSTE', qtd: 2 }); const ts = agora(); await pausa(); await S.desfazer(db, r.grupo, 'OUTRA'); return [ts, 10]; },
  };
  for (const [nome, prepara] of Object.entries(casos)) {
    await db.run('TRUNCATE lotes, eventos RESTART IDENTITY'); await receb('L1', 10);
    const [ts, fica] = await prepara();
    await assert.rejects(cega(ts, { client_id: nome }), { status: 409 }, nome);
    assert.equal(await saldo(), fica, nome);
  }
});

test('contagem sem saldo visto: a mais nova vence, e a do próprio aparelho não é recusada', async () => {
  await faz({ tipo: 'AJUSTE', qtd: 8 });                                   // antes da contagem: já está na prateleira
  const t0 = agora(); await faz({ tipo: 'CONTAGEM', qtd: 8 });             // conferiu sem mudar nada: não é movimento
  await cega(t0, { qtd: 9 }); assert.equal(await saldo(), 9);
  const ts = agora();
  await faz({ tipo: 'AJUSTE', qtd: 5, client_id: 'meu', operador: 'BIA' });
  await cega(ts, { qtd: 6, depois_de: ['meu'] }); assert.equal(await saldo(), 6);
});

test('contagem sem rede reenviada não duplica; a de outro aparelho, mais velha, é recusada', async () => {
  const t1 = agora(); await pausa(); const t2 = agora(); await pausa();
  const d = { qtd: 8, client_id: 'a1' };
  await cega(t2, d);
  assert.equal((await cega(t2, d)).duplicado, true);
  await assert.rejects(cega(t1, { operador: 'ANA', qtd: 9, client_id: 'b1' }), { status: 409 });
  assert.equal(await saldo(), 8);
});

// ---------- 3. Editar item de conferência ----------
const abre = () => C.abrir(db, { tipo: 'VALIDADE', operador: 'ANA' });
const bipa = (c, qtd, mais) => C.adicionarItem(db, c.id, { ...L, qtd, client_id: 'i1', ts: agora(), ...mais }, 'ANA');

test('editar item depois de venda de outra pessoa é recusado e a venda fica', async () => {
  const c = await abre(); await bipa(c, 10);
  await venda(3);
  await assert.rejects(C.editarItem(db, c.id, 'i1', { qtd: 9 }, 'ANA'), { status: 409 });
  assert.equal(await saldo(), 7);
  assert.equal((await C.detalhe(db, c.id)).itens[0].qtd, 10);
});

test('editar item: venda desfeita ou mistura depois da leitura também recusam', async () => {
  const v = await venda(2);
  const c = await abre(); await bipa(c, 8);
  await S.desfazer(db, v.grupo, 'OUTRA');
  await assert.rejects(C.editarItem(db, c.id, 'i1', { qtd: 7 }, 'ANA'), { status: 409 });
  await receb('L2', 5);
  const d = await abre(); await C.adicionarItem(db, d.id, { ...L, lote: 'L2', qtd: 5, client_id: 'i2' }, 'ANA');
  await S.misturar(db, { origem_id: 2, destino_id: 1, qtd: 2, operador: 'BIA' });
  await assert.rejects(C.editarItem(db, d.id, 'i2', { qtd: 4 }, 'ANA'), { status: 409 });
  assert.equal(await saldo(2), 3);
});

test('editar item sem movimento alheio continua valendo, várias vezes e juntando linhas', async () => {
  const c = await abre(); await bipa(c, 10); await bipa(c, 1, { client_id: 'i1b' });
  await faz({ tipo: 'ETIQUETA', desconto: 20 });                           // etiqueta não mexe no saldo
  for (const q of [9, 12, 8]) { await C.editarItem(db, c.id, 'i1', { qtd: q }, 'ANA'); assert.equal(await saldo(), q); }
  await C.adicionarItem(db, c.id, { ...L, lote: 'L9', qtd: 3, client_id: 'i9', modo: 'novo' }, 'ANA');
  await C.editarItem(db, c.id, 'i9', { lote: 'L1' }, 'ANA');
  assert.equal(await saldo(), 11);
});

test('editar para um lote que outra pessoa vendeu depois da leitura é recusado', async () => {
  await receb('L2', 5);
  const c = await abre(); await C.adicionarItem(db, c.id, { ...L, lote: 'L3', qtd: 1, client_id: 'i3', modo: 'novo' }, 'ANA');
  await faz({ tipo: 'BAIXA', motivo: 'Venda', qtd: 2, lote_id: 2 });
  await assert.rejects(C.editarItem(db, c.id, 'i3', { lote: 'L2' }, 'ANA'), { status: 409 });
  assert.equal(await saldo(2), 3);
});

// ---------- 4. Fechar o módulo ----------
async function modulo() {
  await receb('L2', 1);
  const c = await abre(); await C.adicionarItem(db, c.id, { ...L, lote: 'L2', qtd: 1, client_id: 'm' }, 'ANA');
  const lista = (await C.faltantes(db, c.id)).modulos[0].faltam;
  return { c, visto: lista[0] };
}
const resolve = (c, acao, visto) => C.resolverFaltantes(db, c.id, { itens: [{ lote_id: 1, acao, ...visto }] }, 'ANA');

test('"não achei" e "vendido" deixam o que chegou depois que a lista abriu, com tela nova ou antiga', async () => {
  for (const acao of ['nao_achei', 'vendido']) for (const nova of [true, false]) {
    await db.run('TRUNCATE lotes, eventos, conferencias, conferencia_itens, conferencia_ops RESTART IDENTITY'); await receb('L1', 10);
    const { c, visto } = await modulo(), extra = nova ? { visto_ate: visto.visto_ate } : {};
    await receb('L1', 5);
    assert.equal((await resolve(c, acao, extra)).resolvidos, 1);
    assert.equal(await saldo(), 5, `${acao} ${nova}`);
    assert.equal((await resolve(c, acao, extra)).resolvidos, 0);           // reenvio não zera o que chegou
    assert.equal(await saldo(), 5, `${acao} ${nova} reenvio`);
  }
});

test('"não achei": venda no meio, transferência que chegou e nada novo', async () => {
  const { c, visto } = await modulo();
  await venda(8); await receb('L1', 5);
  await resolve(c, 'nao_achei', { visto_ate: visto.visto_ate });
  assert.equal(await saldo(), 5);
  await db.run('TRUNCATE lotes, eventos, conferencias, conferencia_itens, conferencia_ops RESTART IDENTITY'); await receb('L1', 10);
  const m = await modulo();
  await resolve(m.c, 'nao_achei', { visto_ate: 'lixo' });
  assert.equal(await saldo(), 0);
});

test('"não achei" com chegada depois ainda encurta a validade das outras caixas e não deixa apagar a conferência', async () => {
  await faz({ ...L, lote_id: undefined, lote: 'LONGO', validade: '2031-01-01', tipo: 'RECEBIMENTO', qtd: 2 });
  const c = await abre();
  await C.adicionarItem(db, c.id, { ...L, lote: 'LONGO', validade: '2031-01-01', qtd: 2, client_id: 'm' }, 'ANA');
  const visto = (await C.faltantes(db, c.id)).modulos[0].faltam[0];
  await receb('L1', 5);
  await resolve(c, 'nao_achei', { visto_ate: visto.visto_ate });
  assert.equal(await saldo(), 5);
  assert.equal((await db.get("SELECT validade_alerta AS v FROM lotes WHERE lote='LONGO'")).v, '2030-10-10');
  await assert.rejects(C.apagar(db, c.id), { status: 409 });
});

test('a tela de conferência devolve o que viu na lista', () => {
  assert.match(fonte('conferencias.js'), /visto_ate/);
});

// ---------- 5. Completei outra caixa ----------
const mist = mais => ({ origem_id: 1, destino_id: 2, qtd: 3, operador: 'ANA', client_id: 'm-1', ...mais });

test('misturar repetido move uma vez; mesmo código com outro conteúdo é recusado', async () => {
  await receb('L2', 10);
  const a = await S.misturar(db, mist()), b = await S.misturar(db, mist());
  assert.equal(b.duplicado, true); assert.equal(b.grupo, a.grupo);
  assert.deepEqual([await saldo(1), await saldo(2)], [7, 13]);
  await assert.rejects(S.misturar(db, mist({ qtd: 4 })), { status: 409 });
  await assert.rejects(S.leitura(db, { lote_id: 1, tipo: 'BAIXA', motivo: 'Venda', qtd: 1, operador: 'ANA', client_id: 'm-1' }), { status: 409 });
  await S.misturar(db, mist({ qtd: 7, client_id: 'm-2' }));                // repetição depois de a origem zerar
  assert.equal((await S.misturar(db, mist({ qtd: 7, client_id: 'm-2' }))).duplicado, true);
  assert.deepEqual([await saldo(1), await saldo(2)], [0, 20]);
});

test('misturar sem código (tela antiga) continua funcionando', async () => {
  await receb('L2', 10);
  const d = mist({ client_id: undefined });
  await S.misturar(db, d); await S.misturar(db, d);
  assert.deepEqual([await saldo(1), await saldo(2)], [4, 16]);
});

test('coletor repete o mesmo código até o envio dar certo ou o lote mudar', () => {
  const map = new Map();
  const ctx = vm.createContext({ lsGet: (k, d) => (map.has(k) ? JSON.parse(map.get(k)) : d), lsSet: (k, v) => map.set(k, JSON.stringify(v)), uuid: () => crypto.randomUUID(), window: {} });
  const Col = vm.runInContext(fonte('coletor.js').replace('return { html, ligar };', 'return { idMistura };') + '\nColetor', ctx);
  const o = { id: 1, atualizado_em: 'a' }, d = { id: 2, atualizado_em: 'a' };
  const id = Col.idMistura(o, d, 3);
  assert.equal(Col.idMistura(o, d, 3), id);
  assert.notEqual(Col.idMistura(o, d, 4), id);
  assert.notEqual(Col.idMistura({ ...o, atualizado_em: 'b' }, d, 4), Col.idMistura(o, d, 4));
  assert.match(fonte('coletor.js'), /client_id: idMistura\(/);
});

// ---------- 6. Quantidade vazia ----------
test('quantidade nula, vazia, ausente ou sem ser número é recusada com 400 e nada muda', async () => {
  await receb('L2', 10);
  for (const q of [null, '', '  ', undefined, false, true, [], [5], {}]) {
    const nome = JSON.stringify(q) ?? 'ausente';
    for (const tipo of ['CONTAGEM', 'AJUSTE']) await assert.rejects(faz({ tipo, qtd: q }), { status: 400 }, tipo + ' ' + nome);
    await assert.rejects(S.ajusteTotal(db, { ean: EAN, endereco: '3-A-1', qtd_total: q, operador: 'ANA' }), { status: 400 }, 'total ' + nome);
    await assert.rejects(S.misturar(db, mist({ qtd: q, client_id: undefined })), { status: 400 }, 'misturar ' + nome);
  }
  assert.deepEqual([await saldo(1), await saldo(2)], [10, 10]);
  await faz({ tipo: 'CONTAGEM', qtd: '0' });
  assert.equal(await saldo(), 0);
});

test('duas correções do mesmo lote: a segunda precisa de nova leitura', async () => {
  async function pergunta(operador, lote) {
    const c = await C.abrir(db, { tipo: 'VALIDADE', operador, endereco: L.endereco });
    const envia = extra => C.adicionarItem(db, c.id, { ...L, lote, qtd: 10, client_id: 'corr-' + lote, ...extra }, operador);
    await assert.rejects(envia({}), e => e.status === 409 && e.dados.candidatos[0].id === 1);
    return () => envia({ modo: 'corrigir', lote_id: 1 });
  }
  const ana = await pergunta('ANA', 'B'), bia = await pergunta('BIA', 'C');
  await ana();
  await ana(); // reenvio legítimo
  await assert.rejects(bia(), { status: 409 });
  assert.deepEqual(await db.all('SELECT lote, qtd FROM lotes WHERE qtd>0'), [{ lote: 'B', qtd: 10 }]);
});

test('recebimento durante a leitura dos faltantes fica no estoque', async () => {
  const { c } = await modulo();
  let chegou = false;
  const intercalado = Object.create(db);
  intercalado.all = async (sql, args) => {
    const rows = await db.all(sql, args);
    if (!chegou && sql.includes('FROM lotes l LEFT JOIN produtos')) {
      chegou = true;
      await receb('L1', 3);
    }
    return rows;
  };
  const visto = (await C.faltantes(intercalado, c.id)).modulos[0].faltam[0];
  assert.equal(chegou, true);
  assert.equal(visto.qtd, 10);
  await resolve(c, 'nao_achei', { visto_ate: visto.visto_ate });
  assert.equal(await saldo(), 3);
});

test('a fila pode repetir a decisão de correção nas leituras do mesmo item', async () => {
  const c = await abre();
  for (const client_id of ['primeiro', 'segundo', 'segundo']) {
    await C.adicionarItem(db, c.id, { ...L, lote: 'B', modo: 'corrigir', lote_id: 1, qtd: 5, client_id }, 'ANA');
  }
  assert.deepEqual(await db.all('SELECT lote, qtd FROM lotes WHERE qtd>0'), [{ lote: 'B', qtd: 10 }]);
});

test('duas origens não podem substituir o mesmo destino depois da pergunta', async () => {
  await receb('C', 7);
  const a = await abre(), b = await abre();
  const ler = (c, qtd, extra = {}) => C.adicionarItem(db, c.id, { ...L, lote: 'B', qtd, client_id: 'origem-' + c.id, ...extra }, 'ANA');
  await assert.rejects(ler(a, 10), { status: 409 });
  await assert.rejects(ler(b, 7), { status: 409 });
  await ler(a, 10, { modo: 'corrigir', lote_id: 1 });
  await assert.rejects(ler(b, 7, { modo: 'corrigir', lote_id: 2 }), { status: 409 });
  assert.deepEqual(await db.all('SELECT lote, qtd FROM lotes WHERE qtd>0 ORDER BY lote'), [{ lote: 'B', qtd: 10 }, { lote: 'C', qtd: 7 }]);
});

test('a marca de conferido junto com a entrada não impede etiquetar e contar', async () => {
  const c = await abre();
  await C.adicionarItem(db, c.id, { ...L, lote: 'B', qtd: 5, client_id: 'b', modo: 'novo' }, 'ANA');
  const { id, atualizado_em } = await db.get("SELECT id, atualizado_em FROM lotes WHERE lote='B'");
  await faz({ lote_id: id, tipo: 'ETIQUETA', desconto: 20, client_id: 'etq' });
  await faz({ lote_id: id, tipo: 'CONTAGEM', qtd: 5, saldo_visto: 5, atualizado_visto: atualizado_em, depois_de: ['etq'] });
  assert.equal(await saldo(id), 5);
});
