'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
const fonte = nome => fs.readFileSync(path.join(__dirname, '..', 'public', nome + '.js'), 'utf8');

function aparelho() {
  const map = new Map(), box = {}, pedidos = [];
  const ctx = vm.createContext({
    lsGet: (k,d) => map.has(k) ? JSON.parse(map.get(k)) : d,
    localStorage: {setItem: (k,v) => map.set(k,v)}, $: s => s === '#rejeitados' ? box : null,
    api: async (_, {body}) => {
      pedidos.push(body);
      throw Object.assign(new Error('O saldo mudou.'), { status:409, dados:{erro:'O saldo mudou.'} });
    },
    esc:String, navigator:{onLine:true}, toast() {}, setTimeout, clearTimeout,
  });
  const { Fila, Coletor } = vm.runInContext(fonte('coletor').replace('return { html, ligar };',
    'return { comLayout, saldoDaEntrada, saldoVisto };') + '\n({Fila, Coletor})',ctx);
  return { Fila, Coletor, pedidos, box };
}

test('layout inicial é transmitido inclusive quando vazio', () => {
  const {Coletor} = aparelho();
  for(const v of ['', 'layout-2']) assert.equal(JSON.parse(JSON.stringify(Coletor.comLayout({},v))).layout,v);
});

test('a contagem usa o saldo e a versão apenas do lote consultado', () => {
  const {Coletor} = aparelho();
  const body = {tipo:'CONTAGEM', ean:'12345678', lote:' x ', validade:'2028-10-01', endereco:'1-B-1'};
  const dados = {produto:{ean:body.ean}, lotes:[{...body,lote:'X',qtd:0,atualizado_em:'2026-01-01'}]};
  const r = Coletor.saldoDaEntrada(body,dados);
  assert.equal(r.saldo_visto,0);
  assert.equal(r.atualizado_visto,'2026-01-01');
  for(const k of ['tipo','ean','lote','validade','endereco']) {
    assert.equal(Coletor.saldoDaEntrada({...body,[k]:'999'},dados).saldo_visto,undefined);
  }
});

test('conflito de contagem preserva recusa, orienta nova conferência e impede reenvio', async () => {
  const {Fila,pedidos,box} = aparelho();
  const body = {tipo:'CONTAGEM',client_id:'r1',qtd:10,ean:'12345678'};
  Fila.guarda(body);
  await Fila.enviar();
  assert.match(box.innerHTML,/Conferir endereço/);
  assert.doesNotMatch(box.innerHTML,/data-refaz/);
  Fila.refaz(body);
  await Fila.enviar();
  assert.equal(pedidos.length,1);
  assert.equal(Fila.rejeitados().length,1);
  assert.equal(Fila.ler().length,0);
});

test('suspensão no servidor preserva impressão e sinaliza a situação correta na folha', () => {
  const ctx = vm.createContext({
    window:{addEventListener(){}},document:{addEventListener(){}},matchMedia:()=>({matches:false,addEventListener(){}}),
    lsGet:(_,d)=>d,ico:()=>'',brDataHora:()=>'',esc:String,PAGINAS:{}
  });
  vm.runInContext(fonte('planograma').replace('  PAGINAS.planograma = async () => {',
    '  globalThis.mostra = (d) => { D=d; return acoesDoPlano(D.plano,D.plano_suspenso) + htmlFolha(); }; PAGINAS.planograma = async () => {'),ctx);
  for(const status of ['aplicado','publicado']) {
    const d = {admin:true,plano_suspenso:true,plano:{id:5,status,mudancas:[]}};
    const tela = ctx.mostra(d);
    assert.match(tela,/Imprimir plano/);
    assert.match(tela,/Aplicação e estorno suspensos/);
    assert.doesNotMatch(tela,/data-a="(aplicar|estornar)"/);
    if(status==='publicado') assert.match(tela,/Aguarde a liberação/);
    assert.match(ctx.mostra({...d,plano_suspenso:false}),status==='aplicado'?/data-a="estornar"/:/data-a="aplicar"/);
    assert.doesNotMatch(ctx.mostra({...d,admin:false,plano_suspenso:false}),/data-a="(aplicar|estornar)"/);
  }
});
