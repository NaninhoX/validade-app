'use strict';
// Leitura do ciclo dentro de uma tela ou da ronda: se ela falhar, vale o padrão e a loja segue trabalhando.
// Pode estar dentro de uma transação. No PostgreSQL, uma consulta que falha derruba a transação inteira: por isso o ponto de retorno.
module.exports = async function protegido(db, nome, padrao, ler) {
  let ponto = false;
  try { await db.run('SAVEPOINT ciclo_ler'); ponto = true; } catch { /* fora de transação */ }
  try { return await ler(); } catch (e) {
    console.error(nome + ':', e.message);
    if (ponto) await db.run('ROLLBACK TO SAVEPOINT ciclo_ler').catch(() => {});
    return padrao;
  } finally {
    if (ponto) await db.run('RELEASE SAVEPOINT ciclo_ler').catch(() => {});
  }
};
