'use strict';
// V-67 Regra Desafiante (SF-035): testa UMA mudança por vez na conta da ronda, contra a regra atual, e só troca com aprovação.
// Grava apenas em ciclo_regras, ciclo_disputas e ciclo_disputa_sorteios. Regras e testes são só de acréscimo; critério,
// mínimo e prazo nunca são regravados; o encerramento e a decisão se escrevem uma vez. O que o Diário registrou só é lido.
const crypto = require('node:crypto');
const U = require('../util');
const { HttpError } = U;

// Os números que S.ronda() e S.exposicaoLote() têm fixos hoje.
const PESOS_V1 = Object.freeze({
  fracao_vencido: 1, fracao_perto: 0.05, fracao_longe: 0.01, prazo_perto: 120, a_confirmar: 2, etiquetado: 0.4,
  nunca_contado: 4, dias_por_ponto: 30, teto_dias: 90, idade_peso: 10, idade_teto: 120, endereco_invalido: 2,
});

const num = v => String(v).replace('.', ',');
const pct = v => num(+(v * 100).toFixed(2)) + '%';
// Só estes campos mudam, e só dentro destes limites. fracao_vencido fica de fora: vencido é trava, não hipótese.
// `primeiro` = sentido tentado primeiro (1 sobe, -1 desce). A ordem das chaves é a ordem das ideias.
const CAMPOS = Object.freeze(Object.fromEntries([
  ['nunca_contado', 2, 8, 0, 1, (p, d) => `Endereço nunca contado passa a pesar ${p} vezes, em vez de ${d}.`],
  ['endereco_invalido', 1, 4, 1, 1, (p, d) => `Endereço escrito fora do padrão passa a pesar ${p} vezes, em vez de ${d}.`],
  ['dias_por_ponto', 15, 60, 0, -1, (p, d) => `O tempo sem conferir passa a subir a nota a cada ${p} dias, em vez de ${d}.`],
  ['a_confirmar', 1.5, 4, 1, 1, (p, d) => `Validade a confirmar passa a pesar ${p} vezes, em vez de ${d}.`],
  ['etiquetado', 0.2, 1, 2, 1, (p, d) => `Produto já etiquetado passa a contar ${p} do valor, em vez de ${d}.`, pct],
  ['fracao_perto', 0.02, 0.2, 3, 1, (p, d) => `Produto que vence logo, sem oferta, passa a contar ${p} do valor, em vez de ${d}.`, pct],
  ['prazo_perto', 60, 180, 0, -1, (p, d) => `“Vence logo” passa a ser até ${p} dias, em vez de ${d}.`],
  ['teto_dias', 45, 180, 0, 1, (p, d) => `O tempo sem conferir passa a contar até ${p} dias, em vez de ${d}.`],
  ['idade_peso', 4, 25, 0, 1, (p, d) => `O tempo parado passa a valer ${p} pontos, em vez de ${d}.`],
  ['idade_teto', 60, 240, 0, -1, (p, d) => `O tempo parado passa a valer o máximo em ${p} dias, em vez de ${d}.`],
  ['fracao_longe', 0.005, 0.02, 3, 1, (p, d) => `Produto que ainda vai demorar a vencer passa a contar ${p} do valor, em vez de ${d}.`, pct],
].map(([campo, min, max, casas, primeiro, texto, fmt = num]) => [campo, Object.freeze({ min, max, casas, primeiro, frase: (de, para) => texto(fmt(para), fmt(de)) })])));

