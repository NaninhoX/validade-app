'use strict';
// V-72 Alarme de Integridade (SF-035): verdades que nunca podem ser quebradas, conferidas uma vez por dia.
// Só lê lotes, eventos, produtos e usuários. Aponta o problema e nunca corrige.
const U = require('../util');

const SCHEMA = [
  // o caso, do jeito que apareceu: nunca é alterado; se voltar depois de resolvido, entra outra linha
  `CREATE TABLE IF NOT EXISTS ciclo_alarmes (id BIGSERIAL PRIMARY KEY, chave TEXT NOT NULL, verdade TEXT NOT NULL, dados TEXT NOT NULL, aberto_em TEXT NOT NULL)`,
  // o que muda de um caso: última vez visto, em quantos dias, como está hoje e quando ficou certo
  `CREATE TABLE IF NOT EXISTS ciclo_alarme_vistos (alarme_id BIGINT PRIMARY KEY, visto_dia TEXT NOT NULL, visto_em TEXT NOT NULL, vezes INTEGER NOT NULL, dados TEXT NOT NULL, resolvido_em TEXT)`,
  // impressão mínima da última conferência: só os lotes com aviso de validade
  `CREATE TABLE IF NOT EXISTS ciclo_alarme_avisos (lote_id BIGINT NOT NULL, tipo TEXT NOT NULL, data TEXT NOT NULL, evento_id BIGINT, PRIMARY KEY (lote_id, tipo))`,
  `CREATE TABLE IF NOT EXISTS ciclo_alarme_rodada (id INTEGER PRIMARY KEY, dia TEXT NOT NULL, em TEXT NOT NULL, marca BIGINT NOT NULL)`,
];

const validadeDe = l => (l.validade_alerta && l.validade_alerta < l.validade ? l.validade_alerta : l.validade);
const un = n => (n === 1 ? '1 unidade' : `${n} unidades`);
const lugar = l => `Lote ${l.lote} · ${l.endereco || 'sem endereço'}`;
// confirmar a validade encerra o "a confirmar" do próprio lote; juntando a um que já existe, o alerta vai junto para ele
const ajusteDe = (e, texto) => e.tipo === 'AJUSTE' && String(e.motivo).startsWith(texto);
const juntou = e => ajusteDe(e, 'Validade confirmada (juntou');
const chegou = e => e.tipo === 'TRANSF_ENTRADA' || e.tipo === 'MISTURA_ENTRADA' || ajusteDe(e, 'Validade confirmada (veio');
const SAIDAS = ['TRANSF_SAIDA', 'MISTURA_SAIDA'];

// Verdade 1: o saldo é a soma dos movimentos que continuam valendo. Não se usa o "saldo depois" do último movimento: desfazer um
// lançamento antigo ou juntar dois códigos deixa esse número legitimamente diferente do saldo.
async function confereSaldo(t, lotes, casos) {
  for (const l of lotes) {
    if (l.qtd === l.soma) continue;
    casos.push({ chave: 'saldo:' + l.id, verdade: 'saldo', ean: l.ean, onde: lugar(l),
      esperado: `Pelos lançamentos deveria haver ${un(l.soma)}.`, ha: `O estoque mostra ${un(l.qtd)}.`,
      fazer: 'Conte na prateleira para saber o número certo e avise quem cuida do sistema: o app errou a conta.' });
  }
  const sumidos = await t.all(`SELECT e.lote_id, MAX(e.ean) AS ean, MAX(e.lote) AS lote, MAX(e.endereco) AS endereco, SUM(e.delta) AS soma
    FROM eventos e LEFT JOIN lotes l ON l.id = e.lote_id WHERE e.lote_id IS NOT NULL AND e.desfeito = 0 AND l.id IS NULL GROUP BY e.lote_id HAVING SUM(e.delta) <> 0`);
  for (const s of sumidos) {
    casos.push({ chave: 'saldo:' + s.lote_id, verdade: 'saldo', ean: s.ean, onde: lugar(s),
      esperado: `Pelos lançamentos deveria haver ${un(s.soma)}.`, ha: 'O lote não está mais no estoque.',
      fazer: 'Procure o produto neste endereço e avise quem cuida do sistema: o app perdeu um lote.' });
  }
}

