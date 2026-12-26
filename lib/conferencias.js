'use strict';
// Conferências: sessões de bipagem em rajada (recebimento, validade, contagem) e o resumo automático da ronda do dia.
//   RECEBIMENTO  EAN + quantidade; só registra, NÃO mexe no estoque.
//   VALIDADE     EAN + lote + validade (+ endereço opcional); só CORRIGE o estoque: a quantidade bipada vira o saldo do lote (não soma).
//                Lote igual ao do app: confere/ajusta. Outro lote ou validade no mesmo endereço, ou produto que não estava lá: pergunta antes (409).
//   CONTAGEM     EAN + quantidade (+ endereço opcional); só registra.
//   RONDA        resumo somente leitura, criado sozinho quando o coletor encerra a Ronda do dia.
// A mesma leitura (client_id) pode chegar mais de uma vez (fila offline): nunca soma duas vezes.
const crypto = require('node:crypto');
const S = require('./service');
const U = require('./util');

const { HttpError } = U;

const TIPOS = ['RECEBIMENTO', 'VALIDADE', 'CONTAGEM'];   // os que a pessoa abre; RONDA nasce do coletor
const QTD_MAX = 99999;

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS conferencias (
    id BIGSERIAL PRIMARY KEY, tipo TEXT NOT NULL, operador TEXT NOT NULL, nota TEXT, aberta_em TEXT NOT NULL,
    fechada_em TEXT, obs TEXT, endereco TEXT, client_id TEXT UNIQUE)`,
  `CREATE INDEX IF NOT EXISTS ix_conf_aberta ON conferencias(aberta_em)`,
  // Aberta (bipando) -> Finalizada (fechada) -> Processada (lançada no sistema da loja pelo setor responsável)
  `ALTER TABLE conferencias ADD COLUMN IF NOT EXISTS processada_em TEXT`,
  `ALTER TABLE conferencias ADD COLUMN IF NOT EXISTS processada_por TEXT`,
  // sobe a cada troca do endereço padrão: o aparelho que não viu a última troca recebe conflito em vez de sobrescrever
  `ALTER TABLE conferencias ADD COLUMN IF NOT EXISTS endereco_versao INTEGER NOT NULL DEFAULT 0`,
  // esperado: reservado para a futura carga da NF (verde = igual, vermelho = a mais, laranja = a menos); na RONDA guarda o saldo do sistema
  `CREATE TABLE IF NOT EXISTS conferencia_itens (
    id BIGSERIAL PRIMARY KEY, conferencia_id BIGINT NOT NULL, ean TEXT NOT NULL, qtd INTEGER NOT NULL DEFAULT 1,
    lote TEXT, validade TEXT, endereco TEXT, esperado INTEGER, grupos TEXT, client_id TEXT UNIQUE,
    criado_em TEXT NOT NULL, atualizado_em TEXT)`,
  `CREATE INDEX IF NOT EXISTS ix_confit_conf ON conferencia_itens(conferencia_id)`,
  // quem leu quanto em cada linha (JSON {NOME: qtd}): várias pessoas podem bipar na mesma conferência
  `ALTER TABLE conferencia_itens ADD COLUMN IF NOT EXISTS por TEXT`,
  // leituras já aplicadas (uma linha por client_id): é o que torna o reenvio da fila offline inofensivo
  `CREATE TABLE IF NOT EXISTS conferencia_ops (client_id TEXT PRIMARY KEY, conferencia_id BIGINT NOT NULL)`,
  // edições de linha já aplicadas ficam na mesma tabela, com o resumo do pedido: é o que separa "repetiu" de "mudou de ideia" (ADR-0010)
  `ALTER TABLE conferencia_ops ADD COLUMN IF NOT EXISTS pedido TEXT`,
  // linhas removidas a pedido (não as juntadas por edição): é o que separa "já removido" de "nunca existiu" no reenvio
  // versão da linha (ADR-0010): sobe a cada leitura ou correção, e é o que separa "a tela via isto" de "a linha já é outra".
  // mudanca (JSON { por, op, troca }): quem mexeu por último, com qual pedido, e se lote, validade ou endereço já foram corrigidos.
  `ALTER TABLE conferencia_itens ADD COLUMN IF NOT EXISTS versao INTEGER NOT NULL DEFAULT 0`,
  `ALTER TABLE conferencia_itens ADD COLUMN IF NOT EXISTS mudanca TEXT`,
  `CREATE TABLE IF NOT EXISTS conferencia_removidos (item_id BIGINT PRIMARY KEY, conferencia_id BIGINT NOT NULL, client_id TEXT, por TEXT)`,
];

const COL = new Intl.Collator('pt-BR', { sensitivity: 'base' });   // sem diferença de acento e caixa
const nomeOrdem = i => i.nome || i.ean;
const comparaItens = (a, b) => COL.compare(nomeOrdem(a), nomeOrdem(b)) || COL.compare(a.lote || '', b.lote || '')
  || (a.validade || '').localeCompare(b.validade || '') || COL.compare(a.endereco || '', b.endereco || '') || a.ean.localeCompare(b.ean) || a.id - b.id;

const minutos = (de, ate) => Math.max(0, Math.round(((ate ? Date.parse(ate) : Date.now()) - Date.parse(de)) / 60000));
const txt = (v, max) => { const s = v === undefined || v === null ? '' : String(v).trim(); return s ? s.slice(0, max) : null; };

function inteiro(v, nome, min = 1) {
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > QTD_MAX) throw new HttpError(400, `${nome} inválida`);
  return n;
}

function enderecoOuNulo(v) {
  const e = U.normEndereco(v);
  if (!e) return null;
  const erro = U.erroEndereco(e);
  if (erro) throw new HttpError(400, erro);
  return e;
}

const SQL_STATS = `SELECT c.*, COALESCE(s.itens,0) AS itens, COALESCE(s.linhas,0) AS linhas, COALESCE(s.eans,0) AS eans
  FROM conferencias c LEFT JOIN (SELECT conferencia_id, SUM(qtd) AS itens, COUNT(*) AS linhas, COUNT(DISTINCT ean) AS eans
    FROM conferencia_itens GROUP BY conferencia_id) s ON s.conferencia_id = c.id`;

function formata(c) {
  return { ...c, id: Number(c.id), itens: Number(c.itens), linhas: Number(c.linhas), eans: Number(c.eans),
    aberta: !c.fechada_em, minutos: minutos(c.aberta_em, c.fechada_em),
    processada: !!c.processada_em, min_ate_processar: c.fechada_em && c.processada_em ? minutos(c.fechada_em, c.processada_em) : null };
}

async function obter(db, id) {
  const c = await db.get(`${SQL_STATS} WHERE c.id = ?`, [Number(id)]);
  if (!c) throw new HttpError(404, 'conferência não encontrada');
  return formata(c);
}

function exigeAberta(c) {
  if (c.tipo === 'RONDA') throw new HttpError(409, 'O resumo da ronda é somente leitura');
  if (!c.aberta) throw new HttpError(409, 'Esta conferência já foi fechada e não pode mais ser alterada');
}

const { txRepete } = S;

// Variante B: apagar, editar e remover item rodam numa transação só, com a conferência travada (FOR UPDATE),
// a mesma trava de adicionarItem. Assim um item que chega no meio espera, e nada fica estornado pela metade.
const travada = fn => async (db, id, ...resto) => {
  const c0 = await obter(db, id);
  return txRepete(db, async t => { await t.get('SELECT id FROM conferencias WHERE id = ? FOR UPDATE', [c0.id]); await S.travaLeitura(t); return fn(t, c0.id, ...resto); });
};

// ---------- sessão ----------
// horário informado pelo aparelho (conferência feita offline): vale se for uma data válida e não estiver no futuro
const tsAparelho = v => { const t = v ? Date.parse(v) : NaN; return Number.isFinite(t) && t <= Date.now() + 5 * 60000 && t > Date.now() - 31 * 864e5 ? new Date(t).toISOString() : U.agoraISO(); };

async function abrir(db, { tipo, operador, nota, endereco, obs, client_id, ts }) {
  tipo = String(tipo || '').toUpperCase();
  if (!TIPOS.includes(tipo)) throw new HttpError(400, `tipo deve ser um de ${TIPOS.join(', ')}`);
  operador = String(operador || '').trim();
  if (!operador) throw new HttpError(400, 'informe o operador');
  const cid = txt(client_id, 80);
  if (cid) {
    const ex = await db.get('SELECT id FROM conferencias WHERE client_id = ?', [cid]);
    if (ex) return obter(db, ex.id);
  }
  const end = tipo === 'RECEBIMENTO' ? null : enderecoOuNulo(endereco);
  try {
    const r = await db.get('INSERT INTO conferencias(tipo, operador, nota, aberta_em, obs, endereco, client_id) VALUES(?,?,?,?,?,?,?) RETURNING id',
      [tipo, operador, txt(nota, 40), tsAparelho(ts), txt(obs, 300), end, cid]);
    return obter(db, r.id);
  } catch (e) {
    if (e && e.code === '23505' && cid) return obter(db, (await db.get('SELECT id FROM conferencias WHERE client_id = ?', [cid])).id);
    throw e;
  }
}

// Grava só os campos enviados, com a conferência travada: anotar a nota não devolve um endereço lido antes.
async function atualizar(db, id, d, quem) {
  if (quem && (d.nota !== undefined || d.obs !== undefined))
    await autoriza(db, id, null, quem, 'Só quem abriu ou um administrador pode mudar a nota ou a observação.');
  const c0 = await obter(db, id);
  return txRepete(db, async t => {
    await t.get('SELECT id FROM conferencias WHERE id = ? FOR UPDATE', [c0.id]);
    const c = await obter(t, c0.id);
    exigeAberta(c);
    if (d.nota !== undefined) await t.run('UPDATE conferencias SET nota=? WHERE id=?', [txt(d.nota, 40), c.id]);
    if (d.obs !== undefined) await t.run('UPDATE conferencias SET obs=? WHERE id=?', [txt(d.obs, 300), c.id]);
    if (d.endereco !== undefined && c.tipo !== 'RECEBIMENTO') {
      const endereco = enderecoOuNulo(d.endereco), vista = d.endereco_versao;   // programa antigo não manda a versão
      if (vista !== undefined && (!Number.isSafeInteger(vista) || vista < 0)) throw new HttpError(400, 'versão do endereço inválida');
      if (endereco !== c.endereco) {
        if (vista !== undefined && vista !== c.endereco_versao)
          throw new HttpError(409, 'O endereço desta conferência mudou em outro aparelho.', { endereco_mudou: true, endereco: c.endereco, endereco_versao: c.endereco_versao });
        await t.run('UPDATE conferencias SET endereco=?, endereco_versao=endereco_versao+1 WHERE id=?', [endereco, c.id]);
      }
    }
    return obter(t, c.id);
  });
}

// Variante E (decisão, 22/12/2026): só quem abriu a conferência ou um administrador a finaliza.
const fechar = travada(async (db, id, ts, quem) => {
  if (quem) await autoriza(db, id, null, quem, 'Só quem abriu a conferência ou um administrador pode finalizá-la.');
  const c = await obter(db, id);
  if (!c.aberta) return c;                       // fechar de novo não muda nada
  exigeAberta(c);
  if (!c.linhas) throw new HttpError(400, 'Nenhum item foi lido. Apague a conferência em vez de fechar.');
  await db.run('UPDATE conferencias SET fechada_em=? WHERE id=? AND fechada_em IS NULL', [Date.parse(tsAparelho(ts)) >= Date.parse(c.aberta_em) ? tsAparelho(ts) : U.agoraISO(), c.id]);
  return obter(db, c.id);
});

// "Processada": o setor responsável já lançou esta conferência no sistema da loja. Só depois de finalizada; processar de novo não muda nada.
async function processar(db, id, operador) {
  const c = await obter(db, id);
  if (c.tipo === 'RONDA') throw new HttpError(409, 'O resumo da ronda não precisa ser processado');
  if (c.aberta) throw new HttpError(409, 'Finalize a conferência antes de marcar como processada');
  if (c.processada) return c;
  await db.run('UPDATE conferencias SET processada_em=?, processada_por=? WHERE id=? AND processada_em IS NULL', [U.agoraISO(), String(operador || '').slice(0, 40) || null, c.id]);
  return obter(db, c.id);
}

// Antes de mexer no estoque, confere se TODOS os lançamentos da conferência podem ser desfeitos.
// Sem isso, uma recusa no meio deixava a conferência aberta com parte dos itens já estornados.
async function confereDesfazer(db, grupos) {
  if (!grupos.length) return;
  const evs = await db.all(`SELECT * FROM eventos WHERE grupo IN (${grupos.map(() => '?').join(',')}) AND desfeito=0 AND historico=0`, grupos);
  if (evs.some(S.mudaValidade)) throw new HttpError(409, S.MSG_VALIDADE + ' A conferência não foi apagada.');
  const porLote = new Map();
  for (const e of evs) porLote.set(e.lote_id, (porLote.get(e.lote_id) || 0) + Number(e.delta));
  for (const [loteId, soma] of porLote) {
    const l = await db.get('SELECT qtd FROM lotes WHERE id=?', [loteId]);
    if (!l || Number(l.qtd) - soma < 0) throw new HttpError(409, 'O saldo mudou depois da conferência. A conferência não foi apagada.');
  }
}

// Variante C: quando a rota informa "quem", a permissão é conferida dentro da transação, com a conferência travada.
const apagar = travada(async (db, id, { autor, quem } = {}) => {
  if (quem) await autoriza(db, id, null, quem);
  const c = await obter(db, id);
  exigeAberta(c);
  const itensConf = await db.all('SELECT * FROM conferencia_itens WHERE conferencia_id=? ORDER BY id DESC', [c.id]);
  const fechamento = (await db.all(`SELECT DISTINCT grupo FROM eventos WHERE client_id LIKE ? AND desfeito=0`, [`conf-${c.id}-f-%`])).map(g => g.grupo);
  await confereDesfazer(db, [...new Set([...itensConf.flatMap(gruposDe), ...fechamento])]);
  for (const it of itensConf) await desfazerEstoque(db, it, { autor });
  // baixas do "fechar o módulo" (não achei / vendido) também voltam
  for (const g of fechamento) {
    try { await S.desfazer(db, g, autor); } catch (e) { if (!(e instanceof HttpError) || e.status !== 404) throw e; }
  }
  await db.tx(async t => {
    await t.run('DELETE FROM conferencia_itens WHERE conferencia_id=?', [c.id]);
    await t.run('DELETE FROM conferencia_ops WHERE conferencia_id=?', [c.id]);
    await t.run('DELETE FROM conferencia_removidos WHERE conferencia_id=?', [c.id]);
    await t.run('DELETE FROM conferencias WHERE id=?', [c.id]);
  });
  return { ok: true };
});

// Permissão na fronteira (rotas), fechada por padrão: só passa admin === true, quem abriu a conferência
// ou, para um item, quem fez sozinho todas as leituras dele. Sem nome, recusa.
// Variante E: diz à fila do aparelho que reenviar não adianta (outros 403, como sessão trocada, continuam esperando).
const SEM_PERMISSAO = { sem_permissao: true };
async function autoriza(db, id, ref, { nome, admin }, msgConferencia = 'Só quem abriu a conferência ou um administrador pode apagá-la.') {
  if (admin === true) return;
  const c = await obter(db, id);
  const eu = quemLe(nome);
  if (eu !== '?' && eu === quemLe(c.operador)) return;
  if (ref === null || ref === undefined) throw new HttpError(403, msgConferencia, SEM_PERMISSAO);
  const autores = Object.keys(porDe(await acharItem(db, c.id, ref)));
  if (eu !== '?' && autores.length === 1 && autores[0] === eu) return;
  throw new HttpError(403, 'Só quem leu este item, quem abriu a conferência ou um administrador pode alterá-lo.', SEM_PERMISSAO);
}

// filtros: tipo, operador, data (um dia, fuso da loja) ou de/ate (AAAA-MM-DD)
async function listar(db, { tipo, operador, data, de, ate, limite } = {}) {
  const where = [], args = [];
  if (tipo) { where.push('c.tipo = ?'); args.push(String(tipo).toUpperCase()); }
  if (operador) { where.push('UPPER(c.operador) = ?'); args.push(String(operador).trim().toUpperCase()); }
  const dia = x => (/^\d{4}-\d{2}-\d{2}$/.test(x || '') ? x : null);
  const d0 = dia(data) || dia(de), d1 = dia(data) || dia(ate);
  // janela larga em UTC; o corte exato é feito abaixo, no dia da loja
  if (d0) { where.push('c.aberta_em >= ?'); args.push(new Date(Date.parse(d0 + 'T00:00:00Z') - 864e5).toISOString()); }
  if (d1) { where.push('c.aberta_em < ?'); args.push(new Date(Date.parse(d1 + 'T00:00:00Z') + 2 * 864e5).toISOString()); }
  let rows = await db.all(`${SQL_STATS} ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY c.aberta_em DESC, c.id DESC LIMIT 1000`, args);
  rows = rows.map(formata);
  if (d0 || d1) rows = rows.filter(c => { const dd = U.hojeISO(new Date(c.aberta_em)); return (!d0 || dd >= d0) && (!d1 || dd <= d1); });
  return rows.slice(0, Math.min(+limite || 200, 500));
}

// ---------- itens ----------
const chaveItem = i => [i.ean, i.lote || '', i.validade || '', i.endereco || ''];

async function itens(db, c) {
  if (c.tipo === 'RONDA') await sincronizaRonda(db, c);
  const rows = await db.all(`SELECT i.*, p.nome FROM conferencia_itens i LEFT JOIN produtos p ON p.ean = i.ean WHERE i.conferencia_id = ?`, [c.id]);
  return rows.map(({ grupos, mudanca, ...r }) => ({ ...r, id: Number(r.id), qtd: Number(r.qtd), esperado: r.esperado === null ? null : Number(r.esperado), por: porDe(r), versao: versaoDe(r) })).sort(comparaItens);
}

async function detalhe(db, id) {
  let c = await obter(db, id);
  const lista = await itens(db, c);
  if (c.tipo === 'RONDA') c = await obter(db, id);
  const tot = new Map();
  for (const i of lista) for (const [n, q] of Object.entries(i.por)) tot.set(n, (tot.get(n) || 0) + Number(q));
  const dono = quemLe(c.operador);
  if (!tot.has(dono)) tot.set(dono, 0);
  c.participantes = [...tot].map(([nome, itens]) => ({ nome, itens })).sort((a, b) => b.itens - a.itens);
  return { conferencia: c, itens: lista };
}

async function acharItem(db, confId, ref) {
  const r = String(ref);
  const it = /^\d+$/.test(r) ? await db.get('SELECT * FROM conferencia_itens WHERE id=? AND conferencia_id=?', [Number(r), confId])
    : await db.get('SELECT * FROM conferencia_itens WHERE client_id=? AND conferencia_id=?', [r, confId]);
  if (!it) throw new HttpError(404, 'item não encontrado');
  return it;
}

const quemLe = op => String(op || '').trim().toUpperCase().slice(0, 40) || '?';
const porDe = it => { try { const p = JSON.parse(it.por || '{}'); return p && typeof p === 'object' ? p : {}; } catch { return {}; } };
const mudancaDe = it => { try { return JSON.parse(it.mudanca || '{}') || {}; } catch { return {}; } };
// O número acusa até o que mudou e voltou; o resumo acusa o que um servidor anterior, que não sobe o número, tiver mudado.
const versaoDe = it => `${Number(it.versao) || 0}.${crypto.createHash('sha256').update([it.ean, Number(it.qtd), it.lote || '', it.validade || '', it.endereco || ''].join('|')).digest('hex').slice(0, 12)}`;
const mudancaNova = (it, por, op, troca) => JSON.stringify({ por, op, ...(troca || (it && mudancaDe(it).troca) ? { troca: 1 } : {}) });
const gruposDe = it => { try { return JSON.parse(it.grupos || '[]'); } catch { return []; } };

// Se o layout moveu o lote depois da leitura, lançar o item de novo poria o saldo no endereço antigo outra vez (estoque em dobro).
async function semMudancaDeLayout(db, grupos) {
  if (!grupos.length) return;
  const moveu = await db.get(`SELECT 1 AS x FROM eventos p JOIN eventos i ON i.lote_id = p.lote_id AND p.id > i.id
    WHERE i.grupo IN (${grupos.map(() => '?').join(',')}) AND p.grupo LIKE 'plano-%' AND p.desfeito=0 LIMIT 1`, grupos);
  if (moveu) throw new HttpError(409, 'O layout da loja moveu este produto depois da leitura. Não dá para alterar este item: leia o produto de novo no endereço atual.');
}

// VALIDADE: desfaz no estoque o que este item lançou (do mais novo para o mais antigo)
// manterCorrecao (edição): o zeramento do lote antigo (modo "corrigir") continua valendo, senão o lote antigo ressuscita. Devolve os grupos mantidos.
async function desfazerEstoque(db, it, { manterCorrecao = false, autor } = {}) {
  const mantidos = [];
  for (const g of gruposDe(it).reverse()) {
    if (manterCorrecao && await db.get(`SELECT 1 AS x FROM eventos WHERE grupo=? AND client_id LIKE '%-x'`, [g])) { mantidos.unshift(g); continue; }
    try { await S.desfazer(db, g, autor); }
    catch (e) { if (!(e instanceof HttpError) || e.status !== 404) throw e; }   // 404: já desfeito
  }
  return mantidos;
}

// Editar lança a quantidade de novo por cima do saldo: se o lote andou depois da última leitura da linha (venda, contagem,
// outra caixa), isso apagaria o movimento. Mesma recusa da contagem com tela velha.
// Cada lote é conferido desde a contagem DELE. Ao juntar linhas, o destino vale desde a contagem da outra linha (B06): olhar só a
// última leitura desta deixava passar a venda feita entre as duas, e ela voltava ao estoque.
// Ordem das travas, a mesma do desfazer e da leitura: eventos das linhas, lotes que existem por ordem de número e, por último, o destino.
// O destino que ainda não existe é criado zerado aqui: quem o recebe ao mesmo tempo espera, e quem recebeu antes aparece na conferência.
// Devolve true quando o destino nasceu agora. Se a edição for recusada, a transação volta e ele some.
const SALDO_MUDOU = 'O saldo mudou depois desta leitura. Nada foi alterado. Apague a linha e leia o produto de novo.';
const DESTINO_MUDOU = 'O saldo do lote de destino mudou depois da contagem dele. Nada foi alterado. Conte de novo os dois lotes: apague as duas linhas e leia o produto outra vez.';
async function semMovimentoDeFora(db, c, it, outra, destino) {
  const meus = gruposDe(it), dela = outra ? gruposDe(outra) : [], todos = [...new Set([...meus, ...dela])];
  if (!meus.length) return false;
  const evs = await db.all(`SELECT id, grupo, lote_id, recebido_em, client_id FROM eventos WHERE grupo IN (${todos.map(() => '?').join(',')}) ORDER BY id DESC FOR UPDATE`, todos);
  const eu = evs.filter(e => meus.includes(e.grupo)), ela = evs.filter(e => dela.includes(e.grupo));
  if (!eu.length) return false;
  const achaDestino = () => db.get('SELECT id FROM lotes WHERE ean=? AND lote=? AND validade=? AND endereco=?', destino);
  const existia = await achaDestino(), daLinha = eu.map(e => Number(e.lote_id));
  const trava = [...new Set([...daLinha, ...(existia ? [Number(existia.id)] : [])])];
  await db.all(`SELECT id FROM lotes WHERE id IN (${trava.map(() => '?').join(',')}) ORDER BY id FOR UPDATE`, trava);
  const alvo = Number((existia || await S.acharOuCriarLote(db, ...destino, U.agoraISO())).id);
  const noLote = (lista, id) => lista.find(e => Number(e.lote_id) === id);                        // o mais novo dessa linha nesse lote
  const lancou = eu.filter(e => !/-x$/.test(e.client_id || ''));                                   // "-x": zerou o lote antigo e continua valendo
  for (const id of new Set([...trava, alvo])) {
    const desde = (id === alvo && (noLote(ela, id) || noLote(eu, id))) || noLote(lancou, id) || eu[0];
    const mexeu = await db.get(`SELECT 1 AS x FROM eventos WHERE lote_id=? AND grupo NOT LIKE 'plano-%' AND tipo<>'ETIQUETA' AND COALESCE(obs,'')<>?
      AND ((id>? AND desfeito=0) OR (tipo IN ('BAIXA','TRANSF_SAIDA','TRANSF_ENTRADA') AND estornado_em>?)) LIMIT 1`, [id, `Conferência #${c.id}`, desde.id, desde.recebido_em]);
    if (mexeu) throw new HttpError(409, id === alvo && outra ? DESTINO_MUDOU : SALDO_MUDOU);
  }
  // Na Validade a quantidade da linha é o saldo do lote. Se não bate, algo mudou o saldo sem deixar movimento depois da contagem (estorno antigo, por exemplo).
  const saldoDe = async x => { const l = await db.get('SELECT qtd FROM lotes WHERE ean=? AND lote=? AND validade=? AND endereco=?', [x.ean, x.lote, x.validade, x.endereco || '']); return l ? Number(l.qtd) : 0; };
  if (outra && await saldoDe(outra) !== Number(outra.qtd)) throw new HttpError(409, DESTINO_MUDOU);
  if (await saldoDe(it) !== Number(it.qtd)) throw new HttpError(409, SALDO_MUDOU);
  return !existia && !await db.get('SELECT 1 AS x FROM eventos WHERE lote_id=? LIMIT 1', [alvo]);
}

