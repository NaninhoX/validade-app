'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const fonte = fs.readFileSync(path.join(__dirname, '../public/coletor.js'), 'utf8');

function coletor(api) {
  const dados = new Map(), caixa = { hidden: true, innerHTML: '' };
  const ctx = vm.createContext({
    lsGet: (k, d) => dados.has(k) ? JSON.parse(dados.get(k)) : d,
    lsSet: (k, v) => dados.set(k, JSON.stringify(v)),
    localStorage: { setItem: (k, v) => dados.set(k, v) },
    navigator: { onLine: true }, S: { login: true, op: 'TESTE' },
    $: s => s === '#rejeitados' ? caixa : null, esc: String, api, toast: () => {},
    setTimeout, clearTimeout,
  });
  return { fila: vm.runInContext(fonte + String.fromCharCode(10) + 'Fila;', ctx), caixa };
}
const erro = (status, msg) => Object.assign(new Error(msg), { status, dados: { erro: msg } });

test('recusa de endereço físico pede revisão e não reenvia o mesmo lançamento', async () => {
  const ids = [], texto = 'O endereço "2-A-1" não existe no mapa atual da loja. Atualize o mapa e escolha um endereço válido.';
  const { fila, caixa } = coletor(async (_, { body }) => {
    ids.push(body.client_id);
    if (body.client_id === 'formato') throw erro(400, 'endereço "2-PE" fora do padrão - confira a ponta.');
    throw erro(409, texto);
  });
  const entradas = [
    { client_id: 'receber', operador: 'TESTE', tipo: 'RECEBIMENTO', ean: '7891000000017', endereco: '2-A-1' },
    { client_id: 'mover', operador: 'TESTE', tipo: 'TRANSFERENCIA', lote_id: 1, endereco_destino: '2-A-1' },
    { client_id: 'formato', operador: 'TESTE', tipo: 'RECEBIMENTO', ean: '7891000000017', endereco: '2-PE' },
  ];
  entradas.forEach(fila.guarda);
  await fila.enviar();
  assert.equal(fila.ler().length, 0);
  assert.equal(fila.rejeitados().length, 3);
  assert.match(caixa.innerHTML, /data-revisar="receber"/);
  assert.match(caixa.innerHTML, /data-revisar="mover"/);
  assert.match(caixa.innerHTML, /data-revisar="formato"/);
  assert.doesNotMatch(caixa.innerHTML, /data-refaz=/);
  for (const body of entradas) fila.refaz(body);
  await fila.enviar();
  assert.deepEqual(ids, ['receber', 'mover', 'formato']);
  assert.equal(fila.rejeitados().length, 3);
  fila.descarta(entradas[1]);
  assert.equal(fila.rejeitados().length, 2);
  assert.equal(fila.rejeitados()[0].body.client_id, 'receber');
});

test('uma falha temporária ainda permite repetir com o mesmo identificador', async () => {
  const ids = [];
  const { fila } = coletor(async (_, { body }) => {
    ids.push(body.client_id);
    if (ids.length === 1) throw erro(503, 'serviço ocupado');
    return { ok: true, avisos: [] };
  });
  fila.guarda({ client_id: 'mesma-leitura', operador: 'TESTE', tipo: 'RECEBIMENTO' });
  await fila.enviar();
  assert.equal(fila.ler().length, 1);
  assert.equal(fila.rejeitados().length, 0);
  await fila.enviar();
  await fila.enviar();
  assert.equal(fila.ler().length, 0);
  assert.deepEqual(ids, ['mesma-leitura', 'mesma-leitura']);
});
