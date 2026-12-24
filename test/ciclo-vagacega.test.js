'use strict';
// V-66 Vaga Cega: probabilidade exata, sorteio repetível, vencido nunca sai, setor respeitado e nada gravado.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
process.env.PGLITE_DIR = 'memory://';
for (const v of ['DATABASE_URL', 'POSTGRES_URL', 'VERCEL', 'STOCKFLOW_LOJA', 'SESSION_SECRET', 'ADMIN_INICIAL', 'REQUIRE_LOGIN']) delete process.env[v];
const U = require('../lib/util');
const S = require('../lib/service');
const C = require('../lib/ciclo');
const V = require('../lib/ciclo/vagacega');
const { open } = require('../lib/db');

const nomes = l => l.map(e => e.endereco);
const sorteados = l => l.filter(e => e.sorteado);
// candidatos sintéticos já em ordem de nota
const cand = (q, extra = () => ({})) => Array.from({ length: q }, (_, i) => ({ endereco: `${1 + (i % 18)}-A-${1 + Math.floor(i / 18)}`, gondola: 1 + (i % 18), lado: 'A', nivel: 1 + Math.floor(i / 18),
  score: 1000 - i, vencidos: 0, urgentes: 0, exposicao: 1, ...extra(i) }));
const roda = (q, n, semente, extra, taxa) => { const c = cand(q, extra); return { c, escolhidos: c.slice(0, n), r: V.sortear({ candidatos: c, escolhidos: c.slice(0, n), semente, taxa }) }; };

test('a probabilidade gravada bate com 200 mil sorteios e todo deixado de fora entra', () => {
  // ronda de 5: uma vaga em metade das rondas, entre 10 deixados de fora => 0,5 / 10 = 0,05
  const c = cand(15), escolhidos = c.slice(0, 5), N = 200000, vezes = new Map();
  let com = 0, p;
  for (let i = 0; i < N; i++) {
    const s = sorteados(V.sortear({ candidatos: c, escolhidos, semente: 'ronda-' + i }));
    assert.ok(s.length <= 1);
    if (!s.length) continue;
    com++; p = s[0].prob_sorteio;
    vezes.set(s[0].endereco, (vezes.get(s[0].endereco) || 0) + 1);
  }
  assert.equal(p, 0.05);
  assert.ok(Math.abs(com / N - 0.5) < 0.006, 'rondas com surpresa: ' + com / N);
  assert.deepEqual([...vezes.keys()].sort(), nomes(c.slice(5)).sort());
  for (const [e, q] of vezes) assert.ok(Math.abs(q / N - p) < 0.0025, `${e}: ${q / N}`);       // 5 desvios-padrão
});

test('com duas vagas cada deixado de fora tem 2 em M, sem favorecer gôndola', () => {
  const c = cand(33), escolhidos = c.slice(0, 20), N = 30000, vezes = new Map();
  for (let i = 0; i < N; i++) {
    const s = sorteados(V.sortear({ candidatos: c, escolhidos, semente: 'r' + i }));
    assert.equal(s.length, 2);
    for (const e of s) { assert.equal(e.prob_sorteio, 2 / 13); vezes.set(e.endereco, (vezes.get(e.endereco) || 0) + 1); }
  }
  assert.equal(vezes.size, 13);
  for (const q of vezes.values()) assert.ok(Math.abs(q / N - 2 / 13) < 0.011, String(q / N));
});

test('a mesma ronda dá sempre o mesmo resultado, em qualquer ordem de entrada', () => {
  const c = cand(80), escolhidos = c.slice(0, 20);
  const a = V.sortear({ candidatos: c, escolhidos, semente: 'abc' });
  assert.deepEqual(V.sortear({ candidatos: [...c].reverse(), escolhidos: [...escolhidos].reverse(), semente: 'abc' }), a);
  assert.ok(new Set(Array.from({ length: 30 }, (_, i) => nomes(sorteados(V.sortear({ candidatos: c, escolhidos, semente: 's' + i }))).join())).size > 20);
});

test('de 5 a 60: quantidade de vagas, tamanho da ronda, sem repetição e sai a menor nota', () => {
  for (let n = 5; n <= 60; n++) {
    for (let i = 0; i < 20; i++) {
      const { r, escolhidos } = roda(150, n, `n${n}-${i}`);
      const s = sorteados(r), k = s.length;
      if (n < 10) assert.ok(k === 0 || k === 1); else assert.equal(k, Math.floor(n / 10), 'n=' + n);
      assert.equal(r.length, n);
      assert.equal(new Set(nomes(r)).size, n);
      for (const e of s) { assert.ok(!nomes(escolhidos).includes(e.endereco)); assert.ok(Math.abs(e.prob_sorteio - (n < 10 ? n / 10 : k) / (150 - n)) < 1e-15, 'n=' + n); }
      assert.deepEqual(nomes(r.filter(e => !e.sorteado)).sort(), nomes(escolhidos.slice(0, n - k)).sort());
      assert.ok(r.filter(e => !e.sorteado).every(e => e.prob_sorteio === 0));
    }
  }
});

