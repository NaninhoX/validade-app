// Roteador único: usado pelo servidor local (server.js) e pela função da Vercel (api/[...path].js).
const fs = require('node:fs');
const path = require('node:path');
const { obter } = require('./db');
const S = require('./service');
const X = require('./excel');
const CAUSAS = require('./causas');
const A = require('./auth');
const AUD = require('./auditoria');
const crypto = require('node:crypto');
const { HttpError, hojeISO } = require('./util');
const FOLHA = require('./folha-rotas');
const IMP = require('./importador');
const RMA = require('./rma');
const DEMO = require('./demo');
const CONF = require('./conferencias');

const PUBLIC = path.join(__dirname, '..', 'public');
// Mesmos cabeçalhos do vercel.json, para o ambiente local se comportar igual (câmera liberada só para o próprio site).
const SEGURANCA = {
  "Content-Security-Policy": "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; connect-src 'self'; worker-src 'self'; manifest-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "same-origin",
  "Permissions-Policy": "camera=(self), microphone=(), geolocation=()"
};
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.webmanifest': 'application/manifest+json',
};

async function lerCorpo(req, limite) {
  const pronto = req.body; // na Vercel o corpo já vem lido
  if (pronto !== undefined && pronto !== null) {
    const buf = Buffer.isBuffer(pronto) ? pronto : Buffer.from(typeof pronto === 'string' ? pronto : JSON.stringify(pronto));
    if (buf.length > limite) throw new HttpError(413, 'corpo grande demais');
    return buf;
  }
  return new Promise((resolve, reject) => {
    const partes = [];
    let tam = 0;
    req.on('data', c => {
      tam += c.length;
      if (tam > limite) { reject(new HttpError(413, 'corpo grande demais')); req.destroy(); return; }
      partes.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(partes)));
    req.on('error', reject);
  });
}

const json = (res, status, obj, extra = {}) => {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...extra });
  res.end(JSON.stringify(obj));
};

const https = req => (req.headers['x-forwarded-proto'] || '').split(',')[0] === 'https';

