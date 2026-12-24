const test = require('node:test');
const assert = require('node:assert/strict');
const demo = require('../lib/demo-local');
test('demonstração recusa persistência, banco externo e rede antes de abrir o banco',()=>{
  for(const env of [{DATABASE_URL:'x'},{POSTGRES_URL:'x'},{HOST:'0.0.0.0'},{VERCEL:'1'},{PGLITE_DIR:'loja'},{DEMO_INICIAL:'1'}])
    assert.throws(()=>demo.preparar(env,['--demo']),/cancelada/);
  assert.throws(()=>demo.preparar({},['--demo','--lan']),/cancelada/);
  const env={ADMIN_INICIAL:'x',ANTHROPIC_API_KEY:'x'};
  assert.deepEqual(demo.preparar(env,['--demo']),{demo:true,host:'127.0.0.1',port:0});
  assert.deepEqual(env,{DEMO:'1',PGLITE_DIR:'memory://'});
  const rede={HOST:'0.0.0.0'};demo.preparar(rede,[]);assert.equal(rede.REQUIRE_LOGIN,'1');
});
test('página de demonstração sinaliza dados temporários',()=>{
  const s=demo.pagina(require.resolve('../public/index.html'));
  assert.match(s,/data-demo/);assert.match(s,/dados fictícios/);assert.doesNotMatch(s,/AP52/);
});
test('API confere a sessão ao reenviar e bloqueia importação na demonstração',async t=>{
  for(const k of ['DATABASE_URL','POSTGRES_URL','ADMIN_INICIAL','VERCEL','DEMO_INICIAL'])delete process.env[k];
  process.env.PGLITE_DIR='memory://';process.env.REQUIRE_LOGIN='1';
  const db=await require('../lib/db').obter();
  const auth=require('../lib/auth');
  await auth.salvarUsuario(db,{nome:'ANA',papel:'admin',pin:'239418',ativo:true});
  const {handler}=require('../lib/app');
  const server=require('node:http').createServer((req,res)=>handler(req,res,{demo:true}));
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  t.after(()=>server.close());
  async function envia(path,extra={}){
    const r=await fetch('http://127.0.0.1:'+server.address().port+path,{method:'POST',headers:{Cookie:auth.cookieSessao('ANA',false).split(';')[0],'X-Requested-With':'validade',...extra},body:JSON.stringify({operador:'BIA',conferir_operador:true})});
    const b=await r.json();assert.equal(r.status,403,JSON.stringify(b));return b.erro;
  }
  assert.match(await envia('/api/leituras'),/outro operador/);
  assert.match(await envia('/api/conferencias',{'X-Operador-Fila':'BIA'}),/outro operador/);
  for(const p of ['/api/import','/api/folha/ler'])assert.match(await envia(p),/demonstração/);
});
