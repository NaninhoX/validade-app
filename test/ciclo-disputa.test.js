'use strict';
// V-67 Regra Desafiante: a regra 1 igual à de hoje, trava dos vencidos, sorteio por ronda, veredito por conglomerado,
// abrir, encerrar, aprovar e voltar, e nada mexido fora das próprias tabelas.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
process.env.PGLITE_DIR = 'memory://';
for (const v of ['DATABASE_URL', 'POSTGRES_URL', 'VERCEL', 'STOCKFLOW_LOJA', 'SESSION_SECRET', 'ADMIN_INICIAL', 'REQUIRE_LOGIN', 'ANTHROPIC_API_KEY', 'APP_TZ']) delete process.env[v];
const { obter } = require('../lib/db');
const S = require('../lib/service');
const U = require('../lib/util');
const C = require('../lib/ciclo');
const D = require('../lib/ciclo/disputa');
const Diario = require('../lib/ciclo/diario');
const Memoria = require('../lib/ciclo/memoria');
const Gemeo = require('../lib/ciclo/gemeo');

test.after(async () => (await obter()).close());

// Enquanto o Diário (V-65) não está junto, um substituto lê as tabelas do contrato. Com o Diário real, vale o real.
const temDiario = typeof Diario.resultados === 'function';
let portaoFalso = { semanas: [], pronto: true, falta: 0 };
if (!temDiario) {
  Object.assign(Diario, {
    portaoG0: async () => portaoFalso,
    resultados: async (db, { dias = 90, regra_versao, sorteado } = {}) => {
      const todas = await db.all(`SELECT r.id AS ronda_id, r.iniciada_em, r.regra_versao, p.endereco, p.sorteado, a.achado, a.sabido FROM ciclo_rondas r
        JOIN ciclo_previsoes p ON p.ronda_id = r.id JOIN ciclo_achados a ON a.ronda_id = p.ronda_id AND a.endereco = p.endereco
        WHERE r.encerrada_em IS NOT NULL AND r.iniciada_em >= ? ORDER BY r.iniciada_em`, [new Date(Date.now() - dias * 864e5).toISOString()]);
      return todas.filter(l => (regra_versao === undefined || l.regra_versao === regra_versao) && (sorteado === undefined || l.sorteado === (sorteado ? 1 : 0)));
    },
  });
}
async function tabelasDoDiario(db) {
  await db.run(`CREATE TABLE IF NOT EXISTS ciclo_rondas (id TEXT PRIMARY KEY, client_id TEXT NOT NULL UNIQUE, regra_versao INTEGER NOT NULL,
    iniciada_em TEXT NOT NULL, encerrada_em TEXT, operador TEXT, pedido TEXT)`);
  await db.run(`CREATE TABLE IF NOT EXISTS ciclo_previsoes (ronda_id TEXT NOT NULL, endereco TEXT NOT NULL, posicao INTEGER NOT NULL, nota DOUBLE PRECISION,
    chance DOUBLE PRECISION, sorteado INTEGER NOT NULL DEFAULT 0, prob_sorteio DOUBLE PRECISION, PRIMARY KEY (ronda_id, endereco))`);
  await db.run(`CREATE TABLE IF NOT EXISTS ciclo_achados (ronda_id TEXT NOT NULL, endereco TEXT NOT NULL, visitado_em TEXT NOT NULL, achado INTEGER NOT NULL,
    tipos TEXT NOT NULL, sabido INTEGER NOT NULL, PRIMARY KEY (ronda_id, endereco))`);
}

