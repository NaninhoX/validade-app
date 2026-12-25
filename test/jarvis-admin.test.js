'use strict';
const test = require('node:test'), assert = require('node:assert/strict'), http = require('node:http');
for (const k of ['DATABASE_URL','POSTGRES_URL','VERCEL','SESSION_SECRET','STOCKFLOW_LOJA','ADMIN_INICIAL','DEMO','DEMO_INICIAL']) delete process.env[k];
process.env.PGLITE_DIR = 'memory://';
process.env.REQUIRE_LOGIN = '1';
const A = require('../lib/auth'), { obter } = require('../lib/db'), { handler } = require('../lib/app');
let db;
const a = { nome: 'ADMIN TESTE A', pin: '481327', papel: 'admin', ativo: true };
const b = { nome: 'ADMIN TESTE B', pin: '627519', papel: 'admin', ativo: true };
test.before(async () => { db = await obter(); });
test.beforeEach(async () => db.run('TRUNCATE usuarios, sessoes_encerradas, config'));
test.after(() => db?.close());
const ativos = async () => (await db.all("SELECT nome FROM usuarios WHERE papel='admin' AND ativo=1 ORDER BY nome")).map(u => u.nome);

test('bootstrap do primeiro administrador, nome normalizado e alteração legítima de PIN', async () => {
  assert.equal(await A.salvarUsuario(db, { ...a, nome: ' admin  teste a ' }), a.nome);
  assert.deepEqual(await ativos(), [a.nome]);
  const primeiro = await A.login(db, a.nome, a.pin);
  assert.equal(primeiro.papel, 'admin');
  await A.salvarUsuario(db, { nome: ' ADMIN TESTE   A ', pin: '763821' });
  const atual = await A.login(db, a.nome, '763821');
  assert.equal(atual.versao, primeiro.versao + 1);
  assert.deepEqual(await ativos(), [a.nome]);
});

test('API recusa a remoção do último admin, inclusive valores falsy do campo ativo', async () => {
  await A.salvarUsuario(db, a);
  const srv = http.createServer((q,r) => handler(q,r));
  await new Promise((ok, erro) => srv.once('error', erro).listen(0,'127.0.0.1',ok));
  try {
    const base = 'http://127.0.0.1:' + srv.address().port + '/api/';
    const login = await fetch(base + 'login', {
      method:'POST', headers:{ 'Content-Type':'application/json', 'X-Requested-With':'validade' }, body:JSON.stringify({nome:a.nome,pin:a.pin})
    });
    assert.equal(login.status,200);
    const cookie=login.headers.get('set-cookie')?.split(';')[0];
    const editar = corpo => fetch(base + 'usuarios/' + encodeURIComponent(a.nome), {
      method:'PUT',headers:{ 'Content-Type':'application/json', 'X-Requested-With':'validade', Cookie:cookie },body:JSON.stringify(corpo)
    });
    for (const corpo of [{papel:'operador'}, {ativo:false}, {ativo:0}, {ativo:null}, {ativo:''}]) {
      const r=await editar(corpo);
      assert.equal(r.status,409, JSON.stringify(corpo));
      assert.match((await r.json()).erro, /administrador ativo/i);
      assert.deepEqual(await ativos(),[a.nome]);
    }
  } finally { await new Promise(ok=>srv.close(ok)); }
});

test('não vale contar como substituto um admin sem PIN; promover e configurar outro permite desativação', async () => {
  await A.salvarUsuario(db,a);
  await A.salvarUsuario(db,{nome:b.nome,papel:'operador',ativo:true});
  await A.salvarUsuario(db,{nome:b.nome,papel:'admin'});
  await assert.rejects(A.salvarUsuario(db,{nome:a.nome,ativo:false}),{status:409});
  await A.salvarUsuario(db,{nome:b.nome,pin:b.pin});
  await A.salvarUsuario(db,{nome:a.nome,ativo:false});
  await A.salvarUsuario(db,{nome:a.nome,ativo:false}); // reenvio não remove um admin novo
  assert.deepEqual(await ativos(),[b.nome]);
  assert.equal((await A.login(db,b.nome,b.pin)).papel,'admin');
});

