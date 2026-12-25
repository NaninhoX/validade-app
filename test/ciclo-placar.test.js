'use strict';
// V-68 Placar da Ronda: contas à mão, mínimo de 100, piora, acaso, sorteados, troca de regra, fuso e nada gravado.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), http = require('node:http'), vm = require('node:vm');
process.env.PGLITE_DIR = 'memory://';
for (const v of ['DATABASE_URL', 'POSTGRES_URL', 'VERCEL', 'STOCKFLOW_LOJA', 'SESSION_SECRET', 'ADMIN_INICIAL', 'ANTHROPIC_API_KEY', 'APP_TZ']) delete process.env[v];
process.env.REQUIRE_LOGIN = '1';
const U = require('../lib/util');
const C = require('../lib/ciclo');
const P = require('../lib/ciclo/placar');
const D = require('../lib/ciclo/diario');
const A = require('../lib/auth');
const { obter } = require('../lib/db');
const { handler } = require('../lib/app');

// Sem o Diário nesta cópia: as tabelas do contrato e uma leitura simples delas no lugar dele.
const CONTRATO = [
  'CREATE TABLE IF NOT EXISTS ciclo_rondas (id TEXT PRIMARY KEY, client_id TEXT UNIQUE, regra_versao INT, iniciada_em TEXT, encerrada_em TEXT, operador TEXT, pedido TEXT)',
  'CREATE TABLE IF NOT EXISTS ciclo_previsoes (ronda_id TEXT, endereco TEXT, posicao INT, nota DOUBLE PRECISION, chance DOUBLE PRECISION, sorteado INT, prob_sorteio DOUBLE PRECISION, PRIMARY KEY (ronda_id, endereco))',
  'CREATE TABLE IF NOT EXISTS ciclo_achados (ronda_id TEXT, endereco TEXT, visitado_em TEXT, achado INT, tipos TEXT, sabido INT, PRIMARY KEY (ronda_id, endereco))',
];
const porConta = !D.resultados;
if (porConta) {
  D.JANELA = 3;
  D.resultados = (db, { dias }) => db.all(`SELECT r.id AS ronda_id, r.iniciada_em, r.regra_versao, p.endereco, p.sorteado, a.achado, a.sabido
    FROM ciclo_rondas r JOIN ciclo_previsoes p ON p.ronda_id = r.id JOIN ciclo_achados a ON a.ronda_id = p.ronda_id AND a.endereco = p.endereco
    WHERE r.iniciada_em >= ?`, [new Date(Date.now() - dias * 864e5).toISOString()]);
}

let db;
test.before(async () => { db = await obter(); if (porConta) for (const s of CONTRATO) await db.run(s); });
test.after(async () => db.close());

const limpa = async () => { for (const t of ['ciclo_achados', 'ciclo_previsoes', 'ciclo_rondas']) await db.run('DELETE FROM ' + t); };
const dia = atras => new Date(Date.parse(U.hojeISO() + 'T12:00:00Z') - atras * 864e5).toISOString().slice(0, 10);
const insere = async (tabela, colunas, linhas) => {
  for (let i = 0; i < linhas.length; i += 500) {
    const p = linhas.slice(i, i + 500);
    await db.run(`INSERT INTO ${tabela}(${colunas}) VALUES ${p.map(l => `(${l.map(() => '?').join(',')})`).join(',')}`, p.flat());
  }
};
// grupos: [quantos, 'achou' | 'sabido' | 'nada' | 'fora', sorteado]. Uma ronda já fechada.
let seq = 0;
async function ronda(atras, grupos, { versao = 1, em } = {}) {
  const id = 'r' + ++seq, inicio = em || dia(atras) + 'T15:00:00.000Z';
  await insere('ciclo_rondas', 'id,client_id,regra_versao,iniciada_em,encerrada_em,operador,pedido', [[id, 'c' + seq, versao, inicio, inicio, 'MARIA SEGREDO', '{"aparelho":"CELULAR-7"}']]);
  const prev = [], ach = [];
  for (const [q, tipo, sorteado = 0] of grupos) for (let i = 0; i < q; i++) {
    const end = `1-A-${prev.length + 1}`;
    prev.push([id, end, prev.length + 1, 10, null, sorteado, sorteado ? 0.1 : 0]);
    if (tipo !== 'fora') ach.push([id, end, inicio, tipo === 'achou' ? 1 : 0, '[]', tipo === 'sabido' ? 1 : 0]);
  }
  await insere('ciclo_previsoes', 'ronda_id,endereco,posicao,nota,chance,sorteado,prob_sorteio', prev);
  await insere('ciclo_achados', 'ronda_id,endereco,visitado_em,achado,tipos,sabido', ach);
}
// Os mesmos grupos repartidos por igual em `n` rondas (a comparação exige 12 de cada lado).
async function varias(atras, grupos, n = 12, opcoes) {
  const itens = grupos.flatMap(([q, tipo, sorteado = 0]) => Array.from({ length: q }, () => [1, tipo, sorteado]));
  for (let i = 0; i < n; i++) await ronda(atras, itens.filter((_, k) => k % n === i), opcoes);
}
const visitas = (achou, total, sorteado = 0) => [[achou, 'achou', sorteado], [total - achou, 'nada', sorteado]];

