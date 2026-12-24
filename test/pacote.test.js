const test = require('node:test');
const assert = require('node:assert/strict');
const { open } = require('../lib/db');
const S = require('../lib/service');
const P = require('../lib/pacote');

test('pacote para o PC: tem as tabelas, sem PIN, e as ações do PC são aplicadas uma vez só', async () => {
  const db = await open({ dir: 'memory://' });
  await S.upsertProduto(db, { ean: '7891000000017', nome: 'RAÇÃO TESTE', preco: 20 });
  await S.leitura(db, { tipo: 'RECEBIMENTO', ean: '7891000000017', lote: 'L1', validade: '2027-05-01', qtd: 5, endereco: '1-A-1', operador: 'ANA' });
  await db.run("INSERT INTO usuarios(nome, papel, pin_hash, salt, ativo, criado_em) VALUES('ANA','operador','segredo','sal',1,'2026-01-01')");

  const pac = await P.gerar(db);
  assert.equal(pac.tipo, 'stockflow-pacote');
  assert.equal(pac.tabelas.produtos.length, 1);
  assert.equal(pac.tabelas.lotes.length, 1);
  assert.ok(pac.tabelas.eventos.length >= 1);
  assert.equal(pac.tabelas.usuarios[0].pin_hash, undefined, 'o PIN não pode sair do servidor');
  assert.equal(pac.tabelas.usuarios[0].salt, undefined);
  assert.deepEqual(pac.confirmados, []);

  // ações vindas do PC (executa de mentira: registra o que foi pedido)
  const pedidos = [];
  const executa = async (m, u, corpo, op) => { pedidos.push([m, u, op]); return corpo && corpo.quebra ? { status: 409, dados: { erro: 'lote mudou' } } : { status: 200, dados: {} }; };
  const acoes = { tipo: 'stockflow-acoes-pc', versao: 1, acoes: [
    { id: 'a1', quando: '2026-11-16T10:00:00Z', metodo: 'POST', url: '/api/leituras', corpo: JSON.stringify({ tipo: 'CONTAGEM' }), operador: 'DAVI' },
    { id: 'a2', quando: '2026-11-16T10:01:00Z', metodo: 'POST', url: '/api/leituras', corpo: JSON.stringify({ quebra: true }), operador: 'DAVI' },
    { id: 'a3', quando: '2026-11-16T10:02:00Z', metodo: 'GET', url: 'http://fora.com/x', corpo: null, operador: 'DAVI' },       // fora de /api/: ignorada
  ] };
  const r1 = await P.aplicarAcoes(db, acoes, executa);
  assert.equal(r1.aplicadas, 1);
  assert.equal(r1.recusadas.length, 1);
  assert.equal(r1.recusadas[0].erro, 'lote mudou');
  assert.equal(pedidos.length, 2);

  const r2 = await P.aplicarAcoes(db, acoes, executa);                      // repetir o mesmo arquivo não refaz o que já foi aplicado
  assert.equal(r2.ja_aplicadas, 1);
  assert.equal(r2.aplicadas, 0);
  assert.equal(pedidos.length, 3, 'só a recusada é tentada de novo');

  const pac2 = await P.gerar(db);
  assert.deepEqual(pac2.confirmados, ['a1'], 'o pacote seguinte avisa o PC do que já foi aplicado');
  assert.ok(!pac2.tabelas.config.some(c => c.chave === 'pc_acoes_aplicadas'), 'o controle interno não vai no pacote');
  await assert.rejects(() => P.aplicarAcoes(db, { tipo: 'outra coisa' }, executa), /ações do PC/);
  await db.close();
});
