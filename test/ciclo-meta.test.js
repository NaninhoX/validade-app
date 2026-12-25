'use strict';
// V-70 Ciclo que se Mede (SF-035).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), http = require('node:http'), vm = require('node:vm');
process.env.PGLITE_DIR = 'memory://';
for (const v of ['DATABASE_URL', 'POSTGRES_URL', 'VERCEL', 'STOCKFLOW_LOJA', 'SESSION_SECRET', 'ADMIN_INICIAL', 'ANTHROPIC_API_KEY']) delete process.env[v];
process.env.REQUIRE_LOGIN = '1';
const { obter } = require('../lib/db');
const M = require('../lib/ciclo/meta');
const U = require('../lib/util');
const { handler } = require('../lib/app');
const A = require('../lib/auth');

let server, base, db;
test.before(async () => {
  db = await obter();
  // as tabelas são do V-67; com o módulo dele presente o esquema já veio e isto não faz nada
  await db.run(`CREATE TABLE IF NOT EXISTS ciclo_regras (versao INTEGER PRIMARY KEY, pesos TEXT NOT NULL, motivo TEXT NOT NULL, criada_em TEXT NOT NULL, por TEXT NOT NULL)`);
  await db.run(`CREATE TABLE IF NOT EXISTS ciclo_disputas (
    id TEXT PRIMARY KEY, numero INTEGER NOT NULL UNIQUE, client_id TEXT NOT NULL UNIQUE, regra_versao INTEGER NOT NULL,
    versao_teste INTEGER NOT NULL, campo TEXT NOT NULL, valor_atual DOUBLE PRECISION NOT NULL, valor_testado DOUBLE PRECISION NOT NULL,
    pesos TEXT NOT NULL, motivo TEXT NOT NULL, criterio TEXT NOT NULL, minimo INTEGER NOT NULL, prazo TEXT NOT NULL,
    criada_em TEXT NOT NULL, por TEXT NOT NULL, encerrada_em TEXT, encerrada_por TEXT, desfecho TEXT, resultado TEXT,
    decisao TEXT, decidida_em TEXT, decidida_por TEXT, versao_nova INTEGER)`);
  await db.run('ALTER TABLE ciclo_disputas ADD COLUMN IF NOT EXISTS origem TEXT');
  server = http.createServer((q, s) => handler(q, s, {}));
  await new Promise(ok => server.listen(0, '127.0.0.1', ok));
  base = 'http://127.0.0.1:' + server.address().port;
});
test.after(async () => { server.close(); await db.close(); });

let seq = 0;
const zerar = async () => { for (const t of ['ciclo_revisoes', 'ciclo_disputas', 'ciclo_regras', 'ciclo_achados', 'ciclo_previsoes', 'ciclo_rondas']) await db.run('DELETE FROM ' + t); };
const TRI = '2026-T2';                                   // trimestre já fechado, para as datas não dependerem do relógio
const MEIO = '2026-05-10T12:00:00.000Z';
const mais = (ts, dias) => new Date(Date.parse(ts) + dias * 864e5).toISOString();

async function disputa(origem, desfecho, extra = {}) {
  const n = ++seq;
  const d = { id: 'd' + n, numero: n, client_id: 'c' + n, regra_versao: 1, versao_teste: 1000000 + n, campo: 'nunca_contado', valor_atual: 4, valor_testado: 6,
    pesos: '{}', motivo: 'Ideia ' + n, criterio: 'x', minimo: 100, prazo: '2026-06-30', criada_em: MEIO, por: 'ANA',
    encerrada_em: desfecho ? mais(MEIO, 1) : null, desfecho, origem, ...extra };
  const k = Object.keys(d);
  await db.run(`INSERT INTO ciclo_disputas(${k.join(',')}) VALUES(${k.map(() => '?').join(',')})`, Object.values(d));
  return d;
}
const varias = async (origem, desfecho, n) => { for (let i = 0; i < n; i++) await disputa(origem, desfecho); };