function tela(dado) {
  let secao;
  const ctx = { esc: s => String(s ?? '').replace(/</g, '&lt;'), int: n => (n ?? 0).toLocaleString('pt-BR'), Aprender: { secao: s => { secao = s; } }, api: async () => dado };
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../public/ciclo/placar.js'), 'utf8'), ctx);
  return secao;
}
const html = async () => tela(await P.placar(db)).html();

test('contas à mão: 60 descobertas em 100, sabido à parte, sem visita fora da conta', async () => {
  await limpa();
  await ronda(5, [[60, 'achou'], [15, 'sabido'], [25, 'nada'], [7, 'fora'], [2, 'fora', 1]]);
  const r = await P.placar(db);
  assert.deepEqual(r.total, { visitas: 100, faltam: 0, descobriu: 60, so_sabido: 15, nada: 25 });
  assert.deepEqual(r.sem_visita, { regra: 7, sorteio: 2 });
  assert.equal(r.evolucao.leitura, 'sem_base');
  assert.equal(r.comparacao.leitura, 'sem_base');
  const h = await html();
  assert.match(h, /De cada 10 endereços que o app indicou, 6 tinham algo que só a visita descobriu\./);
  assert.match(h, /em 15 só havia o que o app já mostrava \(vencido na lista ou item para etiquetar\)[\s\S]*Em 25 não havia nada/);
  assert.match(h, /7 endereços da regra e 2 sorteados/);
  assert.match(h, /Faltam visitas: 100 no período anterior/);
});

test('99 não diz taxa nenhuma; a centésima diz', async () => {
  await limpa();
  await ronda(5, visitas(60, 99));
  const r = await P.placar(db);
  assert.deepEqual(r.total, { visitas: 99, faltam: 1, descobriu: null, so_sabido: null, nada: null });
  const h = await html();
  assert.match(h, /Ainda não dá para dizer\.[\s\S]*99 endereços indicados e visitados\. Falta 1 visita para chegar a 100/);
  assert.doesNotMatch(h, /%|De cada 10|em cada 100|60/);
  await ronda(6, [[1, 'nada']]);
  assert.equal((await P.placar(db)).total.descobriu, 60);
});

test('tudo já sabido e nada descoberto não vira elogio', async () => {
  await limpa();
  await ronda(5, [[120, 'sabido']]);
  assert.deepEqual((await P.placar(db)).total, { visitas: 120, faltam: 0, descobriu: 0, so_sabido: 120, nada: 0 });
  assert.match(await html(), /De cada 10 endereços que o app indicou, nenhum tinha algo que só a visita descobriu/);
});

test('arredondamento não inventa todos nem nenhum', async () => {
  for (const [achou, texto] of [[1, /menos de 1 tinha/], [199, /mais de 9 tinham/], [200, /, 10 tinham/]]) {
    await limpa();
    await ronda(5, visitas(achou, 200));
    assert.match(await html(), texto);
  }
});

