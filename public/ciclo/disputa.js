'use strict';
// V-67 Regra Desafiante (SF-035): testar uma mudança na conta da ronda. Nada troca sem o administrador aprovar.
(() => {
  const data = iso => String(iso).slice(0, 10).split('-').reverse().join('/');
  const NOME = { atual: 'Regra de hoje', testada: 'Regra nova' };
  const DESFECHO = { venceu: 'A regra nova achou mais.', pior: 'A regra nova achou menos. Fica a de hoje.',
    igual: 'Não melhorou nestes dados. Fica a regra de hoje.', sem_resposta: 'O prazo chegou sem rondas suficientes. Ainda não dá para dizer.',
    interrompida: 'Encerrado antes da hora. Sem resultado.' };
  const de10 = x => (x.visitas ? String(Math.round(x.achados / x.visitas * 100) / 10).replace('.', ',') : '0');

  const numeros = r => (r && r.atual.visitas + r.testada.visitas ? `<div class="dis-lados">${['atual', 'testada'].map(k => `<div class="dis-lado"><b>${NOME[k]}</b>
      <span>${int(r[k].achados)} achados em ${int(r[k].visitas)} endereços</span>
      <span class="muted small">Cerca de ${de10(r[k])} em cada 10 · ${int(r[k].rondas)} rondas</span></div>`).join('')}</div>` : '');

  function andamento(a) {
    const lado = k => {
      const x = a.lados[k], falta = [x.faltam.visitas ? `${int(x.faltam.visitas)} endereços` : '', x.faltam.rondas ? `${int(x.faltam.rondas)} rondas` : ''].filter(Boolean).join(' e ');
      return `<div class="dis-lado"><b>${NOME[k]}</b><span>${int(x.visitas)} de ${int(a.minimo)} endereços</span>
        <span>${int(x.rondas)} de ${int(a.rondas_minimas)} rondas</span><span class="muted small">${falta ? `Faltam ${falta}` : 'Completo'}</span></div>`;
    };
    return `<p><b>${esc(a.frase)}</b></p>
      <p class="muted small">Cada ronda usa uma das duas regras, por sorteio. Começou em ${data(a.criada_em)} e vai no máximo até ${data(a.prazo)}.</p>
      <div class="dis-lados">${lado('atual')}${lado('testada')}</div>
      <p class="dis-veredito">${a.na_hora ? 'Já dá para ver o resultado.' : 'O resultado só aparece no fim, para ninguém decidir no meio do caminho.'}</p>
      <details class="dis-mais"><summary>Como se decide</summary><p class="small">${esc(a.criterio)}</p></details>
      <button type="button" data-encerrar="${esc(a.id)}">${a.na_hora ? 'Ver o resultado' : 'Parar o teste sem resultado'}</button>`;
  }

  const pendente = p => `<p><b>${esc(p.frase)}</b></p><p>${DESFECHO.venceu}</p>${numeros(p.resultado)}
    ${p.vale ? '<p class="muted small">A ronda só muda se você aprovar.</p>' : '<p class="muted small">A regra da ronda mudou depois deste teste. Não dá mais para aprovar.</p>'}
    <div class="dis-acoes">${p.vale ? `<button type="button" data-responder="1" data-id="${esc(p.id)}">Aprovar a regra nova</button>` : ''}
      <button type="button" data-responder="0" data-id="${esc(p.id)}">Recusar</button></div>`;

  function inicio(d) {
    if (!d.ligado) return '<p class="muted">Desligado. Para usar, ligue “Testar uma regra nova de ronda” em “O que está ligado”, no fim desta página, e abra a tela de novo.</p>';
    if (!d.diario_ligado) return '<p class="muted">Ligue “Registrar as previsões da ronda” em “O que está ligado”. Sem o registro não há como comparar.</p>';
    if (!d.portao.pronto) return `<p><b>Ainda não dá para testar.</b></p><p class="muted">${esc(d.portao.motivo)}</p>`;
    return `<p>O app sugere uma mudança só, e você decide se quer testar.</p>
      <button type="button" data-propor>Ver sugestão</button><div class="dis-sugestao" aria-live="polite"></div>`;
  }

  const anteriores = lista => (lista.length ? `<h3>Testes encerrados</h3><ul class="dis-lista">${lista.map(a => `<li><b>${esc(a.frase)}</b>
    <span class="small">${data(a.encerrada_em)} · ${esc(DESFECHO[a.desfecho] || '')}${a.decisao ? ` Você ${a.decisao === 'aprovada' ? 'aprovou' : 'recusou'}.` : ''}</span>
    ${a.desfecho === 'interrompida' ? '' : numeros(a.resultado)}</li>`).join('')}</ul>` : '');

  const versoes = d => `<details class="dis-mais"><summary>Regras que a ronda já usou</summary><ul class="dis-lista">${d.versoes.map(v => `<li>
    <b>Regra ${int(v.versao)}${v.versao === d.versao ? ' (em uso)' : ''}</b>
    <span class="small">${esc(v.motivo)}${v.criada_em ? ` · ${data(v.criada_em)}` : ''}</span>
    ${v.versao === d.versao ? '' : `<button type="button" class="sm" data-voltar="${int(v.versao)}">Voltar para esta</button>`}</li>`).join('')}</ul></details>`;

  const recarrega = () => Aprender.carrega('disputa');
  async function envia(botao, rota, body, aviso) {
    botao.disabled = true;
    try {
      await api('/api/ciclo/disputa/' + rota, { method: 'POST', body });
      if (aviso) toast(aviso, 'ok');
      await recarrega();
    } catch (e) { toast(e.message, 'bad', 5000); botao.disabled = false; }
  }

  async function sugere(botao, alvo) {
    botao.disabled = true;
    alvo.innerHTML = '<p class="muted">Carregando…</p>';
    try {
      const r = await api('/api/ciclo/disputa/propor', { method: 'POST', body: {} });
      if (!r.proposta) { alvo.innerHTML = `<p class="muted">${esc(r.falta)}</p>`; return; }
      const p = r.proposta, pedido = uuid();
      alvo.innerHTML = `<p><b>${esc(p.frase)}</b></p>
        <p class="muted small">Contra a regra de hoje. Metade das rondas, por sorteio, usa a regra nova. Endereço com vencido continua entrando.</p>
        <button type="button" data-comecar>Começar o teste</button>`;
      alvo.querySelector('[data-comecar]').addEventListener('click', ev => {
        if (!confirm(`Começar o teste? ${p.frase} Depois não dá para mudar o teste, só parar.`)) return;
        envia(ev.target, 'abrir', { client_id: pedido, campo: p.campo, valor: p.para, origem: p.origem }, 'Teste começado');
      });
    } catch (e) {
      alvo.innerHTML = `<p class="muted">${esc(e.status ? e.message : 'Sem conexão para carregar.')}</p>`;
    } finally { botao.disabled = false; }
  }

  let dados = null;
  Aprender.secao({
    id: 'disputa', ordem: 500, admin: true, titulo: 'Testar uma regra nova na ronda', sub: 'Uma mudança por vez, contra a regra de hoje. Nada troca sem a sua aprovação.',
    html: async () => {
      const d = dados = await api('/api/ciclo/disputa');
      const topo = d.aberta ? (d.ligado && d.diario_ligado ? '' : '<p class="muted"><b>Teste pausado:</b> as rondas estão usando só a regra de hoje.</p>') + andamento(d.aberta)
        : d.pendente && d.pendente.vale ? pendente(d.pendente) : (d.pendente ? pendente(d.pendente) : '') + inicio(d);
      const passado = d.anteriores.length ? anteriores(d.anteriores) : '<p class="muted small">Nenhum teste encerrado ainda.</p>';
      return topo + passado + versoes(d);
    },
    ligar: el => {
      el.querySelector('[data-propor]')?.addEventListener('click', ev => sugere(ev.target, el.querySelector('.dis-sugestao')));
      el.querySelector('[data-encerrar]')?.addEventListener('click', ev => {
        if (!confirm(dados.aberta.na_hora ? 'Encerrar o teste e ver o resultado?' : 'Parar agora? O teste termina sem resultado e não dá para reabrir.')) return;
        envia(ev.target, 'encerrar', { id: ev.target.dataset.encerrar }, 'Teste encerrado');
      });
      el.querySelectorAll('[data-responder]').forEach(b => b.addEventListener('click', () => {
        const sim = b.dataset.responder === '1';
        if (!confirm(sim ? 'Trocar a regra da ronda? Dá para voltar depois.' : 'Recusar a regra nova?')) return;
        envia(b, 'aprovar', { id: b.dataset.id, aprovar: sim }, sim ? 'Regra trocada' : 'Fica a regra de hoje');
      }));
      el.querySelectorAll('[data-voltar]').forEach(b => b.addEventListener('click', () => {
        if (!confirm(`Voltar para a regra ${b.dataset.voltar}?`)) return;
        envia(b, 'voltar', { versao: +b.dataset.voltar }, 'Regra trocada');
      }));
    },
  });
})();
