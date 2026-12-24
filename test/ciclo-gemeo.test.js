'use strict';
// V-75 Gêmeo da Loja: a reconstrução bate com o estoque (hoje e em cada dia), a ronda copiada é a mesma e nada é gravado.
const { test } = require('node:test');
const assert = require('node:assert/strict');
process.env.PGLITE_DIR = 'memory://';
for (const v of ['DATABASE_URL', 'POSTGRES_URL', 'VERCEL', 'STOCKFLOW_LOJA', 'SESSION_SECRET', 'ADMIN_INICIAL', 'REQUIRE_LOGIN']) delete process.env[v];
const U = require('../lib/util');
const S = require('../lib/service');
const G = require('../lib/ciclo/gemeo');
const { open } = require('../lib/db');

const DIA = 864e5;
// Só o "agora" do app (new Date sem argumento) é trocado. Date.now segue real: o banco usa nos seus temporizadores.
const DataReal = Date;
let relogio = null;
global.Date = class extends DataReal { constructor(...a) { if (a.length || relogio === null) super(...a); else super(relogio); } };
const AGORA = DataReal.parse(U.hojeISO() + 'T15:00:00Z');   // meio-dia de hoje na loja
const vaiPara = ms => { relogio = ms; };
vaiPara(AGORA);
const validade = dias => new Date(AGORA + dias * DIA).toISOString().slice(0, 10);

const banco = async () => { vaiPara(AGORA); return open({ dir: 'memory://' }); };
const TABELAS = async db => (await db.all("SELECT table_name AS t FROM information_schema.tables WHERE table_schema='public' ORDER BY 1")).map(r => r.t);
const tudo = async db => { const o = {}; for (const t of await TABELAS(db)) o[t] = (await db.all(`SELECT * FROM ${t}`)).map(r => JSON.stringify(r)).sort(); return o; };

// o que se compara: identidade, saldo, aviso de validade, etiqueta e "a confirmar"
const linha = l => [l.id, l.ean, l.lote, l.validade, l.endereco, l.qtd, l.validade_alerta || '', l.acao || '', l.validade_confirmar ? 1 : 0].join('|');
const daTabela = async db => (await db.all('SELECT * FROM lotes WHERE qtd>0')).map(linha).sort();
const doGemeo = r => r.lotes.map(linha).sort();

function sorte(semente) {
  let x = semente >>> 0 || 1;
  const n = () => ((x = (Math.imul(x, 1664525) + 1013904223) >>> 0) / 2 ** 32);
  return { n, int: (a, b) => a + Math.floor(n() * (b - a + 1)), de: lista => lista[Math.floor(n() * lista.length)] };
}
const ENDERECOS = ['1-A-1', '1-A-2', '1-B-1', '2-A-1', '2-F', '3-B-3', '4-C', '5-A-1', '6-B-2', '7-A-4', '8-A-1', '19-P1'];
const EANS = ['7890000000011', '7890000000028', '7890000000035', '7890000000042'];

