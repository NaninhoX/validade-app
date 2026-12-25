// SF-054. node scripts/copia-loja.js em terminal interativo.
// A pasta StockFlow-copia-* no perfil do usuário contém dados sensíveis em claro.
// Só use o pg/ local se aparecer "bateu". Não compartilhe a pasta.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { createHash } = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const { Client } = require('pg');
const { open } = require('../lib/db');

function exigir(ok) {
  if (!ok) throw new Error('não bateu');
}

function identificador(nome) {
  exigir(/^[a-z_][a-z0-9_]*$/.test(nome));
  return '"' + nome + '"';
}

function novaPasta(base) {
  base = fs.realpathSync(base);
  exigir(!base.split(path.sep).some(p => /^(onedrive|\.git)/i.test(p)));
  for (const chave of ['OneDrive', 'OneDriveCommercial', 'OneDriveConsumer']) {
    const raiz = process.env[chave];
    if (raiz && fs.existsSync(raiz)) {
      const rel = path.relative(fs.realpathSync(raiz), base);
      exigir(path.isAbsolute(rel) || rel === '..' || rel.startsWith('..' + path.sep));
    }
  }
  for (let p = base; ; p = path.dirname(p)) {
    exigir(!fs.existsSync(path.join(p, '.git')));
    if (p === path.dirname(p)) break;
  }
  return fs.mkdtempSync(path.join(base, 'StockFlow-copia-'));
}

async function somenteLeitura(url, ler) {
  const endereco = new URL(url);
  exigir(/^postgres(ql)?:$/.test(endereco.protocol) && endereco.hostname && endereco.username && endereco.password);
  // Não repassar opções de conexão arbitrárias, nem consultar o ambiente para escolher o banco.
  const cliente = new Client({
    host: endereco.hostname, port: Number(endereco.port || 5432),
    user: decodeURIComponent(endereco.username), password: decodeURIComponent(endereco.password),
    database: decodeURIComponent(endereco.pathname.slice(1)) || decodeURIComponent(endereco.username),
    ssl: endereco.hostname === '127.0.0.1' ? false : { rejectUnauthorized: true },
    enableChannelBinding: true, connectionTimeoutMillis: 15000,
  });
  cliente.on('error', () => {}); // a consulta ou o COMMIT falhará sem expor a conexão
  try {
    await cliente.connect();
    await cliente.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    await cliente.query('SET LOCAL row_security = off');
    const resultado = await ler(async sql => (await cliente.query(sql)).rows);
    await cliente.query('COMMIT');
    return resultado;
  } catch (erro) {
    await cliente.query('ROLLBACK').catch(() => {});
    throw erro;
  } finally {
    await cliente.end();
  }
}

// Texto para preservar BIGINT, NULL e precisão. A ordem física das colunas pode variar.
async function extrair(consultar, origem = false) {
  const colunas = await consultar(`SELECT c.relname AS tabela, a.attname AS coluna,
    a.atttypid::text AS tipo, pg_get_serial_sequence(c.oid::regclass::text, a.attname) AS sequencia
    FROM pg_catalog.pg_class c JOIN pg_catalog.pg_attribute a ON a.attrelid=c.oid
    WHERE c.relnamespace='public'::regnamespace AND c.relkind IN ('r','p')
      AND a.attnum > 0 AND NOT a.attisdropped`);
  const tabelas = [];
  for (const nome of [...new Set(colunas.map(c => c.tabela))].sort()) {
    const campos = colunas.filter(c => c.tabela === nome).sort((a,b) => a.coluna < b.coluna ? -1 : 1);
    const lista = campos.map(c => identificador(c.coluna) + '::text').join(',');
    const linhas = await consultar(`SELECT ${lista} FROM public.${identificador(nome)}`);
    const sequencias = [];
    for (const c of campos.filter(c => c.sequencia)) {
      const seq = c.sequencia.split('.').map(identificador).join('.');
      const [estado] = await consultar(`SELECT last_value::text, is_called FROM ${seq}`);
      // Importações com ID explícito podem deixar a sequência atrás do último registro.
      if (origem) {
        for (const linha of linhas) {
          if (BigInt(linha[c.coluna]) >= BigInt(estado.last_value)) {
            estado.last_value = linha[c.coluna];
            estado.is_called = true;
          }
        }
      }
      sequencias.push({ coluna: c.coluna, ...estado });
    }
    tabelas.push({ nome, campos, sequencias, linhas: linhas.map(l => campos.map(c => l[c.coluna])) });
  }
  return tabelas;
}