// Verdade 2: segue as unidades que estavam sob aviso desde a última conferência. O aviso só pode acabar porque alguém tirou as
// unidades, confirmar a validade, desfazer o que trouxe o aviso, estornar o layout ou trocar o estoque pela planilha. Mudar de
// lugar ou de lote leva o aviso junto. Confirmar não encerra alerta mais curto que a data confirmada.
async function confereAvisos(t, lotes, antes, casos) {
  const guardados = antes ? await t.all('SELECT * FROM ciclo_alarme_avisos') : [];
  if (!guardados.length) return [];
  const porId = new Map(lotes.map(l => [l.id, l]));
  const porLote = new Map(), entradas = new Map();
  for (const e of await t.all('SELECT id, tipo, lote_id, ean, lote, validade, motivo, grupo, delta, qtd_antes, qtd_depois FROM eventos WHERE id > ? AND desfeito = 0 AND lote_id IS NOT NULL ORDER BY id', [antes.marca])) {
    (porLote.get(e.lote_id) || porLote.set(e.lote_id, []).get(e.lote_id)).push(e);
    if (chegou(e)) (entradas.get(e.grupo) || entradas.set(e.grupo, []).get(e.grupo)).push(e);
  }
  const estornados = new Set((await t.all("SELECT DISTINCT lote_id FROM eventos WHERE grupo LIKE 'plano-%' AND desfeito = 1 AND estornado_em >= ?", [antes.em])).map(r => r.lote_id));
  // entradas desfeitas: o aviso que só existia por causa delas sai junto
  const desfeitas = new Map();
  for (const e of await t.all('SELECT lote_id, aviso FROM eventos WHERE desfeito = 1 AND estornado_em >= ? AND delta > 0 AND aviso IS NOT NULL', [antes.em])) {
    (desfeitas.get(e.lote_id) || desfeitas.set(e.lote_id, []).get(e.lote_id)).push(JSON.parse(e.aviso));
  }
  const trouxe = (g, [a, d]) => (g.tipo === 'alerta' ? d.alerta === g.data && !(a.alerta && a.alerta <= g.data) : d.confirmar && !a.confirmar);
  const perdidos = new Map();
  for (const g of guardados) {
    let inicio = g.lote_id;
    if (!porId.has(inicio)) {       // lote juntado a outro: os lançamentos dele foram junto. Importação apaga os lançamentos: não há o que seguir.
      inicio = g.evento_id ? (await t.get('SELECT lote_id FROM eventos WHERE id = ?', [g.evento_id]))?.lote_id : null;
      if (!inicio) continue;
    }
    const vistos = new Set(), fila = [{ id: inicio, desde: antes.marca }];
    while (fila.length) {
      const { id, desde } = fila.pop();
      const k = `${id}:${desde}`;
      if (vistos.has(k)) continue;
      vistos.add(k);
      let acabou = false;
      for (const e of porLote.get(id) || []) {
        if (e.id <= desde) continue;
        // lote que estava vazio: o que havia nele já saiu (ex.: a entrada foi desfeita), e o que chega é mercadoria nova
        if (e.qtd_antes === 0 && e.delta > 0) { acabou = true; break; }
        if (g.tipo === 'confirmar' && (juntou(e) || ajusteDe(e, 'Validade confirmada') && e.motivo === 'Validade confirmada')) { acabou = true; break; }
        const saida = SAIDAS.includes(e.tipo) || (juntou(e) && e.delta < 0);
        if (saida) {
          for (const d of entradas.get(e.grupo) || []) {
            if (d.ean === e.ean && (e.tipo !== 'TRANSF_SAIDA' || (d.lote === e.lote && d.validade === e.validade))) fila.push({ id: d.lote_id, desde: d.id });
          }
        }
        if (e.qtd_depois === 0 && (saida || ['BAIXA', 'CONTAGEM', 'AJUSTE'].includes(e.tipo))) { acabou = true; break; }   // o que entrar depois é mercadoria nova
      }
      const l = porId.get(id);
      if (acabou || !l || l.qtd <= 0 || estornados.has(id)) continue;
      if (g.tipo === 'alerta' ? validadeDe(l) <= g.data : l.validade_confirmar) continue;
      if ((desfeitas.get(id) || []).some(x => trouxe(g, x))) continue;
      const chave = `aviso:${id}:${g.tipo}`, ja = perdidos.get(chave);
      if (!ja || g.data < ja.data) perdidos.set(chave, { chave, lote: l, tipo: g.tipo, data: g.data });
    }
  }
  for (const { chave, lote: l, tipo, data } of perdidos.values()) {
    casos.push({ chave, verdade: 'aviso', ean: l.ean, onde: lugar(l),
      esperado: tipo === 'alerta' ? `Este lote deveria avisar vencimento em ${U.brData(data)}.` : 'Este lote deveria pedir para conferir a validade.',
      ha: `O aviso sumiu e ainda há ${un(l.qtd)} aqui, com validade ${U.brData(validadeDe(l))}.`,
      fazer: 'Olhe as datas na prateleira. Depois zere este lote na contagem e lance de novo cada data que estiver lá.' });
  }
  return [...perdidos.values()].map(p => ({ lote_id: p.lote.id, tipo: p.tipo, data: p.data }));
}

