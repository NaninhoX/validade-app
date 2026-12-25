'use strict';
const { HttpError, GONDOLA_MAX, NIVEIS_MAX } = require('./util');
const S = require('./service');

// O plano é provisionado por loja fora das rotas de preferências. Nunca aceite o nível pelo navegador.
const niveis = {
  essencial: { nome: 'Essencial', padrao: false, porGondola: false },
  profissional: { nome: 'Profissional', padrao: true, porGondola: false },
  rede: { nome: 'Rede', padrao: true, porGondola: true },
};
const base = { quantidade: 4, altura: 40 };
const erro = msg => { throw new HttpError(400, msg); };
function inteiro(n, max, nome, min = 1) {
  if (!Number.isInteger(n) || n < min || n > max) erro(nome + ' deve ficar entre ' + min + ' e ' + max + '.');
  return n;
}
function medidas(d) {
  return { quantidade: inteiro(d?.quantidade, 10, 'A quantidade de prateleiras'), altura: inteiro(d?.altura, 250, 'A altura em cm', 10) };
}
async function ler(db) {
  const dados = await db.all("SELECT chave, valor FROM config WHERE chave IN ('assinatura','prateleiras')");
  const valores = {};
  for (const { chave, valor } of dados) {
    try { valores[chave] = JSON.parse(valor); } catch { throw new HttpError(500, 'Não foi possível ler as configurações da loja.'); }
  }
  const id = valores.assinatura?.plano;
  const plano = typeof id === 'string' && Object.hasOwn(niveis, id) ? niveis[id] : niveis.essencial;
  const { versao = 0, padrao = base, excecoes = {} } = valores.prateleiras || {};
  return { plano, versao, padrao, excecoes };
}
async function salvar(db, d) {
  if (!d || Object.keys(d).some(k => !['versao','gondola','medidas'].includes(k))) erro('Informe apenas as medidas e o destino.');
  return db.tx(async t => {
    await t.get('SELECT pg_advisory_xact_lock(727278)');
    const atual = await ler(t);
    const geral = d.gondola === null;
    if (geral ? !atual.plano.padrao : !atual.plano.porGondola) throw new HttpError(403, 'Este ajuste não faz parte do plano da loja.');
    if (d.versao !== atual.versao) throw new HttpError(409, 'Outra pessoa mudou as medidas. Reabra Configurações.');
    const { excecoes } = atual;
    if (geral) atual.padrao = medidas(d.medidas);
    else {
      const id = inteiro(d.gondola, GONDOLA_MAX, 'O número da gôndola');
      if (d.medidas === null) delete excecoes[id];
      else {
        const cfg = await S.getGondolasCfg(t);
        if (cfg[id]?.tipo !== 'gondola') erro('Escolha uma gôndola configurada no mapa.');
        excecoes[id] = medidas(d.medidas);
      }
    }
    const valor = { versao: atual.versao + 1, padrao: atual.padrao, excecoes };
    await t.run("INSERT INTO config(chave,valor) VALUES('prateleiras',?) ON CONFLICT(chave) DO UPDATE SET valor=excluded.valor", [JSON.stringify(valor)]);
    return { ...valor, plano: atual.plano };
  });
}
// Reduzir o plano mantém as medidas existentes. Só muda quem pode editar padrões.
function modelo(preferencias, g) {
  const m = preferencias.excecoes[g] || preferencias.padrao;
  return Array.from({ length: m.quantidade }, () => ({ altura: m.altura, itens: [] }));
}
function estrutura(d) {
  const gondolas = inteiro(d?.gondolas, GONDOLA_MAX, 'A quantidade de gôndolas');
  const modulos = inteiro(d.modulos, NIVEIS_MAX, 'A quantidade de módulos');
  if (!['A','AB'].includes(d.lados)) erro('Escolha um ou dois lados.');
  if (gondolas * modulos * d.lados.length > 400) erro('O layout comporta até 400 módulos. Reduza a quantidade.');
  return { gondolas, modulos, lados: d.lados };
}
async function iniciar(db, d) {
  const { gondolas, modulos, lados } = estrutura(d);
  const cfg = {}, planta = S.layoutPadrao();
  planta.gondolas = [];
  const colunas = Math.min(5, Math.ceil(Math.sqrt(gondolas * 1.5)));
  planta.largura = Math.max(400, colunas * 190 + 40);
  planta.altura = Math.max(300, Math.ceil(gondolas / colunas) * 120 + 40);
  for (let i = 0; i < gondolas; i++) {
    cfg[i + 1] = { tipo: 'gondola', modulos, lados };
    planta.gondolas.push({ id: i + 1, x: 35 + (i % colunas) * 190, y: 42 + Math.floor(i / colunas) * 120, w: 160, h: 62, rot: 0 });
  }
  await db.tx(async t => {
    if (await t.get("SELECT chave FROM config WHERE chave IN ('layout','gondolas_cfg') LIMIT 1")) throw new HttpError(409, 'Esta loja já tem uma estrutura.');
    await t.run("INSERT INTO config(chave,valor) VALUES('estrutura_v2','true')");
    await S.setFaixas(t, require('./rules').FAIXAS_PADRAO.map(f => ({ ...f, legadoRacao: false, desconto: 0, desconto_racao: 0 })));
    await S.setLayout(t, planta);
    await S.setGondolasCfg(t, cfg);
  });
}
const ROTAS = [
  ['GET', /^\/api\/personalizacao$/, { admin: true }, c => ler(c.db)],
  ['PUT', /^\/api\/personalizacao$/, { admin: true }, c => salvar(c.db, c.body)],
];
module.exports = { ROTAS, ler, salvar, modelo, iniciar, estrutura };
