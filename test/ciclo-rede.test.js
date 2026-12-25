'use strict';
// V-79 Aprendizado entre Lojas: o que sai, o que entra, quantas lojas contam e o que o arquivo de fora nunca consegue mudar.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), http = require('node:http');
process.env.PGLITE_DIR = 'memory://';
for (const v of ['DATABASE_URL', 'POSTGRES_URL', 'VERCEL', 'STOCKFLOW_LOJA', 'SESSION_SECRET', 'ADMIN_INICIAL', 'REQUIRE_LOGIN', 'ANTHROPIC_API_KEY', 'APP_TZ']) delete process.env[v];
const { obter } = require('../lib/db');
const S = require('../lib/service');
const C = require('../lib/ciclo');
const D = require('../lib/ciclo/disputa');
const R = require('../lib/ciclo/rede');

// Enquanto o V-67 não está neste app, um substituto com o mesmo contrato. Com ele junto, vale o de verdade.
if (!D.CAMPOS) {
  const PESOS_V1 = Object.freeze({ fracao_vencido: 1, fracao_longe: 0.01, a_confirmar: 2, etiquetado: 0.4, nunca_contado: 4, dias_por_ponto: 30, endereco_invalido: 2 });
  const campo = (min, max, casas, nome) => ({ min, max, casas, frase: (de, para) => `${nome}: ${para} em vez de ${de}.` });
  const CAMPOS = { nunca_contado: campo(2, 8, 0, 'Nunca contado'), endereco_invalido: campo(1, 4, 1, 'Endereço fora do padrão'), dias_por_ponto: campo(15, 60, 0, 'Sem conferir'),
    a_confirmar: campo(1.5, 4, 1, 'A confirmar'), etiquetado: campo(0.2, 1, 2, 'Etiquetado'), fracao_longe: campo(0.005, 0.02, 3, 'Longe de vencer') };
  const regraAtual = async db => {
    const r = await db.get('SELECT versao, pesos FROM ciclo_regras ORDER BY versao DESC LIMIT 1').catch(() => null);
    return r ? { versao: r.versao, pesos: JSON.parse(r.pesos) } : { versao: 1, pesos: { ...PESOS_V1 } };
  };
  Object.assign(D, { PESOS_V1, CAMPOS, regraAtual });
}
const TABELAS_V67 = [
  'CREATE TABLE IF NOT EXISTS ciclo_regras (versao INTEGER PRIMARY KEY, pesos TEXT NOT NULL, motivo TEXT NOT NULL, criada_em TEXT NOT NULL, por TEXT NOT NULL)',
  `CREATE TABLE IF NOT EXISTS ciclo_disputas (id TEXT PRIMARY KEY, numero INTEGER NOT NULL UNIQUE, client_id TEXT NOT NULL UNIQUE, regra_versao INTEGER NOT NULL,
    versao_teste INTEGER NOT NULL, campo TEXT NOT NULL, valor_atual DOUBLE PRECISION NOT NULL, valor_testado DOUBLE PRECISION NOT NULL,
    origem TEXT NOT NULL, pesos TEXT NOT NULL, motivo TEXT NOT NULL, criterio TEXT NOT NULL, minimo INTEGER NOT NULL, prazo TEXT NOT NULL,
    criada_em TEXT NOT NULL, por TEXT NOT NULL, encerrada_em TEXT, encerrada_por TEXT, desfecho TEXT, resultado TEXT,
    decisao TEXT, decidida_em TEXT, decidida_por TEXT, versao_nova INTEGER)`,
];

const banco = async () => {
  const db = await obter();
  for (const sql of TABELAS_V67) await db.run(sql);
  return db;
};
test.after(async () => (await obter()).close());

