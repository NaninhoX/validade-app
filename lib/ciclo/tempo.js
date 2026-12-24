'use strict';
// V-77 Ronda do Meu Tempo (SF-035): quanto a LOJA leva por trecho de ronda e quantos endereços cabem no tempo. Só lê.
// O tempo nunca é de uma pessoa: o nome do operador só separa sequências aqui dentro (para não misturar dois aparelhos)
// e não sai de nenhuma função.
const U = require('../util');
const { HttpError } = U;

const SCHEMA = [];
const MINIMO = 30;                    // trechos de um endereço a outro antes de dizer qualquer número
const DIAS = 90;                      // o ritmo de meses atrás não é o de hoje
const MINIMO_LOTE = 10, MINIMO_CAMINHADA = 5;
const SORTEIOS = 1000;

// Pausa: cliente, telefone, almoço. O corte é 5 vezes o trecho típico (a mediana quase não se mexe com as próprias pausas),
// nunca abaixo de 5 min (endereço cheio demora) nem acima de 15 min (ninguém leva isso num endereço).
const corteDe = tipico => Math.min(900, Math.max(300, 5 * tipico));
const RAPIDO = 3;                     // segundos: ninguém troca de endereço antes disso; é envio em rajada
const FOLGA_RELOGIO = 60e3;

