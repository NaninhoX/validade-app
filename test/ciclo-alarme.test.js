'use strict';
// V-72 Alarme de Integridade: cada verdade quebrada dispara no lote certo; base sã não dispara; nunca corrige.
const { test } = require('node:test');
const assert = require('node:assert/strict');
process.env.PGLITE_DIR = 'memory://';
for (const v of ['DATABASE_URL', 'POSTGRES_URL', 'VERCEL', 'STOCKFLOW_LOJA', 'SESSION_SECRET', 'ADMIN_INICIAL', 'REQUIRE_LOGIN']) delete process.env[v];
const { obter } = require('../lib/db');
const S = require('../lib/service');
const U = require('../lib/util');
const P = require('../lib/planograma');
const X = require('../lib/excel');
const A = require('../lib/auth');
const C = require('../lib/ciclo');
const AL = require('../lib/ciclo/alarme');

const E1 = '7891000000017', E2 = '7891000000024', E3 = '7891000000031', ENDS = ['3-A-1', '3-A-2', '3-A-3', '4-A-1'];
const mais = d => U.hojeISO(new Date(Date.now() + d * 864e5));
const CURTA = mais(20), LONGA = mais(400);
let db;
async function zera() {
  db ||= await obter();
  delete process.env.REQUIRE_LOGIN;
  await db.run('TRUNCATE produtos, lotes, eventos, usuarios, config, produto_codigos, planogramas, planograma_feitos, planograma_larguras, ciclo_alarmes, ciclo_alarme_vistos, ciclo_alarme_avisos, ciclo_alarme_rodada RESTART IDENTITY');
  for (const [ean, nome] of [[E1, 'RAÇÃO A'], [E2, 'AREIA B'], [E3, 'PETISCO C']]) await S.upsertProduto(db, { ean, nome, preco: 10 });
  await S.setGondolasCfg(db, { 3: { modulos: 3, lados: 'AB' }, 4: { modulos: 2, lados: 'A' } });
  return db;
}
test.after(() => db?.close());

const op = 'ANA';
const le = d => S.leitura(db, { operador: op, ...d });
const entra = async (validade = LONGA, lote = 'L1', endereco = '3-A-1', qtd = 10, ean = E1, mais_ = {}) => (await le({ tipo: 'RECEBIMENTO', ean, lote, validade, endereco, qtd, ...mais_ })).lote.id;
const linha = id => db.get('SELECT * FROM lotes WHERE id=?', [id]);
const confere = () => AL.conferir(db, { agora: true });
const chaves = async () => (await db.all('SELECT a.chave FROM ciclo_alarmes a JOIN ciclo_alarme_vistos v ON v.alarme_id=a.id WHERE v.resolvido_em IS NULL ORDER BY a.chave')).map(r => r.chave);
const dispara = async esperado => { await confere(); assert.deepEqual(await chaves(), [...esperado].sort()); };
const amanha = () => db.run("UPDATE ciclo_alarme_rodada SET dia='2000-01-01'");
// lote longo que recebeu unidades curtas: fica com aviso
async function comAviso() {
  const curto = await entra(CURTA, 'C1', '3-A-2', 4), longo = await entra(LONGA, 'L1', '3-A-1', 10);
  await S.misturar(db, { origem_id: curto, destino_id: longo, qtd: 4, operador: op });
  assert.equal((await linha(longo)).validade_alerta, CURTA);
  return longo;
}
const provisorio = () => entra('', 'P1', '3-A-3', 6, E1, { validade_confirmar: true });
// o que um defeito faria: passa o lote para outro endereço, com os dois movimentos, sem levar aviso nenhum
async function moveSemAviso(id, para = '4-A-1', tipo = 'TRANSF') {
  const o = await linha(id), ts = U.agoraISO(), grupo = 'defeito-' + id;
  const d = await db.get('INSERT INTO lotes(ean,lote,validade,endereco,qtd,atualizado_em) VALUES(?,?,?,?,?,?) RETURNING id', [o.ean, o.lote, o.validade, para, o.qtd, ts]);
  await db.run('UPDATE lotes SET qtd=0, validade_alerta=NULL WHERE id=?', [o.id]);
  for (const [t, lid, end, delta, depois] of [[tipo + '_SAIDA', o.id, o.endereco, -o.qtd, 0], [tipo + '_ENTRADA', d.id, para, o.qtd, o.qtd]]) {
    await db.run('INSERT INTO eventos(ts,tipo,lote_id,ean,lote,validade,endereco,delta,qtd_depois,operador,grupo) VALUES(?,?,?,?,?,?,?,?,?,?,?)', [ts, t, lid, o.ean, o.lote, o.validade, end, delta, depois, op, grupo]);
  }
  return d.id;
}

