'use strict';
// V-73 Recibo do Salvo (SF-035): o que os eventos registram sobre cada lote movimentado no mês. Só lê.
// Lote = produto + número do lote + validade (mudar de endereço não cria outro; correção de lote ou validade continua o mesmo).
// Cada unidade entra em um grupo só, na ordem:
//   nao_da           saída de lote cuja história começa por planilha importada (ou já começa saindo), ou baixa importada
//   venda_vencido    Venda ou Liquidação registrada depois da validade
//   venda_aviso      Venda ou Liquidação com etiqueta registrada antes (não prova que a etiqueta vendeu)
//   venda_sem_aviso  Venda ou Liquidação sem etiqueta antes
//   perda_aviso      RMA ou Retirada Preventiva com etiqueta antes
//   perda_sem_aviso  o mesmo, sem etiqueta antes
//   avaria           Avaria, com ou sem etiqueta: quebra não é falha de aviso de validade
//   outra            Furto, Doação, Outro
//   contagem         contagem ou ajuste baixou o saldo no mês e não voltou: não diz para onde foi
//   na_loja          saldo no fim do mês
// "Aviso" é só a etiqueta (evento ETIQUETA): o app não grava quando alguém viu a lista de alertas.
// Lançamento desfeito não entra.
const U = require('../util');
const { HttpError } = U;
const PERDAS = ['RMA', 'Retirada Preventiva'];

const GRUPOS = ['perda_sem_aviso', 'perda_aviso', 'venda_aviso', 'venda_sem_aviso', 'venda_vencido', 'avaria', 'outra', 'contagem', 'nao_da', 'na_loja'];

// meia-noite da loja em UTC (duas voltas acertam dia de mudança de horário)
function inicioDoDia(iso) {
  const alvo = Date.parse(iso + 'T00:00:00Z');
  let t = alvo;
  for (let i = 0; i < 2; i++) t += alvo - U.relogioLoja(t).getTime();
  return new Date(t).toISOString();
}
const proximoMes = mes => { const [a, m] = mes.split('-').map(Number); return m === 12 ? `${a + 1}-01` : `${a}-${String(m + 1).padStart(2, '0')}`; };

// Preço cadastrado naquele momento; null quando não há registro que prove.
function precoEm(produto, hist, ts) {
  let antes = null;
  for (const h of hist) {
    if (h.em <= ts) antes = h;
    else if (!antes) return h.preco_antes;
  }
  if (antes) {
    // preço atual diferente do último registrado: mudou sem histórico (planilha), então não se sabe desde quando
    return antes === hist[hist.length - 1] && produto && produto.preco !== antes.preco_depois ? null : antes.preco_depois;
  }
  return produto?.preco_em && U.hojeISO(new Date(produto.preco_em)) <= U.hojeISO(new Date(ts)) ? produto.preco : null;
}

function periodo(mes) {
  const atual = U.hojeISO().slice(0, 7);
  if (mes === undefined || mes === null) mes = atual;
  if (typeof mes !== 'string' || !/^\d{4}-(0[1-9]|1[0-2])$/.test(mes)) throw new HttpError(400, 'Escolha um mês válido.');
  if (mes > atual) throw new HttpError(400, 'Esse mês ainda não começou.');
  return { mes, atual, ini: inicioDoDia(mes + '-01'), fim: inicioDoDia(proximoMes(mes) + '-01') };
}

const chave = (ean, lote, validade) => [ean, lote, validade].join('\u0001');

