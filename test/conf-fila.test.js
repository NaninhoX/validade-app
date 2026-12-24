const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const src = require('node:fs').readFileSync(require.resolve('../public/conferencias.js'), 'utf8');
const item = (id='a', operador='ANA',conf=1) => ({conf,metodo:'POST',url:'/api/conferencias/'+conf+'/itens',body:{client_id:id,operador}});
function simula(api, confFila=[item()]) {
  const dados = {confFila};
  const S={login:true,op:'ANA',identificado:true};
  const ctx={api,S,agoraLoja:Date.now,navigator:{onLine:true},window:{addEventListener(){}},setInterval(){},setTimeout(){},toast(){},
    lsGet:(k,d)=>structuredClone(dados[k]??d),lsSet:(k,v)=>dados[k]=v,
    localStorage:{setItem:(k,v)=>dados[k]=JSON.parse(v)},Fila:{adiavel:e=>e.status>=500,atualiza(){}}};
  const c=vm.runInNewContext(src+'\nConferencias',ctx);
  return {dados,S,sync:c.sincronizar};
}
test('espera identificação e preserva ordem por conferência ao trocar conta',async()=>{
  const ids=[];
  const {S,dados,sync}=simula(async (_,o)=>{ids.push(o.body.client_id);return {}},[item('a','BIA'),item('b'),item('c','ANA',2)]);
  S.identificado=false;await sync();assert.deepEqual(ids,[]);
  S.identificado=true;await sync();assert.deepEqual(ids,['c']);
  S.op='BIA';await sync();assert.deepEqual(ids,['c','a']);assert.deepEqual(dados.confFila,[item('b')]);
});
test('uma falha temporária preserva a operação até confirmação',async()=>{
  let n=0;
  const {dados,sync}=simula(async()=>{if(!n++)throw {status:503};return {}});
  await sync();assert.equal(dados.confFila.length,1);await sync();assert.deepEqual(dados.confFila,[]);
});
test('resposta atrasada não descarta o item de outra aba',async()=>{
  const {dados,sync}=simula(async()=>{dados.confFila=[item('b','BIA')];return {}});
  await sync();assert.deepEqual(dados.confFila,[item('b','BIA')]);
});
test('rejeição permanente fica guardada para revisão',async()=>{
  const {dados,sync}=simula(async()=>{throw {status:400,message:'inválido'}});
  await sync();assert.equal(dados.confRecusadas[0].motivo,'inválido');assert.deepEqual(dados.confFila,[]);
});