test('base sã: nada dispara, nem na segunda conferência', async () => {
  await zera(); await comAviso(); await provisorio(); await entra(mais(-3), 'V1', '4-A-1', 2);
  await dispara([]); await amanha(); await dispara([]);
});

test('saldo mexido por fora, lote apagado e movimento apagado disparam com o lote certo', async () => {
  await zera();
  const a = await entra(), b = await entra(LONGA, 'L2'), c = await entra(LONGA, 'L3');
  await db.run('UPDATE lotes SET qtd=13 WHERE id=?', [a]);
  await db.run('DELETE FROM lotes WHERE id=?', [b]);
  await db.run('DELETE FROM eventos WHERE lote_id=?', [c]);
  await dispara([`saldo:${a}`, `saldo:${b}`, `saldo:${c}`]);
  const casos = await AL.abertos(db), caso = casos.find(x => x.ha.includes('13'));
  assert.equal(caso.titulo, 'RAÇÃO A');
  assert.equal(caso.onde, 'Lote L1 · 3-A-1');
  assert.match(caso.esperado, /10 unidades/);
});

test('desfazer um lançamento antigo depois de contar não é erro de saldo', async () => {
  await zera();
  const id = await entra();
  const g = (await le({ tipo: 'RECEBIMENTO', lote_id: id, qtd: 5 })).grupo;
  await le({ tipo: 'CONTAGEM', lote_id: id, qtd: 7 });
  await S.desfazer(db, g);
  await dispara([]);
});

test('aviso apagado direto no banco dispara, continua no dia seguinte, não repete e resolve sozinho', async () => {
  await zera();
  const id = await comAviso(), conf = await provisorio();
  assert.equal((await linha(conf)).validade_confirmar, 1);
  await dispara([]);
  await db.run('UPDATE lotes SET validade_alerta=NULL WHERE id=?', [id]);
  await db.run('UPDATE lotes SET validade_confirmar=0 WHERE id=?', [conf]);
  await amanha(); await dispara([`aviso:${id}:alerta`, `aviso:${conf}:confirmar`]);
  await db.run("UPDATE ciclo_alarme_vistos SET visto_dia='2000-01-01'");
  await amanha(); await dispara([`aviso:${id}:alerta`, `aviso:${conf}:confirmar`]);
  assert.equal(Number((await db.get('SELECT COUNT(*) AS n FROM ciclo_alarmes')).n), 2);
  assert.deepEqual((await AL.abertos(db)).map(x => x.vezes), [2, 2]);
  await confere();
  assert.deepEqual((await AL.abertos(db)).map(x => x.vezes), [2, 2], 'no mesmo dia não conta de novo');
  await db.run('UPDATE lotes SET validade_alerta=? WHERE id=?', [CURTA, id]);
  await db.run('UPDATE lotes SET validade_confirmar=1 WHERE id=?', [conf]);
  await dispara([]);
  const p = await AL.painel(db);
  assert.equal(p.resolvidos.length, 2);
  assert.equal(Number((await db.get('SELECT COUNT(*) AS n FROM ciclo_alarmes')).n), 2, 'o histórico fica');
  await db.run('UPDATE lotes SET validade_alerta=NULL WHERE id=?', [id]);
  await dispara([`aviso:${id}:alerta`]);
  assert.equal(Number((await db.get('SELECT COUNT(*) AS n FROM ciclo_alarmes')).n), 3, 'voltou depois de resolvido: entra outra linha');
});

test('mover ou misturar sem levar o aviso dispara no destino; zerar o lote resolve', async () => {
  for (const tipo of ['TRANSF', 'MISTURA']) {
    await zera();
    const id = await comAviso(); await confere();
    const d = await moveSemAviso(id, '4-A-1', tipo);
    await dispara([`aviso:${d}:alerta`]);
    await amanha(); await dispara([`aviso:${d}:alerta`]);
    await le({ tipo: 'CONTAGEM', lote_id: d, qtd: 0 });
    await dispara([]);
  }
  await zera();
  const c = await provisorio(); await confere();
  const d = await moveSemAviso(c);
  await dispara([`aviso:${d}:confirmar`]);
});