const Z = 1.959964, Z_PODER = 0.841621;
// Portões e tamanho do teste. Nenhuma rota nem pedido muda estes números.
const PORTOES = Object.freeze({ resultados: 300, rondas_por_lado: 20, minimo: 150, maximo: 700, melhora: 0.10, dias_min: 28, dias_max: 180 });
const MINIMO_RONDAS = 12;                          // de cada lado, antes de o placar e a meta compararem taxas
const JANELA = 3;                                  // dias que o Diário espera o lançamento sem rede antes de fechar a ronda
const VERSAO_TESTE = 1000000;                      // ronda feita com a regra em teste é gravada no Diário com este número + o do teste
const PASSO = 1.5;
// De onde veio a hipótese (o V-70 mede por origem). Hoje o app só propõe pelo roteiro: o Diário não guarda por que um endereço
// sorteado ficou de fora, e a causa de uma perda não aponta um campo. Sem dado que ligue, não se inventa a ligação.
const ORIGENS = Object.freeze(['roteiro', 'vagacega', 'perda', 'loja']);

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS ciclo_regras (
    versao INTEGER PRIMARY KEY, pesos TEXT NOT NULL, motivo TEXT NOT NULL, criada_em TEXT NOT NULL, por TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS ciclo_disputas (
    id TEXT PRIMARY KEY, numero INTEGER NOT NULL UNIQUE, client_id TEXT NOT NULL UNIQUE, regra_versao INTEGER NOT NULL,
    versao_teste INTEGER NOT NULL, campo TEXT NOT NULL, valor_atual DOUBLE PRECISION NOT NULL, valor_testado DOUBLE PRECISION NOT NULL,
    origem TEXT NOT NULL, pesos TEXT NOT NULL, motivo TEXT NOT NULL, criterio TEXT NOT NULL, minimo INTEGER NOT NULL, prazo TEXT NOT NULL,
    criada_em TEXT NOT NULL, por TEXT NOT NULL, encerrada_em TEXT, encerrada_por TEXT, desfecho TEXT, resultado TEXT,
    decisao TEXT, decidida_em TEXT, decidida_por TEXT, versao_nova INTEGER)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS ux_ciclo_disputa_aberta ON ciclo_disputas ((1)) WHERE encerrada_em IS NULL`,
  `CREATE TABLE IF NOT EXISTS ciclo_disputa_sorteios (
    disputa_id TEXT NOT NULL, client_id TEXT NOT NULL, lado TEXT NOT NULL, PRIMARY KEY (disputa_id, client_id))`,
];

// ---------- a conta da ronda ----------
// Versão com pesos de S.exposicaoLote e da nota de S.ronda. A ordem das operações é a mesma, para o número sair idêntico.
function exposicao(l, pm = 0, w = PESOS_V1) {
  const base = (l.valor ?? pm * l.qtd) * (l.a_confirmar ? w.a_confirmar : 1);
  const oferta = l.desconto_faixa ?? l.desconto;
  const fracao = l.dias <= 0 ? w.fracao_vencido : oferta > 0 ? oferta / 100 : l.dias <= w.prazo_perto ? w.fracao_perto : w.fracao_longe;
  return base * fracao * (l.etiquetado ? w.etiquetado : 1);
}
function nota(e, w = PESOS_V1) {
  const mult = e.dias_sem === null ? w.nunca_contado : 1 + Math.min(e.dias_sem, w.teto_dias) / w.dias_por_ponto;
  const idade = (e.dias_sem === null ? 1 : Math.min(e.dias_sem, w.idade_teto) / w.idade_teto) * w.idade_peso;
  return +((e.exposicao * mult + idade) * (e.valido ? 1 : w.endereco_invalido)).toFixed(2);
}

const dentro = (campo, v) => Object.hasOwn(CAMPOS, campo) && typeof v === 'number' && Number.isFinite(v) && v >= CAMPOS[campo].min && v <= CAMPOS[campo].max;
// Pesos pedidos (parciais ou completos) sobre os de hoje. Fora do limite ou desconhecido: recusa.
function completar(pesos) {
  if (pesos === undefined || pesos === null) return PESOS_V1;
  if (typeof pesos !== 'object' || Array.isArray(pesos)) throw new HttpError(400, 'Regra inválida.');
  for (const [k, v] of Object.entries(pesos)) {
    if (!Object.hasOwn(PESOS_V1, k) || (v !== PESOS_V1[k] && !dentro(k, v))) throw new HttpError(400, 'Regra fora dos limites permitidos.');
  }
  return { ...PESOS_V1, ...pesos };
}

// candidatos: { score (regra escolhida), nota_v1 (regra original), vencidos }, na ordem em que S.ronda os monta.
// Trava: endereço com vencido que a regra original mandaria para a ronda vai, qualquer que seja o peso.
// Com os pesos originais, score = nota_v1 e o resultado é exatamente o corte de sempre.
function selecionar(candidatos, n) {
  const fixos = new Set([...candidatos].sort((a, b) => b.nota_v1 - a.nota_v1).slice(0, n).filter(e => e.vencidos > 0));
  const resto = [...candidatos].sort((a, b) => b.score - a.score).filter(e => !fixos.has(e));
  return [...fixos, ...resto.slice(0, n - fixos.size)].sort((a, b) => b.score - a.score);
}

const ORDEM_LADO = { F: 0, A: 1, C: 2, B: 3 };                  // igual a lib/service.js (o teste compara com S.ronda)
// Cópia pura de S.ronda() com pesos, no formato que o Gêmeo pede: endereços escolhidos, na ordem de caminhada.
function escolher({ hoje, lotes, contagens }, { n, pesos } = {}) {
  const S = require('../service');
  const w = completar(pesos), pm = S.precoMediano(lotes), por = new Map();
  for (const l of lotes) {
    if (!l.endereco) continue;
    let e = por.get(l.endereco);
    if (!e) {
      const ts = contagens.get(l.endereco) || null, p = U.parseEndereco(l.endereco);
      e = { endereco: l.endereco, gondola: p.gondola ?? +(l.endereco.match(/^(\d{1,2})/)?.[1] ?? 99), lado: p.lado || null, nivel: p.nivel ?? null, valido: p.valido,
        dias_sem: ts ? Math.max(0, U.diasAte(hoje, U.hojeISO(new Date(ts)))) : null, vencidos: 0, v1: 0, pesada: 0 };
      por.set(l.endereco, e);
    }
    if (l.dias <= 0) e.vencidos++;
    e.v1 += exposicao(l, pm);
    e.pesada += exposicao(l, pm, w);
  }
  const candidatos = [...por.values()].filter(e => e.dias_sem !== 0)
    .map(e => ({ ...e, score: nota({ ...e, exposicao: e.pesada }, w), nota_v1: nota({ ...e, exposicao: e.v1 }) }));
  return selecionar(candidatos, n)
    .sort((a, b) => a.gondola - b.gondola || (ORDEM_LADO[a.lado] ?? 9) - (ORDEM_LADO[b.lado] ?? 9) || (a.nivel ?? 0) - (b.nivel ?? 0) || a.endereco.localeCompare(b.endereco))
    .map(e => e.endereco);
}

// ---------- regras ----------
const original = () => ({ versao: 1, pesos: { ...PESOS_V1 } });
const lerRegra = r => ({ versao: r.versao, pesos: completar(JSON.parse(r.pesos)) });

// A versão 1 não tem linha: é a conta original.
async function lerAtual(db) {
  const r = await db.get('SELECT versao, pesos FROM ciclo_regras ORDER BY versao DESC LIMIT 1');
  return r ? lerRegra(r) : original();
}
async function regraAtual(db) {
  try { return await lerAtual(db); } catch (e) {
    console.error('disputa:', e.message);
    return original();
  }
}

const sorteio = (disputa, semente) => (crypto.createHash('sha256').update(`${disputa}|${semente}`).digest()[0] & 1 ? 'testada' : 'atual');
const aberta = db => db.get('SELECT * FROM ciclo_disputas WHERE encerrada_em IS NULL');
const ligadas = async db => {
  const c = await require('../ciclo').chaves(db);
  return { disputa: c.disputa === true, diario: c.diario === true };
};

// A regra de UMA ronda inteira. Nunca lança: qualquer problema devolve a regra atual.
// Pode ser chamada dentro da transação da ronda: no PostgreSQL uma consulta que falha derruba a transação inteira,
// por isso o ponto de retorno. Fora de transação o SAVEPOINT é recusado e não faz falta.
async function regraDaRonda(db, semente) {
  let ponto = false, atual = original();
  try { await db.run('SAVEPOINT disputa_regra'); ponto = true; } catch { /* fora de transação */ }
  try {
    atual = await lerAtual(db);
    if (typeof semente !== 'string' || !semente) return atual;
    const on = await ligadas(db);
    if (!on.disputa || !on.diario) return atual;
    const d = await aberta(db);
    if (!d || d.regra_versao !== atual.versao || U.hojeISO() > d.prazo) return atual;
    const teste = { versao: d.versao_teste, pesos: completar(JSON.parse(d.pesos)) };
    await db.run('INSERT INTO ciclo_disputa_sorteios(disputa_id,client_id,lado) VALUES(?,?,?) ON CONFLICT DO NOTHING', [d.id, semente, sorteio(d.id, semente)]);
    const { lado } = await db.get('SELECT lado FROM ciclo_disputa_sorteios WHERE disputa_id = ? AND client_id = ?', [d.id, semente]);
    return lado === 'testada' ? teste : atual;
  } catch (e) {
    console.error('disputa:', e.message);
    if (ponto) await db.run('ROLLBACK TO SAVEPOINT disputa_regra').catch(() => {});
    return atual;
  } finally {
    if (ponto) await db.run('RELEASE SAVEPOINT disputa_regra').catch(() => {});
  }
}

// ---------- duas taxas, por ronda ----------
const porRonda = linhas => {
  const m = new Map();
  for (const l of linhas) {
    const r = m.get(l.ronda_id) || { ronda: l.ronda_id, visitas: 0, achados: 0 };
    r.visitas++;
    if (Number(l.achado) === 1) r.achados++;
    m.set(l.ronda_id, r);
  }
  return [...m.values()];
};

// a, b = uma entrada por ronda com visita: { ronda, visitas, achados }, pelo menos 2 de cada lado. z positivo: b achou mais.
// Variância por ronda (conglomerado, estimador de razão), nunca menor que a da conta endereço a endereço, e o limite de 5%
// alargado quando há poucas rondas (z + 2,5/graus, perto da tabela t). Se os dois lados têm rondas em comum (regra e sorteio),
// eles são pareados: o que a ronda tem de próprio pesa na diferença de uma vez só, não como se fossem grupos separados.
function compararRondas(a, b) {
  const lado = uteis => {
    const visitas = uteis.reduce((s, r) => s + r.visitas, 0), achados = uteis.reduce((s, r) => s + r.achados, 0);
    return { uteis, rondas: uteis.length, visitas, achados, p: achados / visitas };
  };
  const x = lado(a), y = lado(b);
  const variancia = l => (l.rondas / (l.rondas - 1)) * l.uteis.reduce((s, r) => s + (r.achados - l.p * r.visitas) ** 2, 0) / l.visitas ** 2;
  const residuos = new Map();                                // ronda -> quanto ela puxa a diferença
  let pareado = false;
  for (const r of a) if (r.ronda !== undefined) residuos.set(r.ronda, -(r.achados - x.p * r.visitas) / x.visitas);
  for (const r of b) {
    if (r.ronda === undefined) continue;
    pareado ||= residuos.has(r.ronda);
    residuos.set(r.ronda, (residuos.get(r.ronda) || 0) + (r.achados - y.p * r.visitas) / y.visitas);
  }
  const porGrupo = pareado
    ? (residuos.size / (residuos.size - 1)) * [...residuos.values()].reduce((s, u) => s + u * u, 0)
    : variancia(x) + variancia(y);
  const p = (x.achados + y.achados) / (x.visitas + y.visitas);
  const erro = Math.sqrt(Math.max(porGrupo, p * (1 - p) * (1 / x.visitas + 1 / y.visitas)));
  const z = erro ? (y.achados / y.visitas - x.achados / x.visitas) / erro : 0;
  const limite = Z + 2.5 / (Math.min(x.rondas, y.rondas) - 1);
  return { z, limite, sinal: Math.abs(z) >= limite ? Math.sign(z) : 0 };
}

// ---------- veredito ----------
// atual, testada = uma entrada por ronda: { visitas, achados }. A unidade sorteada é a ronda, e endereços da mesma ronda
// se parecem (mesma pessoa, mesmo dia). Por isso a variância é por ronda (conglomerado, estimador de razão), nunca menor que
// a da conta endereço a endereço, e o limite de 5% é alargado quando há poucas rondas (z + 2,5/graus, perto da tabela t).
function veredito({ atual, testada, minimo, naHora = false } = {}) {
  if (!Number.isInteger(minimo) || minimo < 1) throw new HttpError(400, 'Mínimo inválido.');
  const lado = rondas => {
    if (!Array.isArray(rondas) || rondas.some(r => !r || !Number.isInteger(r.visitas) || !Number.isInteger(r.achados) || r.achados < 0 || r.achados > r.visitas)) {
      throw new HttpError(400, 'Contagem inválida.');
    }
    const uteis = rondas.filter(r => r.visitas > 0);
    return { uteis, rondas: uteis.length, visitas: uteis.reduce((s, r) => s + r.visitas, 0), achados: uteis.reduce((s, r) => s + r.achados, 0) };
  };
  const a = lado(atual), b = lado(testada);
  const limpo = x => ({ rondas: x.rondas, visitas: x.visitas, achados: x.achados });
  const falta = x => ({ visitas: Math.max(0, minimo - x.visitas), rondas: Math.max(0, PORTOES.rondas_por_lado - x.rondas) });
  const base = { atual: limpo(a), testada: limpo(b), faltam: { atual: falta(a), testada: falta(b) }, na_hora: naHora };
  if (!naHora || [base.faltam.atual, base.faltam.testada].some(f => f.visitas || f.rondas)) return { ...base, pode: false, vencedor: null };
  const { z, limite, sinal } = compararRondas(a.uteis, b.uteis);
  return { ...base, pode: true, z, limite, vencedor: sinal ? (sinal > 0 ? 'testada' : 'atual') : null };
}

// ---------- dados do Diário ----------
const diaDe = ts => U.hojeISO(new Date(ts));
const somaDias = (dia, n) => new Date(Date.parse(dia + 'T12:00:00Z') + n * 864e5).toISOString().slice(0, 10);

// Portão G0 do Diário e o mínimo de resultados. Sem o Diário, não há o que testar.
async function portao(db) {
  const D = require('./diario');
  const fechado = motivo => ({ pronto: false, motivo, semanas: null, resultados: null, linhas: [] });
  if (typeof D.portaoG0 !== 'function' || typeof D.resultados !== 'function') return fechado('O registro das rondas ainda não está disponível.');
  try {
    const g = await D.portaoG0(db);
    const linhas = await D.resultados(db, { dias: 3660 });
    const faltam = Math.max(0, PORTOES.resultados - linhas.length), partes = [];
    if (!g.pronto) partes.push(`Faltam ${g.falta} semana(s) seguida(s) com pelo menos 4 rondas.`);
    if (faltam) partes.push(`Faltam ${faltam} endereços conferidos para chegar a ${PORTOES.resultados}.`);
    return { pronto: !partes.length, motivo: partes.join(' ') || null, semanas: g.pronto ? 0 : g.falta, resultados: linhas.length, linhas };
  } catch (e) {
    console.error('disputa:', e.message);
    return fechado('Não deu para ler o registro das rondas.');
  }
}

// Só entram as rondas que passaram pelo sorteio e foram gravadas com a regra sorteada, até o tamanho ou a data combinados.
// O corte é por ordem de início: apertar o botão mais tarde não muda quais rondas contam.
async function coletar(db, d) {
  const D = require('./diario');
  const hoje = U.hojeISO();
  const linhas = typeof D.resultados === 'function'
    ? await D.resultados(db, { dias: Math.max(1, U.diasAte(hoje, diaDe(d.criada_em)) + 2), sorteado: false }) : [];
  const porRonda = new Map();
  for (const l of linhas) {
    if (Number(l.sorteado)) continue;                               // endereço surpresa não conta; o já sabido nunca é `achado`
    const r = porRonda.get(l.ronda_id) || porRonda.set(l.ronda_id, { visitas: 0, achados: 0 }).get(l.ronda_id);
    r.visitas++; r.achados += Number(l.achado) ? 1 : 0;
  }
  const rondas = typeof D.resultados === 'function' ? await db.all(`SELECT r.id, r.iniciada_em, r.encerrada_em, r.regra_versao, s.lado FROM ciclo_disputa_sorteios s
    JOIN ciclo_rondas r ON r.client_id = s.client_id WHERE s.disputa_id = ? ORDER BY r.iniciada_em, r.id`, [d.id]) : [];
  const lados = { atual: [], testada: [] }, visitas = { atual: 0, testada: 0 };
  const cheio = () => ['atual', 'testada'].every(x => visitas[x] >= d.minimo && lados[x].length >= PORTOES.rondas_por_lado);
  let esperando = false;
  for (const r of rondas) {
    if (r.regra_versao !== (r.lado === 'testada' ? d.versao_teste : d.regra_versao) || diaDe(r.iniciada_em) > d.prazo) continue;
    if (cheio()) break;
    if (!r.encerrada_em) { esperando = true; continue; }
    const x = porRonda.get(r.id);
    if (x) { lados[r.lado].push(x); visitas[r.lado] += x.visitas; }
  }
  const tamanho = !esperando && cheio();
  return { ...lados, naHora: tamanho || hoje >= somaDias(d.prazo, JANELA) };
}

// ---------- proposta ----------
async function barrada(db, campo, valor, regra_versao) {
  const M = require('./memoria');
  return typeof M.jaTestada === 'function' ? !!await M.jaTestada(db, { campo, valor, regra_versao }) : false;
}

function ideias(pesos) {
  const lista = [];
  for (const volta of [1, -1]) {
    for (const [campo, c] of Object.entries(CAMPOS)) {
      const de = pesos[campo];
      const para = +Math.min(c.max, Math.max(c.min, c.primeiro * volta > 0 ? de * PASSO : de / PASSO)).toFixed(c.casas);
      if (Math.abs(para - de) > 0.1 * de) lista.push({ campo, de, para, frase: c.frase(de, para), origem: 'roteiro' });
    }
  }
  return lista;
}

// A ordem de origens (V-70) só muda o que é proposto primeiro. O que ela não cita fica depois, na ordem de hoje.
function ordenar(lista, ordem) {
  if (!Array.isArray(ordem)) return lista;
  const posto = x => { const i = ordem.indexOf(x.origem); return i < 0 ? ordem.length : i; };
  return [...lista].sort((a, b) => posto(a) - posto(b));
}
async function ordemDasOrigens(db) {
  try { return await require('./meta').ordem?.(db); } catch (e) {
    console.error('disputa:', e.message);
    return null;
  }
}

// O Gêmeo só descarta ideia claramente pior no que já foi visto. Sem ele, ou sem casos, a ideia segue para o teste de verdade.
async function piorNoPassado(db, atual, novo) {
  try {
    const G = require('./gemeo');
    if (typeof G.comparar !== 'function') return false;
    const r = await G.comparar(db, { a: { n: 20, pesos: atual }, b: { n: 20, pesos: novo }, dias: 30, escolher });
    return r.suficiente && r.b.achados < 0.9 * r.a.achados;
  } catch (e) {
    console.error('disputa:', e.message);
    return false;
  }
}

async function exigeLigadas(db) {
  const on = await ligadas(db);
  if (!on.disputa) throw new HttpError(409, 'Ligue “Testar uma regra nova de ronda” em “O que está ligado”.');
  if (!on.diario) throw new HttpError(409, 'Ligue “Registrar as previsões da ronda” em “O que está ligado”.');
}
const pendente = db => db.get("SELECT * FROM ciclo_disputas WHERE desfecho = 'venceu' AND decisao IS NULL ORDER BY numero DESC LIMIT 1");
async function ocupado(db) {
  if (await aberta(db)) return 'Já há um teste aberto. Encerre antes de começar outro.';
  const p = await pendente(db);
  return p && p.regra_versao === (await regraAtual(db)).versao ? 'Há uma regra esperando a sua resposta. Aprove ou recuse antes.' : null;
}

async function propor(db) {
  await exigeLigadas(db);
  const nada = falta => ({ proposta: null, falta });
  const travado = await ocupado(db);
  if (travado) return nada(travado);
  const g = await portao(db);
  if (!g.pronto) return nada(g.motivo);
  const atual = await regraAtual(db);
  for (const ideia of ordenar(ideias(atual.pesos), await ordemDasOrigens(db))) {
    if (await barrada(db, ideia.campo, ideia.para, atual.versao)) continue;
    if (await piorNoPassado(db, atual.pesos, { ...atual.pesos, [ideia.campo]: ideia.para })) continue;
    return { proposta: { ...ideia, regra_versao: atual.versao }, falta: null };
  }
  return nada('Não há mudança nova para testar agora: as que cabiam já foram testadas.');
}

// ---------- abrir ----------
// Mínimo: endereços por regra para ter 80% de chance de enxergar 10 pontos a mais, partindo da taxa medida até aqui, aumentado
// pelo quanto os endereços de uma mesma ronda se parecem no histórico (até o dobro). Prazo: o que o ritmo dos últimos 28 dias
// pede para os dois lados, com folga de 30%.
function tamanho(linhas) {
  const uteis = linhas.filter(l => !Number(l.sorteado));
  const taxa = uteis.length ? uteis.filter(l => Number(l.achado)).length / uteis.length : 0.4;
  const rondas = new Map();
  for (const l of uteis) {
    const r = rondas.get(l.ronda_id) || rondas.set(l.ronda_id, { visitas: 0, achados: 0 }).get(l.ronda_id);
    r.visitas++; r.achados += Number(l.achado) ? 1 : 0;
  }
  const simples = uteis.length * taxa * (1 - taxa);
  const porRonda = [...rondas.values()].reduce((s, r) => s + (r.achados - taxa * r.visitas) ** 2, 0);
  const junto = simples ? Math.min(2, Math.max(1, porRonda / simples)) : 1;
  const p = Math.min(0.85, Math.max(0.05, taxa)), q = p + PORTOES.melhora, m = (p + q) / 2;
  const n = Math.ceil(junto * (Z * Math.sqrt(2 * m * (1 - m)) + Z_PODER * Math.sqrt(p * (1 - p) + q * (1 - q))) ** 2 / PORTOES.melhora ** 2);
  const minimo = Math.min(PORTOES.maximo, Math.max(PORTOES.minimo, n));
  const desde = somaDias(U.hojeISO(), -28), porDia = uteis.filter(l => diaDe(l.iniciada_em) >= desde).length / 28;
  const dias = porDia ? Math.ceil(1.3 * 2 * minimo / porDia) : PORTOES.dias_max;
  return { minimo, dias: Math.min(PORTOES.dias_max, Math.max(PORTOES.dias_min, dias)) };
}

const texto = (v, max) => typeof v === 'string' && v.trim() !== '' && v.length <= max;

// Só a rota de administrador chama. Do pedido entram apenas campo e valor: critério, mínimo e prazo são do código.
async function abrir(db, pedido) {
  const { client_id, campo, valor, por, origem = 'roteiro' } = pedido || {};
  if (!texto(client_id, 80) || !texto(por, 80)) throw new HttpError(400, 'Pedido incompleto. Recarregue a tela.');
  if (!ORIGENS.includes(origem)) throw new HttpError(400, 'Diga de onde veio a ideia.');
  if (!dentro(campo, valor)) throw new HttpError(400, 'Essa mudança está fora do que pode ser testado.');
  const repetido = async t => {
    const d = await t.get('SELECT id, campo, valor_testado, origem FROM ciclo_disputas WHERE client_id = ?', [client_id]);
    if (d && (d.campo !== campo || d.valor_testado !== valor || d.origem !== origem)) throw new HttpError(409, 'Este pedido já foi usado com outra escolha. Recarregue a tela.');
    return d ? { id: d.id, repetido: true } : null;
  };
  const ja = await repetido(db);
  if (ja) return ja;
  await exigeLigadas(db);
  const g = await portao(db);
  if (!g.pronto) throw new HttpError(409, g.motivo);
  try {
    return await db.tx(async t => {
      const antes = await repetido(t);
      if (antes) return antes;
      const travado = await ocupado(t);
      if (travado) throw new HttpError(409, travado);
      const atual = await regraAtual(t), de = atual.pesos[campo];
      if (valor === de) throw new HttpError(400, 'Esse já é o valor de hoje.');
      if (await barrada(t, campo, valor, atual.versao)) throw new HttpError(409, 'Essa mudança já foi testada e não melhorou nesses dados.');
      const id = crypto.randomUUID(), { minimo, dias } = tamanho(g.linhas);
      const numero = Number((await t.get('SELECT COALESCE(MAX(numero), 0) AS n FROM ciclo_disputas')).n) + 1;
      const prazo = somaDias(U.hojeISO(), dias);
      const criterio = `Achados por endereço visitado. O que o app já mostrava não é achado, e o endereço surpresa fica de fora. A regra testada só vence com diferença `
        + `além do acaso (5%, contada por ronda), com ${minimo} endereços e ${PORTOES.rondas_por_lado} rondas de cada lado, numa única conferência.`;
      await t.run(`INSERT INTO ciclo_disputas(id,numero,client_id,regra_versao,versao_teste,campo,valor_atual,valor_testado,origem,pesos,motivo,criterio,minimo,prazo,criada_em,por)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [id, numero, client_id, atual.versao, VERSAO_TESTE + numero, campo, de, valor, origem, JSON.stringify({ ...atual.pesos, [campo]: valor }),
        CAMPOS[campo].frase(de, valor), criterio, minimo, prazo, U.agoraISO(), por]);
      return { id };
    });
  } catch (e) {
    if (e.code !== '23505') throw e;                              // dois pedidos ao mesmo tempo
    const antes = await repetido(db);
    if (antes) return antes;
    throw new HttpError(409, 'Já há um teste aberto. Encerre antes de começar outro.');
  }
}