// Passa para o lote `k` o alerta e a etiqueta que o lote `de` tinha (só o alerta; a validade errada de `de` não vai junto).
// `havia`: como o destino estava antes de receber estas unidades. Etiqueta diferente segue a regra da mistura: na dúvida, etiquetar de novo.
async function levaAvisos(db, de, k, havia, confirmar = 0) {
  const l = await db.get('SELECT * FROM lotes WHERE ean=? AND lote=? AND validade=? AND endereco=?', [k.ean, k.lote, k.validade, k.endereco || '']);
  if (!l) return;
  const v = de.validade_alerta;
  // copiado mesmo sendo mais longo que a validade: ela pode ter sido lida errada e ser editada de volta
  const fica = { alerta: S.menorData(l.validade_alerta, v), confirmar: Math.max(Number(l.validade_confirmar), confirmar),
    acao: S.juntaEtiqueta(havia?.acao, Number(havia?.qtd) || 0, de.acao) };
  await S.gravaAvisos(db, l.id, fica);
  // o lançamento que trouxe as unidades guarda o antes e o depois: remover a linha devolve a etiqueta que o destino tinha
  const e = havia && await db.get('SELECT id, delta, aviso FROM eventos WHERE lote_id=? AND desfeito=0 ORDER BY id DESC LIMIT 1', [l.id]);
  if (e && Number(e.delta) > 0) await db.run('UPDATE eventos SET aviso=? WHERE id=?', [JSON.stringify([e.aviso ? JSON.parse(e.aviso)[0] : S.avisosDe(havia), fica]), e.id]);
}

