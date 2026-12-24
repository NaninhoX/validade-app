'use strict';
// Um banco e um domínio exclusivos por instalação. Nunca seleciona loja pela requisição.
const { HttpError } = require('./util');
const chave = 'stockflow_instancia_v1';
async function verificar(db, loja) {
  if (loja && !/^[a-z0-9][a-z0-9-]{1,47}$/.test(loja)) throw new HttpError(503,'Código de loja inválido.');
  const obter = t => t.get('SELECT valor FROM config WHERE chave=?',[chave]);
  let registro = await obter(db);
  if (!registro && loja) {
    registro = await db.tx(async t => {
      const dados = await t.get('SELECT EXISTS(SELECT 1 FROM lotes UNION ALL SELECT 1 FROM eventos UNION ALL SELECT 1 FROM usuarios UNION ALL SELECT 1 FROM produtos) AS ocupado');
      if (dados.ocupado) throw new HttpError(503,'A implantação exige uma base vazia e exclusiva.');
      await t.run('INSERT INTO config(chave,valor) VALUES(?,?) ON CONFLICT(chave) DO NOTHING',[chave,loja]);
      return obter(t);
    });
  }
  if ((registro?.valor || '') !== loja) throw new HttpError(503,'A base não corresponde à loja configurada.');
}
module.exports = { verificar };