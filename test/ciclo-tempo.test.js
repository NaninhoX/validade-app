'use strict';
// V-77 Ronda do Meu Tempo: contas à mão, o que fica de fora, a escolha da quantidade, permissão, nada por pessoa,
// estimativa contra rondas simuladas e a tela (elemento e rede simulados).
const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
process.env.PGLITE_DIR = 'memory://';
for (const v of ['DATABASE_URL', 'POSTGRES_URL', 'VERCEL', 'STOCKFLOW_LOJA', 'SESSION_SECRET', 'ADMIN_INICIAL', 'REQUIRE_LOGIN', 'ANTHROPIC_API_KEY', 'APP_TZ']) delete process.env[v];
const { obter } = require('../lib/db');
const S = require('../lib/service');
const C = require('../lib/ciclo');
const T = require('../lib/ciclo/tempo');

test.after(async () => (await obter()).close());
beforeEach(async () => {
  const db = await obter();
  for (const t of ['eventos', 'lotes', 'produtos', 'config']) await db.run('DELETE FROM ' + t);
  await C.mudaChaves(db, { tempo: true });
});

// Âncora histórica ao meio-dia em São Paulo, sem depender da hora em que a suíte começa.
const T0 = Date.parse(new Date(Date.now() - 10 * 864e5).toISOString().slice(0, 10) + 'T15:00:00Z');
const iso = s => new Date(T0 + s * 1000).toISOString();
const ev = (end, s, o = {}) => ({ ts: iso(s), tipo: 'CONTAGEM', lote_id: 1, endereco: end, operador: 'MARIA', motivo: 'Ronda: confere', desfeito: 0, historico: 0, recebido_em: iso(s), grupo: 'g', ...o });
const COLS = ['ts', 'tipo', 'lote_id', 'endereco', 'operador', 'motivo', 'desfeito', 'historico', 'recebido_em', 'grupo'];
async function grava(lista) {
  const db = await obter();
  for (let i = 0; i < lista.length; i += 500) {
    const parte = lista.slice(i, i + 500);
    await db.run(`INSERT INTO eventos(ean,${COLS}) VALUES ${parte.map(() => `('1',${COLS.map(() => '?')})`)}`, parte.flatMap(e => COLS.map(c => e[c])));
  }
}
// ronda em linha reta: um lote por endereço, um endereço a cada `passo` segundos, todos na mesma gôndola
const linha = (n, passo = 60, de = 0, o = {}) => Array.from({ length: n }, (_, i) => ev(i % 2 ? '1-A-2' : '1-A-1', de + i * passo, { lote_id: 100 + i, ...o }));
const sabe = async () => T.aprender(await obter());

test('poucos dados: diz quantas faltam e não inventa número', async () => {
  assert.deepEqual(await sabe(), { ligado: true, sabe: false, intervalos: 0, minimo: 30, descartados: { pausa: 0, rajada: 0, desfeito: 0, relogio: 0 }, faltam: 30 });
  await grava(linha(30));
  const r = await sabe();
  assert.equal(r.sabe, false);
  assert.equal(r.faltam, 1);
  assert.equal('endereco_s' in r, false);
  for (const x of [await T.cabe(await obter(), { minutos: 15 }), await T.cabe(await obter(), {}), await T.estimar(await obter(), { enderecos: [{ endereco: '1-A-1', lotes: 1 }] })]) {
    assert.deepEqual(x, { ligado: true, sabe: false, faltam: 1 });
  }
});

