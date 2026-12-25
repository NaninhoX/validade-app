'use strict';
// V-76 Validade Esperada (SF-035): com quantos dias de validade cada produto costuma chegar. Só lê; pergunta, não corrige.
// Método: mediana e desvio absoluto mediano (um valor absurdo no meio não mexe neles). A faixa normal vai de
// mediana - folga até mediana + folga, folga = maior entre 3 desvios (x1,4826), PISO_DIAS e PISO_PROP do prazo:
// os pisos evitam pergunta à toa quando as poucas entradas vieram quase iguais.
// Dois fornecedores: se os prazos se separam num vão grande, cada grupo com 2 entradas ou mais vira uma faixa.
// Um grupo de uma entrada só é tratado como exceção e não ensina nada.
const U = require('../util');
const { HttpError } = U;
const { avaliar } = require('../../public/ciclo/validade.js');

const MINIMO = 5, RECENTES = 30, PISO_DIAS = 30, PISO_PROP = 0.3, VAO_DIAS = 60, PARTE_MINIMA = 0.15, MAX_DIAS = 365 * 5;

const mediana = v => { const s = [...v].sort((a, b) => a - b), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };

// prazos (dias) → faixas [{ normal, min, max }], da mais comum para a menos comum
function aprender(prazos) {
  const s = [...prazos].sort((a, b) => a - b), vao = Math.max(VAO_DIAS, PISO_PROP * mediana(s));
  const grupos = [[s[0]]];
  for (let i = 1; i < s.length; i++) { if (s[i] - s[i - 1] > vao) grupos.push([]); grupos[grupos.length - 1].push(s[i]); }
  let bons = grupos.filter(g => g.length >= 2 && g.length >= PARTE_MINIMA * s.length);
  if (!bons.length) bons = [s];
  return bons.sort((a, b) => b.length - a.length).map(g => {
    const m = mediana(g), folga = Math.max(3 * 1.4826 * mediana(g.map(x => Math.abs(x - m))), PISO_DIAS, PISO_PROP * m);
    return { normal: Math.round(m), min: Math.max(0, Math.floor(m - folga)), max: Math.ceil(m + folga) };
  });
}

// Entradas que ensinam, por produto, da mais antiga para a mais nova. Ficam de fora: planilha (IMPORT e histórico), folha de
// papel (a hora gravada é a do lançamento, não a da chegada), desfeitas, tudo o que veio de conferência (contagem de prateleira
// e correção criam "entrada" sem ser chegada), validade "a confirmar" ou confirmada depois (o evento guarda a provisória),
// entrada cuja data a conferência trocou depois, já vencidas e mais de 5 anos.
async function entradas(db, eans) {
  const so = eans ? ` AND e.ean IN (${eans.map(() => '?').join(',')})` : '';
  const [evs, ajustes] = await Promise.all([
    db.all(`SELECT e.ts, e.ean, e.lote, e.validade, e.lote_id FROM eventos e LEFT JOIN lotes l ON l.id = e.lote_id
      WHERE e.tipo='RECEBIMENTO' AND e.desfeito=0 AND e.historico=0 AND COALESCE(l.validade_confirmar,0)=0
      AND COALESCE(e.client_id,'') NOT LIKE 'conf-%' AND COALESCE(e.obs,'') NOT LIKE 'Folha FIFO%'${so} ORDER BY e.ts, e.id`, eans || []),
    db.all(`SELECT e.lote_id, e.motivo FROM eventos e WHERE e.tipo='AJUSTE' AND e.desfeito=0
      AND (e.motivo LIKE 'Validade confirmada%' OR e.motivo LIKE 'Corrigido para o lote %')${so}`, eans || []),
  ]);
  const tirar = new Map();                              // lote_id → validades que a correção deu (null: tira tudo)
  for (const a of ajustes) {
    const nova = /\((\d{4}-\d{2}-\d{2})\)$/.exec(a.motivo);
    if (a.motivo.startsWith('Validade confirmada')) { if (!a.motivo.includes('veio do lote')) tirar.set(a.lote_id, null); }
    else if (nova && tirar.get(a.lote_id) !== null) tirar.set(a.lote_id, [...(tirar.get(a.lote_id) || []), nova[1]]);
  }
  const porEan = new Map(), vistos = new Set();
  for (const e of evs) {
    const t = tirar.get(e.lote_id);
    if (t === null || t?.some(v => v !== e.validade)) continue;
    const dia = U.hojeISO(new Date(e.ts)), prazo = U.diasAte(e.validade, dia), k = [e.ean, e.lote, e.validade, dia].join('\u0001');
    if (!(prazo >= 0 && prazo <= MAX_DIAS) || vistos.has(k)) continue;
    vistos.add(k);
    if (!porEan.has(e.ean)) porEan.set(e.ean, []);
    porEan.get(e.ean).push({ dia, validade: e.validade, prazo });
  }
  return porEan;
}

