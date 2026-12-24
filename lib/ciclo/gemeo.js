'use strict';
// V-75 Gêmeo da Loja (SF-035): refaz o estoque de um dia passado a partir dos movimentos e compara duas rondas sobre ele.
// Só lê. O que o histórico não permite saber é dito em `limites`, nunca completado por chute.
const U = require('../util');
const { HttpError } = U;

const SCHEMA = [];
const MINIMO = 30;                                    // achados conhecidos antes de comparar qualquer coisa
const AVISO = 'O gêmeo só conhece o que alguém viu; elimina ideia ruim, não aprova ideia boa.';
const ORDEM_LADO = { F: 0, A: 1, C: 2, B: 3 };       // igual a lib/service.js (o teste compara com S.ronda)

const diaDe = ts => U.hojeISO(new Date(ts));
const somaDias = (dia, n) => new Date(Date.parse(dia + 'T12:00:00Z') + n * 864e5).toISOString().slice(0, 10);
const menor = (a, b) => (!a ? b || null : !b ? a : a < b ? a : b);
const efetiva = l => (l.alerta && l.alerta < l.validade ? l.alerta : l.validade);
const ehPlano = e => String(e.grupo || '').startsWith('plano-');

async function carregar(db) {
  const ler = async t => {
    if (t !== db) await t.run('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');   // saldos e histórico da mesma foto
    return {
      eventos: await t.all('SELECT id,ts,tipo,lote_id,ean,lote,validade,endereco,delta,qtd_antes,qtd_depois,motivo,grupo,desfeito,historico,recebido_em,estornado_em,aviso FROM eventos ORDER BY id'),
      lotes: await t.all('SELECT id,ean,lote,validade,endereco,qtd,acao,validade_alerta,validade_confirmar FROM lotes'),
      produtos: await t.all('SELECT ean,nome,preco,marca,categoria FROM produtos'),
      precos: await t.all('SELECT ean,preco_antes,em FROM precos_historico ORDER BY id'),
      config: await t.all("SELECT chave FROM config WHERE chave IN ('migracao_ab_11_18','migracao_vendidos')"),
    };
  };
  const bruto = db.tx ? await db.tx(ler) : await ler(db);
  const S = require('../service');
  return preparar(bruto, await S.getFaixas(db));
}