// Verdade 3: todo vencido com saldo está na lista que a tela de retirada mostra.
async function confereRetirada(t, lotes, casos) {
  const hoje = U.hojeISO();
  const lista = new Set((await require('../service').retiradas(t)).itens.map(l => l.id));
  for (const l of lotes) {
    if (l.qtd <= 0 || validadeDe(l) > hoje || lista.has(l.id)) continue;
    casos.push({ chave: 'retirada:' + l.id, verdade: 'retirada', ean: l.ean, onde: lugar(l),
      esperado: `Vence ou venceu em ${U.brData(validadeDe(l))}: deveria estar na lista de retirada.`, ha: `Há ${un(l.qtd)} e o lote não está na lista.`,
      fazer: 'Retire da prateleira agora e avise quem cuida do sistema.' });
  }
}

// Verdade 4: com login ligado, alguém precisa conseguir entrar como administrador. Bloqueio por PIN errado dura minutos e não conta.
async function confereAdmin(t, casos) {
  if (!require('../auth').loginObrigatorio()) return;
  if (await t.get("SELECT 1 AS x FROM usuarios WHERE papel='admin' AND ativo=1 AND pin_hash IS NOT NULL AND salt IS NOT NULL LIMIT 1")) return;
  casos.push({ chave: 'admin', verdade: 'admin', titulo: 'Acesso de administrador', onde: 'Equipe da loja',
    esperado: 'Pelo menos um administrador ativo, com PIN.', ha: 'Nenhum administrador consegue entrar.',
    fazer: 'Em Configurações, Equipe, crie o PIN de um administrador antes de sair.' });
}

async function gravarCasos(t, casos, hoje, agora) {
  const eans = [...new Set(casos.map(c => c.ean).filter(Boolean))];
  const nomes = new Map(eans.length ? (await t.all(`SELECT ean, nome FROM produtos WHERE ean IN (${eans.map(() => '?').join(',')})`, eans)).map(p => [p.ean, p.nome]) : []);
  const abertosAntes = new Map((await t.all('SELECT a.id, a.chave FROM ciclo_alarmes a JOIN ciclo_alarme_vistos v ON v.alarme_id = a.id WHERE v.resolvido_em IS NULL')).map(r => [r.chave, r.id]));
  for (const { chave, verdade, ean, titulo, onde, esperado, ha, fazer } of casos) {
    const dados = JSON.stringify({ titulo: titulo || nomes.get(ean) || `Produto ${ean}`, onde, esperado, ha, fazer });
    const id = abertosAntes.get(chave);
    if (id) {
      abertosAntes.delete(chave);
      await t.run('UPDATE ciclo_alarme_vistos SET vezes = vezes + CASE WHEN visto_dia <> ? THEN 1 ELSE 0 END, visto_dia=?, visto_em=?, dados=? WHERE alarme_id=?', [hoje, hoje, agora, dados, id]);
    } else {
      const novo = await t.get('INSERT INTO ciclo_alarmes(chave, verdade, dados, aberto_em) VALUES(?,?,?,?) RETURNING id', [chave, verdade, dados, agora]);
      await t.run('INSERT INTO ciclo_alarme_vistos(alarme_id, visto_dia, visto_em, vezes, dados) VALUES(?,?,?,1,?)', [novo.id, hoje, agora, dados]);
    }
  }
  for (const id of abertosAntes.values()) await t.run('UPDATE ciclo_alarme_vistos SET resolvido_em=? WHERE alarme_id=?', [agora, id]);
}

const lerCasos = async (db, where, limite) => (await db.all(`SELECT a.id, a.verdade, a.aberto_em, v.visto_em, v.vezes, v.resolvido_em, v.dados
  FROM ciclo_alarmes a JOIN ciclo_alarme_vistos v ON v.alarme_id = a.id WHERE ${where} ORDER BY a.id DESC LIMIT ${limite}`)).map(({ dados, ...r }) => ({ ...r, ...JSON.parse(dados) }));
const abertos = db => lerCasos(db, 'v.resolvido_em IS NULL', 200);

async function resposta(db, r, rodou) {
  const x = await db.get('SELECT COUNT(*) AS n, COALESCE(MAX(alarme_id), 0) AS ultimo FROM ciclo_alarme_vistos WHERE resolvido_em IS NULL');
  return { dia: r.dia, em: r.em, rodou, abertos: Number(x.n), ultimo: Number(x.ultimo) };
}

