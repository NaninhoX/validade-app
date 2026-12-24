'use strict';
// V-65 Diário de Previsões: a lista é a da ronda, a previsão não muda e o resultado sai do que a pessoa registrou.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
process.env.PGLITE_DIR = 'memory://';
for (const v of ['DATABASE_URL', 'POSTGRES_URL', 'VERCEL', 'STOCKFLOW_LOJA', 'SESSION_SECRET', 'ADMIN_INICIAL', 'REQUIRE_LOGIN']) delete process.env[v];
const U = require('../lib/util');
const S = require('../lib/service');
const C = require('../lib/ciclo');
const D = require('../lib/ciclo/diario');
const V = require('../lib/ciclo/vagacega');
const CONF = require('../lib/conferencias');
const { open } = require('../lib/db');

const DIA = 864e5;
const DataReal = Date;
let relogio = null;
global.Date = class extends DataReal { constructor(...a) { if (a.length || relogio === null) super(...a); else super(relogio); } };
const vaiPara = ms => { relogio = ms; };
const meioDia = dia => DataReal.parse(dia + 'T15:00:00Z');          // meio-dia na loja
const SEGUNDA = meioDia('2026-03-02');                             // uma segunda-feira
const validade = (dias, base = SEGUNDA) => new Date(base + dias * DIA).toISOString().slice(0, 10);

const ENDERECOS = ['1-A-1', '1-A-2', '1-B-1', '2-A-1', '2-F', '3-B-3', '4-C', '5-A-1', '6-B-2', '7-A-4', '8-A-1', '19-P1'];
const EAN = i => String(7890000000000 + i);
const entra = (db, i, extra = {}) => S.leitura(db, { operador: 'T', tipo: 'RECEBIMENTO', ean: EAN(i), nome: 'Ração ' + i, preco: 10 + i, lote: 'L' + i, validade: validade(200), endereco: ENDERECOS[i], qtd: 10, ...extra });
const banco = async (n = 6, extra) => {
  vaiPara(SEGUNDA - 30 * DIA);
  const db = await open({ dir: 'memory://' });
  for (let i = 0; i < n; i++) await entra(db, i, extra?.(i));
  vaiPara(SEGUNDA);
  return db;
};
let pedidos = 0;
const inicia = (db, extra = {}) => D.iniciar(db, { client_id: 'pedido-' + ++pedidos, operador: 'ANA', n: 5, setores: [], ...extra });
const lote = (db, end) => db.get('SELECT * FROM lotes WHERE endereco = ? AND qtd > 0 ORDER BY id LIMIT 1', [end]);
const conta = async (db, end, delta = 0, extra = {}) => {
  const l = await lote(db, end);
  return S.leitura(db, { operador: 'ANA', tipo: 'CONTAGEM', lote_id: l.id, qtd: l.qtd + delta, motivo: delta ? 'Ronda: corrigido' : 'Ronda: confere', ...extra });
};
const visitas = async db => Object.fromEntries((await D.resultados(db, { abertos: true })).map(l => [l.ronda_id + ' ' + l.endereco, l]));
const tudo = async (db, fora = []) => {
  const o = {};
  for (const { t } of await db.all("SELECT table_name AS t FROM information_schema.tables WHERE table_schema='public' ORDER BY 1")) {
    if (!fora.includes(t)) o[t] = (await db.all(`SELECT * FROM ${t}`)).map(r => JSON.stringify(r)).sort();
  }
  return o;
};
const DIARIO = ['ciclo_rondas', 'ciclo_previsoes', 'ciclo_achados'];
const previsoes = db => db.all('SELECT * FROM ciclo_previsoes ORDER BY ronda_id, posicao');

