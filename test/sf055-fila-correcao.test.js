'use strict';
// SF-055, compilação 2 (A01 e A02): a correção de uma linha que espera resposta não pode sumir, e a de outra pessoa não se toca.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
const EAN = '7891000000017', V = '2030-10-10', V2 = '2031-01-15', URL_I1 = '/api/conferencias/7/itens/i1';
const src = fs.readFileSync(path.join(__dirname, '../public/conferencias.js'), 'utf8')
  .replace('return { burst, lista,', 'return { decidePendentes, editaLinha, removeLinha, desfaz, fechar, tentaRecusadas, poe: a => { ativo = a; }, ver: () => ativo, burst, lista,')
  .replace('  function desenha() {', '  function desenha() { return;');
const erro = (status, dados, msg = 'recusado') => Object.assign(new Error(msg), { status, dados: { erro: msg, ...dados } });
const pergunta = (b = {}) => erro(409, { pergunta: 'lote_diferente', candidatos: [{ id: 5, lote: 'L1' }], lote: b.lote, validade: b.validade, total: b.qtd }, 'outro lote');
// servidor de mentira: corrigir lote, validade ou endereço sem dizer como faz a pergunta
const padrao = (u, o) => { if (/PUT|PATCH/.test(o.method) && !o.body.modo && (o.body.lote !== 'L1' || o.body.validade !== V || o.body.endereco !== '1-A-1') && o.body.lote !== undefined) throw pergunta(o.body); return {}; };

function tela({ dados = {}, api = padrao, quem = 'ANA', online = true } = {}) {
  const enviados = [], avisos = [], confirmacoes = [], respostas = [], formularios = [];
  const t = { S: null, dados, enviados, avisos, confirmacoes, respostas, formularios, falha: null, aceita: () => true, decide: async () => null, perguntas: [] };
  const S = { login: true, op: quem, identificado: true, loja: 'x' }, navigator = { onLine: online };
  t.S = S; let n = 0;
  const linha = () => ({ cid: 'i1', ean: EAN, qtd: 10, lote: 'L1', validade: V, endereco: '1-A-1' });
  const ctx = { S, navigator, location: { hash: '' }, agoraLoja: Date.now, agoraLojaISO: () => new Date().toISOString(), window: { addEventListener() {} }, document: {}, setInterval() {}, setTimeout() {},
    toast: m => avisos.push(m), int: String, $: () => null, Catalogo: { get: () => null }, irPara() {}, confirm: m => { confirmacoes.push(m); return t.aceita(m); },
    uuid: () => `${quem}-${Math.random().toString(16).slice(2)}-${++n}`, brData: v => v, parseData: v => v || null, parseEndereco: () => ({ valido: true }),
    dialogo: async ({ campos }) => ({ ...Object.fromEntries(campos.map(c => [c.id, String(c.valor)])), ...formularios.shift() }),
    api: async (u, o = {}) => {
      if (!o.method || o.method === 'GET') return { conferencia: { id: 7, tipo: 'VALIDADE', aberta: true }, itens: [{ client_id: 'i1', ...linha() }] };
      enviados.push([o.method, u, structuredClone(o.body)]); return api(u, o);
    },
    CadProduto: { decide: async p => { t.perguntas.push(p.dados); return t.decide(p); }, abre: async () => null },
    lsGet: (k, d) => structuredClone(dados[k] ?? d), lsSet: (k, v) => { dados[k] = structuredClone(v); },
    localStorage: { setItem: (k, v) => { if (t.falha === k) throw new Error('cheio'); dados[k] = JSON.parse(v); }, removeItem: k => { delete dados[k]; } },
    Fila: { adiavel: e => !e.status || e.status === 401 || e.status >= 500, atualiza() {}, sessao() {}, vencida: () => false } };
  t.C = vm.runInNewContext(src + '\nConferencias', ctx);
  t.C.poe({ id: 7, c: { id: 7, tipo: 'VALIDADE', aberta: true }, rows: [linha()], nomes: {}, histo: [] });
  t.assenta = () => new Promise(r => setImmediate(r));
  t.sinc = async () => { navigator.onLine = true; await t.C.sincronizar(); await t.assenta(); };
  t.offline = () => { navigator.onLine = false; };
  t.edita = async campos => { formularios.push(campos); await t.C.editaLinha('i1'); await t.assenta(); await t.sinc(); };
  t.pend = () => dados.confPendCad ?? [];
  t.fila = () => dados.confFila ?? [];
  t.puts = () => enviados.filter(e => /PUT|PATCH/.test(e[0]));      // correção de linha vai por PATCH
  return t;
}
const pendenteDe = (quem, mais = {}) => ({ conf: 7, metodo: 'PUT', url: URL_I1, filaId: 'p-' + quem, autorFila: quem, ean: EAN, decisao: { pergunta: 'lote_diferente', candidatos: [{ id: 5 }], total: 10 },
  body: { qtd: 10, lote: 'L2', validade: V, endereco: '1-A-1', ean: EAN, client_id: 'i1', edicao_id: 'ed-' + quem, qtd_vista: 10, operador: quem }, ...mais });