// `visitas` endereços repartidos em `n` rondas já fechadas no Diário, `achados` deles com surpresa
async function ronda(quando, versao, visitas, achados, sorteado = 0, n = 12) {
  for (let k = 0; k < n; k++) await umaRonda(quando, versao, [...Array(visitas).keys()].filter(i => i % n === k), achados, sorteado);
}
async function umaRonda(quando, versao, indices, achados, sorteado) {
  const id = 'r' + ++seq;
  await db.run('INSERT INTO ciclo_rondas(id,client_id,regra_versao,iniciada_em,encerrada_em) VALUES(?,?,?,?,?)', [id, 'rc' + seq, versao, quando, quando]);
  for (const i of indices) {
    const end = `1-A-${i}`;
    await db.run('INSERT INTO ciclo_previsoes(ronda_id,endereco,posicao,sorteado) VALUES(?,?,?,?)', [id, end, i, sorteado]);
    await db.run('INSERT INTO ciclo_achados(ronda_id,endereco,visitado_em,achado,tipos,sabido) VALUES(?,?,?,?,?,0)', [id, end, quando, i < achados ? 1 : 0, '[]']);
  }
}
const regra = (versao, motivo) => db.run('INSERT INTO ciclo_regras(versao,pesos,motivo,criada_em,por) VALUES(?,?,?,?,?)', [versao, '{}', motivo, MEIO, 'ANA']);
const aprovada = (origem, extra = {}) => disputa(origem, 'venceu', { decisao: 'aprovada', decidida_em: mais(MEIO, 2), versao_nova: 2, ...extra });
const ver = (t = TRI) => M.relatorio(db, { trimestre: t });
const de = (r, o) => r.origens.find(x => x.origem === o);
const propor = (x = {}) => M.propor(db, { client_id: 'p' + ++seq, trimestre: TRI, por: 'ANA', ...x });
const decidir = (id, aprovar = true, por = 'ANA') => M.decidir(db, { id, aprovar, por });

test('sem nada: ordem e tamanho padrão, tudo sem dizer', async () => {
  await zerar();
  assert.deepEqual(await M.ordem(db), ['roteiro', 'vagacega', 'perda', 'loja']);
  assert.equal(await M.tamanhoVaga(db), 0.1);
  const r = await ver();
  assert.equal(r.ordem.muda, false);
  assert.equal(r.vaga.proposta, 0.1);
  assert.match(r.vaga.conta, /ainda não dá para dizer/);
  assert.ok(r.origens.every(o => o.poucos_casos && o.faltam === 5 && o.propostas === 0));
});

test('4 casos numa origem não mudam a ordem; o quinto muda', async () => {
  await zerar();
  await varias('roteiro', 'igual', 5);
  await ronda(mais(MEIO, 1), 1, 100, 10);
  await ronda(mais(MEIO, 5), 2, 100, 30);
  await aprovada('vagacega');
  await varias('vagacega', 'igual', 3);
  let r = await ver();
  assert.equal(de(r, 'vagacega').acumulado.casos, 4);
  assert.ok(de(r, 'vagacega').poucos_casos);
  assert.equal(r.ordem.muda, false);
  assert.match(r.ordem.conta.join(' '), /poucos casos \(4 de 5\)/);
  await disputa('vagacega', 'pior');
  r = await ver();
  assert.deepEqual(de(r, 'vagacega').acumulado, { casos: 5, boas: 1 });
  assert.deepEqual(r.ordem.proposta, ['vagacega', 'roteiro', 'perda', 'loja']);
  assert.deepEqual(await M.ordem(db), ['roteiro', 'vagacega', 'perda', 'loja'], 'propor não é aprovar');
});

