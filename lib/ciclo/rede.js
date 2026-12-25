'use strict';
// V-79 Aprendizado entre Lojas (SF-035): a loja nova começa com o que se confirmou em outras, sem ver dado de nenhuma.
// Não há rede aqui: o administrador baixa um arquivo e outro administrador o carrega, à mão. O importado é só sugestão.
// Grava apenas em ciclo_rede, só de acréscimo (consentimento, retirada, carga).
const crypto = require('node:crypto');
const { HttpError, agoraISO, hojeISO } = require('../util');

const FORMATO = 'stockflow-regras';
const VERSAO = 1;                       // do formato do arquivo
const VERSAO_TEXTO = 1;                 // mudou o texto do consentimento: sobe o número e o aceite antigo deixa de valer
const TEXTO = 'Autorizo esta loja a gerar um arquivo com as regras de ronda que ela testou e aprovou: o que mudou, o valor de antes, o valor novo '
  + 'e a quantidade arredondada de endereços conferidos e de problemas achados. O arquivo não leva nome, código ou endereço da loja, datas, '
  + 'pessoas, produtos, preços nem estoque. Leva um código sorteado, usado só para contar lojas diferentes. Quem receber o arquivo pode '
  + 'guardar e copiar. Posso retirar esta autorização quando quiser; isso impede arquivos novos, mas não apaga os já entregues.';

