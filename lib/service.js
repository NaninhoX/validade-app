const crypto = require('node:crypto');
const { chaveCategoria, FAIXAS_PADRAO, ehRacao, classificar, descontoPct, estrategia } = require('./rules');
const U = require('./util');
const C = require('./causas');

const { HttpError } = U;

// ---------- configuração ----------
async function getConfig(db, chave) {
  const r = await db.get('SELECT valor FROM config WHERE chave=?', [chave]);
  if (!r) return null;
  try { return JSON.parse(r.valor); } catch { return null; }
}

async function setConfig(db, chave, valor) {
  await db.run('INSERT INTO config(chave,valor) VALUES(?,?) ON CONFLICT(chave) DO UPDATE SET valor=excluded.valor', [chave, JSON.stringify(valor)]);
}

// Versão do layout: muda a cada "aplicar" e "estornar" do planograma. O aparelho devolve a que tinha quando montou a lista.
const getLayoutVersao = async db => (await getConfig(db, 'layout_versao')) || '';
async function setLayoutVersao(db, v, ts) {
  // Mesmo sem delta no estoque, o app pode montar uma lista nesta versão.
  if (ts) await setConfig(db, 'layout_marco:' + v, ts);
  await setConfig(db, 'layout_versao', v);
}

// nome que aparece no menu, na TV e nos relatórios; o código da loja (STOCKFLOW_LOJA) é outra coisa e não muda
async function getNomeLoja(db) { return (await getConfig(db, 'nome_loja')) || ''; }
async function setNomeLoja(db, nome) {
  const n = String(nome ?? '').replace(/\s+/g, ' ').trim();
  if (!n || n.length > 60) throw new HttpError(400, 'Digite o nome da loja (até 60 letras).');
  await setConfig(db, 'nome_loja', n);
  return n;
}

async function getFaixas(db) {
  return (await getConfig(db, 'faixas_v2')) || FAIXAS_PADRAO;
}

