const test = require('node:test');
const assert = require('node:assert/strict');
const A = require('../lib/auth'), {verificar}=require('../lib/loja');
test('duas instâncias recusam sessão alheia, fila de outra origem e troca de banco',async t=>{
  for(const k of ['DATABASE_URL','POSTGRES_URL','VERCEL','ADMIN_INICIAL','DEMO_INICIAL']) delete process.env[k];
  process.env.PGLITE_DIR='memory://';
  const DB=require('../lib/db'), a=await DB.obter(), b=await DB.open({dir:'memory://'});
  t.after(async()=>{await a.close();await b.close()});
  for(const [db,id] of [[a,'loja-a'],[b,'loja-b']]){
    await verificar(db,id);
    await A.salvarUsuario(db,{nome:'ANA',pin:'537842',papel:'operador',ativo:true});
    await require('../lib/service').upsertProduto(db,{ean:'7891000000017',nome:id,preco:10});
  }
  await assert.rejects(verificar(a,'loja-b'),/corresponde/);
  await assert.rejects(verificar(b,''),/corresponde/);
  const cookie=id=>{process.env.STOCKFLOW_LOJA=id;return A.cookieSessao('ANA',false).split(';')[0]};
  const cb=cookie('loja-b'),ca=cookie('loja-a');
  assert.equal(await A.usuarioDaRequisicao(a,{headers:{cookie:cb}}),null);
  process.env.STOCKFLOW_LOJA='loja-b';
  assert.equal(await A.usuarioDaRequisicao(b,{headers:{cookie:ca}}),null);
  process.env.STOCKFLOW_LOJA='loja-a';
  const {handler}=require('../lib/app');
  const server=require('node:http').createServer((req,res)=>handler(req,res));
  await new Promise(r=>server.listen(0,'127.0.0.1',r));t.after(()=>server.close());
  const url='http://127.0.0.1:'+server.address().port+'/api/';
  const post=(loja,path)=>fetch(url+path,{method:'POST',headers:{Cookie:ca,'X-Requested-With':'validade','X-StockFlow-Loja':loja},body:'{}'});
  assert.equal((await fetch(url+'export.xlsx',{headers:{Cookie:cb}})).status,401);
  assert.equal((await fetch(url+'eu',{headers:{Cookie:ca}}).then(r=>r.json())).loja,'loja-a');
  assert.equal((await fetch(url+'planograma',{headers:{Cookie:ca}}).then(r=>r.json())).plano_suspenso,true);
  for (const acao of ['aplicar','estornar']) assert.equal((await post('loja-a','planograma/1/'+acao)).status,503);
  assert.equal((await post('loja-a','planograma/1/publicar')).status,403);
  assert.equal((await post('loja-a','missoes')).status,403);
  assert.equal((await post('loja-a','desfazer')).status,403);
  assert.equal((await fetch(url+'export.xlsx',{headers:{Cookie:ca}})).status,403);
  await A.salvarUsuario(a,{nome:'BIA',pin:'542698',papel:'admin',ativo:true});
  assert.equal((await fetch(url+'export.xlsx',{headers:{Cookie:A.cookieSessao('BIA',false).split(';')[0]}})).status,200);
  for(const id of ['loja-b','']) assert.equal((await post(id,'leituras')).status,403);
  assert.equal((await a.all('SELECT * FROM eventos')).length,0);
});