'use strict';
// Ciclo de automelhoria (SF-035). Cada módulo mora em lib/ciclo/<nome>.js e exporta { SCHEMA, ROTAS }.
// Aqui ficam só o registro dos módulos e as chaves de ligar e desligar. Nenhum módulo muda saldo, validade, preço ou permissão.
const { HttpError } = require('./util');

const MODULOS = ['diario', 'vagacega', 'placar', 'memoria', 'disputa', 'gemeo', 'alarme', 'recibo', 'ensaio', 'validade', 'tempo', 'pergunta', 'meta', 'rede'];
// Só registrar e só conferir já vêm ligados. O que muda a rotina de alguém nasce desligado e o gerente liga.
// O assistente só mostra a fila que já existe, então também vem ligado.
const PADRAO = { diario: true, alarme: true, assistente: true, vagacega: false, disputa: false, ensaio: false, validade: false, tempo: false, pergunta: false, rede: false };

// Um require por linha, com o nome escrito: o empacotador da nuvem só leva junto o arquivo que ele consegue ler aqui.
const mod = [
  require('./ciclo/diario'),
  require('./ciclo/vagacega'),
  require('./ciclo/placar'),
  require('./ciclo/memoria'),
  require('./ciclo/disputa'),
  require('./ciclo/gemeo'),
  require('./ciclo/alarme'),
  require('./ciclo/recibo'),
  require('./ciclo/ensaio'),
  require('./ciclo/validade'),
  require('./ciclo/tempo'),
  require('./ciclo/pergunta'),
  require('./ciclo/meta'),
  require('./ciclo/rede'),
];
const SCHEMA = mod.flatMap(m => m.SCHEMA || []);

async function chaves(db) {
  const r = await db.get("SELECT valor FROM config WHERE chave='ciclo'");
  let v = {}; try { v = r ? JSON.parse(r.valor) : {}; } catch { /* valor estragado: fica o padrão */ }
  return Object.fromEntries(Object.keys(PADRAO).map(k => [k, typeof v[k] === 'boolean' ? v[k] : PADRAO[k]]));
}
const ligado = async (db, nome) => (await chaves(db))[nome] === true;

async function mudaChaves(db, d) {
  const novas = Object.entries(d || {});
  if (!novas.length || novas.some(([k, v]) => !Object.hasOwn(PADRAO, k) || typeof v !== 'boolean')) throw new HttpError(400, 'Escolha um item da lista e diga se fica ligado ou desligado.');
  return db.tx(async t => {
    const v = { ...(await chaves(t)), ...Object.fromEntries(novas) };
    await t.run("INSERT INTO config(chave,valor) VALUES('ciclo',?) ON CONFLICT(chave) DO UPDATE SET valor=excluded.valor", [JSON.stringify(v)]);
    return v;
  });
}

const ROTAS = [
  ['GET', /^\/api\/ciclo$/, {}, c => chaves(c.db)],
  ['PUT', /^\/api\/ciclo$/, { admin: true }, c => mudaChaves(c.db, c.body)],
  ...mod.flatMap(m => m.ROTAS || []),
];

module.exports = { MODULOS, PADRAO, SCHEMA, ROTAS, chaves, ligado, mudaChaves };