const liga = async v => C.mudaChaves(await banco(), { rede: v });
let pedido = 0;
const aceitar = async (extra = {}) => R.consentir(await banco(), { aceito: true, versao: R.VERSAO_TEXTO, client_id: 'c' + ++pedido, por: 'MARCA_GERENTE', ...extra });
const retirar = async () => R.consentir(await banco(), { aceito: false, client_id: 'c' + ++pedido, por: 'MARCA_GERENTE' });
const status = s => e => e.status === s;

// teste vencido e aprovado, gravado à mão no formato do V-67, com números "exatos demais"
let numero = 0;
async function regraAprovada(campo, antes, novo, { decisao = 'aprovada', desfecho = 'venceu', vale = true } = {}) {
  const db = await banco(), n = ++numero;
  const resultado = JSON.stringify({ atual: { rondas: 23, visitas: 317, achados: 119 }, testada: { rondas: 29, visitas: 347, achados: 173 } });
  await db.run(`INSERT INTO ciclo_disputas(id,numero,client_id,regra_versao,versao_teste,campo,valor_atual,valor_testado,origem,pesos,motivo,criterio,minimo,prazo,criada_em,por,encerrada_em,encerrada_por,desfecho,resultado,decisao,decidida_em,decidida_por,versao_nova)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  [`MARCA_DISPUTA_${n}`, n, `MARCA_CLIENT_${n}`, 1, 1000000 + n, campo, antes, novo, 'roteiro', '{}', 'MARCA_MOTIVO', 'MARCA_CRITERIO', 317, '2031-07-19', '2031-05-17T13:37:42.123Z',
    'MARCA_OPERADOR', '2031-06-18T13:37:42.123Z', 'MARCA_OPERADOR', desfecho, resultado, decisao, '2031-06-19T13:37:42.123Z', 'MARCA_OPERADOR', n + 1]);
  if (vale) {
    const { pesos } = await D.regraAtual(db);
    const v = Number((await db.get('SELECT COALESCE(MAX(versao), 1) AS n FROM ciclo_regras')).n) + 1;
    await db.run('INSERT INTO ciclo_regras(versao,pesos,motivo,criada_em,por) VALUES(?,?,?,?,?)', [v, JSON.stringify({ ...pesos, [campo]: novo }), 'MARCA_MOTIVO', '2031-06-19T13:37:42.123Z', 'MARCA_OPERADOR']);
  }
}

const codigo = i => String(i).repeat(32).slice(0, 32);
const regra = (extra = {}) => ({ campo: 'nunca_contado', antes: 4, novo: 6, casos_antes: 300, achados_antes: 120, casos_novo: 300, achados_novo: 150, ...extra });
const arquivo = (loja, regras = [regra()], extra = {}) => JSON.stringify({ formato: 'stockflow-regras', versao: 1, rede: codigo(loja), regras, ...extra });
const lojas = (n, regras) => Array.from({ length: n }, (_, i) => arquivo(i + 1, regras));
const carregar = async arquivos => R.importar(await banco(), arquivos, { por: 'ADMIN' });

const fotografia = async () => {
  const db = await banco(), out = {};
  for (const t of ['produtos', 'lotes', 'eventos', 'usuarios', 'config', 'ciclo_regras', 'ciclo_disputas']) {
    out[t] = (await db.all(`SELECT * FROM ${t}`)).map(r => JSON.stringify(r)).sort();
  }
  out.codigo = JSON.stringify([D.PESOS_V1, D.PORTOES, R.MINIMO_LOJAS]);
  return out;
};

test('nasce desligado: nada é gerado, carregado nem autorizado, e o estado explica', async () => {
  const db = await banco();
  assert.equal(C.PADRAO.rede, false);
  await assert.rejects(R.exportar(db), status(409));
  await assert.rejects(carregar(lojas(5)), status(409));
  await assert.rejects(aceitar(), status(409));
  const e = await R.estado(db);
  assert.equal(e.ligado, false);
  assert.equal(e.consentimento, null);
  assert.equal(e.minimo_lojas, 5);
  assert.equal(Number((await db.get('SELECT COUNT(*) AS n FROM ciclo_rede')).n), 0);
});

test('consentimento: texto exato, versão, quem e quando; repetir não duplica; versão velha não passa', async () => {
  const db = await banco();
  await liga(true);
  await assert.rejects(R.exportar(db), status(409));
  await assert.rejects(aceitar({ versao: R.VERSAO_TEXTO + 1 }), status(409));
  for (const d of [{}, { aceito: 'sim', client_id: 'x', por: 'A' }, { aceito: true, por: 'A' }, { aceito: true, client_id: 'x'.repeat(81), por: 'A' }]) {
    await assert.rejects(R.consentir(db, d), status(400));
  }
  await aceitar({ client_id: 'mesmo' });
  await aceitar({ client_id: 'mesmo' });
  await aceitar();                                   // já autorizado: não troca o código
  const linhas = await db.all('SELECT * FROM ciclo_rede');
  assert.equal(linhas.length, 1);
  assert.equal(linhas[0].texto, R.TEXTO);
  assert.equal(linhas[0].versao, R.VERSAO_TEXTO);
  assert.equal(linhas[0].quem, 'MARCA_GERENTE');
  assert.match(linhas[0].quando, /^\d{4}-\d\d-\d\dT/);
  assert.match(linhas[0].codigo, /^[0-9a-f]{32}$/);
  await assert.rejects(R.exportar(db), e => e.status === 409 && /regra testada e aprovada/.test(e.message));
});

test('exportar: só o que está na lista, sem nada da loja, arredondado, mesmo com nomes marcados em todas as tabelas', async () => {
  const db = await banco();
  await S.setNomeLoja(db, 'MARCA_LOJA Rua MARCA_ENDERECO');
  const { lote } = await S.leitura(db, { operador: 'MARCA_OPERADOR', tipo: 'RECEBIMENTO', ean: require('../lib/demo').ean13('789100000001'), nome: 'MARCA_PRODUTO',
    preco: 1234.56, lote: 'MARCA_LOTE', validade: '2031-12-30', endereco: '7-B-3', qtd: 77 });
  assert.ok(lote);
  await require('../lib/auth').salvarUsuario(db, { nome: 'MARCA_USUARIO', pin: '864209', papel: 'admin', ativo: true });
  await db.run("INSERT INTO ciclo_memoria(client_id,origem,resultado,texto,motivo,criada_em,por,pedido) VALUES('MARCA_MEM','loja','igual','MARCA_TEXTO','MARCA_POR','2031-01-01','MARCA_OPERADOR','MARCA')");

  await regraAprovada('nunca_contado', 4, 6);
  await regraAprovada('dias_por_ponto', 30, 20);
  await regraAprovada('a_confirmar', 2, 3, { decisao: 'recusada' });
  await regraAprovada('etiquetado', 0.4, 0.6, { decisao: null });
  await regraAprovada('endereco_invalido', 2, 3, { desfecho: 'igual', vale: false });
  await regraAprovada('fracao_longe', 0.01, 0.015, { vale: false });        // aprovada, mas a loja já voltou atrás

  const saida = await R.exportar(db), texto = JSON.stringify(saida);
  assert.deepEqual(Object.keys(saida), ['formato', 'versao', 'rede', 'regras']);
  assert.deepEqual(saida.regras.map(r => r.campo), Object.keys(D.CAMPOS).filter(k => ['nunca_contado', 'dias_por_ponto'].includes(k)));
  assert.deepEqual(saida.regras.find(r => r.campo === 'nunca_contado'),
    { campo: 'nunca_contado', antes: 4, novo: 6, casos_antes: 300, achados_antes: 120, casos_novo: 300, achados_novo: 150 });
  assert.doesNotMatch(texto, /MARCA|2031|7-B-3|789100000001|1234|864209|317|347|119|173|client|operador/i);

  // varredura: nenhum texto guardado em nenhuma tabela aparece no arquivo
  const tabelas = (await db.all("SELECT table_name AS t FROM information_schema.tables WHERE table_schema = 'public'")).map(r => r.t);
  assert.ok(tabelas.length > 10);
  const permitidos = new Set(['stockflow-regras', saida.rede, ...Object.keys(D.CAMPOS)]);
  for (const t of tabelas) for (const linha of await db.all(`SELECT * FROM ${t}`)) for (const v of Object.values(linha)) {
    if (typeof v === 'string' && v.length >= 5 && !permitidos.has(v)) assert.ok(!texto.includes(v), `${t}: ${v}`);
  }
  assert.equal((await R.estado(db)).confirmadas, 2);
});

test('a própria loja não conta como outra', async () => {
  const meu = JSON.stringify(await R.exportar(await banco()));
  const e = await carregar([meu, ...lojas(4)]);
  assert.equal(e.carga.arquivos, 5);
  assert.equal(e.carga.lojas, 4);
  assert.deepEqual(e.sugestoes, []);
});

test('retirar o consentimento é linha nova, barra o próximo arquivo e o novo aceite troca o código', async () => {
  const db = await banco(), antes = (await R.exportar(db)).rede;
  const linhas = async () => (await db.all("SELECT * FROM ciclo_rede WHERE tipo <> 'carga' ORDER BY id")).map(r => r.tipo);
  await liga(false);
  await retirar();                                   // retirar funciona mesmo desligado
  await retirar();
  assert.deepEqual(await linhas(), ['consentimento', 'retirada']);
  await liga(true);
  await assert.rejects(R.exportar(db), status(409));
  assert.equal((await R.estado(db)).consentimento, null);
  await aceitar({ client_id: 'mesmo' });             // um pedido antigo reenviado não reautoriza
  await assert.rejects(R.exportar(db), status(409));
  await aceitar();
  assert.notEqual((await R.exportar(db)).rede, antes);
});

test('quatro lojas não bastam, cinco viram sugestão, e sugestão não muda a regra', async () => {
  const antes = await fotografia();
  const quatro = await carregar(lojas(4, [regra({ campo: 'endereco_invalido', antes: 2, novo: 3 })]));
  assert.deepEqual(quatro.sugestoes, []);
  assert.deepEqual(quatro.sem.map(s => [s.lojas, s.faltam, s.motivo]), [[4, 1, 'poucas']]);
  const cinco = await carregar(lojas(5, [regra({ campo: 'endereco_invalido', antes: 2, novo: 3 })]));
  assert.deepEqual(cinco.sugestoes.map(s => [s.campo, s.valor, s.lojas, s.total, s.igual]), [['endereco_invalido', 3, 5, 5, false]]);
  assert.ok(cinco.sugestoes[0].frase);
  assert.deepEqual(await fotografia(), antes);
  const db = await banco(), n = async () => Number((await db.get("SELECT COUNT(*) AS n FROM ciclo_rede WHERE tipo = 'carga'")).n);
  const linhas = await n();
  await carregar(lojas(5, [regra({ campo: 'endereco_invalido', antes: 2, novo: 3 })]));
  assert.equal(await n(), linhas);
});

test('a mesma loja repetida conta uma vez; se ela se contradiz, não conta; cargas não se somam', async () => {
  const repetida = await carregar([...lojas(4), arquivo(4), arquivo(4), arquivo(4)]);
  assert.equal(repetida.carga.lojas, 4);
  assert.deepEqual(repetida.sugestoes, []);
  const contraditoria = await carregar([...lojas(5), arquivo(5, [regra({ novo: 7 })])]);
  assert.deepEqual(contraditoria.sugestoes, []);
  assert.deepEqual(contraditoria.sem.map(s => s.lojas), [4]);
  const outra = await carregar([arquivo(5)]);
  assert.deepEqual(outra.sem.map(s => s.lojas), [1]);
});

test('lojas que discordam: empate não sugere; só a maioria com cinco ou mais', async () => {
  const sobe = i => arquivo(i), desce = i => arquivo(i, [regra({ antes: 4, novo: 2 })]);
  const L = n => 'abcdef0123456789'[n];
  const empate = await carregar([...[0, 1, 2, 3, 4].map(i => sobe(L(i))), ...[5, 6, 7, 8, 9].map(i => desce(L(i)))]);
  assert.deepEqual(empate.sugestoes, []);
  assert.deepEqual(empate.sem.map(s => s.motivo), ['discordam']);
  const maioria = await carregar([...[0, 1, 2, 3, 4, 10].map(i => sobe(L(i))), ...[5, 6, 7, 8, 9].map(i => desce(L(i)))]);
  assert.deepEqual(maioria.sugestoes.map(s => [s.valor, s.lojas, s.total]), [[6, 6, 11]]);
});

test('arquivo malicioso é recusado inteiro e não muda critério, mínimo, portões, saldo, validade, preço nem permissão', async () => {
  const db = await banco(), antes = await fotografia();
  const contar = async () => Number((await db.get('SELECT COUNT(*) AS n FROM ciclo_rede')).n), linhas = await contar();
  const bom = arquivo(1), com = (trecho, por) => bom.replace(trecho, () => por);
  const ruins = [
    '', 'abc', 'null', '[]', '1', '"x"', '{}', bom.slice(0, -2),
    com('{"formato"', '{"__proto__":{"admin":true},"formato"'),
    com('{"campo"', '{"__proto__":{"minimo":1},"campo"'),
    com('{"campo"', '{"constructor":{"prototype":{"x":1}},"campo"'),
    arquivo(1, [regra({ campo: '__proto__' })]),
    arquivo(1, [regra({ campo: 'constructor' })]),
    arquivo(1, [regra({ campo: 'toString' })]),
    arquivo(1, [regra({ campo: 'fracao_vencido', antes: 1, novo: 0.5 })]),
    arquivo(1, [regra({ campo: 'minimo' })]),
    arquivo(1, [regra({ campo: '<img src=x onerror=alert(1)>' })]),
    arquivo(1, [regra({ novo: '<b>6</b>' })]),
    arquivo(1, [regra({ novo: 1e308 })]),
    arquivo(1, [regra({ novo: 9 })]),
    arquivo(1, [regra({ novo: -6 })]),
    arquivo(1, [regra({ novo: 6.5 })]),
    arquivo(1, [regra({ novo: null })]),
    arquivo(1, [regra({ novo: 4 })]),
    com('"novo":6', '"novo":1e999'),
    arquivo(1, [regra({ casos_novo: 1e15 })]),
    arquivo(1, [regra({ casos_novo: 317 })]),
    arquivo(1, [regra({ casos_novo: 0, achados_novo: 0 })]),
    arquivo(1, [regra({ achados_novo: 600 })]),
    arquivo(1, [regra({ achados_novo: 7 })]),
    arquivo(1, [regra({ achados_novo: 30 })]),                 // "venceu" achando menos
    arquivo(1, [regra(), regra()]),
    arquivo(1, []),
    arquivo(1, [null]),
    arquivo(1, 'x'),
    arquivo(1, [{ ...regra(), saldo: 0 }]),
    arquivo(1, [regra()], { permissao: 'admin' }),
    arquivo(1, [regra()], { rede: 'MARCA_LOJA' }),
    arquivo(1, [regra()], { rede: '<script>alert(1)</script>' }),
    arquivo(1, [regra()], { formato: 'outro' }),
    arquivo(1, [regra()], { versao: 2 }),
    bom + ' '.repeat(R.MAX_BYTES),
    '[' + '1,'.repeat(3e6) + '1]',
    { formato: 'stockflow-regras' }, 123, null,
  ];
  for (const [i, ruim] of ruins.entries()) {
    await assert.rejects(carregar([...lojas(5), ruim]), e => e.status === 400 && /arquivo 6/.test(e.message) && !/<|MARCA/.test(e.message), 'caso ' + i);
  }
  for (const lista of [undefined, null, 'x', {}, [], Array(R.MAX_ARQUIVOS + 1).fill(bom)]) await assert.rejects(carregar(lista), status(400));
  assert.equal(await contar(), linhas);
  assert.equal({}.admin, undefined);
  assert.equal({}.minimo, undefined);
  // um arquivo bem formado, com marca de início de texto, passa; e mesmo aceito não mexe em nada
  await carregar(['\uFEFF' + arquivo(1), ...lojas(5).slice(1)]);
  assert.deepEqual(await fotografia(), antes);
});

test('só o administrador usa as rotas; operador e requisição sem sessão são barrados', async () => {
  assert.equal(R.ROTAS.length, 4);
  for (const r of R.ROTAS) assert.equal(r[2].admin, true);
  const db = await banco(), A = require('../lib/auth');
  await A.salvarUsuario(db, { nome: 'OPERADORA', pin: '517390', papel: 'operador', ativo: true });
  const { handler } = require('../lib/app');
  const servidor = http.createServer((q, s) => handler(q, s));
  await new Promise(ok => servidor.listen(0, '127.0.0.1', ok));
  process.env.REQUIRE_LOGIN = '1';
  try {
    const base = `http://127.0.0.1:${servidor.address().port}/api/ciclo/rede`;
    const sessao = async nome => A.cookieSessao(nome, false, (await db.get('SELECT versao_sessao FROM usuarios WHERE nome = ?', [nome])).versao_sessao).split(';')[0];
    const cookie = await sessao('OPERADORA');
    assert.equal((await fetch(base, { headers: { Cookie: await sessao('MARCA_USUARIO') } })).status, 200);
    for (const [metodo, fim] of [['GET', ''], ['POST', '/consentir'], ['POST', '/exportar'], ['POST', '/importar']]) {
      const pede = headers => fetch(base + fim, { method: metodo, headers: { 'X-Requested-With': 'validade', ...headers }, body: metodo === 'POST' ? '{}' : undefined });
      assert.equal((await pede({ Cookie: cookie })).status, 403, fim);
      assert.equal((await pede({})).status, 401, fim);
    }
  } finally {
    delete process.env.REQUIRE_LOGIN;
    servidor.close();
  }
});

