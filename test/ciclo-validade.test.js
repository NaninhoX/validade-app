'use strict';
// V-76 Validade Esperada: o que ensina e o que não ensina, a faixa, a pergunta na tela (janela e rede simuladas) e a taxa de pergunta à toa.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
process.env.PGLITE_DIR = 'memory://';
for (const v of ['DATABASE_URL', 'POSTGRES_URL', 'VERCEL', 'STOCKFLOW_LOJA', 'SESSION_SECRET', 'ADMIN_INICIAL', 'REQUIRE_LOGIN', 'ANTHROPIC_API_KEY', 'APP_TZ']) delete process.env[v];
const { obter } = require('../lib/db');
const S = require('../lib/service');
const U = require('../lib/util');
const C = require('../lib/ciclo');
const V = require('../lib/ciclo/validade');
const ean13 = require('../lib/demo').ean13;

test.after(async () => (await obter()).close());

const em = dias => U.hojeISO(new Date(Date.now() + dias * 864e5));
let n = 0;
const novoEan = () => ean13('789' + String(200000000 + ++n));
const ler = async d => S.leitura(await obter(), { operador: 'ANA', ...d });
const entra = (ean, dias, extra = {}) => ler({ tipo: 'RECEBIMENTO', ean, nome: 'Produto ' + ean, lote: 'L' + ++n, validade: em(dias), endereco: '1-A-1', qtd: 5, ...extra });
const comBase = async (dias = [240, 235, 250, 245, 238]) => { const ean = novoEan(); for (const d of dias) await entra(ean, d); return ean; };
const esp = async (ean, dias) => V.esperada(await obter(), { ean, validade: dias === undefined ? undefined : em(dias) });
const liga = async v => C.mudaChaves(await obter(), { validade: v });
const contagem = async () => (await obter()).get('SELECT (SELECT COUNT(*) FROM eventos) e, (SELECT COALESCE(SUM(qtd),0) FROM lotes) q, (SELECT COUNT(*) FROM lotes) l, (SELECT COUNT(*) FROM produtos) p');

test('desligado (padrão): não sabe, não manda faixas; ligado sem 5 entradas diz quantas faltam', async () => {
  const ean = await comBase();
  assert.deepEqual(await esp(ean, 40), { ligado: false, sabe: false });
  assert.deepEqual(await V.esperadaVarios(await obter(), {}), { ligado: false, faixas: {} });
  await liga(true);
  const pouco = await comBase([240, 240, 240, 240]);
  assert.deepEqual(await esp(pouco, 40), { ligado: true, sabe: false, faltam: 1 });
  assert.equal((await esp(novoEan(), 40)).faltam, 5);
  await assert.rejects(esp(''), e => e.status === 400);
  await assert.rejects(V.esperada(await obter(), { ean, validade: '31/31/2027' }), e => e.status === 400);
});

test('faixa resiste a um valor absurdo; 40 dias foge para menos, vencida também, muito longe para mais; nada é gravado', async () => {
  const ean = await comBase([240, 235, 3000, 250, 245, 238]);
  const antes = await contagem();
  const r = await esp(ean, 40);
  assert.equal(r.sabe, true);
  assert.equal(r.faixas.length, 1);
  assert.ok(r.normal >= 235 && r.normal <= 250, String(r.normal));
  assert.equal(r.informada.fora, 'menos');
  assert.equal((await esp(ean, -3)).informada.fora, 'menos');
  assert.equal((await esp(ean, 900)).informada.fora, 'mais');
  assert.equal((await esp(ean, 200)).informada.fora, null);
  assert.equal((await esp(ean)).informada, null);
  await V.esperadaVarios(await obter(), {}); await V.produtos(await obter());
  assert.deepEqual(await contagem(), antes);
});

