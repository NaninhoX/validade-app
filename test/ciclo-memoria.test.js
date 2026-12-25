'use strict';
// V-69 Memória do que Não Funcionou (SF-035).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), http = require('node:http'), vm = require('node:vm');
process.env.PGLITE_DIR = 'memory://';
for (const v of ['DATABASE_URL', 'POSTGRES_URL', 'VERCEL', 'STOCKFLOW_LOJA', 'SESSION_SECRET', 'ADMIN_INICIAL', 'ANTHROPIC_API_KEY']) delete process.env[v];
process.env.REQUIRE_LOGIN = '1';
const { obter } = require('../lib/db');
const M = require('../lib/ciclo/memoria');
const { handler } = require('../lib/app');
const A = require('../lib/auth');

let server, base;
test.before(async () => {
  server = http.createServer((q, s) => handler(q, s, {}));
  await new Promise(ok => server.listen(0, '127.0.0.1', ok));
  base = 'http://127.0.0.1:' + server.address().port;
});
test.after(async () => { server.close(); await (await obter()).close(); });

let seq = 0;
const disputa = (x = {}) => ({ client_id: 'd' + ++seq, campo: 'peso_nunca', antes: 3, testado: 4, regra_versao: 1, resultado: 'igual',
  numeros: { antes: { casos: 30, achados: 10 }, testado: { casos: 30, achados: 8 } }, texto: 'Dar mais peso a produto nunca contado', motivo: 'Sem diferença', por: 'ANA', ...x });
const guarda = async d => { const db = await obter(); return db.tx(t => M.guardar(t, d)); };
const total = async () => Number((await (await obter()).get('SELECT COUNT(*) AS n FROM ciclo_memoria')).n);
const testada = async (campo, v, regra = 1) => M.jaTestada(await obter(), { campo, valor: v, regra_versao: regra });

test('guarda, repete sem duplicar e recusa o mesmo código com outro conteúdo', async () => {
  const d = disputa(), a = await guarda(d), n = await total();
  assert.equal(a.duplicado, false);
  assert.deepEqual(a.registro.numeros.testado, { casos: 30, achados: 8 });
  assert.equal(a.registro.pedido, undefined);
  const b = await guarda({ ...d, por: 'BIA' });
  assert.equal(b.duplicado, true);
  assert.equal(b.registro.id, a.registro.id);
  assert.equal(b.registro.por, 'ANA');
  await assert.rejects(guarda({ ...d, testado: 5 }), e => e.status === 409);
  await assert.rejects(guarda({ ...d, motivo: 'outro' }), e => e.status === 409);
  assert.equal(await total(), n);
});

test('entradas absurdas são recusadas e nada é gravado', async () => {
  const n = await total(), x = 'x'.repeat(201), lados = a => ({ numeros: { antes: a, testado: { casos: 1, achados: 0 } } });
  const ruins = [{ client_id: '' }, { client_id: 7 }, { client_id: 'a b' }, { client_id: x }, { resultado: 'melhor' }, { resultado: null },
    { campo: 'Peso' }, { campo: "a'; DROP TABLE lotes;--" }, { campo: x }, { campo: null }, { antes: '3' }, { testado: NaN }, { testado: Infinity }, { testado: 1e9 }, { testado: 3 },
    { regra_versao: 0 }, { regra_versao: 1.5 }, { regra_versao: 1e12 }, { numeros: null }, lados(null), lados({ casos: -1, achados: 0 }), lados({ casos: 2, achados: 3 }), lados({ casos: 1.5, achados: 1 }),
    { texto: '   ' }, { texto: x }, { texto: { a: 1 } }, { motivo: '' }, { motivo: x }, { origem: 'outra' }, { origem: 'loja' }, { corrige: -1 }, { corrige: '1' }];
  for (const r of ruins) await assert.rejects(guarda(disputa(r)), e => e.status === 400, JSON.stringify(r));
  for (const d of [null, undefined, 'oi', 5]) await assert.rejects(guarda(d), e => e.status === 400);
  await assert.rejects(M.jaTestada(await obter(), { campo: 'peso', valor: 'muito', regra_versao: 1 }), e => e.status === 400);
  await assert.rejects(M.jaTestada(await obter()), e => e.status === 400);
  assert.equal(await total(), n);
  const ok = await guarda(disputa({ campo: 'peso_limpo', texto: ' a\u0000\n\tb ' }));
  assert.equal(ok.registro.texto, 'a b');
});

