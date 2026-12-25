'use strict';
// SF-050: o que o primeiro ensaio em celular mostrou (vídeo de 25/12/2026). Leitura sem rede de produto sem cadastro não pode ficar sem saída.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const le = f => fs.readFileSync(path.join(__dirname, '../public/' + f), 'utf8');
const EAN = '7891000000017';

// Só o objeto Fila, com o servidor recusando EAN sem nome como o de verdade.
function fila({ antigo, dados = {}, S = { login: true, op: 'ANA', identificado: true } } = {}) {
  const pedidos = [], avisos = [], box = { hidden: true, innerHTML: '' }, cadastrados = new Set();
  const api = async (u, o = {}) => {
    pedidos.push([u, o.body, o.operadorFila]);
    if (u === '/api/produtos/codigo-novo') { if (antigo) throw Object.assign(new Error('rota ausente'), { status: 404 }); cadastrados.add(o.body.de); return { ok: true }; }
    if (o.body.nome) cadastrados.add(o.body.ean);
    if (!cadastrados.has(o.body.ean)) throw Object.assign(new Error('EAN não cadastrado — informe o nome para cadastrar'), { status: 422, dados: { erro: 'x' } });
    return { ok: true };
  };
  const ctx = { S, api, navigator: { onLine: true }, toast: t => avisos.push(t), esc: String, irPara() {}, location: { pathname: '/', hash: '' }, setTimeout: f => { f(); }, clearTimeout() {}, $: q => (q === '#rejeitados' ? box : null),
    lsGet: (k, d) => structuredClone(dados[k] ?? d), localStorage: { setItem: (k, v) => { dados[k] = JSON.parse(v); } } };
  const src = le('coletor.js'); const F = vm.runInNewContext(src.slice(0, src.indexOf('const Coletor =')) + '\nFila', ctx);
  return { F, dados, pedidos, avisos, box };
}
const leitura = (id, mais = {}) => ({ client_id: id, tipo: 'RECEBIMENTO', ean: EAN, qtd: 1, lote: 'L', validade: '2030-01-01', endereco: '1-A-1', operador: 'ANA', ...mais });

test('leitura recusada por falta de cadastro oferece cadastrar, e não só tentar de novo', async () => {
  const f = fila({ dados: { fila: [leitura('a')] } });
  await f.F.enviar();
  assert.equal(f.dados.rejeitados.length, 1); assert.deepEqual(f.dados.fila, []);
  assert.match(f.box.innerHTML, /data-cadastra="a"[^>]*>Cadastrar e enviar/); assert.doesNotMatch(f.box.innerHTML, /data-refaz/);
  assert.match(f.box.innerHTML, /data-descarta="a"/);
  assert.ok(f.avisos.some(t => /Falta cadastrar/.test(t)));
});

test('cadastrar envia a mesma leitura, uma vez, com o nome; as outras do mesmo produto vão junto', async () => {
  const f = fila({ dados: { fila: [leitura('a'), leitura('b'), leitura('c', { operador: 'BIA' })] } });
  f.dados.rejeitados = [{ body: leitura('c', { operador: 'BIA' }), erro: 'EAN não cadastrado — informe o nome para cadastrar' }]; f.dados.fila = [leitura('a'), leitura('b')];
  await f.F.enviar(); f.pedidos.length = 0;
  await f.F.cadastra(leitura('a'), { tipo: 'novo', nome: 'Livro', categoria: undefined, marca: undefined, preco: 10 });
  assert.deepEqual(f.pedidos.map(p => [p[1].client_id, p[1].nome]), [['a', 'Livro'], ['b', undefined]]);
  assert.equal(f.pedidos[0][1].preco, 10);
  assert.deepEqual(f.dados.fila, []); assert.deepEqual(f.dados.rejeitados.map(r => r.body.client_id), ['c'], 'a leitura de outra pessoa espera por ela');
});

test('mesmo produto com outro código liga o código; código errado só corrige a leitura', async () => {
  const f = fila({ dados: { fila: [leitura('a')] } }); await f.F.enviar(); f.pedidos.length = 0;
  await f.F.cadastra(leitura('a'), { tipo: 'mesmo', para: '1' });
  assert.deepEqual(f.pedidos.map(p => p[0]), ['/api/produtos/codigo-novo', '/api/leituras']); assert.deepEqual(f.dados.rejeitados, []);
  assert.equal(f.pedidos[0][2], 'ANA');
  const velho = fila({ antigo: true, dados: { fila: [leitura('a')] } });
  await velho.F.enviar();
  velho.pedidos.length = 0;
  await assert.rejects(velho.F.cadastra(leitura('a'), { tipo: 'mesmo', para: '1' }), { status: 404 });
  assert.deepEqual(velho.pedidos.map(p => p[0]), ['/api/produtos/codigo-novo']);
  assert.equal(velho.dados.rejeitados[0].body.client_id, 'a');
  const g = fila({ dados: { fila: [leitura('a')] } }); await g.F.enviar(); g.pedidos.length = 0;
  await g.F.cadastra(leitura('a'), { tipo: 'erro', para: '789' });
  assert.equal(g.pedidos[0][1].ean, '789'); assert.equal(g.pedidos[0][1].client_id, 'a');
});

test('descartar uma leitura sempre pergunta e diz o que se perde', () => {
  const src = le('coletor.js'), i = src.indexOf("$('#rejeitados').addEventListener"), trecho = src.slice(i, src.indexOf('// entrada', i));
  assert.match(trecho, /if \(b\.dataset\.descarta && !confirm\(/); assert.match(trecho, /não vai entrar no estoque/);
});

test('catálogo já baixado e vazio não faz o app supor que o produto existe', () => {
  assert.match(le('coletor.js'), /cadastrado: !!cat \|\| \(Catalogo\.tamanho\(\) === 0 && !lsGet\('catQuando', 0\)\)/);
});

test('sem rede no aparelho, uma consulta falha na hora em vez de repetir', async () => {
  const roda = async onLine => {
    let n = 0; const nada = () => null;
    const ctx = { localStorage: { getItem: nada, setItem() {}, removeItem() {} }, window: { addEventListener() {} }, navigator: { onLine }, location: { pathname: '/', hash: '' }, matchMedia: () => ({ matches: false, addEventListener() {} }),
      document: { addEventListener() {}, querySelector: nada, querySelectorAll: () => [], getElementById: nada, documentElement: { dataset: {}, classList: { toggle() {}, add() {} } } }, setTimeout: f => { f(); }, clearTimeout() {}, AbortController, Intl, URL, fetch: async () => { n++; throw new Error('x'); } };
    const api = vm.runInNewContext(le('common.js') + '\napi', ctx);
    await assert.rejects(api('/api/eu'), e => e.rede === true); return n;
  };
  assert.equal(await roda(false), 1); assert.equal(await roda(true), 3);
});