// ---------- encerrar, aprovar, voltar ----------
const publica = d => ({
  id: d.id, origem: d.origem, campo: d.campo, de: d.valor_atual, para: d.valor_testado, frase: d.motivo, criterio: d.criterio, minimo: d.minimo, prazo: d.prazo,
  regra_versao: d.regra_versao, criada_em: d.criada_em, por: d.por, encerrada_em: d.encerrada_em, desfecho: d.desfecho,
  resultado: d.resultado ? JSON.parse(d.resultado) : null, decisao: d.decisao, versao_nova: d.versao_nova,
});
const umaDisputa = async (t, id) => {
  const d = await t.get('SELECT * FROM ciclo_disputas WHERE id = ? FOR UPDATE', [id]);
  if (!d) throw new HttpError(404, 'Teste não encontrado.');
  return d;
};

// Uma espiada só: antes da hora o teste sai como interrompido, sem vencedor.
async function encerrar(db, { id, por } = {}) {
  if (!texto(id, 80) || !texto(por, 80)) throw new HttpError(400, 'Pedido incompleto. Recarregue a tela.');
  return db.tx(async t => {
    const d = await umaDisputa(t, id);
    if (d.encerrada_em) return { ...publica(d), repetido: true };
    const { atual, testada, naHora } = await coletar(t, d);
    const v = veredito({ atual, testada, minimo: d.minimo, naHora });
    const desfecho = !naHora ? 'interrompida' : !v.pode ? 'sem_resposta' : v.vencedor === 'testada' ? 'venceu' : v.vencedor === 'atual' ? 'pior' : 'igual';
    const em = U.agoraISO();
    await t.run('UPDATE ciclo_disputas SET encerrada_em = ?, encerrada_por = ?, desfecho = ?, resultado = ? WHERE id = ? AND encerrada_em IS NULL',
      [em, por, desfecho, JSON.stringify(v), id]);
    const M = require('./memoria');
    if (desfecho !== 'venceu' && typeof M.guardar === 'function') {
      const lado = x => ({ casos: x.visitas, achados: x.achados });
      const motivos = { pior: 'Achou menos que a regra atual nesses dados.', igual: 'Não melhorou nestes dados.',
        sem_resposta: 'O prazo chegou sem casos suficientes.', interrompida: 'Encerrado antes da hora, sem resultado.' };
      await M.guardar(t, { client_id: 'disputa-' + d.id, campo: d.campo, antes: d.valor_atual, testado: d.valor_testado, regra_versao: d.regra_versao,
        resultado: desfecho, numeros: { antes: lado(v.atual), testado: lado(v.testada) }, texto: d.motivo.slice(0, 120), motivo: motivos[desfecho], por });
    }
    return publica(await umaDisputa(t, id));
  });
}