async function conferir(db, { agora = false } = {}) {
  if (!await require('../ciclo').ligado(db, 'alarme')) return { desligado: true };
  const ultima = () => db.get('SELECT * FROM ciclo_alarme_rodada WHERE id = 1');
  const feita = await ultima();
  if (!agora && feita?.dia === U.hojeISO()) return resposta(db, feita, false);   // sem travar nada: é o caso de quase toda abertura
  return db.tx(async t => {
    // Nenhum movimento no meio da foto, e duas conferências não rodam juntas (esta trava não convive com ela mesma).
    await require('../service').travaEstoque(t);
    const antes = await t.get('SELECT * FROM ciclo_alarme_rodada WHERE id = 1');
    const hoje = U.hojeISO(), quando = U.agoraISO();
    if (!agora && antes?.dia === hoje) return resposta(t, antes, false);
    const marca = Number((await t.get('SELECT COALESCE(MAX(id), 0) AS n FROM eventos')).n);
    const lotes = await t.all(`SELECT l.id, l.ean, l.lote, l.validade, l.endereco, l.qtd, l.validade_alerta, l.validade_confirmar, COALESCE(s.soma, 0) AS soma, s.primeiro
      FROM lotes l LEFT JOIN (SELECT lote_id, SUM(CASE WHEN desfeito = 0 THEN delta ELSE 0 END) AS soma, MIN(id) AS primeiro FROM eventos WHERE lote_id IS NOT NULL GROUP BY lote_id) s ON s.lote_id = l.id
      ORDER BY l.id`);
    const casos = [];
    await confereSaldo(t, lotes, casos);
    const perdidos = await confereAvisos(t, lotes, antes, casos);
    await confereRetirada(t, lotes, casos);
    await confereAdmin(t, casos);
    await gravarCasos(t, casos, hoje, quando);

    // Impressão para a próxima vez. O aviso perdido continua nela: se saísse, o caso "se resolveria" sozinho sem nada ter voltado.
    const nova = new Map();
    const primeiro = new Map(lotes.map(l => [l.id, l.primeiro]));
    const guarda = (lote_id, tipo, data) => {
      const k = lote_id + tipo, ja = nova.get(k);
      if (!ja || data < ja[2]) nova.set(k, [lote_id, tipo, data, primeiro.get(lote_id) ?? null]);
    };
    for (const l of lotes) {
      if (l.qtd <= 0) continue;
      // no lote "a confirmar" o alerta vale mesmo mais longo que a data atual, que a confirmação vai trocar
      if (l.validade_alerta && (l.validade_alerta < l.validade || l.validade_confirmar)) guarda(l.id, 'alerta', l.validade_alerta);
      if (l.validade_confirmar) guarda(l.id, 'confirmar', validadeDe(l));
    }
    for (const p of perdidos) guarda(p.lote_id, p.tipo, p.data);
    await t.run('DELETE FROM ciclo_alarme_avisos');
    const linhas = [...nova.values()];
    for (let i = 0; i < linhas.length; i += 500) {
      const parte = linhas.slice(i, i + 500);
      await t.run(`INSERT INTO ciclo_alarme_avisos(lote_id, tipo, data, evento_id) VALUES ${parte.map(() => '(?,?,?,?)').join(',')}`, parte.flat());
    }
    await t.run('INSERT INTO ciclo_alarme_rodada(id, dia, em, marca) VALUES(1,?,?,?) ON CONFLICT (id) DO UPDATE SET dia=excluded.dia, em=excluded.em, marca=excluded.marca', [hoje, quando, marca]);
    return resposta(t, { dia: hoje, em: quando }, true);
  });
}

async function painel(db) {
  const [ligado, r, casos, resolvidos] = await Promise.all([require('../ciclo').ligado(db, 'alarme'),
    db.get('SELECT em FROM ciclo_alarme_rodada WHERE id = 1'), abertos(db), lerCasos(db, 'v.resolvido_em IS NOT NULL', 10)]);
  return { ligado, em: r?.em || null, abertos: casos, resolvidos };
}

const ROTAS = [
  ['POST', /^\/api\/ciclo\/alarme\/conferir$/, {}, c => {
    const agora = c.body?.agora === true;
    if (agora && require('../auth').loginObrigatorio() && c.user?.papel !== 'admin') throw new U.HttpError(403, 'apenas administradores');
    return conferir(c.db, { agora });
  }],
  ['GET', /^\/api\/ciclo\/alarme$/, { admin: true }, c => painel(c.db)],
];

module.exports = { SCHEMA, ROTAS, conferir, abertos, painel };