// Sorteia uma operação real do app. Recusas (saldo mudou, desfazer proibido etc.) fazem parte do sorteio.
async function operacao(db, r, grupos, conta) {
  const lotes = await db.all('SELECT * FROM lotes WHERE qtd>0 ORDER BY id'), l = lotes.length ? r.de(lotes) : null;
  const op = r.de(['entrada', 'entrada', 'contagem', 'contagem', 'baixa', 'transferencia', 'mistura', 'ajuste', 'desfazer', 'etiqueta', 'porean', 'sumiu', 'confirmar']);
  const base = { operador: 'TESTE' };
  try {
    let g;
    if (op === 'entrada') g = await S.leitura(db, { ...base, tipo: 'RECEBIMENTO', ean: r.de(EANS), nome: 'Ração teste', preco: r.int(5, 200), lote: 'L' + r.int(1, 3), validade: validade(r.de([-5, 10, 25, 50, 80, 200])),
      endereco: r.de(ENDERECOS), qtd: r.int(1, 20), ...(r.n() < 0.1 ? { validade: '', validade_confirmar: true } : {}) });
    else if (!l) return;
    else if (op === 'contagem') g = await S.leitura(db, { ...base, tipo: 'CONTAGEM', lote_id: l.id, qtd: Math.max(0, l.qtd + r.int(-3, 2)) });
    else if (op === 'sumiu') g = await S.leitura(db, { ...base, tipo: 'CONTAGEM', lote_id: l.id, qtd: 0, motivo: 'Ronda: não encontrado' });
    else if (op === 'ajuste') g = await S.leitura(db, { ...base, tipo: 'AJUSTE', lote_id: l.id, qtd: r.int(0, 25) });
    else if (op === 'baixa') g = await S.leitura(db, { ...base, tipo: 'BAIXA', lote_id: l.id, qtd: r.int(1, l.qtd), motivo: 'Venda' });
    else if (op === 'transferencia') g = await S.leitura(db, { ...base, tipo: 'TRANSFERENCIA', lote_id: l.id, qtd: r.int(1, l.qtd), endereco_destino: r.de(ENDERECOS) });
    else if (op === 'etiqueta') g = await S.leitura(db, { ...base, tipo: 'ETIQUETA', lote_id: l.id, desconto: r.de([20, 30, 50]) });
    else if (op === 'porean') g = await S.ajusteTotal(db, { ...base, ean: l.ean, endereco: l.endereco, qtd_total: r.int(0, l.qtd) });
    else if (op === 'mistura') {
      const par = lotes.filter(x => x.ean === l.ean && x.id !== l.id);
      if (!par.length) return;
      g = await S.misturar(db, { ...base, origem_id: l.id, destino_id: r.de(par).id, qtd: r.int(1, l.qtd) });
    } else if (op === 'confirmar') {
      const c = lotes.find(x => x.validade_confirmar);
      if (!c) return;
      g = await S.confirmarValidade(db, { ...base, lote_id: c.id, validade: validade(r.de([25, 50, 200])) });
    } else if (op === 'desfazer') { if (!grupos.length) return; await S.desfazer(db, r.de(grupos), 'TESTE'); }
    if (g?.grupo) grupos.push(g.grupo);
    conta[op] = (conta[op] || 0) + 1;
  } catch (e) { if (!e.status) throw e; }
}

for (const semente of [1, 2, 3, 4, 5]) {
  test(`sorteio ${semente}: hoje bate com a tabela e cada dia bate com a foto da hora`, async t => {
    const db = await banco(), r = sorte(semente), grupos = [], conta = {}, fotos = [];
    for (let k = 25; k >= 0; k--) {
      for (let j = 0; j < 14; j++) {
        vaiPara(AGORA - k * DIA + j * 60000);
        await operacao(db, r, grupos, conta);
      }
      fotos.push({ dia: U.hojeISO(), linhas: await daTabela(db) });
    }
    vaiPara(AGORA);
    for (const f of fotos) {
      const rec = await G.reconstruir(db, { data: f.dia });
      assert.equal(rec.reconstruivel, true, f.dia);
      assert.deepEqual(doGemeo(rec), f.linhas, `semente ${semente}, dia ${f.dia}`);
      assert.ok(!rec.limites.some(l => /não fecham|não dá para refazer\.$/.test(l)), rec.limites.join(' / '));
    }
    t.diagnostic(JSON.stringify(conta));
    for (const k of ['entrada', 'contagem', 'baixa', 'transferencia', 'mistura', 'ajuste', 'desfazer']) assert.ok(conta[k] > 0, k + ' não aconteceu');

    // mesma ordem da ronda do app, com os dados de hoje
    const rec = await G.reconstruir(db, { data: U.hojeISO() });
    for (const dias of [0, 1, 4]) {               // hoje e uns dias depois, quando quase nada foi conferido no dia
      vaiPara(AGORA + dias * DIA);
      const hoje = U.hojeISO(), r2 = await G.reconstruir(db, { data: hoje });
      for (const n of [5, 7, 20, 60]) {
        const app = (await S.ronda(db, { n })).enderecos.map(e => e.endereco);
        assert.deepEqual(G.escolher(r2, { n }), app, `n=${n}, +${dias} dia(s)`);
      }
    }
    assert.ok(rec.lotes.length > 0);
    await db.close();
  });
}

