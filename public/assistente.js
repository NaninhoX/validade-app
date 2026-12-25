'use strict';
// Assistente (SF-055): o que fazer primeiro, por quê e onde. Só mostra o que o servidor respondeu agora (lib/missoes.js) e abre telas que já existem.
// Nunca grava, nunca preenche campo e nunca tira o foco do leitor. Falha não vira "tudo em dia".
const Assistente = (() => {
  let semSuporte = false;                    // servidor de antes da 0.4: não pergunta de novo a cada tela
  const QUEBRA = 'Não consegui consultar as prioridades.';
  const sessao = () => JSON.stringify([S.op, S.loja, S.admin]);
  // undefined = a pessoa, o papel ou a loja mudou no meio do caminho: a resposta (ou a falha) não serve e é descartada
  async function busca() {
    if (semSuporte) return null;
    const de = sessao();
    let r;
    try { r = await api('/api/missoes?proxima=1', { direto: true }); } catch (e) { if (de !== sessao()) return; throw e; }
    if (de !== sessao()) return;
    if (typeof r.abertas !== 'number') { semSuporte = true; return null; }
    return r.ligado ? r : null;
  }
  const onde = x => (x.endereco ? esc(x.endereco) : 'sem endereço');
  function acao(x, volta, classe = 'btn') {
    const alvo = esc(`${x.nome}, lote ${x.lote}, ${x.endereco || 'sem endereço'}`);
    if (x.tipo === 'retirar') return `<a class="${classe}" href="#/retiradas?id=${x.lote_id}&volta=${volta}" aria-label="Retirar: ${alvo}">Retirar</a>`;
    if (parseEndereco(x.endereco).valido) return `<button class="${classe}" data-conf="${esc(x.endereco)}" aria-label="Conferir: ${alvo}">Conferir</button>`;
    return `<a class="${classe}" href="#/estoque?q=${encodeURIComponent(x.ean)}" aria-label="Revisar endereço: ${alvo}">Revisar</a>`;
  }
  const quanto = x => `${int(x.qtd)} un.${x.estado === 'Parcial' ? ` · já saíram ${int(x.unidades)} hoje` : ''}`;
  const dono = x => (x.responsavel ? (x.responsavel === S.op ? 'com você' : 'com ' + esc(x.responsavel)) : 'sem responsável');
  const falhou = e => (e.rede ? 'Sem conexão. As prioridades aparecem quando a rede voltar.' : QUEBRA);

  // ---------- painel ----------
  const rodape = '<div class="sf-entrada"><a class="btn" href="#/missoes">Missões do dia →</a><span class="small muted">Distribua retiradas e conferências por risco.</span></div>';
  const painel = () => (semSuporte ? rodape : `<section class="card assist" id="assistPainel" aria-labelledby="assistTitulo"><div class="sf-entrada assist-topo"><h2 id="assistTitulo">Comece por aqui</h2><a href="#/missoes">Missões do dia →</a></div><div id="assistCorpo" class="assist-corpo" aria-live="polite"><p class="muted">Consultando as prioridades…</p></div></section>`);
  let acima = new Set();                     // lotes que o cartão está mostrando
  const semRepetir = (raiz = document) => $$('[data-lote]', raiz).forEach(l => { l.hidden = acima.has(l.dataset.lote); });
  function ligarPainel() {
    acima = new Set();
    const el = $('#assistPainel'); if (!el) return;
    el.addEventListener('click', e => (e.target.closest('[data-denovo]') ? carregaPainel(el) : abrirMissaoValidade(e)));
    carregaPainel(el);
  }
  async function carregaPainel(el) {
    const corpo = $('#assistCorpo', el);
    const vez = (el.vez = (el.vez || 0) + 1);      // só vale a resposta do pedido mais novo
    const mostra = h => { if (corpo.isConnected) corpo.innerHTML = h; };
    try {
      const r = await busca();
      if (!el.isConnected || vez !== el.vez || r === undefined) return;
      if (!r) { el.outerHTML = rodape; return; }
      if (!r.itens.length) return mostra(`<p><b>Nada pendente agora</b></p><p class="muted">${S.admin ? 'Nenhuma retirada ou conferência em aberto hoje.' : 'Nenhuma tarefa sua ou sem responsável.'}</p>`);
      const conta = [r.retirar && `${int(r.retirar)} para retirar`, r.conferir && `${int(r.conferir)} para conferir`, r.sem_responsavel && `${int(r.sem_responsavel)} sem responsável`].filter(Boolean).join(' · ');
      mostra(`<p class="sub">${conta}</p><ol class="assist-lista">${r.itens.map(x => `<li><div class="assist-txt"><b>${esc(x.nome)}</b>
        <span class="assist-motivo ${x.tipo}">${ico(x.tipo === 'retirar' ? 'alert' : 'clipboard')}${esc(x.motivo)} · ${onde(x)}</span>
        <span class="small muted">Lote ${esc(x.lote)} · ${quanto(x)}${x.responsavel ? ' · ' + dono(x) : ''}</span></div>${acao(x, 'geral', x === r.itens[0] ? 'btn primary' : 'btn')}</li>`).join('')}</ol>`);
      // o mesmo lote não aparece duas vezes: o que já está aqui em cima sai de "Fazer hoje"
      acima = new Set(r.itens.map(x => [x.ean, x.lote, x.validade, x.endereco || ''].join('|')));
      semRepetir();
    } catch (e) {
      if (vez !== el.vez) return;
      mostra(`<p>${falhou(e)}</p><button class="sm" data-denovo>Tentar de novo</button>`);
    }
  }

  // ---------- coletor: uma linha com altura reservada, para nada pular quando a resposta chega ----------
  const linha = () => (semSuporte ? '' : `<div class="assist-linha" id="assistLinha"><span class="assist-l-txt small" id="assistTxt" role="status"></span></div>`);
  // lendo ou digitando: a linha espera. O leitor físico digita rápido e nada pode mudar embaixo dele.
  const ocupado = () => ['ean', 'lote', 'val'].some(id => $('#' + id)?.value);
  // A rede é ouvida uma vez só na página e fala com a linha que está na tela: cada entrada no Coletor não acumula ouvintes.
  let ativa = null, ouvindo = false, mudancasRede = 0;
  function ouveRede() {
    if (ouvindo) return;
    ouvindo = true;
    for (const tipo of ['offline', 'online']) window.addEventListener(tipo, () => { mudancasRede++; if (ativa?.el.isConnected) ativa[tipo](); });
  }
  const VALE = 120000;                        // depois disso, reabrir a linha consulta de novo
  function ligarLinha() {
    const el = $('#assistLinha'); if (!el) return;
    clearTimeout(ativa?.espera);
    const eu = { el, espera: 0 };
    const guarda = () => lsGet('assistRecolhido', false);
    let r = null, erro = null, pronto = false, visto = null, vez = 0, voando = null;
    const vencida = () => !!erro || !visto || visto.rede !== mudancasRede || visto.sessao !== sessao() || Date.now() - visto.quando > VALE;
    const pinta = () => {
      clearTimeout(eu.espera);
      if (!el.isConnected) return;
      if (ocupado()) { eu.espera = setTimeout(pinta, 1200); return; }
      const x = r?.itens[0], fechado = guarda();
      el.innerHTML = fechado ? '<button class="assist-abre" data-dobra aria-expanded="false">Mostrar próxima tarefa</button>'
        : !pronto ? '<span class="assist-l-txt small muted" role="status">Consultando a próxima tarefa…</span>'
          : erro ? `<span class="assist-l-txt small" role="status">${falhou(erro)}</span>`
            : !x ? '<span class="assist-l-txt small muted" role="status">Nenhuma tarefa sua ou sem responsável agora.</span>'
              : `<span class="assist-l-txt"><b>${x.tipo === 'retirar' ? 'Retirar' : 'Conferir'} ${quanto(x)} · ${onde(x)}</b><span class="small muted">${x.responsavel === S.op ? 'Com você · ' : ''}${esc(x.motivo)} · ${esc(x.nome)}</span></span>${acao(x, 'coletor')}`;
      if (!fechado) el.insertAdjacentHTML('beforeend', `<button class="assist-dobra" data-dobra aria-expanded="true" aria-label="Recolher próxima tarefa" title="Recolher">${ico('x')}</button>`);
    };
    const consulta = async () => {
      const meu = ++vez, de = { rede: mudancasRede, sessao: sessao(), quando: Date.now() };
      voando = de; pronto = false; pinta();
      let nova = null, falha = null;
      try { nova = await busca(); } catch (e) { falha = e; }
      if (meu !== vez) return;                // já saiu um pedido mais novo, ou a rede caiu
      voando = null;
      if (!falha && nova === undefined) return;
      if (!falha && !nova) { el.remove(); return; }
      r = nova; erro = falha; visto = de; pronto = true; pinta();
    };
    // ao reabrir a linha, consulta de novo, a não ser que o que há (ou o que está a caminho) ainda valha
    const reabre = () => {
      const aCaminho = voando && voando.rede === mudancasRede && voando.sessao === sessao();
      if (!aCaminho && vencida()) consulta(); else pinta();
    };
    el.addEventListener('click', abrirMissaoValidade);
    el.addEventListener('click', e => { if (!e.target.closest('[data-dobra]')) return; lsSet('assistRecolhido', !guarda()); if (guarda()) pinta(); else reabre(); });
    eu.offline = () => { vez++; voando = null; r = null; erro = { rede: true }; pronto = true; pinta(); };      // o que estava na tela pode ter mudado
    eu.online = () => { if (!guarda()) consulta(); };
    ativa = eu; ouveRede();
    if (guarda()) pinta(); else consulta();
  }
  return { painel, ligarPainel, semRepetir, linha, ligarLinha };
})();