test('conta à mão: 10 s por lote, 30 s na mesma gôndola e 90 s ao trocar', async () => {
  // gôndola 1 e 2, 4 endereços seguidos em cada; endereço com 3 lotes, lidos de 10 em 10 s
  const lista = [];
  let s = 0, lote = 0;
  for (let k = 0; k < 40; k++) {
    const g = Math.floor(k / 4) % 2 + 1, end = `${g}-A-${k % 4 + 1}`;
    s += (k % 4 === 0 ? 90 : 30) + 10;                       // caminhada + primeiro lote
    for (let i = 0; i < 3; i++) lista.push(ev(end, s + i * 10, { lote_id: ++lote }));
    s += 20;
  }
  await grava(lista);
  const r = await sabe();
  assert.equal(r.intervalos, 39);
  assert.equal(r.por_lote_s, 10);
  assert.equal(r.mesma_gondola_s, 30);
  assert.equal(r.outra_gondola_s, 90);
  assert.equal(r.endereco_s, 60);                            // 30 + 3×10
  // 4 endereços, 3 lotes, mesma gôndola: troca na chegada (90+30) + 3×(30+30) = 300 s
  const e = await T.estimar(await obter(), { enderecos: [1, 2, 3, 4].map(n => ({ endereco: `1-A-${n}`, lotes: 3 })) });
  assert.deepEqual(e, { ligado: true, sabe: true, minutos_estimados: 5, de: 5, ate: 5 });
});

test('pausa de almoço e rajada ficam de fora; a conta não muda', async () => {
  await grava([...linha(20), ...linha(20, 60, 20 * 60 + 3600), ev('2-A-1', 5000 + 3600, { lote_id: 1 }), ev('2-A-2', 5001 + 3600, { lote_id: 2 })]);
  const r = await sabe();
  assert.equal(r.descartados.pausa, 2);                      // o almoço e a volta para a gôndola 2
  assert.equal(r.descartados.rajada, 1);
  assert.equal(r.endereco_s, 60);
  assert.equal(r.corte_s, 300);
});

test('dois aparelhos alternando no mesmo minuto não se misturam', async () => {
  const outro = Array.from({ length: 31 }, (_, i) => ev(i % 2 ? '7-B-2' : '7-B-1', 7 + i * 60, { lote_id: 500 + i, operador: 'JOAO' }));
  const juntos = [...linha(31), ...outro].sort((a, b) => a.ts.localeCompare(b.ts));
  await grava(juntos);
  const r = await sabe();
  assert.equal(r.intervalos, 60);
  assert.equal(r.endereco_s, 60);                            // misturados daria 7 s e 53 s
});

test('sem rede: leituras enviadas juntas horas depois valem pela hora da pessoa', async () => {
  const chegada = iso(6 * 3600);
  await grava(linha(31, 45).map(e => ({ ...e, recebido_em: chegada })));
  const r = await sabe();
  assert.equal(r.intervalos, 30);
  assert.equal(r.endereco_s, 45);
});

test('relógio errado: hora adiantada ou voltando no tempo descarta a sequência daquele dia', async () => {
  const db = await obter();
  await grava(linha(31).map((e, i) => (i === 5 ? { ...e, recebido_em: iso(-600) } : e)));
  let r = await sabe();
  assert.equal(r.intervalos, 0);
  assert.equal(r.descartados.relogio, 31);
  await db.run('DELETE FROM eventos');
  await grava([...linha(31, 60, 3600), ...linha(3, 60, 0), ...linha(31, 60, 3 * 86400, { operador: 'JOAO' })]);
  r = await sabe();
  assert.equal(r.intervalos, 30);                            // só a do outro aparelho, em outro dia
});

test('relógio errado antes da meia-noite descarta só aquele dia da loja', async () => {
  const de = 11 * 3600 + 45 * 60;    // 23h45 em São Paulo; 15 eventos antes e 16 depois da meia-noite
  await grava(linha(31, 60, de).map((e, i) => i === 5 ? { ...e, recebido_em: iso(de - 600) } : e));
  const r = await sabe();
  assert.equal(r.descartados.relogio, 15);
  assert.equal(r.intervalos, 15);   // visitas do dia válido seguinte não foram descartadas
});