test('o aviso segue duas mudanças de lugar no mesmo dia', async () => {
  await zera();
  const id = await comAviso(); await confere();
  const d = await moveSemAviso(id, '4-A-1'), e = await moveSemAviso(d, '3-A-3');
  await dispara([`aviso:${e}:alerta`]);
});

test('desfazer uma baixa que zerou o lote sem devolver o aviso dispara (montado no banco)', async () => {
  await zera();
  const id = await comAviso(); await confere();
  const g = (await le({ tipo: 'BAIXA', lote_id: id, qtd: 14, motivo: 'Venda' })).grupo;
  await S.desfazer(db, g);
  await db.run('UPDATE lotes SET validade_alerta=NULL WHERE id=?', [id]);   // garante o caso mesmo depois de o desfazer ser corrigido
  await dispara([`aviso:${id}:alerta`]);
});

test('juntar dois códigos e perder o aviso dispara no lote que ficou', async () => {
  await zera();
  const id = await comAviso(), fica = await entra(LONGA, 'L1', '3-A-1', 3, E2);
  await confere();
  await S.vincularCodigo(db, { de: E1, para: E2, operador: op });
  await db.run('UPDATE lotes SET validade_alerta=NULL WHERE id=?', [fica]);
  assert.equal(await linha(id), null);
  await dispara([`aviso:${fica}:alerta`]);
});

test('aviso que acaba por ação de pessoa não dispara', async () => {
  for (const acao of [
    id => le({ tipo: 'BAIXA', lote_id: id, qtd: 14, motivo: 'Venda' }),
    async id => { await le({ tipo: 'BAIXA', lote_id: id, qtd: 14, motivo: 'Venda' }); await le({ tipo: 'RECEBIMENTO', lote_id: id, qtd: 5 }); },
    id => le({ tipo: 'CONTAGEM', lote_id: id, qtd: 0 }),
    async id => { await le({ tipo: 'AJUSTE', lote_id: id, qtd: 0 }); await le({ tipo: 'CONTAGEM', lote_id: id, qtd: 8 }); },
    () => S.ajusteTotal(db, { ean: E1, endereco: '3-A-1', qtd_total: 0, operador: op }),
  ]) {
    await zera();
    const id = await comAviso(); await confere();
    await acao(id);
    await dispara([]);
  }
});

test('confirmar a validade, sozinha ou juntando a um lote que já existe, não dispara', async () => {
  for (const nova of [LONGA, CURTA]) {
    await zera();
    await entra(LONGA, 'P1', '3-A-3', 2);
    const id = await provisorio(); await confere();
    await S.confirmarValidade(db, { lote_id: id, validade: nova, operador: op });
    await dispara([]);
  }
});

test('alerta mais curto que some na confirmação da validade dispara, sozinha ou juntando', async () => {
  const depois = mais(100);
  for (const junta of [false, true]) {
    for (const curta of [CURTA, depois]) {       // mais curta e mais longa que a data por confirmar
      await zera();
      const igual = junta ? await entra(LONGA, 'P1', '3-A-3', 2) : null;
      const prov = await provisorio(), c = await entra(curta, 'C1', '3-A-2', 4);
      await S.misturar(db, { origem_id: c, destino_id: prov, qtd: 4, operador: op });
      await confere();
      await S.confirmarValidade(db, { lote_id: prov, validade: LONGA, operador: op });
      await dispara([]);
      const fica = igual || prov;
      assert.equal((await linha(fica)).validade_alerta, curta);
      await db.run('UPDATE lotes SET validade_alerta=NULL WHERE id=?', [fica]);
      await dispara([`aviso:${fica}:alerta`]);
    }
  }
  // o app perde o alerta na própria confirmação (entre uma conferência e outra)
  await zera();
  const longo = await entra(LONGA, 'P1', '3-A-3', 2), prov = await provisorio(), c = await entra(CURTA, 'C1', '3-A-2', 4);
  await S.misturar(db, { origem_id: c, destino_id: prov, qtd: 4, operador: op });
  await confere();
  await S.confirmarValidade(db, { lote_id: prov, validade: LONGA, operador: op });
  await db.run('UPDATE lotes SET validade_alerta=NULL WHERE id=?', [longo]);
  await dispara([`aviso:${longo}:alerta`]);
});