test('a lista devolvida é a de GET /api/ronda, mais ronda_id; repetir o pedido devolve a mesma e não duplica', async () => {
  const db = await banco(12);
  const get = await S.ronda(db, { n: 7 });
  const r = await inicia(db, { client_id: 'mesmo-pedido', n: 7 });
  const { ronda_id, ...semId } = r;
  assert.ok(ronda_id);
  assert.deepEqual(semId, get);
  const p = await previsoes(db);
  assert.deepEqual(p.map(x => [x.posicao, x.endereco]), get.enderecos.map((e, i) => [i + 1, e.endereco]));
  assert.deepEqual(p.map(x => x.nota), get.enderecos.map(e => e.score));
  assert.ok(p.every(x => x.chance === null && x.sorteado === 0));
  assert.equal((await db.get('SELECT regra_versao FROM ciclo_rondas')).regra_versao, 1);
  // o estoque mudou e o pedido se repetiu: vale a lista gravada
  await conta(db, p[0].endereco);
  assert.deepEqual(await inicia(db, { client_id: 'mesmo-pedido', n: 7 }), r);
  const juntos = await Promise.all([1, 2, 3].map(() => inicia(db, { client_id: 'ao-mesmo-tempo', n: 7 })));
  assert.equal(new Set(juntos.map(x => x.ronda_id)).size, 1);
  assert.equal((await db.get('SELECT COUNT(*) AS n FROM ciclo_rondas')).n, 2);
  await db.close();
});

test('entradas absurdas respondem 400; rotas com as permissões certas', async () => {
  const db = await banco(3);
  for (const client_id of [undefined, null, '', 'curto', 5, {}, 'x'.repeat(81), "a'; DROP TABLE lotes;--"]) {
    await assert.rejects(inicia(db, { client_id }), e => e.status === 400, String(client_id));
  }
  await assert.rejects(inicia(db, { setores: '1-A' }), e => e.status === 400);
  const r = await inicia(db, { n: 'muitos', setores: ['1-A', "x' OR 1=1", 7] });
  assert.equal(r.n, 20);
  assert.deepEqual(r.enderecos.map(e => e.endereco).sort(), ['1-A-1', '1-A-2']);
  const [post, get] = D.ROTAS;
  assert.ok(post[1].test('/api/ciclo/diario/iniciar') && !post[2].admin);
  assert.ok(get[1].test('/api/ciclo/diario') && get[2].admin);
  await assert.rejects(Promise.resolve().then(() => post[3]({ db, body: null, operador: 'ANA' })), e => e.status === 400);
  await db.close();
});

test('banco sem estoque e chave desligada: devolve a ronda e não grava', async () => {
  const db = await banco(0);
  const vazia = await inicia(db);
  assert.deepEqual([vazia.enderecos, vazia.ronda_id], [[], undefined]);
  assert.deepEqual(await D.portaoG0(db), { semanas: [{ semana: '2026-03-02', rondas: 0 }], pronto: false, falta: 3 });
  const cal = await D.calibracao(db);
  assert.deepEqual([cal.visitas, cal.faltam, cal.pronto, cal.previsto], [0, 100, false, null]);
  await entra(db, 0);
  await C.mudaChaves(db, { diario: false });
  const r = await inicia(db);
  assert.deepEqual(r, await S.ronda(db, { n: 5, setores: [] }));
  assert.equal((await db.get('SELECT COUNT(*) AS n FROM ciclo_rondas')).n, 0);
  assert.equal((await D.resumo(db)).ligado, false);
  await db.close();
});

test('falha ao gravar o diário não impede a ronda e não deixa ronda pela metade', async () => {
  const db = await banco(5);
  await db.run('ALTER TABLE ciclo_previsoes RENAME TO guardada');
  const erro = console.error; console.error = () => {};
  try {
    const r = await inicia(db);
    assert.equal(r.ronda_id, undefined);
    assert.deepEqual(r, await S.ronda(db, { n: 5 }));
    assert.equal((await db.get('SELECT COUNT(*) AS n FROM ciclo_rondas')).n, 0);
  } finally { console.error = erro; }
  await db.close();
});