// VALIDADE só corrige: o que se bipa vira o saldo do lote. Lote igual ao do app: confere (ou ajusta a quantidade).
// Sem lote igual: o app pergunta (409 com "pergunta") se é o mesmo lote com dado corrigido (modo 'corrigir' + lote_id)
// ou um lote novo (modo 'novo'); nunca cria estoque sozinho. Devolve os grupos de eventos (para estornar) e o que mudou.
// edicao: a linha já existia e os lotes estão travados (editarItem). `criado`: o destino nasceu nesta edição. `havia`: como o destino estava antes dela.
async function lancaValidade(db, c, { ean, lote, validade, endereco, total, saldoAnterior, modo, lote_id, operador, ts, cid, edicao }) {
  const end = endereco || '', grupos = [];
  const avisos = [];
  const lanca = async (d, sufixo) => {
    const r = await S.leitura(db, { operador, ts, obs: `Conferência #${c.id}`, ...d, client_id: `conf-${cid}-${sufixo}` });
    if (r.grupo) grupos.push(r.grupo);
    if (r.avisos) avisos.push(...r.avisos);
  };
  const CONFERIDO = 'Validade: conferido';
  const novo = async () => {
    await lanca({ tipo: 'RECEBIMENTO', ean, lote, validade, qtd: total, endereco: end, sem_endereco: !end }, 'n');
    const nl = await db.get('SELECT id, qtd FROM lotes WHERE ean=? AND lote=? AND validade=? AND endereco=?', [ean, lote, validade, end]);
    // O recebimento já travou o destino. Se alguém o preencheu antes, reverta também o ajuste da origem.
    if (Number(nl?.qtd) !== total) throw new HttpError(409, 'O lote mudou. Confira o endereço e conte de novo.');
    if (nl) await lanca({ tipo: 'CONTAGEM', lote_id: nl.id, qtd: total, motivo: CONFERIDO }, 'c');      // marca como conferido (não muda o saldo)
  };
  // Trava o lote lido e o de origem, por ordem de número, antes de decidir: quem espera outra operação terminar decide com o saldo novo.
  // Sem isto, duas pessoas com as mesmas unidades na mão (uma corrigindo o lote, outra lendo o antigo) deixavam o dobro.
  await db.all('SELECT id FROM lotes WHERE ean=? AND ((lote=? AND validade=? AND endereco=?) OR id=?) ORDER BY id FOR UPDATE', [ean, lote, validade, end, Number(lote_id) || 0]);
  // Duas telas podem ter recebido a mesma sugestão. Confira a origem sob trava antes de usar o destino.
  let origem;
  // Na mesma conferência, as leituras seguintes da fila já somam no item criado.
  if (saldoAnterior === undefined && modo === 'corrigir' && lote_id) {
    origem = await db.get('SELECT * FROM lotes WHERE id=? AND ean=? FOR UPDATE', [Number(lote_id), ean]);
    if (!origem) throw new HttpError(404, 'lote a corrigir não encontrado');
    if (Number(origem.qtd) <= 0 || (!edicao && end && origem.endereco !== end)) throw new HttpError(409, 'O lote mudou. Confira o endereço e conte de novo.');
  }
  const exato = await db.get('SELECT * FROM lotes WHERE ean=? AND lote=? AND validade=? AND endereco=?', [ean, lote, validade, end]);
  if (!edicao && origem && exato && Number(exato.qtd) > 0) throw new HttpError(409, 'O lote mudou. Confira o endereço e conte de novo.');
  // corrigir para um lote que já existe zerado ainda é corrigir: o lote errado precisa sair, senão o saldo dobra
  const paraZerado = exato && !Number(exato.qtd) && saldoAnterior === undefined && modo === 'corrigir' && lote_id && Number(lote_id) !== Number(exato.id);
  const outros = () => db.all(end ? 'SELECT id, lote, validade, endereco, qtd FROM lotes WHERE ean=? AND endereco=? AND qtd>0 ORDER BY validade' : 'SELECT id, lote, validade, endereco, qtd FROM lotes WHERE ean=? AND qtd>0 ORDER BY validade',
    end ? [ean, end] : [ean]);
  // lote zerado não está na prateleira: com outro lote do produto aqui, a pergunta é a mesma de quando ele não existe
  const pergunta = exato && !Number(exato.qtd) && saldoAnterior === undefined && !modo && (await outros()).length;
  if (edicao && (origem || edicao.criado)) {
    // as mesmas unidades: saem do lote antigo; o destino fica com o que esta conferência contou nele, inclusive por outra linha
    if (origem) await lanca({ tipo: 'AJUSTE', lote_id: origem.id, qtd: 0, motivo: `Corrigido para o lote ${lote} (${validade})${(origem.endereco || '') === end ? '' : ' em ' + (end || 'sem endereço')}` }, 'x');
    if (exato && Number(exato.qtd) > 0) await lanca({ tipo: 'CONTAGEM', lote_id: exato.id, qtd: total, saldo_visto: Number(exato.qtd), motivo: CONFERIDO }, 'a');
    else await novo();
    if (origem) await levaAvisos(db, origem, { ean, lote, validade, endereco: end }, edicao.havia);
    return { grupos, avisos };
  }
  if (exato && !paraZerado && !pergunta) {
    const antes = Number(exato.qtd);
    await lanca({ tipo: 'CONTAGEM', lote_id: exato.id, qtd: total, saldo_visto: saldoAnterior, motivo: CONFERIDO }, 'a');
    return { grupos, avisos, estoque: { acao: antes === total ? 'conferido' : 'ajustado', antes, depois: total } };
  }
  if (saldoAnterior !== undefined) throw new HttpError(409, 'O lote mudou. Confira o endereço e conte de novo.');
  if (origem) {
    const x = origem;
    await lanca({ tipo: 'AJUSTE', lote_id: x.id, qtd: 0, motivo: `Corrigido para o lote ${lote} (${validade})` }, 'x');
    await novo();
    // Corrigir o dado não separa as unidades: o alerta de mistura e a etiqueta continuam nelas. "A confirmar" fica resolvido pela leitura.
    await levaAvisos(db, x, { ean, lote, validade, endereco: end }, null);
    return { grupos, avisos, estoque: { acao: 'corrigido', antes: Number(x.qtd), depois: total, de: { lote: x.lote, validade: x.validade } } };
  }
  if (modo === 'novo') { await novo(); return { grupos, avisos, estoque: { acao: 'novo', antes: 0, depois: total } }; }
  const cand = await outros();
  throw new HttpError(409, cand.length ? 'O app já tem este produto aqui com outro lote ou outra validade' : 'Este produto não estava neste endereço',
    { pergunta: cand.length ? 'lote_diferente' : 'novo_lote', candidatos: cand.map(l => ({ id: Number(l.id), lote: l.lote, validade: l.validade, endereco: l.endereco, qtd: Number(l.qtd) })), lote, validade, endereco: end, total });
}

