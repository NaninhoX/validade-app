'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const raiz = path.join(__dirname, '..', 'public');
const fonte = fs.readFileSync(path.join(raiz, 'coletor.js'), 'utf8');
const item = (id, operador = 'ANA') => ({ client_id: id, operador, ean: '123' });
const erro = status => Object.assign(new Error('falha'), { status, dados: { erro: 'recusado' } });
function dados(inicial) {
  const map = new Map([['fila', JSON.stringify(inicial)]]);
  return {
    get: (k, d) => map.has(k) ? JSON.parse(map.get(k)) : d,
    set: (k, v) => map.set(k, JSON.stringify(v)),
    setRaw: (k, v) => map.set(k, v),
  };
}
function aba(store, api, op = 'ANA') {
  const context = vm.createContext({
    lsGet: store.get, lsSet: store.set,
    localStorage: { setItem: store.setRaw }, api, navigator: { onLine: true },
    S: { login: true, op }, $: () => null, toast: () => {},
  });
  return vm.runInContext(fonte + '\nFila;', context);
}

test('confirmações concorrentes não apagam o próximo lançamento', async () => {
  const store = dados([item('a'), item('b')]);
  let confirma;
  const primeira = aba(store, (_path, { body }) => {
    if (body.client_id === 'b') return Promise.reject(erro(undefined));
    return new Promise(resolve => { confirma = resolve; });
  });
  const enviando = primeira.enviar();
  const outra = aba(store, async (_path, { body }) => {
    if (body.client_id === 'b') throw erro(undefined);
    return { ok: true };
  });
  await outra.enviar();
  assert.deepEqual(store.get('fila', []), [item('b')]);
  confirma({ ok: true });
  await enviando;
  assert.deepEqual(store.get('fila', []), [item('b')]);
});

test('falha transitória preserva fila e a próxima tentativa confirma', async () => {
  const store = dados([item('a')]);
  let falha = true;
  const fila = aba(store, async () => { if (falha) throw erro(503); return { ok: true }; });
  await fila.enviar();
  assert.deepEqual(store.get('fila', []), [item('a')]);
  assert.deepEqual(store.get('rejeitados', []), []);
  falha = false;
  await fila.enviar();
  assert.deepEqual(store.get('fila', []), []);
});

test('fila anterior conserva registros de outra conta e envia os próprios', async () => {
  const store = dados([item('a', 'ANA'), item('b', 'BIA')]);
  const enviados = [];
  const fila = aba(store, async (_path, { body }) => {
    enviados.push(body.client_id);
    assert.equal(body.conferir_operador, true);
    return { ok: true };
  }, 'BIA');
  await fila.enviar();
  assert.deepEqual(enviados, ['b']);
  assert.deepEqual(store.get('fila', []), [item('a', 'ANA')]);
});

test('servidor recusando sessão mantém lançamento para conta correta', async () => {
  const store = dados([item('a')]);
  await aba(store, async () => { throw erro(403); }).enviar();
  assert.deepEqual(store.get('fila', []), [item('a')]);
  assert.deepEqual(store.get('rejeitados', []), []);
});

test('erro de validação continua aparecendo entre os rejeitados', async () => {
  const store = dados([item('a')]);
  await aba(store, async () => { throw erro(400); }).enviar();
  assert.deepEqual(store.get('fila', []), []);
  assert.equal(store.get('rejeitados', [])[0].body.client_id, 'a');
});