const responde = { modo: 'corrigir', lote_id: 5 };

test('todo PUT de item leva edicao_id próprio e a quantidade que a linha mostrava antes', async () => {
  const a = tela({ api: async () => ({}) });
  a.offline(); a.formularios.push({ qtd: '12' }); await a.C.editaLinha('i1'); a.formularios.push({ qtd: '13' }); await a.C.editaLinha('i1');
  await a.sinc();
  const [p, s] = a.puts().map(e => e[2]);
  assert.deepEqual([p.qtd_vista, p.qtd, s.qtd_vista, s.qtd], [10, 12, 12, 13]);
  assert.ok(p.edicao_id && s.edicao_id && p.edicao_id !== s.edicao_id && p.edicao_id !== 'i1');
  const d = tela({ api: async () => ({}) }); d.offline();
  d.C.ver().histo.push({ k: { ean: EAN, lote: 'L1', validade: V, endereco: '1-A-1' }, n: 4 });
  d.C.desfaz(); await d.sinc();
  assert.deepEqual([d.puts()[0][2].qtd_vista, d.puts()[0][2].qtd, !!d.puts()[0][2].edicao_id], [10, 6, true]);
});

test('A01 quantidade depois da pergunta: a correção e a pergunta continuam, com a quantidade nova', async () => {
  const a = tela(); await a.edita({ lote: 'L2' });
  const original = a.puts()[0][2];
  await a.edita({ qtd: '6' });
  assert.equal(a.puts().length, 1, 'nada de gravar só a quantidade no lote antigo');
  assert.deepEqual([a.pend().length, a.pend()[0].body.lote, a.pend()[0].body.qtd, a.pend()[0].decisao.total], [1, 'L2', 6, 6]);
  a.decide = async () => responde; await a.C.decidePendentes();
  assert.equal(a.perguntas.at(-1).total, 6);
  const u = a.puts().at(-1)[2];
  assert.deepEqual([u.lote, u.qtd, u.modo, u.lote_id, u.edicao_id, u.qtd_vista], ['L2', 6, 'corrigir', 5, original.edicao_id, 10]);
  assert.deepEqual([a.pend(), a.fila()], [[], []]);
});

test('A01 o que a pessoa não mudou continua o da correção, mesmo com a tela de volta ao saldo do servidor', async () => {
  const a = tela(); await a.edita({ lote: 'L2' }); await a.edita({ qtd: '6' });
  assert.deepEqual([a.C.ver().rows[0].qtd, a.C.ver().rows[0].lote], [10, 'L1'], 'a linha mostra o servidor');
  await a.edita({ endereco: '1-A-2' });
  const u = a.puts().at(-1)[2];
  assert.deepEqual([u.lote, u.qtd, u.endereco, u.qtd_vista], ['L2', 6, '1-A-2', 10]);
});