test('lançamentos antigos, sem o registro dos avisos, são refeitos pela regra', async () => {
  const db = await banco(), base = { operador: 'T' }, fotos = [];
  const entra = (ean, lote, dias, endereco, extra) => S.leitura(db, { ...base, tipo: 'RECEBIMENTO', ean, nome: 'P', lote, validade: validade(dias), endereco, qtd: 5, ...extra });
  const passo = async (k, fazer) => { vaiPara(AGORA - k * DIA); const g = await fazer(); fotos.push({ dia: U.hojeISO(), linhas: await daTabela(db) }); return g; };
  let curto, longo, outro, duvida;
  await passo(6, async () => {
    curto = (await entra(EANS[0], 'L1', 10, '1-A-1')).lote.id;
    longo = (await entra(EANS[0], 'L2', 80, '1-A-1')).lote.id;
    outro = (await entra(EANS[0], 'L3', 200, '2-A-1')).lote.id;
    duvida = (await entra(EANS[1], 'L1', 0, '3-B-3', { validade: '', validade_confirmar: true })).lote.id;
  });
  await passo(5, () => S.leitura(db, { ...base, tipo: 'ETIQUETA', lote_id: longo, desconto: 20 }));
  await passo(4, () => S.misturar(db, { ...base, origem_id: longo, destino_id: outro, qtd: 2 }));
  await passo(3, () => S.leitura(db, { ...base, tipo: 'CONTAGEM', lote_id: curto, qtd: 0, motivo: 'Ronda: não encontrado' }));
  await passo(2, () => S.confirmarValidade(db, { ...base, lote_id: duvida, validade: validade(50) }));
  const g = await passo(1, () => S.leitura(db, { ...base, tipo: 'TRANSFERENCIA', lote_id: duvida, qtd: 1, endereco_destino: '4-C' }));   // a regra antiga não leva aviso na transferência
  await passo(0, () => S.desfazer(db, g.grupo, 'T'));
  assert.ok((await db.get('SELECT COUNT(*) AS n FROM eventos WHERE aviso IS NOT NULL')).n > 0);
  await db.run('UPDATE eventos SET aviso=NULL');
  vaiPara(AGORA);
  for (const f of fotos) {
    const rec = await G.reconstruir(db, { data: f.dia });
    assert.deepEqual(doGemeo(rec), f.linhas, f.dia);
    assert.ok(!rec.limites.some(l => /não fecham|não dá para refazer\.$/.test(l)), rec.limites.join(' / '));
  }
  // o que nem a regra alcança é dito, não mostrado como certo
  await db.run('UPDATE lotes SET validade_alerta=? WHERE id=?', [validade(1), outro]);
  assert.match((await G.reconstruir(db, { data: U.hojeISO() })).limites.join(' '), /1 lote\(s\) o aviso de validade misturada não dá para refazer/);
  await db.close();
});

test('layout aplicado e estornado: o dia anterior continua com o endereço antigo', async () => {
  const db = await banco(), P = require('../lib/planograma');
  vaiPara(AGORA - 3 * DIA);
  for (const [i, end] of ['1-A-1', '1-A-2', '1-B-1'].entries()) await S.leitura(db, { operador: 'T', tipo: 'RECEBIMENTO', ean: EANS[i], nome: 'P' + i, lote: 'L1', validade: validade(20), endereco: end, qtd: 5 });
  const antes = await daTabela(db);
  vaiPara(AGORA - 2 * DIA);
  await S.leitura(db, { operador: 'T', tipo: 'ETIQUETA', lote_id: (await db.get("SELECT id FROM lotes WHERE endereco='1-A-1'")).id, desconto: 50 });
  const etiquetado = await daTabela(db);
  const plano = await P.criar(db, 'T'), doc = JSON.parse((await db.get('SELECT doc FROM planogramas WHERE id=?', [plano.id])).doc);
  const mods = doc.gondolas['1'].A;
  [mods[0].prateleiras, mods[1].prateleiras] = [mods[1].prateleiras, mods[0].prateleiras];
  await db.run('UPDATE planogramas SET doc=? WHERE id=?', [JSON.stringify(doc), plano.id]);
  await db.run("UPDATE planogramas SET status='publicado' WHERE id=?", [plano.id]);
  vaiPara(AGORA - DIA);
  await P.aplicar(db, plano.id, { assinatura: (await P.previa(db, plano.id)).assinatura }, 'T');
  const depois = await daTabela(db);
  assert.notDeepEqual(depois, etiquetado, 'o plano precisa ter mudado algum endereço');
  const em = async k => doGemeo(await G.reconstruir(db, { data: U.hojeISO(new Date(AGORA - k * DIA)) }));
  vaiPara(AGORA);
  assert.deepEqual(await em(3), antes);
  assert.deepEqual(await em(2), etiquetado);
  assert.deepEqual(await em(1), depois);
  await P.estornar(db, plano.id, 'T');
  assert.deepEqual(await em(0), await daTabela(db));
  assert.deepEqual(await em(1), depois);
  await db.close();
});