// Eventos até o fim do mês, juntados por lote. Com ean, só os daquele produto (correção não muda o produto).
async function historia(db, fim, ean) {
  const so = ean === undefined ? '' : ' AND ean = ?', args = ean === undefined ? [] : [ean];
  const [evs, lotes] = await Promise.all([
    db.all(`SELECT id, ts, tipo, lote_id, ean, lote, validade, endereco, delta, operador, motivo, obs, grupo, historico
      FROM eventos WHERE desfeito = 0 AND ts < ?${so} ORDER BY ts, id`, [fim, ...args]),
    db.all(`SELECT id, ean, lote, validade FROM lotes WHERE 1 = 1${so}`, args),
  ]);
  const porId = new Map(lotes.map(l => [Number(l.id), l]));

  // lotes ligados por correção de identidade viram um só
  const pai = new Map();
  const raiz = k => { while (pai.has(k)) { const p = pai.get(k); if (pai.has(p)) pai.set(k, pai.get(p)); k = p; } return k; };
  const une = (a, b) => { const x = raiz(a), y = raiz(b); if (x !== y) pai.set(x, y); };
  const confirmadas = new Map();
  for (const e of evs) {
    const l = e.lote_id === null ? null : porId.get(Number(e.lote_id));
    e.id_lote = l || e;
    e.chave = chave(e.id_lote.ean, e.id_lote.lote, e.id_lote.validade);
    const m = e.tipo === 'AJUSTE' && /^Corrigido para o lote (.+) \((\d{4}-\d{2}-\d{2})\)$/.exec(e.motivo || '');
    if (m) une(e.chave, chave(e.id_lote.ean, m[1], m[2]));
    if (e.tipo === 'AJUSTE' && /^Validade confirmada/.test(e.motivo || '')) {
      if (confirmadas.has(e.grupo)) une(e.chave, confirmadas.get(e.grupo)); else confirmadas.set(e.grupo, e.chave);
    }
  }
  const porLote = new Map();
  for (const e of evs) { const k = raiz(e.chave); (porLote.get(k) || porLote.set(k, []).get(k)).push(e); }
  return { porLote, raiz };
}

async function trilha(db, { ean, lote, validade, mes } = {}) {
  const { fim } = periodo(mes);
  if (typeof ean !== 'string' || !/^\d{1,20}$/.test(ean) || typeof lote !== 'string' || lote.length > 200 ||
      typeof validade !== 'string' || (validade !== '' && U.parseData(validade) !== validade)) throw new HttpError(400, 'Lote inválido.');
  const { porLote, raiz } = await historia(db, fim, ean);
  const lista = porLote.get(raiz(chave(ean, lote, validade)));
  if (!lista) throw new HttpError(404, 'Lote não encontrado neste mês.');
  return { trilha: lista.filter(e => e.tipo !== 'TRANSF_ENTRADA').map(e => ({
    dia: U.hojeISO(new Date(e.ts)), tipo: e.tipo, qtd: e.delta, motivo: e.motivo || undefined, por: e.operador || undefined,
    endereco: e.tipo === 'TRANSF_SAIDA' ? e.endereco : undefined })) };
}