test('poucos candidatos, ronda vazia e todos urgentes: nenhuma troca', () => {
  for (const [q, n] of [[0, 0], [3, 3], [20, 20]]) {
    const { r } = roda(q, n, 'x');
    assert.equal(r.length, n);
    assert.equal(sorteados(r).length, 0);
  }
  for (const extra of [() => ({ urgentes: 1 }), () => ({ vencidos: 2 })]) {
    for (let i = 0; i < 50; i++) assert.equal(sorteados(roda(100, 20, 'u' + i, extra).r).length, 0);
  }
  // um só deixado de fora e duas vagas: entra um, com certeza
  const { r } = roda(21, 20, 'y');
  assert.equal(sorteados(r).length, 1);
  assert.equal(sorteados(r)[0].prob_sorteio, 1);
});

test('nunca tira quem tem vencido ou vence em até 30 dias; vagas diminuem se faltar quem possa sair', () => {
  for (let i = 0; i < 500; i++) {
    const { r, escolhidos } = roda(100, 30, 'v' + i, k => (k >= 25 && k < 30 ? {} : k % 2 ? { vencidos: 1 } : { urgentes: 3 }));
    for (const e of escolhidos.slice(0, 25)) assert.ok(nomes(r).includes(e.endereco));
    assert.equal(sorteados(r).length, 3);
  }
  const { r } = roda(100, 30, 'w', k => (k === 29 ? {} : { urgentes: 1 }));
  assert.equal(sorteados(r).length, 1);
  assert.equal(sorteados(r)[0].prob_sorteio, 1 / 70);
});

// ---------- com a ronda de verdade ----------
const validade = d => new Date(Date.parse(U.hojeISO() + 'T12:00:00Z') + d * 864e5).toISOString().slice(0, 10);
// 8 endereços por lado; em cada lado um tem vencido e um vence em 20 dias
const lados = q => Array.from({ length: q }, (_, i) => `${i + 1}-A`);
async function loja(q) {
  const db = await open({ dir: 'memory://' });
  let i = 0;
  for (const g of lados(q)) for (let k = 1; k <= 8; k++) {
    i++;
    await S.leitura(db, { operador: 'TESTE', tipo: 'RECEBIMENTO', ean: '7890000000011', nome: 'Ração teste', preco: 10 + i, lote: 'L' + i, validade: validade(k === 1 ? -3 : k === 2 ? 20 : 200), endereco: `${g}-${k}`, qtd: k % 7 + 1 });
  }
  return db;
}
const tudo = async db => {
  const o = {};
  for (const { t } of await db.all("SELECT table_name AS t FROM information_schema.tables WHERE table_schema='public' ORDER BY 1")) o[t] = (await db.all(`SELECT * FROM ${t}`)).map(r => JSON.stringify(r)).sort();
  return o;
};

test('na loja: desligado é idêntico; ligado troca, mantém a caminhada, respeita o setor e não grava', async t => {
  const db = await loja(6);                                                     // 48 endereços: cabe em uma ronda de 60
  t.after(() => db.close());
  const r = await S.ronda(db, { n: 20 });
  assert.deepEqual(await V.aplicar(db, r, { semente: 'a' }), r);
  await C.mudaChaves(db, { vagacega: true });
  const antes = await tudo(db);

  const v = await V.aplicar(db, r, { semente: 'a' });
  assert.equal(sorteados(v.enderecos).length, 2);
  assert.equal(v.enderecos.length, 20);
  assert.equal(new Set(nomes(v.enderecos)).size, 20);
  for (const e of r.enderecos.filter(e => e.vencidos || e.urgentes)) assert.ok(nomes(v.enderecos).includes(e.endereco));
  assert.ok(sorteados(v.enderecos).every(e => e.prob_sorteio === 2 / 28 && !('ultima_contagem' in e)));
  assert.deepEqual(await V.aplicar(db, r, { semente: 'a' }), v);
  // a ordem é a mesma que a ronda usaria para esses endereços
  const inteira = nomes((await S.ronda(db, { n: 60 })).enderecos);
  assert.deepEqual(nomes(v.enderecos), inteira.filter(x => nomes(v.enderecos).includes(x)));

  const setores = ['1-A', '2-A'], rs = await S.ronda(db, { n: 10, setores });
  for (let i = 0; i < 15; i++) {
    const s = await V.aplicar(db, rs, { semente: 's' + i, setores });
    assert.equal(sorteados(s.enderecos).length, 1);
    assert.ok(nomes(s.enderecos).every(x => /^[12]-A-/.test(x)));
  }
  // sem a lista escondida e com o setor esquecido na chamada: a conta não fecha e nada muda
  assert.deepEqual(await V.aplicar(db, { ...rs }, { semente: 's' }), rs);

  assert.deepEqual(await V.aplicar(db, r, {}), r);                              // sem semente
  assert.deepEqual(await V.aplicar(db, { ...r, enderecos: null }, { semente: 'a' }), { ...r, enderecos: null });
  assert.deepEqual(await V.aplicar({ get: async () => { throw new Error('caiu'); } }, r, { semente: 'a' }), r);
  assert.deepEqual(await tudo(db), antes);
});