const MINIMO_LOJAS = 5;
const MAX_ARQUIVOS = 50;
const MAX_BYTES = 8192;                 // um arquivo de verdade tem menos de 2 KB
const MAX_CASOS = 1000;
const CHAVES_ARQUIVO = ['formato', 'versao', 'rede', 'regras'];
const CHAVES_REGRA = ['campo', 'antes', 'novo', 'casos_antes', 'achados_antes', 'casos_novo', 'achados_novo'];

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS ciclo_rede (
    id BIGSERIAL PRIMARY KEY, client_id TEXT UNIQUE, tipo TEXT NOT NULL, quem TEXT NOT NULL, quando TEXT NOT NULL,
    versao INTEGER, texto TEXT, codigo TEXT, dados TEXT)`,
];

// O V-67 pode não estar neste app: sem os limites dele não há como gerar nem conferir arquivo.
function disputa() {
  const D = require('./disputa');
  return D.CAMPOS && D.PESOS_V1 && typeof D.regraAtual === 'function' ? D : null;
}
function exigeDisputa() {
  const D = disputa();
  if (!D) throw new HttpError(409, 'O teste de regras da ronda ainda não está disponível neste app.');
  return D;
}
async function exigeLigada(db) {
  if (!await require('../ciclo').ligado(db, 'rede')) throw new HttpError(409, 'Ligue “Trocar regras com outras lojas” em “O que está ligado”.');
}
const texto = (v, max) => typeof v === 'string' && v.trim() !== '' && v.length <= max;

// ---------- consentimento ----------
const ultimoAceite = db => db.get("SELECT * FROM ciclo_rede WHERE tipo IN ('consentimento','retirada') ORDER BY id DESC LIMIT 1");
const vale = r => !!r && r.tipo === 'consentimento' && r.versao === VERSAO_TEXTO;

// O código da rede nasce a cada autorização: retirar e autorizar de novo troca o código.
async function consentir(db, { aceito, versao, client_id, por } = {}) {
  if (typeof aceito !== 'boolean' || !texto(client_id, 80) || !texto(por, 80)) throw new HttpError(400, 'Pedido incompleto. Recarregue a tela.');
  if (aceito) {
    await exigeLigada(db);                                             // retirar pode sempre, mesmo desligado
    if (versao !== VERSAO_TEXTO) throw new HttpError(409, 'O texto da autorização mudou. Recarregue a tela e leia de novo.');
  }
  await db.tx(async t => {
    if (await t.get('SELECT id FROM ciclo_rede WHERE client_id = ?', [client_id])) return;   // pedido repetido
    const atual = await ultimoAceite(t);
    if (aceito ? vale(atual) : !atual || atual.tipo === 'retirada') return;
    await t.run('INSERT INTO ciclo_rede(client_id,tipo,quem,quando,versao,texto,codigo) VALUES(?,?,?,?,?,?,?) ON CONFLICT DO NOTHING',
      [client_id, aceito ? 'consentimento' : 'retirada', por, agoraISO(), aceito ? VERSAO_TEXTO : atual.versao, aceito ? TEXTO : atual.texto,
        aceito ? crypto.randomBytes(16).toString('hex') : null]);
  });
  return estado(db);
}

// ---------- exportar ----------
// Regra confirmada: venceu o teste, foi aprovada e continua valendo hoje. A mais nova de cada campo.
async function confirmadas(db, D) {
  let linhas;
  try {
    linhas = await db.all("SELECT campo, valor_atual, valor_testado, resultado FROM ciclo_disputas WHERE desfecho = 'venceu' AND decisao = 'aprovada' ORDER BY numero DESC");
  } catch (e) {
    console.error('rede:', e.message);
    return [];
  }
  if (!linhas.length) return [];
  const { pesos } = await D.regraAtual(db), achadas = new Map();
  for (const l of linhas) {
    if (!Object.hasOwn(D.CAMPOS, l.campo) || achadas.has(l.campo) || pesos[l.campo] !== l.valor_testado) continue;
    let r; try { r = JSON.parse(l.resultado); } catch { continue; }
    const c = D.CAMPOS[l.campo], antes = +Number(l.valor_atual).toFixed(c.casas), novo = +Number(l.valor_testado).toFixed(c.casas);
    const a = agregado(r?.atual), b = agregado(r?.testada);
    if (!a || !b || antes === novo || ![antes, novo].every(v => v >= c.min && v <= c.max)) continue;
    achadas.set(l.campo, { campo: l.campo, antes, novo, casos_antes: a.casos, achados_antes: a.achados, casos_novo: b.casos, achados_novo: b.achados });
  }
  return Object.keys(D.CAMPOS).filter(k => achadas.has(k)).map(k => achadas.get(k));   // ordem fixa: não conta o que foi aprovado antes
}

// Casos de 100 em 100 (para baixo) e taxa de 5 em 5 pontos: a contagem exata de uma loja não sai.
function agregado(x) {
  const visitas = x?.visitas, achados = x?.achados;
  if (!Number.isInteger(visitas) || !Number.isInteger(achados) || visitas < 100 || achados < 0 || achados > visitas) return null;
  const casos = Math.min(MAX_CASOS, Math.floor(visitas / 100) * 100);
  return { casos, achados: Math.round(achados / visitas * 20) * (casos / 20) };
}

// O arquivo é montado campo a campo: só sai o que está escrito aqui.
async function exportar(db) {
  await exigeLigada(db);
  const D = exigeDisputa();
  const aceite = await ultimoAceite(db);
  if (!vale(aceite)) throw new HttpError(409, 'Falta a autorização. Leia o texto e aceite antes de gerar o arquivo.');
  const regras = await confirmadas(db, D);
  if (!regras.length) throw new HttpError(409, 'Ainda não há regra testada e aprovada para levar.');
  return { formato: FORMATO, versao: VERSAO, rede: aceite.codigo, regras };
}

// ---------- importar ----------
const soEstas = (o, chaves) => !!o && typeof o === 'object' && !Array.isArray(o)
  && Object.keys(o).length === chaves.length && chaves.every(k => Object.hasOwn(o, k));

// Devolve o arquivo conferido ou diz o que há de errado. Nada do conteúdo volta na mensagem.
function conferir(bruto, D) {
  if (typeof bruto !== 'string') return 'não é um arquivo de texto';
  if (Buffer.byteLength(bruto) > MAX_BYTES) return 'é grande demais';
  let a; try { a = JSON.parse(bruto.replace(/^\uFEFF/, '')); } catch { return 'não é um arquivo de regras'; }
  if (!soEstas(a, CHAVES_ARQUIVO) || a.formato !== FORMATO) return 'não é um arquivo de regras';
  if (a.versao !== VERSAO) return 'é de uma versão que este app não lê';
  if (typeof a.rede !== 'string' || !/^[0-9a-f]{32}$/.test(a.rede)) return 'está com o código estragado';
  if (!Array.isArray(a.regras) || !a.regras.length || a.regras.length > Object.keys(D.CAMPOS).length) return 'não tem uma lista de regras válida';
  const vistos = new Set();
  for (const r of a.regras) {
    if (!soEstas(r, CHAVES_REGRA)) return 'tem informação a mais ou a menos numa regra';
    if (typeof r.campo !== 'string' || !Object.hasOwn(D.CAMPOS, r.campo)) return 'fala de uma regra que não pode mudar';
    if (vistos.has(r.campo)) return 'repete a mesma regra';
    vistos.add(r.campo);
    const c = D.CAMPOS[r.campo];
    const valorOk = v => typeof v === 'number' && Number.isFinite(v) && v >= c.min && v <= c.max && v === +v.toFixed(c.casas);
    if (!valorOk(r.antes) || !valorOk(r.novo) || r.antes === r.novo) return 'tem um valor fora dos limites';
    const ladoOk = (casos, achados) => Number.isInteger(casos) && casos >= 100 && casos <= MAX_CASOS && casos % 100 === 0
      && Number.isInteger(achados) && achados >= 0 && achados <= casos && achados % (casos / 20) === 0;
    if (!ladoOk(r.casos_antes, r.achados_antes) || !ladoOk(r.casos_novo, r.achados_novo)
      || r.achados_novo / r.casos_novo < r.achados_antes / r.casos_antes) return 'tem números que não fecham';
  }
  return a;
}

// Uma loja = um código. O mesmo código em vários arquivos conta uma vez; se ele se contradiz num campo, não conta nesse campo.
function juntar(arquivos, D) {
  const campos = new Map();
  for (const a of arquivos) for (const r of a.regras) {
    const lojas = campos.get(r.campo) || campos.set(r.campo, new Map()).get(r.campo);
    const ja = lojas.get(a.rede);
    lojas.set(a.rede, ja === undefined || ja === r.novo ? r.novo : null);
  }
  const sugestoes = [], sem = [];
  for (const campo of Object.keys(D.CAMPOS)) {
    if (!campos.has(campo)) continue;
    const contagem = new Map();
    for (const v of campos.get(campo).values()) if (v !== null) contagem.set(v, (contagem.get(v) || 0) + 1);
    const total = [...contagem.values()].reduce((s, n) => s + n, 0);
    const [valor, lojas] = [...contagem].sort((x, y) => y[1] - x[1])[0] || [null, 0];
    if (lojas < MINIMO_LOJAS) sem.push({ campo, lojas, faltam: MINIMO_LOJAS - lojas, motivo: 'poucas' });
    else if (lojas * 2 <= total) sem.push({ campo, lojas, faltam: 0, motivo: 'discordam' });
    else sugestoes.push({ campo, valor, lojas, total });
  }
  return { sugestoes, sem };
}

// Cada carga substitui a anterior: nada se acumula entre cargas, e um código trocado não conta duas vezes.
async function importar(db, arquivos, { por } = {}) {
  await exigeLigada(db);
  const D = exigeDisputa();
  if (!texto(por, 80)) throw new HttpError(400, 'Pedido incompleto. Recarregue a tela.');
  if (!Array.isArray(arquivos) || !arquivos.length) throw new HttpError(400, 'Escolha os arquivos das outras lojas.');
  if (arquivos.length > MAX_ARQUIVOS) throw new HttpError(400, `No máximo ${MAX_ARQUIVOS} arquivos por vez.`);
  const lidos = arquivos.map((bruto, i) => {
    const a = conferir(bruto, D);
    if (typeof a === 'string') throw new HttpError(400, `O arquivo ${i + 1} ${a}. Nada foi carregado.`);
    return a;
  });
  const meus = new Set((await db.all('SELECT codigo FROM ciclo_rede WHERE codigo IS NOT NULL')).map(r => r.codigo));
  const outras = lidos.filter(a => !meus.has(a.rede));
  const dados = JSON.stringify({ arquivos: lidos.length, lojas: new Set(outras.map(a => a.rede)).size, ...juntar(outras, D) });
  await db.tx(async t => {
    const ultima = await t.get("SELECT dados FROM ciclo_rede WHERE tipo = 'carga' ORDER BY id DESC LIMIT 1");
    if (ultima?.dados !== dados) await t.run("INSERT INTO ciclo_rede(tipo,quem,quando,dados) VALUES('carga',?,?,?)", [por, agoraISO(), dados]);
  });
  return estado(db);
}

// ---------- tela ----------
async function estado(db) {
  const D = disputa(), aceite = await ultimoAceite(db);
  const carga = await db.get("SELECT quem, quando, dados FROM ciclo_rede WHERE tipo = 'carga' ORDER BY id DESC LIMIT 1");
  const dados = carga ? JSON.parse(carga.dados) : null;
  let sugestoes = [], sem = [];
  if (D && dados) {
    const { pesos } = await D.regraAtual(db);
    sugestoes = dados.sugestoes.filter(s => Object.hasOwn(D.CAMPOS, s.campo)).map(s => ({
      ...s, atual: pesos[s.campo], igual: pesos[s.campo] === s.valor,
      frase: pesos[s.campo] === s.valor ? null : D.CAMPOS[s.campo].frase(pesos[s.campo], s.valor),
    }));
    // o nome do campo é interno: a tela recebe a frase da própria regra
    sem = dados.sem.filter(s => Object.hasOwn(D.CAMPOS, s.campo)).map(s => ({ ...s, assunto: assunto(s.campo) }));
  }
  return {
    ligado: await require('../ciclo').ligado(db, 'rede'), disponivel: !!D, minimo_lojas: MINIMO_LOJAS,
    versao_texto: VERSAO_TEXTO, texto: TEXTO,
    consentimento: vale(aceite) ? { quem: aceite.quem, dia: hojeISO(new Date(aceite.quando)), texto: aceite.texto } : null,
    confirmadas: D ? (await confirmadas(db, D)).length : 0,
    carga: dados ? { quem: carga.quem, dia: hojeISO(new Date(carga.quando)), arquivos: dados.arquivos, lojas: dados.lojas } : null,
    sugestoes, sem,
  };
}

const ASSUNTOS = {
  nunca_contado: 'Endereço nunca contado', endereco_invalido: 'Endereço escrito fora do padrão', dias_por_ponto: 'Tempo sem conferir',
  a_confirmar: 'Validade a confirmar', etiquetado: 'Produto já etiquetado', fracao_longe: 'Produto que ainda vai demorar a vencer',
};
const assunto = campo => ASSUNTOS[campo] || 'Outra regra da ronda';

const corpo = c => (c.body && typeof c.body === 'object' && !Array.isArray(c.body) ? c.body : {});
const ROTAS = [
  ['GET', /^\/api\/ciclo\/rede$/, { admin: true }, c => estado(c.db)],
  ['POST', /^\/api\/ciclo\/rede\/consentir$/, { admin: true }, c => consentir(c.db, { ...corpo(c), por: c.operador })],
  ['POST', /^\/api\/ciclo\/rede\/exportar$/, { admin: true }, c => exportar(c.db)],
  ['POST', /^\/api\/ciclo\/rede\/importar$/, { admin: true }, c => importar(c.db, corpo(c).arquivos, { por: c.operador })],
];

module.exports = { SCHEMA, ROTAS, consentir, exportar, importar, estado, MINIMO_LOJAS, MAX_ARQUIVOS, MAX_BYTES, TEXTO, VERSAO_TEXTO };