async function recibo(db, { mes } = {}) {
  const p = periodo(mes);
  mes = p.mes;
  const { atual, ini, fim } = p;
  const [{ porLote }, produtos, precos] = await Promise.all([
    historia(db, fim),
    db.all('SELECT ean, nome, preco, preco_em FROM produtos'),
    db.all('SELECT ean, preco_antes, preco_depois, em FROM precos_historico ORDER BY id'),
  ]);
  const prod = new Map(produtos.map(p => [p.ean, p]));
  const hist = new Map();
  for (const h of precos) (hist.get(h.ean) || hist.set(h.ean, []).get(h.ean)).push(h);

  const grupos = Object.fromEntries(GRUPOS.map(g => [g, { id: g, unidades: 0, valor: 0, sem_preco_un: 0, lotes: [] }]));
  const doMes = [];
  for (const lista of porLote.values()) {
    if (lista[lista.length - 1].ts < ini) continue;                    // sem movimento no mês
    const primeiro = lista.find(e => e.delta !== 0);
    const incerto = lista[0].tipo === 'IMPORT' || !!lista[0].historico || (primeiro && primeiro.delta < 0);
    // identificação: a mais recente (depois de uma correção, é o lote certo)
    const ultimo = [...lista].reverse().find(e => e.delta > 0) || lista[lista.length - 1];
    const { ean, lote, validade } = ultimo.id_lote;
    const produto = prod.get(ean);
    const meus = new Map();                                            // grupo → { unidades, valor, sem_preco_un }
    const soma = (g, q, ts) => {
      const x = meus.get(g) || meus.set(g, { unidades: 0, valor: 0, sem_preco_un: 0 }).get(g);
      const preco = precoEm(produto, hist.get(ean) || [], ts);
      x.unidades += q;
      if (preco === null || preco === undefined) x.sem_preco_un += q; else x.valor += q * preco;
    };
    let saldo = 0, aviso = false, faltas = [];
    for (const e of lista) {
      if (e.lote_id !== null) saldo += e.delta;                        // linhas antigas sem lote nunca fizeram parte do estoque
      if (e.tipo === 'ETIQUETA') aviso = true;
      if (e.ts < ini) continue;
      if (e.tipo === 'BAIXA' && e.delta < 0) {
        const venda = e.motivo === 'Venda' || e.motivo === 'Liquidação';
        soma(incerto || e.historico ? 'nao_da'
          : venda ? (U.hojeISO(new Date(e.ts)) > e.validade ? 'venda_vencido' : aviso ? 'venda_aviso' : 'venda_sem_aviso')
            : PERDAS.includes(e.motivo) ? (aviso ? 'perda_aviso' : 'perda_sem_aviso') : e.motivo === 'Avaria' ? 'avaria' : 'outra', -e.delta, e.ts);
      } else if ((e.tipo === 'CONTAGEM' || e.tipo === 'AJUSTE') && e.delta < 0) faltas.push({ q: -e.delta, ts: e.ts });
      // o que reaparece numa contagem (ou na correção de lote pela conferência) anula a falta
      else if (e.delta > 0 && (e.tipo === 'CONTAGEM' || e.tipo === 'AJUSTE' || (e.tipo === 'RECEBIMENTO' && String(e.obs || '').startsWith('Conferência #')))) {
        let volta = e.delta;
        while (volta && faltas.length) {
          const f = faltas[faltas.length - 1], q = Math.min(f.q, volta);
          f.q -= q; volta -= q;
          if (!f.q) faltas.pop();
        }
      }
    }
    for (const f of faltas) soma(incerto ? 'nao_da' : 'contagem', f.q, f.ts);
    if (saldo > 0) soma('na_loja', saldo, lista[lista.length - 1].ts);
    if (!meus.size) continue;
    const i = doMes.length;
    doMes.push({ ean, nome: produto?.nome || ean, lote, validade });
    for (const [g, x] of meus) {
      const G = grupos[g];
      G.unidades += x.unidades; G.valor += x.valor; G.sem_preco_un += x.sem_preco_un;
      G.lotes.push({ i, ...x, valor: +x.valor.toFixed(2) });
    }
  }
  const lista = GRUPOS.map(g => grupos[g]);
  for (const g of lista) {
    g.valor = +g.valor.toFixed(2);
    g.lotes.sort((a, b) => doMes[a.i].nome.localeCompare(doMes[b.i].nome, 'pt-BR') || String(doMes[a.i].validade || '').localeCompare(String(doMes[b.i].validade || '')));
  }
  const total = lista.reduce((s, g) => s + g.unidades, 0);
  return { mes, mes_atual: atual, parcial: mes === atual,
    total: { unidades: total, saidas: total - grupos.na_loja.unidades, na_loja: grupos.na_loja.unidades, lotes: doMes.length },
    grupos: lista, lotes: doMes };
}

const ROTAS = [
  ['GET', /^\/api\/ciclo\/recibo$/, { admin: true }, c => recibo(c.db, { mes: c.q.get('mes') })],
  ['GET', /^\/api\/ciclo\/recibo\/trilha$/, { admin: true }, c => trilha(c.db, Object.fromEntries(['ean', 'lote', 'validade', 'mes'].map(k => [k, c.q.get(k)])))],
];

module.exports = { SCHEMA: [], ROTAS, GRUPOS, recibo, trilha };