test('empate mantém a ordem; parado, sem resposta, recusado e aberto não são caso; sem a coluna, a origem é a lista pronta', async () => {
  await zerar();
  await varias('roteiro', 'igual', 5);
  await varias('loja', 'pior', 5);
  await varias('perda', 'interrompida', 6);
  await varias('perda', 'sem_resposta', 6);
  await disputa('perda', 'venceu', { decisao: 'recusada', decidida_em: mais(MEIO, 2) });
  await disputa('perda', null);
  await disputa('desconhecida', 'igual');
  const r = await ver();
  assert.equal(r.ordem.muda, false);
  assert.match(r.ordem.conta.at(-1), /A ordem não muda/);
  assert.equal(de(r, 'perda').acumulado.casos, 0);
  assert.deepEqual([de(r, 'perda').propostas, de(r, 'perda').abertas, de(r, 'perda').vencidas], [14, 1, 1]);
  assert.equal(de(r, 'roteiro').acumulado.casos, 5);
  const semColuna = { ...db, all: async (s, a) => (await db.all(s, a)).map(({ origem, ...d }) => (/ciclo_disputas/.test(s) ? d : { origem, ...d })) };
  const tudo = await M.relatorio(semColuna, { trimestre: TRI });
  assert.equal(de(tudo, 'roteiro').propostas, tudo.origens.reduce((n, o) => n + o.propostas, 0), 'sem a coluna `origem`, tudo veio da lista pronta');
});

test('trimestre no fuso da loja e na virada', async () => {
  await zerar();
  await disputa('loja', 'igual', { criada_em: '2026-04-01T02:59:00.000Z' });   // 31/03 às 23h59 na loja
  await disputa('loja', 'igual', { criada_em: '2026-04-01T03:00:00.000Z' });   // 01/04 à meia-noite
  const um = await ver('2026-T1'), dois = await ver();
  assert.equal(de(um, 'loja').propostas, 1);
  assert.equal(de(dois, 'loja').propostas, 1);
  assert.equal(de(um, 'loja').acumulado.casos, 1, 'o que veio depois não entra na conta do trimestre anterior');
  assert.equal(de(dois, 'loja').acumulado.casos, 2);
  assert.equal(um.fim, '2026-03-31');
  assert.equal((await M.relatorio(db)).trimestre, (await M.relatorio(db)).atual);
  for (const t of ['2026-T5', '2026', 'x', 7, '2099-T1']) await assert.rejects(ver(t), e => e.status === 400, String(t));
});

test('aprovada: continua boa, piorou, desfeita, sem base e aguardando', async () => {
  const caso = async ({ antes = [100, 30], depois = [100, 30], volta, extra } = {}) => {
    await zerar();
    await ronda(mais(MEIO, 1), 1, ...antes);
    await ronda(mais(MEIO, 5), 2, ...depois);
    await ronda(mais(MEIO, 5), 2, 50, 0, 1);              // surpresa não entra na conta da regra
    await ronda(mais(MEIO, 60), 2, 200, 0);               // depois dos 30 dias não entra
    await regra(2, 'Ideia');
    if (volta) await regra(3, volta);
    await aprovada('perda', extra);
    const r = await ver();
    return { ...r.acompanhadas[0], o: de(r, 'perda') };
  };
  let a = await caso();
  assert.equal(a.situacao, 'boa');
  assert.deepEqual([a.antes, a.depois], [{ visitas: 100, achados: 30 }, { visitas: 100, achados: 30 }]);
  assert.equal(a.o.ainda_boas, 1);
  assert.equal((await caso({ depois: [100, 50] })).situacao, 'boa');
  a = await caso({ depois: [100, 10] });
  assert.equal(a.situacao, 'piorou');
  assert.deepEqual([a.o.aprovadas, a.o.ainda_boas, a.o.sem_dizer, a.o.acumulado.casos], [1, 0, 0, 1]);
  a = await caso({ volta: 'Volta para a regra 1.' });
  assert.equal(a.situacao, 'revertida');
  assert.deepEqual([a.o.revertidas, a.o.acumulado.casos, a.o.acumulado.boas], [1, 1, 0]);
  assert.equal((await caso({ volta: 'Outra ideia aprovada' })).situacao, 'boa');
  a = await caso({ depois: [99, 30] });
  assert.equal(a.situacao, 'sem_base');
  assert.deepEqual(a.faltam, { antes: 0, depois: 1 });
  assert.deepEqual([a.o.sem_dizer, a.o.acumulado.casos], [1, 0]);
  assert.equal((await caso({ antes: [99, 30] })).situacao, 'sem_base');
  a = await caso({ extra: { decidida_em: new Date(Date.now() - 5 * 864e5).toISOString() } });
  assert.equal(a.situacao, 'aguardando');
  assert.equal(a.o.acumulado.casos, 0);
});

