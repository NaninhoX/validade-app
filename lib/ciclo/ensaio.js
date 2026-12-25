'use strict';
// V-74 Ensaio de Desconto (SF-035): a loja compara dois descontos em pares de lotes parecidos. O preço é sempre decisão de uma
// pessoa: aqui só se sugerem lotes, sorteia-se o lado de cada um e se leem os eventos. Quem etiqueta é a pessoa (evento ETIQUETA).
// Grava apenas em ciclo_ensaios e ciclo_ensaio_lotes. O critério não muda depois de aberto; o encerramento se escreve uma vez.
const crypto = require('node:crypto');
const U = require('../util');
const { HttpError } = U;

// Quantos pares (um lote de cada lado) para enxergar a diferença entre p1 e p2, com 5% bicaudal e 80% de chance de enxergar:
//   n = [ z(α/2)·√(2·p̄·(1−p̄)) + z(β)·√(p1(1−p1) + p2(1−p2)) ]² / (p1 − p2)²,  p̄ = (p1+p2)/2, z(α/2)=1,959964, z(β)=0,841621
// Em volta da metade: 70×30 → 24 pares; 65×35 → 43; 60×40 → 97.
const Z = 1.959964, Z_PODER = 0.841621;
function paresNecessarios(p1, p2) {
  const m = (p1 + p2) / 2;
  return Math.ceil((Z * Math.sqrt(2 * m * (1 - m)) + Z_PODER * Math.sqrt(p1 * (1 - p1) + p2 * (1 - p2))) ** 2 / (p1 - p2) ** 2);
}
const PARES = [[7, 3], [6.5, 3.5], [6, 4]].map(([a, b]) => ({ a, b, pares: paresNecessarios(a / 10, b / 10) }));
const MINIMO = PARES[0].pares;                                  // por lado; abaixo disso não há veredito
const MAX_DIAS = 7, MAX_PRECO = 0.2, MAX_SALDO = 0.3;           // o que é "parecido"
const CRITERIO = 'Saiu tudo por venda até o dia da validade. Duas proporções, bicaudal, 5%, só no prazo.';

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS ciclo_ensaios (
    id TEXT PRIMARY KEY, client_id TEXT NOT NULL UNIQUE, pedido TEXT NOT NULL, desconto_a INTEGER NOT NULL, desconto_b INTEGER NOT NULL,
    criterio TEXT NOT NULL, prazo TEXT NOT NULL, minimo INTEGER NOT NULL, semente TEXT NOT NULL, ev_marca BIGINT NOT NULL,
    criado_em TEXT NOT NULL, por TEXT NOT NULL, encerrado_em TEXT, encerrado_por TEXT, resultado TEXT)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS ux_ciclo_ensaio_aberto ON ciclo_ensaios ((1)) WHERE encerrado_em IS NULL`,
  `CREATE TABLE IF NOT EXISTS ciclo_ensaio_lotes (
    ensaio_id TEXT NOT NULL, par INTEGER NOT NULL, lado TEXT NOT NULL, ean TEXT NOT NULL, lote TEXT NOT NULL, validade TEXT NOT NULL,
    endereco TEXT NOT NULL, lote_id BIGINT NOT NULL, nome TEXT NOT NULL, qtd INTEGER NOT NULL, preco DOUBLE PRECISION,
    PRIMARY KEY (ensaio_id, ean, lote, validade))`,
];

const chave = x => JSON.stringify([x.ean, x.lote, x.validade]);
const ligado = db => require('../ciclo').ligado(db, 'ensaio');
async function exigeLigado(db) {
  if (!await ligado(db)) throw new HttpError(409, 'Ligue “Comparar dois descontos” em “O que está ligado”.');
}
const aberto = db => db.get('SELECT * FROM ciclo_ensaios WHERE encerrado_em IS NULL');

// ---------- sugestão ----------
function parecidos(x, y) {
  if (chave(x) === chave(y)) return false;
  const mesmo = x.ean === y.ean;
  if (mesmo && x.endereco === y.endereco) return false;          // dois preços lado a lado: o cliente escolhe o mais barato
  if (!mesmo && !(x.categoria && x.categoria === y.categoria && x.preco > 0 && y.preco > 0 &&
    Math.abs(x.preco - y.preco) <= MAX_PRECO * Math.max(x.preco, y.preco))) return false;
  return Math.abs(x.dias - y.dias) <= MAX_DIAS && Math.abs(x.qtd - y.qtd) <= Math.max(1, Math.round(MAX_SALDO * Math.max(x.qtd, y.qtd)));
}

// Lotes que podem entrar: na faixa de oferta da loja, num endereço só, sem etiqueta nem dúvida de validade, fora de teste aberto.
async function elegiveis(db) {
  const S = require('../service');
  const [linhas, etiquetas, emTeste] = await Promise.all([
    S.lotesAtivos(db),
    db.all("SELECT DISTINCT ean, lote, validade FROM eventos WHERE tipo = 'ETIQUETA' AND desfeito = 0"),
    db.all('SELECT l.ean, l.lote, l.validade FROM ciclo_ensaio_lotes l JOIN ciclo_ensaios e ON e.id = l.ensaio_id WHERE e.encerrado_em IS NULL'),
  ]);
  const fora = new Set([...etiquetas, ...emTeste].map(chave)), porLote = new Map();
  for (const l of linhas) (porLote.get(chave(l)) || porLote.set(chave(l), []).get(chave(l))).push(l);
  const out = [];
  for (const [k, ls] of porLote) {
    const l = ls[0];
    if (ls.length !== 1 || fora.has(k) || l.acao || l.a_confirmar || l.misto || l.dias < 1 || !(l.desconto > 0) || !l.endereco) continue;
    out.push({ lote_id: Number(l.id), ean: l.ean, lote: l.lote, validade: l.validade, endereco: l.endereco, nome: l.nome || l.ean,
      categoria: l.categoria || null, preco: l.preco ?? null, qtd: Number(l.qtd), dias: l.dias });
  }
  return out.sort((a, b) => a.dias - b.dias || a.lote_id - b.lote_id);
}

function formarPares(cands) {
  const usados = new Set(), pares = [];
  const nota = (x, y) => (x.ean === y.ean ? 0 : 100) + Math.abs(x.dias - y.dias) + Math.abs(x.qtd - y.qtd);
  for (const x of cands) {
    if (usados.has(x.lote_id)) continue;
    let melhor = null;
    for (const y of cands) if (y !== x && !usados.has(y.lote_id) && parecidos(x, y) && (!melhor || nota(x, y) < nota(x, melhor))) melhor = y;
    if (!melhor) continue;
    usados.add(x.lote_id).add(melhor.lote_id);
    pares.push([x, melhor]);
  }
  return pares;
}

async function sugerir(db) {
  await exigeLigado(db);
  const pares = formarPares(await elegiveis(db));
  return { pares: pares.map(([x, y]) => ({ lotes: [x, y], mesmo_produto: x.ean === y.ean })), minimo: MINIMO };
}

// Quem recebe qual desconto em cada par sai da semente, não de quem abre.
function sortear(pares, semente) {
  return pares.map((p, i) => (crypto.createHash('sha256').update(`${semente}:${i}`).digest()[0] & 1 ? [p[1], p[0]] : [p[0], p[1]]));
}

// ---------- abrir ----------
function pct(v) {
  const n = typeof v === 'number' || (typeof v === 'string' && v.trim() !== '') ? Number(v) : NaN;
  if (!Number.isInteger(n) || n < 1 || n > 90) throw new HttpError(400, 'Cada desconto vai de 1 a 90, sem casas depois da vírgula.');
  return n;
}
const texto = (v, max) => typeof v === 'string' && v.trim() !== '' && v.length <= max;

async function abrir(db, d, { semente } = {}) {
  const { client_id, pares, por } = d || {};
  if (!texto(client_id, 80) || !texto(por, 80)) throw new HttpError(400, 'Pedido incompleto. Recarregue a tela.');
  const a = pct(d.desconto_a), b = pct(d.desconto_b);
  if (a === b) throw new HttpError(400, 'Os dois descontos precisam ser diferentes.');
  if (!Array.isArray(pares) || !pares.length || pares.length > 200 ||
      pares.some(p => !Array.isArray(p) || p.length !== 2 || p.some(i => !Number.isSafeInteger(i) || i < 1))) throw new HttpError(400, 'Escolha pelo menos um par de lotes.');
  const ids = pares.flat();
  if (new Set(ids).size !== ids.length) throw new HttpError(400, 'Um lote só pode entrar uma vez.');
  const ordenados = pares.map(p => [...p].sort((x, y) => x - y)).sort((x, y) => x[0] - y[0]);
  const pedido = JSON.stringify([a, b, ordenados]);
  const repetido = async t => {
    const e = await t.get('SELECT id, pedido FROM ciclo_ensaios WHERE client_id = ?', [client_id]);
    if (e && e.pedido !== pedido) throw new HttpError(409, 'Este pedido já foi usado com outra escolha. Recarregue a tela.');
    return e ? { id: e.id, repetido: true } : null;
  };
  try {
    return await db.tx(async t => {
      const ja = await repetido(t);
      if (ja) return ja;
      await exigeLigado(t);
      if (await aberto(t)) throw new HttpError(409, 'Já há um teste aberto. Encerre antes de começar outro.');
      const porId = new Map((await elegiveis(t)).map(c => [c.lote_id, c]));
      const escolhidos = ordenados.map(p => p.map(i => porId.get(i)));
      if (escolhidos.some(([x, y]) => !x || !y || !parecidos(x, y))) throw new HttpError(409, 'Os lotes mudaram. Peça a sugestão de novo.');
      const id = crypto.randomUUID(), s = semente || crypto.randomBytes(12).toString('hex'), todos = escolhidos.flat();
      // o prazo é o dia seguinte à última validade: aí todo lote já teve o seu desfecho
      const ultima = todos.map(l => l.validade).sort().at(-1);
      const prazo = new Date(Date.parse(ultima + 'T00:00:00Z') + 864e5).toISOString().slice(0, 10);
      const marca = Number((await t.get('SELECT COALESCE(MAX(id), 0) AS n FROM eventos')).n);
      await t.run(`INSERT INTO ciclo_ensaios(id,client_id,pedido,desconto_a,desconto_b,criterio,prazo,minimo,semente,ev_marca,criado_em,por)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`, [id, client_id, pedido, a, b, CRITERIO, prazo, MINIMO, s, marca, U.agoraISO(), por]);
      for (const [par, dupla] of sortear(escolhidos, s).entries()) {
        for (const [i, l] of dupla.entries()) {
          await t.run('INSERT INTO ciclo_ensaio_lotes(ensaio_id,par,lado,ean,lote,validade,endereco,lote_id,nome,qtd,preco) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
            [id, par + 1, i ? 'b' : 'a', l.ean, l.lote, l.validade, l.endereco, l.lote_id, l.nome, l.qtd, l.preco]);
        }
      }
      return { id };
    });
  } catch (e) {
    if (e.code !== '23505') throw e;                            // dois pedidos ao mesmo tempo
    const ja = await repetido(db);
    if (ja) return ja;
    throw new HttpError(409, 'Já há um teste aberto. Encerre antes de começar outro.');
  }
}

// ---------- veredito ----------
// a, b = { n: lotes que contam, ok: saíram por venda a tempo }. Uma espiada só: naHora = o prazo chegou.
function veredito({ a, b, minimo = MINIMO, naHora = false } = {}) {
  for (const x of [a, b]) {
    if (!x || !Number.isInteger(x.n) || !Number.isInteger(x.ok) || x.ok < 0 || x.ok > x.n) throw new HttpError(400, 'Contagem inválida.');
  }
  const faltam = { a: Math.max(0, minimo - a.n), b: Math.max(0, minimo - b.n) };
  if (!naHora || faltam.a || faltam.b) return { pode: false, vencedor: null, faltam, na_hora: naHora };
  const m = (a.ok + b.ok) / (a.n + b.n), erro = Math.sqrt(m * (1 - m) * (1 / a.n + 1 / b.n));
  const z = erro ? (a.ok / a.n - b.ok / b.n) / erro : 0;
  return { pode: true, vencedor: Math.abs(z) >= Z ? (z > 0 ? 'a' : 'b') : null, z, faltam, na_hora: true };
}

// O lote em teste aberto mostra o desconto sorteado para ele em todas as telas, para ninguém trocar a etiqueta sem querer.
// `desconto_faixa` guarda o desconto da loja. Vencido ou que venceu o prazo do teste volta à regra da loja.
async function marcarDescontos(db, rows, rotulo) {
  if (!rows.length || !await ligado(db)) return;
  const lotes = await require('./protegido')(db, 'ensaio', [], () => db.all(`SELECT l.ean, l.lote, l.validade, CASE WHEN l.lado = 'a' THEN e.desconto_a ELSE e.desconto_b END AS pct
    FROM ciclo_ensaio_lotes l JOIN ciclo_ensaios e ON e.id = l.ensaio_id WHERE e.encerrado_em IS NULL AND e.prazo >= ?`, [U.hojeISO()]));
  const teste = new Map(lotes.map(l => [chave(l), Number(l.pct)]));
  for (const r of rows) {
    const pct = teste.get(chave(r));
    if (pct === undefined || r.dias <= 0 || !(r.desconto > 0)) continue;
    const colada = r.acao === rotulo(pct);
    Object.assign(r, { desconto_faixa: r.desconto, desconto: pct, estrategia: `Oferta ${pct}%`, em_teste: true, etiquetado: colada, etiquetar: !colada,
      preco_desc: r.preco === null ? null : +(r.preco * (1 - pct / 100)).toFixed(2) });
  }
}

// ---------- andamento ----------
// O que aconteceu com um lote desde a abertura. evs = eventos dele, na ordem; saldo = unidades dele hoje, em todos os endereços.
function desfecho(l, evs, saldo, desconto, hoje) {
  const noPrazo = e => U.hojeISO(new Date(e.ts)) <= l.validade;
  const etiquetas = evs.filter(e => e.tipo === 'ETIQUETA' && e.qtd_antes > 0 && noPrazo(e));
  const coladas = [...new Set(etiquetas.map(e => +(/(\d+)%/.exec(e.motivo || '')?.[1] || 0)))];
  const desde = coladas.length === 1 && coladas[0] === desconto ? etiquetas.map(e => e.ts).sort()[0] : null;
  let vendidas = 0, reais = 0, semPreco = 0, perda = false, contagem = 0, entrou = false, misturado = false, corrigido = false;
  for (const e of evs) {
    if (e.tipo === 'BAIXA' && (e.motivo === 'Venda' || e.motivo === 'Liquidação') && noPrazo(e)) {
      const q = -e.delta;
      vendidas += q;
      if (l.preco === null) semPreco += q; else reais += q * l.preco * (desde && e.ts >= desde ? 1 - desconto / 100 : 1);
    } else if (e.tipo === 'BAIXA') perda = true;
    else if (e.tipo.startsWith('MISTURA')) misturado = true;
    else if (/^(Corrigido para o lote|Validade confirmada)/.test(e.motivo || '')) corrigido = true;
    else if (e.tipo === 'CONTAGEM' || e.tipo === 'AJUSTE') contagem += e.delta;
    else if ((e.tipo === 'RECEBIMENTO' || e.tipo === 'IMPORT') && e.delta > 0) entrou = true;
  }
  const venceu = hoje > l.validade;
  const resultado = saldo === 0 && !perda && vendidas > 0 ? 'vendeu' : venceu || perda ? 'sobrou' : null;
  const fora = corrigido ? 'corrigido' : misturado ? 'misturado' : entrou || contagem > 0 ? 'entrou' : contagem < 0 ? 'contagem'
    : coladas.some(p => p !== desconto) ? 'outra_etiqueta' : !desde && (resultado || venceu || saldo === 0) ? 'sem_etiqueta' : null;
  return { situacao: fora ? 'fora' : !desde ? 'colar' : resultado || 'aberto', motivo: fora, coladas,
    vendidas, sobrou: Math.max(0, l.qtd - vendidas), reais: +reais.toFixed(2), sem_preco: semPreco };
}

async function avaliar(db, e) {
  const lotes = await db.all('SELECT * FROM ciclo_ensaio_lotes WHERE ensaio_id = ? ORDER BY par, lado', [e.id]);
  const eans = [...new Set(lotes.map(l => l.ean))], em = eans.map(() => '?').join(',');
  const [evs, linhas] = await Promise.all([
    db.all(`SELECT ts, tipo, ean, lote, validade, delta, qtd_antes, motivo FROM eventos WHERE id > ? AND desfeito = 0 AND historico = 0 AND ean IN (${em}) ORDER BY id`, [e.ev_marca, ...eans]),
    db.all(`SELECT id, ean, lote, validade, endereco, qtd FROM lotes WHERE ean IN (${em}) ORDER BY id`, eans),
  ]);
  const hoje = U.hojeISO(), naHora = hoje >= e.prazo;
  const lados = Object.fromEntries(['a', 'b'].map(x => [x, { desconto: e['desconto_' + x], n: 0, ok: 0, abertos: 0, fora: 0, unidades: 0, vendidas: 0, sobrou: 0, reais: 0, sem_preco: 0 }]));
  const lista = lotes.map(l => {
    const k = chave(l), meus = linhas.filter(x => chave(x) === k), comSaldo = meus.filter(x => x.qtd > 0);
    const r = desfecho(l, evs.filter(x => chave(x) === k), comSaldo.reduce((s, x) => s + x.qtd, 0), e['desconto_' + l.lado], hoje);
    const g = lados[l.lado];
    if (r.situacao === 'fora') g.fora++;
    else if (r.situacao === 'vendeu' || r.situacao === 'sobrou') {
      g.n++; if (r.situacao === 'vendeu') g.ok++;
      g.unidades += l.qtd; g.vendidas += r.vendidas; g.sobrou += r.sobrou; g.reais = +(g.reais + r.reais).toFixed(2); g.sem_preco += r.sem_preco;
    } else g.abertos++;
    return { par: l.par, lado: l.lado, nome: l.nome, lote: l.lote, validade: l.validade, qtd: l.qtd, desconto: e['desconto_' + l.lado], ...r,
      onde: (comSaldo.length ? comSaldo : [{ id: l.lote_id, endereco: l.endereco, qtd: 0 }]).map(x => ({ lote_id: Number(x.id), endereco: x.endereco, qtd: x.qtd })) };
  });
  return { id: e.id, desconto_a: e.desconto_a, desconto_b: e.desconto_b, criado_em: e.criado_em, por: e.por, prazo: e.prazo, minimo: e.minimo,
    criterio: e.criterio, semente: e.semente, lados, lotes: lista, veredito: veredito({ a: lados.a, b: lados.b, minimo: e.minimo, naHora }) };
}

async function andamento(db) {
  const [on, e, velhos] = await Promise.all([ligado(db), aberto(db),
    db.all('SELECT resultado FROM ciclo_ensaios WHERE encerrado_em IS NOT NULL ORDER BY encerrado_em DESC LIMIT 5')]);
  const atual = !e ? null : on ? await avaliar(db, e)
    : { id: e.id, desconto_a: e.desconto_a, desconto_b: e.desconto_b, criado_em: e.criado_em, prazo: e.prazo, pausado: true };
  return { ligado: on, minimo: MINIMO, pares: PARES, aberto: atual, anteriores: velhos.map(v => JSON.parse(v.resultado)) };
}

async function encerrar(db, { id, por } = {}) {
  if (!texto(id, 80) || !texto(por, 80)) throw new HttpError(400, 'Pedido incompleto. Recarregue a tela.');
  return db.tx(async t => {
    const e = await t.get('SELECT * FROM ciclo_ensaios WHERE id = ? FOR UPDATE', [id]);
    if (!e) throw new HttpError(404, 'Teste não encontrado.');
    if (e.encerrado_em) return { ...JSON.parse(e.resultado), repetido: true };
    await exigeLigado(t);
    const em = U.agoraISO();
    const resultado = { ...await avaliar(t, e), encerrado_em: em, encerrado_por: por };
    await t.run('UPDATE ciclo_ensaios SET encerrado_em = ?, encerrado_por = ?, resultado = ? WHERE id = ? AND encerrado_em IS NULL', [em, por, JSON.stringify(resultado), id]);
    return resultado;
  });
}

const corpo = c => (c.body && typeof c.body === 'object' && !Array.isArray(c.body) ? c.body : {});
const ROTAS = [
  ['GET', /^\/api\/ciclo\/ensaio$/, { admin: true }, c => andamento(c.db)],
  ['GET', /^\/api\/ciclo\/ensaio\/sugestao$/, { admin: true }, c => sugerir(c.db)],
  ['POST', /^\/api\/ciclo\/ensaio\/abrir$/, { admin: true }, c => abrir(c.db, { ...corpo(c), por: c.operador })],
  ['POST', /^\/api\/ciclo\/ensaio\/encerrar$/, { admin: true }, c => encerrar(c.db, { id: corpo(c).id, por: c.operador })],
];

module.exports = { SCHEMA, ROTAS, MINIMO, PARES, paresNecessarios, parecidos, formarPares, sortear, sugerir, abrir, andamento, encerrar, veredito, marcarDescontos };