// [método, regex, {admin?}, função(ctx)]   ctx = { db, m (grupos da URL), q (query), body, user, operador }
const M = require('./missoes');
const ROTAS = [
  ['GET', /^\/api\/missoes$/, {}, c => { const admin = !A.loginObrigatorio() || c.user?.papel === 'admin'; return c.q.get('proxima') === '1' ? M.proximas(c.db, admin, c.operador) : M.listar(c.db, admin, c.operador); }],
  ['POST', /^\/api\/missoes$/, {admin:true}, c => M.atribuir(c.db, c.body, c.operador)],
  ...AUD.ROTAS,
  ...CONF.ROTAS,
  ...require('./personalizacao').ROTAS,
  ...require('./planograma').ROTAS,
  ...require('./ciclo').ROTAS,
  ['GET', /^\/api\/resumo$/, {}, c => S.resumo(c.db)],
  ['GET', /^\/api\/mapa$/, {}, c => S.mapa(c.db, { resumo: c.q.get('resumo') === '1' })],
  ['PUT', /^\/api\/mapa$/, { admin: true }, c => S.salvarMapa(c.db, c.body)],
  ['GET', /^\/api\/evitada$/, {}, c => S.evitada(c.db, { dias: c.q.get('dias') })],
  ['GET', /^\/api\/retiradas$/, {}, c => S.retiradas(c.db)],
  ['POST', /^\/api\/retiradas$/, {}, c => S.retirar(c.db, { ...c.body, operador: c.operador })],
  ['GET', /^\/api\/fila$/, {}, c => S.fila(c.db, +c.q.get('limite') || 40)],
  ['GET', /^\/api\/ronda$/, {}, c => S.ronda(c.db, { n: c.q.get('n'), setores: (c.q.get('setores') || '').split(',').filter(x => /^\d+-[A-Z]+$/.test(x)) })],
  ['GET', /^\/api\/briefing$/, {}, c => S.briefing(c.db)],
  ['GET', /^\/api\/briefing-semanal$/, {}, c => require('./semanal').briefingSemanal(c.db)],
  ['GET', /^\/api\/ronda\/painel$/, {}, c => S.rondaPainel(c.db, c.q.get('dias'))],
  ['GET', /^\/api\/lotes$/, {}, async c => {
    let rows = await S.lotesAtivos(c.db, { q: c.q.get('q'), endereco: c.q.get('endereco'), gondola: c.q.get('gondola'), marca: c.q.get('marca'), rastro: true });
    const quem = S.quemColocou(rows);
    rows = S.filtraRastro(rows, { por: c.q.get('por'), desde: c.q.get('desde') });
    const st = c.q.get('status');
    if (st) rows = rows.filter(r => r.status === st);
    const sp = c.q.get('sempreco');
    if (sp === '1') rows = rows.filter(r => r.preco === null || r.preco === undefined);
    if (sp === 'antigo') rows = rows.filter(r => S.precoAntigo(r));
    if (sp === 'semcad') rows = rows.filter(r => !r.nome);
    if (c.q.get('agrupar') === '1') {                    // estoque por produto: pagina por produto, não por lote
      const gs = S.ordenaGrupos(S.agrupaPorProduto(rows), c.q.get('ordem'), c.q.get('dir'));
      const o = +c.q.get('offset') || 0, n = Math.min(+c.q.get('limite') || 50, 200);
      return { total: gs.length, total_lotes: rows.length, itens: gs.slice(o, o + n), quem, marcas: [...new Set(rows.map(r => r.marca).filter(Boolean))].sort() };
    }
    rows = S.ordenaLotes(rows, c.q.get('ordem'), c.q.get('dir'));
    const off = +c.q.get('offset') || 0, lim = Math.min(+c.q.get('limite') || 100, 1000);
    return { total: rows.length, itens: rows.slice(off, off + lim), quem, marcas: [...new Set(rows.map(r => r.marca).filter(Boolean))].sort() };
  }],
  ['GET', /^\/api\/marcas$/, {}, c => S.marcas(c.db)],
  ['GET', /^\/api\/produto\/(\d+)$/, {}, c => S.infoProduto(c.db, c.m[0])],
  ['POST', /^\/api\/produtos$/, {}, c => S.upsertProduto(c.db, { ...c.body, operador: c.operador })],
  ['GET', /^\/api\/produtos\/(\d+)\/precos$/, {}, c => S.historicoPrecos(c.db, c.m[0])],
  ['GET', /^\/api\/produtos\/candidatos$/, {}, c => S.candidatosProduto(c.db, c.q.get('q'), { exceto: c.q.get('exceto') })],
  ['POST', /^\/api\/produtos\/vincular$/, {}, c => S.vincularCodigo(c.db, { ...c.body, operador: c.operador })],
  ['POST', /^\/api\/produtos\/codigo-novo$/, {}, c => S.vincularCodigo(c.db, { de: c.body.de, para: c.body.para, somenteNovo: true, operador: c.operador })],
  ['POST', /^\/api\/leituras$/, {}, c => S.leitura(c.db, { ...c.body, operador: c.operador })],
  ['POST', /^\/api\/lotes\/misturar$/, {}, c => S.misturar(c.db, { ...c.body, operador: c.operador })],
  ['POST', /^\/api\/lotes\/(\d+)\/confirmar-validade$/, {}, c => S.confirmarValidade(c.db, { ...c.body, lote_id: c.m[0], operador: c.operador })],
  ['POST', /^\/api\/enderecos\/ajuste-total$/, {}, c => S.ajusteTotal(c.db, { ...c.body, operador: c.operador })],
  ['POST', /^\/api\/desfazer$/, {admin:true}, c => S.desfazer(c.db, c.body.grupo, c.operador)],
  ['GET', /^\/api\/enderecos$/, {}, c => S.enderecos(c.db)],
  ['GET', /^\/api\/enderecos\/([^/]+)$/, {}, c => S.esperadoNoEndereco(c.db, decodeURIComponent(c.m[0]))],
  ['GET', /^\/api\/eventos$/, {}, c => S.eventos(c.db, { limite: c.q.get('limite'), ean: c.q.get('ean'), tipo: c.q.get('tipo') })],
  ['GET', /^\/api\/etiquetas$/, {}, c => S.etiquetas(c.db)],
  ['GET', /^\/api\/causas$/, {}, async c => ({ ...(await CAUSAS.pareto(c.db, c.q.get('dias') || 30)), causas: CAUSAS.CAUSAS, motivos_com_causa: CAUSAS.MOTIVOS_COM_CAUSA })],
  ['GET', /^\/api\/config$/, {}, async c => ({ regras_categorias: true, faixas: await S.getFaixas(c.db), motivos_baixa: S.MOTIVOS_BAIXA, validade_minima: await S.getValidadeMinima(c.db), ...await S.enderecamento(c.db), layout: await S.getLayoutVersao(c.db) })],
  ['PUT', /^\/api\/config$/, { admin: true }, async c => {
    return S.configurar(c.db, c.body);
  }],
  ['POST', /^\/api\/config\/previa$/, { admin: true }, c => S.previaFaixas(c.db, c.body)],
  ['GET', /^\/api\/config\/categorias$/, { admin: true }, async c => (await c.db.all("SELECT DISTINCT categoria FROM produtos WHERE categoria IS NOT NULL AND categoria<>'' ORDER BY categoria LIMIT 500")).map(r => r.categoria)],
  ['GET', /^\/api\/placar$/, { admin: true }, c => S.placar(c.db)],
  ['GET', /^\/api\/setores$/, {}, c => S.getSetores(c.db)],
  ['PUT', /^\/api\/setores$/, { admin: true }, c => S.setSetores(c.db, c.body)],
  ['GET', /^\/api\/gondolas$/, {}, c => S.getGondolasCfg(c.db)],
  ['PUT', /^\/api\/gondolas$/, { admin: true }, c => S.salvarEstrutura(c.db, c.body)],
  ['GET', /^\/api\/dimensoes$/, {}, c => S.getDimensoes(c.db)],
  ['PUT', /^\/api\/dimensoes$/, { admin: true }, c => S.comEstoqueTravado(c.db, t => S.setDimensoes(t, c.body))],
  ['GET', /^\/api\/layout$/, {}, c => S.getLayout(c.db)],
  ['PUT', /^\/api\/layout$/, { admin: true }, c => S.comEstoqueTravado(c.db, t => S.setLayout(t, c.body))],
  ['DELETE', /^\/api\/layout$/, { admin: true }, c => S.comEstoqueTravado(c.db, async t => { await t.run("DELETE FROM config WHERE chave='layout'"); return S.getLayout(t); })],
  ['GET', /^\/api\/usuarios$/, { admin: true }, c => A.listarUsuarios(c.db)],
  ['POST', /^\/api\/usuarios$/, { admin: true }, async c => { await A.salvarUsuario(c.db, c.body); return A.listarUsuarios(c.db); }],
  ['PUT', /^\/api\/usuarios\/([^/]+)$/, { admin: true }, async c => { await A.salvarUsuario(c.db, { ...c.body, nome: decodeURIComponent(c.m[0]) }); return A.listarUsuarios(c.db); }],
  ...FOLHA.ROTAS,
  ...IMP.ROTAS,
  ...RMA.ROTAS,
  // Catálogo para o aparelho guardar (nome do produto sem internet). Com ?v= igual à versão atual responde só { igual: true }.
  ['GET', /^\/api\/catalogo$/, {}, async c => {
    const itens = (await c.db.all('SELECT ean, nome, preco FROM produtos ORDER BY ean')).map(r => [r.ean, r.nome, r.preco === null ? null : Number(r.preco)]);
    for (const a of await c.db.all('SELECT a.alias_ean AS ean, p.nome, p.preco FROM produto_codigos a JOIN produtos p ON p.ean = a.ean ORDER BY a.alias_ean')) itens.push([a.ean, a.nome, a.preco === null ? null : Number(a.preco)]);   // outros códigos do mesmo produto
    const v = crypto.createHash('md5').update(JSON.stringify(itens)).digest('hex').slice(0, 12);
    return c.q.get('v') === v ? { v, igual: true } : { v, itens };
  }],
];