async function gravaRegra(t, pesos, motivo, por) {
  const versao = Number((await t.get('SELECT COALESCE(MAX(versao), 1) AS n FROM ciclo_regras')).n) + 1;
  await t.run('INSERT INTO ciclo_regras(versao,pesos,motivo,criada_em,por) VALUES(?,?,?,?,?)', [versao, JSON.stringify(pesos), motivo, U.agoraISO(), por]);
  return versao;
}

// Sem um sim ou não escrito no pedido, a regra vigente continua: silêncio nunca aprova.
async function aprovar(db, { id, aprovar: sim, por } = {}) {
  if (!texto(id, 80) || !texto(por, 80) || typeof sim !== 'boolean') throw new HttpError(400, 'Pedido incompleto. Recarregue a tela.');
  const decisao = sim ? 'aprovada' : 'recusada';
  return db.tx(async t => {
    const d = await umaDisputa(t, id);
    if (d.desfecho !== 'venceu') throw new HttpError(409, 'Só dá para responder a um teste que a regra nova venceu.');
    if (d.decisao) {
      if (d.decisao !== decisao) throw new HttpError(409, 'Este teste já foi respondido.');
      return { ...publica(d), repetido: true };
    }
    let versao = null;
    if (sim) {
      if ((await regraAtual(t)).versao !== d.regra_versao) throw new HttpError(409, 'A regra da ronda mudou depois deste teste. Recuse e teste de novo.');
      versao = await gravaRegra(t, completar(JSON.parse(d.pesos)), d.motivo, por);
    }
    await t.run('UPDATE ciclo_disputas SET decisao = ?, decidida_em = ?, decidida_por = ?, versao_nova = ? WHERE id = ? AND decisao IS NULL',
      [decisao, U.agoraISO(), por, versao, id]);
    return publica(await umaDisputa(t, id));
  });
}