const mediana = v => { if (!v.length) return 0; const s = [...v].sort((a, b) => a - b), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const gondolaDe = end => U.parseEndereco(end).gondola ?? +(end.match(/^(\d{1,2})/)?.[1] ?? 99);
const tipoDe = (de, para) => (de !== null && gondolaDe(de) === gondolaDe(para) ? 'mesma' : 'troca');
const deRonda = e => String(e.motivo || '').startsWith('Ronda:') || e.tipo === 'ETIQUETA' || (e.tipo === 'BAIXA' && e.motivo === 'RMA');

// Sequências de lançamentos, uma por aparelho (nome do operador), com o que não serve já fora.
async function sequencias(db, dias) {
  const desde = new Date(Date.now() - dias * 864e5).toISOString();
  // fora: histórico importado, mudança de layout e a segunda metade de uma mudança de endereço (criaria um endereço visitado falso)
  const evs = await db.all(`SELECT ts, tipo, lote_id, endereco, operador, motivo, desfeito, recebido_em FROM eventos
    WHERE ts >= ? AND historico=0 AND tipo NOT IN ('IMPORT','TRANSF_ENTRADA','MISTURA_ENTRADA') AND COALESCE(grupo,'') NOT LIKE 'plano-%' ORDER BY id`, [desde]);
  const por = new Map(), ruins = new Set();
  for (const e of evs) {
    const chave = String(e.operador || '').toUpperCase(), quando = Date.parse(e.ts);
    let s = por.get(chave);
    if (!s) por.set(chave, s = { lista: [], maior: 0, dias: new Set() });
    // relógio incoerente: hora à frente do recebimento, ou andando para trás na ordem em que o servidor recebeu
    const adiantado = e.recebido_em && quando - Date.parse(e.recebido_em) > FOLGA_RELOGIO;
    if (adiantado || s.maior - quando > FOLGA_RELOGIO) { s.dias.add(U.hojeISO(new Date(quando))); if (!adiantado) s.dias.add(U.hojeISO(new Date(s.maior))); }
    else s.maior = Math.max(s.maior, quando);
    s.lista.push({ ...e, quando });
  }
  let relogio = 0;
  const saida = [];
  for (const s of por.values()) {
    let lista = s.lista.sort((a, b) => a.quando - b.quando);     // sort estável: empate fica na ordem de chegada
    if (s.dias.size) {
      lista = lista.map(e => (s.dias.has(U.hojeISO(new Date(e.quando))) ? (ruins.add(e), { ...e, endereco: '' }) : e));
      relogio += ruins.size; ruins.clear();
    }
    saida.push(lista);
  }
  // em ordem de tempo, nunca de nome
  return { listas: saida.sort((a, b) => a[0].quando - b[0].quando), relogio };
}

// Lançamentos seguidos no mesmo endereço viram uma visita.
function visitas(lista) {
  const out = [];
  let v = null;
  for (const e of lista) {
    if (!e.endereco) { v = null; out.push(null); continue; }
    if (!v || v.endereco !== e.endereco) out.push(v = { endereco: e.endereco, lotes: new Set(), passos: [], ronda: false, desfeito: false, fim: 0 });
    if (e.desfeito) v.desfeito = true;
    if (deRonda(e)) v.ronda = true;
    const antes = v.passos.at(-1);
    v.passos.push({ lote: e.lote_id, quando: e.quando, dentro: antes && antes.lote !== e.lote_id ? (e.quando - antes.quando) / 1000 : null });
    v.lotes.add(e.lote_id);
    v.fim = e.quando;
  }
  return out;
}

// O modelo da loja. `restos` = quanto cada trecho real fugiu do previsto, na ordem em que aconteceu (para a faixa).
async function medir(db, dias = DIAS) {
  const { listas, relogio } = await sequencias(db, dias);
  const trechos = [], dentro = [], descartados = { pausa: 0, rajada: 0, desfeito: 0, relogio };
  for (const lista of listas) {
    let antes = null;
    for (const v of visitas(lista)) {
      // o intervalo vai do último lançamento de um endereço ao último do seguinte: caminhar até lá e conferir
      if (antes && v && antes.ronda && v.ronda) {
        if (antes.desfeito || v.desfeito) descartados.desfeito++;
        else {
          const s = (v.fim - antes.fim) / 1000;
          if (s < RAPIDO) descartados.rajada++;
          else trechos.push({ s, tipo: tipoDe(antes.endereco, v.endereco), lotes: v.lotes.size, passos: v.passos });
        }
      }
      antes = v;
    }
  }
  const corte = corteDe(mediana(trechos.map(t => t.s)));
  const bons = trechos.filter(t => t.s <= corte);
  descartados.pausa = trechos.length - bons.length;
  const base = { intervalos: bons.length, descartados };
  if (bons.length < MINIMO) return { ...base, sabe: false, faltam: MINIMO - bons.length };
  for (const t of bons) for (const p of t.passos) if (p.dentro !== null && p.dentro <= corte) dentro.push(p.dentro);
  const porLote = dentro.length >= MINIMO_LOTE ? mediana(dentro) : 0;
  const caminhada = t => Math.max(0, t.s - porLote * t.lotes);
  const geral = mediana(bons.map(caminhada));
  const anda = Object.fromEntries(['mesma', 'troca'].map(k => {
    const so = bons.filter(t => t.tipo === k);
    return [k, so.length >= MINIMO_CAMINHADA ? mediana(so.map(caminhada)) : geral];
  }));
  const medidas = Object.fromEntries(['mesma', 'troca'].map(k => [k, bons.filter(t => t.tipo === k).length >= MINIMO_CAMINHADA]));
  return {
    ...base, sabe: true, corte, porLote, anda, medidas, tipico: mediana(bons.map(t => t.s)),
    restos: bons.map(t => t.s - anda[t.tipo] - porLote * t.lotes),
  };
}

// Sorteio com semente fixa: o mesmo histórico dá sempre a mesma resposta.
function sorteio(semente) {
  return () => {
    semente = (semente + 0x6D2B79F5) | 0;
    let t = Math.imul(semente ^ (semente >>> 15), 1 | semente);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Duração de uma ronda na ordem dada: soma do previsto mais o que trechos SEGUIDOS do histórico fugiram (um dia lento é lento inteiro).
// Devolve segundos: meio (metade das vezes leva menos), de e ate (8 em cada 10 vezes cai entre os dois).
function simular(m, enderecos) {
  let previsto = 0, antes = null;
  for (const e of enderecos) { previsto += m.anda[tipoDe(antes, e.endereco)] + m.porLote * (e.lotes || 1); antes = e.endereco; }
  const acaso = sorteio(77), N = m.restos.length, somas = [];
  for (let k = 0; k < SORTEIOS; k++) {
    let soma = previsto, i = Math.floor(acaso() * N);
    for (let j = 0; j < enderecos.length; j++) soma += m.restos[(i + j) % N];
    somas.push(Math.max(0, soma));
  }
  somas.sort((a, b) => a - b);
  const q = p => somas[Math.round(p * (SORTEIOS - 1))];
  return { meio: q(0.5), de: q(0.1), ate: q(0.9) };
}

const emMinutos = s => ({ minutos_estimados: Math.max(1, Math.round(s.meio / 60)), de: Math.max(1, Math.floor(s.de / 60)), ate: Math.max(1, Math.ceil(s.ate / 60)) });
const ligada = db => require('../ciclo').ligado(db, 'tempo');
const naoSabe = m => ({ ligado: true, sabe: false, faltam: m.faltam });

// Resumo do que se aprendeu, sem sequência, hora ou nome de ninguém.
async function aprender(db, { dias = DIAS } = {}) {
  if (!await ligada(db)) return { ligado: false, sabe: false };
  const m = await medir(db, dias);
  const base = { ligado: true, sabe: m.sabe, intervalos: m.intervalos, minimo: MINIMO, descartados: m.descartados };
  if (!m.sabe) return { ...base, faltam: m.faltam };
  const seg = Math.round;
  return { ...base, corte_s: seg(m.corte), endereco_s: seg(m.tipico), mesma_gondola_s: m.medidas.mesma ? seg(m.anda.mesma) : null, outra_gondola_s: m.medidas.troca ? seg(m.anda.troca) : null, por_lote_s: seg(m.porLote) };
}

// Duração de uma lista de endereços [{ endereco, lotes }] na ordem de caminhada.
async function estimar(db, { enderecos } = {}) {
  if (!Array.isArray(enderecos) || !enderecos.length || enderecos.length > 60) throw new HttpError(400, 'Diga de 1 a 60 endereços.');
  if (!await ligada(db)) return { ligado: false, sabe: false };
  const m = await medir(db);
  return m.sabe ? { ligado: true, sabe: true, ...emMinutos(simular(m, enderecos)) } : naoSabe(m);
}

// Quantos endereços da lista (ordem de caminhada, com a nota de S.ronda) cabem nos minutos: os de maior nota, sem mudar a ordem.
function escolherN(m, lista, minutos) {
  const porNota = [...lista].sort((a, b) => b.score - a.score);
  const menor = Math.min(5, lista.length);
  for (let n = Math.min(60, lista.length); n >= menor; n--) {
    const fica = new Set(porNota.slice(0, n)), enderecos = lista.filter(e => fica.has(e));
    const s = simular(m, enderecos);
    if (s.meio <= minutos * 60) return { cabe: true, n, s };
    if (n === menor) return { cabe: false, n, s };
  }
}

function minutosValidos(v) {
  const n = typeof v === 'number' || /^\d{1,3}$/.test(v) ? +v : NaN;
  if (!Number.isInteger(n) || n < 1 || n > 480) throw new HttpError(400, 'Escolha de 1 a 480 minutos.');
  return n;
}

async function caber(db, { minutos, enderecos } = {}) {
  const min = minutosValidos(minutos);
  if (!await ligada(db)) return { ligado: false, sabe: false };
  const m = await medir(db);
  if (!m.sabe) return naoSabe(m);
  if (!enderecos?.length) return { ligado: true, sabe: true, nada: true };
  const r = escolherN(m, enderecos, min);
  return resposta(min, r.cabe, r.n, r.s);
}

function resposta(pedido, cabe, quantos, s) {
  const tempo = emMinutos(s);
  return cabe ? { ligado: true, sabe: true, cabe, pedido, n: Math.max(5, quantos), enderecos: quantos, ...tempo }
    : { ligado: true, sabe: true, cabe, pedido, n: null, minimo: { enderecos: quantos, ...tempo } };
}

// Sem `minutos`, só diz se já dá para perguntar (a tela usa isso para aparecer ou não).
async function cabe(db, { minutos, setores = [] } = {}) {
  const min = minutos === undefined || minutos === null ? null : minutosValidos(minutos);
  if (!await ligada(db)) return { ligado: false, sabe: false };
  const m = await medir(db);
  if (!m.sabe) return naoSabe(m);
  if (min === null) return { ligado: true, sabe: true };
  const S = require('../service');
  const toda = (await S.ronda(db, { n: 60, setores })).enderecos;
  if (!toda.length) return { ligado: true, sabe: true, nada: true };
  let r = escolherN(m, toda, min);
  // confere na ronda de verdade com esse n (com notas empatadas ela pode trocar um endereço)
  for (let n = r.n; r.cabe; n--) {
    const real = (await S.ronda(db, { n: Math.max(5, n), setores })).enderecos;
    const s = simular(m, real);
    if (s.meio <= min * 60) return resposta(min, true, real.length, s);
    if (n <= 5) return resposta(min, false, real.length, s);
  }
  return resposta(min, false, r.n, r.s);
}

// Tela do administrador: o tempo típico e duas rondas de hoje como exemplo.
async function painel(db) {
  const r = await aprender(db);
  if (!r.sabe) return r;
  const S = require('../service'), m = await medir(db);
  const exemplos = [];
  for (const n of [10, 20]) {
    const lista = (await S.ronda(db, { n })).enderecos;
    if (lista.length && !exemplos.some(x => x.enderecos === lista.length)) exemplos.push({ enderecos: lista.length, ...emMinutos(simular(m, lista)) });
  }
  return { ...r, exemplos };
}

const ROTAS = [
  ['GET', /^\/api\/ciclo\/tempo\/cabe$/, {}, c => cabe(c.db, {
    minutos: c.q.get('minutos'), setores: (c.q.get('setores') || '').split(',').filter(x => /^\d+-[A-Z]+$/.test(x)),
  })],
  ['GET', /^\/api\/ciclo\/tempo$/, { admin: true }, c => painel(c.db)],
];

module.exports = { SCHEMA, ROTAS, MINIMO, aprender, cabe, estimar, caber };
