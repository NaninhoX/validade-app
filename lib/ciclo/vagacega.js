'use strict';
// V-66 Vaga Cega (SF-035): cerca de um em cada dez endereços da ronda é sorteado entre os que a nota deixou de fora.
// Só lê: quem grava o que foi sorteado é o Diário (V-65).
const crypto = require('node:crypto');

const SCHEMA = [];
const TAXA = 0.1;
const MINIMO = 100;                                   // visitas sorteadas antes de mostrar qualquer resultado
const ORDEM_LADO = { F: 0, A: 1, C: 2, B: 3 };        // igual a lib/service.js (o teste compara com S.ronda)

const caminhada = (a, b) => a.gondola - b.gondola || (ORDEM_LADO[a.lado] ?? 9) - (ORDEM_LADO[b.lado] ?? 9) || (a.nivel ?? 0) - (b.nivel ?? 0) || a.endereco.localeCompare(b.endereco);
// Segurança da loja vem antes do experimento: com vencido ou com lote que vence em até 30 dias (`urgentes` da ronda), não sai.
const protegido = e => e.vencidos > 0 || e.urgentes > 0;
const moeda = txt => crypto.createHash('sha256').update(txt).digest().readUInt32BE(0) / 2 ** 32;

// Puro. `candidatos` são todos os endereços elegíveis da ronda e `escolhidos` os que a nota pegou.
// Vagas: parte inteira de n × taxa. Abaixo de uma vaga, uma vaga com probabilidade n × taxa.
// `prob_sorteio` é a chance de o endereço entrar por sorteio nesta ronda: vagas esperadas / deixados de fora.
// Quem a nota já escolheu tem 0.
function sortear({ candidatos, escolhidos, semente, taxa = TAXA }) {
  const dentro = new Set(escolhidos.map(e => e.endereco));
  const fora = candidatos.filter(c => !dentro.has(c.endereco));
  const saem = escolhidos.filter(e => !protegido(e)).sort((a, b) => a.score - b.score || a.endereco.localeCompare(b.endereco));
  const bruto = escolhidos.length * taxa;
  const cabe = Math.min(saem.length, fora.length);
  const pediria = bruto < 1 ? 1 : Math.floor(bruto + 1e-9);
  const chance = bruto < 1 ? Math.max(0, bruto) : 1;
  const prob = fora.length ? chance * Math.min(pediria, cabe) / fora.length : 0;
  const k = chance === 1 || moeda(`vaga|${semente}`) < chance ? Math.min(pediria, cabe) : 0;

  // o mesmo sorteio da auditoria cega; sem exposição, todos pesam igual e nenhuma gôndola leva vantagem
  const nomes = new Set(k ? require('../auditoria').sortear({ semana: String(semente), candidatos: fora.map(c => ({ endereco: c.endereco })), n: k }) : []);
  const tirados = new Set(saem.slice(0, nomes.size).map(e => e.endereco));
  return [
    ...escolhidos.filter(e => !tirados.has(e.endereco)).map(e => ({ ...e, sorteado: 0, prob_sorteio: 0 })),
    ...fora.filter(c => nomes.has(c.endereco)).map(c => ({ ...c, sorteado: 1, prob_sorteio: prob })),
  ].sort(caminhada);
}

// Lista completa de candidatos: S.ronda com { completa: true } traz em `todos`. Sem isso, só dá para
// obtê-la quando a ronda máxima (60) pega todos; com lista parcial o sorteio seria torto, então não sorteia.
async function todosDe(db, ronda, todos, setores) {
  if (todos) return todos;
  if (!(ronda.candidatos <= 60)) return null;
  const inteira = (await require('../service').ronda(db, { n: 60, setores })).enderecos;
  const nomes = new Set(inteira.map(e => e.endereco));
  return inteira.length === ronda.candidatos && ronda.enderecos.every(e => nomes.has(e.endereco)) ? inteira : null;
}

// Recebe o resultado de S.ronda. Desligado, sem semente, sem lista completa ou com erro: devolve a ronda como veio.
async function aplicar(db, ronda, { semente, setores = null } = {}) {
  const { todos, ...original } = ronda;
  try {
    if (!semente || !await require('../ciclo').ligado(db, 'vagacega')) return original;
    const candidatos = await todosDe(db, original, todos, setores);
    if (!candidatos) return original;
    const enderecos = sortear({ candidatos, escolhidos: original.enderecos, semente, taxa: await require('./meta').tamanhoVaga(db) }).map(({ ultima_contagem, ...e }) => e);
    const coberto = enderecos.reduce((s, e) => s + e.exposicao, 0);
    return { ...original, enderecos, cobertura: original.exposicao_total ? +(coberto / original.exposicao_total * 100).toFixed(1) : 0 };
  } catch (e) {
    console.error('vagacega:', e.message);
    return original;
  }
}

// Quantos endereços sorteados tinham algo. Abaixo do mínimo não diz quantos: ainda é sorte.
async function placar(db) {
  const ligado = await require('../ciclo').ligado(db, 'vagacega');
  let linhas = [];
  try {
    const { resultados } = require('./diario');
    if (resultados) linhas = (await resultados(db, { dias: 365, sorteado: 1 })).filter(r => r.sorteado === undefined || Number(r.sorteado) === 1);
  } catch (e) { console.error('vagacega:', e.message); }
  const visitas = linhas.length, falta = Math.max(0, MINIMO - visitas);
  return { ligado, visitas, faltam: falta, com_achado: falta ? null : linhas.filter(r => Number(r.achado) === 1).length };
}

const ROTAS = [['GET', /^\/api\/ciclo\/vagacega$/, { admin: true }, c => placar(c.db)]];

module.exports = { SCHEMA, ROTAS, MINIMO, TAXA, sortear, aplicar, placar };