// Fechar o módulo: lotes que o app tem nos endereços conferidos e que não foram bipados. Quem confere decide o que aconteceu com eles.
async function faltantes(db, id) {
  const c = await obter(db, id);
  if (c.tipo !== 'VALIDADE') throw new HttpError(409, 'Só a conferência de Validade fecha módulos');
  const its = await db.all('SELECT ean, lote, validade, endereco FROM conferencia_itens WHERE conferencia_id = ?', [c.id]);
  const ends = [...new Set(its.map(i => i.endereco).filter(Boolean))].sort();
  if (!ends.length) return { modulos: [] };
  const lidos = new Set(its.map(i => [i.ean, i.lote || '', i.validade || '', i.endereco || ''].join('|')));
  const lotes = await db.all(`SELECT l.id, l.ean, l.lote, l.validade, l.endereco, l.qtd, p.nome,
    (SELECT COALESCE(MAX(e.id),0) FROM eventos e WHERE e.lote_id=l.id) AS visto_ate
    FROM lotes l LEFT JOIN produtos p ON p.ean = l.ean
    WHERE l.qtd > 0 AND l.endereco IN (${ends.map(() => '?').join(',')}) ORDER BY l.endereco, p.nome, l.validade`, ends);
  return { modulos: ends.map(e => ({ endereco: e, lidos: its.filter(i => i.endereco === e).length,
    faltam: lotes.filter(l => l.endereco === e && !lidos.has([l.ean, l.lote, l.validade, l.endereco].join('|')))
      .map(l => ({ id: Number(l.id), ean: l.ean, nome: l.nome, lote: l.lote, validade: l.validade, qtd: Number(l.qtd), endereco: l.endereco, visto_ate: Number(l.visto_ate) })) })).filter(m => m.faltam.length) };
}

