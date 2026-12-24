'use strict';
// V-68 Placar da Ronda (SF-035): a ronda está acertando? Diz a piora com a mesma clareza da melhora.
(() => {
  // [dias, opção, frase da comparação]
  const PERIODOS = [[28, '4 semanas', 'Últimas 4 semanas contra as 4 anteriores.'], [91, '3 meses', 'Últimos 3 meses contra os 3 anteriores.'], [365, '1 ano', 'Último ano contra o anterior.']];
  const data = iso => String(iso).split('-').reverse().join('/');
  const contra = n => PERIODOS.find(p => p[0] === n)?.[2] || `Últimos ${n} dias contra os ${n} anteriores.`;
  const plural = (q, um, varios) => `${int(q)} ${q === 1 ? um : varios}`;
  const em100 = l => Math.round(l.descobriu / l.visitas * 100);

  // "6", "menos de 1", "nenhum": arredondar não pode virar "todos" nem "nenhum" sem ser
  function de10(q, total) {
    if (!q) return 'nenhum';
    if (q === total) return '10';
    const k = Math.round(q / total * 10);
    return k === 0 ? 'menos de 1' : k === 10 ? 'mais de 9' : String(k);
  }
  const umSo = t => t === '1' || t === 'menos de 1' || t === 'nenhum';

  function principal(d) {
    const t = d.total;
    if (t.faltam) {
      return `<p class="placar-frase">Ainda não dá para dizer.</p>
        <p>${t.visitas ? `${plural(t.visitas, 'endereço indicado e visitado', 'endereços indicados e visitados')}. ` : ''}${t.faltam === 1 ? 'Falta 1 visita' : `Faltam ${int(t.faltam)} visitas`} para chegar a ${d.minimo} neste período.</p>`;
    }
    const n = de10(t.descobriu, t.visitas);
    return `<p class="placar-frase">De cada 10 endereços que o app indicou, ${n} ${umSo(n) ? 'tinha' : 'tinham'} algo que só a visita descobriu.</p>
      <p class="muted small">${int(t.descobriu)} de ${int(t.visitas)} visitas.</p>
      <p>À parte: em ${int(t.so_sabido)} só havia o que o app já mostrava (vencido na lista ou item para etiquetar). Isso não conta como acerto. Em ${int(t.nada)} não havia nada.</p>`;
  }

  function evolucao(d) {
    const { antes, leitura, faltam_rondas: r } = d.evolucao, agora = d.total;
    if (leitura === 'sem_base') {
      const falta = (x, y) => [x && `${int(x)} no período de agora`, y && `${int(y)} no período anterior`].filter(Boolean).join(' e ');
      const partes = [[falta(agora.faltam, antes.faltam), 'visitas'], [falta(r.agora, r.antes), 'rondas com visita']]
        .filter(([t]) => t).map(([t, o]) => ` Faltam ${o}: ${t}.`).join('');
      return `<p class="muted">Ainda não dá para comparar com o período anterior.${partes}</p>`;
    }
    const a = em100(antes), b = em100(agora);
    const texto = leitura === 'maior' ? `Melhorou: de ${a} para ${b} em cada 100 visitas.`
      : leitura === 'menor' ? `Piorou: de ${a} para ${b} em cada 100 visitas.`
        : a === b ? `Ficou igual: ${b} em cada 100 visitas.`
          : `${b > a ? 'Subiu' : 'Caiu'} de ${a} para ${b} em cada 100 visitas, mas pode ser acaso. Não dá para dizer que ${b > a ? 'melhorou' : 'piorou'}.`;
    const barra = (rotulo, v, classe) => `<div class="placar-linha"><span>${rotulo}</span><span class="placar-trilho"><span class="${classe}" style="width:${v}%"></span></span><b>${v}</b></div>`;
    return `<p class="placar-forte">${texto}</p>
      <div class="placar-barras" role="img" aria-label="Em cada 100 visitas com algo descoberto: ${a} no período anterior e ${b} agora.">${barra('Antes', a, 'placar-antes')}${barra('Agora', b, 'placar-agora')}</div>
      <p class="muted small">${esc(contra(d.dias))}</p>`;
  }

  function comparacao(d) {
    const { regra, sorteio, leitura } = d.comparacao;
    let corpo;
    if (leitura === 'sem_base') {
      const falta = l => (l.faltam ? `${int(l.visitas)} de ${d.minimo}, ${l.faltam === 1 ? 'falta 1' : `faltam ${int(l.faltam)}`}` : `${int(l.visitas)}, já basta`);
      corpo = `<p>Ainda não dá para dizer.</p>
        <ul class="placar-lista"><li>Endereços sorteados visitados: ${falta(sorteio)}.</li><li>Endereços da regra visitados nas mesmas rondas: ${falta(regra)}.</li>${d.comparacao.faltam_rondas.sorteio ? `<li>Rondas com sorteado visitado: faltam ${int(d.comparacao.faltam_rondas.sorteio)}.</li>` : ''}</ul>
        <p class="muted small">São poucos sorteados por ronda. Um período maior junta mais.${sorteio.visitas ? '' : ' Sem o “Endereço surpresa na ronda” ligado, não há sorteados.'}</p>`;
    } else {
      const r = em100(regra), s = em100(sorteio);
      const texto = leitura === 'maior' ? 'A regra achou mais que o sorteio.'
        : leitura === 'menor' ? 'O sorteio achou mais que a regra. A regra está escolhendo pior que a sorte.'
          : 'A diferença pode ser acaso. Não dá para dizer que a regra escolhe melhor que o sorteio.';
      corpo = `<p class="placar-forte">${texto}</p>
        <ul class="placar-lista"><li>Escolhidos pela regra: ${r} em cada 100 (${int(regra.visitas)} visitas).</li><li>Sorteados: ${s} em cada 100 (${int(sorteio.visitas)} visitas).</li></ul>
        <p class="muted small">A comparação não é perfeita. O sorteio tira da regra o endereço de menor nota, o que a favorece um pouco. Endereço com vencido ou que vence em até 30 dias nunca sai.</p>`;
    }
    return `<h3 class="placar-h">A regra escolhe melhor que o sorteio?</h3>${corpo}`;
  }

  function corpo(d) {
    if (!d.disponivel) return '<p class="muted">O registro das rondas ainda não está disponível. Sem ele não há placar.</p>';
    const aviso = d.registrando ? '' : '<p class="placar-aviso">O registro das previsões está desligado. Ronda nova não entra no placar.</p>';
    const { regra: fr, sorteio: fs } = d.sem_visita;
    const nada = !d.total.visitas && !d.evolucao.antes.visitas && !d.comparacao.sorteio.visitas && !fr && !fs;
    if (nada) return `${aviso}<p class="muted">Nenhuma visita registrada neste período. Gere a ronda no Coletor e confira os endereços.${d.janela ? ` Ela entra aqui ${d.janela} dias depois.` : ''}</p>`;
    const marcos = d.marcos.map(m => `<p class="placar-marco">A regra da ronda mudou em ${esc(data(m.dia))}${m.dia >= d.de ? '. Os números deste período juntam antes e depois.' : ', no período anterior.'}</p>`).join('');
    return `${aviso}${principal(d)}
      <p class="muted small">${fr || fs ? `Sem visita, fora da conta: ${plural(fr, 'endereço da regra', 'endereços da regra')} e ${plural(fs, 'sorteado', 'sorteados')}. ` : ''}${d.janela ? `Rondas dos últimos ${d.janela} dias entram depois de fechadas.` : ''}</p>
      ${marcos}
      <h3 class="placar-h">Está melhorando?</h3>${evolucao(d)}
      ${comparacao(d)}`;
  }

  const erro = e => `<p class="muted">${esc(e.status ? e.message : 'Sem conexão para carregar.')}</p><button type="button" class="sm" data-placar-tentar>Tentar de novo</button>`;

  Aprender.secao({
    id: 'placar', ordem: 120, admin: true, titulo: 'A ronda está acertando?', sub: 'Mede a escolha dos endereços, nunca uma pessoa.',
    html: async () => {
      const d = await api('/api/ciclo/placar');
      return `<label class="placar-periodo">Período <select>${PERIODOS.map(([v, t]) => `<option value="${v}">${t}</option>`).join('')}</select></label>
        <div class="placar-corpo" aria-live="polite">${corpo(d)}</div>`;
    },
    ligar: el => {
      const sel = el.querySelector('select'), alvo = el.querySelector('.placar-corpo');
      let vez = 0;
      const carrega = async () => {
        const esta = ++vez;
        alvo.innerHTML = '<p class="muted">Carregando…</p>';
        try {
          const d = await api('/api/ciclo/placar?dias=' + encodeURIComponent(sel.value));
          if (esta === vez) alvo.innerHTML = corpo(d);          // a pessoa pode já ter pedido outro período
        } catch (e) {
          if (esta !== vez) return;
          alvo.innerHTML = erro(e);
          alvo.querySelector('[data-placar-tentar]').addEventListener('click', carrega);
        }
      };
      sel.addEventListener('change', carrega);
    },
  });
})();