test('desfeito, importado, histórico, layout, mudança de endereço e trabalho que não é ronda ficam de fora', async () => {
  const fora = [
    ...linha(40, 60, 2 * 86400, { desfeito: 1 }),
    ...linha(40, 60, 3 * 86400, { historico: 1 }),
    ...linha(40, 60, 4 * 86400, { tipo: 'IMPORT', motivo: null }),
    ...linha(40, 60, 5 * 86400, { grupo: 'plano-9' }),
    ...linha(40, 60, 6 * 86400, { tipo: 'RECEBIMENTO', motivo: null }),
    ...linha(40, 60, 7 * 86400, { motivo: 'Validade: conferido' }),
  ];
  await grava(fora);
  assert.equal((await sabe()).intervalos, 0);
  await (await obter()).run('DELETE FROM eventos');
  // no meio da ronda a pessoa muda um item para longe: a entrada no destino não vira visita
  await grava([...linha(31), ev('1-A-1', 10 * 60 + 5, { tipo: 'TRANSF_SAIDA', motivo: '9-A-1', lote_id: 110 }), ev('9-A-1', 10 * 60 + 5, { tipo: 'TRANSF_ENTRADA', motivo: '1-A-1', lote_id: 111 })].sort((a, b) => a.ts.localeCompare(b.ts)));
  const r = await sabe();
  assert.equal(r.intervalos, 30);
  assert.equal(r.mesma_gondola_s, 60);
});

test('várias leituras no mesmo endereço são uma visita só; lote repetido conta uma vez', async () => {
  const lista = [];
  for (let k = 0; k < 31; k++) {
    const end = k % 2 ? '1-A-2' : '1-A-1';
    for (let i = 0; i < 5; i++) lista.push(ev(end, k * 100 + i * 2, { lote_id: k * 10 + i }));
    lista.push(ev(end, k * 100 + 9, { lote_id: k * 10 + 4, tipo: 'ETIQUETA', motivo: 'Etiquetado 20%' }));
  }
  await grava(lista);
  const r = await sabe();
  assert.equal(r.intervalos, 30);
  assert.equal(r.outra_gondola_s, null);                     // nunca trocou de gôndola: não inventa
  assert.equal(r.por_lote_s, 2);
  assert.equal(r.endereco_s, 100);
  assert.equal(r.mesma_gondola_s, 90);                       // 100 menos 5 lotes de 2 s
});

async function loja(qtd, { gondolas = 4 } = {}) {
  const db = await obter();
  for (let i = 0; i < qtd; i++) {
    const ean = String(7890000000000 + i), end = `${i % gondolas + 1}-${i % 2 ? 'A' : 'B'}-${i % 5 + 1}`;
    await db.run('INSERT INTO produtos(ean,ean_key,nome,preco) VALUES(?,?,?,?)', [ean, ean, 'P' + i, 10 + i]);
    await db.run('INSERT INTO lotes(ean,lote,validade,endereco,qtd,atualizado_em) VALUES(?,?,?,?,?,?)', [ean, 'L' + i, '2027-06-01', end, 3, iso(0)]);
  }
}

test('cabe: os endereços são os da ronda de sempre, o tempo cresce com a quantidade e 5 é o mínimo', async () => {
  const db = await obter();
  await grava(linha(61));
  await loja(90, { gondolas: 9 });
  const dez = await T.cabe(db, { minutos: 10 });
  assert.equal(dez.cabe, true);
  assert.ok(dez.n >= 9 && dez.n <= 10, String(dez.n));
  assert.ok(dez.minutos_estimados <= 10 && dez.de <= dez.minutos_estimados && dez.ate >= dez.minutos_estimados);
  const real = (await S.ronda(db, { n: dez.n })).enderecos;
  assert.equal(real.length, dez.enderecos);
  const so = await T.estimar(db, { enderecos: real });
  assert.equal(so.minutos_estimados, dez.minutos_estimados);
  const vinte = await T.cabe(db, { minutos: '20' });
  assert.ok(vinte.n > dez.n);
  const curto = await T.cabe(db, { minutos: 2 });
  assert.equal(curto.cabe, false);
  assert.equal(curto.n, null);
  assert.equal(curto.minimo.enderecos, 5);
  assert.ok(curto.minimo.ate >= 5);
  const muito = await T.cabe(db, { minutos: 480 });
  assert.equal(muito.n, Math.min(60, (await S.ronda(db, { n: 60 })).enderecos.length));
});

