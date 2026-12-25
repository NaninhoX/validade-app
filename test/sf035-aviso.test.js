'use strict';
// SF-035 J0: aviso de validade (alerta, "a confirmar" e etiqueta) só some por ação de pessoa ou quando o lote fica sem unidades.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path');
process.env.PGLITE_DIR = 'memory://';
for (const v of ['DATABASE_URL', 'POSTGRES_URL', 'VERCEL', 'STOCKFLOW_LOJA', 'SESSION_SECRET', 'ADMIN_INICIAL', 'REQUIRE_LOGIN']) delete process.env[v];
const { obter } = require('../lib/db');
const S = require('../lib/service'), C = require('../lib/conferencias'), P = require('../lib/planograma'), E = require('../lib/excel'), U = require('../lib/util');

const EAN = '7891000000017', EAN2 = '7891000000024';
const fut = n => U.hojeISO(new Date(Date.now() + n * 864e5));
const CURTO = fut(20), LONGO = fut(400), VENCIDO = fut(-10);
let db;

const limpa = () => db.run('TRUNCATE produtos, lotes, eventos, produto_codigos, config, planogramas, planograma_feitos, conferencias, conferencia_itens, conferencia_ops RESTART IDENTITY');
const le = d => S.leitura(db, { operador: 'ANA', ...d });
const entra = (lote, validade, qtd = 10, mais) => le({ tipo: 'RECEBIMENTO', ean: EAN, nome: 'FICTÍCIO', lote, validade, endereco: '3-A-1', qtd, ...mais }).then(r => r.lote.id);
const lote = id => db.get('SELECT * FROM lotes WHERE id=?', [id]);
const no = (endereco, l = 'LONGO') => db.get('SELECT * FROM lotes WHERE endereco=? AND lote=?', [endereco, l]);
const avisos = async id => { const l = await lote(id); return [l.validade_alerta, l.validade_confirmar, l.acao]; };
const transf = (id, qtd, para = '3-A-2') => le({ tipo: 'TRANSFERENCIA', lote_id: id, qtd, endereco_destino: para });
const mistura = (origem_id, destino_id, qtd = 3) => S.misturar(db, { origem_id, destino_id, qtd, operador: 'ANA' });
const baixa = (lote_id, qtd) => le({ tipo: 'BAIXA', motivo: 'Venda', lote_id, qtd });
const etiqueta = (lote_id, desconto) => le({ tipo: 'ETIQUETA', lote_id, desconto });
// lote 1 curto (20 dias), lote 2 longo com 3 unidades do curto dentro (13 un., alerta = curto)
const misturados = async () => { const a = await entra('CURTO', CURTO), b = await entra('LONGO', LONGO); await mistura(a, b); return { a, b }; };
const provisorio = (lote_ = 'PROV', mais) => entra(lote_, '', 5, { validade_confirmar: true, ...mais });
const saldoBate = async () => {
  const x = await db.all(`SELECT l.id, l.qtd, COALESCE(SUM(e.delta),0) AS h FROM lotes l LEFT JOIN eventos e ON e.lote_id=l.id AND e.desfeito=0 AND e.historico=0 GROUP BY l.id, l.qtd`);
  for (const r of x) assert.equal(Number(r.qtd), Number(r.h), 'saldo diferente do histórico no lote ' + r.id);
};

test.beforeEach(async () => { db ||= await obter(); await limpa(); });
test.afterEach(saldoBate);
test.after(() => db?.close());

// ---------- A1: transferência ----------
test('A1: transferir leva o alerta, total ou parcial, para endereço novo e para lote que já existe', async () => {
  for (const total of [true, false]) for (const existe of [false, true]) {
    await limpa();
    const { b } = await misturados();
    if (existe) await entra('LONGO', LONGO, 2, { endereco: '3-A-2' });
    await transf(b, total ? 13 : 5);
    assert.equal((await no('3-A-2')).validade_alerta, CURTO, `total=${total} existe=${existe}`);
    if (!total) assert.equal((await lote(b)).validade_alerta, CURTO, 'o que ficou continua avisando');
  }
});

test('A1: com dois alertas fica o mais curto; lote sem alerta no destino não apaga o que ele tinha', async () => {
  const { b } = await misturados();
  const d = await entra('LONGO', LONGO, 2, { endereco: '3-A-2' });
  await db.run('UPDATE lotes SET validade_alerta=? WHERE id=?', [fut(5), d]);
  await transf(b, 1);
  assert.equal((await lote(d)).validade_alerta, fut(5));
  const x = await entra('LONGO', LONGO, 2, { endereco: '3-A-3' });
  await transf(x, 1, '3-A-1');
  assert.equal((await lote(b)).validade_alerta, CURTO);
});

test('A1: "a confirmar" vai junto, também para lote confirmado que já estava no destino', async () => {
  for (const existe of [false, true]) {
    await limpa();
    const p = await provisorio('LONGO');
    const l = await lote(p);
    if (existe) await entra('LONGO', l.validade, 2, { endereco: '3-A-2' });
    await transf(p, 2);
    assert.equal((await no('3-A-2')).validade_confirmar, 1, 'existe=' + existe);
    assert.equal((await lote(p)).validade_confirmar, 1);
  }
});

