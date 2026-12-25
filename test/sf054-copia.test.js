const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { PGlite } = require('@electric-sql/pglite');
const { PGLiteSocketServer } = require('@electric-sql/pglite-socket');
const { open } = require('../lib/db');
const { somenteLeitura, copiar, restaurar, executar } = require('../scripts/copia-loja');

test('SF-054 | cópia por socket local', async t => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'sf054-'));
  const pg = new PGlite('memory://');
  await pg.waitReady;
  const servidor = new PGLiteSocketServer({ db: pg, host: '127.0.0.1', port: 15489, maxConnections: 4 });
  await servidor.start();
  t.after(async () => {
    await servidor.stop();
    await pg.close();
    fs.rmSync(base, { recursive: true, force: true });
  });
  const url = 'postgres://postgres:segredo-ficticio@127.0.0.1:15489/postgres?sslmode=disable';
  const db = await open({ url });
  try {
    await db.run("INSERT INTO usuarios(nome,pin_hash,criado_em) VALUES ('NomeTeste','HashTeste','hoje')");
    await db.run("INSERT INTO produtos(ean,ean_key,nome) VALUES ('1','1','ProdutoTeste')");
    await db.run("INSERT INTO lotes(ean,lote,validade,qtd,atualizado_em) VALUES ('1','A','2027',2,'hoje'),('1','B','2027',5,'hoje')");
    await db.run("SELECT setval('lotes_id_seq',42)");
    await db.run('DROP TABLE IF EXISTS aparelhos_pin'); // esquema do servidor 4599e53
  } finally { await db.close(); }

  await t.test('foto consistente, gravação recusada', async () => {
    await assert.rejects(somenteLeitura(url, async ler => {
      assert.equal((await ler('SHOW transaction_isolation'))[0].transaction_isolation, 'repeatable read');
      await ler('DELETE FROM lotes');
    }), { code: '25006' });
  });

  const { pasta, esperado } = await copiar(url, base);
  const arquivo = path.join(pasta, 'copia.json');
  const bruto = fs.readFileSync(arquivo, 'utf8');
  await t.test('restaura saldos e preserva a sequência mesmo com lacunas', async () => {
    assert.equal(esperado.total, 7n);
    assert.deepEqual(esperado.saldos, [['1','2'], ['2','5']]);
    assert.doesNotMatch(bruto, /segredo-ficticio|postgres:\/\//);
    const local = await open({ url: '', dir: path.join(pasta, 'pg') });
    try {
      assert.equal((await local.get("SELECT nextval('lotes_id_seq') AS id")).id, 43);
      assert.equal((await local.get('SELECT nome FROM produtos')).nome, 'ProdutoTeste');
    } finally { await local.close(); }
  });

  await t.test('troca de saldos com total idêntico e alteração fora dos lotes são detectadas', async () => {
    for (const nome of ['lotes', 'produtos']) {
      const alterada = fs.mkdtempSync(path.join(base, 'alterada-'));
      const dados = JSON.parse(bruto);
      const { campos, linhas } = dados.find(t => t.nome === nome);
      const i = campos.findIndex(c => c.coluna === (nome === 'lotes' ? 'qtd' : 'nome'));
      if (nome === 'lotes') [linhas[0][i], linhas[1][i]] = [linhas[1][i], linhas[0][i]];
      else linhas[0][i] = 'alterado';
      fs.writeFileSync(path.join(alterada, 'copia.json'), JSON.stringify(dados));
      await assert.rejects(restaurar(alterada, esperado), /não bateu/);
    }
  });

  await t.test('saída só com contagens e resultado, inclusive em erro', async () => {
    const saida = [];
    const imprimir = s => saida.push(s);
    assert.equal(await executar(() => url, imprimir, base), 0);
    assert.equal(await executar(() => 'segredo-ficticio', imprimir, base), 1);
    assert.match(saida[0], /^\d+ tabelas, \d+ linhas, 2 lotes, 7 unidades — bateu$/);
    assert.equal(saida[1], 'não bateu');
    assert.doesNotMatch(saida.join(' '), /segredo-ficticio|NomeTeste|HashTeste|ProdutoTeste/);
  });

  await t.test('também restaura a tabela nova de aparelhos', async () => {
    const origem = await open({ url });
    try {
      await origem.run("INSERT INTO aparelhos_pin(nome,codigo_hash,falhas) VALUES ('NomeTeste','teste',3)");
    } finally { await origem.close(); }
    const nova = await copiar(url, base);
    assert.equal(nova.esperado.detalhes.find(t => t.nome === 'aparelhos_pin').quantidade, 1);
    const local = await open({ url: '', dir: path.join(nova.pasta, 'pg') });
    try {
      assert.equal((await local.get('SELECT falhas FROM aparelhos_pin')).falhas, 3);
    } finally { await local.close(); }
  });

  await t.test('bloqueia Git e OneDrive antes da conexão', async () => {
    const drive = path.join(base, 'OneDrive - teste');
    fs.mkdirSync(drive);
    fs.mkdirSync(path.join(base, '.git'));
    for (const dir of [base, drive]) await assert.rejects(copiar(url, dir), /não bateu/);
  });
});