// acao: 'nao_achei' (zera o lote; os outros do endereço passam a valer pela validade mais curta) ou 'vendido' (baixa por Venda, que conta na perda evitada)
// Variante C: todos os lotes do "fechar o módulo" entram numa transação só, com a conferência travada.
// Variante D (decisão, 22/12/2026): só quem abriu a conferência ou um administrador fecha o módulo.
const resolverFaltantes = travada(async (db, id, d, operador, quem) => {
  if (quem) await autoriza(db, id, null, quem, 'Só quem abriu a conferência ou um administrador pode fechar o módulo.');
  const c = await obter(db, id);
  exigeAberta(c);
  const pedidos = (d && d.itens) || [], vistos = new Set();
  if (!Array.isArray(pedidos)) throw new HttpError(400, 'Lista de lotes inválida.');
  for (const it of pedidos) {                                      // Variante E: confere o pedido inteiro antes de mexer no estoque
    if (!it || !['vendido', 'nao_achei'].includes(it.acao)) throw new HttpError(400, 'Ação inválida para o lote. Escolha "vendido" ou "não achei".');
    if (!Number.isSafeInteger(Number(it.lote_id)) || Number(it.lote_id) < 1) throw new HttpError(400, 'Lote inválido.');
    if (vistos.has(Number(it.lote_id))) throw new HttpError(400, 'O mesmo lote veio mais de uma vez no pedido.');
    vistos.add(Number(it.lote_id));
  }
  // Espere qualquer entrada em curso antes de reler o saldo. Mantenha a trava até a baixa.
  if (vistos.size) await db.all(`SELECT id FROM lotes WHERE id IN (${[...vistos].map(() => '?').join(',')}) ORDER BY id FOR UPDATE`, [...vistos]);
  const permitidos = new Map((await faltantes(db, id)).modulos.flatMap(m => m.faltam).map(l => [l.id, l]));
  // Tela antiga não manda visto_ate: vale a última leitura desta conferência. Na dúvida, o que chegou fica no estoque.
  const ultimaLeitura = Number((await db.get('SELECT COALESCE(MAX(id),0) AS n FROM eventos WHERE obs = ?', [`Conferência #${c.id}`])).n);
  let n = 0;
  for (const it of pedidos) {
    const l = permitidos.get(Number(it.lote_id));
    if (!l) continue;                                            // já resolvido ou não é deste módulo
    const vendido = it.acao === 'vendido';
    const desde = Number.isInteger(it.visto_ate) && it.visto_ate >= 0 ? it.visto_ate : ultimaLeitura;
    const chegou = Number((await db.get(`SELECT COALESCE(SUM(delta),0) AS n FROM eventos WHERE lote_id=? AND id>? AND desfeito=0 AND delta>0
      AND tipo IN ('RECEBIMENTO','TRANSF_ENTRADA','MISTURA_ENTRADA')`, [l.id, desde])).n);
    const fica = Math.min(l.qtd, chegou), sai = l.qtd - fica;
    if (!sai) continue;                                          // tudo o que está ali chegou depois da lista
    // Variante E: se este lote já foi resolvido aqui e voltou ao estoque (estorno ou nova entrada), a baixa nova precisa de outro identificador.
    const base = `conf-${c.id}-f-${l.id}-${vendido ? 'v' : 'n'}`;
    const usados = Number((await db.get('SELECT COUNT(*) AS n FROM eventos WHERE client_id = ? OR client_id LIKE ?', [base, base + '-r%'])).n);
    await S.leitura(db, { ...(vendido ? { tipo: 'BAIXA', lote_id: l.id, qtd: sai, motivo: 'Venda' } : { tipo: 'CONTAGEM', lote_id: l.id, qtd: fica, motivo: 'Validade: não achei' }),
      operador, obs: `Conferência #${c.id} (módulo ${l.endereco} fechado)`, client_id: usados ? `${base}-r${usados + 1}` : base });
    // com sobra a contagem não chega a zero, mas o que sumiu pode ter ido para outra caixa do mesmo jeito
    if (!vendido && fica) await S.propagaSumico(db, await db.get('SELECT * FROM lotes WHERE id=?', [l.id]));
    n++;
  }
  return { ok: true, resolvidos: n, ignorados: pedidos.length - n };
});

async function adicionarItem(db, id, d, operador) {
  const c = await obter(db, id);
  exigeAberta(c);
  const cid = txt(d.client_id, 80) || crypto.randomUUID();
  // O mesmo envio de novo só confirma. A versão volta junto se nada mexeu na linha depois dele, para o aparelho seguir corrigindo.
  const jaVeio = async op => {
    if (Number(op.conferencia_id) !== c.id || op.pedido) throw new HttpError(409, 'Este identificador já foi usado em outro lançamento. Nada foi alterado. Leia o produto de novo.');
    const l = await db.get('SELECT * FROM conferencia_itens WHERE conferencia_id=? AND strpos(mudanca, ?) > 0', [c.id, JSON.stringify({ op: cid }).slice(1, -1)]);
    return { ok: true, duplicado: true, conferencia: await obter(db, id), avisos: [], ...(l ? { versao: versaoDe(l), linha: l.client_id } : {}) };
  };
  const achaOp = () => db.get('SELECT conferencia_id, pedido FROM conferencia_ops WHERE client_id = ?', [cid]);
  const op = await achaOp();
  if (op) return jaVeio(op);
  let p = await S.getProduto(db, d.ean);
  const ean = p ? p.ean : U.normEan(d.ean);
  if (!ean) throw new HttpError(400, 'EAN inválido');
  if (!p) {
    if (!txt(d.nome, 120)) throw new HttpError(422, 'EAN não cadastrado — informe o nome para cadastrar');
    p = await S.upsertProduto(db, { ean, nome: d.nome, preco: d.preco, marca: d.marca, categoria: d.categoria, operador, confirmar: d.preco !== undefined && d.preco !== null && d.preco !== '' });
  }
  const qtd = inteiro(d.qtd === undefined || d.qtd === '' ? 1 : d.qtd, 'quantidade');
  const ts = d.ts && !isNaN(Date.parse(d.ts)) ? new Date(d.ts).toISOString() : U.agoraISO();
  let lote = null, validade = null, endereco = null, grupos = [], avisos = [], estoque = null;
  if (c.tipo === 'VALIDADE') {
    validade = U.parseData(d.validade);
    if (!validade) throw new HttpError(400, 'validade inválida');
    lote = U.normLote(d.lote);
  }
  if (c.tipo !== 'RECEBIMENTO') endereco = enderecoOuNulo(d.endereco !== undefined ? d.endereco : c.endereco);
  const item = await txRepete(db, async t => {
    const viva = await t.get('SELECT id FROM conferencias WHERE id = ? AND fechada_em IS NULL FOR UPDATE', [c.id]);   // trava: vários aparelhos na mesma conferência entram um por vez
    if (!viva) throw new HttpError(409, 'A conferência foi apagada ou finalizada enquanto o item chegava.');
    await S.travaLeitura(t);
    const agora = await S.getProduto(t, d.ean);                       // o código pode ter sido juntado a outro produto enquanto o item esperava
    if (!agora) throw new HttpError(422, 'EAN não cadastrado — informe o nome para cadastrar');
    p = agora;
    const novo = await t.run('INSERT INTO conferencia_ops(client_id, conferencia_id) VALUES(?,?) ON CONFLICT DO NOTHING', [cid, c.id]);
    if (!novo.changes) return null;                                   // outra requisição igual venceu a corrida
    if (c.tipo === 'VALIDADE') {
      const exItem = await t.get(`SELECT qtd, grupos FROM conferencia_itens WHERE conferencia_id=? AND ean=? AND COALESCE(lote,'')=? AND COALESCE(validade,'')=? AND COALESCE(endereco,'')=?`,
        [c.id, ...chaveItem({ ean: p.ean, lote, validade, endereco })]);
      if (exItem) await semMudancaDeLayout(t, gruposDe(exItem));
      const r = await lancaValidade(t, c, { ean: p.ean, lote, validade, endereco, saldoAnterior: exItem ? Number(exItem.qtd) : undefined, total: (exItem ? Number(exItem.qtd) : 0) + qtd, modo: d.modo, lote_id: d.lote_id, operador, ts, cid });
      grupos = r.grupos; avisos = r.avisos; estoque = r.estoque;
    }
    const k = { ean: p.ean, lote, validade, endereco };
    const ex = await t.get(`SELECT * FROM conferencia_itens WHERE conferencia_id=? AND ean=? AND COALESCE(lote,'')=? AND COALESCE(validade,'')=? AND COALESCE(endereco,'')=?`,
      [c.id, ...chaveItem(k)]);
    if (ex) {
      inteiro(Number(ex.qtd) + qtd, 'quantidade acumulada');
      const g = gruposDe(ex); g.push(...grupos);
      const por = porDe(ex), eu = quemLe(operador); por[eu] = (por[eu] || 0) + qtd;
      await t.run('UPDATE conferencia_itens SET qtd = qtd + ?, grupos = ?, por = ?, atualizado_em = ?, versao = versao + 1, mudanca = ? WHERE id = ?', [qtd, JSON.stringify(g), JSON.stringify(por), ts, mudancaNova(ex, eu, cid), ex.id]);
      return ex.id;
    }
    const r = await t.get(`INSERT INTO conferencia_itens(conferencia_id, ean, qtd, lote, validade, endereco, grupos, client_id, criado_em, atualizado_em, por, mudanca)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?) RETURNING id`, [c.id, p.ean, qtd, lote, validade, endereco, JSON.stringify(grupos), cid, ts, ts, JSON.stringify({ [quemLe(operador)]: qtd }), mudancaNova(null, quemLe(operador), cid)]);
    return r.id;
  });
  if (item === null) return jaVeio(await achaOp());
  const lista = await itens(db, c);
  return { ok: true, duplicado: false, item: lista.find(i => i.id === Number(item)) || null, nome: p.nome, conferencia: await obter(db, id), avisos, estoque };
}