test('mesma ronda se parece: regra nova e sorteio não mudam por causa de poucas rondas diferentes', async () => {
  const em = async (quando, versao, achados, sorteado) => { for (const a of achados) await ronda(quando, versao, 20, a, sorteado, 1); };
  const muito = [20, 20, 18, 18, 16, 12, 8, 4, 2, 2, 0, 0], pouco = [20, 18, 16, 12, 10, 6, 4, 2, 2, 0, 0, 0];   // 120 e 90 de 240
  await zerar();
  await em(mais(MEIO, 1), 1, muito);
  await em(mais(MEIO, 5), 2, pouco);
  await regra(2, 'Ideia');
  await aprovada('perda');
  assert.equal((await ver()).acompanhadas[0].situacao, 'boa');          // endereço a endereço diria "piorou"
  await zerar();
  await em(MEIO, 1, pouco, 0);
  await em(MEIO, 1, muito, 1);
  assert.equal((await ver()).vaga.proposta, 0.1);
});

test('menos de 12 rondas de um lado: ainda não dá para dizer', async () => {
  await zerar();
  await ronda(mais(MEIO, 1), 1, 100, 40);
  await ronda(mais(MEIO, 5), 2, 100, 5, 0, 11);
  await ronda(mais(MEIO, 5), 2, 100, 90, 1, 11);
  await regra(2, 'Ideia');
  await aprovada('perda');
  const r = await ver();
  assert.equal(r.acompanhadas[0].situacao, 'sem_base');
  assert.deepEqual(r.acompanhadas[0].faltam_rondas, { antes: 0, depois: 1 });
  assert.equal(r.vaga.proposta, 0.1);
  assert.match(r.vaga.conta, /ainda não dá para dizer\. Falta 1 ronda com endereço surpresa/);
});

test('tamanho do endereço surpresa: só com base, um passo por vez, entre 5% e 20%', async () => {
  const caso = async (surpresa, daRonda = [100, 20]) => {
    await zerar();
    await ronda(MEIO, 1, ...daRonda);
    await ronda(MEIO, 1, ...surpresa, 1);
    return (await ver()).vaga;
  };
  assert.equal((await caso([99, 90])).proposta, 0.1);
  assert.equal((await caso([100, 90], [99, 1])).proposta, 0.1);
  assert.equal((await caso([100, 22])).proposta, 0.1, 'diferença que pode ser sorte');
  assert.equal((await caso([100, 2])).proposta, 0.05);
  const v = await caso([100, 60]);
  assert.equal(v.proposta, 0.15);
  assert.match(v.conta, /60 de 100.*20 de 100.*de 10% para 15%/);
  const p = await propor();
  assert.equal(p.vaga, 0.15);
  assert.equal(await M.tamanhoVaga(db), 0.1);
  await decidir(p.id);
  assert.equal(await M.tamanhoVaga(db), 0.15);
  const depois = (await ver()).vaga;
  assert.equal(depois.proposta, 0.15, 'os mesmos números não empurram duas vezes');
  assert.match(depois.conta, /ainda não dá para dizer/);
});

