'use strict';
// SF-048: pontos da revisão independente. Aparelho dividido por duas pessoas, sessão vencida e câmera aberta.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const le = f => fs.readFileSync(path.join(__dirname, '../public/' + f), 'utf8');
const espera = (id, quem, mais = {}) => ({ conf: 7, metodo: 'POST', url: '/api/conferencias/7/itens', filaId: 'f' + id, autorFila: quem, body: { client_id: id, ean: '1', qtd: 1, operador: quem }, ...mais });
function tela({ api = async () => ({}), confirma = () => true, cad = {}, dados = {}, quem = 'ANA' } = {}) {
  const S = { login: true, op: quem, identificado: true, loja: 'x' }, avisos = [], perguntas = [], sessao = [], pedidos = [], location = { hash: '#/conferencia/7' };
  const ctx = { S, location, avisos, navigator: { onLine: true }, agoraLoja: Date.now, agoraLojaISO: () => new Date().toISOString(), uuid: () => 'u' + Math.random(), window: { addEventListener() {} }, document: {},
    setInterval() {}, setTimeout() {}, toast: t => avisos.push(t), int: String, $: () => null, Catalogo: { get: () => null }, irPara() {}, confirm: t => { perguntas.push(t); return confirma(t); },
    api: async (u, o) => { pedidos.push([o?.method || 'GET', u]); return api(u, o); },
    CadProduto: { abre: async () => ({ tipo: 'novo', nome: 'X' }), decide: async () => ({ modo: 'novo' }), ...cad },
    lsGet: (k, d) => structuredClone(dados[k] ?? d), lsSet: (k, v) => { dados[k] = structuredClone(v); }, localStorage: { setItem: (k, v) => { dados[k] = JSON.parse(v); }, removeItem: k => { delete dados[k]; } },
    Fila: { adiavel: e => !e.status || e.status === 401 || e.status >= 500, atualiza() {}, sessao: v => sessao.push(v), vencida: () => sessao.at(-1) === true } };
  const src = le('conferencias.js').replace('return { burst, lista,', 'return { descartar, cadastraPendentes, decidePendentes, fechar, segueNoServidor, poe: a => { ativo = a; }, camera: v => { cameraAberta = v; }, burst, lista,')
    .replace('  function desenha() {', '  function desenha() { return;');
  return { C: vm.runInNewContext(src + '\nConferencias', ctx), S, dados, avisos, perguntas, sessao, pedidos, location };
}
const conf = (id = 7) => ({ id, c: { id, tipo: 'CONTAGEM', aberta: true }, rows: [{ ean: '1', qtd: 1 }], nomes: {}, histo: [] });

test('A1: descartar conferência numerada é barrado com trabalho de outra pessoa e limpa o que é próprio', async () => {
  const a = tela({ dados: { confPendCad: [espera('b', 'BIA')] } }); a.C.poe(conf());
  await a.C.descartar({ id: 7, tipo: 'CONTAGEM' });
  assert.equal(a.pedidos.length, 0); assert.match(a.avisos[0], /Bia/); assert.equal(a.dados.confPendCad.length, 1);
  const b = tela({ dados: { confPendCad: [espera('a', 'ANA'), espera('z', 'ANA', { conf: 8 })], confRecusadas: [{ o: espera('r', 'ANA'), motivo: 'x', em: 1 }] } }); b.C.poe(conf());
  await b.C.descartar({ id: 7, tipo: 'CONTAGEM' });
  assert.deepEqual(b.pedidos.filter(p => p[0] !== 'GET'), [['DELETE', '/api/conferencias/7']]);
  assert.deepEqual(b.dados.confPendCad.map(o => o.conf), [8]); assert.deepEqual(b.dados.confRecusadas, []); assert.equal(b.location.hash, '#/conferencias');
  const c = tela({ api: async () => { throw Object.assign(new Error('sem rede'), { rede: true }); }, dados: { confPendCad: [espera('a', 'ANA')] } }); c.C.poe(conf());
  await c.C.descartar({ id: 7, tipo: 'CONTAGEM' });
  assert.equal(c.dados.confPendCad.length, 1, 'se o servidor não descartou, nada some do aparelho');
});

