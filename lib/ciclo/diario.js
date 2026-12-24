'use strict';
// V-65 Diário de Previsões (SF-035): antes da ronda grava o que o app espera; depois deriva o resultado do que foi registrado.
// Previsão e resultado são só de acréscimo. A única alteração no módulo é marcar, uma vez, que a ronda foi fechada.
const crypto = require('node:crypto');
const U = require('../util');
const { HttpError } = U;

const REGRA = 1;                 // versão dos pesos de S.ronda (V-67 passa a escolher)
const JANELA = 3;                // dias depois da ronda em que o lançamento feito sem rede ainda entra
const FOLGA = 15000;             // ruído entre o relógio do aparelho (acertado pelo servidor) e o do servidor
const MINIMO_CHANCE = 100;       // visitas apuradas antes de gravar uma chance
const FAIXAS = 5, MINIMO_FAIXA = 20;
const META_RONDAS = 4, META_SEMANAS = 3;

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS ciclo_rondas (
    id TEXT PRIMARY KEY, client_id TEXT NOT NULL UNIQUE, regra_versao INTEGER NOT NULL, iniciada_em TEXT NOT NULL,
    encerrada_em TEXT, operador TEXT, pedido TEXT, resposta TEXT)`,
  `CREATE INDEX IF NOT EXISTS ix_ciclo_rondas_inicio ON ciclo_rondas(iniciada_em)`,
  `CREATE TABLE IF NOT EXISTS ciclo_previsoes (
    ronda_id TEXT NOT NULL, endereco TEXT NOT NULL, posicao INTEGER NOT NULL, nota DOUBLE PRECISION, chance DOUBLE PRECISION,
    sorteado INTEGER NOT NULL DEFAULT 0, prob_sorteio DOUBLE PRECISION, vencidos INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (ronda_id, endereco))`,
  `CREATE TABLE IF NOT EXISTS ciclo_achados (
    ronda_id TEXT NOT NULL, endereco TEXT NOT NULL, visitado_em TEXT NOT NULL, achado INTEGER NOT NULL, tipos TEXT NOT NULL,
    sabido INTEGER NOT NULL, PRIMARY KEY (ronda_id, endereco))`,
];

const diaDe = ts => U.hojeISO(new Date(ts));
const somaDias = (dia, n) => new Date(Date.parse(dia + 'T12:00:00Z') + n * 864e5).toISOString().slice(0, 10);
const antes = (ts, ms) => new Date(Date.parse(ts) - ms).toISOString();
const segunda = dia => somaDias(dia, -((new Date(dia + 'T12:00:00Z').getUTCDay() + 6) % 7));
const marcas = lista => lista.map(() => '?').join(',');
const fatias = (lista, n = 400) => Array.from({ length: Math.ceil(lista.length / n) }, (_, i) => lista.slice(i * n, (i + 1) * n));
const emFatias = async (lista, fn) => { const r = []; for (const p of fatias(lista)) r.push(...await fn(p)); return r; };
const finito = v => (v !== null && v !== undefined && Number.isFinite(Number(v)) ? Number(v) : null);

// ---------- chance ----------
// Conta: as visitas já fechadas da mesma regra são postas em ordem de nota e cortadas em 5 faixas de mesmo tamanho.
// chance = visitas da faixa em que se achou algo ÷ visitas da faixa. "Algo" é surpresa (`achado`), não o vencido nem a etiqueta que o app já mostrava.
// Menos de 100 visitas no total, ou de 20 na faixa (notas empatadas), fica em branco: nada de número inventado.
async function historico(db, regra) {
  return db.all(`SELECT p.nota, a.achado FROM ciclo_achados a
    JOIN ciclo_previsoes p ON p.ronda_id = a.ronda_id AND p.endereco = a.endereco
    JOIN ciclo_rondas r ON r.id = a.ronda_id
    WHERE r.regra_versao = ? AND p.nota IS NOT NULL ORDER BY p.nota`, [regra]);
}

function faixasDe(linhas) {
  if (linhas.length < MINIMO_CHANCE) return null;
  const cortes = Array.from({ length: FAIXAS - 1 }, (_, i) => Number(linhas[Math.floor(linhas.length * (i + 1) / FAIXAS)].nota));
  const qual = nota => cortes.filter(c => nota >= c).length;
  const faixas = Array.from({ length: FAIXAS }, (_, i) => ({ de: i ? cortes[i - 1] : null, ate: i < cortes.length ? cortes[i] : null, visitas: 0, achados: 0 }));
  for (const l of linhas) { const f = faixas[qual(Number(l.nota))]; f.visitas++; f.achados += Number(l.achado); }
  return {
    faixas: faixas.map(f => ({ ...f, frequencia: f.visitas >= MINIMO_FAIXA ? +(f.achados / f.visitas).toFixed(3) : null })),
    chance(nota) { return nota === null ? null : this.faixas[qual(nota)].frequencia; },
  };
}

// ---------- previsão ----------
// Dentro da transação de quem chama. Mesmo client_id outra vez: não grava nada e devolve a ronda que já existe.
async function registrarRonda(t, { client_id, operador, regra_versao = REGRA, enderecos, pedido = null, resposta = null }) {
  if (!client_id || !Array.isArray(enderecos) || !enderecos.length) throw new HttpError(400, 'Ronda sem identificação ou sem endereços.');
  const id = crypto.randomUUID();
  const nova = await t.get(`INSERT INTO ciclo_rondas(id,client_id,regra_versao,iniciada_em,operador,pedido,resposta) VALUES(?,?,?,?,?,?,?)
    ON CONFLICT (client_id) DO NOTHING RETURNING id`,
  [id, String(client_id), regra_versao, U.agoraISO(), operador || null, pedido && JSON.stringify(pedido), resposta && JSON.stringify(resposta)]);
  if (!nova) return { id: (await t.get('SELECT id FROM ciclo_rondas WHERE client_id = ?', [String(client_id)])).id, novo: false };
  const faixas = faixasDe(await historico(t, regra_versao));
  const linhas = enderecos.map((e, i) => {
    const nota = finito(e.nota ?? e.score);
    return [id, e.endereco, i + 1, nota, faixas ? faixas.chance(nota) : null, e.sorteado ? 1 : 0, finito(e.prob_sorteio), Number(e.vencidos) || 0];
  });
  await t.run(`INSERT INTO ciclo_previsoes(ronda_id,endereco,posicao,nota,chance,sorteado,prob_sorteio,vencidos) VALUES ${linhas.map(l => `(${marcas(l)})`).join(',')}`, linhas.flat());
  return { id, novo: true };
}

async function gravada(db, client_id) {
  const r = await db.get('SELECT id, resposta FROM ciclo_rondas WHERE client_id = ?', [client_id]);
  return r && r.resposta ? { ...JSON.parse(r.resposta), ronda_id: r.id } : null;
}

// A ronda nunca depende do diário: qualquer falha ao gravar devolve a ronda comum, sem ronda_id.
async function iniciar(db, { client_id, operador, n, setores } = {}) {
  if (typeof client_id !== 'string' || !/^[\w.:-]{8,80}$/.test(client_id)) throw new HttpError(400, 'Pedido sem identificação. Atualize o app e tente de novo.');
  if (setores !== undefined && setores !== null && !Array.isArray(setores)) throw new HttpError(400, 'Lista de setores inválida.');
  const meus = (setores || []).filter(x => typeof x === 'string' && /^\d+-[A-Z]+$/.test(x));
  const S = require('../service');
  const montar = (t, pesos) => S.ronda(t, { n, setores: meus, completa: true, pesos });
  const limpa = ({ todos, ...r }) => r;
  try { await apurar(db); } catch (e) { console.error('diario:', e.message); }     // fecha o que venceu, para a chance usar o histórico
  let base;
  try {
    return await db.tx(async t => {
      const ja = await gravada(t, client_id);
      if (ja) return ja;
      const regra = await require('./disputa').regraDaRonda(t, client_id);   // V-67
      const cheia = await montar(t, regra.pesos);
      base = limpa(cheia);
      if (!base.enderecos.length || !await require('../ciclo').ligado(t, 'diario')) return base;
      // V-66 Vaga Cega: troca parte dos endereços por sorteados antes de gravar. Módulo vazio ou chave desligada: a ronda fica igual.
      const { aplicar } = require('./vagacega');
      const final = limpa(aplicar ? await aplicar(t, cheia, { semente: client_id, setores: meus }) : cheia);
      const { id, novo } = await registrarRonda(t, { client_id, operador, regra_versao: regra.versao, enderecos: final.enderecos, pedido: { n: final.n, setores: meus }, resposta: final });
      return novo ? { ...final, ronda_id: id } : await gravada(t, client_id);      // dois envios do mesmo pedido ao mesmo tempo
    });
  } catch (e) {
    console.error('diario:', e.message);
    return base || limpa(await montar(db));
  }
}

// ---------- resultado ----------
const TIPOS_EVENTO = ['CONTAGEM', 'AJUSTE', 'BAIXA', 'ETIQUETA', 'TRANSF_SAIDA', 'MISTURA_SAIDA'];

// O que um lançamento diz sobre o endereço. null = não prova que alguém esteve ali.
function ler(e, dia, primeiros) {
  const venda = e.tipo === 'BAIXA' && require('../service').MOTIVOS_VENDA.includes(e.motivo);
  if (venda) return null;                                               // venda sai pelo caixa ou pela tela, não é conferência
  if (e.tipo === 'ETIQUETA') return { sabido: true };                     // o app já mostrava "p/ etiquetar": colar é trabalho feito, não descoberta
  if (e.tipo === 'BAIXA') {
    if (e.validade && e.validade <= dia) return { sabido: true };
    return e.motivo === 'Avaria' || e.motivo === 'Furto' ? { tipo: 'quantidade' } : {};
  }
  if (e.tipo === 'AJUSTE' && /^Validade confirmada/.test(e.motivo || '')) return { tipo: 'validade' };
  if ((e.tipo === 'CONTAGEM' || e.tipo === 'AJUSTE') && e.delta !== 0) {
    return { tipo: e.qtd_antes === 0 && e.delta > 0 && primeiros.has(Number(e.id)) ? 'sem_cadastro' : 'quantidade' };
  }
  return {};                                                            // conferiu e bateu, moveu ou completou outra caixa
}

// Lê os eventos e diz, para cada ronda, quais endereços foram visitados. Não grava.
async function derivar(db, rondas) {
  const saida = new Map(rondas.map(r => [r.id, new Map()]));
  if (!rondas.length) return saida;
  const previsoes = await emFatias(rondas.map(r => r.id), ids => db.all(`SELECT ronda_id, endereco, vencidos FROM ciclo_previsoes WHERE ronda_id IN (${marcas(ids)})`, ids));
  const porDia = new Map();                                             // dia → endereço → rondas daquele dia, em ordem de início
  const porId = new Map(rondas.map(r => [r.id, { ...r, dia: diaDe(r.iniciada_em), vencidos: new Map() }]));
  for (const p of previsoes) porId.get(p.ronda_id).vencidos.set(p.endereco, p.vencidos);
  for (const r of [...porId.values()].sort((a, b) => a.iniciada_em.localeCompare(b.iniciada_em))) {
    const d = porDia.get(r.dia) || porDia.set(r.dia, new Map()).get(r.dia);
    for (const end of r.vencidos.keys()) (d.get(end) || d.set(end, []).get(end)).push(r);
  }
  const dias = [...porDia.keys()].sort();
  const de = antes(rondas.reduce((a, r) => (r.iniciada_em < a ? r.iniciada_em : a), rondas[0].iniciada_em), FOLGA);
  const ate = somaDias(dias.at(-1), 2);
  const eventos = await db.all(`SELECT id, ts, tipo, lote_id, validade, endereco, delta, qtd_antes, operador, motivo FROM eventos
    WHERE ts >= ? AND ts < ? AND desfeito = 0 AND historico = 0 AND endereco <> '' AND COALESCE(grupo,'') NOT LIKE 'plano-%'
      AND tipo IN (${marcas(TIPOS_EVENTO)}) ORDER BY ts, id`, [de, ate, ...TIPOS_EVENTO]);
  // Layout aplicado ou estornado depois do início: o nome do endereço passou a ser de outro lugar, e o que vier depois não conta.
  const planos = new Map();
  for (const e of await db.all(`SELECT endereco, ts, estornado_em FROM eventos WHERE grupo LIKE 'plano-%' AND (ts >= ? OR estornado_em >= ?)`, [de, de])) {
    const l = planos.get(e.endereco) || planos.set(e.endereco, []).get(e.endereco);
    l.push(e.ts); if (e.estornado_em) l.push(e.estornado_em);
  }
  // lote que nasceu nesta contagem = não estava cadastrado ali
  const novos = [...new Set(eventos.filter(e => e.qtd_antes === 0 && e.delta > 0 && e.lote_id !== null).map(e => e.lote_id))];
  const primeiros = new Set((await emFatias(novos, ids => db.all(`SELECT MIN(id) AS id FROM eventos WHERE lote_id IN (${marcas(ids)}) AND desfeito = 0 GROUP BY lote_id`, ids))).map(r => Number(r.id)));

  for (const e of eventos) {
    const dia = diaDe(e.ts), lista = porDia.get(dia)?.get(e.endereco);
    if (!lista) continue;
    const limite = new Date(Date.parse(e.ts) + FOLGA).toISOString();
    const cabem = lista.filter(r => r.iniciada_em <= limite && !planos.get(e.endereco)?.some(p => p > r.iniciada_em && p <= e.ts));
    // cada lançamento vale para uma ronda só: a última de quem lançou; se outra pessoa fez, a última aberta antes
    const r = cabem.findLast(x => x.operador === e.operador) || cabem.at(-1);
    if (!r) continue;
    const lido = ler(e, r.dia, primeiros);
    if (!lido) continue;
    const m = saida.get(r.id);
    const v = m.get(e.endereco) || m.set(e.endereco, { visitado_em: e.ts, achado: 0, tipos: [], sabido: r.vencidos.get(e.endereco) > 0 ? 1 : 0 }).get(e.endereco);
    if (lido.sabido) v.sabido = 1;
    if (lido.tipo) { v.achado = 1; if (!v.tipos.includes(lido.tipo)) v.tipos.push(lido.tipo); }
  }
  return saida;
}

// Recalcula as rondas ainda abertas; grava o resultado só quando a janela termina, uma vez.
// Devolve { fechadas, abertas: Map ronda_id → Map endereco → visita }.
async function apurar(db) {
  const hoje = U.hojeISO();
  const rondas = await db.all('SELECT id, iniciada_em, operador FROM ciclo_rondas WHERE encerrada_em IS NULL');
  if (!rondas.length) return { fechadas: 0, abertas: new Map() };
  const venceu = r => U.diasAte(hoje, diaDe(r.iniciada_em)) >= JANELA;
  const visitas = await derivar(db, rondas);
  const fechar = rondas.filter(venceu);
  for (const r of fechar) {
    await db.tx(async t => {
      const m = visitas.get(r.id);
      const linhas = [...m].map(([end, v]) => [r.id, end, v.visitado_em, v.achado, JSON.stringify(v.tipos), v.sabido]);
      for (const parte of fatias(linhas, 100)) {
        await t.run(`INSERT INTO ciclo_achados(ronda_id,endereco,visitado_em,achado,tipos,sabido) VALUES ${parte.map(l => `(${marcas(l)})`).join(',')}
          ON CONFLICT (ronda_id, endereco) DO NOTHING`, parte.flat());
      }
      const fim = [...m.values()].reduce((a, v) => (v.visitado_em > a ? v.visitado_em : a), r.iniciada_em);
      await t.run('UPDATE ciclo_rondas SET encerrada_em = ? WHERE id = ? AND encerrada_em IS NULL', [fim, r.id]);
    });
    visitas.delete(r.id);
  }
  return { fechadas: fechar.length, abertas: visitas };
}

// Uma linha por endereço visitado. Sem `abertos`, só o resultado já fechado (não muda mais).
async function resultados(db, { dias = 90, regra_versao, sorteado, abertos = false } = {}) {
  const { abertas } = await apurar(db);
  const n = Math.max(1, Math.min(3660, Math.round(+dias) || 90));
  const onde = ['r.iniciada_em >= ?'], args = [antes(U.agoraISO(), n * 864e5)];
  if (regra_versao !== undefined) { onde.push('r.regra_versao = ?'); args.push(regra_versao); }
  if (sorteado !== undefined) { onde.push('p.sorteado = ?'); args.push(sorteado ? 1 : 0); }
  const linhas = await db.all(`SELECT r.id AS ronda_id, r.iniciada_em, r.regra_versao, p.endereco, p.posicao, p.nota, p.chance, p.sorteado, p.prob_sorteio,
      a.visitado_em, a.achado, a.tipos, a.sabido
    FROM ciclo_rondas r JOIN ciclo_previsoes p ON p.ronda_id = r.id
    LEFT JOIN ciclo_achados a ON a.ronda_id = p.ronda_id AND a.endereco = p.endereco
    WHERE ${onde.join(' AND ')} ORDER BY r.iniciada_em, p.posicao`, args);
  return linhas.flatMap(l => {
    const dia = diaDe(l.iniciada_em);
    if (l.visitado_em) return [{ ...l, dia, tipos: JSON.parse(l.tipos), fechado: 1 }];
    const v = abertos && abertas.get(l.ronda_id)?.get(l.endereco);
    return v ? [{ ...l, ...v, dia, fechado: 0 }] : [];
  });
}

// ---------- portão e resumo ----------
// Todas as rondas, com quantos endereços cada uma teve e quantos foram visitados.
async function contagem(db) {
  const { abertas } = await apurar(db);
  const [rondas, total, feitos, fechos] = await Promise.all([
    db.all('SELECT id, iniciada_em, encerrada_em, operador FROM ciclo_rondas ORDER BY iniciada_em'),
    db.all('SELECT ronda_id, COUNT(*) AS n FROM ciclo_previsoes GROUP BY ronda_id'),
    db.all('SELECT ronda_id, COUNT(*) AS n, SUM(achado) AS achados, SUM(sabido) AS sabidos FROM ciclo_achados GROUP BY ronda_id'),
    db.all("SELECT operador, aberta_em, obs FROM conferencias WHERE tipo = 'RONDA' AND aberta_em >= COALESCE((SELECT MIN(iniciada_em) FROM ciclo_rondas), '9') ORDER BY aberta_em"),
  ]);
  const T = new Map(total.map(x => [x.ronda_id, x.n])), F = new Map(feitos.map(x => [x.ronda_id, x]));
  const lista = rondas.map(r => {
    const vivas = r.encerrada_em ? null : [...(abertas.get(r.id)?.values() || [])];
    const f = vivas ? { n: vivas.length, achados: vivas.filter(v => v.achado).length, sabidos: vivas.filter(v => v.sabido).length } : F.get(r.id) || {};
    return { ...r, dia: diaDe(r.iniciada_em), enderecos: T.get(r.id) || 0, registrados: f.n || 0, com_achado: Number(f.achados) || 0, com_sabido: Number(f.sabidos) || 0, concluidos: 0, fechado: !!r.encerrada_em };
  });
  // o fechamento feito no aparelho só diz "X de Y endereços" (não quais): serve para contar a ronda, não a visita de um endereço
  for (const c of fechos) {
    const limite = new Date(Date.parse(c.aberta_em) + FOLGA).toISOString(), m = /^(\d+) de \d+/.exec(c.obs || '');
    const r = lista.findLast(x => x.operador === c.operador && x.iniciada_em <= limite && x.dia === diaDe(c.aberta_em));
    if (r && m) r.concluidos = Math.max(r.concluidos, +m[1]);
  }
  for (const r of lista) r.visitados = Math.min(r.enderecos, Math.max(r.registrados, r.concluidos));
  return lista;
}

function portao(lista) {
  const conta = new Map();
  for (const r of lista) if (r.visitados * 2 >= r.enderecos && r.enderecos) conta.set(segunda(r.dia), (conta.get(segunda(r.dia)) || 0) + 1);
  const atual = segunda(U.hojeISO()), primeira = lista.length ? segunda(lista[0].dia) : atual;
  const semanas = [];
  for (let s = primeira; s <= atual; s = somaDias(s, 7)) semanas.push({ semana: s, rondas: conta.get(s) || 0 });
  let seguidas = 0, pronto = false, anterior = 0;
  for (const s of semanas) {
    anterior = seguidas;
    seguidas = s.rondas >= META_RONDAS ? seguidas + 1 : 0;
    if (seguidas >= META_SEMANAS) pronto = true;                        // portão aberto não fecha de novo
  }
  // a semana em curso ainda pode completar: não zera a sequência que vinha
  const sequencia = seguidas || anterior;
  return { semanas: semanas.slice(-8), pronto, falta: pronto ? 0 : META_SEMANAS - sequencia };
}

const portaoG0 = async db => portao(await contagem(db));

async function calibracao(db, { regra_versao } = {}) {
  await apurar(db);
  regra_versao ??= (await require('./disputa').regraAtual(db)).versao;
  const linhas = await historico(db, regra_versao), f = faixasDe(linhas);
  // previsto contra acontecido, só nas visitas que já tinham chance gravada
  const c = await db.get(`SELECT COUNT(*) AS visitas, AVG(p.chance) AS previsto, AVG(a.achado) AS achado FROM ciclo_achados a
    JOIN ciclo_previsoes p ON p.ronda_id = a.ronda_id AND p.endereco = a.endereco JOIN ciclo_rondas r ON r.id = a.ronda_id
    WHERE r.regra_versao = ? AND p.chance IS NOT NULL`, [regra_versao]);
  return {
    regra_versao, visitas: linhas.length, faltam: Math.max(0, MINIMO_CHANCE - linhas.length), pronto: !!f, faixas: f ? f.faixas : [],
    conferidas: Number(c.visitas), previsto: finito(c.previsto), observado: finito(c.achado),
  };
}

async function resumo(db) {
  const lista = await contagem(db);
  return {
    ligado: await require('../ciclo').ligado(db, 'diario'),
    portao: portao(lista),
    rondas: lista.slice(-10).reverse().map(({ dia, enderecos, visitados, registrados, com_achado, com_sabido, fechado }) => ({ dia, enderecos, visitados, registrados, com_achado, com_sabido, fechado })),
  };
}

const ROTAS = [
  ['POST', /^\/api\/ciclo\/diario\/iniciar$/, {}, c => iniciar(c.db, { client_id: c.body?.client_id, n: c.body?.n, setores: c.body?.setores, operador: c.operador })],
  ['GET', /^\/api\/ciclo\/diario$/, { admin: true }, c => resumo(c.db)],
];

module.exports = { SCHEMA, ROTAS, REGRA, JANELA, MINIMO_CHANCE, registrarRonda, iniciar, apurar, resultados, portaoG0, calibracao, resumo };