test('aprovar, recusar, repetir e dois administradores juntos', async () => {
  await zerar();
  await varias('roteiro', 'igual', 5);
  await varias('loja', 'pior', 5);
  await aprovada('loja', { decidida_em: mais(MEIO, 2) });
  await ronda(mais(MEIO, 1), 1, 100, 10);
  await ronda(mais(MEIO, 5), 2, 100, 30);
  const duas = await Promise.allSettled([propor({ por: 'ANA' }), propor({ por: 'BIA' })]);
  assert.deepEqual(duas.map(x => x.status).sort(), ['fulfilled', 'rejected']);
  assert.equal(duas.find(x => x.status === 'rejected').reason.status, 409);
  const p = duas.find(x => x.status === 'fulfilled').value;
  assert.deepEqual(p.ordem, ['loja', 'vagacega', 'perda', 'roteiro']);
  assert.ok(p.conta.some(l => /1 de 6/.test(l)));
  const salvo = await db.get('SELECT client_id FROM ciclo_revisoes');
  const igual = await propor({ client_id: salvo.client_id });
  assert.equal(igual.repetido, true);
  assert.equal(igual.id, p.id);
  await assert.rejects(propor({ client_id: salvo.client_id, trimestre: '2026-T1' }), e => e.status === 409);
  const resp = await Promise.allSettled([decidir(p.id, true, 'ANA'), decidir(p.id, false, 'BIA')]);
  assert.deepEqual(resp.map(x => x.status).sort(), ['fulfilled', 'rejected']);
  const linha = await db.get('SELECT * FROM ciclo_revisoes');
  const sim = linha.decisao === 'aprovada';
  assert.equal((await decidir(p.id, sim, 'CAIO')).repetido, true);
  await assert.rejects(decidir(p.id, !sim), e => e.status === 409);
  assert.deepEqual(await db.get('SELECT * FROM ciclo_revisoes'), linha, 'a decisão é escrita uma vez');
  assert.deepEqual(await M.ordem(db), sim ? p.ordem : M.ORIGENS);
  await assert.rejects(decidir('nao-existe'), e => e.status === 404);
  await assert.rejects(M.decidir(db, { id: p.id, aprovar: 'sim', por: 'ANA' }), e => e.status === 400);
  await assert.rejects(M.propor(db, { por: 'ANA' }), e => e.status === 400);
});

test('recusada não vale; só a última aprovada vale', async () => {
  await zerar();
  await varias('roteiro', 'igual', 5);
  await ronda(MEIO, 1, 100, 20);
  await ronda(MEIO, 1, 100, 60, 1);
  await decidir((await propor()).id, false);
  assert.equal(await M.tamanhoVaga(db), 0.1);
  await decidir((await propor()).id, true);
  assert.equal(await M.tamanhoVaga(db), 0.15);
  await propor();                                        // pendente
  assert.equal(await M.tamanhoVaga(db), 0.15);
  assert.equal((await ver()).revisoes.length, 2);
});

test('valor mexido à mão na tabela não vale e não se aprova', async () => {
  await zerar();
  const poe = (vaga, ordem, decisao) => db.run('INSERT INTO ciclo_revisoes(id,client_id,trimestre,conta,ordem,vaga,criada_em,por,decisao,decidida_em) VALUES(?,?,?,?,?,?,?,?,?,?)',
    ['m' + ++seq, 'mc' + seq, TRI, '{}', ordem, vaga, MEIO, 'X', decisao, decisao && mais(MEIO, seq)]);
  for (const v of [0.5, 0, -1, 0.0499, 0.2001, 1, 'NaN', 'Infinity']) {
    await zerar();
    await poe(v, JSON.stringify(M.ORIGENS), 'aprovada');
    assert.equal(await M.tamanhoVaga(db), 0.1, String(v));
  }
  for (const o of ['["loja"]', '["loja","loja","perda","roteiro"]', '["criterio","vagacega","perda","loja"]', 'lixo', '{}']) {
    await zerar();
    await poe(0.2, o, 'aprovada');
    assert.deepEqual(await M.ordem(db), M.ORIGENS, o);
    assert.equal(await M.tamanhoVaga(db), 0.2);
  }
  await zerar();
  await poe(0.5, JSON.stringify(M.ORIGENS), null);
  const { pendente } = await ver();
  assert.equal(pendente.vaga, null);
  await assert.rejects(decidir(pendente.id), e => e.status === 409);
  await decidir(pendente.id, false);
});

