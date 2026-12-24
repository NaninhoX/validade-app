'use strict';
// V-78 Pergunta do Dia (SF-035): um cartão discreto no Coletor e o histórico na página Aprendizado.
const PerguntaDoDia = (() => {
  // fetch direto, sem api(): aqui uma falha não pode marcar o app como sem conexão, mandar para o login nem mostrar erro
  const pede = (caminho, corpo) => fetch('/api/ciclo/pergunta' + caminho, { method: corpo ? 'POST' : 'GET', credentials: 'same-origin',
    body: corpo ? JSON.stringify(corpo) : undefined,
    headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'validade', ...(S.loja ? { 'X-StockFlow-Loja': S.loja } : {}) } });

  const texto = p => p.tipo === 'validade'
    ? `${esc(p.nome)}, lote ${esc(p.lote)}, no ${esc(p.endereco)}: a validade é ${esc(brData(p.validade))}?`
    : `${esc(p.nome)} no ${esc(p.endereco)} ainda é do lote ${esc(p.lote)}?`;

  // o Coletor não exporta a ronda: usa os próprios botões dele (modo Ronda, campo do endereço, "Carregar endereço")
  const tela = () => [$('.cmodes button[data-modo="ronda"]'), $('#rEnd'), $('#rCarregar')];
  function abrir(endereco) {
    const [modo, campo, carregar] = tela();
    if (!modo || !campo || !carregar) return;
    modo.click(); campo.value = endereco; carregar.click();
  }

  function cartao(el, p) {
    el.innerHTML = `<section class="pdd" aria-label="Pergunta do dia">
      <span class="pdd-rotulo">Pergunta do dia</span><p class="pdd-texto">${texto(p)}</p>
      <div class="pdd-acoes"><button type="button" data-pdd="sim">Sim</button><button type="button" data-pdd="nao">Não</button>
        <button type="button" data-pdd="nao_achei">Não achei</button><button type="button" class="subtle" data-pdd="agora_nao">Agora não</button></div>
      <p class="pdd-aviso" role="status" hidden></p></section>`;
    const caixa = el.firstElementChild, aviso = caixa.querySelector('.pdd-aviso'), acoes = caixa.querySelector('.pdd-acoes');
    const envios = {};          // o mesmo código na nova tentativa: o servidor não grava duas vezes
    let enviando = false;
    const some = () => setTimeout(() => { if (caixa.isConnected) el.innerHTML = ''; }, 2500);
    const encerra = frase => { acoes.remove(); caixa.querySelector('.pdd-texto').remove(); aviso.textContent = frase; aviso.hidden = false; };
    // o toque não tira o cursor do campo: o leitor de código de barras continua escrevendo onde estava
    caixa.addEventListener('mousedown', e => e.preventDefault());
    acoes.addEventListener('click', async e => {
      const resposta = e.target.closest('[data-pdd]')?.dataset.pdd;
      if (!resposta || enviando) return;
      enviando = true; acoes.querySelectorAll('button').forEach(b => { b.disabled = true; });
      try {
        const r = await pede('/responder', { dia: p.dia, resposta, client_id: (envios[resposta] ||= uuid()), operador: S.op });
        if (r.status === 409 || r.status === 404) { encerra('Essa pergunta já foi encerrada.'); some(); return; }
        if (!r.ok) throw new Error();
        const d = await r.json();
        if ((resposta === 'nao' || resposta === 'nao_achei') && tela().every(Boolean)) {
          encerra(d.mudou ? 'Obrigado. Esse lote já mudou no app.' : `Obrigado. Confira no ${p.endereco} e corrija lá.`);
          caixa.insertAdjacentHTML('beforeend', `<div class="pdd-acoes"><button type="button" class="primary" data-pdd-abrir>Abrir ${esc(p.endereco)}</button><button type="button" class="subtle" data-pdd-fechar>Fechar</button></div>`);
          caixa.querySelector('[data-pdd-abrir]').addEventListener('click', () => { el.innerHTML = ''; abrir(p.endereco); });
          caixa.querySelector('[data-pdd-fechar]').addEventListener('click', () => { el.innerHTML = ''; });
          return;
        }
        encerra(resposta === 'agora_nao' ? 'Tudo bem.' : 'Obrigado pela resposta.'); some();
      } catch {
        aviso.textContent = 'Não deu para guardar. Toque de novo.'; aviso.hidden = false;
        acoes.querySelectorAll('button').forEach(b => { b.disabled = false; });
        enviando = false;
      }
    });
  }

  async function montar(el) {
    if (!el) return;
    el.innerHTML = '';
    try {
      const r = await pede('');
      if (!r.ok) return;
      const { pergunta } = await r.json();
      if (pergunta && el.isConnected) cartao(el, pergunta);
    } catch { /* sem rede ou resposta estranha: o Coletor segue como sempre */ }
  }

  return { montar };
})();

Aprender.secao({
  id: 'pergunta', ordem: 550, admin: true, titulo: 'Perguntas do dia', sub: 'Uma por dia no Coletor. Responder é opcional e não muda o estoque.',
  html: async () => {
    const d = await api('/api/ciclo/pergunta/historico');
    const rotulo = { sim: 'Sim', nao: 'Não', nao_achei: 'Não achei', agora_nao: 'Deixada para depois' };
    const a = d.acerto;
    const conta = a.pronto ? `<p><b>${esc(a.valeram)} de ${esc(a.casos)}</b> perguntas acharam algo para conferir (${esc(a.pct)}%).</p>`
      : `<p class="muted">Ainda não dá para dizer se as perguntas estão bem escolhidas. ${a.faltam === 1 ? 'Falta 1 resposta' : `Faltam ${esc(a.faltam)} respostas`}.</p>`;
    const desligada = d.ligado ? '' : '<p class="muted">A pergunta está desligada. Ligue em "O que está ligado".</p>';
    const lista = d.ultimas.length ? `<ul class="pdd-lista">${d.ultimas.map(p => `<li><span class="muted small">${esc(brData(p.dia))} · ${esc(p.endereco)} · lote ${esc(p.lote)}</span>
      <span><b>${esc(p.nome)}</b></span><span class="small">${p.tipo === 'validade' ? 'A validade é esta?' : 'Ainda está aqui?'} ${p.resposta ? esc(rotulo[p.resposta] || p.resposta) : '<span class="muted">Sem resposta</span>'}</span></li>`).join('')}</ul>`
      : '<p class="muted">Nenhuma pergunta ainda.</p>';
    return desligada + conta + lista;
  },
});