test('A1: etiqueta acompanha para lote novo; no lote que já existe, só fica se valer para todas as unidades', async () => {
  const casos = [[null, 'Etiquetado 30%', null], ['Etiquetado 30%', null, null], ['Etiquetado 30%', 'Etiquetado 30%', 'Etiquetado 30%'],
    ['Etiquetado 50%', 'Etiquetado 20%', 'Etiquetado 20%'], [null, null, null]];
  for (const [noDestino, chega, fica] of casos) {
    await limpa();
    const a = await entra('LONGO', CURTO), d = await entra('LONGO', CURTO, 2, { endereco: '3-A-2' });
    await db.run('UPDATE lotes SET acao=? WHERE id=?', [chega, a]);
    await db.run('UPDATE lotes SET acao=? WHERE id=?', [noDestino, d]);
    await transf(a, 10);
    assert.equal((await lote(d)).acao, fica, `${noDestino} + ${chega}`);
  }
  await limpa();
  const a = await entra('LONGO', CURTO);
  await etiqueta(a, 30);
  await transf(a, 4);
  assert.equal((await no('3-A-2')).acao, 'Etiquetado 30%');
  assert.equal((await lote(a)).acao, 'Etiquetado 30%');
});

// ---------- A2 e A3: completei outra caixa ----------
test('A2: unidade vencida (pela própria data ou pelo alerta) não completa outra caixa e nada muda', async () => {
  for (const [validade, alerta] of [[VENCIDO, null], [fut(0), null], [LONGO, VENCIDO]]) {
    await limpa();
    const v = await entra('V', validade), n = await entra('LONGO', LONGO);
    if (alerta) await db.run('UPDATE lotes SET validade_alerta=? WHERE id=?', [alerta, v]);
    const antes = await db.all('SELECT * FROM lotes ORDER BY id');
    await assert.rejects(mistura(v, n, 10), e => e.status === 409 && e.dados.vencido && /retirada/.test(e.message));
    assert.deepEqual(await db.all('SELECT * FROM lotes ORDER BY id'), antes);
    assert.ok((await S.retiradas(db)).itens.some(l => l.id === v), 'o mesmo lote está na lista de retirada');
  }
  await limpa();
  await mistura(await entra('AMANHA', fut(1)), await entra('LONGO', LONGO));
});

test('A3: mistura usa a validade efetiva da origem e leva "a confirmar"', async () => {
  const { b } = await misturados();
  const c = await entra('OUTRO', LONGO);
  await mistura(b, c);
  assert.equal((await lote(c)).validade_alerta, CURTO);
  await limpa();
  const p = await provisorio(), d = await entra('LONGO', LONGO);
  await mistura(p, d, 2);
  assert.equal((await lote(d)).validade_confirmar, 1);
});

test('mistura em caixa etiquetada: a tela volta a pedir etiqueta', async () => {
  const a = await entra('A', LONGO), b = await entra('LONGO', CURTO);
  await etiqueta(b, 30);
  await mistura(a, b);
  assert.equal((await lote(b)).acao, null);
});

// ---------- A4: desfazer ----------
test('A4: desfazer baixa, ajuste para zero e transferência total devolve o alerta', async () => {
  const ops = { baixa: b => baixa(b, 13), ajuste: b => le({ tipo: 'AJUSTE', lote_id: b, qtd: 0 }), transferencia: b => transf(b, 13) };
  for (const [nome, op] of Object.entries(ops)) {
    await limpa();
    const { b } = await misturados();
    const r = await op(b);
    assert.equal((await lote(b)).validade_alerta, null, 'sem unidades não avisa');
    await S.desfazer(db, r.grupo);
    assert.deepEqual([(await lote(b)).validade_alerta, (await lote(b)).qtd], [CURTO, 13], nome);
  }
});

test('A4: desfazer transferência devolve o destino como era', async () => {
  const { b } = await misturados();
  await etiqueta(b, 30);
  const d = await entra('LONGO', LONGO, 2, { endereco: '3-A-2' });
  await etiqueta(d, 20);
  const antes = [await avisos(b), await avisos(d)];
  const r = await transf(b, 13);
  await S.desfazer(db, r.grupo);
  assert.deepEqual([await avisos(b), await avisos(d)], antes);
});

test('A4: aviso que surgiu no destino depois da transferência volta junto ao desfazer', async () => {
  const a = await entra('LONGO', LONGO), curto = await entra('CURTO', CURTO, 2, { endereco: '3-A-2' });
  const r = await transf(a, 10);
  await le({ tipo: 'CONTAGEM', lote_id: curto, qtd: 0 });                      // "não achei" no destino
  await S.desfazer(db, r.grupo);
  assert.equal((await lote(a)).validade_alerta, CURTO);
});