test('trava: o ciclo só grava na própria tabela e ignora o que o pedido tentar mandar', async () => {
  await zerar();
  await varias('roteiro', 'igual', 5);
  await aprovada('loja');
  await regra(2, 'Ideia');
  await ronda(MEIO, 1, 100, 20);
  await ronda(MEIO, 1, 100, 60, 1);
  await db.run("INSERT INTO lotes(ean,lote,validade,endereco,qtd,atualizado_em) VALUES('789','L1','2027-01-01','1-A-1',5,?)", [MEIO]);
  const fotos = async () => JSON.stringify(await Promise.all(['lotes', 'eventos', 'produtos', 'usuarios', 'config', 'ciclo_disputas', 'ciclo_regras', 'ciclo_rondas', 'ciclo_previsoes', 'ciclo_achados']
    .map(t => db.all(`SELECT * FROM ${t}`))));
  const antes = await fotos(), sqls = [];
  const espiar = alvo => new Proxy(alvo, {
    get(o, k) {
      if (k === 'tx') return fn => o.tx(t => fn(espiar(t)));
      return typeof o[k] === 'function' ? (...a) => { sqls.push(String(a[0])); return o[k](...a); } : o[k];
    },
  });
  const veneno = { criterio: 'qualquer', minimo: 1, pesos: { fracao_vencido: 0 }, portao: false, vaga: 0.9, ordem: ['loja'], conta: 'x', decisao: 'aprovada', validade: '2099-01-01', preco: 0, saldo: 0 };
  const espiado = espiar(db);
  const p = await M.propor(espiado, { ...veneno, client_id: 'veneno', trimestre: TRI, por: 'ANA' });
  assert.equal(p.vaga, 0.15);
  assert.equal(p.decisao, null);
  assert.equal(p.ordem.length, 4);
  await M.decidir(espiado, { ...veneno, id: p.id, aprovar: true, por: 'ANA' });
  await M.relatorio(espiado, { ...veneno, trimestre: TRI });
  await M.ordem(espiado);
  await M.tamanhoVaga(espiado);
  const escritas = sqls.filter(s => /\b(INSERT\s+INTO|UPDATE\s+\w+\s+SET|DELETE\s+FROM|ALTER|DROP|TRUNCATE|CREATE)\b/i.test(s));
  assert.ok(escritas.length >= 2);
  assert.deepEqual(escritas.filter(s => !/^(INSERT INTO|UPDATE) ciclo_revisoes\b/.test(s)), []);
  assert.equal(await fotos(), antes);
  assert.throws(() => { M.VAGA.max = 0.9; }, TypeError);
  assert.throws(() => { M.ORIGENS.push('x'); }, TypeError);
});

test('vizinhos ausentes: sem tabelas do V-67 e sem o Diário', async () => {
  await zerar();
  const semTabela = { ...db, all: (s, a) => (/ciclo_(disputas|regras)/.test(s) ? Promise.reject(new Error('relation does not exist')) : db.all(s, a)) };
  const r = await M.relatorio(semTabela, { trimestre: TRI });
  assert.equal(r.sem_testes, true);
  assert.equal(r.ordem.muda, false);
  const id = require.resolve('../lib/ciclo/diario'), guardado = require.cache[id].exports;
  require.cache[id].exports = { SCHEMA: [], ROTAS: [] };
  try { assert.match((await ver()).vaga.conta, /ainda não dá para dizer/); } finally { require.cache[id].exports = guardado; }
  const quebrado = { run: async () => { throw new Error('x'); }, all: async () => { throw new Error('x'); } };
  assert.deepEqual(await M.ordem(quebrado), M.ORIGENS);
  assert.equal(await M.tamanhoVaga(quebrado), 0.1);
  await db.tx(async t => { assert.equal(await M.tamanhoVaga(t), 0.1); assert.deepEqual(await M.ordem(t), M.ORIGENS); });
});