test('setores limitam a lista; loja com menos de 5 endereços e loja vazia', async () => {
  const db = await obter();
  await grava(linha(61));
  assert.deepEqual(await T.cabe(db, { minutos: 15 }), { ligado: true, sabe: true, nada: true });
  await loja(40);
  const r = await T.cabe(db, { minutos: 480, setores: ['1-B'] });
  assert.equal(r.enderecos, (await S.ronda(db, { n: 60, setores: ['1-B'] })).enderecos.length);
  assert.ok(r.enderecos < (await T.cabe(db, { minutos: 480 })).enderecos);
  assert.deepEqual(await T.cabe(db, { minutos: 480, setores: ['99-A'] }), { ligado: true, sabe: true, nada: true });
  await db.run('DELETE FROM lotes');
  await db.run("INSERT INTO lotes(ean,lote,validade,endereco,qtd,atualizado_em) VALUES('7890000000000','X','2027-06-01','1-A-1',1,?)", [iso(0)]);
  const um = await T.cabe(db, { minutos: 15 });
  assert.deepEqual([um.n, um.enderecos], [5, 1]);
  const c = await T.caber(db, { minutos: 15, enderecos: (await S.ronda(db, {})).enderecos });
  assert.equal(c.enderecos, 1);
});

test('minutos e listas absurdos são recusados', async () => {
  const db = await obter();
  for (const m of [0, -5, 481, 1e9, 1.5, NaN, '', 'dez', '15min', '1e3', ' 15', {}, []]) await assert.rejects(T.cabe(db, { minutos: m }), e => e.status === 400, String(m));
  for (const enderecos of [undefined, [], 'x', Array(61).fill({ endereco: '1-A-1' })]) await assert.rejects(T.estimar(db, { enderecos }), e => e.status === 400);
});

test('desligado (padrão): nada é calculado', async () => {
  const db = await obter();
  await db.run('DELETE FROM config');
  await grava(linha(61));
  const off = { ligado: false, sabe: false };
  assert.deepEqual(await T.aprender(db), off);
  assert.deepEqual(await T.cabe(db, { minutos: 15 }), off);
  assert.deepEqual(await T.cabe(db, {}), off);
  assert.deepEqual(await T.estimar(db, { enderecos: [{ endereco: '1-A-1' }] }), off);
  assert.deepEqual(await T.caber(db, { minutos: 15, enderecos: [] }), off);
});

const rota = url => C.ROTAS.find(r => r[0] === 'GET' && r[1].test(url));
const chama = async (url, q = '') => rota(url)[3]({ db: await obter(), q: new URLSearchParams(q) });

test('permissão: a pergunta é para quem está logado, o quadro é só do administrador', () => {
  assert.deepEqual(rota('/api/ciclo/tempo/cabe')[2], {});
  assert.equal(rota('/api/ciclo/tempo')[2].admin, true);
});

test('nenhuma resposta traz nome, hora ou tempo por pessoa, e nada é gravado', async () => {
  const db = await obter();
  await grava([...linha(40), ...linha(40, 120, 86400, { operador: 'JOAO' })]);
  await loja(30);
  const foto = () => db.get('SELECT (SELECT COUNT(*) FROM eventos) e, (SELECT COUNT(*) FROM lotes) l, (SELECT SUM(qtd) FROM lotes) q, (SELECT COUNT(*) FROM produtos) p, (SELECT COUNT(*) FROM config) c');
  const antes = await foto();
  const respostas = [await chama('/api/ciclo/tempo'), await chama('/api/ciclo/tempo/cabe', 'minutos=15'), await chama('/api/ciclo/tempo/cabe'), await T.aprender(db), await T.estimar(db, { enderecos: [{ endereco: '1-A-1', lotes: 2 }] })];
  assert.equal(respostas[0].sabe, true);
  assert.equal(respostas[0].exemplos.length, 2);
  assert.doesNotMatch(JSON.stringify(respostas), /maria|joao|operador|pessoa|usuario|ranking|\d{4}-\d{2}-\d{2}T/i);
  assert.deepEqual(await foto(), antes);
  assert.deepEqual(T.SCHEMA, []);
  // trocar os nomes entre si não muda resposta nenhuma
  await db.run("UPDATE eventos SET operador = CASE operador WHEN 'MARIA' THEN 'ZE' ELSE 'ANA' END");
  assert.deepEqual(await chama('/api/ciclo/tempo'), respostas[0]);
});