test('folga do valor: até 10% do testado, para os dois lados; outro campo não conta', async () => {
  await guarda(disputa({ campo: 'peso_folga' }));
  for (const v of [4, 3.6, 4.4]) assert.ok(await testada('peso_folga', v), String(v));
  for (const v of [3.59, 4.41, 3, -4]) assert.equal(await testada('peso_folga', v), null, String(v));
  assert.equal(await testada('outro_campo', 4), null);
  await guarda(disputa({ campo: 'peso_neg', testado: -2 }));
  assert.ok(await testada('peso_neg', -2.2));
  assert.equal(await testada('peso_neg', 2), null);
  await guarda(disputa({ campo: 'peso_zero', testado: 0 }));
  assert.ok(await testada('peso_zero', 0));
  assert.equal(await testada('peso_zero', 0.01), null);
});

test('volta a valer quando a regra de partida muda ou o teste não respondeu', async () => {
  await guarda(disputa({ campo: 'peso_volta', resultado: 'pior' }));
  assert.equal((await testada('peso_volta', 4)).resultado, 'pior');
  assert.equal(await testada('peso_volta', 4, 2), null);
  for (const resultado of ['sem_resposta', 'interrompida']) {
    await guarda(disputa({ campo: 'peso_' + resultado, resultado }));
    assert.equal(await testada('peso_' + resultado, 4), null);
  }
  await guarda(disputa({ campo: 'peso_volta', resultado: 'interrompida' }));
  assert.ok(await testada('peso_volta', 4), 'um teste parado depois não apaga a reprovação');
});

test('correção é registro novo: o anterior fica igual no banco e deixa de valer', async () => {
  const db = await obter(), velho = (await guarda(disputa({ campo: 'peso_corr' }))).registro;
  const antes = await db.get('SELECT * FROM ciclo_memoria WHERE id=?', [velho.id]);
  const novo = (await guarda(disputa({ campo: 'peso_corr', resultado: 'interrompida', corrige: velho.id }))).registro;
  assert.equal(novo.corrige, velho.id);
  assert.deepEqual(await db.get('SELECT * FROM ciclo_memoria WHERE id=?', [velho.id]), antes);
  assert.equal(await testada('peso_corr', 4), null);
  const vale = (await M.listar(db, { limite: 200 })).map(r => r.id);
  assert.ok(vale.includes(novo.id) && !vale.includes(velho.id));
  assert.ok((await M.listar(db, { limite: 200, todos: true })).some(r => r.id === velho.id));
  await assert.rejects(guarda(disputa({ corrige: velho.id })), e => e.status === 409);
  await assert.rejects(guarda(disputa({ corrige: 999999 })), e => e.status === 404);
  await assert.rejects(guarda({ origem: 'loja', client_id: 'l-corr', texto: 't', motivo: 'm', resultado: 'igual', corrige: novo.id }), e => e.status === 403);
  assert.doesNotMatch(fs.readFileSync(path.join(__dirname, '../lib/ciclo/memoria.js'), 'utf8'), /\b(UPDATE|DELETE FROM|ALTER|DROP)\b/);
});

test('limite da lista aguenta valor absurdo', async () => {
  const db = await obter();
  assert.equal((await M.listar(db, { limite: 1 })).length, 1);
  assert.equal((await M.listar(db, { limite: -5 })).length, 1);
  for (const limite of ['abc', 1e12, null, undefined]) assert.ok((await M.listar(db, { limite })).length <= 200);
});

async function entrar(nome, papel) {
  const db = await obter();
  await A.salvarUsuario(db, { nome, pin: '246810', papel, ativo: true });
  const r = await fetch(base + '/api/login', { method: 'POST', headers: { 'X-Requested-With': 'validade' }, body: JSON.stringify({ nome, pin: '246810' }) });
  const cookie = r.headers.get('set-cookie').split(';')[0];
  return (metodo, corpo) => fetch(base + '/api/ciclo/memoria', { method: metodo, headers: { cookie, 'X-Requested-With': 'validade' }, body: corpo })
    .then(async x => ({ status: x.status, d: await x.json() }));
}
const retrato = async db => {
  const tabelas = (await db.all("SELECT table_name AS n FROM information_schema.tables WHERE table_schema='public' ORDER BY 1")).map(r => r.n).filter(n => n !== 'ciclo_memoria');
  assert.ok(tabelas.includes('lotes') && tabelas.includes('eventos'));
  const tudo = {};
  for (const n of tabelas) tudo[n] = (await db.all(`SELECT * FROM ${n}`)).map(r => JSON.stringify(r)).sort();
  return tudo;
};

