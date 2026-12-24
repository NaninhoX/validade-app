'use strict';
// V-75 Gêmeo da Loja (SF-035): "E se a ronda mudasse?" — só consulta.
(() => {
  const campo = (id, rotulo, valor) => `<label class="gem-campo">${rotulo}<input id="${id}" type="number" inputmode="numeric" min="5" max="60" step="1" required value="${valor}"></label>`;
  const resultado = r => `
    <p class="gem-frase">${esc(r.frase)}</p>
    ${r.dias_sem_historico ? `<p class="muted small">${esc(r.dias_sem_historico)} dia(s) do período ficaram de fora por falta de histórico.</p>` : ''}
    <p class="small"><b>${esc(r.aviso)}</b></p>
    <h3 class="gem-h">O que não dá para saber</h3>
    <ul class="gem-limites small muted">${r.limites.map(l => `<li>${esc(l)}</li>`).join('')}</ul>`;

  Aprender.secao({
    id: 'gemeo', ordem: 400, admin: true, titulo: 'E se a ronda mudasse?',
    sub: 'Testa outra quantidade de endereços sobre o que já aconteceu. Não muda a ronda.',
    html: async () => `<form class="gem-form">
        ${campo('gem-n', 'Endereços hoje', 10)}${campo('gem-com', 'E se fossem', 20)}
        <label class="gem-campo">Período<select id="gem-dias">${[7, 30, 60, 90].map(d => `<option value="${d}"${d === 30 ? ' selected' : ''}>${d} dias</option>`).join('')}</select></label>
        <button type="submit">Comparar</button>
      </form>
      <div class="gem-saida" aria-live="polite"><p class="muted">Escolha as duas quantidades e toque em Comparar.</p></div>`,
    ligar: el => el.querySelector('.gem-form').addEventListener('submit', async ev => {
      ev.preventDefault();
      const saida = el.querySelector('.gem-saida'), botao = el.querySelector('button[type=submit]');
      const v = id => encodeURIComponent(el.querySelector(id).value.trim());
      botao.disabled = true;
      saida.innerHTML = '<p class="muted">Carregando…</p>';
      try { saida.innerHTML = resultado(await api(`/api/ciclo/gemeo?n=${v('#gem-n')}&com=${v('#gem-com')}&dias=${v('#gem-dias')}`)); }
      catch (e) { saida.innerHTML = `<p class="gem-erro" role="alert">${esc(e.status ? e.message : 'Sem conexão para comparar. Tente de novo.')}</p>`; }
      finally { botao.disabled = false; }
    }),
  });
})();
