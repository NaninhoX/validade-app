'use strict';
// Planograma vivo: módulos que se reorganizam, com rascunho, publicação e lista de mudanças.
// Um plano guarda, por gôndola e lado, a lista ordenada de módulos; a posição na lista é o endereço (3-A-2).
// Cada item lembra de que endereço o produto veio ("de"): é o que diz para onde vai cada lote.
// Publicar só gera a lista para a equipe. Só "aplicar" mexe no estoque, numa transação, e pode ser estornado.
const crypto = require('node:crypto');
const S = require('./service');
const Personalizacao = require('./personalizacao');
const U = require('./util');

const { HttpError } = U;
const LADOS = ['A', 'B'];                 // pontas e áreas livres ficam fora do planograma
const LARGURA_PADRAO = 15;                // cm de uma frente quando o produto não tem largura cadastrada (estimativa)

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS planogramas (
    id BIGSERIAL PRIMARY KEY, status TEXT NOT NULL, versao INTEGER NOT NULL DEFAULT 1,
    doc TEXT NOT NULL, base TEXT NOT NULL, mudancas TEXT, assinatura TEXT, reversao TEXT, grupo TEXT,
    aplicacoes INTEGER NOT NULL DEFAULT 0, criado_em TEXT NOT NULL, criado_por TEXT,
    publicado_em TEXT, publicado_por TEXT, aplicado_em TEXT, aplicado_por TEXT)`,
  `CREATE TABLE IF NOT EXISTS planograma_feitos (plano_id BIGINT NOT NULL, chave TEXT NOT NULL, por TEXT, em TEXT NOT NULL, PRIMARY KEY (plano_id, chave))`,
  `CREATE TABLE IF NOT EXISTS planograma_larguras (ean TEXT PRIMARY KEY, cm DOUBLE PRECISION NOT NULL)`,
];

const sha = v => crypto.createHash('sha256').update(JSON.stringify(v)).digest('hex');
const par = (de, ean) => de + '|' + ean;
const chaveLote = (ean, lote, validade, endereco) => JSON.stringify([ean, lote, validade, endereco]);

function cada(doc, fn) {
  for (const [g, lados] of Object.entries(doc.gondolas)) {
    for (const [lado, mods] of Object.entries(lados)) mods.forEach((m, i) => fn(m, `${g}-${lado}-${i + 1}`, g, lado, i));
  }
}

// ---------- larguras ----------
async function larguras(db) {
  const r = await db.get("SELECT valor FROM config WHERE chave='planograma_largura'");
  const lista = await db.all('SELECT ean, cm FROM planograma_larguras');
  return { padrao: r ? Number(JSON.parse(r.valor)) : LARGURA_PADRAO, produtos: Object.fromEntries(lista.map(l => [l.ean, Number(l.cm)])) };
}

function medida(v, min, max, nome) {
  const n = Number(v);
  if (!Number.isFinite(n) || n < min || n > max) throw new HttpError(400, `${nome}: use de ${min} a ${max} cm`);
  return Math.round(n * 10) / 10;
}

async function salvarLargura(db, d) {
  if (d.padrao !== undefined) {
    await db.run("INSERT INTO config(chave,valor) VALUES('planograma_largura', ?) ON CONFLICT(chave) DO UPDATE SET valor=excluded.valor", [JSON.stringify(medida(d.padrao, 2, 100, 'largura padrão'))]);
  } else {
    const p = await S.getProduto(db, d.ean);
    if (!p) throw new HttpError(404, 'produto não encontrado');
    if (d.cm === null || d.cm === '') await db.run('DELETE FROM planograma_larguras WHERE ean=?', [p.ean]);   // volta para a estimada
    else await db.run('INSERT INTO planograma_larguras(ean,cm) VALUES(?,?) ON CONFLICT(ean) DO UPDATE SET cm=excluded.cm', [p.ean, medida(d.cm, 1, 150, 'largura do produto')]);
  }
  return larguras(db);
}

// ---------- primeiro rascunho: o estoque atual ----------
async function faces(db) {
  const lotes = await db.all("SELECT ean, endereco, qtd FROM lotes WHERE qtd>0 ORDER BY endereco, ean, id");
  const porEnd = new Map();
  const nivel = new Map();           // gôndola -> maior módulo com estoque
  const usadas = new Set();
  for (const l of lotes) {
    const p = U.parseEndereco(l.endereco);
    if (!p.valido || p.tipo !== 'face') continue;
    if (!porEnd.has(l.endereco)) porEnd.set(l.endereco, new Map());
    const m = porEnd.get(l.endereco);
    m.set(l.ean, (m.get(l.ean) || 0) + l.qtd);
    nivel.set(p.gondola, Math.max(nivel.get(p.gondola) || 0, p.nivel));
    usadas.add(`${p.gondola}-${p.lado}`);
  }
  return { porEnd, nivel, usadas };
}

async function montar(db) {
  const preferencias = await Personalizacao.ler(db);
  const [cfg, dim, larg, { porEnd, nivel, usadas }] = await Promise.all([S.getGondolasCfg(db), S.getDimensoes(db), larguras(db), faces(db)]);
  // o que o gerente já arrumou em prateleiras no último plano aplicado é reaproveitado, endereço por endereço
  const ant = await db.get("SELECT doc FROM planogramas WHERE status='aplicado' ORDER BY id DESC LIMIT 1");
  const antes = ant ? JSON.parse(ant.doc).gondolas : {};
  const areas = new Set((await S.enderecamento(db, cfg)).areas);
  const ids = [...new Set([...nivel.keys(), ...Object.keys(cfg).map(Number)])].filter(g => !areas.has(g)).sort((a, b) => a - b);
  const gondolas = {};
  let item = 0;
  for (const g of ids) {
    const c = cfg[g] || {};
    const n = Math.max(c.modulos || 5, nivel.get(g) || 0);
    const largura = (c.dim && c.dim.modulo_c) || dim.modulo_c;
    const lados = LADOS.filter(l => (c.lados || 'AB').includes(l) || usadas.has(`${g}-${l}`));
    gondolas[g] = {};
    for (const lado of lados) {
      let tamanho = c.porLado?.[lado] || n;
      for (let k = tamanho + 1; k <= n; k++) if (porEnd.has(`${g}-${lado}-${k}`)) tamanho = k;
      gondolas[g][lado] = Array.from({ length: tamanho }, (_, i) => {
        const end = `${g}-${lado}-${i + 1}`;
        const velho = antes[g] && antes[g][lado] && antes[g][lado][i];
        const mod = { id: `m${g}${lado}${i + 1}`, nome: (c.nomes && c.nomes[`${lado}-${i + 1}`]) || '', largura: velho ? velho.largura : largura, origem: end, absorveu: [],
          prateleiras: velho ? velho.prateleiras.map(p => ({ altura: p.altura, itens: [] })) : Personalizacao.modelo(preferencias, g) };
        const usado = p => p.itens.reduce((s, it) => s + it.frentes * (larg.produtos[it.ean] || larg.padrao), 0);
        for (const [ean, qtd] of porEnd.get(end) || []) {
          let onde = null, frentes = Math.min(4, Math.max(1, Math.ceil(qtd / 6)));
          if (velho) velho.prateleiras.forEach((p, k) => { const it = p.itens.find(x => x.ean === ean); if (it && onde === null) { onde = k; frentes = it.frentes; } });
          const alvo = onde !== null ? mod.prateleiras[onde] : mod.prateleiras.reduce((a, b) => (usado(b) < usado(a) ? b : a));
          alvo.itens.push({ id: 'i' + (++item), ean, frentes, de: end });
        }
        return mod;
      });
    }
  }
  return { gondolas };
}

// ---------- validação do que vem da tela ----------
const paresDe = doc => { const s = new Set(); cada(doc, m => m.prateleiras.forEach(p => p.itens.forEach(it => s.add(par(it.de, it.ean))))); return s; };
const origensDe = doc => { const s = []; cada(doc, m => { if (m.origem) s.push(m.origem); s.push(...m.absorveu); }); return s; };

function validar(doc, base) {
  const ruim = msg => { throw new HttpError(400, msg); };
  const objeto = v => v && typeof v === 'object' && !Array.isArray(v);
  if (!objeto(doc) || !objeto(doc.gondolas)) ruim('plano inválido');
  const paresBase = paresDe(base), origensBase = new Set(origensDe(base));
  const vistos = new Set(), itensVistos = new Set(), origens = new Set(), gondolas = {};
  let total = 0;
  const idOk = (v, set, nome) => { if (typeof v !== 'string' || !/^[\w-]{1,40}$/.test(v) || set.has(v)) ruim(`${nome} sem identidade ou repetido`); set.add(v); return v; };
  const origem = v => { if (!origensBase.has(v) || origens.has(v)) ruim(`origem de módulo inválida: ${String(v).slice(0, 20)}`); origens.add(v); return v; };
  for (const [g, lados] of Object.entries(doc.gondolas)) {
    if (!base.gondolas[g] || !objeto(lados)) ruim(`gôndola ${String(g).slice(0, 10)} não faz parte do plano`);
    gondolas[g] = {};
    for (const [lado, mods] of Object.entries(lados)) {
      if (!base.gondolas[g][lado] || !Array.isArray(mods)) ruim(`gôndola ${g}: lado ${String(lado).slice(0, 5)} não existe`);
      if (mods.length > U.NIVEIS_MAX) ruim(`gôndola ${g}, lado ${lado}: no máximo ${U.NIVEIS_MAX} módulos`);
      gondolas[g][lado] = mods.map(m => {
        if (!objeto(m) || !Array.isArray(m.prateleiras) || !m.prateleiras.length || m.prateleiras.length > 10) ruim('módulo precisa ter de 1 a 10 prateleiras');
        if (++total > 400) ruim('módulos demais');
        return {
          id: idOk(m.id, vistos, 'módulo'), nome: String(m.nome || '').trim().slice(0, 40),
          largura: medida(m.largura, 20, 300, 'largura do módulo'),
          origem: m.origem === null || m.origem === undefined ? null : origem(m.origem),
          absorveu: (Array.isArray(m.absorveu) ? m.absorveu : []).map(origem),
          prateleiras: m.prateleiras.map(p => {
            if (!objeto(p) || !Array.isArray(p.itens) || p.itens.length > 60) ruim('prateleira inválida');
            return { altura: medida(p.altura, 10, 250, 'altura da prateleira'), itens: p.itens.map(it => {
              if (!objeto(it) || !paresBase.has(par(it.de, it.ean))) ruim('produto que não está no estoque de origem do plano');
              if (!Number.isInteger(it.frentes) || it.frentes < 1 || it.frentes > 50) ruim('frentes: use de 1 a 50');
              return { id: idOk(it.id, itensVistos, 'produto'), ean: it.ean, frentes: it.frentes, de: it.de };
            }) };
          }),
        };
      });
    }
    for (const lado of Object.keys(base.gondolas[g])) if (!gondolas[g][lado]) ruim(`gôndola ${g}: falta o lado ${lado}`);
  }
  if (Object.keys(gondolas).length !== Object.keys(base.gondolas).length) ruim('o plano precisa manter todas as gôndolas');
  const novo = { gondolas };
  if (paresDe(novo).size !== paresBase.size) ruim('nenhum produto pode sumir do plano: o estoque dele ficaria sem endereço');
  return novo;
}

// ---------- o que muda no estoque ----------
// Parte "total" proporcionalmente aos pesos, sem perder nem criar unidade (maiores restos).
function repartir(total, pesos) {
  const soma = pesos.reduce((a, b) => a + b, 0);
  const cotas = pesos.map(p => total * p / soma);
  const out = cotas.map(Math.floor);
  const ordem = cotas.map((c, i) => [c - out[i], i]).sort((a, b) => b[0] - a[0] || a[1] - b[1]);
  for (let k = 0, falta = total - out.reduce((a, b) => a + b, 0); k < falta; k++) out[ordem[k][1]]++;
  return out;
}

function destinos(doc) {
  const item = new Map(), modulo = new Map();
  cada(doc, (m, end) => {
    if (m.origem) modulo.set(m.origem, end);
    for (const o of m.absorveu) modulo.set(o, end);
    for (const p of m.prateleiras) for (const it of p.itens) {
      const k = par(it.de, it.ean);
      if (!item.has(k)) item.set(k, new Map());
      item.get(k).set(end, (item.get(k).get(end) || 0) + it.frentes);
    }
  });
  return { item, modulo };
}

// Calcula tudo a partir de uma foto só do estoque (nunca em sequência): assim troca cruzada e ciclo não se atropelam.
async function movimentos(db, doc, travar = false) {
  const lotes = await db.all(`SELECT * FROM lotes ORDER BY ean, lote, validade, endereco${travar ? ' FOR UPDATE' : ''}`);
  const { item, modulo } = destinos(doc);
  const porChave = new Map(lotes.map(l => [chaveLote(l.ean, l.lote, l.validade, l.endereco), l]));
  const finais = new Map();   // chave -> { ean, lote, validade, endereco, qtd, acao, alerta, confirmar }
  const soma = (l, endereco, qtd) => {
    const k = chaveLote(l.ean, l.lote, l.validade, endereco);
    let f = finais.get(k);
    if (!f) finais.set(k, f = { ean: l.ean, lote: l.lote, validade: l.validade, endereco, qtd: 0, acao: null, alerta: null, confirmar: 0 });
    if (!qtd) return;
    f.acao = S.juntaEtiqueta(f.acao, f.qtd, l.acao);                          // etiqueta e alertas acompanham o produto
    f.qtd += qtd;
    if (l.validade_alerta && (!f.alerta || l.validade_alerta < f.alerta)) f.alerta = l.validade_alerta;
    f.confirmar = Math.max(f.confirmar, l.validade_confirmar || 0);
    if (!l.validade_confirmar) f.lida = true;                                 // veio unidade com data já confirmada
  };
  const lista = [];
  for (const l of lotes) {
    if (l.qtd <= 0) continue;
    // produto que chegou depois do rascunho acompanha o módulo onde está
    const para = item.get(par(l.endereco, l.ean)) || new Map([[modulo.get(l.endereco) || l.endereco, 1]]);
    const ends = [...para.keys()].sort();
    const partes = repartir(l.qtd, ends.map(e => para.get(e)));
    soma(l, l.endereco, 0);                                                    // a origem entra na conta mesmo que zere
    ends.forEach((e, i) => {
      soma(l, e, partes[i]);
      if (partes[i] && e !== l.endereco) lista.push({ lote_id: Number(l.id), ean: l.ean, lote: l.lote, validade: l.validade, de: l.endereco, para: e, qtd: partes[i] });
    });
  }
  const mudam = [];
  for (const [k, f] of finais) {
    if (f.confirmar && f.lida) f.alerta = S.menorData(f.alerta, f.validade);    // a confirmação não pode apagar a data lida
    delete f.lida;
    const l = porChave.get(k) || null;
    const antes = l ? l.qtd : 0;
    if (!antes && !f.qtd) continue;
    const igual = l && antes === f.qtd && (l.acao || null) === f.acao && (l.validade_alerta || null) === f.alerta && (l.validade_confirmar || 0) === f.confirmar;
    if (!igual) mudam.push({ k, linha: l, antes, final: f });
  }
  return { lista, mudam, lotes: new Set(lista.map(m => m.lote_id)).size, unidades: lista.reduce((s, m) => s + m.qtd, 0),
    assinatura: sha([lista, mudam.map(m => [m.k, m.antes, m.final])]) };
}

// ---------- lista de mudanças para a equipe ----------
async function mudancasDe(db, doc, base, mov) {
  const nomes = new Map((await db.all('SELECT ean, nome FROM produtos')).map(p => [p.ean, p.nome || p.ean]));
  const nome = ean => nomes.get(ean) || ean;
  const soma = (ean, de, para) => mov.lista.filter(m => m.ean === ean && m.de === de && m.para === para).reduce((s, m) => s + m.qtd, 0);
  const antes = new Map(), onde = new Map(), modBase = new Map();
  cada(base, (m, end) => { modBase.set(m.id, { m, end }); m.prateleiras.forEach((p, k) => p.itens.forEach(it => antes.set(par(it.de, it.ean), { prateleira: k + 1, frentes: it.frentes, modulo: m.id }))); });
  cada(doc, (m, end) => m.prateleiras.forEach((p, k) => p.itens.forEach(it => {
    const ch = par(it.de, it.ean);
    if (!onde.has(ch)) onde.set(ch, []);
    onde.get(ch).push({ mod: m, end, prateleira: k + 1, frentes: it.frentes });
  })));

  const montarNovo = [], mover = [], produtos = [], arrumar = [], retirar = [];
  const atuais = new Set();
  cada(doc, (m, end) => {
    atuais.add(m.id);
    if (!m.origem) { montarNovo.push({ chave: `novo:${m.id}:${end}`, tipo: 'novo', para: end, modulo: m.id, texto: `Montar um módulo novo de ${m.largura} cm em ${end}` }); return; }
    if (m.origem === end) return;
    const leva = [];
    for (const p of m.prateleiras) for (const it of p.itens) if (it.de === m.origem) leva.push({ ean: it.ean, nome: nome(it.ean), qtd: soma(it.ean, it.de, end) });
    mover.push({ chave: `mod:${m.id}:${m.origem}:${end}`, tipo: 'modulo', de: m.origem, para: end, modulo: m.id, produtos: leva, texto: `Levar o módulo ${m.origem} para ${end}` });
  });
  for (const [ch, lugares] of onde) {
    const [de, ean] = ch.split('|');
    const vistos = new Set();
    for (const l of lugares) {
      const a = antes.get(ch);
      if (l.mod.origem === de) {   // vai junto com o módulo: só prateleira ou frentes podem ter mudado
        if (a && (a.prateleira !== l.prateleira || a.frentes !== l.frentes)) {
          arrumar.push({ chave: `arr:${l.mod.id}:${ean}:${l.prateleira}:${l.frentes}`, tipo: 'arrumar', para: l.end, ean, nome: nome(ean), modulo: l.mod.id,
            texto: `Em ${l.end}, deixar na prateleira ${l.prateleira} com ${l.frentes} ${l.frentes > 1 ? 'frentes' : 'frente'}` });
        }
        continue;
      }
      if (vistos.has(l.end)) continue;
      vistos.add(l.end);
      // mesmo endereço e mesmo módulo de antes (ex.: origem juntada a outro): nada a levar
      if (l.end === de && a && a.modulo === l.mod.id) continue;
      produtos.push({ chave: `prod:${de}:${ean}:${l.end}:${l.mod.id}`, tipo: 'produto', de, para: l.end, ean, nome: nome(ean), qtd: soma(ean, de, l.end), modulo: l.mod.id,
        texto: `Passar de ${de} para ${l.end}, prateleira ${l.prateleira}` });
    }
  }
  for (const [id, { m, end }] of modBase) if (!atuais.has(id)) retirar.push({ chave: `ret:${id}`, tipo: 'retirar', de: end, texto: `Desmontar o módulo que sobrou de ${m.origem || end}` });
  const ordem = (a, b) => (a.de || a.para).localeCompare(b.de || b.para, 'pt-BR', { numeric: true }) || (a.nome || '').localeCompare(b.nome || '');
  return [...montarNovo.sort(ordem), ...mover.sort(ordem), ...produtos.sort(ordem), ...arrumar.sort(ordem), ...retirar.sort(ordem)];
}

// ---------- leitura ----------
async function linha(db, id, travar = false) {
  const n = Number(id);
  const r = Number.isSafeInteger(n) ? await db.get(`SELECT * FROM planogramas WHERE id=?${travar ? ' FOR UPDATE' : ''}`, [n]) : null;
  if (!r) throw new HttpError(404, 'plano não encontrado');
  return r;
}

async function publico(db, p, admin) {
  const feitos = await db.all('SELECT chave, por, em FROM planograma_feitos WHERE plano_id=?', [p.id]);
  return { id: Number(p.id), status: p.status, versao: p.versao, doc: JSON.parse(p.doc), mudancas: p.mudancas ? JSON.parse(p.mudancas) : [],
    feitos: Object.fromEntries(feitos.map(f => [f.chave, { por: f.por, em: f.em }])), publicado_em: p.publicado_em, publicado_por: p.publicado_por,
    aplicado_em: p.aplicado_em, aplicado_por: p.aplicado_por, ...(admin ? { base: JSON.parse(p.base) } : {}) };
}

// admin vê o plano em aberto (inclusive rascunho); a equipe só o que foi publicado ou aplicado
async function atual(db, admin) {
  const filtro = admin ? "status <> 'descartado'" : "status IN ('publicado','aplicado')";
  const p = await db.get(`SELECT * FROM planogramas WHERE ${filtro} ORDER BY id DESC LIMIT 1`);
  const [larg, cfg, lotes] = await Promise.all([larguras(db), S.getGondolasCfg(db), S.lotesAtivos(db)]);
  const produtos = {}, estoque = {};
  for (const l of lotes) {
    produtos[l.ean] = { nome: l.nome || l.ean, marca: l.marca || '' };
    const k = par(l.endereco, l.ean);
    const e = estoque[k] || (estoque[k] = { qtd: 0, dias: null, status: '', cor: '' });
    e.qtd += l.qtd;
    if (e.dias === null || l.dias < e.dias) Object.assign(e, { dias: l.dias, status: l.status, cor: l.cor });
  }
  const plano = p ? await publico(db, p, admin) : null;
  if (plano) {   // produto sem estoque no momento continua com nome na tela
    for (const k of paresDe(plano.doc)) {
      const ean = k.split('|')[1];
      if (!produtos[ean]) { const x = await S.getProduto(db, ean); produtos[ean] = { nome: (x && x.nome) || ean, marca: (x && x.marca) || '' }; }
    }
  }
  return { plano, produtos, estoque, larguras: larg, gondolas: Object.fromEntries(Object.entries(cfg).map(([g, c]) => [g, { nome: c.nome || '' }])), admin: !!admin };
}

// ---------- fluxo ----------
async function criar(db, quem) {
  return db.tx(async t => {
    await t.run('LOCK TABLE planogramas IN EXCLUSIVE MODE');   // dois cliques não criam dois planos
    const aberto = await t.get("SELECT * FROM planogramas WHERE status IN ('rascunho','publicado') ORDER BY id DESC LIMIT 1");
    if (aberto) return publico(t, aberto, true);
    const doc = await montar(t);
    if (!Object.keys(doc.gondolas).length) throw new HttpError(409, 'Ainda não há gôndolas com estoque. Lance produtos com endereço (ex.: 3-A-2) ou configure as gôndolas.');
    const texto = JSON.stringify(doc);
    const r = await t.get("INSERT INTO planogramas(status,doc,base,criado_em,criado_por) VALUES('rascunho',?,?,?,?) RETURNING *", [texto, texto, U.agoraISO(), quem || null]);
    return publico(t, r, true);
  });
}

function exigeVersao(p, versao) {
  if (Number(versao) !== p.versao) throw new HttpError(409, 'O plano mudou em outra tela. Recarregue antes de continuar.', { versao: p.versao });
}
const exigeStatus = (p, ...ok) => { if (!ok.includes(p.status)) throw new HttpError(409, `Não dá para fazer isso: o plano está ${p.status}.`); };


async function salvar(db, id, d) {
  return db.tx(async t => {
    await S.travaLeitura(t);
    const p = await linha(t, id, true);
    exigeStatus(p, 'rascunho');
    exigeVersao(p, d && d.versao);
    const doc = validar(d.doc, JSON.parse(p.base));
    await t.run('UPDATE planogramas SET doc=?, versao=versao+1 WHERE id=?', [JSON.stringify(doc), p.id]);
    return { id: Number(p.id), versao: p.versao + 1 };
  });
}

async function publicar(db, id, d, quem) {
  return db.tx(async t => {
    await S.travaLeitura(t);
    const p = await linha(t, id, true);
    exigeStatus(p, 'rascunho');
    exigeVersao(p, d && d.versao);
    const doc = JSON.parse(p.doc), mov = await movimentos(t, doc);
    const mudancas = await mudancasDe(t, doc, JSON.parse(p.base), mov);
    if (!mudancas.length) throw new HttpError(409, 'O plano está igual à loja: não há nada para publicar.');
    await t.run("UPDATE planogramas SET status='publicado', versao=versao+1, mudancas=?, assinatura=?, publicado_em=?, publicado_por=? WHERE id=?",
      [JSON.stringify(mudancas), mov.assinatura, U.agoraISO(), quem || null, p.id]);
    return publico(t, await linha(t, p.id), true);
  });
}

async function trocarStatus(db, id, de, para) {
  return db.tx(async t => {
    await S.travaLeitura(t);
    const p = await linha(t, id, true);
    if (p.status === para) return publico(t, p, true);
    exigeStatus(p, ...de);
    await t.run('UPDATE planogramas SET status=?, versao=versao+1 WHERE id=?', [para, p.id]);
    return publico(t, await linha(t, p.id), true);
  });
}
const reabrir = (db, id) => trocarStatus(db, id, ['publicado'], 'rascunho');
const descartar = (db, id) => trocarStatus(db, id, ['rascunho', 'publicado'], 'descartado');

// o que o "aplicar" vai fazer agora; a assinatura é o que a confirmação devolve
async function previa(db, id) {
  const p = await linha(db, id);
  exigeStatus(p, 'publicado');
  const mov = await movimentos(db, JSON.parse(p.doc));
  return { lotes: mov.lotes, unidades: mov.unidades, mudou: mov.assinatura !== p.assinatura, assinatura: sha([Number(p.id), p.aplicacoes, mov.assinatura]) };
}

// lados, quantidade e nomes dos módulos passam a ser os do plano; devolve o antes e o depois de cada gôndola que mudou
async function atualizarGondolas(t, doc) {
  const cfg = await S.getGondolasCfg(t);
  const antes = JSON.stringify(cfg);
  for (const [g, lados] of Object.entries(doc.gondolas)) {
    const c = cfg[g] || { tipo: 'gondola', lados: 'AB' };
    const n = Math.max(...Object.values(lados).map(m => m.length)) || c.modulos || 5;
    const nomes = {};
    for (const [lado, mods] of Object.entries(lados)) if ((c.lados || 'AB').includes(lado)) mods.forEach((m, i) => { if (m.nome) nomes[`${lado}-${i + 1}`] = m.nome; });
    const ordenado = o => JSON.stringify(Object.entries(o || {}).sort());
    const porLado = Object.fromEntries(Object.entries(lados).map(([l,ms]) => [l,ms.length || n]));
    const assimetrico = Object.values(porLado).some(q => q !== n);
    if (n === (c.modulos || 5) && ordenado(nomes) === ordenado(c.nomes) &&
        Object.entries(porLado).every(([l,q]) => q === (c.porLado?.[l] || n))) continue;
    cfg[g] = { ...c, modulos: n, nomes, porLado: assimetrico ? porLado : undefined };
  }
  if (JSON.stringify(cfg) === antes) return {};
  await S.setGondolasCfg(t, cfg);
  const velho = JSON.parse(antes), novo = await S.getGondolasCfg(t);
  return Object.fromEntries(Object.keys(novo).filter(g => JSON.stringify(velho[g]) !== JSON.stringify(novo[g])).map(g => [g, { antes: velho[g] || null, depois: novo[g] }]));
}

// no estorno só volta a gôndola que o plano mudou e que continua como ele deixou; o que foi configurado depois fica
async function voltarGondolas(t, rev, doc) {
  const cfg = await S.getGondolasCfg(t);
  const era = JSON.stringify(cfg);
  if (rev.gondolas_mudadas) {
    for (const [g, m] of Object.entries(rev.gondolas_mudadas)) {
      if (JSON.stringify(cfg[g]) !== JSON.stringify(m.depois)) continue;
      if (m.antes) cfg[g] = m.antes; else delete cfg[g];
    }
  } else if (rev.gondolas) {   // legado: conferir se os módulos e nomes ainda são os deixados pelo plano
    for (const g of Object.keys(doc.gondolas)) {
      const a = rev.gondolas[g];
      const c = cfg[g], lados = doc.gondolas[g];
      if (!c || !a) continue;
      const nomes = {};
      for (const [lado, mods] of Object.entries(lados)) {
        if ((c.lados || 'AB').includes(lado)) mods.forEach((m, i) => { if (m.nome) nomes[lado + '-' + (i + 1)] = m.nome; });
      }
      const ordem = o => JSON.stringify(Object.entries(o || {}).sort());
      if (c.modulos !== Math.max(...Object.values(lados).map(m => m.length)) || ordem(nomes) !== ordem(c.nomes)) continue;
      cfg[g] = { ...c, modulos: a.modulos, nomes: a.nomes };
    }
  }
  if (JSON.stringify(cfg) !== era) await S.setGondolasCfg(t, cfg);
}

// Gravação em bloco: uma ida ao banco por lote não cabe no limite de 30 s do site. Fatias pelo limite de parâmetros.
const fatias = lista => Array.from({ length: Math.ceil(lista.length / 200) }, (_, i) => lista.slice(i * 200, (i + 1) * 200));
const vezes = (lista, tupla) => lista.map(() => tupla).join(',');

// Trava as conferências de Validade abertas antes dos lotes (mesma ordem de quem bipa, para não haver deadlock).
const travaConferencias = t => t.all("SELECT id FROM conferencias WHERE tipo='VALIDADE' AND fechada_em IS NULL ORDER BY id FOR UPDATE");

// Mover lotes no meio de uma conferência faria o relançamento de um item devolver o saldo ao endereço antigo (estoque em dobro).
async function semConferenciaAberta(t, enderecos) {
  const ends = [...new Set(enderecos)].filter(Boolean);
  if (!ends.length) return;
  const c = await t.get(`SELECT c.id FROM conferencias c JOIN conferencia_itens i ON i.conferencia_id = c.id
    WHERE c.tipo='VALIDADE' AND c.fechada_em IS NULL AND i.endereco IN (${ends.map(() => '?').join(',')}) ORDER BY c.id LIMIT 1`, ends);
  if (c) throw new HttpError(409, `A conferência de validade #${c.id} está aberta com produtos nesses endereços. Finalize ou apague a conferência antes de mexer no layout.`);
}

