'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
const fonte = fs.readFileSync(path.join(__dirname, '../public/tv.js'), 'utf8');
const brl = n => 'R$ ' + Number(n).toFixed(2);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
async function tv({ mapa, fila = [], hoje, aud, lotes = 0 } = {}) {
  const por_status = [{ status: 'Vencidos', cor: '#a00', valor: 0, lotes: 0 }, { status: 'Personalizada', cor: '#999', valor: 25, lotes }];
  const dados = {
    '/api/resumo': { totais: { valor: 25, itens: lotes, lotes, valor_em_risco: 25, perda_potencial: 3 }, por_status, muro: [], marcas: [] },
    '/api/mapa?resumo=1': mapa, '/api/fila?limite=8': fila, '/api/conferencias/hoje': hoje, '/api/auditoria/painel?semanas=4': aud,
  };
  const ctx = { PAGINAS: {}, api: async k => { if (!Object.hasOwn(dados, k) || dados[k] == null) throw Error('indisponível'); return dados[k]; },
    esc, brl, brlK: brl, int: String, tendKpi: () => null, corMuro: () => '#aaa', nomeLoja: () => 'Loja fictícia', ico: () => '' };
  vm.runInNewContext(fonte, ctx);
  return ctx.PAGINAS.tv();
}
test('TV de loja vazia exibe zero lotes e referência às faixas configuradas', async () => {
  const h = await tv({ mapa: { layout: { gondolas: [] }, gondolas: [] }, aud: { semanas: [] }, hoje: { rondas:0, conferencias:0, auditorias:0 } });
  assert.match(h, /class="tv-rn">0<\/text>/); assert.match(h, /Valor em risco/); assert.match(h, /faixas de validade da loja/); assert.doesNotMatch(h, /até 90 dias/);
  assert.match(h, /Nada urgente agora/); assert.match(h, /Nenhum local em risco/);
});
test('TV mantém total do servidor e identifica áreas e nomes da própria loja', async () => {
  const h = await tv({ lotes: 3, mapa: { layout: { gondolas: [] }, gondolas: [{ id:6, risco:25, vencidos:0, cor:'#aaa' }], areas:[6], gondolas_cfg:{ 6:{ nome:'Depósito <teste>' } } } });
  assert.match(h, /class="tv-rn">3<\/text>/); assert.match(h, /Locais em risco/); assert.match(h, /Área 6 — Depósito &lt;teste&gt;/); assert.match(h, /R\$ 25\.00/);
});
test('falha de consulta opcional não afirma ausência de urgência ou rotina zerada', async () => {
  const h = await tv({ fila:null });
  assert.match(h, /Mapa indisponível/); assert.match(h, /Fila indisponível/); assert.match(h, /Rotina indisponível/); assert.match(h, /auditoria indisponível/);
  assert.doesNotMatch(h, /Nada urgente agora|Nenhum local em risco|ainda sem auditoria concluída/);
});