// Volta criando versão nova com os pesos da antiga. Se a atual já é igual, não cria nada (repetir o toque não duplica).
async function voltar(db, versao, { por } = {}) {
  if (!Number.isInteger(versao) || versao < 1 || versao > VERSAO_TESTE || !texto(por, 80)) throw new HttpError(400, 'Pedido incompleto. Recarregue a tela.');
  try {
    return await db.tx(async t => {
      const antiga = versao === 1 ? original() : await t.get('SELECT versao, pesos FROM ciclo_regras WHERE versao = ?', [versao]).then(r => r && lerRegra(r));
      if (!antiga) throw new HttpError(404, 'Regra não encontrada.');
      if (await aberta(t)) throw new HttpError(409, 'Há um teste aberto. Encerre antes de voltar a regra.');
      const atual = await regraAtual(t);
      if (Object.keys(PESOS_V1).every(k => atual.pesos[k] === antiga.pesos[k])) return { versao: atual.versao, repetido: true };
      return { versao: await gravaRegra(t, antiga.pesos, `Volta para a regra ${versao}.`, por) };
    });
  } catch (e) {
    if (e.code === '23505') throw new HttpError(409, 'A regra mudou agora mesmo. Recarregue a tela.');
    throw e;
  }
}

// ---------- tela ----------
// Com o teste aberto saem só as contagens de rondas e endereços, nunca os achados: ninguém espia o placar antes da hora.
async function andamento(db) {
  const on = await ligadas(db);
  const atual = await regraAtual(db);
  const [d, p, g, regras, ultimas] = await Promise.all([
    aberta(db), pendente(db), portao(db),
    db.all('SELECT versao, motivo, criada_em, por FROM ciclo_regras ORDER BY versao DESC'),
    db.all('SELECT * FROM ciclo_disputas WHERE encerrada_em IS NOT NULL ORDER BY numero DESC LIMIT 5'),
  ]);
  let em = null;
  if (d) {
    const c = await coletar(db, d);
    const v = veredito({ atual: c.atual, testada: c.testada, minimo: d.minimo, naHora: false });
    const so = x => ({ rondas: v[x].rondas, visitas: v[x].visitas, faltam: v.faltam[x] });
    em = { ...publica(d), na_hora: c.naHora, lados: { atual: so('atual'), testada: so('testada') }, rondas_minimas: PORTOES.rondas_por_lado };
  }
  return {
    ligado: on.disputa, diario_ligado: on.diario, versao: atual.versao, aberta: em,
    pendente: p ? { ...publica(p), vale: p.regra_versao === atual.versao } : null,
    portao: { pronto: g.pronto, motivo: g.motivo },
    versoes: [...regras, { versao: 1, motivo: 'A regra original do app.', criada_em: null, por: null }],
    anteriores: ultimas.filter(u => !p || u.id !== p.id).map(publica),
  };
}

