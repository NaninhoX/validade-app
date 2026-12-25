'use strict';
// V-72 Alarme de Integridade (SF-035): pede a conferência do dia ao abrir o app e mostra o que não fecha.
(() => {
  // Só o administrador é avisado, e só quando aparece um caso que este aparelho ainda não tinha visto.
  const avisar = r => {
    const chave = 'alarmeUltimo:' + S.loja;
    if (!S.admin || !(r.ultimo > lsGet(chave, 0))) return;
    lsSet(chave, r.ultimo);
    toast('O app achou algo que não fecha. Veja em Aprendizado.', 'bad', 8000);
  };

  // fetch direto, sem api(): em segundo plano, uma falha não pode marcar o app como sem conexão, mandar para o login nem mostrar erro
  async function aoAbrir() {
    const chave = 'alarmeDia', marca = `${S.loja}|${S.op}|${new Date().toLocaleDateString('en-CA')}`;
    if (lsGet(chave, '') === marca) return;
    try {
      const r = await fetch('/api/ciclo/alarme/conferir', { method: 'POST', credentials: 'same-origin', body: '{}',
        headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'validade', ...(S.loja ? { 'X-StockFlow-Loja': S.loja } : {}) } });
      if (!r.ok) return;
      const d = await r.json();
      lsSet(chave, marca);
      avisar(d);
      if (d.rodou) Aprender.carrega('alarme');       // a tela pode ter sido montada antes de a conferência terminar
    } catch { /* sem rede: tenta na próxima abertura */ }
  }
  // dashboard.js (carregado depois) marca S.identificado quando a pessoa já entrou; espera até dois minutos
  let voltas = 0;
  const espera = setInterval(() => {
    const entrou = typeof S !== 'undefined' && S.identificado;
    if (!entrou && ++voltas < 120) return;
    clearInterval(espera);
    if (entrou) aoAbrir();
  }, 1000);

  const caso = c => `<li class="alarme-caso"><b>${esc(c.titulo)}</b><span class="muted small">${esc(c.onde)}</span>
    <dl><dt>Deveria ser</dt><dd>${esc(c.esperado)}</dd><dt>Como está</dt><dd>${esc(c.ha)}</dd><dt>O que fazer</dt><dd>${esc(c.fazer)}</dd></dl>
    <span class="muted xs">Visto desde ${esc(brDataHora(c.aberto_em))}${c.vezes > 1 ? `, em ${esc(c.vezes)} dias` : ''}</span></li>`;

  Aprender.secao({
    id: 'alarme', ordem: 200, admin: true, titulo: 'O app confere a si mesmo', sub: 'Uma vez por dia ele confere saldo, avisos de validade, lista de retirada e acesso. Ele aponta e não conserta.',
    html: async () => {
      const d = await api('/api/ciclo/alarme');
      const quando = d.em ? `Conferido em ${esc(brDataHora(d.em))}.` : 'Ainda não houve conferência.';
      const estado = !d.ligado ? '<p class="muted">A conferência está desligada. Ligue em "O que está ligado".</p>'
        : d.abertos.length ? `<p><b>${d.abertos.length === 1 ? '1 coisa não fecha' : esc(d.abertos.length) + ' coisas não fecham'}.</b> <span class="muted small">${quando}</span></p><ul class="alarme-lista">${d.abertos.map(caso).join('')}</ul>`
          : `<p>${d.em ? `Tudo certo. <span class="muted">${quando}</span>` : `<span class="muted">${quando}</span>`}</p>`;
      const resolvidos = d.resolvidos.length ? `<details class="alarme-resolvidos"><summary>Já se acertaram (${d.resolvidos.length})</summary><ul>${d.resolvidos.map(c =>
        `<li class="small">${esc(c.titulo)} · ${esc(c.onde)} <span class="muted">certo desde ${esc(brDataHora(c.resolvido_em))}</span></li>`).join('')}</ul></details>` : '';
      return estado + resolvidos + (d.ligado ? '<button type="button" data-alarme-agora>Conferir agora</button>' : '');
    },
    ligar: el => el.querySelector('[data-alarme-agora]')?.addEventListener('click', async e => {
      const b = e.currentTarget;
      b.disabled = true; b.textContent = 'Conferindo…';
      try { avisar(await api('/api/ciclo/alarme/conferir', { method: 'POST', body: { agora: true } })); await Aprender.carrega('alarme'); }
      catch (x) { toast(x.message, 'bad', 5000); b.disabled = false; b.textContent = 'Conferir agora'; }
    }),
  });
})();