// Trocar o lote, a validade ou o endereço de uma linha tem a mesma dúvida da leitura: se o app já tinha essas unidades antes da conferência,
// é o mesmo lote com o dado corrigido (o antigo sai) ou é outro lote (ficam os dois)? Sem resposta, 409 com a pergunta e nada muda.
async function comoTrocarLote(db, tinha, novo, total, { modo, lote_id } = {}) {
  if (!tinha || (tinha.lote === novo.lote && tinha.validade === novo.validade && (tinha.endereco || '') === (novo.endereco || ''))) return { modo: 'novo' };
  const sobrou = Number((await db.get('SELECT qtd FROM lotes WHERE id=?', [tinha.id])).qtd);      // já sem o que esta linha lançou
  // o destino já ter saldo não responde a pergunta: as unidades contadas nele podem ser estas mesmas
  if (!sobrou || modo === 'novo') return { modo: 'novo' };
  if (modo === 'corrigir') {
    if (Number(lote_id) !== Number(tinha.id)) throw new HttpError(409, 'O lote mudou. Confira o endereço e conte de novo.');
    return { modo, lote_id };
  }
  throw new HttpError(409, 'O app já tinha estas unidades com outro lote, outra validade ou outro endereço. Remova a linha e leia de novo para dizer se é o mesmo lote.', { pergunta: 'lote_diferente',
    candidatos: [{ id: Number(tinha.id), lote: tinha.lote, validade: tinha.validade, endereco: tinha.endereco, qtd: sobrou }], lote: novo.lote, validade: novo.validade, endereco: novo.endereco || '', total });
}

// Repetição de uma edição (a resposta se perdeu). O aparelho manda `edicao_id`, criado uma vez por edição; o que já valeu só confirma.
// O identificador é reservado antes de tudo: se outra conferência o usa ao mesmo tempo, esta espera e depois compara. Recusa libera a reserva.
// Programa antigo não manda: ficam guardados TODOS os pedidos da linha. Pedido igual só confirma se nada mudou depois dele; senão, a pessoa confere.
// Guardar só o último deixava o penúltimo voltar e apagar leituras (B07).
const LINHA_MUDOU = 'A linha mudou depois desta edição. Nada foi alterado. Confira a quantidade e corrija de novo.';
const LINHA_ANTIGA = 'A linha mudou, e este programa não mostra o que mudou. Nada foi alterado. Abra a conferência de novo e confira. Para corrigir, remova a linha e leia o produto outra vez.';
const retrato = it => [it.qtd, it.lote || '', it.validade || '', it.endereco || ''].join('|');       // formato da compilação 2, ainda no banco
const FIM = 'fim';                                                                                    // a linha se juntou a outra
const linhaMudou = (it, msg = LINHA_MUDOU) => new HttpError(409, msg, { linha_mudou: true, ...(it ? { qtd: Number(it.qtd), versao: versaoDe(it) } : {}) });
async function edicaoRepetida(db, c, ref, d, autor) {
  const pedido = crypto.createHash('sha256').update(JSON.stringify([String(ref), autor, ...['qtd', 'lote', 'validade', 'endereco', 'modo', 'lote_id'].map(k => (d[k] ?? null) === null ? null : String(d[k]))])).digest('hex');
  const eid = txt(d.edicao_id, 80), antiga = `ed0:${c.id}:${ref}`, chave = eid ? 'ed:' + eid : `${antiga}:${pedido}`;
  const guarda = ficou => db.run('UPDATE conferencia_ops SET pedido=? WHERE client_id=?', [`${pedido}#${ficou}`, chave]);
  const nova = await db.run('INSERT INTO conferencia_ops(client_id, conferencia_id, pedido) VALUES(?,?,?) ON CONFLICT DO NOTHING', [chave, c.id, pedido]);
  const op = nova.changes ? eid ? null : await db.get('SELECT conferencia_id, pedido FROM conferencia_ops WHERE client_id=?', [antiga])
    : await db.get('SELECT conferencia_id, pedido FROM conferencia_ops WHERE client_id=?', [chave]);
  const [mesmo, ficou] = String(op?.pedido ?? '').split('#');
  if (eid) {
    if (nova.changes) return { guarda };
    if (Number(op?.conferencia_id) !== c.id || mesmo !== pedido) throw new HttpError(409, 'Este identificador de edição já usado não corresponde a este pedido. Confira a linha e corrija de novo.');
    return { repetida: true, versao: ficou === FIM ? undefined : ficou };
  }
  if (mesmo !== pedido) return { guarda };
  const it = await acharItem(db, c.id, ref).catch(e => { if (e.status === 404) return null; throw e; });
  if (it ? ![versaoDe(it), retrato(it)].includes(ficou) : ficou !== FIM) throw linhaMudou(it, LINHA_ANTIGA);
  if (nova.changes) await guarda(ficou);
  return { repetida: true, versao: it ? versaoDe(it) : undefined };
}

// A tela ainda mostra esta linha? Com versão, tem de ser a mesma. Sem ela (programa antigo, ou linha que o aparelho criou sem rede),
// só passa o que não deixa dúvida: a linha nunca mudou, ou a última mudança foi da própria pessoa e ninguém corrigiu lote, validade ou endereço antes.
function exigeVista(it, d, autor, trocaDado) {
  if (d.qtd_vista !== undefined && Number(d.qtd_vista) !== Number(it.qtd)) throw linhaMudou(it);
  const vista = txt(d.versao_vista, 40), m = mudancaDe(it);
  if (vista ? vista !== versaoDe(it) : Number(it.versao) > 0 && ((m.por && m.por !== autor) || (m.troca && trocaDado))) throw linhaMudou(it, vista || d.edicao_id ? LINHA_MUDOU : LINHA_ANTIGA);
}

const editarItem = travada(async (db, id, ref, d, operador, quem) => {
  const c = await obter(db, id), autor = quemLe(quem ? quem.nome : operador);
  const { repetida, guarda, versao } = await edicaoRepetida(db, c, ref, d, autor);
  if (repetida) return { ok: true, repetido: true, conferencia: c, versao };
  if (quem) await autoriza(db, id, ref, quem);
  exigeAberta(c);
  const it = await acharItem(db, c.id, ref);
  const novo = {
    qtd: d.qtd !== undefined ? inteiro(d.qtd, 'quantidade') : Number(it.qtd),
    lote: it.lote, validade: it.validade, endereco: it.endereco,
  };
  if (c.tipo === 'VALIDADE') {
    if (d.lote !== undefined) novo.lote = U.normLote(d.lote);
    if (d.validade !== undefined) { novo.validade = U.parseData(d.validade); if (!novo.validade) throw new HttpError(400, 'validade inválida'); }
  }
  if (c.tipo !== 'RECEBIMENTO' && d.endereco !== undefined) novo.endereco = enderecoOuNulo(d.endereco);
  const trocaDado = novo.lote !== it.lote || novo.validade !== it.validade || (novo.endereco || null) !== (it.endereco || null);
  if (!trocaDado && novo.qtd === Number(it.qtd)) { await guarda(versaoDe(it)); return { ok: true, conferencia: c, versao: versaoDe(it) }; }
  exigeVista(it, d, autor, trocaDado);                                // se a linha mudou desde o que a pessoa via, ela decide de novo
  const chave = chaveItem({ ean: it.ean, lote: novo.lote, validade: novo.validade, endereco: novo.endereco });
  const outra = trocaDado ? await db.get(`SELECT * FROM conferencia_itens WHERE conferencia_id=? AND id<>? AND ean=? AND COALESCE(lote,'')=? AND COALESCE(validade,'')=? AND COALESCE(endereco,'')=?`, [c.id, it.id, ...chave]) : null;
  let grupos = gruposDe(it);
  if (c.tipo === 'VALIDADE') {
    await semMudancaDeLayout(db, [...grupos, ...(outra ? gruposDe(outra) : [])]);
    const alvo = { ean: it.ean, lote: novo.lote, validade: novo.validade, endereco: novo.endereco }, doAlvo = [alvo.ean, alvo.lote, alvo.validade, alvo.endereco || ''];
    const criado = await semMovimentoDeFora(db, c, it, outra, doAlvo);
    const tinha = await db.get('SELECT * FROM lotes WHERE ean=? AND lote=? AND validade=? AND endereco=?', [it.ean, it.lote, it.validade, it.endereco || '']);
    const mantidos = await desfazerEstoque(db, it, { manterCorrecao: true, autor: operador });   // estorna o que o item lançou e lança de novo já corrigido
    const havia = await db.get('SELECT * FROM lotes WHERE ean=? AND lote=? AND validade=? AND endereco=?', doAlvo);
    const total = novo.qtd + (outra ? Number(outra.qtd) : 0);
    const como = await comoTrocarLote(db, tinha, novo, total, d);
    const r = await lancaValidade(db, c, { ...alvo, total, ...como, operador, cid: 'ed-' + crypto.randomUUID(), edicao: { criado, havia } });
    grupos = [...mantidos, ...r.grupos];
    // estornar e lançar de novo pode esvaziar o lote no meio do caminho: o aviso dele segue com as unidades
    if (tinha) {
      const sobrou = await db.get('SELECT id, qtd FROM lotes WHERE id=?', [tinha.id]), mesmo = Number(havia?.id) === Number(tinha.id);
      if (mesmo || !Number(sobrou.qtd)) await levaAvisos(db, tinha, alvo, mesmo ? null : havia, novo.validade === it.validade ? Number(tinha.validade_confirmar) : 0);
    }
  }
  const agora = U.agoraISO(), op = 'ed:' + (txt(d.edicao_id, 80) || '');
  if (outra) {                                                        // virou a mesma linha de outro item: soma
    const porO = porDe(outra), eu = quemLe(operador); porO[eu] = (porO[eu] || 0) + novo.qtd;
    await db.run('UPDATE conferencia_itens SET qtd = qtd + ?, grupos = ?, por = ?, atualizado_em = ?, versao = versao + 1, mudanca = ? WHERE id = ?',
      [novo.qtd, JSON.stringify([...gruposDe(outra), ...grupos]), JSON.stringify(porO), agora, mudancaNova(outra, autor, op, true), outra.id]);
    await db.run('DELETE FROM conferencia_itens WHERE id = ?', [it.id]);
    await guarda(FIM);
    return { ok: true, conferencia: await obter(db, id) };
  }
  const porE = novo.qtd === Number(it.qtd) ? porDe(it) : { [quemLe(operador)]: novo.qtd };
  await db.run('UPDATE conferencia_itens SET qtd=?, lote=?, validade=?, endereco=?, grupos=?, por=?, atualizado_em=?, versao = versao + 1, mudanca=? WHERE id=?',
    [novo.qtd, novo.lote, novo.validade, novo.endereco || null, JSON.stringify(grupos), JSON.stringify(porE), agora, mudancaNova(it, autor, op, trocaDado), it.id]);
  const ficou = versaoDe({ ...it, ...novo, versao: Number(it.versao) + 1 });
  await guarda(ficou);
  return { ok: true, conferencia: await obter(db, id), versao: ficou };
});