test('A4: desfazer não tira o alerta de quem recebeu outra coisa depois; etiqueta herdada volta', async () => {
  const { b } = await misturados();
  const r = await transf(b, 5);
  const d = (await no('3-A-2')).id;
  await entra('LONGO', LONGO, 1, { endereco: '3-A-2' });
  await S.desfazer(db, r.grupo);
  assert.equal((await lote(d)).validade_alerta, CURTO);
  const e = await etiqueta(d, 50);
  await db.run('UPDATE lotes SET acao=? WHERE id=?', ['Etiquetado 20%', d]);
  await S.desfazer(db, e.grupo);
  assert.equal((await lote(d)).acao, 'Etiquetado 20%', 'etiqueta mudada depois fica');
  await limpa();
  const a = await entra('LONGO', CURTO);
  await etiqueta(a, 20);
  await transf(a, 10);
  const x = (await no('3-A-2')).id, y = await etiqueta(x, 50);
  await S.desfazer(db, y.grupo);
  assert.equal((await lote(x)).acao, 'Etiquetado 20%');
});

test('A4: desfazer uma entrada devolve o "a confirmar" e o alerta que havia', async () => {
  // entrada com data ilegível em lote já conferido: desfeita, o lote volta a ser confirmado
  const a = await entra('LONGO', LONGO);
  const r = await le({ tipo: 'RECEBIMENTO', ean: EAN, lote: 'LONGO', validade: '', validade_confirmar: true, endereco: '3-A-1', qtd: 2 });
  assert.equal(r.lote.id, a);
  await S.desfazer(db, r.grupo);
  assert.deepEqual(await avisos(a), [null, 0, null]);
  await limpa();
  const c = await entra('P', CURTO);                       // a data provisória é a mais curta já vista: cai no mesmo lote
  const e = await le({ tipo: 'RECEBIMENTO', ean: EAN, lote: 'P', validade: '', validade_confirmar: true, endereco: '3-A-1', qtd: 2 });
  assert.equal(e.lote.id, c);
  assert.equal((await lote(c)).validade_confirmar, 1);
  await S.desfazer(db, e.grupo);
  assert.deepEqual(await avisos(c), [null, 0, null]);
  // entrada com data lida em lote "a confirmar": desfeita, continua a confirmar e sem o alerta que ela trouxe
  await limpa();
  const p = await provisorio('P');
  const x = await entra('P', (await lote(p)).validade, 1);
  await S.desfazer(db, (await db.get('SELECT grupo FROM eventos ORDER BY id DESC LIMIT 1')).grupo);
  assert.deepEqual([x, ...(await avisos(p))], [p, null, 1, null]);
});

test('A4: desfazer uma saída parcial devolve o alerta que o lote perdeu ao zerar depois', async () => {
  for (const alertaAntes of [true, false]) {
    await limpa();
    const a = await entra('CURTO', CURTO), b = await entra('LONGO', LONGO);
    if (alertaAntes) await mistura(a, b);
    const r = await baixa(b, 5);
    if (!alertaAntes) await mistura(a, b);                     // o alerta chegou depois da saída
    await baixa(b, (await lote(b)).qtd);
    await S.desfazer(db, r.grupo);
    assert.equal((await lote(b)).validade_alerta, CURTO, 'antes=' + alertaAntes);
  }
});

test('A4: unidades que voltam para um lote que virou "a confirmar" mantêm a data lida', async () => {
  const p = await entra('P', CURTO);
  await entra('Q', CURTO);                                   // mantém a data provisória igual à do lote P
  const r = await baixa(p, 10);
  await le({ tipo: 'RECEBIMENTO', ean: EAN, lote: 'P', validade: '', validade_confirmar: true, endereco: '3-A-1', qtd: 2 });
  assert.equal((await lote(p)).validade_confirmar, 1);
  await S.desfazer(db, r.grupo);
  await S.confirmarValidade(db, { lote_id: p, validade: LONGO, operador: 'ANA' });
  assert.equal(S.validadeEfetiva(await lote(p)), CURTO);
});

test('A4: lançamento antigo, sem os avisos guardados, continua podendo ser desfeito', async () => {
  const { b } = await misturados();
  const r = await baixa(b, 13);
  await db.run('UPDATE eventos SET aviso=NULL');
  await S.desfazer(db, r.grupo);
  assert.equal((await lote(b)).qtd, 13);
});

// ---------- A5: juntar códigos ----------
test('A5: juntar códigos somando lotes mantém o mais curto, o "a confirmar" e pede etiqueta se só um lado tem', async () => {
  const { b } = await misturados();
  await db.run("UPDATE lotes SET validade_confirmar=1, acao='Etiquetado 30%' WHERE id=?", [b]);
  const outro = await entra('LONGO', LONGO, 1, { ean: EAN2, nome: 'DUPLICADO' });
  await S.vincularCodigo(db, { de: EAN, para: EAN2, operador: 'ANA' });
  assert.deepEqual(await avisos(outro), [CURTO, 1, null]);
  assert.equal((await lote(outro)).qtd, 14);
});