test('desfazer a entrada que trouxe o aviso não dispara, nem se o lote zera e volta a encher', async () => {
  await zera();
  const c = await entra(CURTA, 'L1', '3-A-2', 4, E1), fica = await entra(LONGA, 'L1', '3-A-1', 3);
  const conf = await provisorio();
  await S.misturar(db, { origem_id: c, destino_id: conf, qtd: 2, operador: op });
  const g = (await le({ tipo: 'TRANSFERENCIA', lote_id: conf, qtd: 3, endereco_destino: '4-A-1' })).grupo;
  await confere();
  await S.desfazer(db, g);
  await dispara([]);
  const so = await le({ tipo: 'RECEBIMENTO', ean: E2, lote: 'L9', validade: LONGA, endereco: '3-A-1', qtd: 5 });
  const s = await le({ tipo: 'RECEBIMENTO', ean: E2, lote: 'S1', validade: CURTA, endereco: '3-A-1', qtd: 2 });
  await le({ tipo: 'CONTAGEM', lote_id: s.lote.id, qtd: 0 });      // sumiço: o vizinho passa a avisar
  await confere();
  await S.desfazer(db, so.grupo);
  await le({ tipo: 'RECEBIMENTO', lote_id: so.lote.id, qtd: 8 });
  await dispara([]);
  assert.ok(fica && c);
});

test('aplicar e estornar o layout não são sumiço de aviso', async () => {
  await zera();
  const id = await comAviso(); await confere();
  const p = await P.criar(db, 'GER'), doc = structuredClone(p.doc), a = doc.gondolas[3].A;
  [a[0], a[2]] = [a[2], a[0]];
  const s = await P.salvar(db, p.id, { versao: p.versao, doc });
  await P.publicar(db, p.id, { versao: s.versao }, 'GER');
  await P.aplicar(db, p.id, { assinatura: (await P.previa(db, p.id)).assinatura }, 'GER');
  assert.equal((await linha(id)).qtd, 0, 'o plano mudou o lote de lugar');
  await dispara([]);
  await P.estornar(db, p.id, 'GER');
  await dispara([]);
});

test('trocar o estoque pela planilha não dispara', async () => {
  await zera();
  await comAviso(); await provisorio(); await confere();
  await X.importar(db, Buffer.from(await X.exportar(db)), { substituir: true });
  await dispara([]);
});

test('vencido fora da lista de retirada dispara; na lista, não', async t => {
  await zera();
  const id = await entra(mais(-2), 'V1'); await entra(mais(0), 'V2');
  await dispara([]);
  const real = S.retiradas;
  S.retiradas = async x => { const r = await real(x); return { ...r, itens: r.itens.filter(l => l.id !== id) }; };
  t.after(() => { S.retiradas = real; });
  await dispara([`retirada:${id}`]);
  S.retiradas = real;
  await dispara([]);
});

test('com login, sem administrador que entre, dispara; sem login, não', async () => {
  await zera();
  await A.salvarUsuario(db, { nome: 'BIA', papel: 'admin' });
  await A.salvarUsuario(db, { nome: 'CAIO', pin: '123456', papel: 'operador' });
  await dispara([]);
  process.env.REQUIRE_LOGIN = '1';
  await dispara(['admin']);
  await db.run("UPDATE usuarios SET bloqueado_ate='2999-01-01' WHERE nome='BIA'");
  await A.salvarUsuario(db, { nome: 'BIA', pin: '654321' });
  await dispara([]);
  delete process.env.REQUIRE_LOGIN;
});

test('uma vez por dia, mesmo com duas aberturas ao mesmo tempo; desligado não roda', async () => {
  await zera();
  const id = await entra(); await db.run('UPDATE lotes SET qtd=99 WHERE id=?', [id]);
  await C.mudaChaves(db, { alarme: false });
  assert.deepEqual(await AL.conferir(db), { desligado: true });
  assert.equal(await db.get('SELECT 1 AS x FROM ciclo_alarme_rodada'), null);
  await C.mudaChaves(db, { alarme: true });
  const r = await Promise.all([AL.conferir(db), AL.conferir(db), AL.conferir(db)]);
  assert.deepEqual(r.map(x => x.rodou).sort(), [false, false, true]);
  assert.ok(r.every(x => x.abertos === 1 && x.ultimo === 1));
  await Promise.all([confere(), confere()]);
  assert.equal(Number((await db.get('SELECT COUNT(*) AS n FROM ciclo_alarmes')).n), 1);
  await db.run('UPDATE lotes SET qtd=10 WHERE id=?', [id]);
  assert.equal((await AL.conferir(db)).abertos, 1, 'no mesmo dia devolve o guardado');
  await amanha();
  assert.equal((await AL.conferir(db)).abertos, 0);
});

