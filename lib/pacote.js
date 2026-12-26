// Troca de dados com o PC da loja (versão em arquivo HTML, sem internet).
//   gerar():  fotografia completa do sistema, para o PC importar (os celulares são o sistema oficial)
//   aplicarAcoes(): refaz aqui o que foi lançado no PC. Cada ação tem um código; o que já foi aplicado é lembrado e não repete.
const { HttpError } = require('./util');

const TABELAS = ['usuarios', 'config', 'snapshots_diarios', 'produtos', 'produto_codigos', 'precos_historico', 'lotes', 'eventos', 'conferencias', 'conferencia_itens', 'conferencia_ops'];
const SEM_COLUNA = { usuarios: ['versao_sessao', 'pin_hash', 'salt', 'falhas', 'bloqueado_ate'], eventos: ['atualizado_antes', 'aviso'], conferencia_ops: ['pedido'], conferencia_itens: ['versao', 'mudanca'] };   // PIN nunca sai do servidor; o carimbo só serve no banco onde nasceu
const CHAVE_APLICADAS = 'pc_acoes_aplicadas';                                      // ids das ações do PC já refeitas aqui

// ---------- números de lote e de conferência são locais de cada banco: o que viaja é a chave natural ----------
// Ao registrar uma ação do PC guardamos, junto, o lote (EAN+lote+validade+endereço) e a conferência (código do aparelho) a que ela se refere;
// ao refazê-la (aqui ou no próprio PC, depois de um pacote novo) esses números são procurados de novo no banco de quem refaz.
const SINCRONIZA = [/^\/api\/leituras$/, /^\/api\/conferencias(\/|$)/, /^\/api\/produtos(\/|$)/, /^\/api\/lotes\//, /^\/api\/enderecos\/ajuste-total$/, /^\/api\/desfazer$/];
const sincroniza = url => SINCRONIZA.some(re => re.test(String(url).split('?')[0]));
const CAMPOS_LOTE = ['lote_id', 'origem_id', 'destino_id'];

const natural = async (db, id) => {
  const l = id === undefined || id === null ? null : await db.get('SELECT ean, lote, validade, endereco FROM lotes WHERE id = ?', [Number(id)]);
  return l ? { ean: l.ean, lote: l.lote, validade: l.validade, endereco: l.endereco } : null;
};

async function refsDe(db, metodo, url, corpo) {
  const refs = { lotes: [], urlLote: null, conferencia: null };
  const alvos = [];
  if (corpo && typeof corpo === 'object') {
    for (const c of CAMPOS_LOTE) if (corpo[c] !== undefined && corpo[c] !== null) alvos.push([[c], corpo[c]]);
    if (Array.isArray(corpo.itens)) corpo.itens.forEach((it, i) => { if (it && it.lote_id !== undefined && it.lote_id !== null) alvos.push([['itens', i, 'lote_id'], it.lote_id]); });
  }
  for (const [caminho, id] of alvos) { const n = await natural(db, id); if (n) refs.lotes.push({ caminho, nat: n }); }
  const ml = /^\/api\/lotes\/(\d+)\//.exec(url);
  if (ml) refs.urlLote = await natural(db, ml[1]);
  const mc = /^\/api\/conferencias\/(\d+)(?=[/.?]|$)/.exec(url);
  if (mc) { const c = await db.get('SELECT client_id FROM conferencias WHERE id = ?', [Number(mc[1])]); refs.conferencia = c ? c.client_id : null; }
  return refs;
}

// devolve { url, corpo } com os números trocados pelos do banco de quem está refazendo, ou { erro }
async function traduzir(db, acao) {
  let corpo;
  try { corpo = acao.corpo ? JSON.parse(acao.corpo) : undefined; } catch { return { erro: 'corpo ilegível' }; }
  let refs = acao.refs;
  if (typeof refs === 'string') { try { refs = JSON.parse(refs); } catch { refs = null; } }
  let url = String(acao.url).replace(/([?&])versao_vista=[^&]*/, '$1');
  if (corpo && typeof corpo === 'object') delete corpo.versao_vista;      // a versão da linha só vale no banco de onde ela saiu; a quantidade vista continua valendo
  if (!refs) return { url, corpo };
  const achaLote = async n => {
    const l = await db.get('SELECT id FROM lotes WHERE ean = ? AND lote = ? AND validade = ? AND endereco = ?', [n.ean, n.lote, n.validade, n.endereco]);
    return l ? Number(l.id) : null;
  };
  for (const r of refs.lotes || []) {
    const id = await achaLote(r.nat);
    if (id === null) return { erro: `lote não encontrado (${r.nat.ean} · ${r.nat.lote} · ${r.nat.endereco})` };
    let alvo = corpo;
    for (let i = 0; i < r.caminho.length - 1; i++) alvo = alvo && alvo[r.caminho[i]];
    if (alvo) alvo[r.caminho[r.caminho.length - 1]] = id;
  }
  if (refs.urlLote) {
    const id = await achaLote(refs.urlLote);
    if (id === null) return { erro: 'lote da ação não encontrado' };
    url = url.replace(/^\/api\/lotes\/\d+\//, '/api/lotes/' + id + '/');
  }
  if (refs.conferencia) {
    const c = await db.get('SELECT id FROM conferencias WHERE client_id = ?', [refs.conferencia]);
    if (!c) return { erro: 'conferência da ação não encontrada' };
    url = url.replace(/^\/api\/conferencias\/\d+(?=[/.?]|$)/, '/api/conferencias/' + Number(c.id));
  }
  return { url, corpo };
}

async function aplicadas(db) {
  const r = await db.get('SELECT valor FROM config WHERE chave = ?', [CHAVE_APLICADAS]);
  try { return r ? JSON.parse(r.valor) : []; } catch { return []; }
}

async function gerar(db) {
  const tabelas = {};
  for (const nome of TABELAS) {
    const ordem = ['eventos', 'conferencias', 'conferencia_itens', 'lotes', 'precos_historico'].includes(nome) ? ' ORDER BY id' : '';
    const linhas = await db.all(`SELECT * FROM ${nome}${ordem}`);
    const fora = SEM_COLUNA[nome] || [];
    tabelas[nome] = linhas.map(l => { const o = { ...l }; for (const c of fora) delete o[c]; return o; });
  }
  tabelas.config = tabelas.config.filter(l => l.chave !== CHAVE_APLICADAS);
  return { tipo: 'stockflow-pacote', versao: 1, gerado_em: new Date().toISOString(), confirmados: await aplicadas(db), tabelas };
}

// executa(metodo, caminho, corpo, operador) → { status, dados }   (fornecida por lib/app.js: usa as mesmas rotas do app)
async function aplicarAcoes(db, pacote, executa) {
  if (!pacote || pacote.tipo !== 'stockflow-acoes-pc' || !Array.isArray(pacote.acoes)) throw new HttpError(400, 'Este arquivo não é de ações do PC.');
  const feitas = new Set(await aplicadas(db));
  const relatorio = { aplicadas: 0, ja_aplicadas: 0, recusadas: [] };
  for (const a of pacote.acoes.slice(0, 5000)) {
    if (!a || !a.id || !a.metodo || !a.url || !String(a.url).startsWith('/api/')) continue;
    if (feitas.has(a.id)) { relatorio.ja_aplicadas++; continue; }
    const t = await traduzir(db, a);
    if (t.erro) { relatorio.recusadas.push({ id: a.id, url: String(a.url).split('?')[0], operador: a.operador, quando: a.quando, erro: t.erro }); continue; }
    const r = await executa(String(a.metodo).toUpperCase(), t.url, t.corpo, a.operador);
    if (r.status < 300) { feitas.add(a.id); relatorio.aplicadas++; }
    else relatorio.recusadas.push({ id: a.id, url: String(a.url).split('?')[0], operador: a.operador, quando: a.quando, erro: (r.dados && r.dados.erro) || 'erro ' + r.status });
  }
  const lista = [...feitas].slice(-20000);
  await db.run('INSERT INTO config(chave, valor) VALUES(?,?) ON CONFLICT (chave) DO UPDATE SET valor = EXCLUDED.valor', [CHAVE_APLICADAS, JSON.stringify(lista)]);
  return relatorio;
}

module.exports = { gerar, aplicarAcoes, refsDe, traduzir, sincroniza, TABELAS };