test('A01 novo lote, validade ou endereço depois da pergunta: substitui o que mudou, guarda o resto e pergunta de novo', async () => {
  const a = tela(); await a.edita({ lote: 'L2', validade: V2 });
  await a.edita({ endereco: '1-A-2' });
  let u = a.puts().at(-1)[2];
  assert.deepEqual([a.puts().length, u.lote, u.validade, u.endereco, u.qtd, u.qtd_vista, u.modo], [2, 'L2', V2, '1-A-2', 10, 10, undefined]);
  assert.notEqual(u.edicao_id, a.puts()[0][2].edicao_id);
  await a.edita({ lote: 'L3', qtd: '7' });
  u = a.puts().at(-1)[2];
  assert.deepEqual([u.lote, u.validade, u.endereco, u.qtd, u.qtd_vista], ['L3', V2, '1-A-2', 7, 10]);
  assert.deepEqual([a.pend().length, a.pend()[0].body.lote, a.pend()[0].body.validade, a.fila()], [1, 'L3', V2, []]);
});

test('A01 remover cancela a correção e chega ao servidor; se o servidor recusar, a correção fica', async () => {
  const a = tela(); await a.edita({ lote: 'L2' });
  a.C.removeLinha('i1'); await a.assenta(); await a.sinc();
  assert.deepEqual([a.enviados.at(-1).slice(0, 2), a.pend(), a.fila()], [['DELETE', URL_I1], [], []]);
  const b = tela({ dados: { confPendCad: [pendenteDe('ANA')] }, online: false });
  b.C.removeLinha('i1'); await b.C.decidePendentes();
  assert.equal(b.perguntas.length, 0, 'com a remoção na fila não se pergunta');
  const c = tela({ dados: { confPendCad: [pendenteDe('ANA')] }, api: async () => { throw erro(403, { sem_permissao: true }); } });
  c.C.removeLinha('i1'); await c.assenta(); await c.sinc();
  assert.deepEqual([c.pend().length, c.dados.confRecusadas.length], [1, 1]);
});

test('A01 "Agora não" e reinício: fica tudo pendente e a resposta sai depois com o mesmo edicao_id', async () => {
  const a = tela(); await a.edita({ lote: 'L2' }); await a.C.decidePendentes();
  const antes = JSON.stringify(a.pend());
  const b = tela({ dados: JSON.parse(JSON.stringify(a.dados)) }); await b.sinc();
  assert.equal(JSON.stringify(b.pend()), antes); assert.equal(b.puts().length, 0);
  b.decide = async () => responde; await b.C.decidePendentes();
  assert.equal(b.puts()[0][2].edicao_id, a.puts()[0][2].edicao_id); assert.equal(b.puts()[0][2].qtd_vista, 10);
});

test('A01 fechar com correção pendente avisa antes; recusando, nada fecha nem some', async () => {
  const a = tela({ dados: { confPendCad: [pendenteDe('ANA')] } }); a.aceita = () => false;
  await a.C.fechar();
  assert.ok(a.confirmacoes.some(m => /sem resolver/.test(m)));
  assert.deepEqual([a.enviados.length, a.pend().length, a.fila().length], [0, 1, 0]);
});

test('A01 duas edições seguidas na fila: a segunda se junta à pergunta da primeira', async () => {
  const a = tela(); a.offline();
  a.formularios.push({ lote: 'L2' }); await a.C.editaLinha('i1'); a.formularios.push({ qtd: '6' }); await a.C.editaLinha('i1');
  await a.sinc();
  assert.equal(a.puts().length, 1);
  assert.deepEqual([a.pend().length, a.pend()[0].body.lote, a.pend()[0].body.qtd, a.pend()[0].body.qtd_vista, a.pend()[0].decisao.total, a.fila()], [1, 'L2', 6, 10, 6, []]);
});

test('resposta perdida: o reenvio leva o mesmo edicao_id e o mesmo conteúdo, também depois de reiniciar', async () => {
  const a = tela({ api: async () => { throw Object.assign(new Error('sem rede'), { rede: true }); } }); await a.edita({ qtd: '8' });
  const b = tela({ dados: JSON.parse(JSON.stringify(a.dados)), api: async () => ({ repetido: true }) }); await b.sinc();
  assert.deepEqual(b.puts()[0][2], a.puts()[0][2]); assert.deepEqual(b.fila(), []);
});

