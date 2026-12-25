const crypto = require('node:crypto');
const { HttpError, agoraISO } = require('./util');

const DIAS_SESSAO = 14;
const MAX_FALHAS = 5;
const BLOQUEIO_MIN = 10;
const PIN_RE = /^\d{6,8}$/;

let segredoLocal = null;
function segredo() {
  if (process.env.SESSION_SECRET && process.env.SESSION_SECRET.length >= 24) return process.env.SESSION_SECRET;
  if (process.env.VERCEL) throw new HttpError(500, 'SESSION_SECRET não configurado no servidor (mínimo 24 caracteres)');
  segredoLocal = segredoLocal || crypto.randomBytes(32).toString('hex'); // só desenvolvimento: sessões caem ao reiniciar
  return segredoLocal;
}

// Login obrigatório na Vercel, na rede (--lan) ou com REQUIRE_LOGIN=1. Só fica livre no localhost.
function loginObrigatorio() {
  return !!process.env.STOCKFLOW_LOJA || !!process.env.VERCEL || process.env.REQUIRE_LOGIN === '1' || process.argv.includes('--lan');
}

const normNome = n => String(n ?? '').trim().toUpperCase().replace(/\s+/g, ' ');
// compara nomes sem acento e sem espaços repetidos ("José" entra como JOSE)
const semAcento = n => normNome(n).normalize('NFD').replace(new RegExp(String.fromCharCode(92) + 'p{Diacritic}', 'gu'), '');

function hashPin(pin, salt) {
  return crypto.scryptSync(pin, salt, 32).toString('hex');
}