// ---------- A6: confirmar validade ----------
test('A6: confirmar não apaga o alerta de mistura; data confirmada mais curta vale a data', async () => {
  for (const junta of [false, true]) for (const [nova, fica] of [[fut(300), CURTO], [fut(5), fut(5)]]) {
    await limpa();
    const p = await provisorio('P'), curto = await entra('CURTO', CURTO);
    await mistura(curto, p, 2);
    const ja = junta ? await entra('P', nova, 1) : null;
    const r = await S.confirmarValidade(db, { lote_id: p, validade: nova, operador: 'ANA' });
    assert.equal(r.lote_id, junta ? ja : p);
    const l = await lote(r.lote_id);
    assert.equal(S.validadeEfetiva(l), fica, `junta=${junta} nova=${nova}`);
    assert.equal(l.validade_confirmar, 0);
  }
});

test('A6: a própria pessoa conta logo depois de confirmar, sem ser recusada', async () => {
  const p = await provisorio();
  await S.confirmarValidade(db, { lote_id: p, validade: LONGO, operador: 'ANA' });
  const l = (await S.lotesAtivos(db))[0];
  await le({ tipo: 'CONTAGEM', lote_id: p, qtd: 4, saldo_visto: l.qtd, atualizado_visto: l.atualizado_em });
});

// ---------- outros caminhos que mexem em lote ----------
test('conferência "corrigir": o alerta e a etiqueta seguem para o lote corrigido, e apagar devolve', async () => {
  const { b } = await misturados();
  await etiqueta(b, 30);
  const c = await C.abrir(db, { tipo: 'VALIDADE', operador: 'ANA' });
  await C.adicionarItem(db, c.id, { ean: EAN, lote: 'LONG0', validade: LONGO, endereco: '3-A-1', qtd: 13, client_id: 'k', modo: 'corrigir', lote_id: b }, 'ANA');
  const novo = async () => no('3-A-1', 'LONG0');
  assert.deepEqual([(await novo()).validade_alerta, (await novo()).acao], [CURTO, 'Etiquetado 30%']);
  await C.editarItem(db, c.id, 'k', { qtd: 12 }, 'ANA');
  assert.deepEqual([(await novo()).validade_alerta, (await novo()).acao], [CURTO, 'Etiquetado 30%'], 'editar quantidade');
  await C.editarItem(db, c.id, 'k', { lote: 'LONG9' }, 'ANA');
  assert.equal((await no('3-A-1', 'LONG9')).validade_alerta, CURTO, 'editar lote');
  await C.apagar(db, c.id);
  assert.deepEqual(await avisos(b), [CURTO, 0, 'Etiquetado 30%']);
});

test('layout: juntar no mesmo módulo não esconde a etiqueta que falta, e estornar devolve o aviso', async () => {
  await S.setGondolasCfg(db, { 3: { modulos: 2, lados: 'A' } });
  const a = await entra('LONGO', LONGO), curto = await entra('CURTO', CURTO, 2, { endereco: '3-A-2' });
  await db.run('UPDATE lotes SET validade_alerta=? WHERE id=?', [fut(30), a]);
  const p = await P.criar(db, 'GER'), doc = structuredClone(p.doc), m = doc.gondolas['3'].A;
  [m[0], m[1]] = [m[1], m[0]];
  const s = await P.salvar(db, p.id, { versao: p.versao, doc });
  await P.publicar(db, p.id, { versao: s.versao }, 'GER');
  await P.aplicar(db, p.id, await P.previa(db, p.id), 'GER');
  const destino = (await db.get("SELECT id FROM lotes WHERE lote='LONGO' AND qtd>0")).id;
  assert.equal((await lote(destino)).validade_alerta, fut(30));
  const c2 = (await db.get("SELECT id FROM lotes WHERE lote='CURTO' AND qtd>0")).id;
  await le({ tipo: 'CONTAGEM', lote_id: c2, qtd: 0, layout: await S.getLayoutVersao(db) });    // "não achei" depois de aplicar
  await db.run('UPDATE lotes SET validade_alerta=? WHERE id=?', [fut(3), destino]);
  await P.estornar(db, p.id, 'GER').catch(e => { if (e.status !== 409) throw e; });
  const volta = await lote(a);
  if (volta.qtd) assert.equal(volta.validade_alerta, fut(3), 'aviso surgido depois volta junto');
  assert.ok(curto);
});

test('planilha com "substituir" não apaga alerta nem "a confirmar" do lote que continua', async () => {
  const { b } = await misturados();
  await db.run('UPDATE lotes SET validade_confirmar=1 WHERE id=?', [b]);
  await E.importar(db, Buffer.from(await E.exportar(db)), { substituir: true });
  const l = await no('3-A-1');
  assert.deepEqual([l.validade_alerta, l.validade_confirmar], [CURTO, 1]);
});

test('a tela do "Completei outra caixa" leva para a retirada quando o servidor recusa', () => {
  assert.match(fs.readFileSync(path.join(__dirname, '../public/coletor.js'), 'utf8'), /dados\?\.vencido[\s\S]{0,400}data-r="ret"/);
});

test('"não achei" de um lote com alerta passa o alerta aos outros, não só a validade dele', async () => {
  const { b } = await misturados();
  const c = await entra('OUTRO', LONGO);
  await le({ tipo: 'CONTAGEM', lote_id: b, qtd: 0 });
  assert.equal((await lote(c)).validade_alerta, CURTO);
});

