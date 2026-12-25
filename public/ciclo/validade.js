'use strict';
// V-76 Validade Esperada (SF-035): "confere a data?" na entrada. Pergunta, nunca corrige e nunca trava uma entrada.
// ValidadeEsperada.pergunta({ ean, nome, validade: 'AAAA-MM-DD' }) → true (seguir) ou false (a pessoa quer corrigir;
// também false se já há uma pergunta aberta, para o Enter repetido do leitor não gravar duas vezes).
// avaliar() é a única conta de "fugiu do normal": o servidor (lib/ciclo/validade.js) usa esta mesma.
const ValidadeEsperada = (() => {
  const ESPERA = 1000, GUARDA = 'validadeFaixas', CERTAS = 'validadeConfirmadas', VELHA = 6 * 3600e3;
  const chave = ean => String(ean || '').replace(/\D/g, '').replace(/^0+/, '');
  const dia = iso => Date.parse(iso + 'T00:00:00Z') / 864e5;
  const monta = (a, m, d) => {
    const x = new Date(Date.UTC(a, m - 1, d));
    return x.getUTCMonth() === m - 1 && x.getUTCDate() === d ? x.toISOString().slice(0, 10) : null;
  };

  function avaliar(faixas, validade, hoje) {
    const prazo = dia(validade) - dia(hoje), dentro = p => faixas.some(f => p >= f.min && p <= f.max);
    if (!faixas.length || !Number.isFinite(prazo) || dentro(prazo)) return { prazo, fora: null, engano: null };
    const perto = faixas.map(f => ({ f, d: prazo < f.min ? f.min - prazo : prazo - f.max })).sort((a, b) => a.d - b.d)[0].f;
    const [a, m, d] = validade.split('-').map(Number);
    const trocas = [['dia_mes', d <= 12 && d !== m ? monta(a, d, m) : null], ['ano', monta(a + 1, m, d)], ['ano', monta(a - 1, m, d)]];
    const t = trocas.find(([, v]) => v && dentro(dia(v) - dia(hoje)));
    return { prazo, fora: prazo < perto.min ? 'menos' : 'mais', engano: t ? { tipo: t[0], validade: t[1] } : null };
  }

  const tempo = d => d >= 730 ? `uns ${Math.round(d / 365)} anos` : d >= 60 ? `uns ${Math.round(d / 30.4)} meses` : d === 1 ? '1 dia' : `uns ${d} dias`;
  const vence = d => d < 0 ? `esta já venceu há ${-d === 1 ? '1 dia' : -d + ' dias'}` : d === 0 ? 'esta vence hoje'
    : `esta vence em ${d >= 120 ? tempo(d) : d === 1 ? '1 dia' : d + ' dias'}`;
  const frase = (faixas, prazo) => `Costuma chegar com ${[...new Set(faixas.map(f => tempo(f.normal)))].join(' ou ')}; ${vence(prazo)}.`;

  const hojeAqui = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo' }).format(new Date(typeof agoraLoja === 'function' ? agoraLoja() : Date.now()));
  const loja = () => lsGet('eu', null)?.loja ?? null;
  const guardado = () => { const g = lsGet(GUARDA, null); return g && g.loja === loja() ? g : null; };
  const certas = () => { const c = lsGet(CERTAS, null); return c && c.dia === hojeAqui() ? c : { dia: hojeAqui(), itens: [] }; };

  let buscando = null;
  function atualiza() {
    buscando = buscando || api('/api/ciclo/validade/faixas', { tentativas: 0, semRedirect: true })
      .then(r => lsSet(GUARDA, r.ligado ? { loja: loja(), em: Date.now(), faixas: r.faixas } : null))
      .catch(() => {}).finally(() => { buscando = null; });
    return buscando;
  }

  // Faixas e resultado do produto: servidor quando há rede; o guardado no aparelho quando não há.
  async function consulta(ean, validade) {
    const daqui = () => {
      const f = guardado()?.faixas?.[chave(ean)];
      return f ? { faixas: f, ...avaliar(f, validade, hojeAqui()) } : null;
    };
    if (!navigator.onLine) return daqui();
    let relogio;
    const demorou = new Promise(ok => { relogio = setTimeout(() => ok(null), ESPERA); });
    const servidor = api(`/api/ciclo/validade?ean=${encodeURIComponent(ean)}&validade=${encodeURIComponent(validade)}`, { tentativas: 0, semRedirect: true })
      .then(r => {
        if (!r.ligado) { lsSet(GUARDA, null); return null; }
        if (!r.sabe) return null;
        if ((guardado()?.em ?? 0) < Date.now() - VELHA) atualiza();
        return { faixas: r.faixas, ...r.informada };
      }, e => (e.rede && !e.status ? daqui() : null));
    try { return await Promise.race([servidor, demorou]); }
    finally { clearTimeout(relogio); }
  }

  // Janela própria. O foco fica nela e não num botão: o Enter do leitor de código de barras não responde nada.
  function janela(nome, validade, r) {
    return new Promise(resolve => {
      const d = document.createElement('dialog');
      d.className = 'valesp';
      d.tabIndex = -1;
      d.setAttribute('aria-labelledby', 'valespTitulo');
      d.setAttribute('aria-describedby', 'valespTexto');
      const br = v => v.split('-').reverse().join('/');
      d.innerHTML = `<h2 id="valespTitulo">Confere a data?</h2><div id="valespTexto">${nome ? `<p class="valesp-nome">${esc(nome)}</p>` : ''}
        <p class="valesp-data">Data lida: <b>${esc(br(validade))}</b></p><p>${esc(frase(r.faixas, r.prazo))}</p>
        ${r.engano ? `<p class="muted">Não seria ${esc(br(r.engano.validade))}? Olhe a embalagem.</p>` : ''}</div>
        <div class="valesp-botoes"><button type="button" data-v="corrigir">Corrigir a data</button><button type="button" data-v="certa">A data está certa</button></div>`;
      let digitou = 0, fechada = false;
      const fim = v => { if (fechada) return; fechada = true; try { d.close(); } catch { /* já fechada */ } d.remove(); resolve(v); };
      d.addEventListener('keydown', e => {
        if (e.key === 'Enter') { if (e.repeat || Date.now() - digitou < 500 || !e.target.closest('[data-v]')) e.preventDefault(); }
        else if (e.key.length === 1 && e.key !== ' ') digitou = Date.now();   // rajada do leitor: o Enter que vem junto não vale
      });
      d.addEventListener('click', e => { const b = e.target.closest('[data-v]'); if (b) fim(b.dataset.v === 'certa'); });
      d.addEventListener('cancel', e => { e.preventDefault(); fim(false); });
      d.addEventListener('close', () => fim(false));
      document.body.appendChild(d);
      d.showModal();
      d.focus();
    });
  }

  let aberta = false;
  async function pergunta({ ean, nome, validade } = {}) {
    if (aberta) return false;
    aberta = true;
    try {
      const k = chave(ean) + '|' + validade;
      if (!chave(ean) || !/^\d{4}-\d{2}-\d{2}$/.test(validade || '') || certas().itens.includes(k)) return true;
      const r = await consulta(ean, validade);
      if (!r || !r.fora) return true;
      const segue = await janela(nome, validade, r);
      if (segue) { const c = certas(); c.itens.push(k); lsSet(CERTAS, c); }
      return segue;
    } catch { return true; }
    finally { aberta = false; }
  }

  return { pergunta, atualiza, avaliar, frase };
})();