test('rotas: conferir agora e ver os casos são só do administrador', async () => {
  await zera();
  const post = AL.ROTAS.find(r => r[0] === 'POST')[3], get = AL.ROTAS.find(r => r[0] === 'GET');
  assert.equal(get[2].admin, true);
  process.env.REQUIRE_LOGIN = '1';
  const operador = { papel: 'operador' };
  assert.throws(() => post({ db, body: { agora: true }, user: operador }), { status: 403 });
  assert.equal((await post({ db, body: {}, user: operador })).rodou, true);
  assert.equal((await post({ db, body: null, user: operador })).rodou, false);
  assert.equal((await post({ db, body: { agora: 'true' }, user: operador })).rodou, false);
  assert.equal((await post({ db, body: { agora: true }, user: { papel: 'admin' } })).rodou, true);
  delete process.env.REQUIRE_LOGIN;
});

// sorteio com semente fixa: a mesma sequência a cada rodada
const sorteador = s => () => (s = (s * 48271) % 2147483647) / 2147483647;
const SEMENTES = (process.env.SEMENTES || '7,1234,98765,1,2,3,42,314,2024,5555,8080,9001').split(',').map(Number), PASSOS = +process.env.PASSOS || 300;
// Todas as operações, também em lote com aviso.
test('sequência longa e sorteada de operações normais não dispara', async () => {
  await zera();
  const n = {};
  let avisos = 0, recusas = 0;
  for (const semente of SEMENTES) {
    await zera();
    const rnd = sorteador(semente), um = l => l[Math.floor(rnd() * l.length)], q = m => 1 + Math.floor(rnd() * m);
    const grupos = [];
    for (let i = 0; i < PASSOS; i++) {
      const todos = await db.all('SELECT * FROM lotes ORDER BY id'), com = todos.filter(l => l.qtd > 0);
      const l = com.length ? um(com) : null;
      const acao = um(['entra', 'entra', 'provisorio', 'venda', 'venda', 'conta', 'ajusta', 'mover', 'misturar', 'misturar', 'total', 'etiqueta', 'confirmar', 'desfazer', 'desfazer', 'importar', 'vincular']);
      let feito = null;
      try {
        if (acao === 'entra') feito = await le({ tipo: 'RECEBIMENTO', ean: um([E1, E2, E3]), lote: um(['L1', 'L2', 'L3']), validade: um([mais(-5), mais(0), CURTA, mais(90), LONGA]), endereco: um(ENDS), qtd: q(20) });
        else if (acao === 'provisorio') feito = await le({ tipo: 'RECEBIMENTO', ean: um([E1, E2]), lote: 'P1', endereco: um(ENDS), qtd: q(9), validade_confirmar: true });
        else if (acao === 'vincular') {
          if (rnd() < 0.2) feito = await S.vincularCodigo(db, { de: E3, para: E2, operador: op }).then(async r => { await S.upsertProduto(db, { ean: E3, nome: 'PETISCO C' }); await db.run('DELETE FROM produto_codigos'); return r; });
        } else if (acao === 'importar') { if (rnd() < 0.15) { await X.importar(db, Buffer.from(await X.exportar(db)), { substituir: true }); grupos.length = 0; feito = {}; } }
        else if (acao === 'desfazer') {
          if (!grupos.length) continue;
          const g = um(grupos);
          feito = await S.desfazer(db, g);
        } else if (!l) continue;
        else if (acao === 'venda') feito = await le({ tipo: 'BAIXA', lote_id: l.id, qtd: rnd() < 0.4 ? l.qtd : q(l.qtd), motivo: um(['Venda', 'Liquidação', 'Doação']) });
        else if (acao === 'conta') feito = await le({ tipo: 'CONTAGEM', lote_id: l.id, qtd: rnd() < 0.2 ? 0 : q(25) });
        else if (acao === 'ajusta') feito = await le({ tipo: 'AJUSTE', lote_id: l.id, qtd: rnd() < 0.2 ? 0 : q(25) });
        else if (acao === 'total') feito = await S.ajusteTotal(db, { ean: l.ean, endereco: l.endereco, qtd_total: q(10) - 1, operador: op });
        else if (acao === 'etiqueta') feito = await le({ tipo: 'ETIQUETA', lote_id: l.id, desconto: 30 });
        else if (acao === 'confirmar') { const p = um(com.filter(x => x.validade_confirmar)); if (p) feito = await S.confirmarValidade(db, { lote_id: p.id, validade: um([mais(5), mais(30), mais(150), LONGA]), operador: op }); }
        else if (acao === 'mover') { feito = await le({ tipo: 'TRANSFERENCIA', lote_id: l.id, qtd: q(l.qtd), endereco_destino: um(ENDS) }); }
        else if (acao === 'misturar') { const d = um(com.filter(x => x.ean === l.ean && x.id !== l.id)); if (d) feito = await S.misturar(db, { origem_id: l.id, destino_id: d.id, qtd: q(l.qtd), operador: op }); }
      } catch (e) { if (!e.status) throw e; if (e.dados?.vencido) recusas++; }
      if (feito) { n[acao] = (n[acao] || 0) + 1; if (feito.grupo) grupos.push(feito.grupo); }
      if (rnd() < (semente % 2 ? 0.08 : 0.3)) { avisos += Number((await db.get('SELECT COUNT(*) AS n FROM ciclo_alarme_avisos')).n); await confere(); assert.deepEqual(await AL.abertos(db), [], `semente ${semente}, passo ${i} (${acao})`); }
    }
    await dispara([]);
  }
  for (const a of ['entra', 'provisorio', 'venda', 'conta', 'ajusta', 'mover', 'misturar', 'total', 'etiqueta', 'confirmar', 'desfazer', 'importar', 'vincular']) assert.ok(n[a] > 0, 'nunca rodou: ' + a);
  assert.ok(avisos > 50, 'o sorteio quase não teve lote com aviso: ' + avisos);
  assert.ok(recusas > 0, 'nunca tentou misturar vencido');
});