const corpo = c => (c.body && typeof c.body === 'object' && !Array.isArray(c.body) ? c.body : {});
const ROTAS = [
  ['GET', /^\/api\/ciclo\/disputa$/, { admin: true }, c => andamento(c.db)],
  ['POST', /^\/api\/ciclo\/disputa\/propor$/, { admin: true }, c => propor(c.db)],
  ['POST', /^\/api\/ciclo\/disputa\/abrir$/, { admin: true }, c => abrir(c.db, { ...corpo(c), por: c.operador })],
  ['POST', /^\/api\/ciclo\/disputa\/encerrar$/, { admin: true }, c => encerrar(c.db, { id: corpo(c).id, por: c.operador })],
  ['POST', /^\/api\/ciclo\/disputa\/aprovar$/, { admin: true }, c => aprovar(c.db, { id: corpo(c).id, aprovar: corpo(c).aprovar, por: c.operador })],
  ['POST', /^\/api\/ciclo\/disputa\/voltar$/, { admin: true }, c => voltar(c.db, corpo(c).versao, { por: c.operador })],
];

module.exports = {
  SCHEMA, ROTAS, PESOS_V1, CAMPOS, PORTOES, ORIGENS, ordenar, nota, exposicao, completar, selecionar, escolher, regraAtual, regraDaRonda, sorteio,
  MINIMO_RONDAS, porRonda, compararRondas, veredito, propor, abrir, encerrar, aprovar, voltar, andamento,
};
