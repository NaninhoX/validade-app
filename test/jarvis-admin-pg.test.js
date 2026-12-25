'use strict';
// Concorrência real em banco descartável só para esta prova (não compartilha PG_TESTE_URL).
const test = require('node:test'), assert = require('node:assert/strict');
const url = process.env.PG_ADMIN_TESTE_URL;
for (const k of ['DATABASE_URL','POSTGRES_URL','VERCEL','SESSION_SECRET','STOCKFLOW_LOJA','ADMIN_INICIAL','DEMO','DEMO_INICIAL']) delete process.env[k];
if (url) {
  const u = new URL(url);
  if (u.protocol !== 'postgres:' || u.hostname !== '127.0.0.1' || !u.port || u.pathname !== '/jarvis_admin_teste' || u.search || u.hash)
    throw new Error('PG_ADMIN_TESTE_URL precisa apontar para 127.0.0.1 com porta explícita e banco jarvis_admin_teste');
}
const A = require('../lib/auth'), { open } = require('../lib/db');
const caso = (nome, fn) => test(nome,{skip:url?false:'defina PG_ADMIN_TESTE_URL'},fn);
const p = { nome:'ADMIN TESTE A', pin:'481327', papel:'admin', ativo:true };
const q = { nome:'ADMIN TESTE B', pin:'627519', papel:'admin', ativo:true };
let a,b;
if (url) {
  test.before(async () => {
    a=await open({url}); b=await open({url});
    const pa=await a.get('SELECT pg_backend_pid() AS pid, current_database() AS db');
    const pb=await b.get('SELECT pg_backend_pid() AS pid, current_database() AS db');
    assert.notEqual(pa.pid,pb.pid);
    assert.equal(pa.db,'jarvis_admin_teste'); assert.equal(pb.db,pa.db);
    console.log('# sessões PostgreSQL independentes ' + pa.pid + ' / ' + pb.pid);
  });
  test.beforeEach(async()=>a.run('TRUNCATE usuarios,sessoes_encerradas'));
  test.after(async()=>{await a?.close(); await b?.close();});
}
const admins=()=>a.all("SELECT nome FROM usuarios WHERE papel='admin' AND ativo=1 AND pin_hash IS NOT NULL AND salt IS NOT NULL ORDER BY nome");
caso('PG real: dois admins retirados concorrentemente nunca deixam zero utilizáveis',async()=>{
  const vencedores=new Set();
  for(let i=0;i<12;i++){
    await a.run('TRUNCATE usuarios,sessoes_encerradas');
    await A.salvarUsuario(a,p); await A.salvarUsuario(a,q);
    const x=()=>A.salvarUsuario(a,{nome:p.nome,ativo:i%3?false:0});
    const y=()=>A.salvarUsuario(b,{nome:q.nome,papel:'operador'});
    const pausa=ms=>new Promise(ok=>setTimeout(ok,ms));
    const rs=await Promise.allSettled(i%2?[pausa(12).then(x),y()]:[x(),pausa(12).then(y)]);
    assert.equal(rs.filter(r=>r.status==='fulfilled').length,1);
    assert.equal(rs.find(r=>r.status==='rejected').reason.status,409);
    const rows=await admins(); assert.equal(rows.length,1);
    vencedores.add(rows[0].nome);
    const ativo=rows[0].nome===p.nome?p:q;
    assert.equal((await A.login(b,ativo.nome,ativo.pin)).papel,'admin');
  }
  assert.equal(vencedores.size,2);
});
caso('PG real: bootstrap concorrente do mesmo admin preserva uma conta ativa',async()=>{
  const rs=await Promise.all([A.salvarUsuario(a,p),A.salvarUsuario(b,p)]);
  assert.deepEqual(rs,[p.nome,p.nome]);
  assert.deepEqual(await admins(),[{nome:p.nome}]);
  assert.equal((await A.login(a,p.nome,p.pin)).papel,'admin');
});

caso('PG real: dois novos homônimos ativos simultâneos não criam login ambíguo',async()=>{
  const rs=await Promise.allSettled([
    A.salvarUsuario(a,{nome:'JOÃO TESTE',pin:'813294'}),
    A.salvarUsuario(b,{nome:'JOAO TESTE',pin:'291843'}),
  ]);
  assert.equal(rs.filter(r=>r.status==='fulfilled').length,1);
  assert.equal(rs.find(r=>r.status==='rejected').reason.status,409);
  assert.equal((await a.get('SELECT COUNT(*) AS n FROM usuarios WHERE ativo=1')).n,1);
});