if (typeof module !== 'undefined' && module.exports) module.exports = ValidadeEsperada;

if (typeof window !== 'undefined' && typeof api === 'function') {
  setTimeout(() => { if (navigator.onLine) ValidadeEsperada.atualiza(); }, 3000);
  window.addEventListener('online', () => ValidadeEsperada.atualiza());
}

if (typeof Aprender !== 'undefined') Aprender.secao({
  id: 'validade', ordem: 650, admin: true, titulo: 'Prazo com que os produtos chegam', sub: 'Se a data de uma entrada fugir do normal, o app pergunta. Ele não muda a data.',
  html: async () => {
    const r = await api('/api/ciclo/validade/produtos');
    if (!r.ligado) return '<p class="muted">Desligado. Para usar, ligue “Perguntar quando a validade fugir do normal” em “O que está ligado”.</p>';
    if (!r.com_base) return `<p class="muted">Ainda não dá para dizer: nenhum produto tem ${r.minimo} entradas registradas.</p>`;
    const br = v => v.split('-').reverse().join('/');
    return `<p><b>${r.com_base}</b> ${r.com_base === 1 ? 'produto já tem' : 'produtos já têm'} um prazo normal conhecido.</p>` + (r.fogem.length
      ? `<p class="muted small">A última entrada destes fugiu do normal. Vale conferir a embalagem.</p><ul class="valesp-lista">${r.fogem.map(f =>
        `<li><b>${esc(f.nome || f.ean)}</b><span class="muted small">Entrada de ${esc(br(f.dia))}, validade ${esc(br(f.validade))}. ${esc(ValidadeEsperada.frase(f.faixas, f.prazo))}</span></li>`).join('')}</ul>`
      : '<p class="muted small">Nenhuma entrada recente fora do normal.</p>');
  },
});