test('linha_mudou vai para as recusadas e não é reenviado às cegas', async () => {
  const a = tela({ api: async () => { throw erro(409, { linha_mudou: true, qtd: 13 }, 'A linha mudou desde que você abriu.'); } });
  await a.edita({ qtd: '8' }); a.C.tentaRecusadas(); await a.sinc();
  assert.deepEqual([a.puts().length, a.fila(), a.dados.confRecusadas.length, a.dados.confRecusadas[0].o.body.qtd], [1, [], 1, 8]);
});

test('A02 edição e remoção de ANA não tocam na correção pendente de BIA', async () => {
  for (const [acao, api] of [['PATCH', async () => ({})], ['DELETE', async () => { throw erro(403, { sem_permissao: true }); }]]) {
    const dados = { confPendCad: [pendenteDe('BIA')] }, intacta = JSON.stringify(dados.confPendCad);
    const a = tela({ dados, api });
    if (acao === 'PATCH') await a.edita({ qtd: '6' }); else { a.C.removeLinha('i1'); await a.assenta(); await a.sinc(); }
    assert.equal(JSON.stringify(a.pend()), intacta, acao);
    assert.deepEqual([a.enviados.at(-1)[0], a.fila()], [acao, []], 'a operação de ANA segue o caminho normal');
  }
});

test('A02 cada uma com a sua: a edição de ANA junta só com a correção dela, e a troca de conta preserva as duas', async () => {
  const dados = { confPendCad: [pendenteDe('BIA'), pendenteDe('ANA')] }, bia = JSON.stringify(dados.confPendCad[0]);
  const a = tela({ dados }); await a.edita({ qtd: '6' });
  assert.equal(a.puts().length, 0); assert.equal(JSON.stringify(a.pend().find(o => o.autorFila === 'BIA')), bia);
  assert.equal(a.pend().find(o => o.autorFila === 'ANA').body.qtd, 6);
  const b = tela({ dados: a.dados, quem: 'BIA' }); b.decide = async () => responde; await b.C.decidePendentes();
  assert.deepEqual([b.puts().length, b.puts()[0][2].edicao_id, b.pend().map(o => o.autorFila)], [1, 'ed-BIA', ['ANA']]);
});

test('sessão vencida no meio: fila e pendência ficam como estavam', async () => {
  const dados = { confPendCad: [pendenteDe('ANA')] };
  const a = tela({ dados, api: async () => { throw erro(401, {}); } });
  a.C.removeLinha('i1'); await a.assenta(); await a.sinc();
  assert.deepEqual([a.pend().length, a.fila().length, a.dados.confRecusadas ?? []], [1, 1, []]);
});

test('falha ao gravar no aparelho não perde a correção', async () => {
  const guardada = t => [...t.pend(), ...t.fila(), ...(t.dados.confRecusadas ?? []).map(x => x.o)].some(o => o.body?.lote === 'L2' || o.body?.lote === 'L3');
  // ao guardar a pergunta: a operação continua na fila
  const a = tela(); a.falha = 'confPendCad'; await a.edita({ lote: 'L2' }); assert.ok(guardada(a)); assert.equal(a.fila().length, 1);
  a.falha = null; await a.sinc(); assert.deepEqual([a.pend().length, a.fila().length], [1, 0]);
  // ao juntar a quantidade com a pergunta
  const b = tela(); await b.edita({ lote: 'L2' }); b.falha = 'confPendCad'; await b.edita({ qtd: '6' }).catch(() => {});
  assert.ok(guardada(b)); assert.equal(b.fila().length, 1);
  b.falha = null; await b.sinc(); assert.deepEqual([b.pend()[0].body.qtd, b.pend()[0].body.lote, b.fila(), b.puts().length], [6, 'L2', [], 1]);
  // ao trocar o lote: destino gravado antes de tirar da origem
  for (const chave of ['confFila', 'confPendCad']) {
    const c = tela({ dados: { confPendCad: [pendenteDe('ANA')] }, online: false });
    c.falha = chave; c.formularios.push({ lote: 'L3' }); await c.C.editaLinha('i1').catch(() => {}); await c.sinc(); assert.ok(guardada(c), chave);
    c.falha = null; await c.sinc(); assert.ok(guardada(c), chave);
  }
  // ao responder à pergunta
  for (const chave of ['confFila', 'confPendCad']) {
    const d = tela({ dados: { confPendCad: [pendenteDe('ANA')] }, api: async () => ({}) }); d.decide = async () => responde;
    d.falha = chave; await d.C.decidePendentes().catch(() => {}); assert.ok(guardada(d) || d.puts().length, chave);
    d.falha = null; await d.sinc(); assert.deepEqual(d.puts().map(e => [e[2].edicao_id, e[2].modo]).at(-1) ?? [d.pend()[0].body.edicao_id, undefined], ['ed-ANA', chave === 'confFila' && !d.puts().length ? undefined : 'corrigir'], chave);
  }
});

