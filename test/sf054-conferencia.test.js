const test = require('node:test');
const assert = require('node:assert/strict');
const { open } = require('../lib/db');
const C = require('../lib/conferencias');

test('SF-054: nota, observação e lista pertencem ao autor e à administração', async t => {
  const db = await open({ dir: 'memory://' });
  t.after(() => db.close());
  const { id } = await C.abrir(db, { tipo: 'CONTAGEM', operador: 'ANA' });
  const rota = (metodo, sufixo, body, operador = 'BIA', papel = 'operador') =>
    C.ROTAS.find(([m, re]) => m === metodo && re.test('/api/conferencias/' + id + sufixo))[3](
      { db, m: [id], body, operador, user: { papel } });
  const lista = { linhas: [{ ean: '7891000000017', qtd: 3, nome: 'Teste' }] };
  for (const body of [{ nota: null, endereco: '1-A-1' }, { obs: 'x', operador: 'ANA' }])
    await assert.rejects(rota('PUT', '', body), { status: 403 });
  await assert.rejects(rota('POST', '/esperado', lista), { status: 403 });
  assert.equal((await db.all('SELECT * FROM produtos')).length, 0);
  assert.equal((await C.obter(db, id)).endereco, null);
  await rota('PUT', '', { endereco: '1-A-1' });
  await rota('PUT', '', { obs: 'ok' }, 'ANA');
  await rota('POST', '/esperado', { ...lista, nota: '42' }, 'BIA', 'admin');
  const c = await C.obter(db, id);
  assert.deepEqual([c.obs, c.nota, c.endereco], ['ok','42','1-A-1']);
});