// ---------- defeitos da revisão independente ----------
const volta = r => S.desfazer(db, r.grupo);
const confAbre = () => C.abrir(db, { tipo: 'VALIDADE', operador: 'ANA', endereco: '3-A-1' });
const confPoe = (c, d) => C.adicionarItem(db, c.id, { ean: EAN, endereco: '3-A-1', client_id: 'k', ...d }, 'ANA');

test('rev A1: etiquetas desfeitas fora de ordem não deixam etiqueta colada', async () => {
  const a = await entra('L', CURTO);
  const e1 = await etiqueta(a, 20), e2 = await etiqueta(a, 30);
  await volta(e1); await volta(e2);
  assert.equal((await lote(a)).acao, null);
  await etiqueta(a, 50);
  const x = await etiqueta(a, 20), y = await etiqueta(a, 30);
  await volta(x); await volta(y);
  assert.equal((await lote(a)).acao, 'Etiquetado 50%', 'volta à que ainda vale');
});

// Reproduz a corrida: a primeira consulta do client_id roda antes de o outro envio gravar.
const atrasado = () => {
  let primeira = true;
  return { kind: db.kind, tx: fn => db.tx(t => fn({ ...t, get: (sql, p) => (primeira && /pedido_hash FROM eventos/.test(sql) ? (primeira = false, undefined) : t.get(sql, p)) })) };
};
test('rev A6: envio repetido que perdeu a corrida responde "duplicado", não "saldo insuficiente"', async () => {
  const a = await entra('A', LONGO, 3), b = await entra('LONGO', CURTO);
  const mix = { origem_id: a, destino_id: b, qtd: 3, operador: 'ANA', client_id: 'm1' };
  await S.misturar(db, mix);
  assert.equal((await S.misturar(atrasado(), mix)).duplicado, true);
  const venda = { tipo: 'BAIXA', motivo: 'Venda', lote_id: b, qtd: 13, operador: 'ANA', client_id: 'b1' };
  await S.leitura(db, venda);
  assert.equal((await S.leitura(atrasado(), venda)).duplicado, true);
});

test('rev B1: zero por contagem ou ajuste seguido de recontagem devolve alerta e "a confirmar"', async () => {
  for (const tipo of ['CONTAGEM', 'AJUSTE']) {
    await limpa();
    const { b } = await misturados();
    await db.run('UPDATE lotes SET validade_confirmar=1 WHERE id=?', [b]);
    await le({ tipo, lote_id: b, qtd: 0 });
    await db.run('UPDATE lotes SET validade_confirmar=0 WHERE id=?', [b]);
    await le({ tipo, lote_id: b, qtd: 0 });                       // contar zero de novo não apaga a memória
    const r = await le({ tipo, lote_id: b, qtd: 13 });
    assert.deepEqual(await avisos(b), [CURTO, 1, null], tipo);
    await volta(r);
    assert.equal((await lote(b)).qtd, 0);
  }
});

test('rev B1: não recupera depois de baixa, de entrada de mercadoria nem de registro antigo', async () => {
  for (const caso of ['baixa', 'entrada', 'antigo']) {
    await limpa();
    const { b } = await misturados();
    if (caso === 'baixa') await baixa(b, 13); else await le({ tipo: 'CONTAGEM', lote_id: b, qtd: 0 });
    if (caso === 'entrada') { await entra('LONGO', LONGO, 2); await le({ tipo: 'CONTAGEM', lote_id: b, qtd: 0 }); }
    if (caso === 'antigo') await db.run('UPDATE eventos SET aviso=NULL');
    await le({ tipo: 'CONTAGEM', lote_id: b, qtd: 5 });
    assert.equal((await lote(b)).validade_alerta, null, caso);
  }
});

test('rev B2: desfazer a baixa depois de a data ser confirmada em outro lote volta a pedir a confirmação', async () => {
  await entra('L', fut(10), 5);
  const p = await provisorio('L', { endereco: '3-A-2' }), v = fut(5);
  await entra('L', v, 5, { endereco: '3-A-2' });
  const r = await baixa(p, 1);
  await S.confirmarValidade(db, { lote_id: p, validade: v, operador: 'ANA' });
  await volta(r);
  assert.equal((await lote(p)).validade_confirmar, 1);
});

test('rev B3: corrigir para data errada e editar de volta mantém o alerta', async () => {
  const c = await entra('CURTO', fut(60)), a = await entra('LONGO', LONGO);
  await mistura(c, a); await baixa(c, 7);
  const cf = await confAbre();
  await confPoe(cf, { lote: 'LONGO', validade: fut(40), qtd: 13, modo: 'corrigir', lote_id: a });
  await C.editarItem(db, cf.id, 'k', { validade: LONGO }, 'ANA');
  assert.equal(S.validadeEfetiva(await lote(a)), fut(60));
});

test('rev B4: desfazer transferência antiga (sem registro) leva de volta o alerta do destino', async () => {
  const a = await entra('LONGO', LONGO), c = await entra('CURTO', CURTO, 2, { endereco: '3-A-2' });
  const r = await transf(a, 5);
  await db.run('UPDATE eventos SET aviso=NULL');
  await le({ tipo: 'CONTAGEM', lote_id: c, qtd: 0 });
  await volta(r);
  assert.equal((await lote(a)).validade_alerta, CURTO);
});

