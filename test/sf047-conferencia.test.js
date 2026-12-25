'use strict';
// SF-047 B: dois aparelhos mudando o endereço da mesma conferência. O servidor compara a versão; ninguém sobrescreve sem saber.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
for (const k of ['DATABASE_URL', 'POSTGRES_URL', 'VERCEL', 'SESSION_SECRET', 'STOCKFLOW_LOJA', 'ADMIN_INICIAL', 'REQUIRE_LOGIN', 'DEMO', 'DEMO_INICIAL']) delete process.env[k];
process.env.PGLITE_DIR = 'memory://';
const CF = require('../lib/conferencias');
const { obter } = require('../lib/db');
let db, id;
test.before(async () => { db = await obter(); });
test.after(() => db.close());
test.beforeEach(async () => {
  await db.run('TRUNCATE produtos, lotes, eventos, config, conferencias, conferencia_itens, conferencia_ops RESTART IDENTITY');
  id = (await CF.abrir(db, { tipo: 'CONTAGEM', operador: 'ANA', endereco: '1-A-1' })).id;
});
const muda = d => CF.atualizar(db, id, d);
const conflito = (endereco, versao) => e => {
  assert.equal(e.status, 409); assert.equal(e.dados.endereco_mudou, true);
  assert.deepEqual([e.dados.endereco, e.dados.endereco_versao], [endereco, versao]);
  return true;
};

test('a versão sobe só quando o endereço muda', async () => {
  assert.equal((await CF.obter(db, id)).endereco_versao, 0);
  assert.equal((await muda({ endereco: '1-A-1', endereco_versao: 0 })).endereco_versao, 0);
  assert.equal((await muda({ nota: '123' })).endereco_versao, 0);
  const c = await muda({ endereco: '1-a-2', endereco_versao: 0 });
  assert.deepEqual([c.endereco, c.endereco_versao, c.nota], ['1-A-2', 1, '123']);
  const limpo = await muda({ endereco: '', endereco_versao: 1 });
  assert.deepEqual([limpo.endereco, limpo.endereco_versao], [null, 2]);
});

test('segundo aparelho com versão antiga recebe conflito com o endereço atual', async () => {
  await muda({ endereco: '1-A-2', endereco_versao: 0 });
  await assert.rejects(muda({ endereco: '1-A-3', endereco_versao: 0 }), conflito('1-A-2', 1));
  assert.equal((await CF.obter(db, id)).endereco, '1-A-2');
  assert.equal((await muda({ endereco: '1-A-3', endereco_versao: 1 })).endereco, '1-A-3');
});

test('resposta perdida: repetir confirma; pedido atrasado não volta o endereço', async () => {
  const pedido = { endereco: '1-A-2', endereco_versao: 0 };
  await muda(pedido);
  assert.deepEqual([(await muda(pedido)).endereco, (await muda(pedido)).endereco_versao], ['1-A-2', 1]);
  await muda({ endereco: '1-A-3', endereco_versao: 1 });
  await assert.rejects(muda(pedido), conflito('1-A-3', 2));
});

test('anotar a nota não devolve o endereço que outra pessoa trocou', async () => {
  // Congela a nota logo depois de ler a conferência e deixa a troca de endereço passar na frente.
  let solta, leu; const espera = new Promise(ok => { solta = ok; }), lida = new Promise(ok => { leu = ok; });
  const lento = { ...db, get: async (sql, a) => { const r = await db.get(sql, a); if (/FROM conferencias c/.test(sql)) { leu(); await espera; } return r; } };
  const nota = CF.atualizar(lento, id, { nota: '555' });
  await lida;
  await muda({ endereco: '1-A-9', endereco_versao: 0 });
  solta(); await nota;
  const c = await CF.obter(db, id);
  assert.deepEqual([c.endereco, c.nota, c.endereco_versao], ['1-A-9', '555', 1]);
});

test('programa antigo, sem versão, continua gravando e avisa os novos pela versão', async () => {
  assert.equal((await muda({ endereco: '1-A-4' })).endereco_versao, 1);
  await assert.rejects(muda({ endereco: '1-A-5', endereco_versao: 0 }), conflito('1-A-4', 1));
  await assert.rejects(muda({ endereco: '1-A-5', endereco_versao: 'x' }), { status: 400 });
});

test('conferência fechada recusa e leitura feita mantém o endereço dela', async () => {
  await CF.adicionarItem(db, id, { client_id: 'l1', ean: '7891000000017', qtd: 2, endereco: '1-A-1', nome: 'Sabonete fictício' }, 'ANA');
  await muda({ endereco: '1-A-2', endereco_versao: 0 });
  assert.deepEqual((await CF.itens(db, await CF.obter(db, id))).map(i => [i.endereco, i.qtd]), [['1-A-1', 2]]);
  await CF.fechar(db, id);
  await assert.rejects(muda({ endereco: '1-A-3', endereco_versao: 1 }), { status: 409 });
});

