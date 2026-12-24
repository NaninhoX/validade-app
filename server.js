'use strict';
const http = require('node:http');
const os = require('node:os');
const local = require('./lib/demo-local');

async function iniciar() {
  const { demo, host, port } = local.preparar(process.env, process.argv);
  const { handler } = require('./lib/app');
  const { loginObrigatorio } = require('./lib/auth');
  if (demo) {
    const r = await local.iniciar(await require('./lib/db').obter());
    console.log(`Demonstração: ${r.produtos} produtos e ${r.lotes} lotes fictícios. Nada é salvo no estoque real.`);
  }
  const server = http.createServer((req, res) => {
    if (demo && req.headers.host !== '127.0.0.1:' + server.address().port) {
      res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
      return res.end(JSON.stringify({ erro: 'Operação indisponível na demonstração.' }));
    }
    return handler(req, res, { estaticos: true, demo });
  });
  server.on('error', erro => { console.error('Falha ao abrir o servidor:', erro.code); process.exitCode = 1; });
  server.listen(port, host, () => {
    const porta = server.address().port;
    const base = 'http://' + (demo ? '127.0.0.1' : 'localhost') + ':' + porta;
    console.log('Controle de Validade rodando');
    console.log('  Dashboard: ' + base + '/');
    console.log('  Coletor:   ' + base + '/coletor');
    console.log('  Login:     ' + (loginObrigatorio() ? 'obrigatório (crie usuários com: npm run usuario -- NOME PIN admin)' : 'desligado (só neste computador)'));
    if (demo && process.argv.includes('--abrir') && process.platform === 'win32') {
      require('node:child_process').spawn('explorer.exe', [base + '/'], { stdio: 'ignore' }).on('error', () => console.log('Abra o endereço acima.'));
    }
    if (host === '0.0.0.0') {
      for (const lista of Object.values(os.networkInterfaces()))
        for (const i of lista || []) if (i.family === 'IPv4' && !i.internal) console.log(`  Na rede:   http://${i.address}:${porta}/coletor`);
    }
  });
}
iniciar().catch(e => { console.error('Inicialização interrompida:', e.message); process.exitCode = 1; });