// Também serializa planos quando não há conferências abertas. A trava de tabela
// vale até o fim da transação. Ordem única antes de conferir qual plano é o último.
async function travaPlano(t) {
  await travaConferencias(t);
  await S.travaEstoque(t);
}

async function aplicar(db, id, d, quem) {
  return S.txRepete(db, async t => {
    await travaPlano(t);
    const p = await linha(t, id, true);
    const assinatura = String((d && d.assinatura) || '');
    if (p.status === 'aplicado') {
      const rev = JSON.parse(p.reversao);
      if (assinatura === rev.assinatura) return { ok: true, duplicado: true, grupo: p.grupo, lotes: rev.lotes };
    }
    exigeStatus(p, 'publicado');
    const doc = JSON.parse(p.doc);
    const mov = await movimentos(t, doc, true);
    const token = sha([Number(p.id), p.aplicacoes, mov.assinatura]);
    if (assinatura !== token) {
      const mudou = mov.assinatura !== p.assinatura;
      throw new HttpError(409, mudou ? 'O estoque mudou depois da publicação. Confira os números e confirme de novo.' : 'Confirme quantos lotes vão mudar de endereço.',
        { lotes: mov.lotes, unidades: mov.unidades, assinatura: token, mudou });
    }
    await semConferenciaAberta(t, [...mov.mudam.map(m => m.final.endereco), ...mov.lista.flatMap(m => [m.de, m.para])]);
    const mudancas = await mudancasDe(t, doc, JSON.parse(p.base), mov);
    const grupo = `plano-${p.id}-${p.aplicacoes + 1}`, ts = U.agoraISO(), obs = `Planograma ${p.id}`;
    const novos = mov.mudam.filter(m => !m.linha), criados = new Map();
    const chave = ({ final: f }) => [f.ean, f.lote, f.validade, f.endereco];
    for (const parte of fatias(novos)) {
      await t.run(`INSERT INTO lotes(ean,lote,validade,endereco,qtd,atualizado_em) VALUES ${vezes(parte, '(?,?,?,?,0,?)')} ON CONFLICT (ean,lote,validade,endereco) DO NOTHING`,
        parte.flatMap(m => [...chave(m), ts]));
    }
    for (const parte of fatias(novos)) {
      for (const l of await t.all(`SELECT * FROM lotes WHERE (ean,lote,validade,endereco) IN (${vezes(parte, '(?,?,?,?)')}) ORDER BY id FOR UPDATE`, parte.flatMap(chave))) {
        if (l.qtd !== 0) throw new HttpError(409, 'O estoque mudou agora. Confira os números e confirme de novo.');
        criados.set(chaveLote(l.ean, l.lote, l.validade, l.endereco), l);
      }
    }
    const linhas = [], saldos = [], eventos = [];
    for (const { k, linha: existente, antes, final: f } of mov.mudam) {
      const l = existente || criados.get(k);
      saldos.push([l.id, f.qtd, f.acao, f.alerta, f.confirmar]);
      linhas.push({ id: Number(l.id), antes: { acao: l.acao || null, alerta: l.validade_alerta || null, confirmar: l.validade_confirmar || 0 }, depois: { acao: f.acao, alerta: f.alerta, confirmar: f.confirmar } });
      const delta = f.qtd - antes;
      if (!delta) continue;
      // o par origem → destino, como na transferência do coletor
      const outros = [...new Set(mov.lista.filter(m => m.ean === f.ean && m.lote === f.lote && m.validade === f.validade && (delta < 0 ? m.de : m.para) === f.endereco)
        .map(m => (delta < 0 ? m.para : m.de)))].join(', ');
      eventos.push([ts, delta < 0 ? 'TRANSF_SAIDA' : 'TRANSF_ENTRADA', l.id, f.ean, f.lote, f.validade, f.endereco, delta, antes, f.qtd, quem || 'LOCAL',
        outros || null, obs, `${grupo}:${sha([f.ean, f.lote, f.validade, f.endereco]).slice(0, 24)}`, grupo, ts]);
    }
    for (const parte of fatias(saldos)) {
      await t.run(`UPDATE lotes AS l SET qtd=v.qtd, acao=v.acao, validade_alerta=v.alerta, validade_confirmar=v.confirmar, atualizado_em=?
        FROM (VALUES ${vezes(parte, '(?::bigint,?::integer,?::text,?::text,?::integer)')}) AS v(id,qtd,acao,alerta,confirmar) WHERE l.id=v.id`, [ts, ...parte.flat()]);
    }
    for (const parte of fatias(eventos)) {
      await t.run(`INSERT INTO eventos(ts,tipo,lote_id,ean,lote,validade,endereco,delta,qtd_antes,qtd_depois,operador,motivo,obs,client_id,grupo,recebido_em)
        VALUES ${vezes(parte, '(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')}`, parte.flat());
    }
    const gondolas = await atualizarGondolas(t, doc);
    await S.setLayoutVersao(t, grupo, ts);
    await t.run("UPDATE planogramas SET status='aplicado', versao=versao+1, aplicacoes=aplicacoes+1, grupo=?, mudancas=?, reversao=?, aplicado_em=?, aplicado_por=? WHERE id=?",
      [grupo, JSON.stringify(mudancas), JSON.stringify({ assinatura, lotes: mov.lotes, linhas, gondolas_mudadas: gondolas }), ts, quem || null, p.id]);
    return { ok: true, grupo, lotes: mov.lotes };
  });
}