test('visita e achado: conferiu, contou diferente, etiquetou, vencido da lista, lote sem cadastro; venda e desfeito não contam', async () => {
  const db = await banco(8, i => (i === 3 ? { validade: validade(-2) } : i === 2 ? { validade: validade(20) } : {}));
  const r = await inicia(db, { n: 8 });
  vaiPara(SEGUNDA + 60000);
  await conta(db, '1-A-1');                                                                        // bateu
  await conta(db, '1-A-2', -1);                                                                    // diferente
  await S.leitura(db, { operador: 'ANA', tipo: 'ETIQUETA', lote_id: (await lote(db, '1-B-1')).id, desconto: 50 });
  await S.leitura(db, { operador: 'ANA', tipo: 'BAIXA', lote_id: (await lote(db, '2-A-1')).id, qtd: 10, motivo: 'RMA', causa: 'Giro baixo' });
  await S.leitura(db, { operador: 'ANA', tipo: 'CONTAGEM', ean: EAN(99), nome: 'Achado', lote: 'NOVO', validade: validade(40), endereco: '2-F', qtd: 3 });
  await S.leitura(db, { operador: 'ANA', tipo: 'BAIXA', lote_id: (await lote(db, '3-B-3')).id, qtd: 1, motivo: 'Venda' });
  const g = await conta(db, '4-C', -2);
  await S.desfazer(db, g.grupo, 'ANA');
  const v = await visitas(db), em = e => v[r.ronda_id + ' ' + e];
  const ver = e => em(e) && [em(e).achado, em(e).tipos, em(e).sabido];
  assert.deepEqual(ver('1-A-1'), [0, [], 0]);
  assert.deepEqual(ver('1-A-2'), [1, ['quantidade'], 0]);
  assert.deepEqual(ver('1-B-1'), [0, [], 1]);   // o app já pedia a etiqueta: não é descoberta
  assert.deepEqual(ver('2-A-1'), [0, [], 1]);
  assert.deepEqual(ver('2-F'), [1, ['sem_cadastro'], 0]);
  assert.equal(em('3-B-3'), undefined);
  assert.equal(em('4-C'), undefined);
  assert.deepEqual(await D.resultados(db), [], 'antes de fechar não há resultado definitivo');
  await db.close();
});

test('validade confirmada é achado de validade', async () => {
  const db = await banco(2);
  await entra(db, 5, { validade: '', validade_confirmar: true });
  const r = await inicia(db);
  await S.confirmarValidade(db, { operador: 'ANA', lote_id: (await lote(db, ENDERECOS[5])).id, validade: validade(100) });
  assert.deepEqual((await visitas(db))[r.ronda_id + ' ' + ENDERECOS[5]].tipos, ['validade']);
  await db.close();
});

test('lançamento atrasado entra pela hora da pessoa; depois da janela o resultado não muda mais', async () => {
  const db = await banco(5);
  const r = await inicia(db);
  const feito = new Date(SEGUNDA + 3600e3).toISOString();
  vaiPara(SEGUNDA + 2 * DIA);                                                                     // ficou sem rede dois dias
  assert.equal(Object.keys(await visitas(db)).length, 0);
  await conta(db, '1-A-1', -1, { ts: feito });
  assert.equal((await visitas(db))[r.ronda_id + ' 1-A-1'].fechado, 0);
  vaiPara(SEGUNDA + D.JANELA * DIA);
  assert.equal((await D.apurar(db)).fechadas, 1);
  assert.equal((await D.apurar(db)).fechadas, 0);
  const fechado = await D.resultados(db);
  assert.deepEqual(fechado.map(l => [l.endereco, l.achado, l.fechado]), [['1-A-1', 1, 1]]);
  assert.ok((await db.get('SELECT encerrada_em FROM ciclo_rondas')).encerrada_em);
  const g = (await db.get("SELECT grupo FROM eventos WHERE motivo = 'Ronda: corrigido'")).grupo;
  await S.desfazer(db, g, 'ANA');
  await conta(db, '1-A-2', -1, { ts: feito });
  assert.deepEqual(await D.resultados(db), fechado);
  assert.deepEqual(await D.resultados(db, { sorteado: 1 }), []);
  assert.deepEqual(await D.resultados(db, { regra_versao: 2 }), []);
  await db.close();
});

test('o dia vira à meia-noite da loja, não em UTC', async () => {
  const db = await banco(5);
  const meiaNoite = DataReal.parse('2026-03-03T03:00:00Z');
  vaiPara(meiaNoite - 20 * 60000);                                                                // 23h40 de segunda
  const r = await inicia(db);
  vaiPara(meiaNoite - 10 * 60000); await conta(db, '1-A-1');                                      // 23h50: já é terça em UTC
  vaiPara(meiaNoite + 10 * 60000); await conta(db, '1-A-2');                                      // 0h10 de terça
  assert.deepEqual(Object.keys(await visitas(db)), [r.ronda_id + ' 1-A-1']);
  assert.equal((await D.resultados(db, { abertos: true }))[0].dia, '2026-03-02');
  await db.close();
});

