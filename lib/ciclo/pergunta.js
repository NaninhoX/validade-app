'use strict';
// V-78 Pergunta do Dia (SF-035): uma pergunta por dia e por loja, sobre o lote em que o app tem mais a perder por não saber.
// Só grava em ciclo_perguntas. A resposta não muda saldo nem validade: quem corrige é a pessoa, no Coletor.
const U = require('../util');
const { HttpError } = U;

const SCHEMA = [
  // o dia é a chave: é o que faz a pergunta ser uma só, mesmo com dois aparelhos pedindo juntos. O lote fica copiado como era na hora.
  `CREATE TABLE IF NOT EXISTS ciclo_perguntas (dia TEXT PRIMARY KEY, lote_id BIGINT NOT NULL, ean TEXT NOT NULL, lote TEXT NOT NULL, validade TEXT NOT NULL,
    endereco TEXT NOT NULL, nome TEXT, tipo TEXT NOT NULL, duvida DOUBLE PRECISION NOT NULL, criada_em TEXT NOT NULL,
    resposta TEXT, respondida_em TEXT, por TEXT, client_id TEXT UNIQUE, valeu INTEGER)`,
];

const RESPOSTAS = ['sim', 'nao', 'nao_achei', 'agora_nao'];
const SEM_REPETIR_DIAS = 14, DUVIDA_MINIMA = 0.25, PESO_MINIMO = 1, MINIMO_RESPOSTAS = 30;

const desdeDias = n => new Date(Date.now() - n * 864e5).toISOString();
const chaveLote = l => [l.ean, l.lote, l.endereco].join('|');

// A conta: peso = dúvida (0 a 1) x consequência (em reais).
//   dúvida = 1 - (1 - a confirmar 0,6) x (1 - tempo sem ver, até 0,6 aos 90 dias ou nunca) x (1 - divergências, até 0,5)
//   divergências = contagens que não bateram / (contagens + 2), em 180 dias, no produto ou no endereço (o pior dos dois)
//   consequência = exposicaoLote: valor (ou unidades x preço do meio), dias para vencer e etiqueta
async function escolhe(db) {
  const S = require('../service');
  const hoje = U.hojeISO();
  const [lotes, vistos, contagens, recentes] = await Promise.all([
    S.lotesAtivos(db),
    db.all("SELECT lote_id, MAX(ts) AS ts FROM eventos WHERE desfeito=0 AND tipo IN ('CONTAGEM','IMPORT','RECEBIMENTO','TRANSF_ENTRADA','AJUSTE') GROUP BY lote_id"),
    db.all("SELECT ean, endereco, COUNT(*) AS n, SUM(CASE WHEN delta<>0 THEN 1 ELSE 0 END) AS d FROM eventos WHERE tipo='CONTAGEM' AND desfeito=0 AND historico=0 AND ts>=? GROUP BY ean, endereco", [desdeDias(180)]),
    db.all('SELECT lote_id, ean, lote, endereco FROM ciclo_perguntas WHERE dia > ?', [U.hojeISO(new Date(Date.now() - SEM_REPETIR_DIAS * 864e5))]),
  ]);
  const vistoEm = new Map(vistos.map(v => [Number(v.lote_id), v.ts]));
  const porEan = new Map(), porEnd = new Map();
  for (const c of contagens) {
    for (const [mapa, k] of [[porEan, c.ean], [porEnd, c.endereco]]) {
      const s = mapa.get(k) || { n: 0, d: 0 };
      s.n += Number(c.n); s.d += Number(c.d);
      mapa.set(k, s);
    }
  }
  const taxa = s => (s ? s.d / (s.n + 2) : 0);
  const ids = new Set(recentes.map(r => Number(r.lote_id))), chaves = new Set(recentes.map(chaveLote));
  const pm = S.precoMediano(lotes) || 1;       // loja sem nenhum preço: pesa pelas unidades
  let melhor = null;
  for (const l of lotes) {
    if (!l.endereco || ids.has(Number(l.id)) || chaves.has(chaveLote(l))) continue;
    const ts = vistoEm.get(Number(l.id));
    const sem = ts ? Math.max(0, U.diasAte(hoje, U.hojeISO(new Date(ts)))) : null;
    if (sem === 0 && !l.a_confirmar) continue;       // visto hoje: não há o que perguntar
    const tempo = sem === null ? 0.6 : Math.min(sem, 90) / 90 * 0.6;
    const historico = Math.min(0.5, Math.max(taxa(porEan.get(l.ean)), taxa(porEnd.get(l.endereco))));
    const duvida = 1 - (1 - (l.a_confirmar ? 0.6 : 0)) * (1 - tempo) * (1 - historico);
    // a_confirmar já está na dúvida: aqui não conta de novo
    const peso = duvida * S.exposicaoLote({ ...l, a_confirmar: false }, pm);
    if (duvida < DUVIDA_MINIMA || peso < PESO_MINIMO) continue;
    if (!melhor || peso > melhor.peso || (peso === melhor.peso && l.id < melhor.l.id)) melhor = { l, peso, duvida };
  }
  return melhor;
}