test('loja com mais de 60 endereços: só sorteia com a lista completa, que não volta na resposta', async t => {
  const db = await loja(10);                                                     // 80 endereços
  t.after(() => db.close());
  await C.mudaChaves(db, { vagacega: true });
  const r = await S.ronda(db, { n: 30 });
  assert.equal(r.candidatos, 80);
  assert.equal(r.todos.length, 80);                                              // S.ronda entrega a lista, mas ela não vai à tela
  assert.ok(!JSON.stringify(r).includes('todos'));
  assert.deepEqual(await V.aplicar(db, { ...r }, { semente: 'a' }), r);           // sem ela, não sorteia
  // a mesma lista, montada por fora
  const todos = [];
  for (const lado of lados(10)) todos.push(...(await S.ronda(db, { n: 60, setores: [lado] })).enderecos);
  assert.equal(todos.length, 80);
  const v = await V.aplicar(db, { ...r, todos }, { semente: 'a' });
  assert.equal(sorteados(v.enderecos).length, 3);
  assert.ok(!('todos' in v));
  // lista escondida (não vai no JSON): é como S.ronda deve entregar, e dispensa passar os setores
  assert.deepEqual(await V.aplicar(db, Object.defineProperty({ ...r }, 'todos', { value: todos }), { semente: 'a' }), v);
  // os 20 com vencido ou quase continuam todos
  assert.equal(v.enderecos.filter(e => e.vencidos || e.urgentes).length, 20);
  assert.ok(sorteados(v.enderecos).every(e => e.prob_sorteio === 3 / 50));
});

test('placar: abaixo de 100 não diz quantos; tela tolera o Diário sem resultados', async t => {
  const db = await open({ dir: 'memory://' });
  t.after(() => db.close());
  const D = require('../lib/ciclo/diario'), de = D.resultados;
  t.after(() => { D.resultados = de; });
  delete D.resultados;
  assert.deepEqual(await V.placar(db), { ligado: false, visitas: 0, faltam: 100, com_achado: null });
  const linhas = q => Array.from({ length: q }, (_, i) => ({ sorteado: 1, achado: i % 4 ? 0 : 1 }));
  D.resultados = async () => [...linhas(99), { sorteado: 0, achado: 1 }];
  assert.deepEqual(await V.placar(db), { ligado: false, visitas: 99, faltam: 1, com_achado: null });
  D.resultados = async () => linhas(100);
  assert.deepEqual(await V.placar(db), { ligado: false, visitas: 100, faltam: 0, com_achado: 25 });
  D.resultados = async () => { throw new Error('sem tabela'); };
  assert.equal((await V.placar(db)).faltam, 100);
  assert.equal(V.ROTAS[0][2].admin, true);
});

test('tela: marca só no sorteado; seção com desligado, pouco caso e resultado', async () => {
  let secao, dado;
  const ctx = { esc: s => String(s).replace(/</g, '&lt;'), Aprender: { secao: s => { secao = s; } }, api: async () => dado };
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../public/ciclo/vagacega.js'), 'utf8') + ';globalThis.VagaCega = VagaCega;', ctx);
  assert.match(ctx.VagaCega.marca({ sorteado: 1 }), /Surpresa: sorteado para conferir onde a gente olha pouco/);
  for (const x of [null, undefined, {}, { sorteado: 0 }]) assert.equal(ctx.VagaCega.marca(x), '');
  assert.equal(secao.ordem, 150);
  assert.equal(secao.admin, true);
  dado = { ligado: false, visitas: 1, faltam: 99, com_achado: null };
  assert.match(await secao.html(), /Está desligado[\s\S]*Ainda não dá para dizer: 1 endereço surpresa conferido\. Faltam 99\./);
  dado = { ligado: true, visitas: 120, faltam: 0, com_achado: 7 };
  assert.match(await secao.html(), /7 de 120 endereços surpresa tinham algo\./);
});