// Loja de mentira com ritmo conhecido: caminhada, leitura por lote, dia mais lento ou mais rápido, ruído e paradas.
function simulada(semente) {
  let x = semente;
  const acaso = () => { x = (x * 48271) % 2147483647; return x / 2147483647; };
  const normal = () => Math.sqrt(-2 * Math.log(acaso() + 1e-12)) * Math.cos(2 * Math.PI * acaso());
  // uma ronda: devolve os eventos e quanto levou sem contar paradas
  return (enderecos, inicio, { paradas = false } = {}) => {
    const dia = Math.exp(0.15 * normal()), eventos = [];
    let s = inicio, levou = 0, antes = null;
    for (const e of enderecos) {
      const mesma = antes && antes.split('-')[0] === e.endereco.split('-')[0];
      const passo = [(mesma ? 25 : 60), ...Array(e.lotes).fill(15)].map(t => t * dia * Math.exp(0.4 * normal()));
      if (paradas && acaso() < 0.05) s += 1800;
      s += passo[0]; levou += passo[0];
      for (let i = 0; i < e.lotes; i++) { s += passo[i + 1]; levou += passo[i + 1]; eventos.push(ev(e.endereco, s, { lote_id: eventos.length + Math.round(inicio) })); }
      antes = e.endereco;
    }
    return { eventos, levou };
  };
}
const percurso = (acaso, n) => Array.from({ length: n }, () => ({ endereco: `${1 + Math.floor(acaso() * 4)}-A-${1 + Math.floor(acaso() * 5)}`, lotes: 1 + Math.floor(acaso() * 4) }))
  .sort((a, b) => a.endereco.localeCompare(b.endereco)).filter((e, i, v) => !i || e.endereco !== v[i - 1].endereco);

test('estimativa contra 400 rondas simuladas', async () => {
  const db = await obter(), ronda = simulada(7);
  let y = 11;
  const acaso = () => { y = (y * 48271) % 2147483647; return y / 2147483647; };
  const historico = [];
  for (let d = 0; d < 9; d++) historico.push(...ronda(percurso(acaso, 25), d * 86400, { paradas: true }).eventos);
  await grava(historico);
  let dentro = 0, abaixo = 0, erro = [];
  const N = 400;
  for (let k = 0; k < N; k++) {
    const lista = percurso(acaso, 5 + Math.floor(acaso() * 30));
    const e = await T.estimar(db, { enderecos: lista });
    const min = ronda(lista, 0).levou / 60;
    if (min >= e.de && min <= e.ate) dentro++;
    if (min <= e.minutos_estimados) abaixo++;
    erro.push(Math.abs(min - e.minutos_estimados) / min);
  }
  erro.sort((a, b) => a - b);
  console.log(`# dentro da faixa: ${dentro}/${N} (${(dentro / N * 100).toFixed(1)}%); até o estimado: ${(abaixo / N * 100).toFixed(1)}%; erro típico: ${(erro[N / 2] * 100).toFixed(1)}%`);
  assert.ok(dentro / N >= 0.7 && dentro / N <= 0.95, String(dentro));
});

test('30 mil eventos: mede em tempo de tela', async () => {
  const db = await obter();
  const lista = [];
  for (let i = 0; i < 30000; i++) lista.push(ev(`${i % 9 + 1}-A-${i % 5 + 1}`, Math.floor(i / 3000) * 86400 + (i % 3000) * 20, { lote_id: i, operador: 'OP' + (i % 3000 < 1500 ? 1 : 2) }));
  await grava(lista);
  await loja(300, { gondolas: 9 });
  let t = performance.now();
  assert.equal((await T.aprender(db)).sabe, true);
  const a = performance.now() - t;
  t = performance.now();
  assert.equal((await T.cabe(db, { minutos: 15 })).cabe, true);
  const c = performance.now() - t;
  console.log(`# 30 mil eventos: aprender ${Math.round(a)} ms, cabe ${Math.round(c)} ms`);
  assert.ok(a < 5000 && c < 8000);
});