test('rotas: só administrador; erro de entrada responde 4xx', async () => {
  await zerar();
  const entrar = async (nome, papel) => {
    await A.salvarUsuario(db, { nome, pin: '246810', papel, ativo: true });
    const r = await fetch(base + '/api/login', { method: 'POST', headers: { 'X-Requested-With': 'validade' }, body: JSON.stringify({ nome, pin: '246810' }) });
    return r.headers.get('set-cookie').split(';')[0];
  };
  const pede = async (metodo, url, cookie, body) => {
    const r = await fetch(base + url, { method: metodo, headers: { 'X-Requested-With': 'validade', ...(cookie && { cookie }) }, body: body && JSON.stringify(body) });
    return { status: r.status, dados: await r.json().catch(() => null) };
  };
  const chefe = await entrar('CHEFE', 'admin'), comum = await entrar('REPO', 'operador');
  for (const [m, u] of [['GET', '/api/ciclo/meta'], ['POST', '/api/ciclo/meta/propor'], ['POST', '/api/ciclo/meta/decidir']]) {
    assert.equal((await pede(m, u, null, m === 'POST' ? {} : undefined)).status, 401, u);
    assert.equal((await pede(m, u, comum, m === 'POST' ? {} : undefined)).status, 403, u);
  }
  assert.equal((await pede('GET', '/api/ciclo/meta?trimestre=' + TRI, chefe)).dados.trimestre, TRI);
  assert.equal((await pede('GET', '/api/ciclo/meta?trimestre=abc', chefe)).status, 400);
  assert.equal((await pede('POST', '/api/ciclo/meta/propor', chefe, [1])).status, 400);
  const p = await pede('POST', '/api/ciclo/meta/propor', chefe, { client_id: 'rota-1', trimestre: TRI, por: 'outro' });
  assert.equal(p.status, 200);
  assert.match(p.dados.por, /chefe/i);
  assert.equal((await pede('POST', '/api/ciclo/meta/decidir', chefe, { id: p.dados.id, aprovar: true })).dados.decisao, 'aprovada');
});

test('tela: desenha vazio, proposta, poucos casos e escapa o que vem do banco', async () => {
  await zerar();
  let secao, resposta;
  const ctx = { Aprender: { secao: s => { secao = s; } }, api: async () => resposta, toast() {}, uuid: () => 'u',
    esc: s => String(s).replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`) };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../public/ciclo/meta.js'), 'utf8'), ctx);
  assert.deepEqual([secao.ordem, secao.admin, secao.titulo], [800, true, 'O próprio ciclo está funcionando?']);
  resposta = await ver();
  let html = await secao.html();
  assert.match(html, /Nenhuma mudança de regra foi testada/);
  assert.match(html, /Não há mudança para propor/);
  await aprovada('loja', { motivo: '<img src=x>' });
  await propor();
  resposta = await ver();
  html = await secao.html();
  assert.match(html, /Poucos casos/);
  assert.match(html, /Proposta esperando/);
  assert.match(html, /ainda não dá para dizer/);
  assert.ok(!html.includes('<img'));
  assert.doesNotMatch(html, /undefined|NaN|null|amostra|campeã|inteligência/);
});

test('Oficina: sugere a frente com mais defeito novo, só se o arquivo existir', () => {
  const pasta = fs.mkdtempSync(path.join(os.tmpdir(), 'meta-'));
  try {
    assert.equal(M.testePrimeiro(pasta), null);
    const grava = novos => fs.writeFileSync(path.join(pasta, 'placar.json'), JSON.stringify({ rodadas: [{ rodada: 2, novos }] }));
    grava([{ frente: 'acesso' }, { frente: 'acesso' }, { frente: 'estoque' }]);
    assert.equal(M.testePrimeiro(pasta).frente, 'acesso');
    grava([{ frente: 'acesso' }, { frente: 'estoque' }]);
    assert.equal(M.testePrimeiro(pasta).frente, null);
    grava([]);
    assert.equal(M.testePrimeiro(pasta).frente, null);
    fs.writeFileSync(path.join(pasta, 'placar.json'), 'lixo');
    assert.equal(M.testePrimeiro(pasta), null);
  } finally { fs.rmSync(pasta, { recursive: true, force: true }); }
});