test('dia e mês trocados ou ano errado viram possível engano, sem corrigir', () => {
  const f = [{ normal: 240, min: 168, max: 312 }];
  assert.deepEqual(V.avaliar(f, '2027-02-09', '2027-01-01').engano, { tipo: 'dia_mes', validade: '2027-09-02' });
  assert.deepEqual(V.avaliar(f, '2028-09-01', '2027-01-01').engano, { tipo: 'ano', validade: '2027-09-01' });
  assert.deepEqual(V.avaliar(f, '2026-09-01', '2027-01-01').engano, { tipo: 'ano', validade: '2027-09-01' });
  assert.equal(V.avaliar(f, '2027-01-31', '2027-01-01').engano, null);
  assert.equal(V.avaliar(f, '2027-09-01', '2027-01-01').fora, null);
});

test('dois fornecedores com prazos diferentes viram duas faixas; o meio pergunta', () => {
  const f = V.aprender([90, 95, 92, 400, 410, 405, 91]);
  assert.equal(f.length, 2);
  assert.equal(V.avaliar(f, '2027-04-03', '2027-01-01').fora, null);
  assert.equal(V.avaliar(f, '2028-02-10', '2027-01-01').fora, null);
  assert.ok(V.avaliar(f, '2027-09-01', '2027-01-01').fora);
});

test('importado, histórico, folha de papel, desfeito, conferência, a confirmar e repetido no dia não ensinam', async () => {
  const db = await obter(), ean = await comBase([240, 240, 240, 240]);
  const falta = async () => (await esp(ean)).faltam;
  const p = await db.get('SELECT * FROM lotes WHERE ean=? LIMIT 1', [ean]);
  for (const [tipo, hist] of [['IMPORT', 0], ['RECEBIMENTO', 1]]) {
    await db.run('INSERT INTO eventos(ts,tipo,lote_id,ean,lote,validade,endereco,delta,operador,grupo,historico) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
      [U.agoraISO(), tipo, p.id, ean, 'IMP' + hist, em(100), '1-A-1', 3, 'ANA', 'g' + tipo + ean, hist]);
  }
  await entra(ean, 100, { obs: 'Folha FIFO de 01/12/2026' });
  await entra(ean, 101, { client_id: 'conf-abc-n' });
  await entra(ean, 102, { validade: '', validade_confirmar: true });
  const desfeito = await entra(ean, 103);
  await S.desfazer(db, desfeito.grupo, 'ANA');
  assert.equal(await falta(), 1);
  await entra(ean, 240, { lote: p.lote });                  // mesmo lote, mesmo dia: conta uma vez
  assert.equal(await falta(), 1);
  const prov = await entra(ean, 0, { validade: '', validade_confirmar: true, lote: 'PROV' });
  await S.confirmarValidade(db, { lote_id: prov.lote.id, validade: em(200), operador: 'ANA' });
  assert.equal(await falta(), 1, 'confirmada depois continua fora');
  const errada = await entra(ean, 30, { lote: 'ERR' });
  await ler({ tipo: 'AJUSTE', lote_id: errada.lote.id, qtd: 0, motivo: `Corrigido para o lote ERR (${em(230)})` });
  assert.equal(await falta(), 1, 'data trocada pela conferência não ensina');
  await entra(ean, 241);
  assert.equal((await esp(ean)).sabe, true);
});

test('códigos juntados somam as entradas, e o código antigo leva a mesma faixa', async () => {
  const db = await obter(), a = await comBase([240, 241, 242]), b = await comBase([239, 243]);
  await S.vincularCodigo(db, { de: b, para: a, operador: 'ANA' });
  assert.equal((await esp(b)).entradas, 5);
  const { faixas } = await V.esperadaVarios(db, { eans: [b, 'lixo'] });
  assert.ok(faixas[U.eanKey(a)]);
  assert.deepEqual(faixas[U.eanKey(b)], faixas[U.eanKey(a)]);
});

test('lista do administrador conta quem tem base e mostra a última entrada que fugiu; rotas e permissões', async () => {
  const ean = await comBase();
  await entra(ean, 40);
  const r = await V.produtos(await obter());
  assert.ok(r.com_base >= 1);
  assert.ok(r.fogem.some(f => f.ean === ean && f.prazo === 40));
  const rota = p => V.ROTAS.find(x => x[1].test(p));
  assert.deepEqual(V.ROTAS.map(x => x[0]), ['GET', 'GET', 'GET']);
  assert.equal(rota('/api/ciclo/validade/produtos')[2].admin, true);
  assert.equal(rota('/api/ciclo/validade')[2].admin, undefined);
  assert.equal(rota('/api/ciclo/validade/faixas')[2].admin, undefined);
});