test('códigos juntados fecham o saldo e o limite é avisado', async () => {
  const db = await banco();
  vaiPara(AGORA - 2 * DIA);
  for (const ean of EANS.slice(0, 2)) await S.leitura(db, { operador: 'T', tipo: 'RECEBIMENTO', ean, nome: 'P', lote: 'L1', validade: validade(20), endereco: '1-A-1', qtd: 5 });
  vaiPara(AGORA);
  await S.vincularCodigo(db, { de: EANS[1], para: EANS[0], operador: 'T' });
  assert.deepEqual(doGemeo(await G.reconstruir(db, { data: U.hojeISO() })), await daTabela(db));
  const passado = await G.reconstruir(db, { data: U.hojeISO(new Date(AGORA - DIA)) });
  assert.equal(passado.lotes.reduce((s, l) => s + l.qtd, 0), 10);
  assert.ok(passado.lotes.every(l => l.ean === EANS[0]));
  assert.match(passado.limites.join(' '), /Código de barras juntado/);
  await db.close();
});

test('preço do passado vem do histórico de preços; lote mexido por fora fica de fora', async () => {
  const db = await banco();
  vaiPara(AGORA - 2 * DIA);
  await S.leitura(db, { operador: 'T', tipo: 'RECEBIMENTO', ean: EANS[0], nome: 'P', preco: 10, lote: 'L1', validade: validade(20), endereco: '1-A-1', qtd: 5 });
  await S.leitura(db, { operador: 'T', tipo: 'RECEBIMENTO', ean: EANS[1], nome: 'Q', preco: 3, lote: 'L1', validade: validade(20), endereco: '1-A-1', qtd: 5 });
  vaiPara(AGORA);
  await S.upsertProduto(db, { ean: EANS[0], nome: 'P', preco: 30, operador: 'T' });
  const em = k => G.reconstruir(db, { data: U.hojeISO(new Date(AGORA - k * DIA)) });
  assert.equal((await em(1)).lotes.find(l => l.ean === EANS[0]).preco, 10);
  assert.equal((await em(0)).lotes.find(l => l.ean === EANS[0]).preco, 30);
  await db.run('UPDATE lotes SET qtd=qtd+1 WHERE ean=?', [EANS[1]]);
  const x = await em(1);
  assert.deepEqual(x.lotes.map(l => l.ean), [EANS[0]]);
  assert.match(x.limites.join(' '), /1 lote\(s\) não fecham/);
  await db.close();
});

for (const antiga of [false, true]) test(`importação com "substituir"${antiga ? ' antiga, sem o dia da carga gravado' : ''}: antes da carga não há resposta`, async () => {
  const db = await banco(), ExcelJS = require('exceljs'), X = require('../lib/excel');
  vaiPara(AGORA - 10 * DIA);
  await S.leitura(db, { operador: 'T', tipo: 'RECEBIMENTO', ean: EANS[0], nome: 'P', lote: 'ANTIGO', validade: validade(20), endereco: '1-A-1', qtd: 5 });
  const wb = new ExcelJS.Workbook(), ws = wb.addWorksheet('FIFO');
  ws.addRow(['Código', 'Lote', 'Validade', 'Qtd', 'Endereço', 'Última Atualização']);
  ws.addRow([EANS[1], 'NOVO', validade(40), 7, '2-A-1', new Date(AGORA - 4 * DIA)]);
  vaiPara(AGORA - 2 * DIA);                                  // o dia em que a carga foi feita
  await X.importar(db, Buffer.from(await wb.xlsx.writeBuffer()), { substituir: true });
  if (antiga) await db.run('UPDATE eventos SET recebido_em=NULL');
  vaiPara(AGORA);
  const em = k => G.reconstruir(db, { data: U.hojeISO(new Date(AGORA - k * DIA)) });
  const antes = await em(10);
  assert.equal(antes.reconstruivel, false);
  assert.equal(antes.lotes, null);
  assert.match(antes.motivo, /Não há como saber/);
  assert.match(antes.limites.join(' '), /substituir/);
  // carga antiga não gravava o dia: sobra a data da planilha
  assert.equal(/não grava o dia/.test(antes.limites.join(' ')), antiga);
  assert.ok(!antes.limites.concat((await em(1)).limites).some(l => /chegaram depois/.test(l)));
  assert.equal((await em(3)).reconstruivel, antiga);
  assert.equal((await em(2)).reconstruivel, true);
  assert.deepEqual(doGemeo(await em(0)), await daTabela(db));
  const c = await G.comparar(db, { a: { n: 10 }, b: { n: 20 }, dias: 30 });
  assert.equal(c.dias_simulados, antiga ? 4 : 2);
  assert.equal(c.dias_sem_historico, antiga ? 26 : 28);
  await db.close();
});

