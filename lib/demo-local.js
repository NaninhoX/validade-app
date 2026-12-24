'use strict';
// Demonstração do aplicativo original, isolada por processo e origem de navegador.
const fs = require('node:fs');

function preparar(env, args) {
  const demo = args.includes('--demo') || env.DEMO === '1';
  const rede = args.includes('--lan') || env.HOST === '0.0.0.0';
  if (!demo) {
    if (rede) env.REQUIRE_LOGIN = '1';
    return { demo, host: rede ? '0.0.0.0' : '127.0.0.1', port: Number(env.PORT || 3000) };
  }
  if (rede || env.VERCEL || env.DATABASE_URL || env.POSTGRES_URL || env.DEMO_INICIAL === '1'
      || (env.PGLITE_DIR && env.PGLITE_DIR !== 'memory://')) {
    throw Error('Demonstração cancelada antes de conectar. Use ambiente local sem banco configurado e sem --lan.');
  }
  delete env.STOCKFLOW_LOJA;
  env.DEMO = '1';
  env.PGLITE_DIR = 'memory://';
  delete env.ADMIN_INICIAL;
  delete env.REQUIRE_LOGIN;
  delete env.ANTHROPIC_API_KEY;
  return { demo, host: '127.0.0.1', port: 0 };
}

async function iniciar(db) {
  if (db.kind !== 'pglite' || db.url !== 'pglite:memory://') throw Error('A demonstração requer banco em memória.');
  const result = await require('./demo').semearUmaVez(db);
  if (result.pulado || !result.lotes) throw Error('Não foi possível preparar a base fictícia.');
  await require('./service').setNomeLoja(db, 'Loja de demonstração');
  return result;
}

// Substituições literais somente nos recursos de apresentação da demonstração.
function pagina(arquivo) {
  return fs.readFileSync(arquivo, 'utf8')
    .replace('<body>', '<body><div class="sf-demo" role="note">Demonstração · dados fictícios · alterações temporárias</div>')
    .replace('<html lang="pt-BR">', '<html lang="pt-BR" data-demo>');
}

module.exports = { preparar, iniciar, pagina };
