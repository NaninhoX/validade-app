'use strict';
const S = require('./service');
const U = require('./util');
const A = require('./auth');
const { createHash } = require('node:crypto');
const chave = l => createHash('sha256').update(JSON.stringify([String(l.lote_id ?? l.id),l.ean,l.lote,l.validade,l.endereco])).digest('hex');
const fonte = 'missoes_turno_v1';
const carregar = (r,dia) => {
  const v = r && JSON.parse(r.valor);
  return v?.dia === dia ? v : { dia, atribuicoes: {} };
};
const dias = n => n+(n===1?' dia':' dias');
const porque = (l,tipo) => l.dias===undefined ? '' : tipo!=='retirar' && l.misto ? 'Lotes misturados' : tipo!=='retirar' && l.a_confirmar ? 'Validade a confirmar'
  : l.dias<0 ? 'Vencido há '+dias(-l.dias) : l.dias===0 ? 'Vence hoje' : 'Vence em '+dias(l.dias);
// eu: para o operador, a fila sai sem a tarefa de outra pessoa (nem o nome dela). Quem administra vê todas.
async function listar(db, admin, eu) {
  const dia = U.hojeISO();
  const inicio = new Date(Date.parse(dia+'T00:00:00Z')-86400000).toISOString();
  const [ativos, eventos, salvo, operadores] = await Promise.all([
    S.lotesAtivos(db),
    db.all(`SELECT e.id, e.lote_id, e.ean, e.lote, e.validade, e.endereco, e.operador, e.ts, e.delta, e.qtd_depois,
      e.tipo, e.motivo, l.qtd AS atual, p.nome FROM eventos e
      INNER JOIN lotes l ON e.lote_id=l.id AND e.lote=l.lote AND e.validade=l.validade AND e.ean=l.ean AND e.endereco=l.endereco
      LEFT JOIN produtos p ON p.ean=e.ean
      WHERE e.desfeito=0 AND e.historico=0 AND e.ts>=? AND
      ((e.tipo='BAIXA' AND e.motivo='RMA') OR (e.tipo='CONTAGEM' AND e.motivo='Validade: conferido'))
      ORDER BY e.id ASC`,[inicio]),
    db.get('SELECT valor FROM config WHERE chave=?',[fonte]), admin ? A.nomesAtivos(db) : []
  ]);
  if (admin && !A.loginObrigatorio() && !operadores.includes('LOCAL')) operadores.push('LOCAL');
  const registros = new Map();
  for (const e of eventos) {
    if (U.hojeISO(new Date(e.ts))!==dia) continue;
    const k=chave(e), r=registros.get(k) || { unidades:0 };
    if (e.tipo==='BAIXA') { r.unidades-=e.delta; r.baixa=e; } else r.conferencia=e;
    registros.set(k,r);
  }
  const pm=S.precoMediano(ativos);
  const { atribuicoes }=carregar(salvo,dia);
  const itens=[];
  function inclui(l,tipo,estado,e,unidades,risco) {
    const id=tipo+'-'+chave(l);
    itens.push({id,tipo,estado,unidades,risco,motivo:porque(l,tipo), lote_id:l.lote_id ?? l.id, endereco:l.endereco, nome:l.nome || l.ean,
      ean:l.ean,lote:l.lote,validade:l.validade,qtd:l.qtd ?? l.atual, valor:l.valor,desconto:l.desconto,
      responsavel:atribuicoes[id]?.nome || '', prova:e && {id:e.id,por:e.operador,em:e.ts} });
  }
  for (const l of ativos) {
    const r=registros.get(chave(l)) || {};
    const risco=S.exposicaoLote(l,pm);
    if (l.dias<=0 && !l.misto && !l.a_confirmar && l.lote!=='S/L') {
      inclui(l,'retirar',r.baixa?'Parcial':'Pendente',r.baixa,r.unidades || 0,risco);
    } else if (l.a_confirmar || l.misto || l.dias<=0 || l.peso>0) {
      const e=r.conferencia;
      const valido=e && e.qtd_depois===l.qtd && e.ts>=l.atualizado_em && !l.a_confirmar && !l.misto;
      inclui(l,'conferir',valido?'Concluída':'Pendente',valido?e:null,0,risco);
    }
  }
  for (const {baixa:e,unidades} of registros.values()) {
    if (e && e.atual===0 && e.qtd_depois===0 && e.validade<=dia) inclui(e,'retirar','Concluída',e,unidades,0);
  }
  const grupo=i=>i.estado==='Concluída'?2:i.tipo==='retirar'?0:1;
  itens.sort((a,b)=>grupo(a)-grupo(b)||b.risco-a.risco||String(a.validade).localeCompare(String(b.validade))||(a.id<b.id?-1:1));
  for (const item of itens) delete item.risco;
  return {dia,itens:admin || eu===undefined ? itens : itens.filter(x=>!x.responsavel || x.responsavel===eu),operadores};
}

// O topo da mesma fila, para o painel e o Coletor. Retirada vem antes de conferência; em cada grupo, o que é da pessoa vem antes do que está sem responsável.
// Tarefa de outra pessoa só aparece para quem distribui: para o operador ela não vira ordem.
async function proximas(db,admin,eu,quantas=3) {
  if (!await require('./ciclo').ligado(db,'assistente')) return {ligado:false,abertas:0,itens:[]};
  const {dia,itens}=await listar(db,admin,eu ?? ''), minha=x=>!!x.responsavel && x.responsavel===eu;
  const abertas=itens.filter(x=>x.estado!=='Concluída'), n=f=>abertas.filter(f).length;
  const ordem=admin ? abertas : [...abertas].sort((a,b)=>(a.tipo==='retirar'?0:1)-(b.tipo==='retirar'?0:1)||minha(b)-minha(a));
  return {ligado:true,dia,calculado_em:U.agoraISO(),abertas:abertas.length,retirar:n(x=>x.tipo==='retirar'),conferir:n(x=>x.tipo!=='retirar'),
    sem_responsavel:n(x=>!x.responsavel),itens:ordem.slice(0,quantas)};
}

// Cada troca preserva o estoque e exige o responsável que o gestor viu na tela.
async function atribuir(db,d,autor) {
  const {dia,itens,operadores}=await listar(db,true);
  if (d.dia!==dia || !itens.some(x=>x.id===d.id && x.estado!=='Concluída')) throw new U.HttpError(409,'Missão indisponível. Atualize a fila.');
  if (d.nome!=='' && !operadores.includes(d.nome)) throw new U.HttpError(400,'Operador indisponível.');
  return db.tx(async t=>{
    await t.run('INSERT INTO config(chave,valor) VALUES(?,?) ON CONFLICT(chave) DO NOTHING',[fonte,'{}']);
    const salvo=carregar(await t.get('SELECT valor FROM config WHERE chave=? FOR UPDATE',[fonte]),dia);
    if ((salvo.atribuicoes[d.id]?.nome || '')!==d.anterior || dia!==U.hojeISO()) throw new U.HttpError(409,'A atribuição mudou. Atualize a fila.');
    salvo.atribuicoes[d.id]={nome:d.nome,por:autor,em:U.agoraISO()};
    await t.run('UPDATE config SET valor=? WHERE chave=?',[JSON.stringify(salvo),fonte]);
    return {ok:true};
  });
}
module.exports={listar,proximas,atribuir};