test('o dia vira à meia-noite da loja, não em UTC', async () => {
  const db = await banco(), dia = k => U.hojeISO(new Date(AGORA - k * DIA));
  const meiaNoite = Date.parse(dia(1) + 'T03:00:00Z');      // 0h de ontem na loja
  vaiPara(meiaNoite - 30 * 60000);                          // 23h30 de anteontem
  await S.leitura(db, { operador: 'T', tipo: 'RECEBIMENTO', ean: EANS[0], nome: 'P', lote: 'L1', validade: validade(20), endereco: '1-A-1', qtd: 5 });
  vaiPara(meiaNoite + 30 * 60000);                          // 0h30 de ontem
  await S.leitura(db, { operador: 'T', tipo: 'RECEBIMENTO', ean: EANS[0], lote: 'L1', validade: validade(20), endereco: '1-A-1', qtd: 2 });
  vaiPara(AGORA);
  assert.equal((await G.reconstruir(db, { data: dia(2) })).lotes[0].qtd, 5);
  assert.equal((await G.reconstruir(db, { data: dia(1) })).lotes[0].qtd, 7);
  assert.equal((await G.reconstruir(db, { data: dia(3) })).reconstruivel, false);
  await db.close();
});

test('comparar: conta achados, espera o mínimo de 30, não grava nada', async () => {
  const db = await banco(), ids = [];
  vaiPara(AGORA - 60 * DIA);
  for (let i = 0; i < 12; i++) ids.push((await S.leitura(db, { operador: 'T', tipo: 'RECEBIMENTO', ean: EANS[i % 4], nome: 'P', preco: 10, lote: 'L' + i, validade: validade(30 + i), endereco: ENDERECOS[i], qtd: 100 })).lote.id);
  vaiPara(AGORA);
  const vazio = await G.comparar(db, { a: { n: 5 }, b: { n: 12 }, dias: 7 });
  assert.equal(vazio.achados, 0);
  assert.equal(vazio.faltam, 30);
  assert.match(vazio.frase, /Ainda não dá para dizer.*Faltam 30/);
  for (let k = 20; k >= 1; k--) {
    vaiPara(AGORA - k * DIA);
    for (const id of [ids[k % 12], ids[(k + 5) % 12]]) await S.leitura(db, { operador: 'T', tipo: 'CONTAGEM', lote_id: id, qtd: (await db.get('SELECT qtd FROM lotes WHERE id=?', [id])).qtd - 1 });
  }
  vaiPara(AGORA);
  const antes = await tudo(db);
  const r = await G.comparar(db, { a: { n: 5 }, b: { n: 12 }, dias: 30 });
  await G.reconstruir(db, { data: U.hojeISO(new Date(AGORA - 9 * DIA)) });
  assert.deepEqual(await tudo(db), antes);
  assert.equal(r.achados, 40);
  assert.equal(r.faltam, 0);
  assert.equal(r.suficiente, true);
  assert.ok(r.b.achados >= r.a.achados && r.b.visitas > r.a.visitas);
  assert.ok(r.b.achados >= 35, 'com todos os endereços na ronda, quase tudo é visto: ' + r.b.achados);
  assert.match(r.aviso, /só conhece o que alguém viu/);
  assert.match(r.frase, /dos 40 achados/);

  // gancho do V-67: pesos só com escolher de fora, que recebe o estoque do dia e a configuração
  const vistos = [];
  const p = await G.comparar(db, { a: { pesos: { x: 1 } }, b: { pesos: { x: 2 } }, dias: 3, escolher: (e, c) => { vistos.push([e.hoje, c.pesos.x]); return []; } });
  assert.equal(p.a.visitas, 0);
  assert.equal(vistos.length, 6);
  await assert.rejects(G.comparar(db, { a: { pesos: {} }, b: { n: 10 } }), e => e.status === 400);
  await db.close();
});

