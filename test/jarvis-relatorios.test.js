'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const fonte = nome => fs.readFileSync(path.join(__dirname, '..', 'public', nome + '.js'), 'utf8');
const esc = s => String(s ?? '').replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c]);

function tela(nome) {
  const caixa = new Map(), pedidos = [];
  let impressoes = 0;
  const $ = id => {
    if (!caixa.has(id)) caixa.set(id, {
      disabled: id === '#imprime',
      attrs: new Map(), value: '', textContent: '', innerHTML: '', acoes: {},
      addEventListener(e, fn) { this.acoes[e] = fn; },
      setAttribute(k, v) { this.attrs.set(k, v); },
      removeAttribute(k) { this.attrs.delete(k); if (k === 'href') delete this.href; },
    });
    return caixa.get(id);
  };
  const ctx = { $, esc, brl: String, nomeLoja: () => 'Loja Fictícia', URLSearchParams,
    location: { search: '' }, history: { replaceState() {} }, document: {}, window: { print: () => { impressoes++; } },
    api: rota => new Promise((resolve, reject) => pedidos.push({ rota, resolve, reject })),
  };
  const fim = vm.runInNewContext(fonte(nome), ctx);
  const clique = id => $(id).acoes.click({ preventDefault() {} });
  const tick = () => new Promise(ok => setImmediate(ok));
  return { $, pedidos, clique, fim, tick, impressoes: () => impressoes };
}
const rma = (de, ate, nome) => ({ de, ate, totais: { linhas: 1, qtd: 6, vencidos: 1, avariados: 0 }, itens: [
  { ean: '7891000000017', nome, lote: 'FICTICIO', situacao: 'Vencido', validade: de, causa: 'RMA', qtd: 6 },
] });

test('RMA só imprime ou exporta após carregar as datas atuais; respostas atrasadas não substituem a prévia', async () => {
  const t = tela('rma');
  const { $, pedidos, clique, tick } = t;
  assert.equal($('#imprime').disabled, true);
  assert.equal($('#csv').attrs.get('aria-disabled'), 'true');
  clique('#imprime');
  assert.equal(t.impressoes(), 0);

  $('#de').value = '2026-01-01'; $('#ate').value = '2026-01-03';
  $('#de').acoes.input(); clique('#aplica');
  assert.match(pedidos[1].rota, /de=2026-01-01&ate=2026-01-03/);

  $('#ate').value = '2026-01-05'; $('#ate').acoes.input(); clique('#aplica');
  pedidos[2].resolve(rma('2026-01-01', '2026-01-05', 'Período atual'));
  await tick();
  assert.equal($('#imprime').disabled, false);
  assert.equal($('#csv').href, '/api/rma.csv?de=2026-01-01&ate=2026-01-05');
  assert.match($('#folha').innerHTML, /Período atual/);
  pedidos[1].resolve(rma('2026-01-01', '2026-01-03', 'Relatório antigo'));
  pedidos[0].reject(new Error('falha antiga'));
  await tick();
  assert.match($('#folha').innerHTML, /Período atual/);
  assert.doesNotMatch($('#folha').innerHTML, /Relatório antigo|falha antiga/);
  assert.equal($('#ate').value, '2026-01-05');
  clique('#imprime'); assert.equal(t.impressoes(), 1);

  $('#de').value = '2026-02-01'; $('#de').acoes.input();
  assert.equal($('#imprime').disabled, true);
  assert.equal($('#csv').href, undefined);
  assert.doesNotMatch($('#folha').innerHTML, /Período atual/);
  let prev = false;
  $('#csv').acoes.click({ preventDefault() { prev = true; } });
  assert.equal(prev, true);
  const n = pedidos.length;
  clique('#aplica'); // início depois do fim; nenhum pedido
  assert.equal(pedidos.length, n);
  assert.match($('#relAjuda').textContent, /data inicial/);
  $('#ate').value = '2026-02-03'; $('#ate').acoes.input(); clique('#aplica');
  pedidos[n].reject(new Error('Sem conexão'));
  await tick();
  assert.match($('#folha').innerHTML, /Sem conexão/);
  assert.equal($('#imprime').disabled, true);
  assert.equal($('#csv').href, undefined);
  clique('#imprime'); assert.equal(t.impressoes(), 1);
});

const diario = () => ({ hoje: '2026-01-01', totais: { vencido_valor: 10, vencido_lotes: 1, valor_em_risco: 20, etiquetar_lotes: 1 },
  retirar: { itens: [], total: 0, mostrados: 0 }, etiquetar: { itens: [], total: 0, mostrados: 0 },
  ronda: { conferidos_hoje: 0, enderecos: [] }, marcas: [] });
const semanal = () => {
  const k = { atual: 1, delta: null };
  return { hoje: '2026-01-01', periodo: { de: '2025-12-26', ate: '2026-01-01' }, comparacao: {},
    kpis: { vencido_valor: k, vencido_lotes: k, valor_risco: k, rondas: k, divergencia: k },
    rondas: { meta: 4 }, marcas: { itens: [] }, gondolas: { itens: [] },
    tendencia: [], historico: {}, pendentes: { total: 0, limite_dias: 3 }, decisoes: [] };
};

for (const [nome, dados] of [['briefing', diario], ['briefing-semanal', semanal]]) {
  test(nome + ': impressão só fica disponível após carregar e as faixas seguem o rótulo universal', async () => {
    const t = tela(nome);
    t.clique('#imprime'); assert.equal(t.impressoes(), 0);
    t.pedidos[0].resolve(dados()); await t.fim;
    assert.equal(t.$('#imprime').disabled, false);
    assert.match(t.$('#folha').innerHTML, /Valor em risco \(faixas da loja\)/);
    assert.doesNotMatch(t.$('#folha').innerHTML, /até 90 dias|\(CD\)/);
    assert.match(t.$('#relAjuda').textContent, /escolha as páginas/);
    t.clique('#imprime'); assert.equal(t.impressoes(), 1);
    const erro = tela(nome);
    erro.pedidos[0].reject(new Error('Sem conexão')); await erro.fim;
    erro.clique('#imprime');
    assert.equal(erro.impressoes(), 0);
    assert.equal(erro.$('#imprime').disabled, true);
    assert.match(erro.$('#relAjuda').textContent, /Recarregue a página/);
  });
}