// ---------- tela ----------
const HOJE = U.hojeISO();
const FAIXAS = [{ normal: 240, min: 168, max: 312 }];
function aparelho({ resposta, online = true } = {}) {
  const guarda = new Map(), abertas = [], chamadas = [];
  const amb = {
    resposta: resposta || (async url => ({ ligado: true, sabe: true, faixas: FAIXAS, informada: V.avaliar(FAIXAS, new URL(url, 'http://x').searchParams.get('validade'), HOJE) })),
    navigator: { onLine: online },
    lsGet: (k, d) => (guarda.has(k) ? JSON.parse(guarda.get(k)) : d), lsSet: (k, v) => guarda.set(k, JSON.stringify(v)),
    esc: s => String(s ?? '').replace(/</g, '&lt;'), setTimeout, clearTimeout, Intl, URL,
    document: {
      body: { appendChild: d => abertas.push(d) },
      createElement: () => {
        const ouve = {};
        return { ouve, innerHTML: '', setAttribute() {}, showModal() { this.aberta = true; }, focus() { this.focada = true; }, close() { this.aberta = false; }, remove() {},
          addEventListener: (t, f) => { ouve[t] = f; },
          clica(v) { ouve.click({ target: { closest: () => ({ dataset: { v } }) } }); },
          tecla(key, noBotao = false, repeat = false) { let barrada = false; ouve.keydown({ key, repeat, target: { closest: () => (noBotao ? {} : null) }, preventDefault: () => { barrada = true; } }); return barrada; } };
      },
    },
  };
  amb.api = url => { chamadas.push(url); return amb.resposta(url); };
  vm.createContext(amb);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../public/ciclo/validade.js'), 'utf8') + ';this.V = ValidadeEsperada;', amb);
  const espera = async () => { for (let i = 0; i < 200 && !abertas.length; i++) await new Promise(ok => setImmediate(ok)); return abertas[abertas.length - 1]; };
  return { amb, guarda, abertas, chamadas, espera, pergunta: (dias, ean = '7891000') => amb.V.pergunta({ ean, nome: '<b>Ração', validade: em(dias) }) };
}

test('pergunta com texto simples; corrigir devolve false; certa devolve true e não repete no dia', async () => {
  const a = aparelho();
  let p = a.pergunta(40), d = await a.espera();
  assert.match(d.innerHTML, /Confere a data\?/);
  assert.match(d.innerHTML, /Costuma chegar com uns 8 meses; esta vence em 40 dias\./);
  assert.ok(!d.innerHTML.includes('<b>Ração'));
  assert.ok(d.focada);
  d.clica('corrigir');
  assert.equal(await p, false);
  a.abertas.length = 0;
  p = a.pergunta(40); (await a.espera()).clica('certa');
  assert.equal(await p, true);
  a.abertas.length = 0;
  assert.equal(await a.pergunta(40), true);
  assert.equal(a.abertas.length, 0);
  assert.equal(await a.pergunta(200), true);
  p = a.pergunta(-2); d = await a.espera();
  assert.match(d.innerHTML, /já venceu há 2 dias/);
  d.ouve.cancel({ preventDefault() {} });
  assert.equal(await p, false, 'Esc não confirma');
});

test('Enter do leitor não responde sozinho; segunda chamada com a pergunta aberta não grava', async () => {
  const a = aparelho(), p = a.pergunta(40), d = await a.espera();
  assert.equal(d.tecla('Enter'), true, 'Enter fora dos botões');
  d.tecla('7'); d.tecla('8');
  assert.equal(d.tecla('Enter', true), true, 'Enter colado em dígitos, mesmo num botão');
  assert.equal(d.tecla('Enter', true, true), true, 'tecla presa');
  assert.equal(await a.pergunta(40), false);
  assert.equal(a.abertas.length, 1);
  await new Promise(ok => setTimeout(ok, 520));
  assert.equal(d.tecla('Enter', true), false, 'pelo teclado, depois de chegar ao botão, vale');
  d.clica('certa');
  assert.equal(await p, true);
});

