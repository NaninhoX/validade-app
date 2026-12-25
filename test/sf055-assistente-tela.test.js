'use strict';
// SF-055 (M02 e L01): a linha do Coletor e o painel do assistente, com um DOM mínimo feito aqui. Loja e nomes fictícios.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
const FONTE = fs.readFileSync(path.join(__dirname, '../public/assistente.js'), 'utf8');

const resposta = (nome = 'RAÇÃO FICTÍCIA', extra = {}) => ({ ligado: true, abertas: 1, retirar: 0, conferir: 1, sem_responsavel: 0,
  itens: [{ tipo: 'conferir', nome, lote: 'L1', validade: '2030-10-10', endereco: '1-A-1', ean: '789', qtd: 10, estado: '', responsavel: '', motivo: 'vence logo' }], ...extra });
const gira = async () => { for (let i = 0; i < 10; i++) await new Promise(setImmediate); };

function elemento() {
  const ouvintes = {};
  return { isConnected: true, html: '', pintadas: 0, outerHTML: '', ouvintes,
    set innerHTML(h) { this.html = h; this.pintadas++; }, get innerHTML() { return this.html; },
    insertAdjacentHTML(_, h) { this.html += h; }, remove() { this.isConnected = false; this.removido = true; },
    addEventListener(t, f) { (ouvintes[t] ||= []).push(f); },
    clica(seletor) { for (const f of ouvintes.click || []) f({ target: { closest: s => (s === seletor ? {} : null) } }); },
  };
}

function monta() {
  const pedidos = [], rede = {}, relogios = new Map(), guardado = {}, campos = { ean: { value: '' }, lote: { value: '' }, val: { value: '' } };
  let relogio = 0, agora = 1e6, linha = null, painel = null;
  const S = { op: 'ANA', loja: 'norte', admin: false };
  const ctx = { S, Date: { now: () => agora },
    window: { addEventListener: (t, f) => (rede[t] ||= []).push(f), removeEventListener: (t, f) => { rede[t] = (rede[t] || []).filter(x => x !== f); } },
    setTimeout: f => { relogios.set(++relogio, f); return relogio; }, clearTimeout: id => relogios.delete(id),
    api: () => new Promise((ok, falha) => pedidos.push({ ok, falha })),
    $: (s, raiz) => (s === '#assistLinha' ? linha : s === '#assistPainel' ? painel : s === '#assistCorpo' ? raiz.corpo : campos[s.slice(1)] || null), $$: () => [],
    lsGet: (k, d) => guardado[k] ?? d, lsSet: (k, v) => { guardado[k] = v; },
    esc: String, int: String, ico: () => '', parseEndereco: () => ({ valido: true }), abrirMissaoValidade() {},
  };
  const A = vm.runInNewContext(FONTE + '\nAssistente', ctx);
  return { A, S, pedidos, rede, relogios, campos, guardado,
    passa: ms => { agora += ms; },
    coletor() { if (linha) linha.isConnected = false; linha = elemento(); A.ligarLinha(); return linha; },
    sai() { linha.isConnected = false; linha = null; },
    painel() { painel = elemento(); painel.corpo = elemento(); A.ligarPainel(); return painel; },
    evento(t) { for (const f of [...(rede[t] || [])]) f({ type: t }); },
    venceRelogios() { const fs_ = [...relogios.values()]; relogios.clear(); fs_.forEach(f => f()); },
    async responde(i, r) { pedidos.at(i).ok(r); await gira(); },
    async quebra(i, e) { pedidos.at(i).falha(e); await gira(); },
  };
}
const dobra = l => l.clica('[data-dobra]');
async function carregada() { const t = monta(), l = t.coletor(); await t.responde(-1, resposta('ANTIGA')); return { t, l }; }

test('M02: recolher, perder e recuperar a rede e expandir consulta de novo, dizendo que consulta', async () => {
  const { t, l } = await carregada();
  dobra(l); t.evento('offline'); t.evento('online'); assert.equal(t.pedidos.length, 1, 'recolhida não consulta');
  dobra(l); assert.match(l.html, /Consultando/); assert.doesNotMatch(l.html, /Sem conexão|ANTIGA/); assert.equal(t.pedidos.length, 2);
  await t.responde(-1, resposta('NOVA')); assert.match(l.html, /NOVA/);
});

test('M02: reabrir consulta de novo depois de erro, de mudança de rede ou de 2 minutos, e só então', async () => {
  const fresca = await carregada(); dobra(fresca.l); fresca.t.passa(60000); dobra(fresca.l); assert.equal(fresca.t.pedidos.length, 1); assert.match(fresca.l.html, /ANTIGA/);
  const velha = await carregada(); dobra(velha.l); velha.t.passa(120001); dobra(velha.l); assert.equal(velha.t.pedidos.length, 2); assert.match(velha.l.html, /Consultando/);
  const mudou = await carregada(); dobra(mudou.l); mudou.t.evento('online'); dobra(mudou.l); assert.equal(mudou.t.pedidos.length, 2);
  const t = monta(), l = t.coletor(); await t.quebra(-1, new Error('500')); dobra(l); dobra(l); assert.equal(t.pedidos.length, 2); assert.match(l.html, /Consultando/);
});

