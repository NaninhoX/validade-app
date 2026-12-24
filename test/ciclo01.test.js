'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { open } = require('../lib/db');
const S = require('../lib/service'), U = require('../lib/util');
const A = require('../lib/auth'), C = require('../lib/conferencias');
const produto = { ean:'7891000000017', nome:'BOLA FICTÍCIA', preco:15 };
const entrada = { tipo:'RECEBIMENTO', ean:produto.ean, lote:'T01', validade:U.hojeISO(new Date(Date.now()+864000000)), qtd:10, operador:'ANA', endereco:'1-A-1' };
const abrir = dir => open({url:'',dir});

test('SF-020 • conferência sem saldo, entrada, transferência e baixa com reenvio',async t=>{
  const db=await abrir('memory://');
  t.after(()=>db.close());
  await S.upsertProduto(db,produto);
  const c=await C.abrir(db,{tipo:'RECEBIMENTO',operador:'ANA'});
  await C.adicionarItem(db,c.id,{ean:produto.ean,qtd:10,client_id:'conf01'},'ANA');
  const f=await C.fechar(db,c.id);
  assert.equal(f.itens,10);
  assert.deepEqual(await S.lotesAtivos(db),[]);
  async function repetir(d){
    const r=await S.leitura(db,d);
    const repetido=await S.leitura(db,d);
    assert.equal(repetido.duplicado,true);
    assert.equal(repetido.grupo,r.grupo);
    return r.lote.id;
  }
  const a=await repetir({...entrada,client_id:'rec01'});
  const b=await repetir({tipo:'TRANSFERENCIA',lote_id:a,endereco_destino:'2-B-1',qtd:4,operador:'ANA',client_id:'mov01'});
  await repetir({tipo:'BAIXA',lote_id:b,motivo:'Venda',qtd:1,operador:'BIA',client_id:'bx01'});
  const linhas=await S.lotesAtivos(db);
  assert.deepEqual(linhas.map(l=>[l.endereco,l.qtd]),[['1-A-1',6],['2-B-1',3]]);
  assert.equal(linhas.reduce((n,l)=>n+l.qtd,0),9);
  assert.equal((await S.eventos(db)).length,4);
});

async function retrato(db){
  return {
    equipe:await A.listarUsuarios(db),
    lotes:await db.all('SELECT id,ean,lote,validade,endereco,qtd FROM lotes ORDER BY id'),
    eventos:await db.all('SELECT id,client_id,tipo,operador,ts,lote_id,delta,qtd_depois FROM eventos ORDER BY id'),
    sessoes:await db.all('SELECT id,operador,tipo,fechada_em FROM conferencias ORDER BY id')
  };
}

test('SF-022/023/024 • equipe, cobertura, ronda, exportação e restauração a frio',async t=>{
  const raiz=fs.mkdtempSync(path.join(os.tmpdir(),'stockflow-ciclo01-'));
  const origem=path.join(raiz,'loja'), destino=path.join(raiz,'restaurada');
  // Só a pasta exclusiva criada nesta execução pode ser limpa.
  t.after(()=>fs.rmSync(raiz,{recursive:true,force:true,maxRetries:3}));
  const db=await abrir(origem);
  let antes;
  try {
    const vazio=(await S.resumo(db)).cobertura;
    assert.equal(vazio.modulos,0);
    assert.equal(vazio.modulos_ok,0);
    const dashboard=fs.readFileSync(require.resolve('../public/dashboard.js'),'utf8');
    assert.match(dashboard,/base \? desc : 'Sem base para cálculo'/);
    for(const [nome,papel] of [['GERENTE','admin'],['ANA','operador'],['BIA','operador']]){
      const pin=String(require('node:crypto').randomInt(100000,1000000));
      await A.salvarUsuario(db,{nome,papel,pin});
      assert.deepEqual(await A.login(db,nome,pin),{nome,papel});
    }
    await S.upsertProduto(db,produto);
    const lotes=[];
    for(let i=1;i<=10;i++){
      const r=await S.leitura(db,{...entrada,endereco:i+'-A-1',operador:'BIA',client_id:'entrada'+i});
      lotes.push(r.lote);
    }
    assert.equal((await S.ronda(db,{n:10})).candidatos,10);
    const inicio=Date.now();
    async function contar(i,id){
      const d={tipo:'CONTAGEM',lote_id:lotes[i].id,qtd:10,operador:'ANA',motivo:'Ronda: confere',client_id:id};
      await S.leitura(db,d);
      assert.equal((await S.leitura(db,d)).duplicado,true);
    }
    for(let i=0;i<8;i++) await contar(i,'contagem'+i);
    assert.equal((await S.resumo(db)).cobertura.pct_modulos,80);
    await contar(0,'segunda-contagem');
    const c=(await S.resumo(db)).cobertura;
    assert.deepEqual([c.modulos_ok,c.modulos,c.pct_modulos],[8,10,80]);
    for(let i=8;i<10;i++) await contar(i,'contagem'+i);
    const turno=await C.registrarRonda(db,{inicio,fim:Date.now(),operador:'ANA',client_id:'turno-'+inicio,feitos:10,total:10});
    assert.equal(turno.conferencia.aberta,false);
    assert.equal((await S.resumo(db)).cobertura.pct_modulos,100);
    const arquivo=Buffer.from(await require('../lib/excel').exportar(db));
    assert.equal(arquivo.subarray(0,2).toString(),'PK');
    antes=await retrato(db);
    assert.equal(antes.eventos.length,21);
    assert.equal(new Set(antes.eventos.map(e=>e.client_id)).size,21);
  } finally { await db.close(); }
  fs.cpSync(origem,destino,{recursive:true,errorOnExist:true,force:false});
  const restaurada=await abrir(destino);
  try { assert.deepEqual(await retrato(restaurada),antes); }
  finally { await restaurada.close(); }
});
