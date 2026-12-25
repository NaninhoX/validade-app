(async () => {
  const dt = iso => (iso ? iso.split('-').reverse().join('/') : '');
  const q = new URLSearchParams(location.search);
  const de = $('#de'), ate = $('#ate'), imprime = $('#imprime'), csv = $('#csv'), ajuda = $('#relAjuda'), folha = $('#folha');
  let revisao = 0, pronta = false;
  function invalida(msg) {
    revisao++;
    pronta = false;
    imprime.disabled = true;
    csv.removeAttribute('href'); csv.setAttribute('aria-disabled', 'true');
    folha.innerHTML = '<p class="vazio">' + esc(msg) + '</p>';
    ajuda.textContent = msg;
  }
  async function carrega() {
    invalida('Carregando o período selecionado. Aguarde.');
    const atual = revisao;
    if (de.value && ate.value && de.value > ate.value) {
      invalida('A data inicial deve ser anterior ou igual à final. Corrija e atualize.');
      return;
    }
    const p = new URLSearchParams();
    if (de.value) p.set('de', de.value);
    if (ate.value) p.set('ate', ate.value);
    let r;
    try { r = await api('/api/rma?' + p); } catch (e) {
      if (atual === revisao) { folha.innerHTML = `<p class="erro">${esc(e.message)}</p>`; ajuda.textContent = 'Erro ao carregar o período. Confira as datas e atualize.'; }
      return;
    }
    if (atual !== revisao) return;
    de.value = r.de; ate.value = r.ate;

    history.replaceState(null, '', '?de=' + r.de + '&ate=' + r.ate);
    document.title = 'Avaria e RMA ' + dt(r.de) + ' a ' + dt(r.ate) + ' · ' + nomeLoja();
    const t = r.totais;
    $('#folha').innerHTML = `<header><div><h1>Avaria e RMA · ${esc(nomeLoja())}</h1><div style="color:#424242">Para lançar no Registro de avaria do sistema da loja</div></div><div class="d"><b>${dt(r.de)} a ${dt(r.ate)}</b></div></header>
      <div class="kpis"><span><b>${t.linhas}</b> linhas</span><span><b>${t.qtd}</b> unidades</span><span><b>${t.vencidos}</b> vencidos</span><span><b>${t.avariados}</b> avariados</span></div>
      ${r.itens.length ? `<table><thead><tr><th class="c"></th><th>Produto</th><th>Lote</th><th>Situação</th><th>Validade</th><th>Causa</th><th class="q">Qtd</th></tr></thead><tbody>${r.itens.map(i =>
        `<tr><td class="c"><span class="cx"></span></td><td>${esc(i.nome)}<div style="color:#616161;font-size:9.5px">${esc(i.ean)}</div></td><td>${esc(i.lote)}</td><td>${i.situacao === 'Vencido' ? '<span class="venc">Vencido</span>' : 'Avariado'}</td><td>${i.validade ? dt(i.validade) : ''}</td><td>${esc(i.causa)}</td><td class="q">${i.qtd}</td></tr>`).join('')}</tbody></table>`
        : '<p class="vazio">Nenhuma baixa por RMA, avaria ou retirada preventiva neste período.</p>'}
      <p class="nota">Em ordem alfabética. A validade só aparece nos vencidos, como no registro do sistema da loja. A mesma lista sai em CSV (botão acima).</p>`;
    csv.href = '/api/rma.csv?de=' + encodeURIComponent(r.de) + '&ate=' + encodeURIComponent(r.ate);
    csv.removeAttribute('aria-disabled');
    pronta = true; imprime.disabled = false;
    ajuda.textContent = 'Período atualizado. Prévia A4: na janela de impressão, escolha as páginas ou salvar em PDF.';
  }
  de.value = q.get('de') || ''; ate.value = q.get('ate') || '';
  for (const campo of [de, ate]) {
    campo.addEventListener('input', () => invalida('Período alterado. Clique em Atualizar para preparar a impressão ou o CSV.'));
    campo.addEventListener('keydown', e => {
      if (e.key === 'Enter') { e.preventDefault(); carrega(); }
    });
  }
  $('#aplica').addEventListener('click', carrega);
  // no app, window.print não faz nada e o download não salva arquivo
  imprime.addEventListener('click', () => {
    if (!pronta) return;
    if (window.SFApp) { ajuda.textContent = 'Para imprimir, abra esta tela no computador da loja.'; return; }
    window.print();
  });
  csv.addEventListener('click', e => {
    if (!pronta) return e.preventDefault();
    if (window.SFApp) { e.preventDefault(); ajuda.textContent = 'Para salvar o arquivo, abra esta tela no computador da loja.'; }
  });
  carrega();
})();