// ---------- compilação 3 ----------
const L1 = v => ({ cid: 'i1', ean: EAN, qtd: 10, lote: 'L1', validade: V, endereco: '1-A-1', versao: v });
const comVersao = (o = {}) => { const t = tela(o); t.C.ver().rows = [L1('3.aaa')]; return t; };
test('B08 a correção leva a versão que a pessoa via, também depois de reiniciar o aparelho', async () => {
  const a = comVersao({ api: async () => ({ versao: '4.bbb' }) }); a.offline(); a.formularios.push({ qtd: '9' }); await a.C.editaLinha('i1');
  assert.equal(a.fila()[0].body.versao_vista, '3.aaa'); const b = tela({ dados: a.dados, api: async () => ({ versao: '4.bbb' }) }); await b.sinc();
  assert.deepEqual(b.enviados.map(e => [e[0], e[2].versao_vista]), [['PATCH', '3.aaa']]);
});
test('B08 duas correções e um desfazer seguidos no mesmo aparelho: cada resposta entrega a versão à próxima', async () => {
  let n = 3; const a = comVersao({ api: async () => ({ versao: ++n + '.x' + n }) }); a.offline();
  for (const qtd of ['9', '8']) { a.formularios.push({ qtd }); await a.C.editaLinha('i1'); }
  a.C.ver().histo.push({ k: L1(), n: 3 }); a.C.desfaz(); await a.sinc();
  assert.deepEqual(a.enviados.map(e => [e[2].qtd, e[2].versao_vista]), [[9, '3.aaa'], [8, '4.x4'], [5, '5.x5']]);
});
test('B08 mudança de outro aparelho no meio quebra a sequência: a segunda vai com a versão antiga e o servidor recusa', async () => {
  const a = comVersao({ api: async () => ({ versao: '5.outra' }) }); a.offline();
  for (const qtd of ['9', '8']) { a.formularios.push({ qtd }); await a.C.editaLinha('i1'); }
  await a.sinc(); assert.deepEqual(a.enviados.map(e => e[2].versao_vista), ['3.aaa', '3.aaa']);
});
test('B08 linha criada sem rede: a leitura que sobe entrega a versão à correção que esperava; remover leva a versão no endereço', async () => {
  const a = tela({ api: async (u, o) => (o.method === 'POST' ? { item: { client_id: 'i1', versao: '0.nasceu' } } : { versao: '1.b' }) }); a.offline();
  a.dados.confFila = [{ conf: 7, metodo: 'POST', url: '/api/conferencias/7/itens', filaId: 'l', autorFila: 'ANA', body: { ean: EAN, qtd: 10, client_id: 'i1' } }];
  a.formularios.push({ qtd: '9' }); await a.C.editaLinha('i1'); a.C.removeLinha('i1'); await a.sinc();
  assert.equal(a.enviados[1][2].versao_vista, '0.nasceu'); assert.match(a.enviados[2][1], /\/itens\/i1\?versao_vista=1\.b$/);
});
test('M05 toda correção de linha vai por PATCH, que servidor anterior recusa inteiro', async () => {
  for (const [campos, metodo] of [[{ qtd: '9' }, 'PATCH'], [{ lote: 'L2' }, 'PATCH'], [{ validade: V2 }, 'PATCH'], [{ endereco: '1-A-2' }, 'PATCH']]) {
    const a = comVersao({ api: async () => ({}) }); await a.edita(campos); assert.equal(a.enviados[0][0], metodo, JSON.stringify(campos));
  }
});
test('M05 servidor anterior recusa: a correção fica guardada, explicada e pode ser tentada de novo', async () => {
  let antigo = true; const a = comVersao({ api: async (u, o) => { if (antigo && o.method === 'PATCH') throw erro(404, {}, 'rota não encontrada'); return {}; } });
  await a.edita({ lote: 'L2', endereco: '1-A-2' }); const r = a.dados.confRecusadas; assert.equal(r.length, 1); assert.match(r[0].motivo, /versão anterior/); assert.equal(a.fila().length, 0);
  assert.equal(r[0].o.body.lote, 'L2'); antigo = false; a.C.tentaRecusadas(); await a.sinc(); assert.equal(a.dados.confRecusadas.length, 0); assert.deepEqual(a.enviados.map(e => e[0]), ['PATCH', 'PATCH']);
});
// A06: `mexe` acontece com a pergunta aberta
const aberta = async (mexe, quem = 'ANA') => {
  const a = tela({ api: async () => ({}), dados: { confPendCad: [pendenteDe(quem)] } }); let vez = 0;
  a.decide = async () => { if (!vez++) mexe(a); return vez > (a.limite || 1) + 1 ? null : responde; }; await a.C.decidePendentes(); await a.assenta(); return a;
};
test('A06 outra aba muda a quantidade com a pergunta aberta: pergunta de novo com 6 e só então envia 6', async () => {
  const a = await aberta(t => { const l = t.dados.confPendCad; l[0].body.qtd = 6; l[0].decisao.total = 6; });
  assert.deepEqual(a.perguntas.map(p => p.total), [10, 6]); assert.deepEqual(a.puts().map(e => e[2].qtd), [6]); assert.equal(a.pend().length, 0); assert.match(a.avisos.join(), /mudou em outra aba/);
});
test('A06 outra aba troca o lote ou já resolveu; troca de conta ou de loja: nada é enviado sem confirmação', async () => {
  const lote = await aberta(t => { t.dados.confPendCad[0].body.lote = 'L9'; t.decide = async () => null; }); assert.equal(lote.puts().length, 0); assert.equal(lote.pend().length, 1);
  const resolvida = await aberta(t => { t.dados.confPendCad = []; }); assert.equal(resolvida.puts().length, 0); assert.equal(resolvida.perguntas.length, 1);
  for (const muda of [{ op: 'BIA' }, { loja: 'outra' }]) { const c = await aberta(t => Object.assign(t.S, muda)); assert.equal(c.puts().length, 0); assert.equal(c.pend().length, 1, JSON.stringify(muda)); }
});
test('A06 cancelar mantém a pendência; sessão vencida e falta de espaço não perdem a resposta', async () => {
  const n = tela({ dados: { confPendCad: [pendenteDe('ANA')] } }); await n.C.decidePendentes(); assert.equal(n.pend().length, 1); assert.equal(n.perguntas.length, 1);
  const s = tela({ api: async () => { throw erro(401); }, dados: { confPendCad: [pendenteDe('ANA')] } }); s.decide = async () => responde; await s.C.decidePendentes(); assert.equal(s.fila().length, 1); assert.equal(s.fila()[0].body.modo, 'corrigir');
  const c = tela({ dados: { confPendCad: [pendenteDe('ANA')] } }); c.decide = async () => responde; c.falha = 'confFila'; await c.C.decidePendentes().catch(() => {}); assert.equal(c.pend().length, 1); assert.equal(c.puts().length, 0);
});