test('só administrador lê e anota; anotação da loja não leva número e não mexe em mais nada', async () => {
  const db = await obter(), gerente = await entrar('GERENTE', 'admin'), outro = await entrar('BALCAO', 'operador');
  const antes = await retrato(db), n = await total();
  const nota = { client_id: 'loja-1', texto: 'Ronda só de manhã', resultado: 'igual', motivo: 'Ninguém conseguiu cumprir' };
  assert.equal((await outro('GET')).status, 403);
  assert.equal((await outro('POST', JSON.stringify(nota))).status, 403);
  assert.equal((await fetch(base + '/api/ciclo/memoria')).status, 401);
  assert.equal(await total(), n);
  const a = await gerente('POST', JSON.stringify({ ...nota, origem: 'disputa', campo: 'peso', testado: 9, numeros: { antes: 1 }, por: 'X' }));
  assert.equal(a.status, 200);
  const { origem, campo, valor_testado, numeros, por } = a.d.registro;
  assert.deepEqual({ origem, campo, valor_testado, numeros, por }, { origem: 'loja', campo: null, valor_testado: null, numeros: null, por: 'GERENTE' });
  assert.equal((await gerente('POST', JSON.stringify(nota))).d.duplicado, true);
  assert.equal((await gerente('POST', JSON.stringify({ ...nota, motivo: 'outro' }))).status, 409);
  for (const c of ['null', '[]', '{}', '"oi"', '{quebrado']) assert.equal((await gerente('POST', c)).status, 400, c);
  assert.equal(await total(), n + 1);
  const g = await gerente('GET');
  assert.equal(g.d.itens[0].texto, 'Ronda só de manhã');
  assert.equal(g.d.ha_mais, false);
  const depois = await retrato(db);
  for (const k of Object.keys(antes)) if (k !== 'usuarios') assert.deepEqual(depois[k], antes[k], k);   // usuarios: o login marca o acesso
});

function tela(api) {
  let secao, n = 0;
  const avisos = [], recargas = [];
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../public/ciclo/memoria.js'), 'utf8'),
    { Aprender: { secao: s => { secao = s; }, carrega: async id => { recargas.push(id); } }, api, esc, toast: m => avisos.push(m), uuid: () => 'u' + ++n });
  return { secao, avisos, recargas };
}
function formulario(secao) {
  let enviar;
  const campos = { texto: { value: '' }, resultado: { value: 'igual' }, motivo: { value: '' } }, botao = { disabled: false };
  const f = { elements: campos, querySelector: () => botao, addEventListener: (_, fn) => { enviar = fn; } };
  secao.ligar({ querySelector: () => f });
  return { campos, botao, enviar: () => enviar({ preventDefault() {} }) };
}

test('tela: vazio, frase simples, HTML escapado e erro repassado à página', async () => {
  let resposta = { itens: [], ha_mais: false };
  const { secao } = tela(async () => resposta);
  assert.equal(secao.ordem, 600);
  assert.equal(secao.admin, true);
  assert.match(await secao.html(), /Nada anotado ainda/);
  const base_ = { origem: 'disputa', resultado: 'igual', dia: '2026-12-24', numeros: null };
  resposta = { ha_mais: true, itens: [{ ...base_, texto: 'Dar mais peso a produto nunca contado.', motivo: 'm' },
    { ...base_, origem: 'loja', resultado: 'pior', texto: '<img src=x onerror=1>', motivo: '<script>a</script>' },
    { ...base_, texto: 't', motivo: 'm', numeros: { antes: { casos: 30, achados: 10 }, testado: { casos: 30, achados: 8 } } }] };
  const h = await secao.html();
  assert.match(h, /Dar mais peso a produto nunca contado: não achou mais que a regra atual\. 24\/12\/2026\./);
  assert.match(h, /anotado pela loja/);
  assert.match(h, /10 de 30 visitas/);
  assert.match(h, /50 mais recentes/);
  assert.doesNotMatch(h, /<img|<script|GERENTE|funciona/);
  const erro = tela(async () => { throw Object.assign(new Error('x'), { status: 500 }); });
  await assert.rejects(erro.secao.html());
});

test('tela: toque duplo envia uma vez; nova tentativa usa o mesmo código, conteúdo novo usa outro', async () => {
  const pedidos = [];
  let falhar = true, soltar;
  const t = tela(async (url, o) => { pedidos.push(o.body); await new Promise(ok => { soltar = ok; }); if (falhar) throw new Error('Sem sinal'); return {}; });
  const f = formulario(t.secao);
  await f.enviar();
  assert.equal(pedidos.length, 0, 'vazio não vai');
  f.campos.texto.value = 'Ronda à noite'; f.campos.motivo.value = 'Loja cheia';
  const um = f.enviar();
  assert.equal(f.botao.disabled, true);
  await f.enviar();
  assert.equal(pedidos.length, 1);
  soltar(); await um;
  assert.equal(f.botao.disabled, false);
  assert.equal(f.campos.texto.value, 'Ronda à noite');
  falhar = false;
  let p = f.enviar(); soltar(); await p;
  assert.equal(pedidos[1].client_id, pedidos[0].client_id);
  assert.deepEqual(t.recargas, ['memoria']);
  p = f.enviar(); soltar(); await p;
  assert.notEqual(pedidos[2].client_id, pedidos[1].client_id);
});
