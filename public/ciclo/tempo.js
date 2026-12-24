'use strict';
// V-77 Ronda do Meu Tempo (SF-035): "Quanto tempo você tem?" na tela da ronda e, para o administrador, o tempo típico da loja.
// RondaTempo.montar(el, { aoEscolher(n), setores: () => ['1-A'] }) → { refazer() }. Calado se não houver o que dizer.
// aoEscolher(null) = o tempo pedido agora não deu uma quantidade: quem chamou volta à escolha de sempre.
const RondaTempo = (() => {
  const OPCOES = [10, 15, 20, 30];
  const pede = q => api('/api/ciclo/tempo/cabe' + q, { tentativas: 0, semRedirect: true });
  const faixa = r => (r.de === r.ate ? `uns ${r.ate} min` : `de ${r.de} a ${r.ate} min`);

  function frase(r) {
    if (r.nada) return 'Nada para conferir agora.';
    if (!r.cabe) {
      const m = r.minimo;
      return `Nem ${m.enderecos === 1 ? '1 endereço cabe' : m.enderecos + ' endereços cabem'} em ${r.pedido} min. Em 8 de cada 10 vezes leva ${faixa(m)}.`;
    }
    return `${r.enderecos === 1 ? 'Cabe 1 endereço' : `Cabem uns ${r.enderecos} endereços`}. Em 8 de cada 10 vezes leva ${faixa(r)}, sem contar paradas.`;
  }

  function montar(el, { aoEscolher, setores } = {}) {
    let vez = 0, minutos = null;
    if (!el) return { refazer: () => {} };
    el.innerHTML = '';

    async function escolhe(m) {
      const minha = ++vez;
      minutos = m;
      el.querySelectorAll('[data-min]').forEach(b => b.setAttribute('aria-pressed', +b.dataset.min === m));
      const saida = el.querySelector('.tmp-saida');
      try {
        const so = (typeof setores === 'function' ? setores() : setores) || [];
        const r = await pede(`?minutos=${m}` + (so.length ? '&setores=' + encodeURIComponent(so.join(',')) : ''));
        if (minha !== vez) return;                        // a pessoa já escolheu outro tempo
        if (!r.ligado || !r.sabe) { el.innerHTML = ''; aoEscolher?.(null); return; }
        saida.textContent = frase(r);
        aoEscolher?.(r.cabe ? r.n : null);
      } catch { if (minha === vez) { saida.textContent = ''; aoEscolher?.(null); } }
    }

    function desenha() {
      el.innerHTML = `<div class="tmp"><div class="f" id="tmpTitulo">Quanto tempo você tem?</div>
        <div class="tmp-opcoes" role="group" aria-labelledby="tmpTitulo">${OPCOES.map(m => `<button type="button" class="chip" data-min="${m}" aria-pressed="false">${m} min</button>`).join('')}
        <input type="text" inputmode="numeric" maxlength="3" autocomplete="off" class="tmp-outro" aria-label="Outro tempo, em minutos" placeholder="Outro (min)"></div>
        <p class="tmp-saida small" role="status"></p></div>`;
      const caixa = el.firstElementChild, outro = el.querySelector('.tmp-outro');
      // o toque não leva o foco para o botão: o Enter do leitor de código de barras não repete a escolha
      caixa.addEventListener('mousedown', e => { if (e.target.closest('[data-min]')) e.preventDefault(); });
      caixa.addEventListener('click', e => {
        const b = e.target.closest('[data-min]');
        if (!b) return;
        e.stopPropagation();
        outro.value = '';
        escolhe(+b.dataset.min);
      });
      const digitado = () => {
        const t = outro.value.trim(), m = +t;
        if (!t) return;
        if (/^\d{1,3}$/.test(t) && m >= 1 && m <= 480) return escolhe(m);
        vez++; outro.value = '';
        el.querySelector('.tmp-saida').textContent = 'Digite de 1 a 480 minutos.';
      };
      outro.addEventListener('change', digitado);
      outro.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); outro.blur(); } });
    }

    const pronto = typeof navigator !== 'undefined' && navigator.onLine === false ? Promise.resolve()
      : pede('').then(r => { if (r.ligado && r.sabe && el.isConnected !== false) desenha(); }, () => {});
    return { pronto, refazer: () => { if (minutos !== null && el.firstElementChild) escolhe(minutos); } };
  }

  const duracao = s => (s < 60 ? `${s} s` : `${Math.floor(s / 60)} min${s % 60 ? ` ${s % 60} s` : ''}`);
  return { montar, frase, duracao, faixa };
})();

if (typeof module !== 'undefined' && module.exports) module.exports = RondaTempo;

if (typeof Aprender !== 'undefined') Aprender.secao({
  id: 'tempo', ordem: 250, admin: true, titulo: 'Quanto tempo leva a ronda', sub: 'É o ritmo da loja toda, nunca de uma pessoa.',
  html: async () => {
    const r = await api('/api/ciclo/tempo');
    if (!r.ligado) return '<p class="muted">Desligado. Para usar, ligue “Montar a ronda pelo tempo disponível” em “O que está ligado”.</p>';
    if (!r.sabe) return `<p class="muted">Ainda não dá para dizer: ${r.faltam === 1 ? 'falta 1 passagem' : `faltam ${r.faltam} passagens`} de um endereço a outro em ronda.</p>`;
    const { faixa } = RondaTempo, duracao = s => (s === null ? 'ainda não dá para dizer' : RondaTempo.duracao(s));
    return `<p><b class="tmp-grande">${esc(duracao(r.endereco_s))}</b> por endereço, na maioria das vezes.</p>
      <dl class="tmp-lista">
        <div><dt>Ir ao próximo na mesma gôndola</dt><dd>${esc(duracao(r.mesma_gondola_s))}</dd></div>
        <div><dt>Ir a outra gôndola</dt><dd>${esc(duracao(r.outra_gondola_s))}</dd></div>
        ${r.por_lote_s ? `<div><dt>Cada lote conferido</dt><dd>${esc(duracao(r.por_lote_s))}</dd></div>` : ''}
        ${r.exemplos.map(x => `<div><dt>Ronda de hoje com ${x.enderecos} ${x.enderecos === 1 ? 'endereço' : 'endereços'}</dt><dd>${esc(faixa(x))}</dd></div>`).join('')}
      </dl>
      <p class="muted small">Contado em ${r.intervalos} passagens dos últimos 90 dias. Paradas longas ficam de fora.</p>`;
  },
});