const foto = async () => JSON.stringify(await Promise.all(['lotes', 'eventos', 'produtos', 'usuarios'].map((t, i) => db.all(`SELECT * FROM ${t} ORDER BY ${['id', 'id', 'ean', 'nome'][i]}`))));

test('5 mil lotes: confere sem mudar nada no estoque e em tempo de uma abertura', async t => {
  await zera();
  await A.salvarUsuario(db, { nome: 'BIA', pin: '123456', papel: 'admin' });
  const ts = U.agoraISO();
  await db.run(`INSERT INTO lotes(ean,lote,validade,endereco,qtd,atualizado_em,validade_alerta,validade_confirmar)
    SELECT ?, 'L'||g, CASE WHEN g % 10 = 0 THEN ? ELSE ? END, '3-A-1', 10, ?, CASE WHEN g % 7 = 0 THEN ? END, CASE WHEN g % 11 = 0 THEN 1 ELSE 0 END FROM generate_series(1,5000) g`,
  [E1, mais(-3), LONGA, ts, CURTA]);
  await db.run(`INSERT INTO eventos(ts,tipo,lote_id,ean,lote,validade,endereco,delta,qtd_antes,qtd_depois,operador,grupo)
    SELECT ?, 'RECEBIMENTO', l.id, l.ean, l.lote, l.validade, l.endereco, x.d, 0, x.d, 'ANA', 'g'||l.id||'-'||x.d FROM lotes l, (VALUES (4),(6)) AS x(d)`, [ts]);
  const antes = await foto();
  const medir = async () => { const i = process.hrtime.bigint(); await confere(); return Math.round(Number(process.hrtime.bigint() - i) / 1e6); };
  const primeira = await medir(), segunda = await medir();
  assert.deepEqual(await chaves(), []);
  assert.equal(await foto(), antes);
  await db.run('UPDATE lotes SET qtd=qtd+1 WHERE id % 100 = 0');
  const com50 = await medir();
  assert.equal((await chaves()).length, 50);
  t.diagnostic(`5000 lotes, 10000 movimentos: primeira ${primeira} ms, seguinte ${segunda} ms, com 50 casos ${com50} ms`);
  assert.ok(Math.max(primeira, segunda, com50) < 15000);
});

test('a tela pede a conferência sem usar api() e mostra a seção só para administrador', () => {
  const js = require('node:fs').readFileSync(require('node:path').join(__dirname, '../public/ciclo/alarme.js'), 'utf8');
  assert.match(js, /id: 'alarme', ordem: 200, admin: true/);
  assert.match(js, /await fetch\('\/api\/ciclo\/alarme\/conferir'/);
  assert.doesNotThrow(() => new Function(js));
});