// O lote ainda é o da pergunta? Se acabou, mudou, foi juntado ou já foi contado, a pergunta perdeu o sentido.
async function mudou(db, p) {
  const l = await db.get('SELECT ean, lote, validade, endereco, qtd, validade_confirmar FROM lotes WHERE id=?', [p.lote_id]);
  if (!l || l.qtd <= 0 || ['ean', 'lote', 'validade', 'endereco'].some(k => l[k] !== p[k])) return true;
  if (p.tipo === 'validade' && !l.validade_confirmar) return true;
  return !!(await db.get("SELECT 1 AS x FROM eventos WHERE lote_id=? AND tipo='CONTAGEM' AND desfeito=0 AND ts>? LIMIT 1", [p.lote_id, p.criada_em]));
}

const publica = p => ({ dia: p.dia, tipo: p.tipo, nome: p.nome || p.ean, lote: p.lote, validade: p.validade, endereco: p.endereco });

async function doDia(db) {
  if (!(await require('../ciclo').ligado(db, 'pergunta'))) return null;
  const dia = U.hojeISO();
  const le = () => db.get('SELECT * FROM ciclo_perguntas WHERE dia=?', [dia]);
  let p = await le();
  if (!p) {
    const e = await escolhe(db);
    if (!e) return null;
    const { l } = e;
    // dois aparelhos ao mesmo tempo: vale a primeira que gravar, e os dois leem a mesma
    await db.run('INSERT INTO ciclo_perguntas(dia,lote_id,ean,lote,validade,endereco,nome,tipo,duvida,criada_em) VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(dia) DO NOTHING',
      [dia, l.id, l.ean, l.lote, l.validade, l.endereco, l.nome, l.a_confirmar ? 'validade' : 'presenca', +e.duvida.toFixed(3), U.agoraISO()]);
    p = await le();
  }
  return p.resposta || (await mudou(db, p)) ? null : publica(p);
}

async function responder(db, { dia, resposta, client_id, por } = {}) {
  if (!RESPOSTAS.includes(resposta)) throw new HttpError(400, 'Escolha uma das respostas.');
  if (typeof client_id !== 'string' || !client_id.trim() || client_id.length > 80) throw new HttpError(400, 'Falta o código do envio.');
  if (typeof dia !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(dia)) throw new HttpError(400, 'Falta o dia da pergunta.');
  const repetido = async () => {
    const r = await db.get('SELECT dia, resposta FROM ciclo_perguntas WHERE client_id=?', [client_id]);
    if (!r) return null;
    if (r.dia !== dia || r.resposta !== resposta) throw new HttpError(409, 'Este envio já foi usado.');
    return { ok: true, duplicado: true };
  };
  const antes = await repetido();
  if (antes) return antes;
  if (!(await require('../ciclo').ligado(db, 'pergunta'))) throw new HttpError(409, 'A pergunta do dia está desligada.');
  const p = await db.get('SELECT * FROM ciclo_perguntas WHERE dia=?', [dia]);
  if (!p) throw new HttpError(404, 'Não há pergunta nesse dia.');
  if (dia !== U.hojeISO()) throw new HttpError(409, 'Essa pergunta já passou.');
  const velha = await mudou(db, p);
  // "valeu": a escolha achou algo diferente de "sim". Ignorada, ou com o lote já mudado, não conta para nenhum lado.
  const valeu = velha || resposta === 'agora_nao' ? null : resposta === 'sim' ? 0 : 1;
  const r = await db.run('UPDATE ciclo_perguntas SET resposta=?, respondida_em=?, por=?, client_id=?, valeu=? WHERE dia=? AND resposta IS NULL',
    [resposta, U.agoraISO(), String(por || '').slice(0, 80) || null, client_id, valeu, dia]);
  if (!r.changes) {
    const meu = await repetido();       // o mesmo envio chegou duas vezes ao mesmo tempo
    if (meu) return meu;
    throw new HttpError(409, 'A pergunta de hoje já foi respondida.');
  }
  return { ok: true, mudou: velha };
}

async function acerto(db) {
  const r = await db.get('SELECT COUNT(*) AS n, COALESCE(SUM(valeu),0) AS v FROM ciclo_perguntas WHERE valeu IS NOT NULL');
  const casos = Number(r.n), valeram = Number(r.v);
  return casos < MINIMO_RESPOSTAS ? { pronto: false, casos, faltam: MINIMO_RESPOSTAS - casos } : { pronto: true, casos, valeram, pct: Math.round(valeram / casos * 100) };
}

async function historico(db) {
  const [ligado, ultimas, a] = await Promise.all([
    require('../ciclo').ligado(db, 'pergunta'),
    db.all('SELECT dia, tipo, ean, nome, lote, validade, endereco, resposta FROM ciclo_perguntas ORDER BY dia DESC LIMIT 14'),
    acerto(db),
  ]);
  return { ligado, ultimas: ultimas.map(p => ({ ...publica(p), resposta: p.resposta })), acerto: a };
}

const ROTAS = [
  ['GET', /^\/api\/ciclo\/pergunta$/, {}, async c => ({ pergunta: await doDia(c.db) })],
  ['POST', /^\/api\/ciclo\/pergunta\/responder$/, {}, c => responder(c.db, { ...c.body, por: c.operador })],
  ['GET', /^\/api\/ciclo\/pergunta\/historico$/, { admin: true }, c => historico(c.db)],
];

module.exports = { SCHEMA, ROTAS, doDia, responder, acerto, historico };
