'use strict';
// V-69 Memória do que Não Funcionou (SF-035): o que já se tentou mudar e não deu certo, para não propor de novo.
// Só acréscimo: corrigir é gravar outro registro apontando para o anterior.
const crypto = require('node:crypto');
const { HttpError, agoraISO, hojeISO } = require('../util');

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS ciclo_memoria (
    id BIGSERIAL PRIMARY KEY, client_id TEXT NOT NULL UNIQUE, corrige BIGINT UNIQUE, origem TEXT NOT NULL,
    campo TEXT, valor_antes DOUBLE PRECISION, valor_testado DOUBLE PRECISION, regra_versao INTEGER,
    resultado TEXT NOT NULL, numeros TEXT, texto TEXT NOT NULL, motivo TEXT NOT NULL,
    criada_em TEXT NOT NULL, por TEXT NOT NULL, pedido TEXT NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS ix_ciclo_memoria_campo ON ciclo_memoria(campo, regra_versao)`,
];

const RESULTADOS = ['pior', 'igual', 'sem_resposta', 'interrompida'];
const REPROVA = ['pior', 'igual'];   // os outros dois não responderam nada: pode tentar de novo
const FOLGA = 0.10;                  // até 10% do valor já testado (para mais ou para menos) é a mesma tentativa

const ruim = msg => new HttpError(400, msg);
function frase(v, max, nome) {
  if (typeof v !== 'string') throw ruim(`Escreva ${nome}.`);
  const s = v.replace(/[\u0000-\u001f\u007f\s]+/g, ' ').trim();
  if (!s) throw ruim(`Escreva ${nome}.`);
  if (s.length > max) throw ruim(`Encurte ${nome}: no máximo ${max} letras.`);
  return s;
}
// nome do campo sem lista fixa: os campos de verdade nascem com o V-67 (pesos da ronda)
const campoValido = v => { if (typeof v !== 'string' || !/^[a-z][a-z0-9_.]{0,39}$/.test(v)) throw ruim('Campo inválido.'); return v; };
const valor = v => { if (typeof v !== 'number' || !Number.isFinite(v) || Math.abs(v) > 1e6) throw ruim('Valor inválido.'); return v; };
const versao = v => { if (!Number.isInteger(v) || v < 1 || v > 2147483647) throw ruim('Versão da regra inválida.'); return v; };
function lado(v) {
  const { casos, achados } = v || {};
  if (![casos, achados].every(n => Number.isSafeInteger(n) && n >= 0) || achados > casos) throw ruim('Números inválidos: diga casos e achados de cada lado.');
  return { casos, achados };
}

function normaliza(d) {
  if (!d || typeof d !== 'object') throw ruim('Registro vazio.');
  const origem = d.origem ?? 'disputa';
  if (origem !== 'disputa' && origem !== 'loja') throw ruim('Origem inválida.');
  if (typeof d.client_id !== 'string' || !/^[A-Za-z0-9_.:-]{1,80}$/.test(d.client_id)) throw ruim('Código do registro inválido.');
  if (!RESULTADOS.includes(d.resultado)) throw ruim('Escolha o resultado.');
  if (d.corrige != null && !(Number.isSafeInteger(d.corrige) && d.corrige > 0)) throw ruim('Registro a corrigir inválido.');
  const r = {
    client_id: d.client_id, corrige: d.corrige ?? null, origem, campo: null, valor_antes: null, valor_testado: null,
    regra_versao: null, resultado: d.resultado, numeros: null,
    texto: frase(d.texto, 120, 'o que foi tentado'), motivo: frase(d.motivo, 200, 'o motivo'),
  };
  if (origem === 'loja') {
    if (['campo', 'antes', 'testado', 'regra_versao', 'numeros'].some(k => d[k] != null)) throw ruim('Anotação da loja não leva números.');
    return r;
  }
  Object.assign(r, { campo: campoValido(d.campo), valor_antes: valor(d.antes), valor_testado: valor(d.testado), regra_versao: versao(d.regra_versao) });
  if (r.valor_antes === r.valor_testado) throw ruim('O valor testado precisa ser diferente do de antes.');
  r.numeros = JSON.stringify({ antes: lado(d.numeros?.antes), testado: lado(d.numeros?.testado) });
  return r;
}

const publico = ({ pedido, numeros, ...r }) => ({ ...r, numeros: numeros ? JSON.parse(numeros) : null, dia: hojeISO(new Date(r.criada_em)) });

// Chamar dentro de db.tx. Repetir o mesmo client_id com o mesmo conteúdo devolve o que já existe.
async function guardar(t, d) {
  const r = normaliza(d);
  const pedido = crypto.createHash('sha256').update(JSON.stringify(r)).digest('hex');
  const por = String(d.por ?? '').trim().slice(0, 60) || 'LOCAL';
  const ja = () => t.get('SELECT * FROM ciclo_memoria WHERE client_id = ?', [r.client_id]);
  let linha = await ja(), novo = false;
  if (!linha) {
    if (r.corrige) {
      const alvo = await t.get('SELECT origem FROM ciclo_memoria WHERE id = ?', [r.corrige]);
      if (!alvo) throw new HttpError(404, 'Não achei o registro a corrigir.');
      // anotação à mão não pode tirar do caminho o resultado de um teste medido
      if (r.origem === 'loja' && alvo.origem !== 'loja') throw new HttpError(403, 'Resultado de teste não se corrige por anotação.');
    }
    const cols = Object.keys(r);
    novo = (await t.run(`INSERT INTO ciclo_memoria(${cols.join(',')},criada_em,por,pedido) VALUES(${cols.map(() => '?').join(',')},?,?,?) ON CONFLICT DO NOTHING`,
      [...Object.values(r), agoraISO(), por, pedido])).changes > 0;
    linha = await ja();
    if (!linha) throw new HttpError(409, 'Esse registro já foi corrigido. Corrija a versão mais nova.');
  }
  if (linha.pedido !== pedido) throw new HttpError(409, 'Código já usado em outra anotação. Recarregue a tela e tente de novo.');
  return { duplicado: !novo, registro: publico(linha) };
}

const VALE = 'NOT EXISTS (SELECT 1 FROM ciclo_memoria c WHERE c.corrige = m.id)';   // corrigido deixa de valer, mas continua guardado

// Só o que está valendo; todos: true traz também as versões corrigidas.
async function listar(db, { limite, todos = false } = {}) {
  const n = Math.min(Math.max(Math.trunc(+limite) || 50, 1), 200);
  const rows = await db.all(`SELECT * FROM ciclo_memoria m ${todos ? '' : 'WHERE ' + VALE} ORDER BY id DESC LIMIT ?`, [n]);
  return rows.map(publico);
}

// "A mesma coisa": mesmo campo, mesma regra de partida e valor a até 10% do que já foi testado (testado 4: de 3,6 a 4,4;
// testado 0: só 0). Só impede se o resultado foi 'pior' ou 'igual'. Volta a valer quando a regra de partida muda, quando o
// teste não respondeu ('sem_resposta', 'interrompida') ou quando o registro foi corrigido.
// V-67 chama assim antes de propor: jaTestada(db, { campo, valor, regra_versao }); null = pode testar.
// Ao encerrar sem troca: db.tx(t => guardar(t, { client_id: 'disputa-<id>', campo, antes, testado, regra_versao, resultado,
// numeros: { antes: { casos, achados }, testado: { casos, achados } }, texto, motivo, por })).
async function jaTestada(db, { campo, valor: v, regra_versao } = {}) {
  campoValido(campo); valor(v); versao(regra_versao);
  const rows = await db.all(`SELECT * FROM ciclo_memoria m WHERE campo = ? AND regra_versao = ? AND resultado IN (${REPROVA.map(() => '?').join(',')}) AND ${VALE} ORDER BY id DESC`,
    [campo, regra_versao, ...REPROVA]);
  const igual = rows.find(r => Math.abs(v - r.valor_testado) <= FOLGA * Math.abs(r.valor_testado) + 1e-9);   // 1e-9: 4,4 - 4 não dá 0,4 exato
  return igual ? publico(igual) : null;
}

const ROTAS = [
  ['GET', /^\/api\/ciclo\/memoria$/, { admin: true }, async c => {
    const itens = await listar(c.db, { limite: 51 });
    return { itens: itens.slice(0, 50), ha_mais: itens.length > 50 };
  }],
  ['POST', /^\/api\/ciclo\/memoria$/, { admin: true }, c => {
    const { client_id, texto, resultado, motivo, corrige } = c.body || {};   // só estes campos: anotação da loja não tem número
    return c.db.tx(t => guardar(t, { origem: 'loja', client_id, texto, resultado, motivo, corrige, por: c.operador }));
  }],
];

module.exports = { SCHEMA, ROTAS, RESULTADOS, FOLGA, guardar, listar, jaTestada };