test('duas pessoas, ronda abandonada e dois aparelhos no mesmo endereço: cada lançamento vale uma vez', async () => {
  const db = await banco(5);
  const [a, b] = await Promise.all([inicia(db, { operador: 'ANA' }), inicia(db, { operador: 'BIA' })]);
  assert.notEqual(a.ronda_id, b.ronda_id);
  vaiPara(SEGUNDA + 60000);
  await conta(db, '1-A-1', 0, { operador: 'ANA' });
  await conta(db, '1-A-2', 0, { operador: 'ANA' });
  await conta(db, '1-A-2', -1, { operador: 'BIA' });                                              // o segundo aparelho no mesmo endereço
  const v = await visitas(db);
  assert.deepEqual(Object.keys(v).sort(), [a.ronda_id + ' 1-A-1', a.ronda_id + ' 1-A-2', b.ronda_id + ' 1-A-2'].sort());
  assert.equal(v[b.ronda_id + ' 1-A-2'].achado, 1);
  assert.equal(v[a.ronda_id + ' 1-A-2'].achado, 0);
  // abandonou e gerou outra: o que vier depois é da nova
  vaiPara(SEGUNDA + 120000);
  const c = await inicia(db, { operador: 'ANA' });
  vaiPara(SEGUNDA + 180000);
  await conta(db, '1-B-1', 0, { operador: 'ANA' });
  await conta(db, '2-A-1', 0, { operador: 'CAIO' });                                              // quem não gerou ronda também conta, na última
  const d = await visitas(db);
  assert.ok(d[c.ronda_id + ' 1-B-1'] && d[c.ronda_id + ' 2-A-1']);
  assert.equal(d[a.ronda_id + ' 1-B-1'], undefined);
  assert.equal(Object.keys(d).length, 5);
  await db.close();
});

test('layout que troca o endereço: o que vem depois não conta para o nome antigo; o de antes continua', async () => {
  const db = await banco(3), P = require('../lib/planograma');
  const r = await inicia(db);
  vaiPara(SEGUNDA + 60000);
  await conta(db, '1-B-1');
  await conta(db, '1-A-2');
  const plano = await P.criar(db, 'T'), doc = JSON.parse((await db.get('SELECT doc FROM planogramas WHERE id=?', [plano.id])).doc);
  const mods = doc.gondolas['1'].A;
  [mods[0].prateleiras, mods[1].prateleiras] = [mods[1].prateleiras, mods[0].prateleiras];
  await db.run("UPDATE planogramas SET doc=?, status='publicado' WHERE id=?", [JSON.stringify(doc), plano.id]);
  vaiPara(SEGUNDA + 120000);
  await P.aplicar(db, plano.id, { assinatura: (await P.previa(db, plano.id)).assinatura }, 'T');
  vaiPara(SEGUNDA + 180000);
  const layout = await S.getLayoutVersao(db);
  await conta(db, '1-A-1', -1, { layout });
  const v = await visitas(db);
  assert.deepEqual(Object.keys(v).sort(), [r.ronda_id + ' 1-A-2', r.ronda_id + ' 1-B-1']);
  assert.equal((await previsoes(db)).length, 3, 'a previsão guarda o nome de quando foi feita');
  await db.close();
});

test('vaga cega: sem o módulo ou desligada nada muda; o sorteado e a probabilidade são gravados', async () => {
  const db = await banco(12);
  await C.mudaChaves(db, { vagacega: true });
  const original = V.aplicar;
  try {
    V.aplicar = async (t, ronda, { semente }) => {
      assert.equal(semente, 'com-sorteio');
      const { todos, ...r } = ronda;
      return { ...r, enderecos: r.enderecos.map((e, i) => ({ ...e, sorteado: i ? 0 : 1, prob_sorteio: i ? 0 : 0.125 })) };
    };
    const r = await inicia(db, { client_id: 'com-sorteio' });
    assert.equal(r.enderecos[0].sorteado, 1);
    assert.deepEqual((await previsoes(db)).map(p => [p.sorteado, p.prob_sorteio]), [[1, 0.125], [0, 0], [0, 0], [0, 0], [0, 0]]);
    await conta(db, r.enderecos[0].endereco);
    assert.equal((await D.resultados(db, { abertos: true, sorteado: 1 })).length, 1);
    assert.equal((await D.resultados(db, { abertos: true, sorteado: 0 })).length, 0);
    V.aplicar = undefined;
    const semModulo = await inicia(db);
    assert.ok(semModulo.ronda_id);
    assert.equal(semModulo.enderecos[0].sorteado, undefined);
  } finally { V.aplicar = original; }
  await db.close();
});