// Reenvio de uma remoção que já valeu (a resposta se perdeu). Só confirma a quem removeu: para os outros a linha pode ter voltado com outra chave.
async function jaRemovido(db, c, ref, quem) {
  const r = String(ref), porId = /^\d+$/.test(r);
  const x = await db.get(`SELECT r.por FROM conferencia_removidos r WHERE r.conferencia_id=? AND r.${porId ? 'item_id' : 'client_id'}=?
    AND NOT EXISTS (SELECT 1 FROM conferencia_itens i WHERE i.conferencia_id=r.conferencia_id AND i.${porId ? 'id' : 'client_id'}=r.${porId ? 'item_id' : 'client_id'})`, [c.id, porId ? Number(r) : r]);   // linha viva com a mesma chave é removida de verdade
  if (!x) return false;
  if (!quem) return true;
  const eu = quemLe(quem.nome);
  return eu !== '?' && eu === x.por;
}

// d: { versao_vista, qtd_vista } de quem mandou tirar. Programa antigo não manda e continua removendo o que estiver na linha.
const removerItem = travada(async (db, id, ref, autor, quem, d = {}) => {
  const c = await obter(db, id);
  if (c.aberta && c.tipo !== 'RONDA' && await jaRemovido(db, c, ref, quem)) return { ok: true, conferencia: c };
  if (quem) await autoriza(db, id, ref, quem);
  exigeAberta(c);
  const it = await acharItem(db, c.id, ref);
  // a linha recebeu leitura ou correção de outro aparelho: tirar o que a pessoa não viu apagaria o trabalho dele
  if (d.versao_vista && d.versao_vista !== versaoDe(it)) throw linhaMudou(it, 'A linha mudou em outro aparelho. Ela não foi removida. Confira e, se for o caso, remova de novo.');
  await desfazerEstoque(db, it, { autor });
  await db.run('DELETE FROM conferencia_itens WHERE id = ?', [it.id]);
  await db.run(`INSERT INTO conferencia_removidos(item_id, conferencia_id, client_id, por) VALUES(?,?,?,?)
    ON CONFLICT (item_id) DO UPDATE SET conferencia_id=excluded.conferencia_id, client_id=excluded.client_id, por=excluded.por`, [it.id, c.id, it.client_id, quemLe(quem ? quem.nome : autor)]);
  return { ok: true, conferencia: await obter(db, id) };
});

// ---------- RONDA ----------
// Itens = contagens "Ronda: …" do operador dentro da janela do turno. Montados na hora (e refeitos a cada leitura),
// então contagens que chegaram atrasadas da fila offline aparecem sozinhas.
async function sincronizaRonda(db, c) {
  const evs = await db.all(`SELECT id, ean, lote, validade, endereco, qtd_antes, qtd_depois FROM eventos
    WHERE tipo='CONTAGEM' AND desfeito=0 AND historico=0 AND motivo LIKE 'Ronda:%' AND UPPER(operador)=? AND ts >= ? AND ts <= ? ORDER BY ts, id`,
  [String(c.operador).toUpperCase(), c.aberta_em, c.fechada_em || U.agoraISO()]);
  const mapa = new Map();
  for (const e of evs) {
    const k = [e.ean, e.lote, e.validade, e.endereco].join('|');
    const x = mapa.get(k);
    if (x) { x.qtd = Number(e.qtd_depois); x.ev = e.id; } else mapa.set(k, { ...e, qtd: Number(e.qtd_depois), esperado: Number(e.qtd_antes), ev: e.id });
  }
  await db.tx(async t => {
    await t.run('DELETE FROM conferencia_itens WHERE conferencia_id = ?', [c.id]);
    for (const x of mapa.values()) {
      await t.run(`INSERT INTO conferencia_itens(conferencia_id, ean, qtd, lote, validade, endereco, esperado, client_id, criado_em) VALUES(?,?,?,?,?,?,?,?,?)`,
        [c.id, x.ean, x.qtd, x.lote, x.validade, x.endereco || null, x.esperado, `r${c.id}-e${x.ev}`, c.fechada_em || c.aberta_em]);
    }
  });
}

// inicio/fim: ISO ou milissegundos; client_id identifica o turno (reenviar não duplica)
async function registrarRonda(db, { operador, client_id, inicio, fim, feitos, total }) {
  operador = String(operador || '').trim();
  if (!operador) throw new HttpError(400, 'informe o operador');
  const data = v => { const t = typeof v === 'number' || /^\d+$/.test(String(v)) ? Number(v) : Date.parse(v); return isNaN(t) ? null : new Date(t).toISOString(); };
  const ini = data(inicio), end = data(fim);
  if (!ini || !end || end < ini) throw new HttpError(400, 'início e fim da ronda inválidos');
  const cid = `ronda:${operador.toUpperCase()}:${txt(client_id, 80) || ini}`;
  let ex = await db.get('SELECT id FROM conferencias WHERE client_id = ?', [cid]);
  if (!ex) {
    const obs = Number.isInteger(+feitos) && Number.isInteger(+total) ? `${+feitos} de ${+total} endereços` : null;
    try {
      ex = await db.get('INSERT INTO conferencias(tipo, operador, aberta_em, fechada_em, obs, client_id) VALUES(?,?,?,?,?,?) RETURNING id', ['RONDA', operador, ini, end, obs, cid]);
    } catch (e) {
      if (!(e && e.code === '23505')) throw e;
      ex = await db.get('SELECT id FROM conferencias WHERE client_id = ?', [cid]);
    }
  }
  return detalhe(db, ex.id);
}

// ---------- cartão "Hoje" da Visão geral ----------
async function hoje(db) {
  const dia = U.hojeISO();
  const desde = new Date(Date.now() - 3 * 864e5).toISOString();
  const naoHoje = ts => U.hojeISO(new Date(ts)) !== dia;
  let rondas = 0, conferencias = 0, abertas = 0;
  for (const c of await db.all('SELECT tipo, aberta_em, fechada_em FROM conferencias WHERE aberta_em >= ?', [desde])) {
    if (c.tipo === 'RONDA') { if (!naoHoje(c.fechada_em || c.aberta_em)) rondas++; continue; }
    if (c.fechada_em) { if (!naoHoje(c.fechada_em)) conferencias++; } else if (!naoHoje(c.aberta_em)) abertas++;
  }
  const aud = new Set();
  for (const e of await db.all(`SELECT ts, endereco FROM eventos WHERE tipo='CONTAGEM' AND desfeito=0 AND motivo LIKE 'Auditoria:%' AND ts >= ?`, [desde])) {
    if (!naoHoje(e.ts)) aud.add(e.endereco);
  }
  const ap = await db.get("SELECT COUNT(*) AS n FROM conferencias WHERE fechada_em IS NOT NULL AND processada_em IS NULL AND tipo <> 'RONDA'");
  return { dia, rondas, conferencias, abertas, auditorias: aud.size, a_processar: Number(ap.n) };
}