// ---------- tela ----------
function tela(api, c = { id: 1, endereco: '1-A-1', endereco_versao: 0 }) {
  const S = { op: 'LIA', loja: 'ficticia', cfg: null };
  const no = () => ({ textContent: '', filhos: [], eventos: {}, append(...n) { this.filhos.push(...n); }, addEventListener(e, f) { this.eventos[e] = f; } });
  const ctx = { api, S, navigator: { onLine: true }, window: { addEventListener() {} }, setInterval() {}, setTimeout() {},
    document: { createElement: no }, parseEndereco: () => ({ valido: true }) };
  const src = fs.readFileSync(path.join(__dirname, '../public/conferencias.js'), 'utf8').replace('return { burst, lista,', 'return { ligarEndereco, burst, lista,');
  const C = vm.runInNewContext(src + '\nConferencias', ctx);
  const monta = (conf = c) => {
    const eventos = {}, attrs = new Map(), aviso = no();
    Object.defineProperty(aviso, 'textContent', { get() { return this.t || ''; }, set(v) { this.t = v; this.filhos = []; } });
    aviso.classList = { toggle() {} };
    const en = { value: conf.endereco || '', isConnected: true, focus() {}, addEventListener: (e, f) => { eventos[e] = f; }, setAttribute: (k, v) => attrs.set(k, v), removeAttribute: k => attrs.delete(k) };
    C.ligarEndereco(en, aviso, conf);
    return { en, aviso, digita: v => { en.value = v; eventos.input(); return eventos.change(); } };
  };
  return { ...monta(), monta, c };
}
// Servidor de mentira com a mesma regra de versão.
function servidor(endereco = '1-A-1', versao = 0) {
  const s = { endereco, versao, pedidos: [] };
  s.api = async (_u, { body }) => {
    s.pedidos.push({ ...body });
    if (body.endereco_versao !== undefined && body.endereco_versao !== s.versao && body.endereco !== s.endereco)
      throw Object.assign(new Error('mudou'), { status: 409, dados: { endereco_mudou: true, endereco: s.endereco, endereco_versao: s.versao } });
    if (body.endereco !== s.endereco) { s.endereco = body.endereco; s.versao++; }
    return { endereco: s.endereco, endereco_versao: s.versao };
  };
  return s;
}

test('tela envia a versão vista e segue com a versão confirmada', async () => {
  const s = servidor(), t = tela(s.api);
  await t.digita('1-A-2'); await t.digita('1-A-3');
  assert.deepEqual(s.pedidos.map(p => p.endereco_versao), [0, 1]);
  assert.match(t.aviso.textContent, /atualizado/);
  // Reabrir a tela com uma cópia antiga da conferência não cria conflito consigo mesmo.
  await t.monta({ id: 1, endereco: '1-A-1', endereco_versao: 0 }).digita('1-A-4');
  assert.equal(s.endereco, '1-A-4');
});

test('no conflito a tela mostra os dois endereços e só grava depois da escolha', async () => {
  const s = servidor('1-A-7', 4), t = tela(s.api);
  await t.digita('1-A-2');
  assert.match(t.aviso.textContent, /1-A-7/); assert.match(t.aviso.textContent, /1-A-2/);
  assert.equal(s.endereco, '1-A-7'); assert.equal(t.en.value, '1-A-2');
  const [meu, deles] = t.aviso.filhos;
  assert.match(meu.textContent, /1-A-2/); assert.match(deles.textContent, /1-A-7/);
  await meu.eventos.click();
  assert.deepEqual([s.endereco, s.versao], ['1-A-2', 5]);
  assert.match(t.aviso.textContent, /atualizado/);
});

test('aceitar o endereço do outro aparelho troca o campo sem novo pedido', async () => {
  const s = servidor('1-A-7', 4), t = tela(s.api);
  await t.digita('1-A-2');
  await t.aviso.filhos[1].eventos.click();
  assert.equal(t.en.value, '1-A-7'); assert.equal(s.pedidos.length, 1);
  await t.digita('1-A-8');
  assert.deepEqual([s.endereco, s.versao], ['1-A-8', 5]);
});

test('servidor antigo ignora a versão e a tela segue como antes', async () => {
  const pedidos = [], t = tela(async (_u, o) => { pedidos.push(o.body); return {}; }, { id: 1, endereco: '' });
  await t.digita('1-A-2'); await t.digita('1-A-3');
  assert.deepEqual(pedidos.map(p => [p.endereco, p.endereco_versao]), [['1-A-2', 0], ['1-A-3', 0]]);
  assert.match(t.aviso.textContent, /atualizado/);
});

test('rascunho de versão anterior, sem número, não passa por cima de quem já mudou', async () => {
  const s = servidor('1-A-7', 1), t = tela(s.api, { id: 1, endereco: '1-A-1' });
  await t.digita('1-A-2');
  assert.equal(s.endereco, '1-A-7'); assert.equal(t.aviso.filhos.length, 2);
});

test('banco restaurado com a tela aberta: a escolha vale mesmo com versão menor', async () => {
  const s = servidor('1-A-1', 5), t = tela(s.api, { id: 1, endereco: '1-A-1', endereco_versao: 5 });
  await t.digita('1-A-2');
  Object.assign(s, { endereco: '1-A-9', versao: 2 });
  await t.digita('1-A-3');
  await t.aviso.filhos[0].eventos.click();
  assert.deepEqual([s.endereco, s.versao], ['1-A-3', 3]);
});