// sorteio de números repetível
function acaso(semente) {
  let a = semente >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const inteiro = (r, a, b) => a + Math.floor(r() * (b - a + 1));
const um = (r, lista) => lista[Math.floor(r() * lista.length)];
const dia = n => U.hojeISO(new Date(Date.now() + n * 864e5));
const iso = n => new Date(Date.now() + n * 864e5).toISOString();

async function banco() {
  const db = await obter();
  await tabelasDoDiario(db);
  return db;
}
async function zera(chaves = { disputa: true, diario: true }) {
  const db = await banco();
  for (const t of ['ciclo_disputa_sorteios', 'ciclo_disputas', 'ciclo_regras', 'ciclo_memoria', 'ciclo_achados', 'ciclo_previsoes', 'ciclo_rondas',
    'eventos', 'lotes', 'produtos', 'conferencias']) await db.run('DELETE FROM ' + t);
  await C.mudaChaves(db, chaves);
  portaoFalso = { semanas: [], pronto: true, falta: 0 };
  return db;
}
async function insere(db, tabela, colunas, linhas) {
  for (let i = 0; i < linhas.length; i += 100) {
    const parte = linhas.slice(i, i + 100);
    await db.run(`INSERT INTO ${tabela}(${colunas}) VALUES ${parte.map(l => `(${l.map(() => '?').join(',')})`).join(',')}`, parte.flat());
  }
}

let seq = 0;
// uma ronda já fechada no Diário, com a regra que o sorteio der
async function ronda(db, { client_id = 'cli-' + ++seq, quando = 0, taxa = 0.4, n = 10, r = acaso(seq), sorteados = 0, sabidos = 0, aberta = false, versao, exato = false } = {}) {
  const regra = versao === undefined ? await D.regraDaRonda(db, client_id) : { versao };
  const id = 'r-' + client_id, ts = iso(quando);
  const lado = regra.versao >= 1000000 ? 'testada' : 'atual';
  const p = typeof taxa === 'function' ? taxa(lado) : taxa;
  await db.run('INSERT INTO ciclo_rondas(id,client_id,regra_versao,iniciada_em,encerrada_em,operador) VALUES(?,?,?,?,?,?)',
    [id, client_id, regra.versao, ts, aberta ? null : ts, 'ANA']);
  const ends = Array.from({ length: n + sorteados + sabidos }, (_, i) => `${1 + (i % 9)}-A-${1 + Math.floor(i / 9)}`);
  await insere(db, 'ciclo_previsoes', 'ronda_id,endereco,posicao,nota,sorteado', ends.map((e, i) => [id, e, i + 1, 1, i >= n && i < n + sorteados ? 1 : 0]));
  if (!aberta) await insere(db, 'ciclo_achados', 'ronda_id,endereco,visitado_em,achado,tipos,sabido',
    ends.map((e, i) => [id, e, ts, i >= n + sorteados ? 0 : i >= n ? 1 : (exato ? i < p * n : r() < p) ? 1 : 0, '[]', i >= n + sorteados ? 1 : 0]));
  return lado;
}
// histórico que abre o portão: 4 semanas passadas, 8 rondas em cada, 10 endereços
async function historico(db, taxa = 0.4) {
  const r = acaso(7);
  const segunda = -((new Date(dia(0) + 'T12:00:00Z').getUTCDay() + 6) % 7);
  for (let s = 1; s <= 4; s++) for (let i = 0; i < 8; i++) await ronda(db, { quando: segunda - 7 * s + (i % 5), taxa, r, versao: 1 });
}
let pedidos = 0;
const abre = async (db, extra = {}) => D.abrir(db, { client_id: 'abre-' + ++pedidos, por: 'CHEFE', campo: 'nunca_contado', valor: 6, ...extra });
const linhaDe = (db, id) => db.get('SELECT origem,campo,valor_atual,valor_testado,criterio,minimo,prazo,criada_em,por,regra_versao,pesos,encerrada_em,desfecho,resultado FROM ciclo_disputas WHERE id=?', [id]);
async function noFuturo(dias, fn) {
  const R = global.Date;
  global.Date = class extends R { constructor(...a) { super(...(a.length ? a : [R.now() + dias * 864e5])); } static now() { return R.now() + dias * 864e5; } };
  try { return await fn(); } finally { global.Date = R; }
}
// rondas do teste até os dois lados completarem o combinado
// exato: toda ronda com a mesma quantidade de achados. O lado é sorteado; sem isso, empate viraria vitória por acaso em uns 4% das vezes
async function completa(db, taxa, { n = 20, exato = false } = {}) {
  const r = acaso(99), conta = { atual: 0, testada: 0 };
  const d = await db.get('SELECT minimo FROM ciclo_disputas WHERE encerrada_em IS NULL');
  while (conta.atual < d.minimo + 2 * n || conta.testada < d.minimo + 2 * n) conta[await ronda(db, { taxa, r, n, exato })] += n;
}

// ---------- a regra 1 é a regra de hoje ----------
async function estoqueSorteado(db, r, caso) {
  await db.run('DELETE FROM eventos'); await db.run('DELETE FROM lotes'); await db.run('DELETE FROM produtos');
  const ruas = ['A', 'B'], quantos = inteiro(r, 1, 80);
  const enderecos = Array.from({ length: quantos }, () => um(r, [
    () => `${inteiro(r, 1, 18)}-${um(r, ruas)}-${inteiro(r, 1, 4)}`, () => `${inteiro(r, 1, 8)}-${um(r, ['F', 'C'])}`,
    () => `${um(r, [9, 10])}-${um(r, ['PE', 'PD'])}`, () => `19-P${inteiro(r, 1, 5)}`, () => um(r, ['CORREDOR', '99-Z', '3-X-1', '7', '']),
  ])());
  const lotes = [], produtos = [];
  let id = 0;
  for (const e of enderecos) {
    for (let k = inteiro(r, 1, 3); k > 0; k--) {
      const ean = '9' + String(++id).padStart(12, '0');
      produtos.push([ean, ean, 'P' + id, r() < 0.15 ? null : um(r, [5, 10, 25.9, 80])]);
      lotes.push([ean, 'L' + id, dia(um(r, [-30, -1, 0, 3, 20, 45, 61, 80, 100, 119, 120, 121, 150, 200, 400])), e, inteiro(r, 1, 12),
        r() < 0.15 ? um(r, ['20%', '30%']) : null, r() < 0.1 ? 1 : 0, iso(-1)]);
    }
  }
  await insere(db, 'produtos', 'ean,ean_key,nome,preco', produtos);
  await insere(db, 'lotes', 'ean,lote,validade,endereco,qtd,acao,validade_confirmar,atualizado_em', lotes);
  // metade dos casos: quase tudo nunca contado; endereços com o mesmo valor testam o desempate
  const contados = [...new Set(enderecos)].filter(e => e && r() < (caso % 3 === 0 ? 0.1 : 0.7));
  if (contados.length) await insere(db, 'eventos', 'ts,tipo,ean,endereco,delta,qtd_antes,qtd_depois,operador',
    contados.map(e => [iso(-um(r, [0, 1, 2, 15, 40, 89, 90, 91, 119, 130, 300])), 'CONTAGEM', '9000000000001', e, 0, 0, 0, 'ANA']));
}

test('com os pesos originais, a escolha e a ordem são idênticas às de S.ronda em 300 estoques sorteados', async () => {
  const db = await zera(), r = acaso(2026);
  let comparados = 0, cortados = 0, comSetor = 0;
  for (let caso = 0; caso < 300; caso++) {
    await estoqueSorteado(db, r, caso);
    const n = caso % 2 ? inteiro(r, 5, 60) : inteiro(r, 5, 20);
    const setores = caso % 4 === 0 ? [`${inteiro(r, 1, 18)}-A`, `${inteiro(r, 1, 18)}-B`, `${inteiro(r, 1, 8)}-F`] : null;
    const esperado = await S.ronda(db, { n, setores });
    const todos = await S.lotesAtivos(db);
    const meus = setores && new Set(setores);
    const lotes = meus ? todos.filter(l => {
      if (!l.endereco) return false;
      const p = U.parseEndereco(l.endereco);
      return p.lado ? meus.has(`${p.gondola}-${p.lado}`) : [...meus].some(k => k.startsWith(`${p.gondola}-`));
    }) : todos;
    const contagens = new Map((await db.all("SELECT endereco, MAX(ts) AS ts FROM eventos WHERE tipo='CONTAGEM' GROUP BY endereco")).map(x => [x.endereco, x.ts]));
    const escolhidos = D.escolher({ hoje: esperado.hoje, lotes, contagens }, { n, pesos: D.PESOS_V1 });
    assert.deepEqual(escolhidos, esperado.enderecos.map(e => e.endereco), `caso ${caso}, n=${n}`);
    // S.precoMediano usa a lista inteira, como S.ronda; a nota de cada endereço também tem de ser a mesma
    const pm = S.precoMediano(todos);
    for (const e of esperado.enderecos) {
      const exp = todos.filter(l => l.endereco === e.endereco).reduce((s, l) => s + D.exposicao(l, pm), 0);
      assert.equal(D.nota({ ...e, exposicao: exp }, D.PESOS_V1), e.score, `nota no caso ${caso} em ${e.endereco}`);
    }
    if (!meus) comparados++; else comSetor++;
    if (esperado.candidatos > n) cortados++;
  }
  assert.equal(comparados + comSetor, 300);
  assert.ok(cortados > 100, 'o corte por n precisa ser exercitado: ' + cortados);
});

test('exposição com os pesos originais é igual a S.exposicaoLote', () => {
  const r = acaso(5);
  for (let i = 0; i < 3000; i++) {
    const l = { valor: r() < 0.2 ? null : r() * 500, qtd: inteiro(r, 1, 40), a_confirmar: r() < 0.3, dias: inteiro(r, -40, 300), desconto: um(r, [0, 20, 30, 50]), etiquetado: r() < 0.3 };
    const pm = r() * 30;
    assert.equal(D.exposicao(l, pm), S.exposicaoLote(l, pm));
  }
});

// ---------- trava dos vencidos ----------
test('com qualquer peso permitido, endereço com vencido que a regra original mandaria continua na ronda', () => {
  const r = acaso(11);
  const campos = Object.entries(D.CAMPOS);
  let protegidos = 0, mudou = 0;
  for (let caso = 0; caso < 2000; caso++) {
    const pesos = Object.fromEntries(campos.map(([k, c]) => [k, um(r, [c.min, c.max, D.PESOS_V1[k]])]));
    const lotes = [], contagens = new Map(), hoje = dia(0);
    for (let e = inteiro(r, 6, 40); e > 0; e--) {
      const endereco = um(r, [`${e}-A-1`, `${e}-B-2`, `X${e}`]);
      for (let k = inteiro(r, 1, 3); k > 0; k--) {
        const dias = um(r, [-5, 0, 10, 70, 130, 300]);
        lotes.push({ endereco, dias, valor: um(r, [0.5, 3, 40, 900, null]), qtd: inteiro(r, 1, 9), desconto: um(r, [0, 30]), etiquetado: r() < 0.3, a_confirmar: r() < 0.2 });
      }
      if (r() < 0.6) contagens.set(endereco, iso(-inteiro(r, 0, 200)));
    }
    const n = inteiro(r, 5, 20), estoque = { hoje, lotes, contagens };
    const antes = D.escolher(estoque, { n }), depois = D.escolher(estoque, { n, pesos });
    assert.equal(depois.length, antes.length);
    assert.equal(new Set(depois).size, depois.length);
    for (const end of antes) {
      if (!lotes.some(l => l.endereco === end && l.dias <= 0)) continue;
      protegidos++;
      assert.ok(depois.includes(end), `caso ${caso}: ${end} saiu`);
    }
    if (depois.join() !== antes.join()) mudou++;
  }
  assert.ok(protegidos > 2000 && mudou > 200, `${protegidos} / ${mudou}`);
});

test('limites: nada fora deles é aceito e o peso do vencido não é campo de teste', () => {
  assert.ok(!('fracao_vencido' in D.CAMPOS));
  for (const [k, c] of Object.entries(D.CAMPOS)) {
    assert.ok(c.min <= D.PESOS_V1[k] && D.PESOS_V1[k] <= c.max, k);
    assert.equal(D.completar({ [k]: c.max })[k], c.max);
    for (const x of [c.max + 1, c.min / 2, NaN, Infinity, '6', null]) assert.throws(() => D.completar({ [k]: x }), e => e.status === 400, `${k}=${x}`);
  }
  for (const x of [{ fracao_vencido: 0 }, { fracao_vencido: 0.5 }, { inventado: 1 }, [1], 'x']) assert.throws(() => D.completar(x), e => e.status === 400);
  assert.ok(Object.isFrozen(D.PESOS_V1) && Object.isFrozen(D.PORTOES) && Object.isFrozen(D.CAMPOS) && Object.isFrozen(D.CAMPOS.nunca_contado));
});

// ---------- estatística ----------
test('veredito: antes da hora, sem casos ou com entrada absurda', () => {
  const lado = (rondas, visitas, achados) => Array.from({ length: rondas }, () => ({ visitas, achados }));
  const forte = { atual: lado(30, 10, 2), testada: lado(30, 10, 8), minimo: 200 };
  assert.deepEqual([D.veredito(forte).pode, D.veredito(forte).vencedor], [false, null]);
  assert.equal(D.veredito({ ...forte, naHora: true }).vencedor, 'testada');
  assert.equal(D.veredito({ ...forte, atual: forte.testada, testada: forte.atual, naHora: true }).vencedor, 'atual');
  const pouco = D.veredito({ atual: lado(10, 30, 3), testada: lado(30, 10, 8), minimo: 200, naHora: true });
  assert.deepEqual([pouco.pode, pouco.vencedor, pouco.faltam.atual.rondas], [false, null, 10]);
  assert.equal(D.veredito({ atual: [], testada: [], minimo: 200, naHora: true }).faltam.testada.visitas, 200);
  assert.equal(D.veredito({ atual: lado(30, 10, 0), testada: lado(30, 10, 0), minimo: 200, naHora: true }).vencedor, null);
  assert.equal(D.veredito({ atual: lado(30, 10, 10), testada: lado(30, 10, 10), minimo: 200, naHora: true }).vencedor, null);
  for (const x of [undefined, {}, { atual: [], testada: [] }, { atual: 'x', testada: [], minimo: 1 }, { atual: [{ visitas: 1, achados: 2 }], testada: [], minimo: 1 },
    { atual: [null], testada: [], minimo: 1 }, { atual: [], testada: [], minimo: 0 }]) assert.throws(() => D.veredito(x), e => e.status === 400);
});

// Rondas correlacionadas: cada ronda tem a própria chance (ronda boa ou ruim), então endereços da mesma ronda se parecem.
function simula({ pa, pb, espalha, minimo, reps, semente, tam = [8, 20] }) {
  const r = acaso(semente);
  let achou = 0, ingenuo = 0, certo = 0;
  for (let i = 0; i < reps; i++) {
    const lados = { atual: [], testada: [] }, total = { atual: 0, testada: 0 };
    while (total.atual < minimo || total.testada < minimo || lados.atual.length < 20 || lados.testada.length < 20) {
      const k = r() < 0.5 ? 'atual' : 'testada', base = k === 'atual' ? pa : pb;
      const p = base + (r() < 0.5 ? -espalha : espalha), visitas = inteiro(r, ...tam);
      let achados = 0;
      for (let v = 0; v < visitas; v++) if (r() < p) achados++;
      lados[k].push({ visitas, achados }); total[k] += visitas;
    }
    const v = D.veredito({ ...lados, minimo, naHora: true });
    if (v.vencedor) achou++;
    if (v.vencedor === 'testada') certo++;
    const x = v.atual.achados / v.atual.visitas, y = v.testada.achados / v.testada.visitas;
    const m = (v.atual.achados + v.testada.achados) / (v.atual.visitas + v.testada.visitas);
    if (Math.abs(y - x) / Math.sqrt(m * (1 - m) * (1 / v.atual.visitas + 1 / v.testada.visitas)) >= 1.959964) ingenuo++;
  }
  return { taxa: achou / reps, ingenuo: ingenuo / reps, certo: certo / reps };
}

test('mesma regra dos dois lados: falso vencedor até 5%, mesmo com rondas correlacionadas', t => {
  const casos = [
    { pa: 0.4, pb: 0.4, espalha: 0, minimo: 385 }, { pa: 0.4, pb: 0.4, espalha: 0.3, minimo: 385 },
    { pa: 0.2, pb: 0.2, espalha: 0.18, minimo: 200 }, { pa: 0.4, pb: 0.4, espalha: 0.35, minimo: 150, tam: [20, 20] },
  ];
  for (const [i, c] of casos.entries()) {
    const s = simula({ ...c, reps: 4000, semente: 100 + i });
    t.diagnostic(`base ${c.pa}, variação entre rondas ${c.espalha}: falso vencedor ${(s.taxa * 100).toFixed(1)}% (conta ingênua ${(s.ingenuo * 100).toFixed(1)}%)`);
    assert.ok(s.taxa <= 0.055, `taxa ${s.taxa}`);                     // 5% + folga do sorteio com 4000 repetições
    if (c.espalha >= 0.3) assert.ok(s.ingenuo > 0.1, 'sem tratar a ronda o erro passaria de 10%');
  }
});

test('chance de enxergar uma diferença real', t => {
  const sem = simula({ pa: 0.4, pb: 0.5, espalha: 0, minimo: 385, reps: 3000, semente: 1 });
  const com = simula({ pa: 0.4, pb: 0.5, espalha: 0.15, minimo: 385, reps: 3000, semente: 2 });
  const grande = simula({ pa: 0.4, pb: 0.6, espalha: 0.15, minimo: 385, reps: 1000, semente: 3 });
  t.diagnostic(`40 contra 50 em cada 100, 385 por lado: ${(sem.certo * 100).toFixed(0)}% sem correlação, ${(com.certo * 100).toFixed(0)}% com; 40 contra 60: ${(grande.certo * 100).toFixed(0)}%`);
  assert.ok(sem.certo > 0.72 && sem.certo < 0.86, String(sem.certo));
  assert.ok(com.certo > 0.4, String(com.certo));
  assert.ok(grande.certo > 0.95, String(grande.certo));
});

// ---------- sorteio ----------
test('sorteio: a semente reproduz e fica perto de meio a meio', async () => {
  let testada = 0;
  for (let i = 0; i < 20000; i++) {
    const a = D.sorteio('teste-1', 'ronda-' + i);
    assert.equal(a, D.sorteio('teste-1', 'ronda-' + i));
    if (a === 'testada') testada++;
  }
  assert.ok(testada > 9700 && testada < 10300, String(testada));

  const db = await zera();
  await historico(db);
  const { id } = await abre(db);
  const vistos = { atual: 0, testada: 0 };
  for (let i = 0; i < 200; i++) {
    const a = await D.regraDaRonda(db, 'aparelho-' + i), b = await D.regraDaRonda(db, 'aparelho-' + i);
    assert.deepEqual(a, b);
    const lado = D.sorteio(id, 'aparelho-' + i);
    assert.equal(a.pesos.nunca_contado, lado === 'testada' ? 6 : 4);
    assert.equal(a.versao, lado === 'testada' ? 1000001 : 1);
    vistos[lado]++;
  }
  assert.ok(vistos.atual > 70 && vistos.testada > 70);
  assert.equal(Number((await db.get('SELECT COUNT(*) AS n FROM ciclo_disputa_sorteios')).n), 200);
});

// uma semente que cai na regra nova
const naTestada = id => { for (let i = 0; ; i++) if (D.sorteio(id, 's' + i) === 'testada') return 's' + i; };

test('regraDaRonda devolve a regra atual quando algo está desligado, vencido ou quebrado', async () => {
  const db = await zera();
  const v1 = { versao: 1, pesos: { ...D.PESOS_V1 } };
  assert.deepEqual(await D.regraDaRonda(db, 'x'), v1);
  await historico(db);
  const { id } = await abre(db), s = naTestada(id);
  assert.equal((await D.regraDaRonda(db, s)).versao, 1000001);
  for (const x of [undefined, null, '', 7, {}]) assert.deepEqual(await D.regraDaRonda(db, x), v1);
  await C.mudaChaves(db, { disputa: false });
  assert.deepEqual(await D.regraDaRonda(db, s), v1);
  await C.mudaChaves(db, { disputa: true, diario: false });
  assert.deepEqual(await D.regraDaRonda(db, s), v1);
  await C.mudaChaves(db, { diario: true });
  await noFuturo(200, async () => assert.deepEqual(await D.regraDaRonda(db, s), v1));
  const quebrado = { get: async () => { throw new Error('banco fora'); }, run: async () => { throw new Error('banco fora'); }, all: async () => [] };
  const erro = console.error; console.error = () => {};
  try {
    assert.deepEqual(await D.regraDaRonda(quebrado, s), v1);
    assert.deepEqual(await D.regraAtual(quebrado), v1);
    assert.deepEqual(await D.regraDaRonda({ ...db, run: quebrado.run }, 'outra-' + s), v1);
  } finally { console.error = erro; }
});

// ---------- portões, abrir ----------
test('sem o portão cumprido, desligado ou sem o Diário: diz o que falta e não propõe nem abre', async () => {
  const db = await zera({ disputa: false, diario: true });
  await assert.rejects(D.propor(db), e => e.status === 409);
  await assert.rejects(abre(db), e => e.status === 409);
  await C.mudaChaves(db, { disputa: true, diario: false });
  await assert.rejects(D.propor(db), e => e.status === 409 && /previsões/.test(e.message));
  await C.mudaChaves(db, { diario: true });
  let p = await D.propor(db);
  assert.equal(p.proposta, null);
  assert.match(p.falta, /300/);
  await assert.rejects(abre(db), e => e.status === 409 && /300/.test(e.message));
  assert.equal((await D.andamento(db)).portao.pronto, false);
  if (!temDiario) {
    await historico(db);
    portaoFalso = { semanas: [], pronto: false, falta: 2 };
    p = await D.propor(db);
    assert.deepEqual([p.proposta, /2 semana/.test(p.falta)], [null, true]);
    await assert.rejects(abre(db), e => e.status === 409);
  }
  const { resultados, portaoG0 } = Diario;
  try {
    delete Diario.resultados; delete Diario.portaoG0;
    p = await D.propor(db);
    assert.deepEqual([p.proposta, /não está disponível/.test(p.falta)], [null, true]);
    await assert.rejects(abre(db), e => e.status === 409);
  } finally { Object.assign(Diario, { resultados, portaoG0 }); }
});

test('propor: uma mudança de um campo dentro dos limites, pulando o que a Memória barra; Gêmeo e Memória podem faltar', async () => {
  const db = await zera();
  await historico(db);
  const { proposta } = await D.propor(db);
  assert.deepEqual([proposta.campo, proposta.de, proposta.para, proposta.regra_versao], ['nunca_contado', 4, 6, 1]);
  assert.match(proposta.frase, /nunca contado passa a pesar 6 vezes, em vez de 4/);
  await db.tx(t => Memoria.guardar(t, { client_id: 'm1', campo: 'nunca_contado', antes: 4, testado: 6, regra_versao: 1, resultado: 'igual',
    numeros: { antes: { casos: 10, achados: 1 }, testado: { casos: 10, achados: 1 } }, texto: 't', motivo: 'm', por: 'A' }));
  const outra = (await D.propor(db)).proposta;
  assert.notEqual(outra.campo, 'nunca_contado');
  assert.ok(outra.para >= D.CAMPOS[outra.campo].min && outra.para <= D.CAMPOS[outra.campo].max);
  await assert.rejects(abre(db), e => e.status === 409 && /já foi testada/.test(e.message));
  const { jaTestada } = Memoria, { comparar } = Gemeo;
  try {
    delete Memoria.jaTestada; delete Gemeo.comparar;
    assert.equal((await D.propor(db)).proposta.campo, 'nunca_contado');
    // o Gêmeo só elimina: se diz que a ideia é claramente pior, ela é pulada
    let vezes = 0;
    Gemeo.comparar = async (_, { a, b, escolher }) => {
      assert.equal(typeof escolher, 'function');
      assert.equal(Object.keys(a.pesos).filter(k => a.pesos[k] !== b.pesos[k]).length, 1);
      return { suficiente: true, a: { achados: 40 }, b: { achados: vezes++ ? 40 : 10 } };
    };
    assert.equal((await D.propor(db)).proposta.campo, outra.campo === 'endereco_invalido' ? 'endereco_invalido' : 'endereco_invalido');
    Gemeo.comparar = async () => { throw new Error('gemeo fora'); };
    const erro = console.error; console.error = () => {};
    try { assert.equal((await D.propor(db)).proposta.campo, 'nunca_contado'); } finally { console.error = erro; }
  } finally { Object.assign(Memoria, { jaTestada }); Object.assign(Gemeo, { comparar }); }
});

test('abrir: pedido absurdo, repetição, critério e mínimo do código, e um só aberto mesmo com dois ao mesmo tempo', async () => {
  const db = await zera();
  await historico(db);
  const ok = { client_id: 'p1', por: 'CHEFE', campo: 'nunca_contado', valor: 6 };
  for (const m of [{ campo: 'fracao_vencido', valor: 0 }, { campo: 'saldo' }, { campo: '__proto__' }, { valor: 999 }, { valor: '6' }, { valor: NaN }, { valor: 4 },
    { client_id: '' }, { client_id: {} }, { por: '' }]) await assert.rejects(D.abrir(db, { ...ok, ...m }), e => e.status === 400, JSON.stringify(m));
  await assert.rejects(D.abrir(db, null), e => e.status === 400);

  const dois = await Promise.allSettled([D.abrir(db, ok), D.abrir(db, { ...ok, client_id: 'p2', por: 'OUTRO', valor: 8 })]);
  assert.deepEqual(dois.map(x => x.status).sort(), ['fulfilled', 'rejected']);
  assert.equal(dois.find(x => x.status === 'rejected').reason.status, 409);
  assert.equal(Number((await db.get('SELECT COUNT(*) AS n FROM ciclo_disputas')).n), 1);
  await assert.rejects(db.run(`INSERT INTO ciclo_disputas(id,numero,client_id,regra_versao,versao_teste,campo,valor_atual,valor_testado,origem,pesos,motivo,criterio,minimo,prazo,criada_em,por)
    VALUES('z',9,'z',1,1,'c',1,2,'roteiro','{}','m','c',1,'p','c','p')`), 'o banco não deixa duas abertas');

  const vencedor = await db.get('SELECT client_id, valor_testado, id FROM ciclo_disputas');
  const de_novo = await D.abrir(db, { ...ok, client_id: vencedor.client_id, valor: vencedor.valor_testado });
  assert.deepEqual(de_novo, { id: vencedor.id, repetido: true });
  await assert.rejects(D.abrir(db, { ...ok, client_id: vencedor.client_id, valor: 3 }), e => e.status === 409);
  await D.encerrar(db, { id: vencedor.id, por: 'CHEFE' });

  const { id } = await D.abrir(db, { ...ok, client_id: 'p3', valor: 3, minimo: 1, prazo: dia(0), criterio: 'qualquer um' });
  const l = await linhaDe(db, id);
  assert.ok(l.minimo >= D.PORTOES.minimo && l.minimo <= D.PORTOES.maximo);
  assert.ok(l.prazo >= dia(D.PORTOES.dias_min) && l.prazo <= dia(D.PORTOES.dias_max));
  assert.match(l.criterio, /5%/);
  assert.equal((await D.propor(db)).proposta, null);
});

// ---------- encerrar, aprovar, voltar ----------
test('fechar antes da hora: sem vencedor, vai para a Memória uma vez e o critério não muda', async () => {
  const db = await zera();
  await historico(db);
  const { id } = await abre(db);
  for (let i = 0; i < 30; i++) await ronda(db, { taxa: l => (l === 'testada' ? 1 : 0) });
  const antes = await linhaDe(db, id);
  const em = (await D.andamento(db)).aberta;
  assert.equal(em.na_hora, false);
  assert.ok(!JSON.stringify(em).includes('achados":'), 'aberto não mostra o placar');
  const fim = await D.encerrar(db, { id, por: 'CHEFE' });
  assert.deepEqual([fim.desfecho, fim.resultado.vencedor, fim.resultado.pode], ['interrompida', null, false]);
  const depois = await linhaDe(db, id);
  for (const k of ['origem', 'campo', 'valor_atual', 'valor_testado', 'criterio', 'minimo', 'prazo', 'criada_em', 'por', 'pesos']) assert.deepEqual(depois[k], antes[k], k);
  const de_novo = await D.encerrar(db, { id, por: 'OUTRO' });
  assert.equal(de_novo.repetido, true);
  assert.deepEqual(await linhaDe(db, id), depois);
  assert.equal((await Memoria.listar(db)).filter(m => m.client_id === 'disputa-' + id).length, 1);
  await assert.rejects(D.aprovar(db, { id, aprovar: true, por: 'CHEFE' }), e => e.status === 409);
  await assert.rejects(D.encerrar(db, { id: 'nao', por: 'A' }), e => e.status === 404);
  await assert.rejects(D.encerrar(db, {}), e => e.status === 400);
  assert.equal((await D.regraAtual(db)).versao, 1);
});

test('vence, fica pendente até aprovar, aprovar duas vezes não duplica, e voltar cria versão nova', async () => {
  const db = await zera();
  await historico(db);
  const { id } = await abre(db);
  await completa(db, l => (l === 'testada' ? 0.8 : 0.2));
  assert.equal((await D.andamento(db)).aberta.na_hora, true);
  const fim = await D.encerrar(db, { id, por: 'CHEFE' });
  assert.deepEqual([fim.desfecho, fim.decisao], ['venceu', null]);
  assert.equal((await D.regraAtual(db)).versao, 1, 'vencer não troca sozinho');
  assert.equal((await D.andamento(db)).pendente.vale, true);
  assert.equal((await D.propor(db)).proposta, null);
  await assert.rejects(abre(db, { valor: 3 }), e => e.status === 409);
  await assert.rejects(D.aprovar(db, { id, por: 'CHEFE', aprovar: 'sim' }), e => e.status === 400);
  await assert.rejects(D.aprovar(db, { id, por: 'CHEFE' }), e => e.status === 400, 'pedido sem decisão não aprova');
  assert.equal((await D.regraAtual(db)).versao, 1);

  const [a, b] = await Promise.all([D.aprovar(db, { id, aprovar: true, por: 'CHEFE' }), D.aprovar(db, { id, aprovar: true, por: 'CHEFE' })]);
  assert.deepEqual([a.versao_nova, b.versao_nova, !!(a.repetido || b.repetido)], [2, 2, true]);
  await assert.rejects(D.aprovar(db, { id, aprovar: false, por: 'CHEFE' }), e => e.status === 409);
  assert.equal(Number((await db.get('SELECT COUNT(*) AS n FROM ciclo_regras')).n), 1);
  assert.deepEqual(await D.regraAtual(db), { versao: 2, pesos: { ...D.PESOS_V1, nunca_contado: 6 } });
  assert.equal((await Memoria.listar(db)).length, 0, 'o que venceu não entra na lista do que não funcionou');

  assert.deepEqual(await D.voltar(db, 1, { por: 'CHEFE' }), { versao: 3 });
  assert.deepEqual(await D.voltar(db, 1, { por: 'CHEFE' }), { versao: 3, repetido: true });
  assert.deepEqual((await D.regraAtual(db)).pesos, { ...D.PESOS_V1 });
  assert.deepEqual(await D.voltar(db, 2, { por: 'CHEFE' }), { versao: 4 });
  assert.equal(Number((await db.get('SELECT COUNT(*) AS n FROM ciclo_regras')).n), 3, 'nada é apagado');
  for (const x of [0, -1, 1.5, '1', undefined]) await assert.rejects(D.voltar(db, x, { por: 'A' }), e => e.status === 400);
  await assert.rejects(D.voltar(db, 99, { por: 'A' }), e => e.status === 404);
  const aberto = await abre(db, { valor: 8 });
  await assert.rejects(D.voltar(db, 1, { por: 'A' }), e => e.status === 409);
  await D.encerrar(db, { id: aberto.id, por: 'A' });
});

test('pendente de regra que já mudou não se aprova; recusar não troca', async () => {
  const db = await zera();
  await historico(db);
  const { id } = await abre(db);
  await completa(db, l => (l === 'testada' ? 0.8 : 0.2));
  await D.encerrar(db, { id, por: 'CHEFE' });
  await db.run("INSERT INTO ciclo_regras(versao,pesos,motivo,criada_em,por) VALUES(2,?,'m',?,'A')", [JSON.stringify({ a_confirmar: 3 }), iso(0)]);
  assert.equal((await D.andamento(db)).pendente.vale, false);
  await assert.rejects(D.aprovar(db, { id, aprovar: true, por: 'CHEFE' }), e => e.status === 409);
  const r = await D.aprovar(db, { id, aprovar: false, por: 'CHEFE' });
  assert.deepEqual([r.decisao, r.versao_nova, (await D.regraAtual(db)).versao], ['recusada', null, 2]);
});

test('na hora: empate vai para a Memória; prazo sem casos é "ainda não dá para dizer"; fora da conta o que não foi sorteado', async () => {
  const db = await zera();
  await historico(db);
  let { id } = await abre(db);
  await completa(db, () => 0.4, { exato: true });
  const igual = await D.encerrar(db, { id, por: 'CHEFE' });
  assert.equal(igual.desfecho, 'igual');
  assert.ok(await Memoria.jaTestada(db, { campo: 'nunca_contado', valor: 6, regra_versao: 1 }));

  ({ id } = await abre(db, { valor: 3 }));
  const conta = { atual: 0, testada: 0 };
  // cada ronda: 5 endereços sem achado, 3 surpresas com achado (sorteados) e 2 só com o já sabido (contam como visita, não como achado)
  for (let i = 0; i < 12; i++) conta[await ronda(db, { n: 5, sorteados: 3, sabidos: 2, taxa: 0 })]++;
  await ronda(db, { versao: 1, taxa: 1 });                                   // não passou pelo sorteio
  await ronda(db, { aberta: true, taxa: 1 });                                // ainda sem fechar
  await noFuturo(200, async () => {
    const fim = await D.encerrar(db, { id, por: 'CHEFE' });
    assert.equal(fim.desfecho, 'sem_resposta');
    const { atual, testada } = fim.resultado;
    assert.deepEqual([atual.visitas, testada.visitas, atual.achados + testada.achados], [conta.atual * 7, conta.testada * 7, 0]);
  });
  assert.equal(await Memoria.jaTestada(db, { campo: 'nunca_contado', valor: 3, regra_versao: 1 }), null, 'sem resposta pode tentar de novo');
});

test('apertar o botão mais tarde não muda o que conta', async () => {
  const db = await zera();
  await historico(db);
  const { id } = await abre(db);
  await completa(db, () => 0.4, { exato: true });
  const antes = (await D.andamento(db)).aberta.lados;
  for (let i = 0; i < 40; i++) await ronda(db, { taxa: l => (l === 'testada' ? 1 : 0), n: 30, quando: 1 });
  assert.deepEqual((await D.andamento(db)).aberta.lados, antes);
  assert.equal((await D.encerrar(db, { id, por: 'CHEFE' })).desfecho, 'igual');
});

// ---------- trava ----------
test('o módulo não muda saldo, validade, preço, permissão, chaves nem o Diário', async () => {
  const fonte = fs.readFileSync(path.join(__dirname, '../lib/ciclo/disputa.js'), 'utf8');
  const escritas = [...fonte.matchAll(/\b(INSERT INTO|UPDATE|DELETE FROM|ALTER TABLE|DROP TABLE|TRUNCATE)\s+([a-z_]+)/g)].map(m => m[2]);
  assert.ok(escritas.length >= 4);
  assert.deepEqual(escritas.filter(t => !['ciclo_regras', 'ciclo_disputas', 'ciclo_disputa_sorteios'].includes(t)), []);
  assert.ok(!/mudaChaves|S\.leitura|upsertProduto|salvarUsuario|setFaixas/.test(fonte));
  assert.ok(!/(UPDATE|DELETE FROM) ciclo_regras/.test(fonte), 'regra é só acréscimo');
  assert.ok(!/SET [^']*(criterio|minimo|prazo)\s*=/.test(fonte));

  const db = await zera();
  await S.leitura(db, { operador: 'ANA', tipo: 'RECEBIMENTO', ean: require('../lib/demo').ean13('789100000001'), nome: 'Ração', preco: 10, lote: 'A', validade: dia(-2), endereco: '1-A-1', qtd: 3 });
  await historico(db);
  const tabelas = ['produtos', 'lotes', 'eventos', 'usuarios', 'precos_historico', 'config', 'ciclo_rondas', 'ciclo_previsoes', 'ciclo_achados'];
  const foto = async () => JSON.stringify(await Promise.all(tabelas.map(x => db.all(`SELECT * FROM ${x} ORDER BY 1, 2`))));
  let antes = await foto();
  await D.propor(db);
  const { id } = await abre(db);
  await D.andamento(db);
  await D.regraDaRonda(db, 'z');
  assert.equal(await foto(), antes);
  await completa(db, l => (l === 'testada' ? 0.8 : 0.2));
  antes = await foto();
  await D.encerrar(db, { id, por: 'CHEFE' });
  await D.aprovar(db, { id, aprovar: true, por: 'CHEFE' });
  await D.voltar(db, 1, { por: 'CHEFE' });
  assert.equal(await foto(), antes);
});

test('dentro da transação da ronda, uma falha não derruba a transação', async () => {
  const db = await zera();
  await historico(db);
  const { id } = await abre(db), s = naTestada(id);
  const erro = console.error; console.error = () => {};
  try {
    await db.run('ALTER TABLE ciclo_disputa_sorteios RENAME TO ciclo_disputa_sorteios_x');
    await db.tx(async t => {
      assert.equal((await D.regraDaRonda(t, s)).versao, 1);
      assert.ok(await t.get('SELECT COUNT(*) AS n FROM ciclo_disputas'), 'a transação continua usável');
    });
  } finally {
    console.error = erro;
    await db.run('ALTER TABLE ciclo_disputa_sorteios_x RENAME TO ciclo_disputa_sorteios');
  }
  await db.tx(async t => assert.equal((await D.regraDaRonda(t, s)).versao, 1000001));
  await D.encerrar(db, { id, por: 'A' });
});

test('origem da hipótese: só as quatro, gravada ao abrir, imutável; a ordem do V-70 ausente, com erro ou estranha mantém a de hoje', async () => {
  const db = await zera();
  await historico(db);
  const Meta = require('../lib/ciclo/meta'), tinha = Meta.ordem, erro = console.error;
  try {
    delete Meta.ordem;
    const hoje = (await D.propor(db)).proposta;
    assert.equal(hoje.origem, 'roteiro');
    console.error = () => {};
    for (const ordem of [async () => { throw new Error('meta fora'); }, () => { throw new Error('meta fora'); }, async () => null, async () => 'loja',
      async () => [], async () => ['perda', 'vagacega'], async () => ['loja', 'roteiro']]) {
      Meta.ordem = ordem;
      assert.deepEqual((await D.propor(db)).proposta, hoje);
    }
  } finally { console.error = erro; if (tinha) Meta.ordem = tinha; else delete Meta.ordem; }
  const lista = [{ origem: 'roteiro', n: 1 }, { origem: 'perda', n: 2 }, { origem: 'roteiro', n: 3 }, { origem: 'loja', n: 4 }];
  assert.deepEqual(D.ordenar(lista, ['loja', 'perda']).map(x => x.n), [4, 2, 1, 3]);
  assert.deepEqual(D.ordenar(lista, undefined), lista);

  for (const origem of ['palpite', '', null, 1, ['loja']]) await assert.rejects(abre(db, { origem }), e => e.status === 400, String(origem));
  const pedido = { client_id: 'o1', por: 'CHEFE', campo: 'nunca_contado', valor: 6, origem: 'loja' };
  const { id } = await D.abrir(db, pedido);
  assert.equal((await linhaDe(db, id)).origem, 'loja');
  assert.equal((await D.abrir(db, pedido)).repetido, true);
  await assert.rejects(D.abrir(db, { ...pedido, origem: 'perda' }), e => e.status === 409);
  assert.equal((await D.encerrar(db, { id, por: 'CHEFE' })).origem, 'loja');
  assert.equal((await linhaDe(db, id)).origem, 'loja');
  const outra = await abre(db, { valor: 8 });
  assert.equal((await linhaDe(db, outra.id)).origem, 'roteiro');
  assert.ok(!/SET [^']*origem\s*=/.test(fs.readFileSync(path.join(__dirname, '../lib/ciclo/disputa.js'), 'utf8')));
});

test('rotas: todas de administrador e registradas no ciclo', () => {
  assert.equal(D.ROTAS.length, 6);
  for (const [, regex, op] of D.ROTAS) { assert.equal(op.admin, true); assert.ok(C.ROTAS.some(x => x[1] === regex)); }
  assert.equal(C.PADRAO.disputa, false, 'nasce desligado');
});

// ---------- tela ----------
test('tela: seção de administrador, estados desenhados, texto do banco escapado e sem jargão', async () => {
  const secoes = [], mau = '<img src=x onerror=alert(1)>';
  let dados;
  const ctx = { Aprender: { secao: s => secoes.push(s), carrega() {} }, api: async () => dados,
    esc: s => String(s ?? '').replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`), int: String, uuid: () => 'u', toast() {}, confirm: () => true };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../public/ciclo/disputa.js'), 'utf8'), ctx);
  const [s] = secoes;
  assert.deepEqual([s.id, s.ordem, s.admin, s.titulo], ['disputa', 500, true, 'Testar uma regra nova na ronda']);
  const limpo = h => { assert.ok(!h.includes('<img')); assert.ok(!/undefined|NaN|null|campe|sombra|amostra|hash/i.test(h.replace(/data-[a-z]+="[^"]*"/g, '')), h); return h; };
  const ver = async () => limpo(await s.html());

  const db = await zera({ disputa: false, diario: true });
  dados = await D.andamento(db);
  assert.match(await ver(), /Desligado/);
  await C.mudaChaves(db, { disputa: true });
  dados = await D.andamento(db);
  assert.match(await ver(), /Ainda não dá para testar[\s\S]*Nenhum teste encerrado/);
  await historico(db);
  dados = await D.andamento(db);
  assert.match(await ver(), /Ver sugestão/);
  const { id } = await abre(db);
  dados = await D.andamento(db);
  assert.match(await ver(), /Faltam[\s\S]*Parar o teste sem resultado/);
  await completa(db, l => (l === 'testada' ? 0.8 : 0.2));
  dados = await D.andamento(db);
  assert.match(await ver(), /Ver o resultado/);
  await D.encerrar(db, { id, por: 'CHEFE' });
  dados = await D.andamento(db);
  assert.match(await ver(), /Aprovar a regra nova[\s\S]*Recusar/);
  await D.aprovar(db, { id, aprovar: true, por: 'CHEFE' });
  dados = await D.andamento(db);
  assert.match(await ver(), /Você aprovou[\s\S]*Voltar para esta/);
  dados.versoes[0].motivo = mau; dados.anteriores[0].frase = mau;
  assert.match(await ver(), /&#60;img/);
  dados = { ...dados, portao: { pronto: false, motivo: mau } };
  await ver();
});