test('sem o V-67 nada quebra: não gera, não carrega, e o estado diz que não está disponível', async () => {
  const db = await banco(), { CAMPOS } = D;
  D.CAMPOS = undefined;
  try {
    await assert.rejects(R.exportar(db), status(409));
    await assert.rejects(carregar(lojas(5)), status(409));
    const e = await R.estado(db);
    assert.equal(e.disponivel, false);
    assert.deepEqual([e.sugestoes, e.confirmadas], [[], 0]);
  } finally { D.CAMPOS = CAMPOS; }
  await db.run('ALTER TABLE ciclo_disputas RENAME TO ciclo_disputas_fora');
  try {
    await assert.rejects(R.exportar(db), e => e.status === 409 && /regra testada/.test(e.message));
    assert.equal((await R.estado(db)).confirmadas, 0);
  } finally { await db.run('ALTER TABLE ciclo_disputas_fora RENAME TO ciclo_disputas'); }
});

test('o código não tem rede nem endereço de fora, e a tela baixa o mesmo texto que mostra', () => {
  const ler = f => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
  const servidor = ler('lib/ciclo/rede.js'), tela = ler('public/ciclo/rede.js');
  assert.doesNotMatch(servidor + tela, /https?:|fetch\(|XMLHttpRequest|sendBeacon|WebSocket|node:(http|https|net|dgram)|setInterval/);
  assert.match(tela, /<pre class="rede-previa"[^>]*>\$\{esc\(conteudo\)\}/);
  assert.match(tela, /baixar\(conteudo\)/);
});