// Primeiro acesso sem terminal: a variável ADMIN_INICIAL="NOME:PIN" cria o administrador quando o banco ainda não tem nenhum usuário.
// Depois disso ela não faz mais nada (pode ser apagada). DEMO_INICIAL=1 carrega os dados de demonstração uma única vez, só em banco sem estoque.
let primeiroAcessoFeito = false;
async function primeiroAcesso(db) {
  if (primeiroAcessoFeito) return;
  primeiroAcessoFeito = true;
  const v = process.env.ADMIN_INICIAL;
  if (v && v.includes(':')) {
    const tem = await db.get('SELECT COUNT(*) AS n FROM usuarios');
    if (!Number(tem.n)) { const i = v.indexOf(':'); await A.salvarUsuario(db, { nome: v.slice(0, i), pin: v.slice(i + 1), papel: 'admin', ativo: true }); }
  }
  if (process.env.DEMO_INICIAL === '1') await DEMO.semearUmaVez(db);
}

// App instalado: as telas ficam dentro dele e só os dados vêm daqui. Origens fixas do Android e do iPhone (Capacitor); nunca aceita cookie delas.
const ORIGENS_APP = new Set(['https://localhost', 'capacitor://localhost', ...(process.env.APP_ORIGENS_TESTE || '').split(',').filter(o => /^http:\/\/127\.0\.0\.1:\d+$/.test(o))]);
const origemDoApp = req => (ORIGENS_APP.has(req.headers.origin) ? req.headers.origin : null);
function liberaApp(req, res) {
  const origem = origemDoApp(req);
  if (!origem) return;
  res.setHeader('Access-Control-Allow-Origin', origem);
  res.setHeader('Vary', 'Origin');
  res.setHeader('Access-Control-Expose-Headers', 'Date, X-StockFlow-Loja');   // o app instalado acerta o relógio pela hora do servidor e confere de que loja veio a resposta
  if (req.method !== 'OPTIONS') return;
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE');
  res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, X-Requested-With, X-StockFlow-Loja, X-Operador-Fila');
  res.setHeader('Access-Control-Max-Age', '600');
}