// devolve o estado anterior; o que entrou ou saiu depois continua valendo
async function estornar(db, id, quem) {
  return S.txRepete(db, async t => {
    await travaPlano(t);
    const p = await linha(t, id, true);
    if (p.status === 'publicado' && p.aplicacoes) return { ok: true, duplicado: true };
    exigeStatus(p, 'aplicado');
    const ultimo = await t.get("SELECT id FROM planogramas WHERE status='aplicado' ORDER BY aplicado_em DESC, id DESC LIMIT 1");
    if (Number(ultimo.id) !== Number(p.id)) throw new HttpError(409, 'Só o último layout aplicado pode ser estornado.');
    const rev = JSON.parse(p.reversao);
    const evs = await t.all('SELECT * FROM eventos WHERE grupo=? AND desfeito=0 ORDER BY id DESC FOR UPDATE', [p.grupo]);
    await semConferenciaAberta(t, evs.map(e => e.endereco));
    const ts = U.agoraISO();
    const lotes = new Map();
    const ids = [...new Set([...evs.map(e => Number(e.lote_id)), ...rev.linhas.map(r => r.id)])].sort((a, b) => a - b);
    for (const parte of fatias(ids)) {
      for (const l of await t.all(`SELECT * FROM lotes WHERE id IN (${vezes(parte, '?')}) ORDER BY id FOR UPDATE`, parte)) lotes.set(Number(l.id), l);
    }
    const saldos = new Map();   // tudo é conferido antes de gravar; lote com dois eventos acumula o saldo
    for (const e of evs) {
      const l = lotes.get(Number(e.lote_id));
      if (l && (l.validade !== e.validade || l.endereco !== e.endereco))
        throw new HttpError(409, `Não dá para estornar: a validade ou o endereço de um lote em ${e.endereco} mudou depois de aplicar (ex.: validade confirmada). Ajuste pelo coletor.`);
      if (!l || l.qtd - e.delta < 0)
        throw new HttpError(409, `Não dá para estornar: o saldo em ${e.endereco} mudou depois de aplicar (há ${l ? l.qtd : 0} un. e a mudança levou ${e.delta}). Ajuste pelo coletor.`);
      l.qtd -= e.delta;
      saldos.set(l.id, [l.id, l.qtd]);
    }
    for (const parte of fatias([...saldos.values()])) {
      await t.run(`UPDATE lotes AS l SET qtd=v.qtd, atualizado_em=? FROM (VALUES ${vezes(parte, '(?::bigint,?::integer)')}) AS v(id,qtd) WHERE l.id=v.id`, [ts, ...parte.flat()]);
    }
    for (const parte of fatias(evs)) {
      await t.run(`UPDATE eventos SET desfeito=1, estornado_por=?, estornado_em=? WHERE id IN (${vezes(parte, '?')})`, [quem || 'LOCAL', ts, ...parte.map(e => e.id)]);
    }
    const voltam = new Map();
    const devolvem = new Set(evs.filter(e => e.delta > 0).map(e => Number(e.lote_id)));
    const recebem = new Set(evs.filter(e => e.delta < 0).map(e => Number(e.lote_id)));
    const produto = l => chaveLote(l.ean, l.lote, l.validade, '');
    const surgiram = new Map();   // aviso que apareceu no destino depois de aplicar: volta junto com as unidades
    // unidades de outro lote que entraram depois trouxeram o próprio aviso: ele fica, mesmo com a data igual à que o plano trouxe
    const chegou = new Set(evs.length ? (await t.all(`SELECT DISTINCT lote_id FROM eventos WHERE id>? AND desfeito=0 AND delta>0
      AND (tipo IN ('MISTURA_ENTRADA','TRANSF_ENTRADA') OR motivo LIKE 'Validade confirmada (veio%')`, [evs[0].id])).map(e => Number(e.lote_id)) : []);
    for (const r of rev.linhas) {
      const l = lotes.get(r.id);
      if (!l || !devolvem.has(r.id)) continue;
      const x = surgiram.get(produto(l)) || { alerta: null, confirmar: 0 };
      if ((l.validade_alerta || null) !== r.depois.alerta) x.alerta = S.menorData(x.alerta, l.validade_alerta);
      if (l.validade_confirmar > r.depois.confirmar) x.confirmar = 1;
      surgiram.set(produto(l), x);
    }
    for (const r of rev.linhas) {   // etiqueta e alertas voltam, se ninguém mexeu neles depois
      const l = lotes.get(r.id);
      if (!l) continue;
      const igual = !chegou.has(r.id) && (l.acao || null) === r.depois.acao && (l.validade_alerta || null) === r.depois.alerta;
      if (!igual && !recebem.has(r.id)) continue;
      // Sem foto posterior (legado) ou com edição mais recente, manter a pendência atual.
      let acao = igual ? r.antes.acao : l.acao || null, alerta = igual ? r.antes.alerta : l.validade_alerta || null;
      let confirmar = igual && l.validade_confirmar === r.depois.confirmar ? r.antes.confirmar : l.validade_confirmar;
      if (recebem.has(r.id)) {   // quem recebe as unidades de volta nunca fica com menos aviso do que antes
        const x = surgiram.get(produto(l));
        alerta = S.menorData(S.menorData(alerta, r.antes.alerta), x?.alerta);
        confirmar = Math.max(confirmar, x?.confirmar || 0, igual ? 0 : r.antes.confirmar);
      }
      Object.assign(l, { acao, validade_alerta: alerta, validade_confirmar: confirmar });
      voltam.set(r.id, [r.id, acao, alerta, confirmar]);
    }
    for (const parte of fatias([...voltam.values()])) {
      await t.run(`UPDATE lotes AS l SET acao=v.acao, validade_alerta=v.alerta, validade_confirmar=v.confirmar
        FROM (VALUES ${vezes(parte, '(?::bigint,?::text,?::text,?::integer)')}) AS v(id,acao,alerta,confirmar) WHERE l.id=v.id`, parte.flat());
    }
    await voltarGondolas(t, rev, JSON.parse(p.doc));
    await S.setLayoutVersao(t, p.grupo + ':estorno', ts);
    await t.run("UPDATE planogramas SET status='publicado', versao=versao+1, grupo=NULL, reversao=NULL, aplicado_em=NULL, aplicado_por=NULL WHERE id=?", [p.id]);
    return { ok: true, desfeitos: evs.length };
  });
}