function iguais(a, b) {
  const x = Buffer.from(a, 'hex'), y = Buffer.from(b, 'hex');
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

async function salvarUsuario(db, { nome, pin, papel, ativo }) {
  nome = normNome(nome);
  if (!nome || nome.length > 40) throw new HttpError(400, 'nome inválido');
  if (papel !== undefined && !['admin', 'operador'].includes(papel)) throw new HttpError(400, 'papel deve ser admin ou operador');
  if (pin !== undefined && pin !== null && pin !== '' && !PIN_RE.test(String(pin))) throw new HttpError(400, 'o PIN deve ter de 6 a 8 números');
  // Serializa as alterações de equipe por banco: dois admins que se desativam juntos não deixam a loja sem acesso.
  return db.tx(async t => {
    await t.get('SELECT pg_advisory_xact_lock(727280)');
    const atual = await t.get('SELECT * FROM usuarios WHERE nome = ?', [nome]);
    const vaiAtivar = atual ? atual.ativo !== 1 && !!ativo : ativo !== false;
    // Não introduza outra ambiguidade entre contas ativas. Homônimos históricos continuam editáveis.
    if (vaiAtivar) {
      const ativos = await t.all('SELECT nome FROM usuarios WHERE ativo=1 AND nome<>?', [nome]);
      if (ativos.some(u => semAcento(u.nome) === semAcento(nome)))
        throw new HttpError(409, 'Já existe um usuário ativo com nome equivalente. Use um nome distinto, não apenas outro acento.');
    }
    if (!atual) {
      const salt = crypto.randomBytes(16).toString('hex');
      await t.run('INSERT INTO usuarios(nome, papel, pin_hash, salt, ativo, criado_em) VALUES(?,?,?,?,?,?)',
        [nome, papel || 'operador', pin ? hashPin(String(pin), salt) : null, pin ? salt : null, ativo === false ? 0 : 1, agoraISO()]);
      return nome;
    }
    if (atual.papel === 'admin' && atual.ativo === 1 && (papel === 'operador' || (ativo !== undefined && !ativo))) {
      const temPin = !!(atual.pin_hash && atual.salt);
      const outroComPin = temPin ? " AND pin_hash IS NOT NULL AND pin_hash<>'' AND salt IS NOT NULL AND salt<>''" : '';
      const outros = await t.get("SELECT COUNT(*) n FROM usuarios WHERE papel='admin' AND ativo=1 AND nome<>?" + outroComPin, [nome]);
      if (!outros.n) throw new HttpError(409, temPin
        ? 'Precisa existir pelo menos um administrador ativo com PIN. Configure outro antes de retirar este.'
        : 'precisa existir pelo menos um administrador ativo');
    }
    if (pin) {
      const salt = crypto.randomBytes(16).toString('hex');
      await t.run('UPDATE usuarios SET pin_hash=?, salt=?, versao_sessao=versao_sessao+1, falhas=0, bloqueado_ate=NULL WHERE nome=?', [hashPin(String(pin), salt), salt, nome]);
    }
    if (pin) await t.run('DELETE FROM aparelhos_pin WHERE nome=?', [nome]);
    if (papel) await t.run('UPDATE usuarios SET papel=?, versao_sessao=versao_sessao+CASE WHEN papel<>? THEN 1 ELSE 0 END WHERE nome=?', [papel, papel, nome]);
    if (ativo !== undefined) await t.run('UPDATE usuarios SET ativo=?, versao_sessao=versao_sessao+CASE WHEN ativo=1 AND ?=0 THEN 1 ELSE 0 END WHERE nome=?', [ativo ? 1 : 0, ativo ? 1 : 0, nome]);
    return nome;
  });
}

async function listarUsuarios(db) {
  return db.all('SELECT nome, papel, ativo, (pin_hash IS NOT NULL) AS tem_pin, falhas, bloqueado_ate FROM usuarios ORDER BY nome');
}

async function nomesAtivos(db) {
  return (await db.all('SELECT nome FROM usuarios WHERE ativo=1 ORDER BY nome')).map(r => r.nome);
}

async function login(db, nome, pin, aparelho) {
  const digitado = normNome(nome);
  const ativos = await db.all('SELECT * FROM usuarios WHERE ativo = 1');
  let u = ativos.find(x => x.nome === digitado);
  if (!u) {
    // A tolerância a acento só é segura quando identifica uma única conta; nunca debite o PIN de outra pessoa.
    const aproximados = ativos.filter(x => semAcento(x.nome) === semAcento(digitado));
    if (aproximados.length > 1) throw new HttpError(401, 'Há nomes parecidos na equipe. Digite o seu nome exatamente como aparece em Configurações → Equipe.');
    u = aproximados[0];
  }
  const pinTxt = String(pin ?? '').replace(new RegExp(String.fromCharCode(92) + 'D', 'g'), '');       // ignora espaços e traços colados ou digitados
  if (!u) throw new HttpError(401, 'Usuário não encontrado. Digite o seu nome como aparece em Configurações → Equipe.');
  // Toda tentativa da conta usa a mesma trava, inclusive durante uma troca de PIN.
  // Uma recusa precisa confirmar a transação para preservar o contador.
  const resultado = await db.tx(async t => {
    u = await t.get('SELECT * FROM usuarios WHERE nome=? AND ativo=1 FOR UPDATE', [u.nome]);
    if (!u?.pin_hash) throw new HttpError(401, 'Este usuário ainda não tem PIN. Peça a um administrador para criar um em Configurações → Equipe.');
    const resumo = codigo => crypto.createHash('sha256').update(u.salt + ':' + codigo).digest('hex');
    const hash = typeof aparelho === 'string' && /^[a-f0-9]{64}$/.test(aparelho) ? resumo(aparelho) : null;
    const conhecido = hash && await t.get('SELECT * FROM aparelhos_pin WHERE nome=? AND codigo_hash=?', [u.nome, hash]);
    const contador = conhecido || u;
    const registrar = (n, ate) => conhecido
      ? t.run('UPDATE aparelhos_pin SET falhas=?, bloqueado_ate=? WHERE nome=? AND codigo_hash=?', [n, ate, u.nome, hash])
      : t.run('UPDATE usuarios SET falhas=?, bloqueado_ate=? WHERE nome=?', [n, ate, u.nome]);
    if (contador.bloqueado_ate > agoraISO()) {
      const min = Math.max(1, Math.ceil((Date.parse(contador.bloqueado_ate) - Date.now()) / 60000));
      return new HttpError(429, 'Muitas tentativas erradas. Tente de novo em ' + min + ' min, ou peça a um administrador para criar um PIN novo.');
    }
    if (!iguais(hashPin(pinTxt, u.salt), u.pin_hash)) {
      const n = contador.falhas + 1;
      if (n >= MAX_FALHAS) {
        await registrar(0, new Date(Date.now() + BLOQUEIO_MIN * 60000).toISOString());
        return new HttpError(429, 'PIN incorreto. Acesso bloqueado por ' + BLOQUEIO_MIN + ' min. Um administrador pode criar um PIN novo agora.');
      }
      await registrar(n, null);
      return new HttpError(401, 'PIN incorreto. Restam ' + (MAX_FALHAS - n) + ' tentativa(s).');
    }
    await registrar(0, null);
    const pessoa = { nome: u.nome, papel: u.papel };
    if (typeof aparelho === 'string' && !conhecido) {
      pessoa.aparelho = crypto.randomBytes(32).toString('hex');
      await t.run('INSERT INTO aparelhos_pin(nome,codigo_hash) VALUES(?,?)', [u.nome, resumo(pessoa.aparelho)]);
    }
    return Object.defineProperty(pessoa, 'versao', { value: u.versao_sessao });
  });
  if (resultado instanceof Error) throw resultado;
  return resultado;
}

// Token assinado: base64url(json) + "." + HMAC. Papel e validade conferidos de novo no banco a cada pedido.
function assinar(dados) {
  const corpo = Buffer.from(JSON.stringify(dados)).toString('base64url');
  const mac = crypto.createHmac('sha256', segredo()).update(corpo).digest('base64url');
  return `${corpo}.${mac}`;
}

function verificar(token) {
  if (!token || !token.includes('.')) return null;
  const [corpo, mac] = token.split('.');
  const esperado = crypto.createHmac('sha256', segredo()).update(corpo).digest('base64url');
  const a = Buffer.from(mac), b = Buffer.from(esperado);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const d = JSON.parse(Buffer.from(corpo, 'base64url').toString());
    return d.exp > Date.now() ? d : null;
  } catch { return null; }
}