async function api(req, res, url) {
  const db = await obter();
  const loja = process.env.STOCKFLOW_LOJA || '';
  await require('./loja').verificar(db, loja);
  res.setHeader('X-StockFlow-Loja', 'loja=' + loja);   // nunca vazio: hospedagem ou proxy pode descartar cabeçalho sem valor
  await primeiroAcesso(db);
  await S.sincronizaAreas(db);
  const metodo = req.method;
  const exigeLogin = A.loginObrigatorio();

  if (metodo === 'GET' && url.pathname === '/api/ping') return json(res, 200, { ok: true, app: 'stockflow', api: 1, loja, nome_loja: await S.getNomeLoja(db), endereco: process.env.ENDERECO_PUBLICO || (https(req) ? 'https://' + req.headers.host : null), hoje: hojeISO(), login: exigeLogin });

  if (metodo !== 'GET' && req.headers['x-requested-with'] !== 'validade') throw new HttpError(403, 'requisição não permitida');

  // O app do celular aponta para um endereço que pode passar a ser de outra loja: recuse antes de avaliar PIN, sessão ou devolver dados.
  // No navegador o PIN só vai para o próprio site aberto, e um código antigo guardado não pode trancar o login.
  const lojaPedida = req.headers['x-stockflow-loja'] || '', outraLoja = () => new HttpError(403, 'Loja diferente. Preserve a fila e reabra o ambiente de origem.');
  if (origemDoApp(req) && lojaPedida !== loja) throw outraLoja();

  if (url.pathname === '/api/login' && metodo === 'POST') {
    const corpo = JSON.parse((await lerCorpo(req, 4096)).toString('utf8') || '{}');
    const u = await A.login(db, corpo.nome, corpo.pin, corpo.aparelho);
    if (origemDoApp(req)) return json(res, 200, { ...u, token: A.tokenSessao(u.nome, u.versao) });      // app instalado: guarda a sessão no próprio aparelho, sem cookie
    return json(res, 200, u, { 'Set-Cookie': A.cookieSessao(u.nome, https(req), u.versao) });
  }
  if (url.pathname === '/api/logout' && metodo === 'POST') {
    await A.encerrar(db, req);
    return json(res, 200, { ok: true }, { 'Set-Cookie': A.cookieLogout(https(req)) });
  }

  const user = await A.usuarioDaRequisicao(db, req);
  if (url.pathname === '/api/eu' && metodo === 'GET') {
    if (exigeLogin && !user) throw new HttpError(401, 'Faça login');
    return json(res, 200, { loja, nome_loja: await S.getNomeLoja(db), login: exigeLogin, usuario: user, operadores: exigeLogin ? [] : await A.nomesAtivos(db) });
  }
  if (exigeLogin && !user) throw new HttpError(401, 'Faça login');
  // PLANO_SUSPENSO: no site e na loja guardada no computador, aplicar e estornar esperam a correção apontada na revisão de 23/12 (docs/revisao-2026-12-23)
  const planoSuspenso = !!(process.env.VERCEL || process.env.STOCKFLOW_LOJA);
  if (planoSuspenso && metodo === 'POST' && /^\/api\/planograma\/\d+\/(aplicar|estornar)$/.test(url.pathname)) throw new HttpError(503, 'Aplicar e estornar o plano estão suspensos por enquanto, até uma correção no estoque. Desenhar, simular e publicar continuam funcionando.');
  const admin = !exigeLogin || user.papel === 'admin';
  if (metodo !== 'GET' && lojaPedida !== loja) throw outraLoja();

  if (metodo === 'GET' && url.pathname === '/api/export.xlsx') {
    if (!admin) throw new HttpError(403, 'Exportação exclusiva de administradores.');
    const buf = Buffer.from(await X.exportar(db));
    res.writeHead(200, {
      'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'Content-Disposition': `attachment; filename="Controle_Validade_${hojeISO()}.xlsx"`,
      'Content-Length': buf.length, 'Cache-Control': 'no-store',
    });
    return res.end(buf);
  }
  if (metodo === 'POST' && url.pathname === '/api/import') {
    if (!admin) throw new HttpError(403, 'apenas administradores');
    const buf = await lerCorpo(req, 4 * 1024 * 1024);
    return json(res, 200, await X.importar(db, buf, { substituir: url.searchParams.get('substituir') === '1' }));
  }

  for (const [m, re, opts, fn] of ROTAS) {
    if (m !== metodo) continue;
    const mt = url.pathname.match(re);
    if (!mt) continue;
    if (opts.admin && !admin) throw new HttpError(403, 'apenas administradores');
    let body = {};
    if (metodo === 'POST' || metodo === 'PUT' || metodo === 'PATCH') {
      const raw = await lerCorpo(req, FOLHA.LIMITE_CORPO[url.pathname] || IMP.LIMITE_CORPO[url.pathname] || 2 * 1024 * 1024);
      try { body = raw.length ? JSON.parse(raw.toString('utf8')) : {}; } catch { throw new HttpError(400, 'JSON inválido'); }
    }
    if (user && req.headers['x-operador-fila'] && req.headers['x-operador-fila'] !== encodeURIComponent(user.nome)) {
      throw new HttpError(403, 'A fila pertence a outro operador. Entre na conta de origem.');
    }
    if (url.pathname === '/api/leituras' && metodo === 'POST' && body?.conferir_operador === true
        && user && body.operador !== user.nome) {
      throw new HttpError(403, 'A sessão pertence a outro operador. Entre na conta do lançamento para enviá-lo.');
    }
    const operador = user ? user.nome : String(body.operador || 'LOCAL').trim().toUpperCase();
    const saida = await fn({ db, m: mt.slice(1), q: url.searchParams, body, user, operador });
    if (metodo === 'GET' && url.pathname === '/api/planograma') saida.plano_suspenso = planoSuspenso;
    if (saida && saida.__raw) { res.writeHead(saida.__raw.status, saida.__raw.headers); return res.end(saida.__raw.body); }   // resposta que não é JSON (CSV)
    return json(res, 200, saida);
  }
  throw new HttpError(404, 'rota não encontrada');
}