async function marcar(db, id, d, quem) {
  const p = await linha(db, id);
  exigeStatus(p, 'publicado', 'aplicado');
  const chave = String((d && d.chave) || '');
  if (!JSON.parse(p.mudancas || '[]').some(m => m.chave === chave)) throw new HttpError(404, 'Essa mudança não está mais na lista. Atualize a tela.');
  if (d.feito === false) await db.run('DELETE FROM planograma_feitos WHERE plano_id=? AND chave=?', [p.id, chave]);
  else await db.run('INSERT INTO planograma_feitos(plano_id,chave,por,em) VALUES(?,?,?,?) ON CONFLICT(plano_id,chave) DO NOTHING', [p.id, chave, quem || null, U.agoraISO()]);
  return { ok: true };
}

const ehAdmin = c => !require('./auth').loginObrigatorio() || c.user?.papel === 'admin';
const adm = { admin: true };
const ROTAS = [
  ['GET', /^\/api\/planograma$/, {}, c => atual(c.db, ehAdmin(c))],
  ['POST', /^\/api\/planograma$/, adm, c => criar(c.db, c.operador)],
  ['PUT', /^\/api\/planograma\/larguras$/, adm, c => salvarLargura(c.db, c.body)],
  ['PUT', /^\/api\/planograma\/(\d+)$/, adm, c => salvar(c.db, c.m[0], c.body)],
  ['POST', /^\/api\/planograma\/(\d+)\/publicar$/, adm, c => publicar(c.db, c.m[0], c.body, c.operador)],
  ['POST', /^\/api\/planograma\/(\d+)\/reabrir$/, adm, c => reabrir(c.db, c.m[0])],
  ['POST', /^\/api\/planograma\/(\d+)\/descartar$/, adm, c => descartar(c.db, c.m[0])],
  ['GET', /^\/api\/planograma\/(\d+)\/previa$/, adm, c => previa(c.db, c.m[0])],
  ['POST', /^\/api\/planograma\/(\d+)\/aplicar$/, adm, c => aplicar(c.db, c.m[0], c.body, c.operador)],
  ['POST', /^\/api\/planograma\/(\d+)\/estornar$/, adm, c => estornar(c.db, c.m[0], c.operador)],
  ['POST', /^\/api\/planograma\/(\d+)\/feito$/, {}, c => marcar(c.db, c.m[0], c.body, c.operador)],
];

module.exports = { SCHEMA, ROTAS, criar, salvar, publicar, reabrir, descartar, previa, aplicar, estornar, marcar, atual, salvarLargura, movimentos, repartir };