const tokenSessao = (nome, versao = 0) => assinar({ u: nome, v: versao, id: crypto.randomUUID(), loja: process.env.STOCKFLOW_LOJA || undefined, exp: Date.now() + DIAS_SESSAO * 864e5 });

function cookieSessao(nome, seguro, versao) {
  return `vs=${tokenSessao(nome, versao)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${DIAS_SESSAO * 86400}${seguro ? '; Secure' : ''}`;
}

const cookieLogout = seguro => `vs=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${seguro ? '; Secure' : ''}`;

function lerCookie(req, nome) {
  const c = req.headers.cookie || '';
  for (const parte of c.split(';')) {
    const i = parte.indexOf('=');
    if (i > 0 && parte.slice(0, i).trim() === nome) return parte.slice(i + 1).trim();
  }
  return null;
}

// O navegador manda a sessão no cookie; o app instalado, no cabeçalho Authorization. Se o cabeçalho veio, só ele vale.
function tokenDaRequisicao(req) {
  const m = /^Bearer ([\w-]+\.[\w-]+)$/.exec(req.headers.authorization || '');
  return req.headers.authorization ? (m ? m[1] : null) : lerCookie(req, 'vs');
}

async function encerrar(db, req) {
  const d = verificar(tokenDaRequisicao(req));
  if (!d?.id || (d.loja || '') !== (process.env.STOCKFLOW_LOJA || '')) return;
  await db.run('INSERT INTO sessoes_encerradas(id,exp) VALUES(?,?) ON CONFLICT DO NOTHING', [d.id, d.exp]);
  await db.run('DELETE FROM sessoes_encerradas WHERE exp <= ?', [Date.now()]);
}

async function usuarioDaRequisicao(db, req) {
  const d = verificar(tokenDaRequisicao(req));
  if (!d || (d.loja || '') !== (process.env.STOCKFLOW_LOJA || '')) return null;
  // Sessões antigas sem identificador precisam de novo login.
  if (!d.id || !Number.isInteger(d.v)) return null;
  const u = await db.get('SELECT nome, papel FROM usuarios WHERE nome=? AND ativo=1 AND versao_sessao=? AND NOT EXISTS (SELECT 1 FROM sessoes_encerradas WHERE id=?)', [d.u, d.v, d.id]);
  return u || null;
}

module.exports = { encerrar, loginObrigatorio, salvarUsuario, listarUsuarios, nomesAtivos, login, tokenSessao, cookieSessao, cookieLogout, usuarioDaRequisicao, normNome };