test('sem rede usa a faixa guardada; sem faixa, desligado, erro ou demora seguem sem perguntar', async () => {
  const a = aparelho({ resposta: async () => ({ ligado: true, faixas: { 7891000: FAIXAS } }) });
  await a.amb.V.atualiza();
  a.amb.navigator.onLine = false;
  const p = a.pergunta(40, '0007891000');
  (await a.espera()).clica('corrigir');
  assert.equal(await p, false);
  a.abertas.length = 0;
  assert.equal(await a.pergunta(40, '999'), true);
  a.amb.navigator.onLine = true;
  a.amb.resposta = async () => { throw Object.assign(new Error('x'), { rede: true }); };
  const q = a.pergunta(41);
  (await a.espera()).clica('corrigir');
  assert.equal(await q, false, 'rede caiu no meio: usa o guardado');
  a.abertas.length = 0;
  a.amb.resposta = async () => { throw Object.assign(new Error('x'), { status: 500 }); };
  assert.equal(await a.pergunta(40), true);
  a.amb.resposta = () => new Promise(() => {});
  const t = Date.now();
  assert.equal(await a.pergunta(40), true);
  assert.ok(Date.now() - t < 1500, String(Date.now() - t));
  a.amb.resposta = async () => ({ ligado: false, sabe: false });
  assert.equal(await a.pergunta(40), true);
  a.amb.navigator.onLine = false;
  assert.equal(await a.pergunta(40), true, 'desligado apaga o que estava guardado');
  assert.equal(await a.amb.V.pergunta(), true);
  assert.equal(a.abertas.length, 0);
});

// ---------- taxa de pergunta à toa ----------
// Dados sorteados: validade de fábrica de 60 dias a 2 anos; o produto chega com 5% a 15% já gastos mais um atraso de cauda longa;
// um em cada cinco tem dois fornecedores; de 5 a 20 entradas aprendidas; a seguinte é uma chegada normal.
test('pergunta à toa fica abaixo de 5% e os erros grandes são pegos', () => {
  let semente = 76;
  const r = () => (semente = (semente * 48271) % 2147483647) / 2147483647;
  const normal = () => Math.sqrt(-2 * Math.log(r())) * Math.cos(2 * Math.PI * r());
  const casos = 20000, soma = d => new Date(Date.UTC(2027, 0, 1) + d * 864e5).toISOString().slice(0, 10);
  let aToa = 0, aToaCinco = 0, cinco = 0, curtos = 0, anos = 0;
  for (let i = 0; i < casos; i++) {
    const fabrica = [60, 90, 180, 365, 540, 720][Math.floor(r() * 6)];
    const fornecedores = [0.05 + r() * 0.1];
    if (r() < 0.2) fornecedores.push(fornecedores[0] + 0.15 + r() * 0.2);
    const chega = () => {
      const gasto = fornecedores[r() < 0.7 ? 0 : fornecedores.length - 1];
      return Math.max(0, Math.round(fabrica * (1 - gasto - 0.07 * -Math.log(r()) + 0.04 * normal())));
    };
    const qtd = 5 + Math.floor(r() * 16), faixas = V.aprender(Array.from({ length: qtd }, chega));
    const fora = V.avaliar(faixas, soma(chega()), soma(0)).fora;
    if (fora) aToa++;
    if (qtd === 5) { cinco++; if (fora) aToaCinco++; }
    if (V.avaliar(faixas, soma(Math.round(chega() / 6)), soma(0)).fora) curtos++;
    if (V.avaliar(faixas, soma(chega() + 365), soma(0)).fora) anos++;
  }
  const pc = (a, b) => (100 * a / b).toFixed(1) + '%';
  console.log(`pergunta à toa: ${pc(aToa, casos)} (com só 5 entradas: ${pc(aToaCinco, cinco)}); pega prazo 1/6 do normal: ${pc(curtos, casos)}; pega ano a mais: ${pc(anos, casos)}`);
  assert.ok(aToa / casos < 0.05);
  assert.ok(curtos / casos > 0.9);
  assert.ok(anos / casos > 0.9);
});
