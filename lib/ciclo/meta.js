'use strict';
// V-70 Ciclo que se Mede (SF-035): o placar do próprio ciclo, por origem da ideia, e com ele duas coisas ajustáveis:
// a ordem das origens na fila e o tamanho da vaga cega. Critério de vitória, mínimo, portão, permissão e pesos ficam fora:
// o único lugar em que este módulo grava é ciclo_revisoes. Nada vale sem a aprovação do administrador.
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
const U = require('../util');
const { HttpError } = U;
const { MINIMO_RONDAS, porRonda, compararRondas } = require('./disputa');

const ORIGENS = Object.freeze(['roteiro', 'vagacega', 'perda', 'loja']);    // nesta ordem enquanto nada for aprovado
const NOMES = Object.freeze({ roteiro: 'Lista pronta do app', vagacega: 'Endereço surpresa', perda: 'Perdas da loja', loja: 'Sugestão da loja' });
const MINIMO_CASOS = 5;
const VAGA = Object.freeze({ min: 0.05, max: 0.2, padrao: 0.1, passo: 0.05, visitas: 100 });   // visitas: o mesmo mínimo da vaga cega
const DEPOIS = 30, JANELA = 3;                                             // JANELA: dias que o Diário espera antes de fechar a ronda

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS ciclo_revisoes (
    id TEXT PRIMARY KEY, client_id TEXT NOT NULL UNIQUE, trimestre TEXT NOT NULL, conta TEXT NOT NULL, ordem TEXT NOT NULL,
    vaga DOUBLE PRECISION NOT NULL, criada_em TEXT NOT NULL, por TEXT NOT NULL, decisao TEXT, decidida_em TEXT, decidida_por TEXT)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS ux_ciclo_revisao_pendente ON ciclo_revisoes ((1)) WHERE decisao IS NULL`,
];

const diaDe = ts => U.hojeISO(new Date(ts));
const somaDias = (dia, n) => new Date(Date.parse(dia + 'T12:00:00Z') + n * 864e5).toISOString().slice(0, 10);
const pct = v => Math.round(v * 100) + '%';
const json = txt => { try { return JSON.parse(txt); } catch { return null; } };

// ---------- o que está valendo ----------
const ordemValida = o => Array.isArray(o) && o.length === ORIGENS.length && ORIGENS.every(x => o.includes(x));
const vagaValida = v => typeof v === 'number' && Number.isFinite(v) && v >= VAGA.min && v <= VAGA.max;

const aprovadas = db => db.all("SELECT ordem, vaga, decidida_em FROM ciclo_revisoes WHERE decisao = 'aprovada' ORDER BY decidida_em, id");

// Lida dentro da transação da ronda: se falhar, vale o padrão.
const protegido = (db, padrao, ler) => require('./protegido')(db, 'meta', padrao, ler);
// O valor gravado é conferido de novo a cada leitura: mexido à mão e fora do permitido, vale o padrão.
const vigente = lista => {
  const u = lista.at(-1), o = u && json(u.ordem);
  return { ordem: ordemValida(o) ? o : [...ORIGENS], vaga: u && vagaValida(u.vaga) ? u.vaga : VAGA.padrao };
};
const ordem = db => protegido(db, [...ORIGENS], async () => vigente(await aprovadas(db)).ordem);
const tamanhoVaga = db => protegido(db, VAGA.padrao, async () => vigente(await aprovadas(db)).vaga);

// ---------- trimestre ----------
const trimestreDe = dia => `${dia.slice(0, 4)}-T${Math.ceil(+dia.slice(5, 7) / 3)}`;
function periodo(pedido) {
  const atual = trimestreDe(U.hojeISO());
  const t = pedido === undefined || pedido === null || pedido === '' ? atual : pedido;
  if (typeof t !== 'string' || !/^20\d\d-T[1-4]$/.test(t)) throw new HttpError(400, 'Trimestre inválido.');
  if (t > atual) throw new HttpError(400, 'Esse trimestre ainda não começou.');
  const ano = +t.slice(0, 4), mes = (+t.slice(-1) - 1) * 3 + 1;
  const ini = `${ano}-${String(mes).padStart(2, '0')}-01`;
  const fim = new Date(Date.UTC(ano, mes + 2, 0)).toISOString().slice(0, 10);
  return { trimestre: t, atual, inicio: ini, fim };
}

// ---------- a conta ----------
// Duas taxas, teste bicaudal de 5% (contrato), com a variância por ronda. a e b são as visitas de cada lado.
// 1: b achou mais que a; -1: menos; 0: pode ser acaso. Quem chama exige antes o mínimo de rondas.
const diferenca = (a, b) => compararRondas(porRonda(a), porRonda(b)).sinal;
const faltamRondas = linhas => Math.max(0, MINIMO_RONDAS - porRonda(linhas).length);
const somar = linhas => ({ visitas: linhas.length, achados: linhas.filter(l => Number(l.achado) === 1).length });

async function lerVizinhos(db) {
  const tentar = async (fn, padrao) => { try { return await fn(); } catch (e) { console.error('meta:', e.message); return padrao; } };
  const [disputas, regras, visitas] = await Promise.all([
    tentar(() => db.all('SELECT * FROM ciclo_disputas ORDER BY criada_em'), null),      // * : a coluna `origem` pode ainda não existir
    tentar(() => db.all('SELECT versao, motivo FROM ciclo_regras ORDER BY versao'), []),
    tentar(async () => {
      const D = require('./diario');
      return typeof D.resultados === 'function' ? D.resultados(db, { dias: 3660 }) : [];
    }, []),
  ]);
  return { disputas: disputas || [], regras, visitas, sem_testes: disputas === null };
}

// A volta mais recente depois da versão nova decide: apontar para antes dela é reversão.
function revertida(regras, versao) {
  let saida = false;
  for (const r of regras) {
    const m = r.versao > versao && /^Volta para a regra (\d+)\./.exec(r.motivo || '');
    if (m) saida = +m[1] < versao;
  }
  return saida;
}

// "Ainda boa": passados 30 dias da aprovação, a regra nova não foi desfeita e não achou menos que a anterior além do acaso.
// Nova = rondas com a versão nova nos 30 dias seguintes; anterior = rondas com a versão de antes, do início do teste até a aprovação.
// Cada lado precisa do mesmo mínimo gravado no teste. Endereço surpresa fica de fora, como no teste.
function depois(d, { regras, visitas }) {
  if (revertida(regras, d.versao_nova)) return { situacao: 'revertida' };
  const limite = somaDias(diaDe(d.decidida_em), DEPOIS);
  const uteis = visitas.filter(v => !Number(v.sorteado));
  const linhasAntes = uteis.filter(v => v.regra_versao === d.regra_versao && v.iniciada_em >= d.criada_em && v.iniciada_em < d.decidida_em);
  const linhasNova = uteis.filter(v => v.regra_versao === d.versao_nova && v.iniciada_em >= d.decidida_em && diaDe(v.iniciada_em) <= limite);
  const antes = somar(linhasAntes), nova = somar(linhasNova);
  const base = { antes, depois: nova };
  if (U.hojeISO() <= somaDias(limite, JANELA)) return { ...base, situacao: 'aguardando', ate: somaDias(limite, JANELA) };
  const minimo = Number(d.minimo);
  const faltam_rondas = { antes: faltamRondas(linhasAntes), depois: faltamRondas(linhasNova) };
  if (!(minimo >= 1) || antes.visitas < minimo || nova.visitas < minimo || faltam_rondas.antes || faltam_rondas.depois) {
    return { ...base, situacao: 'sem_base', faltam: { antes: Math.max(0, minimo - antes.visitas) || 0, depois: Math.max(0, minimo - nova.visitas) || 0 }, faltam_rondas };
  }
  return { ...base, situacao: diferenca(linhasAntes, linhasNova) < 0 ? 'piorou' : 'boa' };
}

const vazio = () => ({ propostas: 0, abertas: 0, vencidas: 0, aprovadas: 0, ainda_boas: 0, revertidas: 0, sem_dizer: 0 });

// Caso = ideia com resposta: o teste não passou, ou foi aprovada e já se sabe se continuou boa. Teste parado, sem resposta,
// recusado ou ainda dentro dos 30 dias não conta. A ordem usa tudo até o fim do trimestre: cabe um teste por vez, de 28 dias
// ou mais, e um trimestre sozinho nunca juntaria 5 casos numa origem.
function contar(dados, { inicio, fim }) {
  const tri = Object.fromEntries(ORIGENS.map(o => [o, vazio()]));
  const acumulado = Object.fromEntries(ORIGENS.map(o => [o, { casos: 0, boas: 0 }]));
  const acompanhadas = [];
  for (const d of dados.disputas) {
    const origem = d.origem || 'roteiro', dia = diaDe(d.criada_em);
    if (!ORIGENS.includes(origem) || dia > fim) continue;
    const aprovada = d.decisao === 'aprovada' && Number.isInteger(d.versao_nova);
    const seguiu = aprovada ? depois(d, dados) : null;
    const caso = d.desfecho === 'pior' || d.desfecho === 'igual' || ['boa', 'piorou', 'revertida'].includes(seguiu?.situacao);
    if (caso) { acumulado[origem].casos++; if (seguiu?.situacao === 'boa') acumulado[origem].boas++; }
    if (dia < inicio) continue;
    const t = tri[origem];
    t.propostas++;
    if (!d.encerrada_em) t.abertas++;
    if (d.desfecho === 'venceu') t.vencidas++;
    if (!aprovada) continue;
    t.aprovadas++;
    if (seguiu.situacao === 'boa') t.ainda_boas++;
    else if (seguiu.situacao === 'revertida') t.revertidas++;
    else if (seguiu.situacao !== 'piorou') t.sem_dizer++;
    acompanhadas.push({ origem, frase: d.motivo, aprovada_em: diaDe(d.decidida_em), ...seguiu });
  }
  return { tri, acumulado, acompanhadas };
}

// Só trocam de lugar entre si as origens com 5 casos ou mais; as outras ficam onde estão. Empate mantém a ordem (sort estável).
function novaOrdem(atual, acumulado) {
  const taxa = o => acumulado[o].boas / acumulado[o].casos;
  const com = atual.filter(o => acumulado[o].casos >= MINIMO_CASOS);
  if (com.length < 2) return { proposta: [...atual], comparadas: com.length };
  const fila = [...com].sort((a, b) => taxa(b) - taxa(a));
  return { proposta: atual.map(o => (acumulado[o].casos >= MINIMO_CASOS ? fila.shift() : o)), comparadas: com.length };
}

// Compara o que a ronda achou com o que o endereço surpresa achou desde a última troca de tamanho (os mesmos números não
// empurram o tamanho duas vezes).
function novaVaga(lista, atual, visitas, fim) {
  let desde = '', anterior = VAGA.padrao;
  for (const r of lista) if (vagaValida(r.vaga) && r.vaga !== anterior) { anterior = r.vaga; desde = r.decidida_em; }
  const meus = visitas.filter(v => v.iniciada_em >= desde && diaDe(v.iniciada_em) <= fim);
  const daRonda = meus.filter(v => !Number(v.sorteado)), daSurpresa = meus.filter(v => Number(v.sorteado) === 1);
  const ronda = somar(daRonda), surpresa = somar(daSurpresa);
  const faltam = { ronda: Math.max(0, VAGA.visitas - ronda.visitas), surpresa: Math.max(0, VAGA.visitas - surpresa.visitas) };
  const faltam_rondas = { ronda: faltamRondas(daRonda), surpresa: faltamRondas(daSurpresa) };
  const base = { atual, proposta: atual, ronda, surpresa, faltam, faltam_rondas };
  if (faltam.ronda || faltam.surpresa) {
    const partes = [faltam.surpresa && `${faltam.surpresa} endereços surpresa`, faltam.ronda && `${faltam.ronda} endereços da ronda`].filter(Boolean);
    return { ...base, conta: `Tamanho do sorteio: ainda não dá para dizer. Faltam conferir ${partes.join(' e ')}.` };
  }
  if (faltam_rondas.ronda || faltam_rondas.surpresa) {
    const n = Math.max(faltam_rondas.ronda, faltam_rondas.surpresa);
    return { ...base, conta: `Tamanho do sorteio: ainda não dá para dizer. ${n === 1 ? 'Falta 1 ronda' : `Faltam ${n} rondas`} com endereço ${faltam_rondas.surpresa ? 'surpresa' : 'da ronda'} conferido.` };
  }
  const lado = diferenca(daRonda, daSurpresa);
  const proposta = +Math.min(VAGA.max, Math.max(VAGA.min, atual + lado * VAGA.passo)).toFixed(2);
  const numeros = `O endereço surpresa achou algo em ${surpresa.achados} de ${surpresa.visitas} visitas; a ronda, em ${ronda.achados} de ${ronda.visitas}.`;
  const fecho = !lado ? `A diferença pode ser sorte: fica em ${pct(atual)}.`
    : proposta === atual ? `Já está no limite: fica em ${pct(atual)}.`
      : `A surpresa acha ${lado > 0 ? 'mais' : 'menos'}: passar de ${pct(atual)} para ${pct(proposta)} dos endereços.`;
  return { ...base, proposta, conta: `${numeros} ${fecho}` };
}

function contaOrdem(atual, proposta, acumulado, comparadas) {
  const linhas = atual.map(o => {
    const { casos, boas } = acumulado[o];
    return casos < MINIMO_CASOS ? `${NOMES[o]}: poucos casos (${casos} de ${MINIMO_CASOS}). Fica no lugar.`
      : `${NOMES[o]}: ${boas} de ${casos} ideias passaram no teste e continuaram boas.`;
  });
  const muda = proposta.some((o, i) => o !== atual[i]);
  linhas.push(muda ? `Procurar nesta ordem: ${proposta.map(o => NOMES[o]).join(', ')}.`
    : comparadas < 2 ? 'Poucos casos para comparar: a ordem não muda.' : 'A ordem não muda.');
  return { muda, linhas };
}

async function analisar(db, trimestre) {
  const p = periodo(trimestre);
  const lista = await aprovadas(db), hoje = vigente(lista);
  const dados = await lerVizinhos(db);
  const { tri, acumulado, acompanhadas } = contar(dados, p);
  const o = novaOrdem(hoje.ordem, acumulado);
  const fila = contaOrdem(hoje.ordem, o.proposta, acumulado, o.comparadas);
  const vaga = novaVaga(lista, hoje.vaga, dados.visitas, p.fim);
  return {
    trimestre: p.trimestre, atual: p.atual, inicio: p.inicio, fim: p.fim, sem_testes: dados.sem_testes,
    origens: hoje.ordem.map(k => ({
      origem: k, nome: NOMES[k], ...tri[k], acumulado: acumulado[k],
      poucos_casos: acumulado[k].casos < MINIMO_CASOS, faltam: Math.max(0, MINIMO_CASOS - acumulado[k].casos),
    })),
    acompanhadas,
    ordem: { atual: hoje.ordem, proposta: o.proposta, muda: fila.muda, conta: fila.linhas },
    vaga,
  };
}

// ---------- revisões ----------
const publica = r => {
  const o = json(r.ordem), c = json(r.conta) || {};
  return {
    id: r.id, trimestre: r.trimestre, conta: Array.isArray(c.linhas) ? c.linhas : [],
    ordem: ordemValida(o) ? o : null, vaga: vagaValida(r.vaga) ? r.vaga : null,
    criada_em: r.criada_em, dia: diaDe(r.criada_em), por: r.por, decisao: r.decisao, decidida_em: r.decidida_em, decidida_por: r.decidida_por,
  };
};

async function relatorio(db, { trimestre } = {}) {
  const a = await analisar(db, trimestre);
  const linhas = await db.all('SELECT * FROM ciclo_revisoes ORDER BY criada_em DESC, id LIMIT 8');
  const pendente = await db.get('SELECT * FROM ciclo_revisoes WHERE decisao IS NULL');
  return { ...a, pendente: pendente ? publica(pendente) : null, revisoes: linhas.filter(r => r.decisao).map(publica) };
}

const texto = (v, max) => typeof v === 'string' && v.trim() !== '' && v.length <= max;

// Do pedido entram só o trimestre e o código do envio: ordem, tamanho e conta saem sempre do código.
async function propor(db, { client_id, trimestre, por } = {}) {
  if (!texto(client_id, 80) || !texto(por, 80)) throw new HttpError(400, 'Pedido incompleto. Recarregue a tela.');
  const { trimestre: tri } = periodo(trimestre);
  const repetido = async t => {
    const r = await t.get('SELECT * FROM ciclo_revisoes WHERE client_id = ?', [client_id]);
    if (r && r.trimestre !== tri) throw new HttpError(409, 'Este pedido já foi usado com outra escolha. Recarregue a tela.');
    return r ? { ...publica(r), repetido: true } : null;
  };
  const ja = await repetido(db);
  if (ja) return ja;
  const a = await analisar(db, tri);
  const conta = JSON.stringify({ linhas: [...a.ordem.conta, a.vaga.conta], origens: a.origens, vaga: a.vaga });
  const ocupado = () => new HttpError(409, 'Já há uma proposta esperando resposta. Aprove ou recuse antes.');
  try {
    return await db.tx(async t => {
      const antes = await repetido(t);
      if (antes) return antes;
      if (await t.get('SELECT id FROM ciclo_revisoes WHERE decisao IS NULL')) throw ocupado();
      const id = crypto.randomUUID();
      await t.run('INSERT INTO ciclo_revisoes(id,client_id,trimestre,conta,ordem,vaga,criada_em,por) VALUES(?,?,?,?,?,?,?,?)',
        [id, client_id, tri, conta, JSON.stringify(a.ordem.proposta), a.vaga.proposta, U.agoraISO(), por]);
      return publica(await t.get('SELECT * FROM ciclo_revisoes WHERE id = ?', [id]));
    });
  } catch (e) {
    if (e.code !== '23505') throw e;                                    // dois pedidos ao mesmo tempo
    const antes = await repetido(db);
    if (antes) return antes;
    throw ocupado();
  }
}

async function decidir(db, { id, aprovar, por } = {}) {
  if (!texto(id, 80) || !texto(por, 80) || typeof aprovar !== 'boolean') throw new HttpError(400, 'Pedido incompleto. Recarregue a tela.');
  const decisao = aprovar ? 'aprovada' : 'recusada';
  return db.tx(async t => {
    const r = await t.get('SELECT * FROM ciclo_revisoes WHERE id = ? FOR UPDATE', [id]);
    if (!r) throw new HttpError(404, 'Proposta não encontrada.');
    if (r.decisao) {
      if (r.decisao !== decisao) throw new HttpError(409, 'Esta proposta já foi respondida.');
      return { ...publica(r), repetido: true };
    }
    if (aprovar && !(vagaValida(r.vaga) && ordemValida(json(r.ordem)))) throw new HttpError(409, 'Esta proposta está fora do permitido. Recuse e peça outra.');
    await t.run('UPDATE ciclo_revisoes SET decisao = ?, decidida_em = ?, decidida_por = ? WHERE id = ? AND decisao IS NULL', [decisao, U.agoraISO(), por, id]);
    return publica(await t.get('SELECT * FROM ciclo_revisoes WHERE id = ?', [id]));
  });
}

// ---------- desenvolvimento ----------
// Qual frente da Oficina atacar primeiro: a com mais defeito novo na última rodada. Só sugestão, para quem desenvolve:
// o app da loja não mostra (o gerente não tem o que fazer com isso, e a instalação pode nem levar docs/).
function testePrimeiro(pasta = path.join(__dirname, '..', '..', 'docs', 'oficina')) {
  let rodada;
  try { rodada = JSON.parse(fs.readFileSync(path.join(pasta, 'placar.json'), 'utf8')).rodadas.at(-1); } catch { return null; }
  if (!rodada || !Array.isArray(rodada.novos)) return null;
  const conta = new Map();
  for (const d of rodada.novos) if (typeof d?.frente === 'string') conta.set(d.frente, (conta.get(d.frente) || 0) + 1);
  const [primeira, segunda] = [...conta].sort((a, b) => b[1] - a[1]);
  const empate = segunda && segunda[1] === primeira[1];
  return { rodada: rodada.rodada, frente: primeira && !empate ? primeira[0] : null, defeitos: Object.fromEntries(conta) };
}

const corpo = c => (c.body && typeof c.body === 'object' && !Array.isArray(c.body) ? c.body : {});
const ROTAS = [
  ['GET', /^\/api\/ciclo\/meta$/, { admin: true }, c => relatorio(c.db, { trimestre: c.q.get('trimestre') })],
  ['POST', /^\/api\/ciclo\/meta\/propor$/, { admin: true }, c => propor(c.db, { client_id: corpo(c).client_id, trimestre: corpo(c).trimestre, por: c.operador })],
  ['POST', /^\/api\/ciclo\/meta\/decidir$/, { admin: true }, c => decidir(c.db, { id: corpo(c).id, aprovar: corpo(c).aprovar, por: c.operador })],
];

module.exports = { SCHEMA, ROTAS, ORIGENS, NOMES, MINIMO_CASOS, VAGA, diferenca, ordem, tamanhoVaga, relatorio, propor, decidir, testePrimeiro };