test('duas desativações concorrentes não deixam a loja sem admin', async () => {
  await A.salvarUsuario(db,a); await A.salvarUsuario(db,b);
  const rs=await Promise.allSettled([
    A.salvarUsuario(db,{nome:a.nome,ativo:false}),
    A.salvarUsuario(db,{nome:b.nome,papel:'operador'}),
  ]);
  assert.equal(rs.filter(r=>r.status==='fulfilled').length,1);
  assert.equal(rs.find(r=>r.status==='rejected').reason.status,409);
  assert.equal((await ativos()).length,1);
});

test('homônimos históricos com e sem acento entram pelo nome exato, inclusive o substituto admin', async () => {
  await A.salvarUsuario(db, a);
  await A.salvarUsuario(db, { nome: 'JOSE TESTE', pin: '196482', papel: 'operador' });
  await A.salvarUsuario(db, { nome: 'HISTORICO COM ACENTO', pin: '298374', papel: 'admin' });
  // Simula duplicidade anterior a esta política; só dados fictícios e sem migração.
  await db.run('UPDATE usuarios SET nome=? WHERE nome=?', ['JOSÉ TESTE', 'HISTORICO COM ACENTO']);
  await A.salvarUsuario(db, { nome: a.nome, ativo: false });
  assert.equal((await A.login(db, ' jose   teste ', '196482')).papel, 'operador');
  assert.equal((await A.login(db, 'josé teste', '298374')).papel, 'admin');
  await assert.rejects(A.login(db,'JOSÉ TESTE','196482'),{status:401});
  assert.equal((await db.get('SELECT falhas FROM usuarios WHERE nome=?',['JOSÉ TESTE'])).falhas,1);
  assert.equal((await db.get('SELECT falhas FROM usuarios WHERE nome=?',['JOSE TESTE'])).falhas,0);
  const faltasAntes=await db.all('SELECT nome,falhas FROM usuarios ORDER BY nome');
  await assert.rejects(A.login(db, 'JÒSE TESTE', '298374'), {status:401});
  assert.deepEqual(await db.all('SELECT nome,falhas FROM usuarios ORDER BY nome'),faltasAntes);
  // O homônimo histórico ainda pode recuperar seu PIN e manter a conta ativa.
  await A.salvarUsuario(db,{nome:'JOSÉ TESTE',pin:'398472',ativo:true});
  assert.equal((await A.login(db,'JOSÉ TESTE','398472')).papel,'admin');
  assert.deepEqual(await ativos(),['JOSÉ TESTE']);
});

test('nome sem acento único continua funcionando; criar ou reativar alias ativo ambíguo recusa',async()=>{
  await A.salvarUsuario(db,{nome:'ÂNDRIO TESTE',pin:'863491',papel:'operador'});
  assert.equal((await A.login(db,'andrio teste','863491')).nome,'ÂNDRIO TESTE');
  await assert.rejects(A.salvarUsuario(db,{nome:'ANDRIO TESTE',pin:'827364',papel:'operador'}),{status:409});
  await A.salvarUsuario(db,{nome:'ANDRIO TESTE',pin:'827364',papel:'operador',ativo:false});
  await assert.rejects(A.salvarUsuario(db,{nome:'ANDRIO TESTE',ativo:true}),{status:409});
  await A.salvarUsuario(db,{nome:'ÂNDRIO TESTE',ativo:false});
  await A.salvarUsuario(db,{nome:'ANDRIO TESTE',ativo:true});
  assert.equal((await A.login(db,'ANDRIO TESTE','827364')).nome,'ANDRIO TESTE');
});

test('cadastros de homônimos ativos simultâneos deixam só um login sob a trava de equipe',async()=>{
  const rs=await Promise.allSettled([
    A.salvarUsuario(db,{nome:'JOÃO TESTE',pin:'813294'}),
    A.salvarUsuario(db,{nome:'JOAO TESTE',pin:'291843'}),
  ]);
  assert.equal(rs.filter(r=>r.status==='fulfilled').length,1);
  assert.equal(rs.find(r=>r.status==='rejected').reason.status,409);
  assert.equal((await db.get('SELECT COUNT(*) AS n FROM usuarios WHERE ativo=1')).n,1);
});
