'use strict';
// V-68 Placar da Ronda (SF-035): de cada endereço que o app indicou e alguém visitou, quantos tinham algo. Só lê.
// O placar é da regra e da loja: a resposta só leva contagens, nunca quem fez a ronda.
const U = require('../util');
const { HttpError } = U;
const { MINIMO_RONDAS, porRonda, compararRondas } = require('./disputa');

const SCHEMA = [];
const MINIMO = 100;                 // visitas antes de dizer qualquer taxa, em cada lado de cada comparação
const PADRAO_DIAS = 28;

const diaDe = ts => U.hojeISO(new Date(ts));
const somaDias = (dia, n) => new Date(Date.parse(dia + 'T12:00:00Z') + n * 864e5).toISOString().slice(0, 10);

function periodo(dias) {
  if (dias === undefined || dias === null || dias === '') return PADRAO_DIAS;
  if (!/^\d{1,3}$/.test(String(dias)) || +dias < 7 || +dias > 365) throw new HttpError(400, 'Escolha um período de 7 a 365 dias.');
  return +dias;
}

// Abaixo do mínimo as contagens ficam nulas: "3 de 20" já seria uma porcentagem.
function lado(linhas) {
  const visitas = linhas.length, faltam = Math.max(0, MINIMO - visitas);
  const descobriu = linhas.filter(l => Number(l.achado) === 1).length;
  const soSabido = linhas.filter(l => Number(l.achado) !== 1 && Number(l.sabido) === 1).length;
  return { visitas, faltam, descobriu: faltam ? null : descobriu, so_sabido: faltam ? null : soSabido, nada: faltam ? null : visitas - descobriu - soSabido };
}

// 'sem_base', 'acaso', 'maior' ou 'menor' (a em relação a b), sobre o que só a visita descobriu. a e b são as visitas de cada
// lado. Sem o mínimo de visitas ou de rondas, não se diz nada.
function diferenca(a, b) {
  const ra = porRonda(a), rb = porRonda(b);
  const faltam_rondas = [Math.max(0, MINIMO_RONDAS - ra.length), Math.max(0, MINIMO_RONDAS - rb.length)];
  if (a.length < MINIMO || b.length < MINIMO || faltam_rondas[0] || faltam_rondas[1]) return { leitura: 'sem_base', faltam_rondas };
  const { sinal } = compararRondas(rb, ra);
  return { leitura: sinal > 0 ? 'maior' : sinal < 0 ? 'menor' : 'acaso', faltam_rondas };
}

async function placar(db, { dias } = {}) {
  const n = periodo(dias);
  const hoje = U.hojeISO(), de = somaDias(hoje, 1 - n), deAntes = somaDias(de, -n);
  let diario = null;
  try { diario = require('./diario'); } catch (e) { if (e.code !== 'MODULE_NOT_FOUND') throw e; }
  const base = { dias: n, de, ate: hoje, minimo: MINIMO, janela: diario?.JANELA ?? null, disponivel: !!diario?.resultados, registrando: false };
  let linhas = [], fora = [], comSorteio = [], versoes = [];
  if (base.disponivel) {
    base.registrando = await require('../ciclo').ligado(db, 'diario');
    // primeiro o Diário, que fecha o que venceu; dois dias de folga para o fuso, o corte certo é pelo dia da loja
    linhas = await diario.resultados(db, { dias: 2 * n + 2 });
    const desde = somaDias(deAntes, -2);
    // `resultados` só traz visita; o que ficou sem visita e onde houve sorteio saem das tabelas do contrato
    [fora, comSorteio, versoes] = await Promise.all([
      db.all(`SELECT r.iniciada_em, p.sorteado FROM ciclo_rondas r JOIN ciclo_previsoes p ON p.ronda_id = r.id
        LEFT JOIN ciclo_achados a ON a.ronda_id = p.ronda_id AND a.endereco = p.endereco
        WHERE r.encerrada_em IS NOT NULL AND r.iniciada_em >= ? AND a.endereco IS NULL`, [desde]),
      db.all(`SELECT DISTINCT p.ronda_id FROM ciclo_previsoes p JOIN ciclo_rondas r ON r.id = p.ronda_id
        WHERE p.sorteado = 1 AND r.iniciada_em >= ?`, [desde]),
      db.all('SELECT regra_versao, MIN(iniciada_em) AS desde FROM ciclo_rondas GROUP BY regra_versao'),
    ]);
  }
  const atual = l => { const d = diaDe(l.iniciada_em); return d >= de && d <= hoje; };
  const anterior = l => { const d = diaDe(l.iniciada_em); return d >= deAntes && d < de; };
  const daRegra = l => Number(l.sorteado) !== 1;
  const agora = linhas.filter(atual);
  const linhasTotal = agora.filter(daRegra), linhasAntes = linhas.filter(anterior).filter(daRegra);
  const total = lado(linhasTotal);
  const antes = lado(linhasAntes);

  // A regra só é comparada nas rondas em que houve sorteio: mesma época, mesma loja.
  const sorteou = new Set(comSorteio.map(r => r.ronda_id));
  const linhasRegra = agora.filter(l => daRegra(l) && sorteou.has(l.ronda_id)), linhasSorteio = agora.filter(l => !daRegra(l));
  const regra = lado(linhasRegra);
  const sorteio = lado(linhasSorteio);
  const comp = diferenca(linhasRegra, linhasSorteio), evol = diferenca(linhasTotal, linhasAntes);
  const semVisita = fora.filter(atual);

  return {
    ...base, total,
    sem_visita: { regra: semVisita.filter(daRegra).length, sorteio: semVisita.filter(l => !daRegra(l)).length },
    comparacao: { regra, sorteio, leitura: comp.leitura, faltam_rondas: { regra: comp.faltam_rondas[0], sorteio: comp.faltam_rondas[1] } },
    evolucao: { antes, leitura: evol.leitura, faltam_rondas: { agora: evol.faltam_rondas[0], antes: evol.faltam_rondas[1] } },
    marcos: versoes.sort((a, b) => a.desde.localeCompare(b.desde)).slice(1)          // a primeira regra não é troca
      .map(v => ({ versao: Number(v.regra_versao), dia: diaDe(v.desde) }))
      .filter(v => v.dia >= deAntes && v.dia <= hoje),
  };
}

const ROTAS = [['GET', /^\/api\/ciclo\/placar$/, { admin: true }, c => placar(c.db, { dias: c.q.get('dias') })]];

module.exports = { SCHEMA, ROTAS, MINIMO, placar, diferenca };
