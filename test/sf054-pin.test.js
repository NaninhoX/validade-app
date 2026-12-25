const test = require('node:test');
const assert = require('node:assert/strict');
const A = require('../lib/auth');
const { open } = require('../lib/db');

test('SF-054: aparelhos conhecidos têm contadores próprios, sem liberar os demais', async t => {
  const db = await open({ dir: 'memory://' });
  t.after(() => db.close());
  const nome = 'ANA', pin = '123456';
  const entra = (codigo, p = pin) => A.login(db, nome, p, codigo);
  await A.salvarUsuario(db, { nome, pin, papel: 'admin' });
  const a = (await entra('')).aparelho, b = (await entra('')).aparelho;
  assert.match(a, /^[a-f0-9]{64}$/);
  assert.notEqual(a, b);
  assert.ok(!JSON.stringify(await db.all('SELECT * FROM aparelhos_pin')).includes(a));
  for (let i = 0; i < 5; i++) {
    await assert.rejects(entra(String(i).repeat(64), '000000'), { status: i === 4 ? 429 : 401 });
    await entra(a);
  }
  await assert.rejects(entra(''), { status: 429 });
  const erros = await Promise.all(Array.from({ length: 10 }, () => entra(a, '000000').catch(e => e.status)));
  assert.equal(erros.filter(s => s === 401).length, 4);
  await assert.rejects(entra(a), { status: 429 });
  assert.equal((await entra(b)).nome, nome);
  await assert.rejects(entra(''), { status: 429 });
  await A.salvarUsuario(db, { nome, pin: '654321' });
  assert.equal((await db.all('SELECT * FROM aparelhos_pin')).length, 0);
  assert.notEqual((await entra(b, '654321')).aparelho, b);
});