test('A2: cadastrar e decidir só mexem no que é da própria pessoa', async () => {
  const a = tela({ dados: { confPendCad: [espera('b', 'BIA'), espera('a', 'ANA'), espera('bd', 'BIA', { decisao: {} }), espera('ad', 'ANA', { decisao: {} })] }, cad: { abre: async () => ({ tipo: 'erro', para: '99' }) } });
  a.C.poe(conf()); await a.C.cadastraPendentes();
  assert.deepEqual(a.dados.confPendCad.map(o => [o.body.client_id, o.body.ean]), [['b', '1'], ['bd', '1']]);
  assert.deepEqual(a.dados.confFila, []);                       // as da ANA subiram, sem ficar atrás das da BIA
  assert.ok(a.avisos.some(t => /Bia/.test(t)));
});

test('A3: sessão vencida ao enviar conferência avisa, não culpa a internet, e o aviso sai quando volta', async () => {
  let vencida = true;
  const a = tela({ api: async () => { if (vencida) throw Object.assign(new Error('Faça login'), { status: 401, dados: { erro: 'Faça login', login: true } }); return {}; }, dados: { confFila: [espera('a', 'ANA')] } });
  a.C.poe(conf()); await a.C.sincronizar();
  assert.deepEqual([a.sessao.at(-1), a.dados.confFila.length], [true, 1]);
  await a.C.fechar();
  assert.ok(a.avisos.some(t => /quando você entrar de novo/.test(t))); assert.ok(!a.avisos.some(t => /quando a internet/.test(t)));
  vencida = false; await a.C.sincronizar();
  assert.deepEqual([a.sessao.at(-1), a.dados.confFila.length], [false, 0]);
});

test('A4: login aceito já guarda quem entrou, mesmo que a rede caia antes do painel', async () => {
  const roda = async guardado => {
    const dados = { eu: guardado, fila: [1] }, els = {}, foi = [];
    const el = id => (els[id] ||= { value: '', textContent: '', hidden: true, classList: { add() {}, remove() {} }, focus() {}, eventos: {}, addEventListener(e, f) { this.eventos[e] = f; } });
    const ctx = { $: el, document: { documentElement: { dataset: {} }, addEventListener() {} }, window: {}, location: { search: '' }, URLSearchParams, irPara: p => foi.push(p), lsGet: (k, d) => dados[k] ?? d, lsSet: (k, v) => { dados[k] = JSON.parse(JSON.stringify(v)); }, ico: () => '',
      api: async u => (u === '/api/login' ? { nome: 'BIA', papel: 'operador' } : { loja: 'norte' }) };
    vm.runInNewContext(le('login.js'), ctx);
    el('#nome').value = 'bia'; el('#pin').value = '246810';
    await el('#f').eventos.submit({ preventDefault() {} });
    return { dados, foi };
  };
  const r = await roda({ loja: 'norte', encerrada: true });
  assert.deepEqual(r.dados.eu, { loja: 'norte', login: true, usuario: { nome: 'BIA', papel: 'operador' }, operadores: [] });
  assert.deepEqual([r.foi, r.dados.fila], [['/'], [1]]);
  assert.equal((await roda(undefined)).dados.eu, undefined);    // primeira vez: a loja só vem do painel
});

test('A5: com a câmera aberta a troca para o número do servidor espera', () => {
  const a = tela({ dados: { confMapa: { Labc: 7 } } }); a.location.hash = '#/conferencia/Labc'; a.C.poe(conf('Labc'));
  a.C.camera(true); assert.equal(a.C.segueNoServidor(), false); assert.equal(a.location.hash, '#/conferencia/Labc');
  a.C.camera(false); assert.equal(a.C.segueNoServidor(), true); assert.equal(a.location.hash, '#/conferencia/7');
});

test('M2: fechar só com leituras recusadas também pergunta, e diz de quem são', async () => {
  const a = tela({ confirma: () => false, dados: { confRecusadas: [{ o: espera('r', 'BIA'), motivo: 'x', em: 1 }] } }); a.C.poe(conf());
  await a.C.fechar();
  assert.match(a.perguntas[0], /1 leitura sem resolver, inclusive de Bia/); assert.equal(a.pedidos.length, 0);
});