test('a chance só existe com 100 visitas fechadas e é a frequência da faixa de nota', async () => {
  const db = await banco(12);
  const semear = async (i, total) => {
    const enderecos = Array.from({ length: total }, (_, k) => ({ endereco: 'x-' + k, score: k }));
    const { id } = await db.tx(t => D.registrarRonda(t, { client_id: 'semente-' + i, operador: 'T', enderecos }));
    // metade de baixo nunca tem nada; metade de cima sempre tem
    for (const e of enderecos) await db.run('INSERT INTO ciclo_achados(ronda_id,endereco,visitado_em,achado,tipos,sabido) VALUES(?,?,?,?,?,0)', [id, e.endereco, U.agoraISO(), e.score >= total / 2 ? 1 : 0, '[]']);
  };
  await semear(1, 99);
  const nova = () => inicia(db, { n: 12 });
  const chances = async id => (await db.all('SELECT nota, chance FROM ciclo_previsoes WHERE ronda_id = ? ORDER BY nota', [id])).map(p => p.chance);
  assert.ok((await chances((await nova()).ronda_id)).every(c => c === null));
  assert.equal((await D.calibracao(db)).faltam, 1);
  await semear(2, 1);
  const c = await D.calibracao(db);
  assert.equal(c.pronto, true);
  assert.equal(c.faixas.reduce((s, f) => s + f.visitas, 0), 100);
  assert.equal(c.faixas[0].frequencia, 0);
  assert.equal(c.faixas.at(-1).frequencia, 1);
  const com = await chances((await nova()).ronda_id);
  assert.ok(com.every(x => x !== null && x >= 0 && x <= 1), JSON.stringify(com));
  await db.close();
});

test('portão: três semanas seguidas com 4 rondas; abandonada não conta, concluída no aparelho conta', async () => {
  const db = await banco(5);
  // gravação direta: a ronda do app já não traria de novo o que foi conferido no dia
  const registra = async (quando, i, visitados) => {
    vaiPara(quando);
    const enderecos = ENDERECOS.slice(0, 4).map(endereco => ({ endereco, score: 1 }));
    await db.tx(t => D.registrarRonda(t, { client_id: 'r-' + i, operador: 'ANA', enderecos }));
    vaiPara(quando + 60000);
    for (const e of enderecos.slice(0, visitados)) await conta(db, e.endereco);
  };
  let i = 0;
  for (let k = 0; k < 4; k++) await registra(SEGUNDA + k * DIA, ++i, 2);
  await registra(SEGUNDA + 4 * DIA, ++i, 1);                                                      // abandonada
  assert.equal((await D.portaoG0(db)).falta, 2);
  assert.equal((await D.portaoG0(db)).semanas[0].rondas, 4);
  for (let k = 0; k < 4; k++) await registra(SEGUNDA + (7 + k) * DIA, ++i, 4);
  vaiPara(SEGUNDA + 14 * DIA);                                                                    // semana nova, ainda vazia: a sequência vale
  assert.equal((await D.portaoG0(db)).falta, 1);
  for (let k = 0; k < 3; k++) await registra(SEGUNDA + (14 + k) * DIA, ++i, 3);
  // a quarta foi concluída no aparelho sem lançamento (endereço que ficou vazio)
  const q = SEGUNDA + 17 * DIA;
  await registra(q, ++i, 0);
  assert.equal((await D.portaoG0(db)).pronto, false);
  await CONF.ROTAS.find(x => x[1].test('/api/conferencias/ronda'))[3]({ db, operador: 'ANA', body: { client_id: 'turno-1', inicio: q + 2000, fim: q + 600000, feitos: 3, total: 4 } });
  assert.deepEqual([(await D.portaoG0(db)).pronto, (await D.portaoG0(db)).falta], [true, 0]);
  vaiPara(SEGUNDA + 60 * DIA);
  assert.equal((await D.portaoG0(db)).pronto, true);
  const s = await D.resumo(db);
  assert.equal(s.rondas.length, 10);
  assert.ok(!JSON.stringify(s).includes('ANA'), 'o resumo não leva nome');
  await db.close();
});