test('evolução: piora e melhora com a mesma clareza; diferença pequena é dita como acaso', async () => {
  // 100 de cada lado em 12 rondas: o limite é 2,19. 60 contra 44: z = 2,26; contra 45: z = 2,12, ainda acaso.
  for (const [antes, agora, leitura, texto] of [
    [60, 44, 'menor', /Piorou: de 60 para 44 em cada 100/], [44, 60, 'maior', /Melhorou: de 44 para 60 em cada 100/],
    [60, 47, 'acaso', /Caiu de 60 para 47 em cada 100 visitas, mas pode ser acaso\. Não dá para dizer que piorou/],
    [47, 60, 'acaso', /Subiu de 47 para 60[\s\S]*Não dá para dizer que melhorou/], [50, 50, 'acaso', /Ficou igual: 50/], [0, 0, 'acaso', /Ficou igual: 0/]]) {
    await limpa();
    await varias(35, visitas(antes, 100));
    await varias(5, visitas(agora, 100));
    const r = await P.placar(db);
    assert.equal(r.evolucao.leitura, leitura, `${antes} -> ${agora}`);
    assert.deepEqual([r.evolucao.antes.descobriu, r.total.descobriu], [antes, agora]);
    const h = await html();
    assert.match(h, texto);
    assert.match(h, /aria-label="Em cada 100 visitas/);
  }
});

test('regra contra sorteio: só nas rondas com sorteio, e só com 100 de cada lado', async () => {
  await limpa();
  await ronda(5, visitas(90, 300));                                     // sem sorteio: conta no placar, não na comparação
  await varias(6, [...visitas(60, 100), ...visitas(30, 99, 1)]);
  let r = await P.placar(db);
  assert.deepEqual([r.comparacao.regra.visitas, r.comparacao.sorteio.faltam, r.comparacao.leitura], [100, 1, 'sem_base']);
  assert.equal(r.total.visitas, 400);
  assert.match(await html(), /sorteados visitados: 99 de 100, falta 1\.[\s\S]*nas mesmas rondas: 100, já basta/);
  await ronda(7, [[1, 'nada', 1]]);
  r = await P.placar(db);
  assert.deepEqual([r.comparacao.regra.descobriu, r.comparacao.sorteio.descobriu, r.comparacao.leitura], [60, 30, 'maior']);
  assert.match(await html(), /A regra achou mais que o sorteio[\s\S]*60 em cada 100 \(100 visitas\)[\s\S]*30 em cada 100 \(100 visitas\)/);
  for (const [regra, sorte, leitura, texto] of [[30, 60, 'menor', /pior que a sorte/], [50, 45, 'acaso', /pode ser acaso\. Não dá para dizer que a regra escolhe melhor/]]) {
    await limpa();
    await varias(5, [...visitas(regra, 100), ...visitas(sorte, 100, 1)]);
    assert.equal((await P.placar(db)).comparacao.leitura, leitura);
    assert.match(await html(), texto);
  }
});

test('endereços da mesma ronda se parecem: a diferença que vinha de poucas rondas não vira piora', async () => {
  await limpa();
  // 120/200 contra 90/200 (z = 3,0 endereço a endereço), mas as rondas vão do quase nada ao quase tudo.
  for (const [atras, achados] of [[35, [20, 20, 18, 18, 16, 12, 8, 4, 2, 2, 0, 0]], [5, [20, 18, 16, 12, 10, 6, 4, 2, 2, 0, 0, 0]]]) {
    for (const a of achados) await ronda(atras, visitas(a, 20));
  }
  const r = await P.placar(db);
  assert.deepEqual([r.evolucao.antes.descobriu, r.total.descobriu, r.evolucao.leitura], [120, 90, 'acaso']);
  assert.match(await html(), /pode ser acaso/);
});

test('com menos de 12 rondas de um lado ainda não dá para dizer', async () => {
  await limpa();
  await varias(35, visitas(90, 200));
  await varias(5, visitas(20, 200), 11);
  let r = await P.placar(db);
  assert.deepEqual([r.evolucao.leitura, r.evolucao.faltam_rondas], ['sem_base', { agora: 1, antes: 0 }]);
  assert.match(await html(), /Ainda não dá para comparar[^<]*Faltam rondas com visita: 1 no período de agora\./);
  await ronda(5, [[1, 'nada']]);
  assert.equal((await P.placar(db)).evolucao.leitura, 'menor');
  await limpa();
  await varias(5, [...visitas(60, 100), ...visitas(30, 100, 1)], 11);
  r = await P.placar(db);
  assert.deepEqual([r.comparacao.leitura, r.comparacao.faltam_rondas], ['sem_base', { regra: 1, sorteio: 1 }]);
  assert.match(await html(), /Rondas com sorteado visitado: faltam 1\./);
});

test('só sorteados não vira placar da regra; sem sorteado diz o que ligar', async () => {
  await limpa();
  await ronda(5, visitas(80, 150, 1));
  let r = await P.placar(db);
  assert.deepEqual([r.total.visitas, r.total.faltam, r.comparacao.sorteio.visitas, r.comparacao.leitura], [0, 100, 150, 'sem_base']);
  assert.doesNotMatch(await html(), /De cada 10/);
  await limpa();
  await ronda(5, visitas(50, 150));
  r = await P.placar(db);
  assert.deepEqual([r.comparacao.sorteio.visitas, r.comparacao.sorteio.faltam, r.comparacao.regra.visitas], [0, 100, 0]);
  assert.match(await html(), /Sem o “Endereço surpresa na ronda” ligado, não há sorteados/);
});

test('o dia é o da loja: a virada separa os períodos', async () => {
  await limpa();
  const de = dia(27);
  await ronda(0, [[1, 'nada']], { em: de + 'T02:59:59.000Z' });         // ainda é a véspera na loja: período anterior
  await ronda(0, [[2, 'nada']], { em: de + 'T03:00:00.000Z' });
  await ronda(55, [[4, 'nada']]);
  await ronda(56, [[8, 'nada']]);                                       // antes dos dois períodos
  await ronda(0, [[16, 'nada']]);
  const r = await P.placar(db);
  assert.equal(r.de, de);
  assert.deepEqual([r.total.visitas, r.evolucao.antes.visitas], [18, 5]);
});

test('troca de regra vira marco; a primeira regra não', async () => {
  await limpa();
  await ronda(40, [[1, 'nada']]);
  assert.deepEqual((await P.placar(db)).marcos, []);
  await ronda(10, [[1, 'nada']], { versao: 2 });
  await ronda(8, [[1, 'nada']], { versao: 1 });
  await ronda(3, [[1, 'nada']], { versao: 2 });
  assert.deepEqual((await P.placar(db)).marcos, [{ versao: 2, dia: dia(10) }]);
  assert.match(await html(), new RegExp(`A regra da ronda mudou em ${dia(10).split('-').reverse().join('/')}\\. Os números deste período juntam antes e depois`));
  assert.deepEqual((await P.placar(db, { dias: 7 })).marcos, [{ versao: 2, dia: dia(10) }]);   // no período anterior
  assert.match(tela(await P.placar(db, { dias: 7 })).titulo, /acertando/);
});

test('Diário ausente, desligado ou vazio', async t => {
  await limpa();
  assert.match(await html(), /Nenhuma visita registrada neste período[\s\S]*3 dias depois/);
  await ronda(5, visitas(60, 100));
  await C.mudaChaves(db, { diario: false });
  t.after(() => C.mudaChaves(db, { diario: true }));
  const r = await P.placar(db);
  assert.deepEqual([r.registrando, r.total.descobriu], [false, 60]);      // desligar não apaga o que já foi registrado
  assert.match(await html(), /desligado[\s\S]*6 tinham algo/);
  const de = D.resultados;
  t.after(() => { D.resultados = de; });
  delete D.resultados;
  const a = await P.placar(db);
  assert.deepEqual([a.disponivel, a.total.visitas, a.total.faltam], [false, 0, 100]);
  assert.match(await html(), /ainda não está disponível/);
  D.resultados = async () => { throw new Error('caiu'); };
  await assert.rejects(P.placar(db), /caiu/);                             // erro não se disfarça de vazio
});

test('período de 7 a 365 dias', async () => {
  for (const dias of [6, 366, 0, -30, 'abc', '7.5', ' 30', 1e9, '28; DROP']) await assert.rejects(P.placar(db, { dias }), e => e.status === 400, String(dias));
  assert.equal((await P.placar(db, { dias: '' })).dias, 28);
  for (const dias of [7, '365']) assert.equal((await P.placar(db, { dias })).dias, +dias);
});

test('rota só para administrador, sem nome, operador nem aparelho, e nada é gravado', async t => {
  await limpa();
  await ronda(5, [...visitas(60, 100), ...visitas(3, 5, 1), [2, 'fora']]);
  const server = http.createServer((q, s) => handler(q, s, {}));
  await new Promise(ok => server.listen(0, '127.0.0.1', ok));
  t.after(() => server.close());
  const base = 'http://127.0.0.1:' + server.address().port;
  const entrar = async (nome, papel) => {
    await A.salvarUsuario(db, { nome, pin: '246810', papel, ativo: true });
    const r = await fetch(base + '/api/login', { method: 'POST', headers: { 'X-Requested-With': 'validade' }, body: JSON.stringify({ nome, pin: '246810' }) });
    const cookie = r.headers.get('set-cookie').split(';')[0];
    return q => fetch(base + '/api/ciclo/placar' + q, { headers: { cookie } });
  };
  const gerente = await entrar('GERENTE', 'admin'), balcao = await entrar('BALCAO', 'operador');
  const tudo = async () => {
    const o = {};
    for (const { n } of await db.all("SELECT table_name AS n FROM information_schema.tables WHERE table_schema='public' ORDER BY 1")) o[n] = (await db.all(`SELECT * FROM ${n}`)).map(r => JSON.stringify(r)).sort();
    return o;
  };
  const antes = await tudo();
  assert.equal((await balcao('')).status, 403);
  assert.equal((await fetch(base + '/api/ciclo/placar')).status, 401);
  assert.equal((await gerente('?dias=5')).status, 400);
  const r = await gerente('?dias=91'), texto = await r.text();
  assert.equal(r.status, 200);
  assert.equal(JSON.parse(texto).total.descobriu, 60);
  assert.doesNotMatch(texto, /MARIA|SEGREDO|GERENTE|BALCAO|CELULAR|operador|aparelho/i);
  assert.deepEqual(await tudo(), antes);
});

test('90 dias com 60 endereços por dia', async t => {
  await limpa();
  for (let i = 0; i < 180; i++) await ronda(i, [[20, 'achou'], [10, 'sabido'], [22, 'nada'], [2, 'achou', 1], [3, 'nada', 1], [3, 'fora']]);
  const t0 = performance.now();
  const r = await P.placar(db, { dias: 90 });
  const ms = performance.now() - t0;
  t.diagnostic(`90 dias + 90 anteriores, 10.800 previsões: ${ms.toFixed(0)} ms`);
  assert.deepEqual([r.total.visitas, r.evolucao.antes.visitas, r.comparacao.sorteio.visitas, r.sem_visita.regra], [4680, 4680, 450, 270]);
  assert.ok(ms < 5000, ms + ' ms');
});

test('de ponta a ponta com o Diário: etiqueta é sabido, diferença na contagem é descoberta', { skip: porConta && 'sem o Diário nesta cópia' }, async t => {
  await limpa();
  const S = require('../lib/service');
  const Real = Date;
  const cinco = Real.parse(dia(5) + 'T15:00:00Z');
  global.Date = class extends Real { constructor(...a) { super(...(a.length ? a : [cinco])); } };
  t.after(() => { global.Date = Real; });
  const enderecos = ['1-A-1', '1-A-2', '1-A-3', '1-A-4'];
  for (const [i, endereco] of enderecos.entries()) {
    await S.leitura(db, { operador: 'T', tipo: 'RECEBIMENTO', ean: String(7890000000100 + i), nome: 'Ração ' + i, preco: 10, lote: 'L' + i,
      validade: new Date(cinco + 200 * 864e5).toISOString().slice(0, 10), endereco, qtd: 10 });
  }
  await D.iniciar(db, { client_id: 'ponta-a-ponta', operador: 'ANA', n: 5, setores: [] });
  const lote = end => db.get('SELECT * FROM lotes WHERE endereco = ? AND qtd > 0', [end]);
  await S.leitura(db, { operador: 'ANA', tipo: 'ETIQUETA', lote_id: (await lote('1-A-1')).id, desconto: 50 });
  for (const [end, delta] of [['1-A-2', -2], ['1-A-3', 0]]) {
    const l = await lote(end);
    await S.leitura(db, { operador: 'ANA', tipo: 'CONTAGEM', lote_id: l.id, qtd: l.qtd + delta, motivo: delta ? 'Ronda: corrigido' : 'Ronda: confere' });
  }
  global.Date = Real;
  await P.placar(db);
  const gravado = await db.all('SELECT endereco, achado, sabido FROM ciclo_achados ORDER BY endereco');
  assert.deepEqual(gravado.map(x => [x.endereco, x.achado, x.sabido]), [['1-A-1', 0, 1], ['1-A-2', 1, 0], ['1-A-3', 0, 0]]);
  const r = await P.placar(db);
  assert.deepEqual([r.total.visitas, r.total.faltam, r.sem_visita.regra], [3, 97, 1]);
});