test('entradas absurdas respondem 400 e a rota é só do administrador', async () => {
  const db = await banco();
  for (const data of [undefined, '', 'ontem', '2026-02-30', '2999-01-01', 20260101, "2026-01-01' OR 1=1--"]) await assert.rejects(G.reconstruir(db, { data }), e => e.status === 400, String(data));
  assert.equal((await G.reconstruir(db, { data: U.hojeISO() })).reconstruivel, false);
  const [metodo, re, opcoes, rota] = G.ROTAS[0];
  assert.equal(metodo, 'GET');
  assert.ok(re.test('/api/ciclo/gemeo'));
  assert.equal(opcoes.admin, true);
  const chama = qs => Promise.resolve().then(() => rota({ db, q: new URLSearchParams(qs) }));
  for (const qs of ['n=4', 'n=61', 'com=0', 'com=abc', 'n=10.5', 'n=', 'n=1e1', 'dias=0', 'dias=91', 'dias=-3', 'dias=99999999']) await assert.rejects(chama(qs), e => e.status === 400, qs);
  const ok = await chama('');
  assert.deepEqual([ok.a.n, ok.b.n, ok.periodo.dias, ok.dias_simulados], [10, 20, 30, 0]);
  assert.match(ok.frase, /não há histórico/);
  await db.close();
});

test('5 mil lotes e 90 dias cabem no limite de 30 s do servidor', async t => {
  const db = await banco(), N = 5000, r = sorte(9);
  const lotes = [], eventos = [], saldo = new Array(N).fill(0);
  const ends = [];
  for (let g = 1; g <= 18; g++) for (const lado of ['A', 'B']) for (let n = 1; n <= 8; n++) ends.push(`${g}-${lado}-${n}`);
  const dado = i => [String(7891000000000 + i % 1500), 'L' + i, validade(r.int(-10, 400)), ends[i % ends.length]];
  const info = Array.from({ length: N }, (_, i) => dado(i));
  const ev = (i, tipo, delta, quando) => {
    eventos.push([new Date(quando).toISOString(), tipo, i + 1, ...info[i], delta, saldo[i], saldo[i] + delta, 'T', 'g' + eventos.length]);
    saldo[i] += delta;
  };
  for (let i = 0; i < N; i++) ev(i, 'RECEBIMENTO', 50, AGORA - 100 * DIA);
  for (let k = 89; k >= 1; k--) for (let j = 0; j < 300; j++) ev(r.int(0, N - 1), j % 2 ? 'CONTAGEM' : 'BAIXA', -r.int(0, 1), AGORA - k * DIA);
  const bloco = async (cab, linhas, n) => { for (let i = 0; i < linhas.length; i += n) { const g = linhas.slice(i, i + n); await db.run(`${cab} VALUES ${g.map(x => `(${x.map(() => '?').join(',')})`).join(',')}`, g.flat()); } };
  for (let i = 0; i < N; i++) lotes.push([i + 1, ...info[i], saldo[i], new Date(AGORA).toISOString()]);
  await bloco('INSERT INTO lotes(id,ean,lote,validade,endereco,qtd,atualizado_em)', lotes, 500);
  await bloco('INSERT INTO produtos(ean,ean_key,nome,preco)', Array.from({ length: 1500 }, (_, i) => [String(7891000000000 + i), String(7891000000000 + i), 'Ração ' + i, 12.5]), 500);
  await bloco('INSERT INTO eventos(ts,tipo,lote_id,ean,lote,validade,endereco,delta,qtd_antes,qtd_depois,operador,grupo)', eventos, 500);
  const agora = process.hrtime.bigint, ms = d => Number(agora() - d) / 1e6;
  let ini = agora();
  const rec = await G.reconstruir(db, { data: U.hojeISO(new Date(AGORA - 45 * DIA)) });
  const t1 = ms(ini);
  ini = agora();
  const c = await G.comparar(db, { a: { n: 10 }, b: { n: 20 }, dias: 90 });
  const t2 = ms(ini);
  t.diagnostic(`${eventos.length} eventos; reconstruir ${t1.toFixed(0)} ms; comparar 90 dias ${t2.toFixed(0)} ms; ${c.achados} achados`);
  assert.equal(rec.lotes.length, saldo.filter(q => q > 0).length);
  assert.equal(c.dias_simulados, 90);
  assert.ok(t1 < 10000 && t2 < 25000, `${t1} ${t2}`);
  await db.close();
});