test('previsão não se altera: o módulo não tem UPDATE nem DELETE nela, e nada fora do diário muda', async () => {
  const fonte = fs.readFileSync(path.join(__dirname, '../lib/ciclo/diario.js'), 'utf8');
  assert.deepEqual(fonte.match(/\b(UPDATE\s+\w+\s+SET[^']*|DELETE\s+FROM|TRUNCATE|DROP\s+\w+|DO\s+UPDATE)/gi),
    ['UPDATE ciclo_rondas SET encerrada_em = ? WHERE id = ? AND encerrada_em IS NULL']);
  const db = await banco(8);
  await inicia(db, { client_id: 'guardar-isto' });
  await conta(db, '1-A-1', -1);
  const fora = await tudo(db, DIARIO), antes = await previsoes(db);
  const rondas = () => db.all('SELECT id, client_id, regra_versao, iniciada_em, operador, pedido, resposta FROM ciclo_rondas WHERE client_id = ?', ['guardar-isto']);
  const cabeca = await rondas();
  await inicia(db);
  await inicia(db, { client_id: 'guardar-isto', n: 60 });
  await D.resultados(db, { abertos: true }); await D.portaoG0(db); await D.calibracao(db); await D.resumo(db);
  vaiPara(SEGUNDA + 10 * DIA);
  await D.apurar(db); await D.resumo(db);
  assert.deepEqual(await tudo(db, DIARIO), fora);
  assert.deepEqual(await rondas(), cabeca);
  assert.deepEqual((await previsoes(db)).filter(p => p.ronda_id === antes[0].ronda_id), antes);
  await db.close();
});

test('tela: repete o mesmo código, cai para GET /api/ronda no servidor antigo e não troca o erro de rede', async () => {
  const chamadas = [], guardado = {}, secoes = [];
  let resposta;
  const ctx = {
    lsGet: (k, d) => guardado[k] ?? d, lsSet: (k, v) => { guardado[k] = v; }, uuid: () => 'codigo-' + chamadas.length,
    api: async (url, opts) => { chamadas.push([url, opts?.body?.client_id]); return resposta(url); },
    Aprender: { secao: s => secoes.push(s) }, esc: s => String(s), brData: s => s,
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../public/ciclo/diario.js'), 'utf8') + ';this.Diario = Diario', ctx);
  const falha = extra => () => { throw Object.assign(new Error('x'), extra); };
  resposta = falha({ rede: true });
  await assert.rejects(ctx.Diario.iniciar({ n: 10 }), e => e.rede);
  await assert.rejects(ctx.Diario.iniciar({ n: 10 }), e => e.rede);
  assert.equal(chamadas[0][1], chamadas[1][1]);
  resposta = url => (url === '/api/ciclo/diario/iniciar' ? falha({ status: 404 })() : { enderecos: [] });
  await ctx.Diario.iniciar({ n: 10, setores: ['1-A', '2-B'] });
  assert.equal(chamadas.at(-1)[0], '/api/ronda?n=10&setores=1-A,2-B');
  resposta = () => ({ ronda_id: 'a', enderecos: [] });
  await ctx.Diario.iniciar({ n: 5 });
  assert.equal(guardado.diarioPedido, null);
  resposta = falha({ status: 403 });
  await assert.rejects(ctx.Diario.iniciar({ n: 5 }), e => e.status === 403);
  // a seção: vazio e com rondas
  resposta = () => ({ ligado: true, portao: { pronto: false, falta: 2 }, rondas: [] });
  assert.match(await secoes[0].html(), /Faltam 2 semanas com 4 rondas.*\s[\s\S]*Nenhuma ronda registrada/);
  resposta = () => ({ ligado: false, portao: { pronto: false, falta: 1 }, rondas: [{ dia: '2026-03-02', enderecos: 10, visitados: 7, registrados: 7, com_achado: 3, com_sabido: 2, fechado: false }] });
  const h = await secoes[0].html();
  assert.match(h, /desligado[\s\S]*Falta 1 semana[\s\S]*7 de 10 endereços conferidos[\s\S]*3 com algo diferente/);
});

test('5 mil lotes e 90 dias de rondas', async t => {
  vaiPara(SEGUNDA - 100 * DIA);
  const db = await open({ dir: 'memory://' }), N = 5000;
  const ends = [];
  for (let g = 1; g <= 18; g++) for (const lado of ['A', 'B']) for (let n = 1; n <= 8; n++) ends.push(`${g}-${lado}-${n}`);
  const bloco = async (cab, linhas) => { for (let i = 0; i < linhas.length; i += 500) { const p = linhas.slice(i, i + 500); await db.run(`${cab} VALUES ${p.map(x => `(${x.map(() => '?').join(',')})`).join(',')}`, p.flat()); } };
  const dado = i => [EAN(i % 1500), 'L' + i, validade(i % 400), ends[i % ends.length]];
  await bloco('INSERT INTO lotes(id,ean,lote,validade,endereco,qtd,atualizado_em)', Array.from({ length: N }, (_, i) => [i + 1, ...dado(i), 10, U.agoraISO()]));
  await bloco('INSERT INTO produtos(ean,ean_key,nome,preco)', Array.from({ length: 1500 }, (_, i) => [EAN(i), EAN(i), 'Ração ' + i, 12.5]));
  const rondas = [], prev = [], eventos = [];
  for (let k = 90; k >= 1; k--) {
    const ts = new Date(SEGUNDA - k * DIA).toISOString(), id = 'r' + k;
    rondas.push([id, id, 1, ts, 'ANA']);
    for (let j = 0; j < 20; j++) {
      const i = (k * 20 + j) % N, end = ends[i % ends.length];
      prev.push([id, end, j + 1, j]);
      if (j < 15) eventos.push([new Date(SEGUNDA - k * DIA + 60000).toISOString(), 'CONTAGEM', i + 1, ...dado(i).slice(0, 3), end, j % 3 ? 0 : -1, 10, 9, 'ANA', 'g' + eventos.length]);
    }
    for (let j = 0; j < 300; j++) eventos.push([ts, 'BAIXA', j + 1, ...dado(j), -1, 10, 9, 'CX', 'g' + eventos.length]);
  }
  await bloco('INSERT INTO ciclo_rondas(id,client_id,regra_versao,iniciada_em,operador)', rondas);
  await bloco('INSERT INTO ciclo_previsoes(ronda_id,endereco,posicao,nota)', prev);
  await bloco('INSERT INTO eventos(ts,tipo,lote_id,ean,lote,validade,endereco,delta,qtd_antes,qtd_depois,operador,grupo)', eventos);
  vaiPara(SEGUNDA);
  const agora = process.hrtime.bigint, ms = d => Number(agora() - d) / 1e6;
  let ini = agora(); const a = await D.apurar(db); const t1 = ms(ini);
  ini = agora(); const r = await D.iniciar(db, { client_id: 'carga-medida', operador: 'ANA', n: 20 }); const t2 = ms(ini);
  ini = agora(); const s = await D.resumo(db); const t3 = ms(ini);
  ini = agora(); const l = await D.resultados(db, { dias: 120 }); const t4 = ms(ini);
  t.diagnostic(`${eventos.length} eventos; primeira apuração ${t1.toFixed(0)} ms; iniciar ${t2.toFixed(0)} ms; resumo ${t3.toFixed(0)} ms; resultados ${t4.toFixed(0)} ms; ${l.length} visitas`);
  assert.equal(a.fechadas, 88);                         // de 90 rondas, as duas dos últimos 2 dias seguem abertas
  assert.ok(r.ronda_id && r.enderecos.length === 20 && s.portao.pronto);
  assert.ok(l.length >= 88 * 15, String(l.length));
  assert.ok(t1 < 20000 && t2 < 10000 && t3 < 5000, `${t1} ${t2} ${t3}`);
  await db.close();
});