// ---------- TXT para o sistema da loja ----------
// Formato do "Importar de coletor" do sistema da loja: primeira linha com um espaço em branco e depois EAN;quantidade em cada linha.
// Vários lotes do mesmo EAN viram uma linha só (soma). Ordem alfabética do produto.
async function txtLoja(db, id) {
  const { conferencia: c, itens: lista } = await detalhe(db, id);
  const soma = new Map();
  for (const i of lista) if (i.qtd > 0) { const x = soma.get(i.ean) || { ean: i.ean, nome: i.nome, qtd: 0 }; x.qtd += i.qtd; soma.set(i.ean, x); }
  const dia = U.hojeISO(new Date(c.aberta_em));
  return { __raw: { status: 200, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Content-Disposition': `attachment; filename="conferencia-${c.id}-${c.tipo.toLowerCase()}-${dia}.txt"`, 'Cache-Control': 'no-store' },
    body: Buffer.from(' \r\n' + [...soma.values()].map(x => `${x.ean};${x.qtd}`).join('\r\n') + '\r\n', 'utf8') } };
}

// ---------- CSV ----------
const celula = v => { const s = v === null || v === undefined ? '' : String(v); return /[;"\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };

async function csv(db, id) {
  const { conferencia: c, itens: lista } = await detalhe(db, id);
  const comEsperado = lista.some(i => i.esperado !== null);
  const linhas = [['EAN', 'Produto', 'Qtd', 'Lote', 'Validade', 'Endereço', ...(comEsperado ? [c.tipo === 'RONDA' ? 'Sistema' : 'Esperado'] : [])]];
  for (const i of lista) linhas.push([i.ean, i.nome || '', i.qtd, i.lote || '', U.brData(i.validade), i.endereco || '', ...(comEsperado ? [i.esperado ?? ''] : [])]);
  const dia = U.hojeISO(new Date(c.aberta_em));
  return {
    __raw: {
      status: 200,
      headers: { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="conferencia-${c.id}-${c.tipo.toLowerCase()}-${dia}.csv"`, 'Cache-Control': 'no-store' },
      body: Buffer.from('﻿' + linhas.map(l => l.map(celula).join(';')).join('\r\n') + '\r\n', 'utf8'),
    },
  };
}

// Lista esperada (da nota ou da contagem do sistema da loja): cada EAN ganha uma linha com "esperado" e quantidade 0 até alguém contar.
// Depois a conferência mostra verde (igual), laranja (falta) e vermelho (passou). Vale para Recebimento e Contagem; recarregar substitui o esperado.
async function carregarEsperado(db, id, d, quem) {
  if (quem) await autoriza(db, id, null, quem, 'Só quem abriu ou um administrador pode carregar a lista esperada.');
  const c = await obter(db, id);
  exigeAberta(c);
  if (!['RECEBIMENTO', 'CONTAGEM'].includes(c.tipo)) throw new HttpError(400, 'a lista esperada só vale para Recebimento e Contagem');
  const mapa = new Map(), nomes = new Map();
  for (const l of Array.isArray(d.linhas) ? d.linhas : []) {
    const ean = U.normEan(l.ean), q = Number(l.qtd);
    if (!ean || !Number.isFinite(q) || q < 0) continue;
    mapa.set(ean, (mapa.get(ean) || 0) + Math.round(q));
    if (l.nome && !nomes.has(ean)) nomes.set(ean, String(l.nome).trim().slice(0, 120));
  }
  if (!mapa.size) throw new HttpError(400, 'nenhuma linha válida para carregar');
  if (mapa.size > 3000) throw new HttpError(400, 'lista grande demais (máx. 3000 produtos)');
  const endereco = c.tipo === 'RECEBIMENTO' ? null : enderecoOuNulo(c.endereco);
  for (const [ean, nome] of nomes) if (!(await S.getProduto(db, ean))) await S.upsertProduto(db, { ean, nome });   // a nota traz o nome: cadastra uma vez
  let criados = 0, atualizados = 0;
  const agora = U.agoraISO();
  await db.tx(async t => {
    for (const [ean, q] of mapa) {
      const ex = await t.get(`SELECT id FROM conferencia_itens WHERE conferencia_id=? AND ean=? AND COALESCE(lote,'')='' AND COALESCE(validade,'')='' AND COALESCE(endereco,'')=?`, [c.id, ean, endereco || '']);
      if (ex) { await t.run('UPDATE conferencia_itens SET esperado=?, atualizado_em=? WHERE id=?', [q, agora, ex.id]); atualizados++; }
      else {
        await t.run('INSERT INTO conferencia_itens(conferencia_id, ean, qtd, lote, validade, endereco, esperado, grupos, client_id, criado_em, atualizado_em) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
          [c.id, ean, 0, null, null, endereco, q, '[]', `esp-${c.id}-${ean}-${Date.now()}`, agora, agora]); criados++;
      }
    }
    const nota = txt(d.nota, 40);
    if (nota) await t.run("UPDATE conferencias SET nota=? WHERE id=? AND (nota IS NULL OR nota='')", [nota, c.id]);
  });
  return { ok: true, criados, atualizados, total: mapa.size, conferencia: await obter(db, id) };
}

// Sem login (só no computador da loja) não há identidade: vale como administrador, como já era.
const quem = c => ({ nome: c.operador, admin: c.user ? c.user.papel === 'admin' : true });
// só orienta a tela; quem decide é autoriza()
const podeFinalizar = (conf, q) => q.admin === true || (quemLe(q.nome) !== '?' && quemLe(q.nome) === quemLe(conf.operador));

const ROTAS = [
  ['GET', /^\/api\/conferencias\/(\d+)\.txt$/, {}, c => txtLoja(c.db, c.m[0])],
  ['POST', /^\/api\/conferencias\/(\d+)\/processar$/, {}, c => processar(c.db, c.m[0], c.operador)],
  ['POST', /^\/api\/conferencias\/(\d+)\/esperado$/, {}, c => carregarEsperado(c.db, c.m[0], c.body, quem(c))],
  ['GET', /^\/api\/conferencias$/, {}, c => listar(c.db, { tipo: c.q.get('tipo'), operador: c.q.get('operador'), data: c.q.get('data'), de: c.q.get('de'), ate: c.q.get('ate'), limite: c.q.get('limite') })],
  ['POST', /^\/api\/conferencias$/, {}, c => abrir(c.db, { ...c.body, operador: c.operador })],
  ['GET', /^\/api\/conferencias\/hoje$/, {}, c => hoje(c.db)],
  ['POST', /^\/api\/conferencias\/ronda$/, {}, c => registrarRonda(c.db, { ...c.body, operador: c.operador })],
  ['GET', /^\/api\/conferencias\/(\d+)\.csv$/, {}, c => csv(c.db, c.m[0])],
  ['GET', /^\/api\/conferencias\/(\d+)$/, {}, async c => { const d = await detalhe(c.db, c.m[0]); d.conferencia.pode_finalizar = podeFinalizar(d.conferencia, quem(c)); return d; }],
  ['PUT', /^\/api\/conferencias\/(\d+)$/, {}, c => atualizar(c.db, c.m[0], c.body, quem(c))],
  ['DELETE', /^\/api\/conferencias\/(\d+)$/, {}, c => apagar(c.db, c.m[0], { autor: c.operador, quem: quem(c) })],
  ['POST', /^\/api\/conferencias\/(\d+)\/fechar$/, {}, c => fechar(c.db, c.m[0], c.body && c.body.ts, quem(c))],
  ['GET', /^\/api\/conferencias\/(\d+)\/faltantes$/, {}, c => faltantes(c.db, c.m[0])],
  ['POST', /^\/api\/conferencias\/(\d+)\/faltantes$/, {}, c => resolverFaltantes(c.db, c.m[0], c.body, c.operador, quem(c))],
  ['POST', /^\/api\/conferencias\/(\d+)\/itens$/, {}, c => adicionarItem(c.db, c.m[0], c.body, c.operador)],
  // PATCH: correção vinda da tela nova. Servidor anterior à compilação 3 não conhece e recusa inteiro (M05).
  ...['PUT', 'PATCH'].map(m => [m, /^\/api\/conferencias\/(\d+)\/itens\/([^/]+)$/, {}, c => editarItem(c.db, c.m[0], decodeURIComponent(c.m[1]), c.body, c.operador, quem(c))]),
  ['DELETE', /^\/api\/conferencias\/(\d+)\/itens\/([^/]+)$/, {}, c => removerItem(c.db, c.m[0], decodeURIComponent(c.m[1]), c.operador, quem(c), { versao_vista: c.q.get('versao_vista') })],
];

module.exports = { ROTAS, SCHEMA, TIPOS, carregarEsperado, processar, txtLoja, abrir, atualizar, fechar, apagar, autoriza, listar, obter, detalhe, itens, adicionarItem, editarItem, removerItem, faltantes, resolverFaltantes, registrarRonda, sincronizaRonda, hoje, csv, comparaItens };