test('rev B5: corrigir para um lote que existe zerado não dobra o saldo', async () => {
  const b = await entra('B', fut(200), 1);
  await baixa(b, 1);
  const a = await entra('A', fut(100), 5);
  await db.run('UPDATE lotes SET validade_alerta=? WHERE id=?', [CURTO, a]);
  const cf = await confAbre(), qtds = async () => [(await lote(a)).qtd, (await lote(b)).qtd];
  const r = await confPoe(cf, { lote: 'B', validade: fut(200), qtd: 5, modo: 'corrigir', lote_id: a });
  assert.equal(r.estoque.acao, 'corrigido');
  assert.deepEqual(await qtds(), [0, 5]);
  assert.equal((await lote(b)).validade_alerta, CURTO);
  await C.editarItem(db, cf.id, 'k', { qtd: 4 }, 'ANA');
  assert.deepEqual(await qtds(), [0, 4]);
  await C.removerItem(db, cf.id, 'k', 'ANA');
  assert.deepEqual(await qtds(), [5, 0]);
  assert.equal((await lote(a)).validade_alerta, CURTO);
});

test('rev B6: a contagem só por produto tira primeiro de quem não tem alerta nem data por confirmar', async () => {
  const { b } = await misturados();
  await baixa((await db.get("SELECT id FROM lotes WHERE lote='CURTO'")).id, 7);
  const m = await entra('MEDIO', fut(200), 5);
  const p = await provisorio('P');
  await S.ajusteTotal(db, { ean: EAN, endereco: '3-A-1', qtd_total: 18, operador: 'ANA' });
  assert.deepEqual([(await lote(b)).qtd, (await lote(m)).qtd, (await lote(p)).qtd], [13, 0, 5]);
  assert.equal((await lote(b)).validade_alerta, CURTO);
});

test('rev B7: estornar o layout não apaga o alerta que a mistura posterior trouxe com a mesma data', async () => {
  await S.setGondolasCfg(db, { 3: { modulos: 2, lados: 'A' } });
  const c = await entra('CURTO', CURTO, 5), a = await entra('LONGO', LONGO, 10);
  await mistura(c, a, 1);
  const d = await entra('LONGO', LONGO, 4, { endereco: '3-A-2' });
  await entra('CURTO', CURTO, 5, { endereco: '3-A-2' });
  const p = await P.criar(db, 'GER'), doc = structuredClone(p.doc), m = doc.gondolas['3'].A;
  const itens = m[0].prateleiras.flatMap(x => x.itens);
  for (const x of m[0].prateleiras) x.itens = [];
  m[1].prateleiras[0].itens.push(...itens);
  const s = await P.salvar(db, p.id, { versao: p.versao, doc });
  await P.publicar(db, p.id, { versao: s.versao }, 'GER');
  await P.aplicar(db, p.id, await P.previa(db, p.id), 'GER');
  assert.equal((await lote(d)).validade_alerta, CURTO);
  await mistura((await db.get("SELECT id FROM lotes WHERE lote='CURTO' AND endereco='3-A-2'")).id, d, 2);
  await P.estornar(db, p.id, 'GER');
  assert.equal((await lote(d)).validade_alerta, CURTO);
});