function preparar({ eventos, lotes, produtos, precos, config }, faixas) {
  const linha = [];                                   // cada lançamento entra na sua hora; o desfeito sai na hora do estorno
  const planos = new Map(), temEtiqueta = new Set(), confirmadas = new Map(), soma = new Map();
  // eventos.aviso = [antes, depois] de { alerta, confirmar, acao }: é o registro do que aconteceu. Lançamento antigo não tem.
  const inicial = new Map();                          // lote → avisos antes do primeiro registro
  let semEstorno = 0, importacao = null, cargaSemDia = false, primeiro = null, desde = Infinity;
  for (const e of eventos) {
    if (e.historico && e.lote_id === null) continue;  // histórico da planilha antiga: nunca mexeu no saldo
    if (e.desfeito && !e.estornado_em) { semEstorno++; continue; }
    const av = e.aviso ? JSON.parse(e.aviso) : null;
    if (av) { desde = Math.min(desde, e.id); if (!inicial.has(e.lote_id)) inicial.set(e.lote_id, av[0]); }
    const dia = diaDe(e.ts);
    linha.push({ quando: e.ts, dia, e, av, sinal: 1 });
    if (e.desfeito) linha.push({ quando: e.estornado_em, dia: diaDe(e.estornado_em), e, av, sinal: -1 });
    else soma.set(e.lote_id, (soma.get(e.lote_id) || 0) + e.delta);
    if (ehPlano(e)) (planos.get(e.grupo) || planos.set(e.grupo, []).get(e.grupo)).push(e);
    if (e.tipo === 'ETIQUETA') temEtiqueta.add(e.lote_id);
    if (!e.desfeito && e.tipo === 'AJUSTE' && /^Validade confirmada(?! \(veio)/.test(e.motivo || '')) confirmadas.set(e.lote_id, dia);
    // recebido_em é o dia em que a carga foi feita; carga antiga não gravava, e sobra a data que veio na planilha
    if (e.tipo === 'IMPORT') { const x = diaDe(e.recebido_em || e.ts); if (!importacao || x > importacao) importacao = x; if (!e.recebido_em) cargaSemDia = true; }
    if (!primeiro || dia < primeiro) primeiro = dia;
  }
  linha.sort((a, b) => (a.quando < b.quando ? -1 : a.quando > b.quando ? 1 : b.sinal - a.sinal || a.sinal * (a.e.id - b.e.id)));   // o desfazer anda do último para o primeiro

  const atuais = new Map(lotes.map(l => [l.id, l]));
  const fora = new Set();                             // lotes em que a soma do histórico não dá o saldo de hoje
  for (const l of lotes) if ((soma.get(l.id) || 0) !== l.qtd) fora.add(l.id);
  for (const [id, q] of soma) if (!atuais.has(id) && q !== 0) fora.add(id);

  const mudancas = new Map();                         // ean → mudanças de preço em ordem
  for (const p of precos) (mudancas.get(p.ean) || mudancas.set(p.ean, []).get(p.ean)).push({ dia: diaDe(p.em), antes: p.preco_antes });

  return {
    eventos, linha, planos, temEtiqueta, confirmadas, inicial, desde, atuais, fora, mudancas, faixas,
    produtos: new Map(produtos.map(p => [p.ean, p])), config: new Set(config.map(c => c.chave)),
    semEstorno, importacao, cargaSemDia, inicio: importacao || primeiro,
  };
}

// "A confirmar" e etiqueta quando a fita não os viu (lançamento antigo, carga da planilha): vale o que o lote tem hoje.
const confirmarDe = (d, l) => l.confirmar ?? (d.atuais.get(l.id)?.validade_confirmar ? 1 : 0);
const acaoDe = (d, l) => (l.sabeAcao || d.temEtiqueta.has(l.id) ? l.acao : l.acao || d.atuais.get(l.id)?.acao || null);

// Passa a fita. `avancar(dia)` aplica tudo até o fim daquele dia; só anda para a frente.
// A ida usa o registro do lançamento; só é refeito por regra o que não tem registro: lançamento antigo, layout, "não achei" ao lado e desfazer.
function fita(d) {
  const S = require('../service');
  const lotes = new Map(), porEndereco = new Map(), contagens = new Map(), mistura = new Map(), antesDoPlano = new Map(), negativos = new Set();
  const faltas = new Map(), levar = new Map();        // contagens para menos ainda valendo; aviso que o desfazer leva de volta à origem
  const trouxe = new Set();                           // lançamentos fora do layout em que chegaram unidades de outro lote
  let i = 0;
  const novo = id => {
    const a = d.inicial.get(id), sabeAcao = !!a && !d.temEtiqueta.has(id);
    return { id, qtd: 0, alerta: null, confirmar: a ? a.confirmar : null, acao: sabeAcao ? a.acao : null, sabeAcao, etiquetas: [], coladas: [], em: null, registro: 0, registros: [], confirmou: 0, vivos: new Set() };
  };
  const lote = id => lotes.get(id) || lotes.set(id, novo(id)).get(id);
  const poe = (l, a) => Object.assign(l, { alerta: a.alerta, confirmar: a.confirmar, acao: a.acao, sabeAcao: true });

  // o layout não grava os avisos no lançamento: aviso e etiqueta acompanham o produto (mesma regra de lib/planograma.js)
  function abrePlano(grupo) {
    const evs = d.planos.get(grupo), antes = new Map(), depois = new Map(), origem = new Map();
    const chave = e => [e.ean, e.lote, e.validade].join('|');
    const junta = (o, a, qtd) => ({ qtd: o.qtd + qtd, acao: S.juntaEtiqueta(o.acao, o.qtd, a.acao), alerta: menor(o.alerta, a.alerta),
      confirmar: Math.max(o.confirmar, a.confirmar), lida: o.lida || !a.confirmar, sabe: o.sabe || a.sabe });
    const nada = { qtd: 0, acao: null, alerta: null, confirmar: 0, lida: false, sabe: false };
    for (const e of evs) {
      const l = lote(e.lote_id);
      antes.set(l.id, { alerta: l.alerta, confirmar: l.confirmar, acao: l.acao, sabeAcao: l.sabeAcao });
      if (e.delta < 0) origem.set(chave(e), junta(origem.get(chave(e)) || nada, { alerta: l.alerta, confirmar: confirmarDe(d, l), acao: acaoDe(d, l), sabe: l.confirmar !== null }, -e.delta));
    }
    for (const e of evs) {
      const l = lote(e.lote_id);
      if (e.delta < 0) { depois.set(l.id, e.qtd_depois ? antes.get(l.id) : { alerta: null, confirmar: 0, acao: null, sabeAcao: true }); continue; }
      const o = origem.get(chave(e)) || nada;
      const r = e.qtd_antes ? junta(o, { alerta: l.alerta, confirmar: confirmarDe(d, l), acao: acaoDe(d, l), sabe: l.confirmar !== null }, e.qtd_antes) : o;
      if (e.qtd_antes) r.acao = S.juntaEtiqueta(acaoDe(d, l), e.qtd_antes, o.acao);
      depois.set(l.id, { alerta: r.confirmar && r.lida ? menor(r.alerta, e.validade) : r.alerta, confirmar: r.sabe || r.confirmar ? r.confirmar : null, acao: r.acao, sabeAcao: true });
    }
    const plano = { evs, antes, depois, surgiram: null };
    antesDoPlano.set(grupo, plano);
    return plano;
  }

  // volta do layout (mesma regra de estornar): o que mudou depois de aplicar fica; quem recebe as unidades de volta não perde aviso
  function estornaPlano(plano, e) {
    const produto = x => [x.ean, x.lote, x.validade].join('|');
    if (!plano.surgiram) {
      plano.surgiram = new Map();
      for (const x of plano.evs) {
        if (x.delta <= 0) continue;
        const l = lote(x.lote_id), r = plano.depois.get(l.id), s = plano.surgiram.get(produto(x)) || { alerta: null, confirmar: 0 };
        if (l.alerta !== r.alerta) s.alerta = menor(s.alerta, l.alerta);
        if ((l.confirmar || 0) > (r.confirmar || 0)) s.confirmar = 1;
        plano.surgiram.set(produto(x), s);
      }
    }
    const l = lote(e.lote_id), a = plano.antes.get(l.id), r = plano.depois.get(l.id), recebe = e.delta < 0;
    const ultimo = Math.max(...plano.evs.map(x => x.id));
    const igual = l.acao === r.acao && l.alerta === r.alerta && ![...l.vivos].some(id => id > ultimo && trouxe.has(id));
    if (!igual && !recebe) return;
    const mesmoConfirmar = igual && l.confirmar === r.confirmar;
    let { acao, alerta, confirmar } = { acao: igual ? a.acao : l.acao, alerta: igual ? a.alerta : l.alerta, confirmar: mesmoConfirmar ? a.confirmar : l.confirmar };
    if (recebe) {
      const s = plano.surgiram.get(produto(e)), c = Math.max(confirmar || 0, s?.confirmar || 0, igual ? 0 : a.confirmar || 0);
      alerta = menor(menor(alerta, a.alerta), s?.alerta);
      if (c) confirmar = c;
    }
    Object.assign(l, { acao, alerta, confirmar, sabeAcao: igual ? a.sabeAcao : l.sabeAcao });
  }

  // o desfazer também não grava evento: mesma regra de lib/service.js, a partir do que os registros guardaram
  function desfaz(l, e, av) {
    const [antes, depois] = av || [];
    if (e.tipo === 'ETIQUETA') {
      l.etiquetas = l.etiquetas.filter(x => x.id !== e.id);
      const colada = l.coladas.find(x => x.id === e.id);
      if (colada) colada.desfeita = true;
      if (l.acao === e.motivo && !l.etiquetas.some(x => x.id > e.id && x.motivo === e.motivo)) {
        l.acao = antes ? antes.acao : l.etiquetas.at(-1)?.motivo || null;
        if (antes) for (const x of l.coladas.filter(c => c.id < e.id).sort((a, b) => b.id - a.id)) {
          if (x.motivo !== l.acao) continue;
          if (!x.desfeita) break;
          if (!x.antes) { l.acao = l.etiquetas.filter(y => y.id < x.id).sort((a, b) => b.id - a.id)[0]?.motivo || null; break; }
          l.acao = x.antes.acao;
        }
      }
    } else if (antes && e.delta > 0) {
      const depoisDele = ids => ids && [...ids].some(id => id > e.id);
      if (l.em === e.ts && l.alerta === depois.alerta && confirmarDe(d, l) === depois.confirmar && acaoDe(d, l) === depois.acao &&
        !depoisDele(l.vivos) && !depoisDele(faltas.get(e.ean + '|' + e.endereco))) poe(l, antes);
      else if (e.tipo === 'TRANSF_ENTRADA') levar.set(e.grupo, { alerta: l.alerta !== depois.alerta ? l.alerta : null, confirmar: confirmarDe(d, l) > depois.confirmar ? 1 : 0 });
    } else if (!antes && e.tipo === 'TRANSF_ENTRADA') {
      levar.set(e.grupo, { alerta: l.alerta, confirmar: confirmarDe(d, l) });
    } else if (e.delta < 0) {
      l.alerta = menor(l.alerta, antes?.alerta);
      if (antes?.confirmar && l.confirmou < e.id) l.confirmar = 1;
      for (const z of l.registros) {
        if (z.id <= e.id) continue;
        if (z.zerou) l.alerta = menor(l.alerta, z.antes.alerta);
        if (!z.antes.confirmar && z.depois.confirmar) l.alerta = menor(l.alerta, e.validade);
      }
    }
    const x = e.tipo === 'TRANSF_SAIDA' && levar.get(e.grupo);
    if (x) { l.alerta = menor(l.alerta, x.alerta); if (x.confirmar) l.confirmar = 1; }
    if (l.qtd === 0) l.alerta = null;
  }

  function conta(e, sinal) {
    if (e.tipo !== 'CONTAGEM' && e.tipo !== 'IMPORT') return;
    const lista = porEndereco.get(e.endereco) || porEndereco.set(e.endereco, []).get(e.endereco);
    if (sinal > 0) lista.push(e.ts); else { const k = lista.lastIndexOf(e.ts); if (k >= 0) lista.splice(k, 1); }
    if (!lista.length) contagens.delete(e.endereco);
    else contagens.set(e.endereco, sinal > 0 ? (contagens.get(e.endereco) > e.ts ? contagens.get(e.endereco) : e.ts) : lista.reduce((a, b) => (a > b ? a : b)));
  }

  function aplica({ e, av, sinal }) {
    const l = lote(e.lote_id), plano = ehPlano(e) ? antesDoPlano.get(e.grupo) || abrePlano(e.grupo) : null;
    const falta = e.tipo === 'CONTAGEM' && !plano && e.qtd_depois < e.qtd_antes, onde = e.ean + '|' + e.endereco;
    conta(e, sinal);
    if (sinal < 0) {
      l.qtd -= e.delta;
      l.vivos.delete(e.id);
      faltas.get(onde)?.delete(e.id);
      if (plano) estornaPlano(plano, e); else desfaz(l, e, av);
      l.em = e.estornado_em;
      return;
    }
    const v = efetiva({ alerta: av ? av[0].alerta : l.alerta, validade: e.validade });
    Object.assign(l, { ean: e.ean, lote: e.lote, validade: e.validade, endereco: e.endereco, em: e.ts });
    l.qtd += e.delta;
    l.vivos.add(e.id);
    if (falta) (faltas.get(onde) || faltas.set(onde, new Set()).get(onde)).add(e.id);
    const hoje = diaDe(e.recebido_em || e.ts);
    if (e.tipo === 'ETIQUETA') { l.acao = e.motivo; l.etiquetas.push({ id: e.id, motivo: e.motivo }); l.coladas.push({ id: e.id, motivo: e.motivo, antes: av?.[0] }); }
    if (e.tipo === 'MISTURA_SAIDA') mistura.set(e.grupo, v);
    if (!plano && e.delta > 0 && (e.tipo === 'MISTURA_ENTRADA' || e.tipo === 'TRANSF_ENTRADA' || /^Validade confirmada \(veio/.test(e.motivo || ''))) trouxe.add(e.id);
    if (plano) poe(l, plano.depois.get(l.id)), l.sabeAcao = plano.depois.get(l.id).sabeAcao;
    else if (av) {
      l.registros.push({ id: e.id, antes: av[0], depois: av[1], zerou: e.qtd_depois === 0 });
      // lançamento sem rede entra na fita antes do que já o tinha visto: vale o registro gravado por último
      if (e.id > l.registro) { poe(l, av[1]); l.registro = e.id; }
    } else {
      if (l.qtd === 0) l.alerta = null;
      if (e.tipo === 'MISTURA_ENTRADA') { const o = mistura.get(e.grupo); if (o && o >= hoje && o < efetiva(l)) l.alerta = o; }
    }
    // a confirmação muda o lote fora do lançamento; no histórico antigo ela apagava o aviso inteiro
    if (e.tipo === 'AJUSTE' && /^Validade confirmada(?! \(veio)/.test(e.motivo || '')) {
      if (l.confirmar !== null || e.id > d.desde) l.confirmar = 0;
      if (e.motivo === 'Validade confirmada') l.confirmou = Math.max(l.confirmou, e.id);
      if (e.motivo === 'Validade confirmada' && !av && !(e.id > d.desde && l.alerta < e.validade)) l.alerta = null;
    }
    // "não achei" espalha o aviso aos outros lotes do endereço (a contagem só por produto não)
    if (falta && (e.qtd_depois === 0 || e.motivo === 'Validade: não achei') && !/^Contagem por EAN/.test(e.motivo || '') && v >= hoje) {
      for (const o of lotes.values()) {
        if (o.id === l.id || o.qtd <= 0 || o.ean !== l.ean || o.endereco !== l.endereco) continue;
        if (confirmarDe(d, o) ? menor(o.alerta, v) !== o.alerta : v < efetiva(o)) o.alerta = v;
      }
    }
  }

  return {
    lotes, contagens, negativos,
    avancar(dia) {
      // o desfeito e o lançamento atrasado podem cair fora da ordem dos dias; a linha já vem em ordem de hora
      while (i < d.linha.length && d.linha[i].dia <= dia) {
        const x = d.linha[i++];
        aplica(x);
        if (lotes.get(x.e.lote_id).qtd < 0) negativos.add(x.e.lote_id);
      }
    },
  };
}

// O estoque da fita com os campos que a loja usa (mesma conta de lib/service.js), na ordem de lotesAtivos.
function foto(d, f, dia, hoje) {
  const S = require('../service');
  const linhas = [];
  for (const l of f.lotes.values()) {
    if (l.qtd <= 0 || d.fora.has(l.id)) continue;
    const p = d.produtos.get(l.ean), atual = d.atuais.get(l.id);
    const mud = d.mudancas.get(l.ean)?.find(m => m.dia > dia);
    linhas.push({
      id: l.id, ean: l.ean, lote: l.lote, validade: l.validade, endereco: l.endereco, qtd: l.qtd,
      acao: acaoDe(d, l),
      validade_alerta: l.alerta, validade_confirmar: l.confirmar ?? (atual?.validade_confirmar || d.confirmadas.get(l.id) > dia ? 1 : 0),
      nome: p?.nome ?? null, preco: mud ? mud.antes : p?.preco ?? null, marca: p?.marca ?? null, categoria: p?.categoria ?? null,
    });
  }
  linhas.sort((a, b) => (a.validade < b.validade ? -1 : a.validade > b.validade ? 1 : a.id - b.id));
  return { hoje, lotes: linhas.map(r => S.enrich(r, d.faixas, hoje)), contagens: f.contagens };
}

function limites(d, data) {
  const L = [], hoje = U.hojeISO(), passado = data < hoje;
  if (d.importacao) L.push(`Houve carga de planilha${d.cargaSemDia ? ' e ela não grava o dia em que foi feita' : ''}: antes de ${U.brData(d.importacao)} não dá para refazer. Se foi “substituir”, o histórico anterior foi apagado.`);
  if (d.fora.size) L.push(`${d.fora.size} lote(s) não fecham com o histórico e ficaram de fora.`);
  // conferência com a tabela de hoje: o que a fita não consegue repetir é avisado
  const f = fita(d); f.avancar('9999-12-31');
  let avisos = 0, etiquetas = 0;
  for (const [id, a] of d.atuais) {
    const l = f.lotes.get(id);
    if (!a.qtd || d.fora.has(id) || !l) continue;
    if ((l.alerta || null) !== (a.validade_alerta || null) || confirmarDe(d, l) !== (a.validade_confirmar ? 1 : 0)) avisos++;
    if ((l.sabeAcao || d.temEtiqueta.has(id)) && (l.acao || null) !== (a.acao || null)) etiquetas++;
  }
  if (avisos) L.push(`Em ${avisos} lote(s) o aviso de validade misturada não dá para refazer.`);
  if (etiquetas) L.push(`Em ${etiquetas} lote(s) a etiqueta de desconto não dá para refazer.`);
  if (f.negativos.size) L.push(`${f.negativos.size} lote(s) passam por saldo negativo na ordem dos horários (lançamento feito sem rede): confira.`);
  if (d.semEstorno) L.push(`${d.semEstorno} lançamento(s) desfeito(s) sem a hora do estorno ficaram de fora.`);
  if (!passado) return L;
  const tarde = d.eventos.filter(e => e.tipo !== 'IMPORT' && e.recebido_em && Date.parse(e.recebido_em) - Date.parse(e.ts) > 36e5).length;
  const desfeitos = d.eventos.filter(e => e.desfeito && e.estornado_em).length;
  if (tarde) L.push(`${tarde} lançamento(s) chegaram depois (sem rede) e contam na hora do aparelho.`);
  if (desfeitos) L.push(`${desfeitos} lançamento(s) desfeito(s) contam só até a hora em que foram desfeitos.`);
  if (d.planos.size) L.push('O layout da loja mudou pelo app: os lotes aparecem no endereço que tinham, mas o desenho e os nomes das gôndolas são os de hoje.');
  if (d.config.has('migracao_ab_11_18')) L.push('Os lados A e B das gôndolas 11 a 18 foram trocados depois: o passado aparece já trocado.');
  if (d.config.has('migracao_vendidos')) L.push('Itens já vendidos ou descartados na planilha antiga saem na data que estava na planilha.');
  L.push('Código de barras juntado ou corrigido não deixa a data: o passado aparece já no código novo, e o aviso de validade de lotes juntados pode não ser o daquele dia.');
  const semRegistro = id => !d.inicial.has(id);
  if ([...d.confirmadas.keys()].some(semRegistro) || [...d.atuais.values()].some(l => l.validade_confirmar && semRegistro(l.id))) {
    L.push('O histórico antigo não guarda quando uma validade foi marcada “a confirmar”: nesses lotes vale desde a entrada.');
  }
  L.push('Preço sem mudança registrada é o de hoje. Faixas de desconto, nome e categoria também são os de hoje.');
  return L;
}

function diaValido(data) {
  if (typeof data !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(data) || U.parseData(data) !== data) throw new HttpError(400, 'Escolha uma data válida.');
  if (data > U.hojeISO()) throw new HttpError(400, 'Essa data ainda não chegou.');
  return data;
}

// Estoque no fim do dia (fuso da loja). Sem histórico para aquele dia: reconstruivel=false e lotes=null.
async function reconstruir(db, { data } = {}) {
  diaValido(data);
  const d = await carregar(db);
  if (!d.inicio || data < d.inicio) {
    return { data, reconstruivel: false, motivo: d.inicio ? `Não há como saber o estoque antes de ${U.brData(d.inicio)}.` : 'Ainda não há nenhum movimento registrado.', lotes: null, limites: limites(d, data) };
  }
  const f = fita(d);
  f.avancar(data);
  return { data, reconstruivel: true, ...foto(d, f, data, data), limites: limites(d, data) };
}

// Cópia pura da conta de S.ronda(): devolve os endereços escolhidos, na ordem de caminhada.
function escolher({ hoje, lotes, contagens }, { n }) {
  const S = require('../service');
  const pm = S.precoMediano(lotes), por = new Map();
  for (const l of lotes) {
    if (!l.endereco) continue;
    let e = por.get(l.endereco);
    if (!e) {
      const ts = contagens.get(l.endereco) || null, p = U.parseEndereco(l.endereco);
      e = { endereco: l.endereco, gondola: p.gondola ?? +(l.endereco.match(/^(\d{1,2})/)?.[1] ?? 99), lado: p.lado || null, nivel: p.nivel ?? null, valido: p.valido,
        dias_sem: ts ? Math.max(0, U.diasAte(hoje, diaDe(ts))) : null, exposicao: 0 };
      por.set(l.endereco, e);
    }
    e.exposicao += S.exposicaoLote(l, pm);
  }
  const candidatos = [];
  for (const e of por.values()) {
    if (e.dias_sem === 0) continue;
    const mult = e.dias_sem === null ? 4 : 1 + Math.min(e.dias_sem, 90) / 30;
    const idade = (e.dias_sem === null ? 1 : Math.min(e.dias_sem, 120) / 120) * 10;
    candidatos.push({ ...e, score: +((e.exposicao * mult + idade) * (e.valido ? 1 : 2)).toFixed(2) });
  }
  return candidatos.sort((a, b) => b.score - a.score).slice(0, n)
    .sort((a, b) => a.gondola - b.gondola || (ORDEM_LADO[a.lado] ?? 9) - (ORDEM_LADO[b.lado] ?? 9) || (a.nivel ?? 0) - (b.nivel ?? 0) || a.endereco.localeCompare(b.endereco))
    .map(e => e.endereco);
}

// Achado conhecido: endereço e dia em que alguém contou quantidade diferente ou corrigiu a validade.
function achadosConhecidos(d) {
  const porDia = new Map();
  for (const e of d.eventos) {
    if (e.desfeito || e.historico || !e.endereco || ehPlano(e)) continue;
    const diferente = (e.tipo === 'CONTAGEM' || e.tipo === 'AJUSTE') && e.delta !== 0;
    if (!diferente && !(e.tipo === 'AJUSTE' && /^Validade confirmada/.test(e.motivo || ''))) continue;
    const dia = diaDe(e.ts);
    (porDia.get(dia) || porDia.set(dia, new Set()).get(dia)).add(e.endereco);
  }
  return porDia;
}

function config(c) {
  if (!c || typeof c !== 'object') throw new HttpError(400, 'Diga quantos endereços a ronda teria.');
  if (c.pesos !== undefined) return c;
  if (!Number.isInteger(c.n) || c.n < 5 || c.n > 60) throw new HttpError(400, 'A ronda precisa ter de 5 a 60 endereços.');
  return c;
}

// Dia a dia: a ronda do dia é escolhida com o estoque do fim da véspera e confrontada com o que se achou naquele dia.
async function comparar(db, { a, b, dias = 30, escolher: escolhe } = {}) {
  config(a); config(b);
  if (!escolhe && (a.pesos !== undefined || b.pesos !== undefined)) throw new HttpError(400, 'Ainda não dá para testar pesos diferentes.');
  if (!Number.isInteger(dias) || dias < 1 || dias > 90) throw new HttpError(400, 'Escolha um período de 1 a 90 dias.');
  const d = await carregar(db), f = fita(d), achados = achadosConhecidos(d);
  const hoje = U.hojeISO(), de = somaDias(hoje, 1 - dias);
  const lados = [a, b].map(c => ({ ...c, visitas: 0, achados: 0 }));
  let total = 0, simulados = 0;
  for (let dia = de; dia <= hoje; dia = somaDias(dia, 1)) {
    const vespera = somaDias(dia, -1);
    if (!d.inicio || vespera < d.inicio) continue;
    f.avancar(vespera);
    const estoque = foto(d, f, vespera, dia), vistos = achados.get(dia) || new Set();
    simulados++; total += vistos.size;
    for (const [k, c] of [a, b].entries()) {
      const escolhidos = (escolhe || escolher)(estoque, c);
      lados[k].visitas += escolhidos.length;
      for (const x of escolhidos) if (vistos.has(x.endereco ?? x)) lados[k].achados++;
    }
  }
  const [x, y] = lados, falta = Math.max(0, MINIMO - total);
  const rotulo = (c, outra) => (c.n ? `${c.n} endereços por dia` : outra);
  const frase = !simulados ? 'Ainda não dá para dizer: não há histórico para refazer esse período.'
    : falta ? `Ainda não dá para dizer: há ${total} achado(s) conhecido(s) no período e o mínimo é ${MINIMO}. Faltam ${falta}.`
      : `Com ${rotulo(y, 'a regra B')} a ronda teria passado por ${y.achados} dos ${total} achados conhecidos, em ${y.visitas} visitas. Com ${rotulo(x, 'a regra A')}, por ${x.achados}, em ${x.visitas} visitas.`;
  return {
    periodo: { de, ate: hoje, dias }, dias_simulados: simulados, dias_sem_historico: dias - simulados,
    achados: total, faltam: falta, suficiente: !falta && simulados > 0, a: x, b: y, frase, aviso: AVISO,
    limites: [
      'Só conta o que alguém viu e registrou. O que ninguém conferiu não aparece.',
      'Só conta quando a ronda testada passaria no mesmo dia em que o problema foi visto.',
      'As conferências usadas são as que a loja fez de verdade, não as que a ronda testada faria.',
      'Primeira contagem de um lote também aparece como quantidade diferente.',
      ...limites(d, de),
    ],
  };
}

const inteiroDaBusca = (q, nome, padrao, min, max, msg) => {
  const v = q.get(nome);
  if (v === null) return padrao;
  if (!/^\d{1,3}$/.test(v) || +v < min || +v > max) throw new HttpError(400, msg);
  return +v;
};

const ROTAS = [
  ['GET', /^\/api\/ciclo\/gemeo$/, { admin: true }, c => {
    const ronda = 'A ronda precisa ter de 5 a 60 endereços.';
    return comparar(c.db, {
      a: { n: inteiroDaBusca(c.q, 'n', 10, 5, 60, ronda) }, b: { n: inteiroDaBusca(c.q, 'com', 20, 5, 60, ronda) },
      dias: inteiroDaBusca(c.q, 'dias', 30, 1, 90, 'Escolha um período de 1 a 90 dias.'),
    });
  }],
];

module.exports = { SCHEMA, ROTAS, MINIMO, reconstruir, comparar, escolher };