const ligada = db => require('../ciclo').ligado(db, 'validade');

async function esperada(db, { ean, validade } = {}) {
  if (!U.normEan(ean)) throw new HttpError(400, 'EAN inválido');
  const data = validade === undefined || validade === null || validade === '' ? null : U.parseData(validade);
  if (validade && !data) throw new HttpError(400, 'validade inválida');
  if (!await ligada(db)) return { ligado: false, sabe: false };
  const p = await require('../service').getProduto(db, ean);
  const lista = p ? ((await entradas(db, [p.ean])).get(p.ean) || []).slice(-RECENTES) : [];
  if (lista.length < MINIMO) return { ligado: true, sabe: false, faltam: MINIMO - lista.length };
  const faixas = aprender(lista.map(e => e.prazo));
  return { ligado: true, sabe: true, entradas: lista.length, normal: faixas[0].normal, faixas,
    informada: data ? avaliar(faixas, data, U.hojeISO()) : null };
}

// Para o aparelho perguntar sem rede: { código sem zeros à esquerda: faixas }, com os outros códigos do mesmo produto.
async function esperadaVarios(db, { eans } = {}) {
  if (!await ligada(db)) return { ligado: false, faixas: {} };
  let so = null;
  if (eans) {
    const S = require('../service');
    so = [];
    for (const e of eans.slice(0, 500)) { const p = await S.getProduto(db, e); if (p) so.push(p.ean); }
    if (!so.length) return { ligado: true, faixas: {} };
  }
  const faixas = {};
  for (const [ean, lista] of await entradas(db, so)) if (lista.length >= MINIMO) faixas[U.eanKey(ean)] = aprender(lista.slice(-RECENTES).map(e => e.prazo));
  for (const a of await db.all('SELECT alias_ean, ean FROM produto_codigos')) {
    const f = faixas[U.eanKey(a.ean)];
    if (f) faixas[U.eanKey(a.alias_ean)] = f;
  }
  return { ligado: true, faixas };
}

// Quantos produtos já têm base e quais tiveram a última entrada fora do que as anteriores ensinaram.
async function produtos(db) {
  if (!await ligada(db)) return { ligado: false };
  let comBase = 0;
  const fogem = [], nomes = new Map((await db.all('SELECT ean, nome FROM produtos')).map(p => [p.ean, p.nome]));
  for (const [ean, lista] of await entradas(db)) {
    if (lista.length < MINIMO) continue;
    comBase++;
    if (lista.length === MINIMO) continue;                 // a última só é comparada quando as anteriores já bastam
    const u = lista[lista.length - 1], faixas = aprender(lista.slice(0, -1).slice(-RECENTES).map(e => e.prazo));
    if (avaliar(faixas, u.validade, u.dia).fora) fogem.push({ ean, nome: nomes.get(ean) || null, dia: u.dia, validade: u.validade, prazo: u.prazo, faixas });
  }
  fogem.sort((a, b) => b.dia.localeCompare(a.dia));
  return { ligado: true, minimo: MINIMO, com_base: comBase, fogem: fogem.slice(0, 20) };
}

const ROTAS = [
  ['GET', /^\/api\/ciclo\/validade$/, {}, c => esperada(c.db, { ean: c.q.get('ean'), validade: c.q.get('validade') })],
  ['GET', /^\/api\/ciclo\/validade\/faixas$/, {}, c => esperadaVarios(c.db, { eans: c.q.get('eans')?.split(',') })],
  ['GET', /^\/api\/ciclo\/validade\/produtos$/, { admin: true }, c => produtos(c.db)],
];

module.exports = { SCHEMA: [], ROTAS, MINIMO, aprender, avaliar, esperada, esperadaVarios, produtos };