// ---------- sorteio ----------
// Verdade mantida à parte: a data mais curta das unidades que podem ter entrado em cada lote vindas de outro (mix) e se há
// unidade com data por confirmar (pend). Nunca pode ficar mais longa que isso sem ação de pessoa.
test('sorteio de 2000 operações: a validade efetiva nunca fica mais longa sem ação de pessoa, e o saldo bate', { timeout: 300000 }, async () => {
  let semente = +process.env.SEMENTE || 20261224;   // SEMENTE=n roda outro sorteio
  const rnd = () => { semente = (semente + 0x6D2B79F5) | 0; let t = Math.imul(semente ^ (semente >>> 15), 1 | semente); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  const um = a => a[Math.floor(rnd() * a.length)], ate = n => 1 + Math.floor(rnd() * n);
  const menor = S.menorData, hoje = U.hojeISO();
  const VALS = [VENCIDO, fut(20), fut(100), LONGO], ENDS = ['1-A-1', '1-B-2'];
  const mix = new Map(), pend = new Set(), foto = () => [new Map(mix), new Set(pend)];
  const todos = () => db.all('SELECT * FROM lotes ORDER BY id');
  const verdade = l => menor(l.validade, mix.get(Number(l.id)));
  const soma = (id, data) => mix.set(id, menor(mix.get(id), data));
  // o: lote de origem como estava; d: destino como estava (ou undefined, se é novo)
  const leva = (o, d, para) => {
    const veio = !!o.validade_confirmar, aqui = !!d?.validade_confirmar;
    soma(para, mix.get(o.id));
    if (!veio || (d && o.validade !== d.validade)) soma(para, o.validade);
    if (veio && !aqui && d?.qtd) soma(para, d.validade);
    if (veio && pend.has(o.id)) pend.add(para);
  };
  let feitas = 0, recusas = 0, desfeitas = 0, historico = [];
  for (let i = 0; feitas < 2000 && i < 6000; i++) {
    if (i % 60 === 0) { await limpa(); mix.clear(); pend.clear(); historico = []; }
    const ls = await todos(), cheios = ls.filter(l => l.qtd > 0), L = cheios.length ? um(cheios) : null, k = rnd();
    const antes = foto();
    let r = null, tocou = [], passo = 'entrada';
    try {
      if (!L || k < 0.22) {
        const prov = rnd() < 0.15;
        const x = (await le({ tipo: 'RECEBIMENTO', ean: um([EAN, EAN2]), nome: 'FICTÍCIO', lote: um(['L1', 'L2']), validade: prov ? '' : um(VALS), validade_confirmar: prov, endereco: um(ENDS), qtd: ate(6) }));
        r = x; tocou = [x.lote.id];
        const era = ls.find(l => l.id === x.lote.id);
        if (era?.qtd && prov !== !!era.validade_confirmar) soma(era.id, era.validade);    // data lida junto com data por confirmar
        if (prov) pend.add(x.lote.id);
      } else if (k < 0.40) {
        passo = 'transferência';
        const para = ENDS.find(e => e !== L.endereco) || ENDS[0];
        r = await transf(L.id, rnd() < 0.5 ? L.qtd : ate(L.qtd), para);
        leva(L, ls.find(l => l.id === r.lote.id), r.lote.id); tocou = [L.id, r.lote.id];
      } else if (k < 0.52) {
        passo = 'mistura';
        const alvos = cheios.filter(l => l.ean === L.ean && l.id !== L.id); if (!alvos.length) continue;
        const D = um(alvos);
        await mistura(L.id, D.id, rnd() < 0.5 ? L.qtd : ate(L.qtd));
        assert.ok(S.validadeEfetiva(L) > hoje, 'vencido foi para outra caixa');
        leva(L, D, D.id); tocou = [L.id, D.id];
      } else if (k < 0.62) { passo = 'baixa'; r = await baixa(L.id, rnd() < 0.5 ? L.qtd : ate(L.qtd)); tocou = [L.id]; }
      else if (k < 0.68) { passo = 'ajuste'; r = await le({ tipo: 'AJUSTE', lote_id: L.id, qtd: um([0, 1, 4]) }); tocou = [L.id]; }
      else if (k < 0.74) {
        passo = 'contagem'; const q = um([0, 0, 2, L.qtd]);
        r = await le({ tipo: 'CONTAGEM', lote_id: L.id, qtd: q }); tocou = [L.id];
        const v = S.validadeEfetiva(L);
        if (!q && v >= hoje) for (const o of cheios) if (o.id !== L.id && o.ean === L.ean && o.endereco === L.endereco && (o.validade > v || o.validade_confirmar)) soma(o.id, verdade(L));
      } else if (k < 0.78) { passo = 'ajuste por código'; await S.ajusteTotal(db, { ean: L.ean, endereco: L.endereco, qtd_total: 1, operador: 'ANA' }); }
      else if (k < 0.81) { passo = 'etiqueta'; r = await etiqueta(L.id, um([20, 30, 50])); tocou = [L.id]; }
      else if (k < 0.87) {
        passo = 'confirmar';
        const p = cheios.filter(l => l.validade_confirmar); if (!p.length) continue;
        const X = um(p), nova = um(VALS), x = await S.confirmarValidade(db, { lote_id: X.id, validade: nova, operador: 'ANA' });
        pend.delete(X.id);
        if (x.lote_id !== X.id) {
          soma(x.lote_id, mix.get(X.id));
          if (ls.find(l => l.id === x.lote_id)?.validade_confirmar) soma(x.lote_id, nova);
        }
      } else if (k < 0.89) { passo = 'juntar códigos';
        const de = L.ean, para = de === EAN ? EAN2 : EAN; if (!ls.some(l => l.ean === para)) continue;
        await S.vincularCodigo(db, { de, para, alias: false, operador: 'ANA' });
        const depois = await todos();
        for (const o of ls.filter(l => l.ean === de && !depois.some(d => d.id === l.id))) {
          const d = depois.find(x => x.ean === para && x.lote === o.lote && x.validade === o.validade && x.endereco === o.endereco);
          if (o.qtd) leva(o, ls.find(x => x.id === d.id), d.id);
        }
        historico = [];
      } else {
        passo = 'desfazer';
        if (!historico.length) continue;
        const h = um(historico.slice(-4)); historico = historico.filter(x => x !== h);
        const agora = await todos(), novos = new Map(agora.map(l => [l.id, l]));
        await S.desfazer(db, h.grupo);
        desfeitas++;
        const [m0, p0] = h.antes;
        if (h.n === i - 1) { mix.clear(); pend.clear(); m0.forEach((v, id) => mix.set(id, v)); p0.forEach(x => pend.add(x)); }   // logo em seguida: volta tudo
        else for (const id of h.tocou) {
          const x = novos.get(id); if (!x) continue;
          if (x.atualizado_em !== h.carimbo.get(id)) soma(id, m0.get(id));       // mudou depois: fica o que há e volta o de antes
          else { mix.set(id, m0.get(id)); if (p0.has(id)) pend.add(id); else pend.delete(id); }
        }
      }
    } catch (e) { if (!e.status || e.status >= 500) throw e; recusas++; continue; }
    feitas++;
    if (r?.grupo && ['entrada', 'transferência', 'baixa', 'ajuste'].includes(passo)) historico.push({ grupo: r.grupo, antes, tocou, n: i, carimbo: new Map((await todos()).map(l => [l.id, l.atualizado_em])) });
    for (const l of await todos()) {
      const id = Number(l.id);
      if (!l.qtd) { mix.delete(id); pend.delete(id); continue; }
      const onde = `operação ${i} (${passo}), lote ${id}`;
      assert.ok(S.validadeEfetiva(l) <= verdade(l), `${onde}: vale ${S.validadeEfetiva(l)}, deveria avisar ${verdade(l)}`);
      if (pend.has(id)) assert.equal(l.validade_confirmar, 1, onde + ': perdeu o "a confirmar"');
    }
    if (feitas % 10 === 0) await saldoBate();
  }
  assert.ok(feitas >= 2000, 'operações feitas: ' + feitas);
  assert.ok(desfeitas > 30, 'desfazer: ' + desfeitas);
});

// ---------- segunda passada da revisão ----------
test('rev R1: desfazer uma venda não reabre a data que foi confirmada no próprio lote', async () => {
  const p = await provisorio();
  const r = await baixa(p, 1);
  await S.confirmarValidade(db, { lote_id: p, validade: fut(90), operador: 'ANA' });
  await volta(r);
  assert.deepEqual([(await lote(p)).qtd, (await lote(p)).validade, (await lote(p)).validade_confirmar], [5, fut(90), 0]);
});

test('rev R2: desfazer uma etiqueta não apaga outra igual colada depois; sem registro antigo também volta certo', async () => {
  const a = await entra('L', CURTO);
  const e1 = await etiqueta(a, 20); await etiqueta(a, 30); await etiqueta(a, 20);
  await volta(e1);
  assert.equal((await lote(a)).acao, 'Etiquetado 20%');
  const b = await entra('M', CURTO), x = await etiqueta(b, 20);
  await db.run('UPDATE eventos SET aviso=NULL WHERE lote_id=?', [b]);
  const y = await etiqueta(b, 30);
  await volta(x); await volta(y);
  assert.equal((await lote(b)).acao, null);
});

test('rev R3: ler um lote que existe zerado, com outro lote do produto ali, pergunta em vez de dobrar o saldo', async () => {
  const b = await entra('B', fut(200), 1);
  await baixa(b, 1);
  const a = await entra('A', fut(100), 5), cf = await confAbre(), d = { lote: 'B', validade: fut(200), qtd: 5 };
  await assert.rejects(confPoe(cf, d), e => e.status === 409 && e.dados?.pergunta === 'lote_diferente' && e.dados.candidatos[0].id === a);
  assert.deepEqual([(await lote(a)).qtd, (await lote(b)).qtd], [5, 0], 'nada muda até a pessoa responder');
  await confPoe(cf, { ...d, modo: 'novo' });
  assert.deepEqual([(await lote(a)).qtd, (await lote(b)).qtd], [5, 5], '"é um lote novo" continua valendo');
});

test('rev R4: na contagem só por produto o vencido é o último a perder unidades', async () => {
  const v = await entra('VENC', VENCIDO, 3), c = await entra('CURTO', CURTO, 3), p = await provisorio();
  await S.ajusteTotal(db, { ean: EAN, endereco: '3-A-1', qtd_total: 5, operador: 'ANA' });
  assert.deepEqual([(await lote(c)).qtd, (await lote(p)).qtd, (await lote(v)).qtd], [0, 2, 3]);
});

test('rev R5: zero de mais de 30 dias não devolve o aviso', async () => {
  for (const [dias, alerta] of [[29, CURTO], [31, null]]) {
    await limpa();
    const { b } = await misturados();
    await le({ tipo: 'CONTAGEM', lote_id: b, qtd: 0 });
    await db.run('UPDATE eventos SET ts=? WHERE lote_id=? AND qtd_depois=0', [new Date(Date.now() - dias * 864e5).toISOString(), b]);
    await le({ tipo: 'AJUSTE', lote_id: b, qtd: 13 });
    assert.equal((await lote(b)).validade_alerta, alerta, dias + ' dias');
  }
});

test('rev R7: recebimento repetido que perdeu a corrida não mexe no aviso', async () => {
  const d = { tipo: 'RECEBIMENTO', ean: EAN, nome: 'FICTÍCIO', lote: 'P', validade: '', validade_confirmar: true, endereco: '3-A-1', qtd: 5, operador: 'ANA', client_id: 'r1' };
  await S.leitura(db, d);
  const l = await db.get("SELECT * FROM lotes WHERE lote='P'");
  await db.run('UPDATE lotes SET validade_confirmar=0 WHERE id=?', [l.id]);
  assert.equal((await S.leitura(atrasado(), d)).duplicado, true);
  assert.deepEqual(await avisos(l.id), [null, 0, null]);
});