// ---------- tela ----------
function tela(respostas, { online = true } = {}) {
  const pedidos = [], no = () => ({ dataset: {}, textContent: '', value: '', ouvintes: {}, addEventListener(t, f) { this.ouvintes[t] = f; }, setAttribute(k, v) { this[k] = v; }, blur() {} });
  const chips = [10, 15, 20, 30].map(m => ({ ...no(), dataset: { min: String(m) } })), saida = no(), outro = no(), caixa = no();
  const el = {
    html: '', isConnected: true,
    set innerHTML(h) { this.html = h; }, get innerHTML() { return this.html; },
    get firstElementChild() { return this.html ? caixa : null; },
    querySelector: s => (s === '.tmp-saida' ? saida : outro), querySelectorAll: () => chips,
  };
  const ctx = { navigator: { onLine: online }, module: { exports: {} }, api: async url => { pedidos.push(url); const r = respostas(url); if (r instanceof Error) throw r; return r; } };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../public/ciclo/tempo.js'), 'utf8'), ctx);
  const toca = m => caixa.ouvintes.click({ target: { closest: () => chips.find(b => b.dataset.min === String(m)) }, stopPropagation() {} });
  const digita = v => { outro.value = v; outro.ouvintes.change(); };
  return { M: ctx.module.exports, el, saida, outro, caixa, chips, pedidos, toca, digita };
}
const espera = () => new Promise(ok => setImmediate(ok));
const BOM = { ligado: true, sabe: true, cabe: true, n: 14, enderecos: 14, pedido: 15, de: 12, ate: 18 };

test('tela: calada se desligado, sem histórico, sem rede ou com erro', async () => {
  for (const r of [{ ligado: false, sabe: false }, { ligado: true, sabe: false, faltam: 3 }, new Error('500')]) {
    const t = tela(() => r);
    await t.M.montar(t.el, {}).pronto;
    assert.equal(t.el.html, '');
  }
  const t = tela(() => BOM, { online: false });
  await t.M.montar(t.el, {}).pronto;
  assert.deepEqual([t.el.html, t.pedidos.length], ['', 0]);
  t.M.montar(null, {}).refazer();
});

test('tela: escolher avisa o Coletor, mostra a faixa e não rouba o foco', async () => {
  let atual = BOM;
  const t = tela(() => atual), escolhidos = [];
  const w = t.M.montar(t.el, { aoEscolher: n => escolhidos.push(n), setores: () => ['1-A', '2-B'] });
  await w.pronto;
  assert.match(t.el.html, /Quanto tempo você tem\?/);
  assert.doesNotMatch(t.el.html, /autofocus/);
  t.toca(15); await espera();
  assert.equal(t.pedidos.at(-1), '/api/ciclo/tempo/cabe?minutos=15&setores=1-A%2C2-B');
  assert.deepEqual(escolhidos, [14]);
  assert.equal(t.saida.textContent, 'Cabem uns 14 endereços. Em 8 de cada 10 vezes leva de 12 a 18 min, sem contar paradas.');
  let impediu = false;
  t.caixa.ouvintes.mousedown({ target: { closest: () => t.chips[0] }, preventDefault: () => { impediu = true; } });
  assert.equal(impediu, true);
  atual = { ligado: true, sabe: true, cabe: false, pedido: 2, minimo: { enderecos: 5, de: 4, ate: 7 } };
  t.digita('2'); await espera();
  assert.equal(t.saida.textContent, 'Nem 5 endereços cabem em 2 min. Em 8 de cada 10 vezes leva de 4 a 7 min.');
  assert.deepEqual(escolhidos, [14, null]);
  const antes = t.pedidos.length;
  for (const v of ['7891234567895', '0', '999', 'abc']) t.digita(v.slice(0, 13));
  assert.equal(t.pedidos.length, antes);                     // código de barras digitado ali não vira consulta
  assert.equal(t.saida.textContent, 'Digite de 1 a 480 minutos.');
  atual = new Error('sem rede');
  t.toca(30); await espera();
  assert.equal(t.saida.textContent, '');
});