test('M02: a rede volta com a linha aberta e ela diz que está consultando', async () => {
  const { t, l } = await carregada();
  t.evento('offline'); assert.match(l.html, /Sem conexão/);
  t.evento('online'); assert.match(l.html, /Consultando/); await t.responde(-1, resposta('NOVA')); assert.match(l.html, /NOVA/);
});

test('resposta antiga que chega depois de uma mais nova, ou depois de cair a rede, é descartada', async () => {
  const t = monta(), l = t.coletor(); t.evento('online'); assert.equal(t.pedidos.length, 2);
  await t.responde(1, resposta('NOVA')); await t.responde(0, resposta('ANTIGA')); assert.match(l.html, /NOVA/); assert.doesNotMatch(l.html, /ANTIGA/);
  const u = monta(), m = u.coletor(); u.evento('offline'); await u.responde(0, resposta('ANTIGA')); assert.match(m.html, /Sem conexão/);
  const v = monta(), n = v.coletor(); v.evento('online'); await v.responde(1, resposta('NOVA')); await v.quebra(0, new Error('500')); assert.match(n.html, /NOVA/);
});

test('L01: dez montagens deixam um ouvinte de cada evento e uma só reação, na tela ativa', async () => {
  const t = monta(), linhas = [];
  for (let i = 0; i < 10; i++) { linhas.push(t.coletor()); await t.responde(-1, resposta()); }
  assert.deepEqual([(t.rede.online || []).length, (t.rede.offline || []).length], [1, 1]);
  const antes = linhas.map(l => l.pintadas), n = t.pedidos.length;
  t.evento('offline'); assert.deepEqual(linhas.map((l, i) => l.pintadas - antes[i]), [0, 0, 0, 0, 0, 0, 0, 0, 0, 1]);
  t.evento('online'); assert.equal(t.pedidos.length, n + 1);
});

test('L01: tela desmontada não reage, e o temporizador da tela antiga não sobra', async () => {
  const t = monta(), l = t.coletor(); t.campos.ean.value = '789'; await t.responde(-1, resposta());
  t.evento('offline'); t.evento('offline'); assert.equal(t.relogios.size, 1, 'um temporizador por tela');
  t.campos.ean.value = ''; const antiga = l.pintadas; t.coletor(); assert.equal(t.relogios.size, 0, 'o da tela antiga foi cancelado'); assert.equal(l.pintadas, antiga);
  t.sai(); const n = t.pedidos.length; t.evento('online'); t.evento('offline'); assert.equal(t.pedidos.length, n); assert.equal(l.pintadas, antiga);
});

for (const [nome, troca] of [['pessoa', S => { S.op = 'BIA'; }], ['papel', S => { S.admin = true; }], ['loja, com o mesmo nome de operador', S => { S.loja = 'sul'; }]]) {
  test(`resposta que chega depois de trocar de ${nome} é descartada, no Coletor e no painel`, async () => {
    const t = monta(), l = t.coletor(), p = t.painel(); troca(t.S);
    await t.responde(0, resposta('ALHEIA')); await t.responde(1, resposta('ALHEIA'));
    for (const e of [l, p.corpo]) assert.doesNotMatch(e.html, /ALHEIA/);
    assert.ok(!l.removido); assert.equal(p.outerHTML, '');
    dobra(l); dobra(l); assert.equal(t.pedidos.length, 3, 'reabrir consulta para a sessão atual'); await t.responde(-1, resposta('MINHA')); assert.match(l.html, /MINHA/);
    const u = monta(), m = u.coletor(), q = u.painel(); troca(u.S); await u.quebra(0, new Error('500')); await u.quebra(1, new Error('500'));
    for (const e of [m, q.corpo]) assert.doesNotMatch(e.html, /Não consegui/);
  });
}

test('chave desligada e servidor antigo: a linha sai e o painel volta ao de antes', async () => {
  const d = monta(), l = d.coletor(), p = d.painel(); await d.responde(0, resposta('X', { ligado: false })); await d.responde(1, resposta('X', { ligado: false }));
  assert.ok(l.removido); assert.match(p.outerHTML, /Missões do dia/); assert.match(d.A.linha(), /assistLinha/);
  const v = monta(), m = v.coletor(); await v.responde(0, { itens: [] }); assert.ok(m.removido); assert.equal(v.A.linha(), ''); assert.doesNotMatch(v.A.painel(), /assistPainel/);
});

test('com leitura em curso a linha não muda; muda quando os campos esvaziam', async () => {
  for (const campo of ['ean', 'lote', 'val']) {
    const t = monta(), l = t.coletor(); t.campos[campo].value = '789'; const antes = l.html; await t.responde(-1, resposta('NOVA'));
    t.venceRelogios(); assert.equal(l.html, antes); t.campos[campo].value = ''; t.venceRelogios(); assert.match(l.html, /NOVA/); assert.equal(t.relogios.size, 0);
  }
});