function resumo(tabelas) {
  const lotes = tabelas.find(t => t.nome === 'lotes');
  const indice = nome => lotes.campos.findIndex(c => c.coluna === nome);
  const id = indice('id'), qtd = indice('qtd');
  const saldos = lotes.linhas.map(l => [l[id], l[qtd]]).sort();
  const total = saldos.reduce((s, [, n]) => s + BigInt(n), 0n);
  const detalhes = tabelas.map(({ nome, campos, sequencias, linhas }) => {
    const hash = createHash('sha256');
    for (const linha of linhas.map(l => JSON.stringify(l)).sort()) hash.update(linha + '\n');
    return { nome, campos, sequencias, quantidade: linhas.length, hash: hash.digest('hex') };
  });
  return { detalhes, total, saldos };
}

async function restaurar(pasta, esperado) {
  const dados = JSON.parse(fs.readFileSync(path.join(pasta, 'copia.json'), 'utf8'));
  exigir(isDeepStrictEqual(resumo(dados), esperado));
  const dir = path.join(pasta, 'pg');
  fs.mkdirSync(dir, { mode: 0o700 });
  // open é exclusivo do destino novo. url vazia impede herdar o banco do servidor.
  const local = () => open({ dir, url: '' });
  const db = await local();
  const anterior = !dados.some(t => t.nome === 'aparelhos_pin');
  const presentes = ts => ts.filter(t => !anterior || t.nome !== 'aparelhos_pin');
  try {
    const esquema = presentes(await extrair(db.all));
    exigir(isDeepStrictEqual(esquema.map(t => t.campos), dados.map(t => t.campos)));
    const dependencias = await db.all(`SELECT conrelid::regclass::text AS filha, confrelid::regclass::text AS mae
      FROM pg_constraint WHERE contype='f' AND connamespace='public'::regnamespace`);
    const pendentes = new Map(dados.map(t => [t.nome, t]));
    await db.tx(async tx => {
      while (pendentes.size) {
        const tabela = [...pendentes.values()].find(t =>
          !dependencias.some(d => d.filha === t.nome && pendentes.has(d.mae)));
        exigir(tabela);
        const { nome, campos, sequencias, linhas } = tabela;
        const lista = campos.map(c => identificador(c.coluna)).join(',');
        const marcas = '(' + campos.map(() => '?').join(',') + ')';
        for (let i = 0; i < linhas.length; i += 250) {
          const lote = linhas.slice(i, i + 250);
          await tx.run(`INSERT INTO ${identificador(nome)} (${lista}) VALUES ${lote.map(() => marcas).join(',')}`, lote.flat());
        }
        for (const s of sequencias) {
          await tx.run('SELECT setval(pg_get_serial_sequence(?,?),?::bigint,?::boolean)',
            [nome, s.coluna, s.last_value, s.is_called]);
        }
        pendentes.delete(nome);
      }
    });
  } finally { await db.close(); }

  const reaberto = await local();
  try {
    exigir(isDeepStrictEqual(resumo(presentes(await extrair(reaberto.all))), esperado));
  } finally { await reaberto.close(); }
}

async function copiar(url, base = os.homedir()) {
  const pasta = novaPasta(base);
  const dados = await somenteLeitura(url, consultar => extrair(consultar, true));
  const esperado = resumo(dados);
  fs.writeFileSync(path.join(pasta, 'copia.json'), JSON.stringify(dados), { flag: 'wx', mode: 0o600 });
  await restaurar(pasta, esperado);
  return { pasta, esperado };
}

async function campoOculto(entrada) {
  exigir(entrada.isTTY && process.stdout.isTTY);
  entrada.setRawMode(true);
  try {
    process.stdout.write('Endereço do banco (oculto)\n');
    return await new Promise((resolve, reject) => {
      let valor = '';
      function receber(buffer) {
        for (const c of buffer.toString()) {
          if (c === '\r' || c === '\n') return resolve(valor.trim());
          if (c === '\x03' || c === '\x04' || valor.length > 8192) return reject();
          if (c === '\b' || c === '\x7f') valor = valor.slice(0, -1);
          else valor += c;
        }
      }
      entrada.on('data', receber);
      entrada.once('end', reject);
      entrada.once('error', reject);
      entrada.resume();
    });
  } finally {
    entrada.pause();
    entrada.removeAllListeners('data');
    entrada.setRawMode(false);
  }
}

async function executar(ler, escrever = console.log, base) {
  try {
    const { esperado } = await copiar(await ler(), base);
    const linhas = esperado.detalhes.reduce((n,t) => n + t.quantidade, 0);
    escrever(`${esperado.detalhes.length} tabelas, ${linhas} linhas, ${esperado.saldos.length} lotes, ${esperado.total} unidades — bateu`);
    return 0;
  } catch {
    escrever('não bateu');
    return 1;
  }
}

if (require.main === module) {
  executar(() => {
    exigir(process.argv.length === 2);
    return campoOculto(process.stdin);
  }).then(codigo => {
    // No Windows uma leitura pendente do terminal pode esperar outro Enter.
    // A conexão e o PGlite já fecharam. Aguarde a saída antes de encerrar.
    process.stdout.write('', () => process.exit(codigo));
  });
}
module.exports = { somenteLeitura, copiar, restaurar, executar };