function validarFaixas(faixas) {
  if (!Array.isArray(faixas) || faixas.length < 2 || faixas.length > 30) throw new HttpError(400, 'faixas inválidas');
  let ant = -Infinity;
  const limpas = faixas.map((f, i) => {
    const ultima = i === faixas.length - 1;
    if (!f || typeof f.status !== 'string' || !f.status.trim() || f.status.length > 60) throw new HttpError(400, 'cada faixa precisa de status');
    if (i === 0 && (f.ate !== 0 || f.status !== 'Vencido' || f.desconto !== 0 || f.desconto_racao !== 0)) throw new HttpError(400, 'Vencido deve começar em zero dias e não recebe desconto.');
    if (i > 0 && f.status === 'Vencido') throw new HttpError(400, 'Apenas a primeira faixa pode ser Vencido.');
    if (ultima ? f.ate !== null : !Number.isSafeInteger(f.ate) || f.ate <= ant) throw new HttpError(400, 'faixas devem ter "ate" crescente e a última com ate=null');
    if (!ultima) ant = f.ate;
    for (const k of ['desconto', 'desconto_racao', 'peso']) if (!Number.isFinite(f[k]) || f[k] < 0 || (k !== 'peso' && f[k] > 100)) throw new HttpError(400, `faixa ${f.status}: ${k} inválido`);
    const categorias = f.categorias === undefined ? [] : f.categorias;
    if (!Array.isArray(categorias) || categorias.length > 40) throw new HttpError(400, 'Use até 40 categorias por faixa.');
    const usadas = new Set();
    const regras = categorias.map(c => {
      const nome = typeof c?.nome === 'string' ? c.nome.trim().replace(/\s+/g, ' ') : '';
      const chave = chaveCategoria(nome);
      if (!chave || nome.length > 60 || usadas.has(chave)) throw new HttpError(400, 'Confira as categorias vazias ou repetidas.');
      usadas.add(chave);
      if (!Number.isFinite(c.pct) || c.pct < 0 || c.pct > 100 || (!i && c.pct)) throw new HttpError(400, 'Confira os descontos por categoria. Vencidos não recebem desconto.');
      return { nome, pct: c.pct };
    });
    const legadoRacao = f.legadoRacao !== false;
    return { ate: f.ate, status: f.status, desconto: f.desconto, desconto_racao: legadoRacao ? f.desconto_racao : f.desconto, categorias: regras, legadoRacao, peso: f.peso, cor: /^#[0-9a-f]{6}$/i.test(f.cor) ? f.cor : '#64748b' };
  });
  return limpas;
}

async function setFaixas(db, faixas) {
  await setConfig(db, 'faixas_v2', validarFaixas(faixas));
}

async function configurar(db, d) {
  return db.tx(async t => {
    await t.get('SELECT pg_advisory_xact_lock(727279)');
    if (d.faixas !== undefined) {
      const antes = await getFaixas(t);
      if (d.anteriores !== undefined && JSON.stringify(d.anteriores) !== JSON.stringify(antes))
        throw new HttpError(409, 'As regras mudaram. Reabra Configurações antes de salvar.');
      if (antes.some(f => f.categorias?.length || f.legadoRacao === false) && !d.faixas?.every?.(f => Array.isArray(f?.categorias)))
        throw new HttpError(409, 'Atualize o aplicativo para manter as regras por categoria.');
      await setFaixas(t, d.faixas);
    }
    if (d.validade_minima !== undefined) await setValidadeMinima(t, d.validade_minima);
    if (d.nome_loja !== undefined) await setNomeLoja(t, d.nome_loja);
    return { faixas: await getFaixas(t), validade_minima: await getValidadeMinima(t), nome_loja: await getNomeLoja(t) };
  });
}

async function previaFaixas(db, d) {
  const faixas = validarFaixas(d.faixas);
  const hoje = U.hojeISO();
  const lotes = await lotesAtivos(db);
  let mudam = 0, etiquetas = 0, status = 0;
  for (const l of lotes) {
    const novo = enrich(l, faixas, hoje);
    if (novo.desconto !== l.desconto) mudam++;
    if (novo.status !== l.status) status++;
    if (novo.etiquetar && novo.desconto !== l.desconto) etiquetas++;
  }
  return { lotes: lotes.length, mudam, etiquetas, status };

}

// Planta provisória: 19 gôndolas em 4 corredores, até o layout real da loja ser desenhado.
function layoutPadrao() {
  const gondolas = [];
  for (let i = 0; i < 19; i++) {
    const linha = Math.floor(i / 5), col = i % 5;
    gondolas.push({ id: i + 1, x: 40 + col * 190, y: 50 + linha * 120, w: 160, h: 62, rot: 0 });
  }
  return { v: 1, largura: 1000, altura: 540, gondolas, fundo: null, fundo_opacidade: 0.35, nivel_topo: 1, provisorio: true };
}

async function getLayout(db) {
  return (await getConfig(db, 'layout')) || layoutPadrao();
}

async function setLayout(db, l) {
  const num = (v, min, max, nome) => { const n = Number(v); if (!isFinite(n) || n < min || n > max) throw new HttpError(400, `layout: ${nome} inválido`); return Math.round(n * 10) / 10; };
  if (!l || !Array.isArray(l.gondolas) || l.gondolas.length > 60) throw new HttpError(400, 'layout inválido');
  // escala = pixels do mapa por centímetro: a caixa de cada gôndola vem das medidas em cm × escala (layouts antigos não têm; o editor calcula e grava)
  let escala = null;
  if (l.escala !== undefined && l.escala !== null) {
    const e = Number(l.escala);
    if (!isFinite(e) || e < 0.02 || e > 2) throw new HttpError(400, 'layout: escala inválida (use entre 0,02 e 2 px por cm)');
    escala = Math.round(e * 10000) / 10000;
  }
  const tamMin = escala ? 1 : 20;     // com escala a caixa é derivada das medidas e pode ser fina; sem escala vale o limite antigo
  const ids = new Set();
  const gondolas = l.gondolas.map(g => {
    const id = num(g.id, 1, U.GONDOLA_MAX, 'id');
    if (ids.has(id)) throw new HttpError(400, `layout: gôndola ${id} repetida`);
    ids.add(id);
    return { id, x: num(g.x, -2000, 6000, 'x'), y: num(g.y, -2000, 6000, 'y'), w: num(g.w, tamMin, 2000, 'largura'), h: num(g.h, tamMin, 2000, 'altura'), rot: [0, 90].includes(+g.rot) ? +g.rot : 0 };
  });
  // caminhos de fluxo: cada um é uma linha de 2 a 30 pontos (reta ou curva) com seta no fim; bifurcar = outro caminho que sai de um ponto
  const base = Array.isArray(l.caminhos) ? l.caminhos : (Array.isArray(l.setas) ? l.setas.map(a => {   // formato antigo (x, y, comprimento, ângulo)
    const r = (Number(a.rot) || 0) * Math.PI / 180, c = Number(a.c) || 80;
    return { curva: false, pts: [{ x: a.x, y: a.y }, { x: Number(a.x) + Math.cos(r) * c, y: Number(a.y) + Math.sin(r) * c }] };
  }) : []);
  const caminhos = base.slice(0, 40).map(c => {
    const pts = (Array.isArray(c && c.pts) ? c.pts : []).slice(0, 30);
    if (pts.length < 2) throw new HttpError(400, 'cada caminho de fluxo precisa de ao menos 2 pontos');
    return { curva: !!c.curva, pts: pts.map(p => ({ x: num(p.x, -2000, 6000, 'ponto x'), y: num(p.y, -2000, 6000, 'ponto y') })) };
  });
  let fundo = null;
  if (l.fundo) {
    if (typeof l.fundo !== 'string' || !/^data:image\/(png|jpeg|webp);base64,/.test(l.fundo) || l.fundo.length > 1_500_000) throw new HttpError(400, 'planta de fundo inválida ou grande demais (máx. ~1 MB)');
    fundo = l.fundo;
  }
  const limpo = {
    v: 1, largura: num(l.largura, 400, 4000, 'largura'), altura: num(l.altura, 300, 4000, 'altura'), ...(escala ? { escala } : {}), gondolas, caminhos, fundo,
    fundo_opacidade: num(l.fundo_opacidade ?? 0.35, 0, 1, 'opacidade'), nivel_topo: +l.nivel_topo === U.NIVEIS_MAX ? U.NIVEIS_MAX : 1, provisorio: false,
  };
  await setConfig(db, 'layout', limpo);
  return limpo;
}

// ---------- setores: nome e responsáveis de cada lado de cada gôndola ----------
// { "7": { "A": { nome: "Higiene", resp: ["DAVI"] }, "B": {...}, "F": {...}, "C": {...} } }   (nas gôndolas 9 e 10 as pontas são PE/PD)
async function getSetores(db) {
  return (await getConfig(db, 'setores')) || {};
}

async function setSetores(db, r) {
  if (!r || typeof r !== 'object' || Array.isArray(r)) throw new HttpError(400, 'setores inválidos');
  const nomes = new Set((await db.all('SELECT nome FROM usuarios')).map(u => u.nome));
  const limpo = {};
  for (const [g, lados] of Object.entries(r)) {
    const id = Number(g);
    if (!Number.isInteger(id) || id < 1 || id > U.GONDOLA_MAX) throw new HttpError(400, `gôndola ${g} inválida`);
    if (!lados || typeof lados !== 'object') throw new HttpError(400, `gôndola ${g}: setores inválidos`);
    for (const [lado, s] of Object.entries(lados)) {
      if (!U.lados(id).includes(lado)) throw new HttpError(400, `gôndola ${id}: lado ${lado} não existe`);
      const nome = String((s && s.nome) || '').trim().slice(0, 40);
      const lista = Array.isArray(s && s.resp) ? [...new Set(s.resp.map(n => String(n).trim().toUpperCase()).filter(Boolean))] : [];
      if (lista.length > 6) throw new HttpError(400, `gôndola ${id}-${lado}: responsáveis demais`);
      for (const n of lista) if (!nomes.has(n)) throw new HttpError(400, `usuário ${n} não existe`);
      if (nome || lista.length) (limpo[id] = limpo[id] || {})[lado] = { nome, resp: lista };
    }
  }
  await setConfig(db, 'setores', limpo);
  return limpo;
}

// ---------- configuração de cada gôndola (lados, módulos, medidas, nomes; sacaria = área com pallets) ----------
// { "7": { lados: "AB"|"A"|"B", modulos: 5, dim: { modulo_c, modulo_l, ponta_c, ponta_p } | null, nomes: { "B-1": "Fantasia" } },
//   "19": { tipo: "area", c: 600, l: 400, pallets: [{ id: 1, x: 10, y: 10, c: 120, l: 100, nome: "" }] } }
// Quais gôndolas são áreas livres (com pallets): as marcadas assim, mais a 19 enquanto não for configurada de outro jeito.
const areasDe = (cfg, universal = false) => { const s = new Set(universal ? [] : [19]); for (const [g, c] of Object.entries(cfg || {})) { if (c.tipo === 'area') s.add(+g); else if (c.tipo === 'gondola') s.delete(+g); } return [...s]; };
function pontasDe(cfg, universal) {
  const pontas = new Set(universal ? [] : [9, 10]);
  for (const [id, g] of Object.entries(cfg || {})) {
    if (g.pontas === 'PEPD') pontas.add(+id);
    else if (g.pontas === 'FC' || g.tipo === 'area') pontas.delete(+id);
  }
  return [...pontas];
}
async function enderecamento(db, cfg) {
  cfg ||= await getGondolasCfg(db);
  const universal = !!(await getConfig(db, 'estrutura_v2'));
  const estrutura = Object.fromEntries(Object.entries(cfg).map(([id, c]) => [id, { lados: c.lados, modulos: c.modulos, porLado: c.porLado }]));
  return { universal, estrutura, areas: areasDe(cfg, universal), pontas: pontasDe(cfg, universal) };
}
let areasEm = 0, bancoAreas;
async function sincronizaAreas(db) {   // mantém o validador de endereços alinhado à configuração (com cache curto)
  if (bancoAreas === db && Date.now() - areasEm < 5000) return;
  const { areas, pontas } = await enderecamento(db);
  U.setAreas(areas, pontas);
  bancoAreas = db;
  areasEm = Date.now();
}

async function getGondolasCfg(db) {
  return (await getConfig(db, 'gondolas_cfg')) || {};
}

// A sintaxe usa pontas e áreas desta loja; a estrutura decide se o destino de fato existe.
function enderecoNaEstrutura(p, cfg) {
  if (!p.valido) return false;
  const c = cfg[p.gondola];
  if (!c) return false;
  if (c.tipo === 'area') return p.tipo === 'area' || (p.tipo === 'pallet' && c.pallets.some(x => x.id === p.nivel));
  if (p.tipo === 'face') return c.lados.includes(p.lado) && p.nivel <= (c.porLado?.[p.lado] ?? c.modulos);
  return p.tipo === 'ponta';
}
async function estruturaParaLeitura(t) {
  // Consulte após travar o estoque para leitura; a mudança de estrutura espera essa mesma trava.
  // Não use o cache de áreas/pontas para decidir se a operação entra no estoque.
  if (!await getConfig(t, 'estrutura_v2')) return null;
  const cfg = await getGondolasCfg(t);
  return { cfg, areas: areasDe(cfg, true), pontas: pontasDe(cfg, true) };
}
function exigeEndereco(endereco, estrutura, historico = false) {
  const p = U.parseEndereco(endereco, estrutura);
  if (!p.valido && !historico) throw new HttpError(400, U.erroEndereco(endereco, estrutura));
  if (estrutura && !enderecoNaEstrutura(p, estrutura.cfg))
    throw new HttpError(409, 'O endereço "' + endereco + '" não existe no mapa atual da loja.' +
      (historico ? ' Regularize esse endereço antes de devolver ou aumentar o saldo.' : ' Atualize o mapa e escolha um endereço válido.'));
}

// Troca a configuração das gôndolas. Chame com o estoque travado: endereço com produto não pode sumir do mapa.
async function trocarGondolas(t, r) {
  const anterior = await getGondolasCfg(t);
  const nova = await setGondolasCfg(t, r, false);
  const depois = await enderecamento(t, nova);
  const antes = { areas: areasDe(anterior, depois.universal), pontas: pontasDe(anterior, depois.universal) };
  const total = Object.values(nova).reduce((s, c) => s + [...(c.lados || '')].reduce((v,l) => v + (c.porLado?.[l] || c.modulos), 0), 0);
  if (total > 400) throw new HttpError(400, 'O layout comporta até 400 módulos.');
  const ocupados = await t.all("SELECT DISTINCT endereco FROM lotes WHERE qtd>0 AND endereco<>''");
  for (const { endereco } of ocupados) {
    const p = U.parseEndereco(endereco, antes);
    const id = p.gondola;
    if (!p.valido || (!anterior[id] && !nova[id])) continue;
    // Já estava fora da estrutura (loja antiga recebia sem conferir): não foi esta mudança que o tirou do mapa.
    if (anterior[id] && nova[id] && !enderecoNaEstrutura(p, anterior)) continue;
    if (!enderecoNaEstrutura(U.parseEndereco(endereco, depois), nova))
      throw new HttpError(409, 'Há produtos em ' + endereco + '. Transfira o estoque antes de alterar o endereço.');
  }
  return nova;
}
const comEstoqueTravado = (db, fn) => txRepete(db, async t => { await travaEstoque(t); return fn(t); });
async function releAreas(db) { bancoAreas = null; await sincronizaAreas(db); }
async function salvarEstrutura(db, r) {
  const nova = await comEstoqueTravado(db, t => trocarGondolas(t, r));
  await releAreas(db);
  return nova;
}

// ---------- mapa: medidas padrão, gôndolas e planta são uma coisa só ----------
// A revisão é o resumo do conteúdo; muda também quando um programa antigo grava uma das partes sozinha.
const revisaoMapa = m => crypto.createHash('sha256').update(JSON.stringify([m.dimensoes, m.gondolas_cfg, m.layout])).digest('hex').slice(0, 24);
async function lerMapa(db) {
  const m = { dimensoes: await getDimensoes(db), gondolas_cfg: await getGondolasCfg(db), layout: await getLayout(db) };
  return { ...m, revisao_mapa: revisaoMapa(m) };
}
// Grava tudo ou nada. Parte que não mudou pode vir ausente.
async function salvarMapa(db, d) {
  if (typeof d?.revisao !== 'string' || !d.layout) throw new HttpError(400, 'Recarregue o mapa antes de salvar.');
  const novo = await comEstoqueTravado(db, async t => {
    const atual = await lerMapa(t);
    const mudou = () => new HttpError(409, 'O mapa mudou depois que você abriu o editor. Esta edição não foi gravada.', { mapa_mudou: true });
    try {
      if (d.dimensoes !== undefined) await setDimensoes(t, d.dimensoes);
      if (d.gondolas !== undefined) await trocarGondolas(t, d.gondolas);
      await setLayout(t, d.layout);
    } catch (e) {
      // Sobre uma base velha, o conflito explica mais que a recusa de um campo.
      if (e instanceof HttpError && atual.revisao_mapa !== d.revisao) throw mudou();
      throw e;
    }
    const depois = await lerMapa(t);
    // Revisão antiga com o mesmo resultado é o reenvio de um pedido cuja resposta se perdeu.
    if (atual.revisao_mapa !== d.revisao && atual.revisao_mapa !== depois.revisao_mapa) throw mudou();
    return depois;
  });
  await releAreas(db);
  return novo;
}

async function setGondolasCfg(db, r, sincronizar = true) {
  if (!r || typeof r !== 'object' || Array.isArray(r)) throw new HttpError(400, 'configuração das gôndolas inválida');
  const faixa = (v, min, max, nome) => { const n = Number(v); if (!isFinite(n) || n < min || n > max) throw new HttpError(400, `${nome}: use entre ${min} e ${max}`); return Math.round(n * 10) / 10; };
  const limpo = {};
  const universal = !!(await getConfig(db, 'estrutura_v2'));
  for (const [g, c] of Object.entries(r)) {
    const id = Number(g);
    if (!Number.isInteger(id) || id < 1 || id > U.GONDOLA_MAX) throw new HttpError(400, `gôndola ${g} inválida`);
    if (!c || typeof c !== 'object') continue;
    const tipo = c.tipo === 'area' || c.tipo === 'gondola' ? c.tipo : (!universal && id === 19 ? 'area' : 'gondola');
    const nomeG = String(c.nome || '').trim().slice(0, 40);
    if (tipo === 'area') {
      const pallets = (Array.isArray(c.pallets) ? c.pallets : []).slice(0, 40);
      const ids = new Set();
      limpo[id] = { tipo: 'area', nome: nomeG, c: faixa(c.c ?? 600, 100, 3000, 'comprimento da área'), l: faixa(c.l ?? 400, 100, 3000, 'largura da área'),
        pallets: pallets.map((p, i) => {
          const pid = Number(p.id) || i + 1;
          if (!Number.isInteger(pid) || pid < 1 || pid > 40 || ids.has(pid)) throw new HttpError(400, `pallet ${p.id}: número inválido ou repetido`);
          ids.add(pid);
          return { id: pid, x: faixa(p.x ?? 0, 0, 3000, 'pallet x'), y: faixa(p.y ?? 0, 0, 3000, 'pallet y'), c: faixa(p.c ?? 120, 20, 600, 'pallet comprimento'), l: faixa(p.l ?? 100, 20, 600, 'pallet largura'), nome: String(p.nome || '').trim().slice(0, 40) };
        }) };
      continue;
    }
    const lados = ['AB', 'A', 'B'].includes(c.lados) ? c.lados : 'AB';
    let modulos = Number.isInteger(+c.modulos) && c.modulos >= 1 && c.modulos <= U.NIVEIS_MAX ? +c.modulos : 5;
    const porLado = {};
    if (c.porLado != null) {
      for (const l of lados) {
        const n = c.porLado[l] ?? modulos;
        if (!Number.isInteger(n) || n < 1 || n > U.NIVEIS_MAX) throw new HttpError(400, 'Use de 1 a 10 módulos por lado.');
        porLado[l] = n;
      }
      modulos = Math.max(...Object.values(porLado));
    }
    if (c.pontas !== undefined && !['FC','PEPD'].includes(c.pontas)) throw new HttpError(400, 'Escolha a identificação das pontas.');
    let dim = null;
    if (c.dim && typeof c.dim === 'object') {
      const lim = { modulo_c: [40, 300], modulo_l: [20, 100], ponta_c: [40, 300], ponta_p: [10, 100] };
      dim = {};
      for (const [k, [min, max]] of Object.entries(lim)) if (c.dim[k] !== undefined && c.dim[k] !== null && c.dim[k] !== '') dim[k] = faixa(c.dim[k], min, max, `gôndola ${id}: ${k}`);
      if (!Object.keys(dim).length) dim = null;
    }
    const nomes = {};
    for (const [k, v] of Object.entries(c.nomes && typeof c.nomes === 'object' ? c.nomes : {})) {
      const m = k.match(/^([AB])-(\d{1,2})$/);
      if (!m || !lados.includes(m[1]) || +m[2] < 1 || +m[2] > (porLado[m[1]] || modulos)) throw new HttpError(400, `gôndola ${id}: módulo ${k} não existe`);
      const t = String(v || '').trim().slice(0, 40);
      if (t) nomes[k] = t;
    }
    const altura = c.altura === undefined || c.altura === null || c.altura === '' ? null : faixa(c.altura, 20, 400, `gôndola ${id}: altura`);   // cm; vazio usa a altura padrão do 3D
    limpo[id] = { tipo: 'gondola', nome: nomeG, frente: c.frente === 'E' || c.frente === 'D' ? c.frente : null, lados, modulos, ...(c.porLado ? { porLado } : {}), ...(c.pontas ? { pontas: c.pontas } : {}), dim, nomes, ...(altura !== null ? { altura } : {}) };
  }
  await setConfig(db, 'gondolas_cfg', limpo);
  if (sincronizar) { U.setAreas(areasDe(limpo, universal), pontasDe(limpo, universal)); bancoAreas = db; areasEm = Date.now(); }
  return limpo;
}

// Medidas reais (cm) usadas para desenhar as gôndolas em escala. Editáveis em Configurações.
const DIMENSOES_PADRAO = { modulo_c: 140, modulo_l: 40, ponta_c: 100, ponta_p: 40 };
async function getDimensoes(db) {
  return { ...DIMENSOES_PADRAO, ...((await getConfig(db, 'dimensoes')) || {}) };
}
async function setDimensoes(db, d) {
  const lim = { modulo_c: [40, 300], modulo_l: [20, 100], ponta_c: [40, 300], ponta_p: [10, 100] };
  const novo = {};
  for (const [k, [min, max]] of Object.entries(lim)) {
    const n = Number(d && d[k]);
    if (!isFinite(n) || n < min || n > max) throw new HttpError(400, `medida ${k}: use entre ${min} e ${max} cm`);
    novo[k] = Math.round(n);
  }
  await setConfig(db, 'dimensoes', novo);
  return novo;
}

// Avisa no recebimento quando o lote já chega com menos dias que isso (0 = não avisa).
const VALIDADE_MINIMA_PADRAO = 90;
async function getValidadeMinima(db) {
  const v = await getConfig(db, 'validade_minima');
  return Number.isInteger(v) ? v : VALIDADE_MINIMA_PADRAO;
}
async function setValidadeMinima(db, v) {
  const n = Number(v);
  if (!Number.isInteger(n) || n < 0 || n > 365) throw new HttpError(400, 'validade mínima: use de 0 a 365 dias');
  await setConfig(db, 'validade_minima', n);
  return n;
}

// Placar por responsável: o que está nos setores (gôndola + lado) de cada um + o que cada um conferiu na ronda nos últimos 7 dias.
async function placar(db) {
  const desde = new Date(Date.now() - 8 * 864e5).toISOString();
  const setores = await getSetores(db);
  if (!Object.values(setores).some(lados => Object.values(lados).some(s => s.resp.length))) return [];   // sem responsável não há placar
  const [m, evs] = await Promise.all([mapa(db, { resumo: true }), db.all(`SELECT operador, motivo FROM eventos WHERE ts >= ? AND desfeito=0 AND historico=0 AND motivo LIKE 'Ronda:%'`, [desde])]);
  const porG = new Map(m.gondolas.map(g => [g.id, g]));
  const ronda7 = new Map();
  for (const e of evs) {
    const r = ronda7.get(e.operador) || { lotes: 0, divergentes: 0 };
    r.lotes++; if (!e.motivo.startsWith('Ronda: confere')) r.divergentes++;
    ronda7.set(e.operador, r);
  }
  const pessoas = new Map();
  for (const [g, lados] of Object.entries(m.setores)) {
    const d = porG.get(+g);
    for (const [lado, s] of Object.entries(lados)) {
      for (const nome of s.resp) {
        const p = pessoas.get(nome) || { nome, setores: [], lotes: 0, vencidos: 0, risco: 0, nunca_contadas: 0, pior_dias_sem_ronda: null };
        p.setores.push(`${g}-${lado}`);
        for (const c of d ? d.celulas.filter(x => x.lado === lado) : []) {
          p.lotes += c.lotes; p.vencidos += c.vencidos; p.risco += c.risco;
          if (c.dias_sem_ronda === null || c.dias_sem_ronda === undefined) p.nunca_contadas++;
          else if (p.pior_dias_sem_ronda === null || c.dias_sem_ronda > p.pior_dias_sem_ronda) p.pior_dias_sem_ronda = c.dias_sem_ronda;
        }
        pessoas.set(nome, p);
      }
    }
  }
  return [...pessoas.values()].map(p => {
    const r = ronda7.get(p.nome) || { lotes: 0, divergentes: 0 };
    return { ...p, risco: +p.risco.toFixed(2), ronda7_lotes: r.lotes, ronda7_divergencia: r.lotes ? +(r.divergentes / r.lotes * 100).toFixed(1) : null };
  }).sort((a, b) => b.risco - a.risco || b.vencidos - a.vencidos);
}

// ---------- enriquecimento ----------
// Regra conservadora: se unidades de um lote mais curto foram parar em outra caixa (ou o lote sumiu da prateleira), o alerta vale pela validade mais curta.
const validadeEfetiva = row => (row.validade_alerta && row.validade_alerta < row.validade ? row.validade_alerta : row.validade);

function enrich(row, faixas, hoje) {
  const valEf = validadeEfetiva(row);
  const dias = U.diasAte(valEf, hoje);
  const f = classificar(dias, faixas);
  const racao = ehRacao(row.nome, row.categoria);
  const pct = dias <= 0 ? 0 : descontoPct(f, racao, row.categoria);
  const preco = row.preco ?? null;
  const valor = preco !== null ? +(preco * row.qtd).toFixed(2) : null;
  const fracao = f.ate === 0 ? 1 : pct / 100;
  const p = U.parseEndereco(row.endereco);
  return {
    ...row,
    gondola: p.gondola !== undefined ? String(p.gondola) : '',
    endereco_ok: p.valido,
    validade_efetiva: valEf, misto: valEf !== row.validade, a_confirmar: !!row.validade_confirmar,
    dias,
    status: f.status,
    cor: f.cor,
    racao,
    desconto: pct,
    estrategia: estrategia(f, pct),
    peso: f.peso,
    valor,
    perda: valor !== null ? +(valor * fracao).toFixed(2) : null,
    preco_desc: preco !== null && pct > 0 ? +(preco * (1 - pct / 100)).toFixed(2) : null,
    etiquetado: pct > 0 && row.acao === rotuloEtiqueta(pct),
    etiquetar: pct > 0 && f.ate !== 0 && row.acao !== rotuloEtiqueta(pct),
  };
}

// ---------- avisos do lote ----------
// Validade mais curta (alerta), "a confirmar" e etiqueta andam com as unidades. Um aviso só some quando uma pessoa o
// resolve ou quando o lote fica sem unidades; na dúvida, fica.
const avisosDe = l => ({ alerta: l.validade_alerta || null, confirmar: Number(l.validade_confirmar) || 0, acao: l.acao || null });
const menorData = (a, b) => (!a || (b && b < a) ? b || null : a);
const pctEtiqueta = a => { const m = /^Etiquetado (\d+)%$/.exec(a || ''); return m ? +m[1] : 0; };
// Etiqueta do lote que recebe unidades. Lote vazio fica com a de quem chegou. Se um lado está sem etiqueta, o lote fica sem
// (a tela volta a pedir); se as duas diferem, fica a de menor desconto, pelo mesmo motivo. Marca antiga da planilha é mantida.
function juntaEtiqueta(atual, qtdAtual, chega) {
  const a = atual || null, b = chega || null;
  if (!qtdAtual) return b;
  if (a === b) return a;
  const marca = [a, b].find(x => x && !pctEtiqueta(x));
  if (marca) return marca;
  if (!a || !b) return null;
  return pctEtiqueta(a) <= pctEtiqueta(b) ? a : b;
}
// Avisos que o lote `destino` passa a ter quando recebe unidades do lote `origem`.
function juntaAvisos(destino, origem) {
  const aqui = Number(destino.validade_confirmar) || 0, veio = Number(origem.validade_confirmar) || 0, confirmar = Math.max(aqui, veio);
  let alerta = destino.validade_alerta || null;
  if (confirmar) {
    // A data do lote ainda vai ser trocada pela confirmação: as datas já conhecidas ficam no alerta, mesmo sendo mais longas.
    // A própria data por confirmar, igual nos dois lados, não conta: é ela que a confirmação substitui.
    alerta = [origem.validade_alerta, !veio || origem.validade !== destino.validade ? origem.validade : null,
      destino.qtd && !aqui ? destino.validade : null].reduce(menorData, alerta);
  } else if (validadeEfetiva(origem) < validadeEfetiva(destino)) alerta = validadeEfetiva(origem);
  return { alerta, confirmar,
    acao: juntaEtiqueta(destino.acao, destino.qtd, origem.acao) };
}
const gravaAvisos = (t, id, a) => t.run('UPDATE lotes SET validade_alerta=?, validade_confirmar=?, acao=? WHERE id=?', [a.alerta, a.confirmar, a.acao, id]);

const SEL_LOTES = `
  SELECT l.id, l.ean, l.lote, l.validade, l.endereco, l.qtd, l.acao, l.atualizado_em, l.validade_alerta, l.validade_confirmar,
         p.nome, p.preco, p.preco_em, p.preco_por, p.marca, p.categoria
  FROM lotes l LEFT JOIN produtos p ON p.ean = l.ean`;

async function lotesAtivos(db, { q, endereco, gondola, marca, rastro } = {}) {
  const where = ['l.qtd > 0'];
  const args = [];
  if (q) {
    where.push('(l.ean ILIKE ? OR p.nome ILIKE ? OR l.lote ILIKE ? OR l.endereco ILIKE ? OR p.marca ILIKE ?)');
    const like = `%${q}%`;
    args.push(like, like, like, like, like);
  }
  if (endereco) { where.push('l.endereco = ?'); args.push(U.normEndereco(endereco)); }
  if (marca) { where.push('p.marca = ?'); args.push(marca); }
  const [faixas, linhas] = await Promise.all([getFaixas(db), db.all(`${SEL_LOTES} WHERE ${where.join(' AND ')} ORDER BY l.validade, l.id`, args)]);
  const hoje = U.hojeISO();
  let rows = linhas.map(r => enrich(r, faixas, hoje));
  await require('./ciclo/ensaio').marcarDescontos(db, rows, rotuloEtiqueta);
  if (gondola) rows = rows.filter(r => r.gondola === String(gondola));
  if (rastro) await anexaRastro(db, rows);
  return rows;
}

// Marcas com estoque, para o filtro do Estoque (mesma lista que /api/lotes devolve, sem ler os lotes).
async function marcas(db) {
  const r = await db.all("SELECT DISTINCT p.marca FROM lotes l JOIN produtos p ON p.ean = l.ean WHERE l.qtd > 0 AND p.marca <> ''");
  return { marcas: r.map(x => x.marca).sort() };
}

// Quem colocou cada lote onde ele está e quando (primeira entrada no endereço: recebimento, transferência, contagem, ajuste ou carga inicial)
// e o último movimento de qualquer tipo. Vem dos eventos, que nunca são apagados.
// Quem já colocou lotes (sem a carga inicial) e filtro por pessoa e por período (dias para trás; 1 = hoje).
const quemColocou = rows => [...new Set(rows.filter(r => r.colocado_tipo && r.colocado_tipo !== 'IMPORT' && r.colocado_por).map(r => r.colocado_por))].sort((a, b) => a.localeCompare(b, 'pt-BR'));
function filtraRastro(rows, { por, desde } = {}) {
  if (por) rows = rows.filter(r => String(r.colocado_por || '').toUpperCase() === String(por).toUpperCase());
  const d = Number(desde);
  if (d > 0) {
    const hoje = U.hojeISO(), de = U.hojeISO(new Date(Date.now() - (d - 1) * 864e5));
    rows = rows.filter(r => r.colocado_em && r.colocado_tipo !== 'IMPORT' && U.hojeISO(new Date(r.colocado_em)) >= de && U.hojeISO(new Date(r.colocado_em)) <= hoje);
  }
  return rows;
}

async function anexaRastro(db, rows) {
  if (!rows.length) return rows;
  const ids = [...new Set(rows.map(r => Number(r.id)).filter(Number.isFinite))].join(',');   // só os lotes devolvidos (números, sem risco de injeção)
  const [prim, ult, conf] = await Promise.all([
    db.all(`SELECT DISTINCT ON (lote_id) lote_id, ts, operador, tipo FROM eventos WHERE desfeito=0 AND lote_id IN (${ids}) AND tipo IN ('IMPORT','RECEBIMENTO','TRANSF_ENTRADA','CONTAGEM','AJUSTE') ORDER BY lote_id, id ASC`),
    db.all(`SELECT DISTINCT ON (lote_id) lote_id, ts, operador, tipo FROM eventos WHERE desfeito=0 AND lote_id IN (${ids}) ORDER BY lote_id, id DESC`),
    db.all(`SELECT DISTINCT ON (lote_id) lote_id, ts, operador FROM eventos WHERE desfeito=0 AND lote_id IN (${ids}) AND tipo = 'CONTAGEM' ORDER BY lote_id, id DESC`)]);
  const P = new Map(prim.map(e => [Number(e.lote_id), e])), V = new Map(ult.map(e => [Number(e.lote_id), e])), K = new Map(conf.map(e => [Number(e.lote_id), e]));
  for (const r of rows) {
    const p = P.get(Number(r.id)), u = V.get(Number(r.id)), k = K.get(Number(r.id));
    Object.assign(r, { conferido_em: k ? k.ts : null, conferido_por: k ? k.operador : null, colocado_por: p ? p.operador : null, colocado_em: p ? p.ts : null, colocado_tipo: p ? p.tipo : null, ultimo_por: u ? u.operador : null, ultimo_em: u ? u.ts : null, ultimo_tipo: u ? u.tipo : null });
  }
  return rows;
}

// Ordenação do Estoque por coluna (vazios sempre no fim; empate pela validade). Sem `ordem` conhecida, devolve como veio.
const ORDENS = { status: r => r.dias, produto: r => r.nome || '', lote: r => r.lote, qtd: r => r.qtd, validade: r => r.validade, dias: r => r.dias, endereco: r => r.endereco || '', preco: r => r.preco, oferta: r => r.desconto || 0 };
function ordenaLotes(rows, ordem, dir) {
  const f = ORDENS[ordem];
  if (!f) return rows;
  const sinal = dir === 'desc' ? -1 : 1;
  return [...rows].sort((a, b) => {
    const x = f(a), y = f(b), nx = x === null || x === undefined || x === '', ny = y === null || y === undefined || y === '';
    if (nx || ny) { if (nx && ny) return 0; return nx ? 1 : -1; }
    const cmp = typeof x === 'number' && typeof y === 'number' ? x - y : String(x).localeCompare(String(y), 'pt-BR', { numeric: true, sensitivity: 'base' });
    return cmp * sinal || (a.validade < b.validade ? -1 : a.validade > b.validade ? 1 : a.id - b.id);
  });
}

// Preço antigo: sem data de conferência ou conferido há mais de PRECO_ANTIGO_DIAS dias.
const PRECO_ANTIGO_DIAS = 60;
const diasDoPreco = (row, hoje = U.hojeISO()) => (row.preco_em ? Math.max(0, U.diasAte(hoje, U.hojeISO(new Date(row.preco_em)))) : null);
const precoAntigo = (row, hoje) => { const d = diasDoPreco(row, hoje); return d === null || d > PRECO_ANTIGO_DIAS; };

// Estoque por produto: cada EAN vira um grupo com seus lotes (os filtros já foram aplicados aos lotes).
function agrupaPorProduto(rows, hoje = U.hojeISO()) {
  const m = new Map();
  for (const l of rows) {
    let g = m.get(l.ean);
    if (!g) { g = { ean: l.ean, nome: l.nome || null, marca: l.marca || null, categoria: l.categoria || null, preco: l.preco ?? null, preco_em: l.preco_em || null, preco_por: l.preco_por || null, preco_dias: diasDoPreco(l, hoje),
      qtd: 0, valor: null, dias_min: null, validade_min: null, status: null, cor: null, peso: -1, lotes: [] }; m.set(l.ean, g); }
    g.lotes.push(l); g.qtd += l.qtd;
    if (l.valor !== null && l.valor !== undefined) g.valor = +((g.valor || 0) + l.valor).toFixed(2);
    if (g.dias_min === null || l.dias < g.dias_min) { g.dias_min = l.dias; g.validade_min = l.validade_efetiva || l.validade; g.status = l.status; g.cor = l.cor; g.peso = l.peso; }
  }
  return [...m.values()];
}
const ORDENS_G = { produto: g => g.nome || '', status: g => g.dias_min, dias: g => g.dias_min, validade: g => g.validade_min, lotes: g => g.lotes.length, qtd: g => g.qtd, preco: g => g.preco, atualizado: g => (g.preco_dias === null ? 1e9 : g.preco_dias), valor: g => g.valor };
function ordenaGrupos(gs, ordem, dir) {
  const f = ORDENS_G[ordem] || ORDENS_G.dias, sinal = ORDENS_G[ordem] && dir === 'desc' ? -1 : 1;
  return [...gs].sort((a, b) => {
    const x = f(a), y = f(b), nx = x === null || x === undefined || x === '', ny = y === null || y === undefined || y === '';
    if (nx || ny) { if (nx && ny) return 0; return nx ? 1 : -1; }
    const cmp = typeof x === 'number' && typeof y === 'number' ? x - y : String(x).localeCompare(String(y), 'pt-BR', { numeric: true, sensitivity: 'base' });
    return cmp * sinal || a.dias_min - b.dias_min || String(a.nome || '').localeCompare(String(b.nome || ''), 'pt-BR');
  });
}

// ---------- produtos ----------
async function getProduto(db, eanRaw) {
  const ean = U.normEan(eanRaw);
  if (!ean) return null;
  return (await db.get('SELECT * FROM produtos WHERE ean = ?', [ean]))
    || (await db.get('SELECT * FROM produtos WHERE ean_key = ? ORDER BY length(ean) DESC', [U.eanKey(ean)]))
    || (await porAlias(db, ean))
    || null;
}

async function porAlias(db, ean) {
  const a = await db.get('SELECT ean FROM produto_codigos WHERE alias_ean = ?', [ean]);
  return a ? (await db.get('SELECT * FROM produtos WHERE ean = ?', [a.ean])) || null : null;
}

// Produtos parecidos com o que foi digitado ou lido: só números = mesmos últimos 6 dígitos (o "macete" da loja), com letras = parte do nome.
async function candidatosProduto(db, bruto, { limite = 8, exceto = null } = {}) {
  const q = String(bruto || '').trim();
  if (q.length < 3) return [];
  const so = q.replace(/\D/g, '');
  const ehNumero = so.length === q.replace(/[\s.-]/g, '').length;
  const SQL = `SELECT p.ean, p.nome, p.marca, p.preco, (SELECT COUNT(*) FROM lotes l WHERE l.ean = p.ean AND l.qtd > 0) AS lotes FROM produtos p`;
  const rows = ehNumero
    ? (so.length < 4 ? [] : await db.all(`${SQL} WHERE p.ean LIKE ? AND p.ean <> ? ORDER BY lotes DESC, p.nome LIMIT ?`, ['%' + so.slice(-6), exceto || '', limite]))
    : await db.all(`${SQL} WHERE p.nome ILIKE ? AND p.ean <> ? ORDER BY lotes DESC, p.nome LIMIT ?`, ['%' + q.replace(/[%_]/g, ' ') + '%', exceto || '', limite]);
  return rows.map(r => ({ ean: r.ean, nome: r.nome, marca: r.marca, preco: r.preco === null ? null : Number(r.preco), lotes: Number(r.lotes) }));
}

// Duas pessoas podem criar o mesmo lote ao mesmo tempo (chave única) ou se travar uma à outra (deadlock). O banco desfaz uma das
// transações inteira, e ela é repetida até duas vezes. fn não pode mudar nada fora da transação. Dentro de outra transação (sem db.kind),
// quem abriu a de fora é que repete: o banco já abortou tudo.
async function txRepete(db, fn, vezes = 2) {
  try { return await db.tx(fn); }
  catch (e) {
    if (!e || !['23505', '40P01'].includes(e.code) || !db.kind || vezes <= 0) throw e;
    await new Promise(r => setTimeout(r, Math.random() * 60));       // tempos diferentes: as duas não voltam a se encontrar no mesmo ponto
    return txRepete(db, fn, vezes - 1);
  }
}
// Quem mexe em lote trava primeiro a tabela do layout, e só depois os lotes. Leituras passam juntas; quem mexe no estoque
// inteiro (aplicar, estornar, juntar códigos, importar planilha) espera todas e segura as próximas.
const travaLeitura = t => t.run('LOCK TABLE planogramas IN ROW EXCLUSIVE MODE');
const travaEstoque = t => t.run('LOCK TABLE planogramas IN SHARE ROW EXCLUSIVE MODE');

// Liga um código a outro produto. alias=true: o código passa a valer como outro código do produto (embalagem nova etc.);
// alias=false: o código foi lido ou digitado errado e só é corrigido. Em ambos os casos o estoque, o histórico e as
// conferências que usaram o código errado passam para o produto certo.
async function vincularCodigo(db, { de, para, alias = true, operador, somenteNovo = false }) {
  const eanDe = U.normEan(de);
  if (!eanDe) throw new HttpError(400, 'EAN inválido');
  const alvo = await getProduto(db, para);
  if (!alvo) throw new HttpError(404, 'produto de destino não encontrado');
  if (eanDe === alvo.ean) throw new HttpError(400, 'é o mesmo código');
  return txRepete(db, async t => {
    await travaEstoque(t);   // com o layout ou uma leitura no meio, sobraria lote com o código apagado
    if (!await t.get('SELECT 1 AS x FROM produtos WHERE ean = ?', [alvo.ean])) throw new HttpError(409, 'O produto de destino acabou de ser juntado a outro. Escolha de novo.');
    const agora = U.agoraISO();
    // A fila só cadastra um código ausente. Nunca migra estoque ou histórico.
    if (somenteNovo) {
      await t.run('LOCK TABLE produtos, produto_codigos IN SHARE ROW EXCLUSIVE MODE');
      const atual = await getProduto(t, eanDe);
      if (atual && atual.ean !== alvo.ean) throw new HttpError(409, 'Código já cadastrado. Confira o produto antes de reenviar.');
      if (!atual) await t.run('INSERT INTO produto_codigos(alias_ean, ean, por, em) VALUES(?,?,?,?)', [eanDe, alvo.ean, operador || null, agora]);
      return { ok: true, de: eanDe, para: alvo.ean, nome: alvo.nome, lotes: 0, alias: true };
    }
    if (alias) await t.run('INSERT INTO produto_codigos(alias_ean, ean, por, em) VALUES(?,?,?,?) ON CONFLICT (alias_ean) DO UPDATE SET ean=EXCLUDED.ean, por=EXCLUDED.por, em=EXCLUDED.em', [eanDe, alvo.ean, operador || null, agora]);
    let lotes = 0;
    for (const l of await t.all('SELECT * FROM lotes WHERE ean = ? ORDER BY id FOR UPDATE', [eanDe])) {
      const ex = await t.get('SELECT * FROM lotes WHERE ean=? AND lote=? AND validade=? AND endereco=? FOR UPDATE', [alvo.ean, l.lote, l.validade, l.endereco]);
      if (ex) {                                                       // já existe o mesmo lote no produto certo: soma e leva o histórico junto
        if (l.qtd > 0) await gravaAvisos(t, ex.id, juntaAvisos(ex, l));
        await t.run('UPDATE lotes SET qtd = qtd + ?, atualizado_em = ? WHERE id = ?', [l.qtd, agora, ex.id]);
        await t.run('UPDATE eventos SET lote_id = ? WHERE lote_id = ?', [ex.id, l.id]);
        await t.run('DELETE FROM lotes WHERE id = ?', [l.id]);
      } else await t.run('UPDATE lotes SET ean = ? WHERE id = ?', [alvo.ean, l.id]);
      lotes++;
    }
    await t.run('UPDATE produto_codigos SET ean = ? WHERE ean = ?', [alvo.ean, eanDe]);   // aliases que apontavam para o código removido seguem o produto certo
    await t.run('UPDATE eventos SET ean = ? WHERE ean = ?', [alvo.ean, eanDe]);
    await t.run('UPDATE conferencia_itens SET ean = ? WHERE ean = ?', [alvo.ean, eanDe]);
    await t.run('DELETE FROM produtos WHERE ean = ?', [eanDe]);        // cadastro provisório ou errado deste código
    return { ok: true, de: eanDe, para: alvo.ean, nome: alvo.nome, lotes, alias };
  });
}

async function upsertProduto(db, d) {
  if (d.categoria != null && (typeof d.categoria !== 'string' || d.categoria.trim().length > 60)) throw new HttpError(400, 'Use até 60 caracteres para a categoria.');
  const ean = U.normEan(d.ean);
  if (!ean) throw new HttpError(400, 'EAN inválido');
  const nome = (d.nome || '').toString().trim();
  if (!nome) throw new HttpError(400, 'informe o nome do produto');
  const preco = U.parsePreco(d.preco);
  if (preco !== null && (!isFinite(preco) || preco < 0)) throw new HttpError(400, 'preço inválido');
  const atual = await getProduto(db, ean);
  const agora = U.agoraISO(), por = d.operador || null;
  if (atual) {
    // preço mudado ou conferido de propósito (confirmar) atualiza a data; carga em lote com o mesmo preço não conta como conferência
    const mudou = preco !== null && preco !== atual.preco;
    const fixa = mudou || (preco !== null && d.confirmar === true);
    const sets = ['nome=?', 'preco=COALESCE(?,preco)', 'marca=COALESCE(?,marca)', d.limpar_categoria === true ? 'categoria=NULL' : 'categoria=COALESCE(?,categoria)'];
    const args = [nome, preco, d.marca || null];
    if (d.limpar_categoria !== true) args.push(d.categoria?.trim() || null);
    if (fixa) { sets.push('preco_em=?', 'preco_por=?'); args.push(agora, por); }
    await db.run(`UPDATE produtos SET ${sets.join(', ')} WHERE ean=?`, [...args, atual.ean]);
    if (mudou) await db.run('INSERT INTO precos_historico(ean, preco_antes, preco_depois, por, em) VALUES(?,?,?,?,?)', [atual.ean, atual.preco ?? null, preco, por, agora]);
    return getProduto(db, atual.ean);
  }
  await db.run('INSERT INTO produtos(ean, ean_key, nome, preco, marca, categoria, preco_em, preco_por) VALUES(?,?,?,?,?,?,?,?)',
    [ean, U.eanKey(ean), nome, preco, d.marca || null, d.categoria || null, preco === null ? null : agora, preco === null ? null : por]);
  return getProduto(db, ean);
}

const historicoPrecos = (db, eanRaw) => db.all('SELECT preco_antes, preco_depois, por, em FROM precos_historico WHERE ean = ? ORDER BY id DESC LIMIT 30', [U.normEan(eanRaw) || String(eanRaw)]);

async function infoProduto(db, eanRaw) {
  const p = await getProduto(db, eanRaw);
  const layout = await getLayoutVersao(db);      // lida antes dos lotes: se o plano entrar no meio, o aparelho fica com a versão velha e é recusado
  if (!p) return { cadastrado: false, ean: U.normEan(eanRaw), lotes: [], layout };
  const lotes = (await lotesAtivos(db)).filter(l => l.ean === p.ean);
  return { cadastrado: true, produto: p, lotes, layout };
}

// ---------- leituras (entrada de dados) ----------
const TIPOS = ['RECEBIMENTO', 'CONTAGEM', 'AJUSTE', 'BAIXA', 'TRANSFERENCIA', 'ETIQUETA'];
const MOTIVOS_BAIXA = ['Venda', 'Liquidação', 'RMA', 'Avaria', 'Furto', 'Retirada Preventiva', 'Doação', 'Outro'];
// Venda a preço cheio evita a perda; as três com desconto (liquidação) já pagaram o desconto e ficam separadas
const MOTIVOS_VENDA = ['Venda', 'Liquidação'];

const rotuloEtiqueta = pct => `Etiquetado ${pct}%`;

// o teto barra um código de barras digitado no campo de quantidade (estouraria o inteiro do banco e travaria a fila)
function inteiro(v, nome, { min = 0, max = 99999 } = {}) {
  // Number(null) e Number('') valem 0 e zerariam o estoque
  const n = (typeof v === 'number' || typeof v === 'string') && String(v).trim() !== '' ? Number(v) : NaN;
  if (!Number.isInteger(n) || n < min) throw new HttpError(400, `${nome} inválida`);
  if (n > max) throw new HttpError(400, `${nome} grande demais`);
  return n;
}

// `de`: lote de onde as unidades vieram; `era`: avisos de antes, quando quem chama já mexeu neles. O evento guarda os avisos de antes e de depois, para o desfazer devolver.
async function aplicar(t, { ts, tipo, lote, delta, novaQtd, operador, motivo, causa, obs, client_id, grupo, historico = 0, de, acao, era }) {
  const antes = lote.qtd;
  const depois = novaQtd !== undefined ? novaQtd : antes + delta;
  if (depois < 0) throw new HttpError(409, `saldo insuficiente (saldo atual: ${antes})`);
  const atual = avisosDe(lote), a = era || atual, n = de ? juntaAvisos(lote, de) : { ...atual };
  if (acao !== undefined) n.acao = acao;
  if (depois === 0) n.alerta = null;                  // sem unidades não há o que avisar
  // saída de lote com alerta ou "a confirmar" também guarda: se esta saída for desfeita, o aviso volta com as unidades
  const aviso = de || (depois < antes && (a.alerta || a.confirmar)) || n.alerta !== a.alerta || n.confirmar !== a.confirmar || n.acao !== a.acao ? JSON.stringify([a, n]) : null;
  await t.run('UPDATE lotes SET qtd=?, atualizado_em=?, validade_alerta=?, validade_confirmar=?, acao=? WHERE id=?', [depois, ts, n.alerta, n.confirmar, n.acao, lote.id]);
  await t.run(`INSERT INTO eventos(ts,tipo,lote_id,ean,lote,validade,endereco,delta,qtd_antes,qtd_depois,operador,motivo,obs,client_id,grupo,historico,causa,atualizado_antes,aviso)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    [ts, tipo, lote.id, lote.ean, lote.lote, lote.validade, lote.endereco, depois - antes, antes, depois, operador, motivo || null, obs || null, client_id || null, grupo, historico, causa || null, lote.atualizado_em || null, aviso]);
  Object.assign(lote, { qtd: depois, atualizado_em: ts, validade_alerta: n.alerta, validade_confirmar: n.confirmar, acao: n.acao });
}

// Lote zerado por contagem ou ajuste que volta a ter unidades: o zero pode ter sido engano, o alerta e o "a confirmar" voltam.
// Se depois do zero entrou mercadoria, houve baixa ou alguém confirmou a data, o último movimento é outro e nada volta.
// Zero com mais de 30 dias já não é engano de contagem: o que se conta agora é mercadoria nova.
const DIAS_ZERO = 30;
async function recuperaAvisos(t, lote) {
  const z = await t.get(`SELECT ts, tipo, motivo, qtd_depois, aviso FROM eventos WHERE lote_id=? AND desfeito=0 AND historico=0 AND (delta<>0 OR motivo='Validade confirmada')
    ORDER BY id DESC LIMIT 1`, [lote.id]);
  if (!z || !['CONTAGEM', 'AJUSTE'].includes(z.tipo) || z.qtd_depois !== 0 || !z.aviso || /^Validade confirmada/.test(z.motivo || '') ||
    Date.now() - Date.parse(z.ts) > DIAS_ZERO * 864e5) return;
  const [antes] = JSON.parse(z.aviso);
  lote.validade_alerta = menorData(lote.validade_alerta, antes.alerta);
  lote.validade_confirmar = Math.max(Number(lote.validade_confirmar) || 0, antes.confirmar);
}

// cria o lote se não existir e já o trava (FOR UPDATE) até o fim da transação, para dois aparelhos não se atropelarem
async function acharOuCriarLote(t, ean, lote, validade, endereco, ts) {
  await t.run('INSERT INTO lotes(ean,lote,validade,endereco,qtd,atualizado_em) VALUES(?,?,?,?,0,?) ON CONFLICT (ean,lote,validade,endereco) DO NOTHING', [ean, lote, validade, endereco, ts]);
  return t.get('SELECT * FROM lotes WHERE ean=? AND lote=? AND validade=? AND endereco=? FOR UPDATE', [ean, lote, validade, endereco]);
}

// Recebimento com validade ilegível: entra com a validade mais curta já vista do produto (ou 30 dias) e fica marcado "a confirmar".
async function validadeProvisoria(t, ean) {
  const r = await t.get('SELECT MIN(validade) AS v FROM lotes WHERE ean=? AND qtd>0', [ean]);
  const hoje = U.hojeISO();
  return r && r.v && r.v >= hoje ? r.v : U.hojeISO(new Date(Date.now() + 30 * 864e5));
}

// Um lote contado como "não achei" pode ter sido passado para outra caixa do mesmo produto: os que ficam no endereço passam a valer pela validade dele.
async function propagaSumico(t, lote) {
  const v = validadeEfetiva(lote);
  if (v < U.hojeISO()) return;                       // lote já vencido que sumiu: não contamina os outros
  const outros = await t.all('SELECT id, validade, validade_alerta, validade_confirmar FROM lotes WHERE ean=? AND endereco=? AND qtd>0 AND id<>?', [lote.ean, lote.endereco, lote.id]);
  // no lote "a confirmar" a data ainda vai ser trocada: guarda a do sumido mesmo sendo mais longa
  for (const o of outros) if (o.validade_confirmar ? menorData(o.validade_alerta, v) !== o.validade_alerta : v < validadeEfetiva(o)) await t.run('UPDATE lotes SET validade_alerta=? WHERE id=?', [v, o.id]);
}

async function avisos(t, l, tipo, qtd) {
  const w = [];
  const dias = U.diasAte(l.validade);
  if (dias < 0 && ['RECEBIMENTO', 'CONTAGEM', 'AJUSTE'].includes(tipo)) w.push(`Validade já vencida há ${-dias} dia(s)`);
  if (dias > 365 * 5) w.push('Validade a mais de 5 anos — confira o ano digitado');
  if (qtd > 300) w.push(`Quantidade alta (${qtd}) — confira`);
  if (tipo === 'RECEBIMENTO' && dias > 0) {
    const min = await getValidadeMinima(t);
    if (min && dias < min) w.push(`Lote chegou com só ${dias} dia(s) de validade (mínimo da loja: ${min}) — confira com o CD`);
  }
  if (['RECEBIMENTO', 'CONTAGEM'].includes(tipo)) {
    const outros = await t.all('SELECT lote, validade, qtd FROM lotes WHERE ean=? AND endereco=? AND qtd>0 AND id<>? ORDER BY validade', [l.ean, l.endereco, l.id]);
    const maisNovos = outros.filter(o => o.validade > l.validade);
    if (maisNovos.length) w.push(`FEFO: este lote vence ANTES do lote ${maisNovos[0].lote} (${U.brData(maisNovos[0].validade)}) que já está aqui — coloque na frente`);
    const outraVal = await t.all('SELECT DISTINCT validade FROM lotes WHERE ean=? AND lote=? AND validade<>? AND qtd>0', [l.ean, l.lote, l.validade]);
    if (outraVal.length) w.push(`O lote ${l.lote} já existe com validade ${U.brData(outraVal[0].validade)} — confira`);
  }
  return w;
}

// A tela mostra o lote como estava antes dos lançamentos anteriores do mesmo aparelho (etiquetou e depois conferiu, contou e corrigiu,
// tudo com ou sem rede). `depois_de` traz os client_id deles. Do último movimento para trás, todos precisam ser desse aparelho, sem estorno
// nem mudança no meio, até chegar ao carimbo que a tela mostrava. Quantidade igual não prova nada: uma venda de 1 de outra pessoa se confunde com a mudança de 1 da própria.
const idsProprios = d => (Array.isArray(d.depois_de) ? d.depois_de : []).slice(-40).map(String);
const gruposProprios = ids => `(SELECT grupo FROM eventos WHERE client_id IN (${ids.map(() => '?').join(',')}))`;
async function segueOProprio(t, d, lote) {
  const ids = idsProprios(d);
  if (!ids.length || typeof d.atualizado_visto !== 'string') return false;
  const evs = await t.all(`SELECT ts, desfeito, atualizado_antes, qtd_antes, qtd_depois, grupo IN ${gruposProprios(ids)} AS proprio FROM eventos WHERE lote_id=? ORDER BY id DESC LIMIT 40`, [...ids, lote.id]);
  let carimbo = lote.atualizado_em;
  // A tela pode refletir uma quantidade intermediária do próprio aparelho.
  // Se duas pessoas usaram o mesmo horário, o carimbo sozinho não distingue uma venda.
  let saldoConhecido = d.saldo_visto === undefined;
  for (const [i, e] of evs.entries()) {
    if (!e.proprio || e.desfeito || e.ts !== carimbo) return false;
    if (d.saldo_visto === e.qtd_antes || d.saldo_visto === e.qtd_depois) saldoConhecido = true;
    if (e.atualizado_antes === d.atualizado_visto) {
      const anterior = evs[i + 1];
      // Dois movimentos com o mesmo carimbo deixam a origem da leitura ambígua.
      if (anterior && !anterior.proprio && anterior.qtd_antes !== anterior.qtd_depois &&
          anterior.ts === d.atualizado_visto && evs[i + 2]?.ts === anterior.ts) return false;
      return saldoConhecido;
    }
    carimbo = e.atualizado_antes;
  }
  return false;
}

// Mesmo client_id outra vez: devolve o que já foi gravado. Com outro conteúdo, recusa.
async function jaFeito(t, d) {
  const canon = v => Array.isArray(v) ? v.map(canon) : v && typeof v === 'object' ?
    Object.fromEntries(Object.keys(v).sort().map(k=>[k,canon(v[k])])) : v;
  const pedido = d.client_id ? crypto.createHash('sha256').update(JSON.stringify(canon(d))).digest('hex') : null;
  if (d.client_id) {
    const ex = await t.get('SELECT grupo,pedido_hash FROM eventos WHERE client_id = ?', [String(d.client_id)]);
    // Evento gravado antes da assinatura (pedido_hash nulo): a fila antiga continua recebendo "duplicado", como antes da atualização.
    if (ex && ex.pedido_hash && ex.pedido_hash !== pedido) throw new HttpError(409,'Identificador já usado. Confira o lançamento anterior antes de reenviar.');
    if (ex) return { pedido, repetido: { ok: true, duplicado: true, grupo: ex.grupo, avisos: [] } };
  }
  return { pedido };
}

async function leitura(db, d) {
  const res = await txRepete(db, async t => {
    const { pedido, repetido } = await jaFeito(t, d);
    if (repetido) return repetido;
    const tipo = String(d.tipo || '').toUpperCase();
    if (!TIPOS.includes(tipo)) throw new HttpError(400, `tipo deve ser um de ${TIPOS.join(', ')}`);
    const operador = String(d.operador || '').trim();
    if (!operador) throw new HttpError(400, 'informe o operador');
    const ts = d.ts && !isNaN(Date.parse(d.ts)) ? new Date(d.ts).toISOString() : U.agoraISO();
    const recebido = U.agoraISO();
    if (Date.parse(ts) > Date.parse(recebido) + 300000) throw new HttpError(409,'Relógio adiantado. Confira a data e a hora do aparelho.');
    // Mesmo limite da conferência (tsAparelho): lançamento com mais de 31 dias vai para revisão em vez de entrar no histórico.
    if (Date.parse(ts) < Date.parse(recebido) - 31 * 864e5) throw new HttpError(409,'Data do lançamento muito antiga. Confira a data e a hora do aparelho.');
    const grupo = crypto.randomUUID();
    const obs = d.obs ? String(d.obs).slice(0, 300) : null;
    const client_id = d.client_id ? String(d.client_id) : null;

    // Leituras simultâneas são compatíveis. O plano espera pela última leitura,
    // inclusive ao criar um lote que a consulta FOR UPDATE ainda não poderia ver.
    await travaLeitura(t);
    let lote, confirmar = 0, era, enderecoNovo = false, estrutura;
    const plantaAtual = async () => estrutura === undefined ? (estrutura = await estruturaParaLeitura(t)) : estrutura;
    // Quem transfere trava origem e destino de uma vez, por ordem de id: A para B e B para A ao mesmo tempo não se prendem.
    const paraOnde = tipo === 'TRANSFERENCIA' ? U.normEndereco(d.endereco_destino) : '';
    if (d.lote_id && paraOnde) await t.all(`SELECT l.id FROM lotes l WHERE l.id=? OR (l.endereco=? AND (l.ean,l.lote,l.validade) IN (SELECT ean,lote,validade FROM lotes WHERE id=?)) ORDER BY l.id FOR UPDATE`,
      [Number(d.lote_id), paraOnde, Number(d.lote_id)]);
    if (d.lote_id) {
      lote = await t.get('SELECT * FROM lotes WHERE id=? FOR UPDATE', [Number(d.lote_id)]);
      if (!lote) throw new HttpError(404, 'lote não encontrado');
    } else {
      let p = await getProduto(t, d.ean);
      const ean = p ? p.ean : U.normEan(d.ean);
      if (!ean) throw new HttpError(400, 'EAN inválido');
      if (!p) {
        if (!d.nome) throw new HttpError(422, 'EAN não cadastrado — informe o nome para cadastrar');
        p = await upsertProduto(t, { ean, nome: d.nome, preco: d.preco, marca: d.marca, categoria: d.categoria, operador });
      } else if (d.preco !== undefined && d.preco !== null && String(d.preco).trim() !== '') {
        p = await upsertProduto(t, { ean: p.ean, nome: p.nome, preco: d.preco, operador, confirmar: true });   // preço informado na contagem
      }
      let validade = U.parseData(d.validade);
      if (!validade && tipo === 'RECEBIMENTO' && d.validade_confirmar) { validade = await validadeProvisoria(t, ean); confirmar = 1; }
      if (!validade) throw new HttpError(400, 'validade inválida');
      const endereco = U.normEndereco(d.endereco);
      if (tipo !== 'BAIXA' && !endereco && !d.sem_endereco)
        throw new HttpError(400, 'informe o endereço (gôndola-lado-prateleira)');   // sem_endereco: importação da folha de papel
      const nomeLote = U.normLote(d.lote);
      const mapa = endereco && tipo !== 'BAIXA' ? await plantaAtual() : null;
      if (endereco && tipo !== 'BAIXA' && !mapa) exigeEndereco(endereco, null);   // sintaxe original no legado
      if (paraOnde) await t.all('SELECT id FROM lotes WHERE ean=? AND lote=? AND validade=? AND endereco IN (?,?) ORDER BY id FOR UPDATE', [ean, nomeLote, validade, endereco, paraOnde]);
      // Um lote histórico, inclusive num endereço antigo, ainda pode ser saneado pela chave ou pelo ID.
      if (tipo === 'BAIXA' || (mapa && tipo !== 'RECEBIMENTO'))
        lote = await t.get('SELECT * FROM lotes WHERE ean=? AND lote=? AND validade=? AND endereco=? FOR UPDATE', [ean, nomeLote, validade, endereco]);
      if (!lote && tipo === 'BAIXA') throw new HttpError(404, 'lote não encontrado para dar baixa');
      if (!lote) {
        lote = await acharOuCriarLote(t, ean, nomeLote, validade, endereco, ts);
        enderecoNovo = !!mapa;
      }
      era = avisosDe(lote);   // para o desfazer da entrada devolver o que havia
    }
    // o mesmo envio pode ter sido gravado enquanto este esperava a trava do lote
    const gravado = (await jaFeito(t, d)).repetido;
    if (gravado) return gravado;
    // Recusar depois de conferir o reenvio. Se a leitura abriu um lote novo, a transação inteira volta.
    if (lote.endereco && (enderecoNovo || tipo === 'RECEBIMENTO')) {
      const mapa = await plantaAtual();
      if (mapa) exigeEndereco(lote.endereco, mapa);
    }
    if (era) {
      // Lote que mistura unidades de data lida com data por confirmar: a data lida fica no alerta, para a confirmação não apagá-la.
      if (confirmar ? lote.qtd > 0 && !lote.validade_confirmar : tipo === 'RECEBIMENTO' && lote.validade_confirmar && lote.qtd > 0) {
        lote.validade_alerta = menorData(lote.validade_alerta, lote.validade);
        await t.run('UPDATE lotes SET validade_alerta=? WHERE id=?', [lote.validade_alerta, lote.id]);
      }
      if (confirmar) { await t.run('UPDATE lotes SET validade_confirmar=1 WHERE id=?', [lote.id]); lote.validade_confirmar = 1; }
    }

    // Lista montada antes de o layout mudar: o lote (ou, no recebimento, o endereço) que o plano mexeu já não é o que o aparelho mostra.
    const temLayout = typeof d.layout === 'string';
    const layoutAtual = await getLayoutVersao(t);
    if (layoutAtual && (!temLayout || d.layout !== layoutAtual)) {
      // A versão vazia é a lista original. Para versões reconhecidas, só
      // interessam aplicações e estornos posteriores àquela lista.
      let corte = temLayout ? '' : ts;
      if (temLayout && d.layout) {
        const estorno = d.layout.endsWith(':estorno');
        const grupoAnterior = estorno ? d.layout.slice(0, -8) : d.layout;
        const marco = await t.get('SELECT MAX(' + (estorno ? 'estornado_em' : 'ts') + ') AS em FROM eventos WHERE grupo=? AND grupo LIKE \'plano-%\'', [grupoAnterior]);
        corte = marco?.em || await getConfig(t, 'layout_marco:' + d.layout) || '';
      }
      const end = tipo === 'TRANSFERENCIA' ? U.normEndereco(d.endereco_destino)
        : tipo === 'RECEBIMENTO' || !d.lote_id ? lote.endereco : null;
      if (await t.get("SELECT 1 AS x FROM eventos WHERE (lote_id=? OR endereco=?) AND grupo LIKE 'plano-%' AND (ts>? OR estornado_em>?) LIMIT 1", [lote.id, end || null, corte, corte]))
        throw new HttpError(409, 'O layout da loja mudou. Atualize a lista e faça de novo no endereço atual.');
    }

    if (d.retirada) {
      // Validar com a linha bloqueada, antes de gravar a baixa e seu evento.
      const c = d.retirada;
      if (c.saldo !== lote.qtd || c.endereco !== lote.endereco || c.ean !== lote.ean ||
          c.validade !== lote.validade || c.atualizado_em !== lote.atualizado_em)
        throw new HttpError(409, 'O lote mudou. Atualize e confira o saldo antes de retirar.');
      if (lote.validade_confirmar || validadeEfetiva(lote) !== lote.validade ||
          lote.validade > U.hojeISO() || lote.lote === 'S/L')
        throw new HttpError(409, 'Confira a identificação e a validade no estoque.');
      if (!c.codigo || U.normLote(c.codigo) !== lote.lote)
        throw new HttpError(400, 'O lote digitado não corresponde ao selecionado.');
    }
    let qtdAviso = 0;
    if (tipo === 'RECEBIMENTO') {
      const q = inteiro(d.qtd, 'quantidade', { min: 1 });
      qtdAviso = q;
      await aplicar(t, { ts, tipo, lote, delta: q, operador, motivo: d.motivo, obs, client_id, grupo, era });
    } else if (tipo === 'CONTAGEM' || tipo === 'AJUSTE') {
      const q = inteiro(d.qtd, 'quantidade', { min: 0 });
      qtdAviso = q;
      // O saldo da tela é a referência. Aparelhos antigos só têm o horário da
      // contagem. Venda e transferência que chegaram depois exigem nova leitura.
      const mudou = ((d.saldo_visto !== undefined && d.saldo_visto !== lote.qtd) ||
        (d.atualizado_visto !== undefined && d.atualizado_visto !== lote.atualizado_em)) && !await segueOProprio(t, d, lote);
      // Recebimento, ajuste, contagem e "completei outra caixa" contam pela hora em que aconteceram: o que veio antes da
      // contagem já estava na prateleira, mesmo que os dois tenham subido juntos da fila. O que veio depois é mais novo que ela.
      // O que o próprio aparelho lançou antes já está na contagem dele.
      const meus = idsProprios(d), alheio = meus.length ? `AND grupo NOT IN ${gruposProprios(meus)}` : '';
      if (mudou || (d.ts && d.saldo_visto === undefined && await t.get(
        `SELECT 1 AS x FROM eventos WHERE lote_id=? AND grupo NOT LIKE 'plano-%' AND ((tipo IN ('BAIXA','TRANSF_SAIDA','TRANSF_ENTRADA') AND estornado_em>?)
          OR (tipo IN ('AJUSTE','CONTAGEM') AND delta<>0 AND estornado_em>? AND COALESCE(estornado_por,'')<>?)
          OR (((tipo IN ('BAIXA','TRANSF_SAIDA','TRANSF_ENTRADA') AND COALESCE(recebido_em,ts)>?)
            OR ((tipo IN ('RECEBIMENTO','MISTURA_SAIDA','MISTURA_ENTRADA') OR (tipo IN ('AJUSTE','CONTAGEM') AND delta<>0)) AND desfeito=0 AND ts>?)) ${alheio})) LIMIT 1`,
        [lote.id, ts, ts, operador, ts, ts, ...meus])))
        throw new HttpError(409, 'O saldo mudou. Atualize a lista e conte de novo no endereço atual.');
      // Registrar, reduzir ou zerar um saldo histórico é saneamento; aumentar só em endereço que ainda existe.
      if (q > lote.qtd && lote.endereco) {
        const mapa = await plantaAtual();
        if (mapa) exigeEndereco(lote.endereco, mapa, true);
      }
      const antes = lote.qtd, comAvisos = { ...lote };   // o alerta do que sumiu, antes de o zero limpá-lo
      const zerado = avisosDe(lote);
      if (!antes && q) await recuperaAvisos(t, lote);
      await aplicar(t, { ts, tipo, lote, novaQtd: q, operador, motivo: d.motivo, obs, client_id, grupo, era: zerado });
      if (tipo === 'CONTAGEM' && antes > 0 && q === 0) await propagaSumico(t, comAvisos);
    } else if (tipo === 'BAIXA') {
      const q = inteiro(d.qtd, 'quantidade', { min: 1 });
      if (!d.motivo || !MOTIVOS_BAIXA.includes(d.motivo)) throw new HttpError(400, `motivo da baixa: ${MOTIVOS_BAIXA.join(', ')}`);
      const causa = C.validarCausa(d.motivo, d.causa);
      await aplicar(t, { ts, tipo, lote, delta: -q, operador, motivo: d.motivo, causa, obs, client_id, grupo });
    } else if (tipo === 'ETIQUETA') {
      // registra que o operador colou a etiqueta de desconto neste lote (não mexe no saldo)
      if (!d.lote_id) throw new HttpError(400, 'informe o lote');
      const pct = inteiro(d.desconto, 'desconto', { min: 1 });
      if (pct > 100) throw new HttpError(400, 'desconto inválido');
      const rotulo = rotuloEtiqueta(pct);
      await aplicar(t, { ts, tipo, lote, delta: 0, operador, motivo: rotulo, obs, client_id, grupo, acao: rotulo });
    } else if (tipo === 'TRANSFERENCIA') {
      const q = inteiro(d.qtd, 'quantidade', { min: 1 });
      const destino = U.normEndereco(d.endereco_destino);
      if (!destino) throw new HttpError(400, 'informe o endereço de destino');
      exigeEndereco(destino, await plantaAtual());
      if (destino === lote.endereco) throw new HttpError(400, 'destino igual à origem');
      const origem = { ...lote };
      await aplicar(t, { ts, tipo: 'TRANSF_SAIDA', lote, delta: -q, operador, motivo: destino, obs, client_id, grupo });
      const dest = await acharOuCriarLote(t, lote.ean, lote.lote, lote.validade, destino, ts);
      await aplicar(t, { ts, tipo: 'TRANSF_ENTRADA', lote: dest, delta: q, operador, motivo: lote.endereco, obs, grupo, de: origem });
      lote = dest;
    }
    const atual = await t.get('SELECT * FROM lotes WHERE id=?', [lote.id]);
    await t.run('UPDATE eventos SET recebido_em=?, pedido_hash=? WHERE grupo=?',[recebido,pedido,grupo]);
    const w = await avisos(t, atual, tipo, qtdAviso);
    const p = await getProduto(t, atual.ean);
    return { ok: true, grupo, avisos: w, _lote: { ...atual, nome: p?.nome, preco: p?.preco, marca: p?.marca, categoria: p?.categoria } };
  });
  if (res._lote) {
    res.lote = enrich(res._lote, await getFaixas(db), U.hojeISO()); delete res._lote;
    await require('./ciclo/ensaio').marcarDescontos(db, [res.lote], rotuloEtiqueta);
  }
  return res;
}

// "Completei outra caixa": parte de um lote foi para outra caixa do mesmo produto; o destino passa a valer pela validade mais curta.
async function misturar(db, d) {
  const q = inteiro(d.qtd, 'quantidade', { min: 1 });
  const operador = String(d.operador || '').trim();
  if (!operador) throw new HttpError(400, 'informe o operador');
  const client_id = d.client_id ? String(d.client_id) : null;
  return txRepete(db, async t => {
    const { pedido, repetido } = await jaFeito(t, d);
    if (repetido) return repetido;
    await travaLeitura(t);
    const dois = await t.all('SELECT * FROM lotes WHERE id IN (?,?) ORDER BY id FOR UPDATE', [Number(d.origem_id), Number(d.destino_id)]);   // sempre na mesma ordem
    const gravado = (await jaFeito(t, d)).repetido;   // o mesmo envio pode ter sido gravado enquanto este esperava a trava
    if (gravado) return gravado;
    const o = dois.find(l => l.id === Number(d.origem_id)), de = dois.find(l => l.id === Number(d.destino_id));
    if (!o || !de) throw new HttpError(404, 'lote não encontrado');
    if (o.id === de.id) throw new HttpError(400, 'origem e destino são o mesmo lote');
    if (o.ean !== de.ean) throw new HttpError(400, 'os lotes são de produtos diferentes');
    if (de.endereco && o.endereco !== de.endereco) {
      const mapa = await estruturaParaLeitura(t);
      if (mapa) exigeEndereco(de.endereco, mapa);
    }
    // Mesmo critério da lista de retirada: validade efetiva até hoje. Vencido não vai para outra caixa.
    if (U.diasAte(validadeEfetiva(o)) <= 0) throw new HttpError(409, 'Essa unidade está vencida e não pode completar outra caixa. Faça a retirada dela.', { vencido: true });
    const ts = U.agoraISO(), grupo = crypto.randomUUID(), origem = { ...o };
    await aplicar(t, { ts, tipo: 'MISTURA_SAIDA', lote: o, delta: -q, operador, motivo: 'completou o lote ' + de.lote, client_id, grupo });
    await aplicar(t, { ts, tipo: 'MISTURA_ENTRADA', lote: de, delta: q, operador, motivo: 'veio do lote ' + o.lote, grupo, de: origem });
    await t.run('UPDATE eventos SET recebido_em=?, pedido_hash=? WHERE grupo=?', [ts, pedido, grupo]);
    return { ok: true, grupo, validade_alerta: validadeEfetiva(de) };
  });
}

// Confirma a validade de um lote que entrou "a confirmar". Se já existir o mesmo lote com essa validade, as unidades se juntam a ele.
async function confirmarValidade(db, d) {
  const nova = U.parseData(d.validade);
  if (!nova) throw new HttpError(400, 'validade inválida');
  const operador = String(d.operador || '').trim();
  if (!operador) throw new HttpError(400, 'informe o operador');
  return txRepete(db, async t => {
    await travaLeitura(t);
    const l = await t.get('SELECT * FROM lotes WHERE id=? FOR UPDATE', [Number(d.lote_id)]);
    if (!l) throw new HttpError(404, 'lote não encontrado');
    if (!l.validade_confirmar) throw new HttpError(400, 'este lote não está marcado como validade a confirmar');
    const ts = U.agoraISO(), grupo = crypto.randomUUID();
    const igual = await t.get('SELECT * FROM lotes WHERE ean=? AND lote=? AND validade=? AND endereco=? AND id<>? FOR UPDATE', [l.ean, l.lote, nova, l.endereco, l.id]);
    if (igual) {
      const q = l.qtd, origem = { ...l, validade: nova, validade_confirmar: 0 };   // a data destas unidades acabou de ser confirmada; o alerta de mistura vai junto
      await aplicar(t, { ts, tipo: 'AJUSTE', lote: l, delta: -q, operador, motivo: 'Validade confirmada (juntou ao lote existente)', grupo });
      await aplicar(t, { ts, tipo: 'AJUSTE', lote: igual, delta: q, operador, motivo: 'Validade confirmada (veio do lote a confirmar)', grupo, de: q ? origem : undefined });
      await t.run('UPDATE lotes SET validade_confirmar=0 WHERE id=?', [l.id]);
      return { ok: true, grupo, lote_id: igual.id };
    }
    // o alerta que veio de mistura continua se for mais curto que a data confirmada
    const alerta = l.validade_alerta && l.validade_alerta < nova ? l.validade_alerta : null;
    await t.run('UPDATE lotes SET validade=?, validade_confirmar=0, validade_alerta=?, atualizado_em=? WHERE id=?', [nova, alerta, ts, l.id]);
    Object.assign(l, { validade: nova, validade_alerta: alerta, validade_confirmar: 0 });
    await aplicar(t, { ts, tipo: 'AJUSTE', lote: l, delta: 0, operador, motivo: 'Validade confirmada', grupo });
    return { ok: true, grupo, lote_id: l.id };
  });
}

// Contagem só por EAN no endereço (sem dizer o lote): se faltar produto, a falta é atribuída ao lote de validade mais LONGA,
// para os lotes que vencem primeiro continuarem aparecendo nos alertas até alguém conferir.
async function ajusteTotal(db, d) {
  const ean = U.normEan(d.ean), endereco = U.normEndereco(d.endereco);
  if (!ean || !endereco) throw new HttpError(400, 'informe o EAN e o endereço');
  const total = inteiro(d.qtd_total, 'quantidade', { min: 0 });
  const operador = String(d.operador || '').trim();
  if (!operador) throw new HttpError(400, 'informe o operador');
  return txRepete(db, async t => {
    await travaLeitura(t);
    const lotes = await t.all('SELECT * FROM lotes WHERE ean=? AND endereco=? AND qtd>0 ORDER BY validade DESC, id FOR UPDATE', [ean, endereco]);
    // vale a validade com o alerta; depois dos lotes de data lida perde o "a confirmar", e o vencido é o último: não pode sumir da retirada
    const hoje = U.hojeISO(), vez = l => (validadeEfetiva(l) <= hoje ? 2 : Number(l.validade_confirmar) ? 1 : 0);
    lotes.sort((a, b) => vez(a) - vez(b) ||
      validadeEfetiva(b).localeCompare(validadeEfetiva(a)) || !!a.validade_alerta - !!b.validade_alerta);
    const soma = lotes.reduce((s, l) => s + l.qtd, 0);
    if (total > soma) throw new HttpError(409, 'há mais produto do que o sistema tem (' + soma + '): informe o lote para lançar a diferença');
    let falta = soma - total; const ts = U.agoraISO(), grupo = crypto.randomUUID(), ajustes = [];
    for (const l of lotes) {
      if (!falta) break;
      const tira = Math.min(l.qtd, falta);
      await aplicar(t, { ts, tipo: 'CONTAGEM', lote: l, novaQtd: l.qtd - tira, operador, motivo: 'Contagem por EAN: falta atribuída ao lote de validade mais longa', grupo });
      ajustes.push({ lote_id: l.id, lote: l.lote, validade: l.validade, tirou: tira }); falta -= tira;
    }
    return { ok: true, grupo, antes: soma, depois: total, ajustes };
  });
}

// Lançamentos que mexem na validade de outros lotes não têm reversão completa: o desfazer recusa em vez de devolver falso sucesso.
const mudaValidade = e => /^Validade confirmada/.test(e.motivo || '') || e.tipo.startsWith('MISTURA') ||
  (e.tipo === 'CONTAGEM' && e.qtd_antes > e.qtd_depois && (e.qtd_depois === 0 || e.motivo === 'Validade: não achei'));
const MSG_VALIDADE = 'Esta operação pode ter alterado a validade de outros lotes. Confira o estoque antes de corrigir.';

async function desfazer(db, grupo, autor = 'LOCAL') {
  if (/^plano-/.test(String(grupo))) throw new HttpError(409, 'Esta mudança veio do layout da loja. Para voltar atrás, use “Estornar” na tela Layout.');
  return txRepete(db, async t => {
    await travaLeitura(t);
    const evs = await t.all('SELECT * FROM eventos WHERE grupo=? AND desfeito=0 AND historico=0 ORDER BY id DESC FOR UPDATE', [String(grupo)]);
    if (!evs.length) throw new HttpError(404, 'nada para desfazer neste lançamento');
    if (evs.some(mudaValidade)) throw new HttpError(409, MSG_VALIDADE);
    await t.all(`SELECT id FROM lotes WHERE id IN (${evs.map(() => '?').join(',')}) ORDER BY id FOR UPDATE`, evs.map(e => e.lote_id));
    let levar = null, mapa;   // aviso que surgiu no destino depois de uma transferência: volta junto com as unidades
    for (const e of evs) {
      const l = await t.get('SELECT * FROM lotes WHERE id=? FOR UPDATE', [e.lote_id]);
      if (!l) throw new HttpError(409,'Lote original indisponível.');
      const novo = l.qtd - e.delta;
      if (novo < 0) throw new HttpError(409, 'não dá para desfazer: o saldo já mudou depois deste lançamento');
      // A estrutura pode ter mudado depois que o último produto saiu. O estorno comum não recria esse endereço.
      // Se houver duas pernas, a recusa desfaz a transação inteira, antes de confirmar qualquer volta de estoque.
      if (novo > l.qtd && l.endereco) {
        if (mapa === undefined) mapa = await estruturaParaLeitura(t);
        if (mapa) exigeEndereco(l.endereco, mapa, true);
      }
      const [antes, depois] = e.aviso ? JSON.parse(e.aviso) : [];   // evento antigo não tem
      let n = avisosDe(l);
      await t.run('UPDATE eventos SET desfeito=1, estornado_por=?, estornado_em=? WHERE id=?', [autor,U.agoraISO(),e.id]);
      if (e.tipo === 'ETIQUETA') {
        // volta para a etiqueta anterior, se houver; outra igual colada depois ainda vale e fica
        if (l.acao === e.motivo && !await t.get("SELECT 1 AS x FROM eventos WHERE lote_id=? AND tipo='ETIQUETA' AND desfeito=0 AND motivo=? AND id>? LIMIT 1", [l.id, e.motivo, e.id])) {
          const ant = antes ? { motivo: antes.acao } : await t.get(`SELECT motivo FROM eventos WHERE lote_id=? AND tipo='ETIQUETA' AND desfeito=0 ORDER BY id DESC LIMIT 1`, [l.id]);
          n.acao = ant ? ant.motivo : null;
          // a etiqueta de antes pode ter sido desfeita fora de ordem: volta até uma que ainda vale
          const velhas = antes ? await t.all("SELECT motivo, desfeito, aviso FROM eventos WHERE lote_id=? AND tipo='ETIQUETA' AND id<? ORDER BY id DESC", [l.id, e.id]) : [];
          for (const [i, x] of velhas.entries()) {
            if (x.motivo !== n.acao) continue;
            if (!x.desfeito) break;
            if (!x.aviso) { n.acao = velhas.slice(i + 1).find(y => !y.desfeito)?.motivo || null; break; }   // antiga, sem registro
            n.acao = JSON.parse(x.aviso)[0].acao;
          }
        }
      } else if (antes && e.delta > 0) {
        // só tira o que este lançamento trouxe se nada aconteceu com o lote depois dele (inclusive um "não achei" ao lado)
        const intocado = l.atualizado_em === e.ts && n.alerta === depois.alerta && n.confirmar === depois.confirmar && n.acao === depois.acao &&
          !await t.get(`SELECT 1 AS x FROM eventos WHERE desfeito=0 AND id>? AND (lote_id=? OR (ean=? AND endereco=? AND tipo='CONTAGEM' AND qtd_depois<qtd_antes)) LIMIT 1`, [e.id, l.id, e.ean, e.endereco]);
        if (intocado) n = { ...antes };
        else if (e.tipo === 'TRANSF_ENTRADA') levar = { alerta: n.alerta !== depois.alerta ? n.alerta : null, confirmar: n.confirmar > depois.confirmar ? 1 : 0 };
      } else if (!antes && e.tipo === 'TRANSF_ENTRADA') {
        levar = { alerta: n.alerta, confirmar: n.confirmar };   // transferência antiga: sem registro, o aviso do destino volta junto
      } else if (e.delta < 0) {
        // as unidades voltam com o alerta que tinham e com o que o lote perdeu ao zerar depois que elas saíram
        n.alerta = menorData(n.alerta, antes?.alerta);
        // data confirmada neste mesmo lote depois da saída vale também para as unidades que voltam
        if (antes?.confirmar && !await t.get("SELECT 1 AS x FROM eventos WHERE lote_id=? AND desfeito=0 AND motivo='Validade confirmada' AND id>? LIMIT 1", [l.id, e.id])) n.confirmar = 1;
        for (const z of await t.all('SELECT aviso, qtd_depois FROM eventos WHERE lote_id=? AND id>? AND aviso IS NOT NULL', [l.id, e.id])) {
          const [za, zd] = JSON.parse(z.aviso);
          if (z.qtd_depois === 0) n.alerta = menorData(n.alerta, za.alerta);
          // o lote virou "a confirmar" depois que elas saíram: a data lida delas não pode sumir na confirmação
          if (!za.confirmar && zd.confirmar) n.alerta = menorData(n.alerta, l.validade);
        }
      }
      if (e.tipo === 'TRANSF_SAIDA' && levar) { n.alerta = menorData(n.alerta, levar.alerta); n.confirmar = Math.max(n.confirmar, levar.confirmar); }
      if (novo === 0) n.alerta = null;
      await t.run('UPDATE lotes SET qtd=?, atualizado_em=? WHERE id=?', [novo, U.agoraISO(), l.id]);
      await gravaAvisos(t, l.id, n);
    }
    return { ok: true, desfeitos: evs.length };
  });
}

// ---------- consultas ----------
// só CONTAGEM (conferência de verdade): igual à Cobertura de validade; a carga da planilha (IMPORT) não vale como conferido
const ultimasContagensPor = async db => new Map((await db.all("SELECT DISTINCT ON (endereco) endereco, ts, operador FROM eventos WHERE tipo = 'CONTAGEM' AND desfeito=0 ORDER BY endereco, ts DESC, id DESC")).map(r => [r.endereco, { ts: r.ts, por: r.operador }]));
const ultimasContagens = async db => new Map((await db.all(`SELECT endereco, MAX(ts) ts FROM eventos WHERE tipo IN ('CONTAGEM','IMPORT') AND desfeito=0 GROUP BY endereco`)).map(r => [r.endereco, r.ts]));

async function enderecos(db) {
  const [rows, cont] = await Promise.all([
    db.all(`SELECT l.endereco, COUNT(*) lotes, SUM(l.qtd) qtd, SUM(l.qtd * COALESCE(p.preco,0)) valor
      FROM lotes l LEFT JOIN produtos p ON p.ean=l.ean WHERE l.qtd>0 GROUP BY l.endereco ORDER BY l.endereco`),
    ultimasContagens(db),
  ]);
  return rows.map(r => ({ ...r, gondola: U.gondola(r.endereco), ultima_contagem: cont.get(r.endereco) || null }));
}

async function esperadoNoEndereco(db, end) {
  const endereco = U.normEndereco(end);
  const layout = await getLayoutVersao(db);      // antes dos itens, pelo mesmo motivo de infoProduto
  const [itens, ult] = await Promise.all([lotesAtivos(db, { endereco }), db.get(`SELECT MAX(ts) ts FROM eventos WHERE endereco=? AND tipo IN ('CONTAGEM','IMPORT') AND desfeito=0`, [endereco])]);
  return { endereco, endereco_ok: U.parseEndereco(endereco).valido, ultima_contagem: ult?.ts || null, itens, layout };
}

// Perda potencial evitada, ACUMULADA desde o início, na mesma lógica da planilha original (Dashboard: soma da "Perda Potencial" das linhas "✅ Vendido").
// Para cada unidade vendida, vale a perda potencial que ela teria HOJE se ainda estivesse na prateleira: valor × desconto da faixa do prazo (50%, 20% ou 30%),
// e o valor inteiro se a validade já passou. Entram duas fontes: (1) as baixas por Venda feitas no app e (2) os lotes da planilha antiga marcados
// "✅ Vendido" que ainda estão no estoque (legado: somem daqui quando forem baixados). Venda feita depois da validade não conta. Sem preço: só unidades.
// `dias` só recorta o que aparece em `ultimos` (por padrão 30).
// `todos`: lotesAtivos já lidos por quem chama (o resumo), para não ler duas vezes.
async function evitada(db, { dias = 30, todos = null } = {}) {
  dias = [7, 30, 90].includes(+dias) ? +dias : 30;
  const faixas = await getFaixas(db), hoje = U.hojeISO(), de = U.hojeISO(new Date(Date.now() - (dias - 1) * 864e5));
  const perdaHoje = (validade, preco, nome, categoria, q) => {
    const d = U.diasAte(validade, hoje);
    const f = classificar(d, faixas), pct = d <= 0 ? 100 : descontoPct(f, ehRacao(nome, categoria), categoria);
    if (d > 0 && !(f.peso > 0 && pct > 0)) return null;                // longe do vencimento: nada a evitar
    return { fracao: d <= 0 ? 1 : pct / 100, status: f.status, cor: f.cor, valor: preco === null || preco === undefined ? null : Number(preco) * q };
  };
  const evs = await db.all(`SELECT e.ts, e.validade, e.delta, e.historico, e.motivo, p.nome, p.preco, p.categoria FROM eventos e LEFT JOIN produtos p ON p.ean = e.ean
    WHERE e.tipo='BAIXA' AND e.motivo IN ('Venda','Liquidação') AND e.desfeito=0`);
  const desc = { unidades: 0, recuperado: 0, desconto: 0 };
  const faixa = new Map();
  let total = 0, vendidoRisco = 0, unidades = 0, unidadesRisco = 0, semPreco = 0, uEv = 0, uAtual = { evitada: 0, unidades: 0 };
  const soma = (p, q, ev) => { const x = faixa.get(p.status) || { status: p.status, cor: p.cor, qtd: 0, evitada: 0 }; x.qtd += q; x.evitada += ev; faixa.set(p.status, x); };
  for (const e of evs) {
    const q = -Number(e.delta), dia = U.hojeISO(new Date(e.ts));
    unidades += q; uEv += q;
    if (!e.historico && dia > e.validade) continue;                    // vendido depois de vencer: não evitou nada
    const p = perdaHoje(e.validade, e.preco, e.nome, e.categoria, q);
    if (!p) continue;
    unidadesRisco += q;
    if (p.valor === null) { semPreco += q; continue; }
    if (e.motivo !== 'Venda') {                                       // vendido com desconto: não evitou a perda; o desconto concedido é custo, o resto foi recuperado
      desc.unidades += q; desc.desconto += p.valor * p.fracao; desc.recuperado += p.valor * (1 - p.fracao);
      continue;
    }
    const ev = p.valor * p.fracao;
    total += ev; vendidoRisco += p.valor; soma(p, q, ev);
    if (dia >= de) { uAtual.evitada += ev; uAtual.unidades += q; }
  }
  // legado da planilha antiga: lotes ainda no estoque marcados como vendidos
  const leg = { lotes: 0, unidades: 0, evitada: 0 };
  for (const l of todos || await lotesAtivos(db)) {
    if (!/vendido/i.test(l.acao || '')) continue;
    leg.lotes++; leg.unidades += l.qtd;
    if (l.perda) { leg.evitada += l.perda; total += l.perda; soma({ status: l.status, cor: l.cor }, l.qtd, l.perda); }
  }
  return { dias, de, ate: hoje, evitada: +total.toFixed(2), vendido_em_risco: +vendidoRisco.toFixed(2), unidades, unidades_risco: unidadesRisco, sem_preco_un: semPreco,
    ultimos: { dias, evitada: +uAtual.evitada.toFixed(2), unidades: uAtual.unidades },
    com_desconto: { unidades: desc.unidades, recuperado: +desc.recuperado.toFixed(2), desconto: +desc.desconto.toFixed(2) },
    legado: { lotes: leg.lotes, unidades: leg.unidades, evitada: +leg.evitada.toFixed(2) },
    por_faixa: [...faixa.values()].map(x => ({ ...x, evitada: +x.evitada.toFixed(2) })).sort((a, b) => b.evitada - a.evitada) };
}

// Série diária para os KPIs: fotos registradas (lib/snapshots) a partir do dia seguinte à limpeza dos lotes vendidos (antes disso os valores
// não são comparáveis) e, no fim, o ponto de hoje calculado ao vivo. Com menos de 2 pontos a tela não mostra tendência.
async function tendencia(db, todos, hoje) {
  const Snap = require('./snapshots');
  let desde = U.hojeISO(new Date(Date.now() - 29 * 864e5));
  const mig = await db.get("SELECT valor FROM config WHERE chave='migracao_vendidos'");
  if (mig) {
    try {
      const q = JSON.parse(mig.valor).quando;
      if (q) { const dia = U.hojeISO(new Date(q)); const prox = new Date(Date.parse(dia + 'T12:00:00Z') + 864e5).toISOString().slice(0, 10); if (prox > desde) desde = prox; }
    } catch { /* config ilegível: usa a janela padrão */ }
  }
  const fotos = (await Snap.listar(db, desde)).filter(s => s.data < hoje)
    .map(s => ({ data: s.data, valor_total: Number(s.valor_total), valor_risco: Number(s.valor_risco), vencido_valor: Number(s.vencido_valor), vencido_lotes: Number(s.vencido_lotes) }));
  const h = Snap.calcular(todos);
  return { desde, pontos: [...fotos, { data: hoje, valor_total: h.valor_total, valor_risco: h.valor_risco, vencido_valor: h.vencido_valor, vencido_lotes: h.vencido_lotes }] };
}

// Cobertura de validade: quanto do estoque (em R$) está em módulos (endereços) conferidos nos últimos `dias` dias, e a fila de módulos a conferir.
// Só conta conferência de verdade (Validade ou contagem), não a carga inicial. Prioridade = valor do módulo × dias sem conferir (nunca = 120).
const ultimasConferencias = async db => new Map((await db.all("SELECT DISTINCT ON (endereco) endereco, ts, operador FROM eventos WHERE tipo = 'CONTAGEM' AND desfeito = 0 AND historico = 0 AND endereco <> '' ORDER BY endereco, ts DESC, id DESC"))
  .map(r => [r.endereco, { ts: r.ts, por: r.operador }]));

function coberturaEFila(todos, conf, setores, hoje, { dias = 30, limite = 10 } = {}) {
  const r2 = n => +n.toFixed(2);
  const mods = new Map();
  for (const l of todos) {
    if (!l.endereco) continue;
    const m = mods.get(l.endereco) || { endereco: l.endereco, lotes: 0, valor: 0, risco: 0 };
    m.lotes++; m.valor += l.valor || 0; if (l.peso > 0) m.risco += l.valor || 0;
    mods.set(l.endereco, m);
  }
  const respDe = end => { const p = U.parseEndereco(end); const x = p.lado && setores[p.gondola] && setores[p.gondola][p.lado]; return x ? x.resp : []; };
  let vTot = 0, vOk = 0, nOk = 0, lTot = 0, lOk = 0;
  const fila = [], pessoas = new Map();
  for (const m of mods.values()) {
    const c = conf.get(m.endereco), d = c ? Math.max(0, U.diasAte(hoje, U.hojeISO(new Date(c.ts)))) : null, ok = d !== null && d <= dias, resp = respDe(m.endereco);
    vTot += m.valor; lTot += m.lotes;
    if (ok) { vOk += m.valor; nOk++; lOk += m.lotes; }
    for (const nome of resp) { const p = pessoas.get(nome) || { nome, modulos: 0, ok: 0, valor: 0, valor_ok: 0 }; p.modulos++; p.valor += m.valor; if (ok) { p.ok++; p.valor_ok += m.valor; } pessoas.set(nome, p); }
    if (!ok) fila.push({ endereco: m.endereco, gondola: U.gondola(m.endereco), lotes: m.lotes, valor: r2(m.valor), risco: r2(m.risco), dias: d, ultima_por: c ? c.por : null, resp, prioridade: m.valor * Math.min(d === null ? 120 : d, 120) });
  }
  fila.sort((a, b) => b.prioridade - a.prioridade || a.endereco.localeCompare(b.endereco));
  return {
    cobertura: { dias, modulos: mods.size, modulos_ok: nOk, lotes: lTot, lotes_ok: lOk, valor: r2(vTot), valor_ok: r2(vOk), pct_valor: vTot ? +(vOk / vTot * 100).toFixed(1) : 0, pct_modulos: mods.size ? +(nOk / mods.size * 100).toFixed(1) : 0 },
    fila_conferencia: fila.slice(0, limite).map(({ prioridade, ...x }) => x),
    cobertura_pessoas: [...pessoas.values()].map(p => ({ ...p, valor: r2(p.valor), valor_ok: r2(p.valor_ok), pct_valor: p.valor ? +(p.valor_ok / p.valor * 100).toFixed(1) : 0, pct_modulos: +(p.ok / p.modulos * 100).toFixed(1) })).sort((a, b) => a.pct_valor - b.pct_valor || b.valor - a.valor),
  };
}

async function resumo(db) {
  const [faixas, todos, cont, conf, setoresCfg] = await Promise.all([getFaixas(db), lotesAtivos(db), ultimasContagens(db), ultimasConferencias(db), getSetores(db)]);
  const hoje = U.hojeISO();
  await require('./snapshots').registrarSeguro(db, todos, hoje);   // foto diária para o briefing semanal
  const porStatus = faixas.map(f => ({ status: f.status, cor: f.cor, lotes: 0, qtd: 0, valor: 0, perda: 0 }));
  const idx = new Map(porStatus.map((s, i) => [s.status, i]));
  const marca = new Map(), muro = new Map(), invalidos = new Map();
  const ym0 = hoje.slice(0, 7);
  const meses = [];
  for (let i = 0; i < 12; i++) meses.push(new Date(Date.UTC(+hoje.slice(0, 4), +hoje.slice(5, 7) - 1 + i, 1)).toISOString().slice(0, 7));
  const dq = { sem_preco: 0, sem_endereco: 0, endereco_fora_padrao: 0, sem_cadastro: 0, vencidos_em_estoque: 0, produtos_sem_preco: new Set(todos.filter(r => r.preco === null || r.preco === undefined).map(r => r.ean)).size };
  let valorTotal = 0, itens = 0, perdaTotal = 0, valorRisco = 0;
  for (const r of todos) {
    const s = porStatus[idx.get(r.status)];
    s.lotes++; s.qtd += r.qtd; s.valor += r.valor || 0; s.perda += r.perda || 0;
    valorTotal += r.valor || 0; itens += r.qtd; perdaTotal += r.perda || 0;
    if (r.peso > 0) valorRisco += r.valor || 0;
    const m = r.marca || '(sem marca)';
    const mm = marca.get(m) || { marca: m, lotes: 0, qtd: 0, valor: 0, perda: 0 };
    mm.lotes++; mm.qtd += r.qtd; mm.valor += r.valor || 0; mm.perda += r.perda || 0;
    marca.set(m, mm);
    const ym = r.validade.slice(0, 7);
    const chave = r.dias <= 0 ? 'Vencidos' : (ym0 <= ym && meses.includes(ym) ? ym : 'Depois');
    const mu = muro.get(chave) || { chave, lotes: 0, qtd: 0, valor: 0 };
    mu.lotes++; mu.qtd += r.qtd; mu.valor += r.valor || 0;
    muro.set(chave, mu);
    if (r.preco === null || r.preco === undefined) dq.sem_preco++;
    if (!r.endereco) dq.sem_endereco++;
    else if (!r.endereco_ok) { dq.endereco_fora_padrao++; invalidos.set(r.endereco, (invalidos.get(r.endereco) || 0) + 1); }
    if (!r.nome) dq.sem_cadastro++;
    if (r.dias <= 0) dq.vencidos_em_estoque++;
  }
  const ultGond = new Map();
  for (const [end, ts] of cont) {
    const g = U.gondola(end);
    if (g && (!ultGond.has(g) || ultGond.get(g) < ts)) ultGond.set(g, ts);
  }
  const ordemMuro = ['Vencidos', ...meses, 'Depois'];
  return {
    hoje,
    totais: { lotes: todos.length, produtos: new Set(todos.map(r => r.ean)).size, itens, valor: +valorTotal.toFixed(2), valor_em_risco: +valorRisco.toFixed(2), perda_potencial: +perdaTotal.toFixed(2) },
    por_status: porStatus.map(s => ({ ...s, valor: +s.valor.toFixed(2), perda: +s.perda.toFixed(2) })),
    muro: ordemMuro.map(k => muro.get(k) || { chave: k, lotes: 0, qtd: 0, valor: 0 }).map(m => ({ ...m, valor: +m.valor.toFixed(2) })),
    marcas: [...marca.values()].sort((a, b) => b.perda - a.perda || b.valor - a.valor).slice(0, 12).map(m => ({ ...m, valor: +m.valor.toFixed(2), perda: +m.perda.toFixed(2) })),
    evitada: await evitada(db, { dias: 30, todos }),
    tendencia: await tendencia(db, todos, hoje),
    ...coberturaEFila(todos, conf, setoresCfg, hoje),
    qualidade: { ...dq, enderecos_fora_padrao: [...invalidos].map(([endereco, lotes]) => ({ endereco, lotes })).sort((a, b) => b.lotes - a.lotes).slice(0, 8) },
  };
}

// Mapa de calor: agrega por gôndola → célula (lado + prateleira). Células existentes: A1..A5, B1..B5, ponta F/C (com ou sem prateleira).
// `resumo`: sem a lista de itens de cada célula (e sem o rastro que só ela usa); os totais são os mesmos.
async function mapa(db, { resumo = false } = {}) {
  const [todos, cont, layout, setores, dimensoes, gondolas_cfg] = await Promise.all([lotesAtivos(db, { rastro: !resumo }), ultimasContagensPor(db), getLayout(db), getSetores(db), getDimensoes(db), getGondolasCfg(db)]);
  const hoje = U.hojeISO();
  const gond = new Map();
  const semLocal = { lotes: 0, qtd: 0, valor: 0, risco: 0, enderecos: new Map() };
  const novaCelula = (chave, lado, nivel) => ({ chave, lado, nivel, lotes: 0, qtd: 0, valor: 0, risco: 0, perda: 0, vencidos: 0, criticos: 0, min_dias: null, pior: null, cor: null, pior_peso: -1, ultima_contagem: null, itens: [], enderecos: new Set() });
  for (const l of todos) {
    const p = U.parseEndereco(l.endereco);
    if (p.gondola === undefined || p.gondola < 1 || p.gondola > U.GONDOLA_MAX) {
      semLocal.lotes++; semLocal.qtd += l.qtd; semLocal.valor += l.valor || 0; if (l.peso > 0) semLocal.risco += l.valor || 0;
      const k = l.endereco || '(vazio)'; semLocal.enderecos.set(k, (semLocal.enderecos.get(k) || 0) + 1);
      continue;
    }
    const g = gond.get(p.gondola) || { id: p.gondola, lotes: 0, qtd: 0, valor: 0, risco: 0, perda: 0, vencidos: 0, criticos: 0, min_dias: null, pior: null, cor: null, pior_peso: -1, dias_sem_ronda: null, celulas: new Map() };
    gond.set(p.gondola, g);
    const chave = p.tipo === 'face' ? `${p.lado}-${p.nivel}` : p.tipo === 'pallet' ? `P${p.nivel}` : p.tipo === 'ponta' ? (p.nivel ? `${p.lado}-${p.nivel}` : p.lado) : 'geral';
    const c = g.celulas.get(chave) || novaCelula(chave, p.tipo === 'gondola' ? null : p.lado, p.nivel);
    g.celulas.set(chave, c);
    for (const alvo of [c, g]) {
      if (l.valor == null) alvo.sem_preco = (alvo.sem_preco || 0) + 1;
      alvo.lotes++; alvo.qtd += l.qtd; alvo.valor += l.valor || 0; alvo.perda += l.perda || 0;
      if (l.peso > 0) alvo.risco += l.valor || 0;
      if (l.dias <= 0) alvo.vencidos++;
      if (l.peso >= 4) alvo.criticos++;
      if (alvo.min_dias === null || l.dias < alvo.min_dias) { alvo.min_dias = l.dias; alvo.pior = l.status; alvo.cor = l.cor; alvo.pior_peso = l.peso; }
    }
    c.enderecos.add(l.endereco);
    if (!resumo) c.itens.push({ id: l.id, nome: l.nome, ean: l.ean, lote: l.lote, qtd: l.qtd, validade: l.validade, dias: l.dias, status: l.status, cor: l.cor, desconto: l.desconto, valor: l.valor, etiquetar: l.etiquetar, por: l.colocado_por, em: l.colocado_em, tp: l.colocado_tipo });
  }
  const gondolas = [...gond.values()].sort((a, b) => a.id - b.id).map(g => {
    let pior = null;
    const celulas = [...g.celulas.values()].map(c => {
      let ts = null, por = null;
      for (const e of c.enderecos) { const t = cont.get(e); if (t && (!ts || t.ts > ts)) { ts = t.ts; por = t.por; } }
      const dias = ts ? U.diasAte(hoje, ts.slice(0, 10)) : null;
      if (c.lotes && (dias === null ? 9999 : dias) > (pior ?? -1)) pior = dias === null ? 9999 : dias;
      c.itens.sort((a, b) => a.dias - b.dias);
      return { chave: c.chave, lado: c.lado, nivel: c.nivel, lotes: c.lotes, qtd: c.qtd, valor: +c.valor.toFixed(2), risco: +c.risco.toFixed(2), perda: +c.perda.toFixed(2), vencidos: c.vencidos, criticos: c.criticos,
        min_dias: c.min_dias, pior: c.pior, cor: c.cor, pior_peso: c.pior_peso, ultima_contagem: ts, ultima_por: por, dias_sem_ronda: dias, ...(resumo ? {} : { itens: c.itens }) };
    });
    return { id: g.id, lotes: g.lotes, sem_preco: g.sem_preco || 0, qtd: g.qtd, valor: +g.valor.toFixed(2), risco: +g.risco.toFixed(2), perda: +g.perda.toFixed(2), vencidos: g.vencidos, criticos: g.criticos,
      min_dias: g.min_dias, pior: g.pior, cor: g.cor, pior_peso: g.pior_peso, dias_sem_ronda: pior === 9999 ? null : pior, nunca_contada: pior === 9999, celulas };
  });
  return {
    hoje, layout, setores, dimensoes, gondolas_cfg, revisao_mapa: revisaoMapa({ dimensoes, gondolas_cfg, layout }), ...await enderecamento(db, gondolas_cfg), niveis_max: U.NIVEIS_MAX, gondolas,
    sem_local: { lotes: semLocal.lotes, qtd: semLocal.qtd, valor: +semLocal.valor.toFixed(2), risco: +semLocal.risco.toFixed(2), enderecos: [...semLocal.enderecos].map(([endereco, lotes]) => ({ endereco, lotes })) },
  };
}

// ---------- ronda do dia ----------
// Cada endereço recebe uma nota: quanto dinheiro pode se perder ali × quanto tempo faz que ninguém confere,
// mais uma parcela pequena só pela idade (para o que está longe de vencer também ser visto, devagar).
// Os N endereços com maior nota viram a ronda, depois reordenados para caminhar: gôndola, F → A → C → B.
const ORDEM_LADO = { F: 0, A: 1, C: 2, B: 3 };

// Só para ORDENAR a ronda e a fila: produto sem preço pesa pela mediana dos preços unitários da loja. Esse valor nunca aparece como dinheiro.
function precoMediano(lotes) {
  const p = lotes.filter(l => l.valor != null && l.qtd > 0).map(l => l.valor / l.qtd).sort((a, b) => a - b);
  return p.length ? p[p.length >> 1] : 0;
}

function exposicaoLote(l, pm = 0) {
  const base = (l.valor ?? pm * l.qtd) * (l.a_confirmar ? 2 : 1);      // validade a confirmar pesa em dobro: precisa ser vista logo
  const pct = l.desconto_faixa ?? l.desconto;                            // em teste de desconto, a nota segue a faixa da loja
  const fracao = l.dias <= 0 ? 1 : pct > 0 ? pct / 100 : l.dias <= 120 ? 0.05 : 0.01;
  return base * fracao * (l.etiquetado ? 0.4 : 1);
}

async function ronda(db, { n = 20, setores: so = null, pesos = null } = {}) {
  n = Math.max(5, Math.min(60, Math.round(+n) || 20));
  const meus = so && so.length ? new Set(so) : null;   // "só os meus setores": lista de "gôndola-lado"
  const [todos, cont, setores, gcfg] = await Promise.all([lotesAtivos(db), ultimasContagens(db), getSetores(db), getGondolasCfg(db)]);
  const hoje = U.hojeISO();
  const D = require('./ciclo/disputa'), w = pesos ? D.completar(pesos) : (await D.regraAtual(db)).pesos;   // V-67
  const por = new Map();
  const pm = precoMediano(todos), semEnd = { lotes: 0, qtd: 0 };
  let exposicaoTotal = 0, feitosHoje = 0;
  for (const l of todos) {
    if (!l.endereco) { if (!meus) { semEnd.lotes++; semEnd.qtd += l.qtd; } continue; }
    if (meus) { const p = U.parseEndereco(l.endereco); if (!(p.lado ? meus.has(`${p.gondola}-${p.lado}`) : [...meus].some(k => k.startsWith(`${p.gondola}-`)))) continue; }
    let e = por.get(l.endereco);
    if (!e) {
      const ts = cont.get(l.endereco) || null;
      const p = U.parseEndereco(l.endereco);
      const g = p.gondola ?? +(l.endereco.match(/^(\d{1,2})/)?.[1] ?? 99);
      e = { endereco: l.endereco, gondola: g, lado: p.lado || null, nivel: p.nivel ?? null, valido: p.valido, ultima_contagem: ts,
        dias_sem: ts ? Math.max(0, U.diasAte(hoje, U.hojeISO(new Date(ts)))) : null,
        lotes: 0, qtd: 0, vencidos: 0, urgentes: 0, etiquetar: {}, exposicao: 0, pesada: 0 };
      por.set(l.endereco, e);
    }
    e.lotes++; e.qtd += l.qtd;
    if (l.dias <= 0) e.vencidos++; else if (l.dias <= 30) e.urgentes++;
    if (l.etiquetar) e.etiquetar[l.desconto] = (e.etiquetar[l.desconto] || 0) + 1;
    e.exposicao += exposicaoLote(l, pm);
    e.pesada += D.exposicao(l, pm, w);
  }
  const candidatos = [];
  for (const e of por.values()) {
    exposicaoTotal += e.exposicao;
    if (e.dias_sem === 0) { feitosHoje++; continue; }        // já conferido hoje
    candidatos.push({ ...e, exposicao: +e.exposicao.toFixed(2), score: D.nota({ ...e, exposicao: e.pesada }, w), nota_v1: D.nota(e) });
  }
  const escolhidos = D.selecionar(candidatos, n);
  candidatos.sort((a, b) => b.score - a.score);
  const coberto = escolhidos.reduce((s, e) => s + e.exposicao, 0);
  escolhidos.sort((a, b) => a.gondola - b.gondola || (ORDEM_LADO[a.lado] ?? 9) - (ORDEM_LADO[b.lado] ?? 9) || (a.nivel ?? 0) - (b.nivel ?? 0) || a.endereco.localeCompare(b.endereco));
  const saida = {
    hoje, n, setores, sem_endereco: semEnd, nomes_gondolas: Object.fromEntries(Object.entries(gcfg).filter(([, v]) => v.nome).map(([k, v]) => [k, v.nome])), candidatos: candidatos.length, conferidos_hoje: feitosHoje,
    cobertura: exposicaoTotal ? +(coberto / exposicaoTotal * 100).toFixed(1) : 0,
    exposicao_total: +exposicaoTotal.toFixed(2),
    enderecos: escolhidos.map(({ ultima_contagem, pesada, nota_v1, ...e }) => e),
  };
  // todos os candidatos, para o sorteio e o teste de regra; fora do JSON que vai à tela
  return Object.defineProperty(saida, 'todos', { value: candidatos.map(({ ultima_contagem, pesada, nota_v1, ...e }) => e) });
}

// Briefing de uma página: o que retirar, o que etiquetar e a ronda do dia, na ordem de caminhada.
const VAGAS_BRIEFING = 12;
async function briefing(db) {
  const [todos, r, setores, res] = await Promise.all([lotesAtivos(db), ronda(db, { n: 10 }), getSetores(db), resumo(db)]);
  const respDe = end => { const p = U.parseEndereco(end); const x = p.lado && setores[p.gondola] && setores[p.gondola][p.lado]; return x ? x.resp : []; };
  const chave = end => { const p = U.parseEndereco(end); return [p.gondola ?? 99, ORDEM_LADO[p.lado] ?? 9, p.nivel ?? 0]; };
  const caminhada = (a, b) => { const x = chave(a.endereco), y = chave(b.endereco); return x[0] - y[0] || x[1] - y[1] || x[2] - y[2] || a.endereco.localeCompare(b.endereco); };
  const linha = l => ({ endereco: l.endereco || '', nome: l.nome || l.ean, ean: l.ean, lote: l.lote, qtd: l.qtd, dias: l.dias, validade: l.validade, valor: l.valor, desconto: l.desconto, resp: respDe(l.endereco) });
  const vencidos = todos.filter(l => l.dias <= 0).sort((a, b) => (b.valor ?? 0) - (a.valor ?? 0));
  const etiquetar = todos.filter(l => l.etiquetar).sort((a, b) => a.dias - b.dias);
  const soma = ls => +ls.reduce((s, l) => s + (l.valor || 0), 0).toFixed(2);
  return {
    hoje: r.hoje,
    totais: { valor_em_risco: res.totais.valor_em_risco, vencido_valor: soma(vencidos), vencido_lotes: vencidos.length, etiquetar_lotes: etiquetar.length },
    retirar: { total: vencidos.length, mostrados: Math.min(VAGAS_BRIEFING, vencidos.length), itens: vencidos.slice(0, VAGAS_BRIEFING).map(linha).sort(caminhada) },
    etiquetar: { total: etiquetar.length, mostrados: Math.min(VAGAS_BRIEFING, etiquetar.length), itens: etiquetar.slice(0, VAGAS_BRIEFING).map(linha).sort(caminhada) },
    ronda: { conferidos_hoje: r.conferidos_hoje, cobertura: r.cobertura, enderecos: r.enderecos.map(e => ({ endereco: e.endereco, lotes: e.lotes, vencidos: e.vencidos, urgentes: e.urgentes, nunca: e.dias_sem === null, dias_sem: e.dias_sem, resp: respDe(e.endereco) })) },
    marcas: res.marcas.slice(0, 3).map(m => ({ marca: m.marca, perda: m.perda })),
  };
}

// Resultado das rondas dos últimos dias, tirado dos próprios lançamentos (motivo "Ronda: …").
async function rondaPainel(db, dias = 7) {
  dias = Math.max(1, Math.min(31, +dias || 7));
  const desde = new Date(Date.now() - (dias + 1) * 864e5).toISOString();
  const evs = await db.all(`SELECT ts, tipo, endereco, operador, motivo FROM eventos
    WHERE ts >= ? AND desfeito=0 AND historico=0 AND (motivo LIKE 'Ronda:%' OR tipo='ETIQUETA') ORDER BY ts`, [desde]);
  const mapa = new Map();
  for (const e of evs) {
    const dia = U.hojeISO(new Date(e.ts));
    const d = mapa.get(dia) || { dia, enderecos: new Set(), operadores: new Set(), confere: 0, corrigido: 0, nao_achei: 0, sem_bipar: 0, etiquetas: 0 };
    mapa.set(dia, d);
    if (e.tipo === 'ETIQUETA') { d.etiquetas++; continue; }
    d.enderecos.add(e.endereco); d.operadores.add(e.operador);
    if (e.motivo.startsWith('Ronda: corrigido')) d.corrigido++;
    else if (e.motivo.startsWith('Ronda: não encontrado')) d.nao_achei++;
    else { d.confere++; if (e.motivo.includes('sem bipar')) d.sem_bipar++; }
  }
  return [...mapa.values()].sort((a, b) => b.dia.localeCompare(a.dia)).map(d => {
    const lotes = d.confere + d.corrigido + d.nao_achei;
    return { dia: d.dia, enderecos: d.enderecos.size, operadores: [...d.operadores], lotes, confere: d.confere, corrigido: d.corrigido, nao_achei: d.nao_achei,
      sem_bipar: d.sem_bipar, etiquetas: d.etiquetas, divergencia: lotes ? +((d.corrigido + d.nao_achei) / lotes * 100).toFixed(1) : null };
  });
}

// A fila é calculada a partir do saldo e das baixas efetivas da loja.
async function retiradas(db) {
  const hoje = U.hojeISO();
  const itens = (await lotesAtivos(db)).filter(l => l.dias <= 0);
  const inicio = new Date(Date.parse(hoje + 'T00:00:00Z') - 86400000).toISOString();
  const ev = await db.all(`SELECT lote_id, lote, endereco, ean, validade, ts, operador, delta, qtd_depois, causa
    FROM eventos WHERE tipo='BAIXA' AND motivo='RMA' AND desfeito=0 AND ts>=? AND historico=0
    ORDER BY id DESC`, [inicio]);
  const hojeRma = ev.filter(e => U.hojeISO(new Date(e.ts)) === hoje);
  const chave = l => JSON.stringify([l.ean, l.lote, l.validade, l.endereco]);
  const feitas = new Map();
  for (const e of hojeRma) {
    const k = chave(e);
    feitas.set(k, (feitas.get(k) || 0) - e.delta);
  }
  for (const l of itens) l.retiradas = feitas.get(chave(l)) || 0;
  itens.sort((a,b) => Number(!!b.retiradas) - Number(!!a.retiradas) ||
    a.endereco.localeCompare(b.endereco, 'pt-BR', {numeric:true}) || a.dias-b.dias || a.id-b.id);
  return { itens, hojeRma };
}

async function retirar(db, d) {
  if (!d.client_id || !Number.isSafeInteger(+d.lote_id) || +d.lote_id < 1 || !d.conferencia)
    throw new HttpError(400, 'Identifique o lote e a operação.');
  return leitura(db, { tipo: 'BAIXA', motivo: 'RMA', operador: d.operador, causa: d.causa,
    qtd: d.qtd, lote_id: d.lote_id, client_id: d.client_id, retirada: d.conferencia, layout: d.layout });
}

async function fila(db, limite = 40) {
  const todos = await lotesAtivos(db), pm = precoMediano(todos);
  return todos.filter(r => r.peso > 0)
    .map(r => ({ ...r, score: (r.valor ?? pm * r.qtd) * r.peso }))
    .sort((a, b) => b.score - a.score)
    .slice(0, limite)
    .map(r => ({ ...r, acao_sugerida: r.status === 'Vencido' ? 'Retirar da loja e enviar para RMA (CD)' : r.desconto > 0 ? `Etiquetar ${r.desconto}% e levar para a frente` : 'Posicionar na frente (FEFO)' }));
}

async function etiquetas(db) {
  const rows = (await lotesAtivos(db)).filter(r => r.desconto > 0 && r.status !== 'Vencido');
  const grupos = {};
  for (const r of rows) (grupos[r.desconto] = grupos[r.desconto] || []).push(r);
  return Object.keys(grupos).sort((a, b) => b - a).map(k => ({ desconto: +k, itens: grupos[k] }));
}

async function eventos(db, { limite = 100, ean, tipo } = {}) {
  const where = [], args = [];
  if (ean) { where.push('e.ean = ?'); args.push(U.normEan(ean)); }
  if (tipo) { where.push('e.tipo = ?'); args.push(tipo); }
  return db.all(`SELECT e.*, p.nome FROM eventos e LEFT JOIN produtos p ON p.ean=e.ean
    ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY e.ts DESC, e.id DESC LIMIT ?`, [...args, Math.min(+limite || 100, 2000)]);
}

module.exports = {
  txRepete, travaLeitura, travaEstoque, acharOuCriarLote, getLayoutVersao, setLayoutVersao, marcas, getFaixas, setFaixas, configurar, previaFaixas, getSetores, setSetores, getGondolasCfg, setGondolasCfg, salvarEstrutura, salvarMapa, comEstoqueTravado, sincronizaAreas, enderecamento, areasDe, getDimensoes, setDimensoes, getValidadeMinima, getNomeLoja, setNomeLoja, setValidadeMinima, placar, getLayout, setLayout, layoutPadrao, enrich, lotesAtivos, coberturaEFila, quemColocou, filtraRastro, candidatosProduto, vincularCodigo, ordenaLotes, agrupaPorProduto, ordenaGrupos, precoAntigo, historicoPrecos, PRECO_ANTIGO_DIAS, tendencia, getProduto, upsertProduto, infoProduto, leitura, desfazer,
  retiradas, retirar, enderecos, esperadoNoEndereco, resumo, mapa, fila, ronda, briefing, rondaPainel, etiquetas, eventos, MOTIVOS_BAIXA, MOTIVOS_VENDA, evitada, exposicaoLote, precoMediano, propagaSumico, juntaEtiqueta, gravaAvisos, avisosDe, menorData, validadeEfetiva, misturar, confirmarValidade, ajusteTotal, mudaValidade, MSG_VALIDADE,
};