async function estatico(req, res, url, demo) {
  let p = decodeURIComponent(url.pathname);
  if (p === '/') p = '/index.html';
  if (p === '/coletor') p = '/coletor.html';
  if (p === '/login') p = '/login.html';
  if (p === '/briefing') p = '/briefing.html';
  if (p === '/rma') p = '/rma.html';
  if (p === '/conferencia') p = '/conferencia.html';
  if (p === '/briefing-semanal') p = '/briefing-semanal.html';
  const arq = path.normalize(path.join(PUBLIC, p));
  if (!arq.startsWith(PUBLIC + path.sep) || !fs.existsSync(arq) || fs.statSync(arq).isDirectory()) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('não encontrado');
  }
  const ext = path.extname(arq);
  const headers = { 'Content-Type': MIME[ext] || 'application/octet-stream', 'Cache-Control': 'no-cache', ...SEGURANCA };
  // Apenas recursos públicos. Não comprimir respostas de sessão ou dados da loja.
  if (['.html', '.css', '.js', '.svg'].includes(ext)) {
    headers.Vary = 'Accept-Encoding';
    const aceita = (req.headers['accept-encoding'] || '').split(',').some(x =>
      /^gzip(?:\s*;\s*q\s*=\s*(?:1(?:\.0+)?|0?\.\d*[1-9]\d*))?$/i.test(x.trim()));
    const pagina = demo && !p.startsWith('/vendor/') && ext !== '.svg';
    if (pagina || aceita) {
      let bytes = pagina ? Buffer.from(require('./demo-local').pagina(arq)) : await fs.promises.readFile(arq);
      if (aceita && bytes.length > 1024) {
        bytes = await require('node:util').promisify(require('node:zlib').gzip)(bytes, { level: 4 });
        headers['Content-Encoding'] = 'gzip';
      }
      headers['Content-Length'] = bytes.length;
      res.writeHead(200, headers);
      return res.end(bytes);
    }
  }
  res.writeHead(200, headers);
  fs.createReadStream(arq).pipe(res);
}

async function handler(req, res, { estaticos = false, demo = false } = {}) {
  try {
    let url;
    try { url = new URL(req.url, 'http://x'); decodeURIComponent(url.pathname); }
    catch { throw new HttpError(400, 'endereço inválido'); }      // sem isto um pedido malformado derruba o servidor
    if (demo && ['/api/folha/ler', '/api/import'].includes(url.pathname))
      throw new HttpError(403, 'Operação indisponível na demonstração.');
    if (url.pathname.startsWith('/api')) liberaApp(req, res);
    if (url.pathname.startsWith('/api') && req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
    if (url.pathname.startsWith('/api')) await api(req, res, url);
    else if (estaticos) await estatico(req, res, url, demo);
    else { res.writeHead(404); res.end(); }
  } catch (e) {
    const status = e instanceof HttpError ? e.status : 500;
    if (status === 500) console.error(e);
    if (!res.headersSent) json(res, status, { erro: status === 500 ? 'erro interno' : e.message, ...(status === 401 ? { login: true } : {}), ...(status < 500 && e.dados ? e.dados : {}) });
    else res.end();
  }
}

module.exports = { handler };
