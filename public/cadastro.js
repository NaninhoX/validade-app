// Produto não cadastrado: achar o parecido (mesmos últimos 6 dígitos do código, ou parte do nome) ou cadastrar na hora.
// Serve para conferências, estoque e qualquer tela que encontre um código sem produto.
//   abre({ ean })      -> null | { tipo: 'novo', nome, marca, categoria, preco } | { tipo: 'mesmo', para, nome } | { tipo: 'erro', para, nome }
//   'mesmo' = é o mesmo produto com outro código de barras (guarda o código); 'erro' = o código foi lido ou digitado errado (só corrige).
//   escolher(lista)    -> o item escolhido ou null (para quando o final digitado bate com mais de um produto)
const CadProduto = (() => {
  async function procura(q, exceto) {
    if (navigator.onLine) {
      try { return await api('/api/produtos/candidatos?q=' + encodeURIComponent(q) + (exceto ? '&exceto=' + encodeURIComponent(exceto) : ''), { tentativas: 0 }); } catch { /* usa o catálogo do aparelho */ }
    }
    return Catalogo.porFinal(q);
  }
  const linhaCand = (c, i, acoes) => `<div class="cad-c"><div class="cad-n"><b>${esc(c.nome || c.ean)}</b><div class="xs muted">${esc(c.ean)}${c.marca ? ' · ' + esc(c.marca) : ''}${c.lotes ? ' · ' + c.lotes + (c.lotes > 1 ? ' lotes' : ' lote') + ' em estoque' : ''}</div></div><div class="cad-cb">${acoes(i)}</div></div>`;

  // As categorias configuradas já estão na sessão, inclusive offline. Não depende de API de admin.
  function categoriasSugeridas() {
    const config = (typeof S !== 'undefined' && S.cfg) || (typeof lsGet !== 'undefined' ? lsGet('config', null) : null);
    const faixas = config?.faixas;
    const nomes = new Map();
    for (const f of faixas || []) for (const c of f.categorias || []) {
      if (typeof c.nome !== 'string') continue;
      const nome = c.nome.trim().replace(/\s+/g, ' ');
      const chave = nome.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase();
      if (nome && !nomes.has(chave)) nomes.set(chave, nome);
    }
    return [...nomes.values()].sort((a, b) => a.localeCompare(b, 'pt-BR'));
  }

  function abre({ ean, aviso }) {
    return new Promise(resolve => {
      $$('#dlgCad').forEach(d => d.remove());
      const dlg = document.createElement('dialog');
      dlg.id = 'dlgCad'; dlg.className = 'cad'; dlg.setAttribute('aria-labelledby', 'cadTitulo');
      const categorias = categoriasSugeridas();
      dlg.innerHTML = `<form method="dialog" id="cadForm">
        <h2 id="cadTitulo">Produto não cadastrado</h2>
        <p class="muted small" style="margin:4px 0 14px">Código ${esc(ean)}${aviso ? ' · ' + esc(aviso) : ''}</p>
        <div class="cad-sec"><b>Parece algum destes?</b>
          <div class="xs muted" style="margin:2px 0 8px">Mesmos últimos 6 dígitos do código. Dá para digitar outro final ou parte do nome.</div>
          <input id="cadBusca" type="search" placeholder="últimos 6 dígitos ou nome" autocomplete="off" value="${esc(String(ean).slice(-6))}" aria-label="Buscar produto parecido">
          <div class="cad-lista" id="cadLista"><div class="xs muted">Procurando…</div></div></div>
        <div class="cad-sec"><b>Ou cadastrar como produto novo</b>
          <div style="margin-top:8px"><label class="f" for="cadNome">Nome do produto</label><input id="cadNome" autocomplete="off"></div>
          <label class="f" for="cadCategoria" style="margin-top:14px">Categoria (opcional)</label><input id="cadCategoria" maxlength="60" placeholder="Ex.: Higiene" autocomplete="off" aria-describedby="cadCategoriaDica"${categorias.length ? ' list="cadCategorias"' : ''}>
          ${categorias.length ? '<datalist id="cadCategorias">' + categorias.map(c => '<option value="' + esc(c) + '"></option>').join('') + '</datalist>' : ''}
          <p class="xs muted" id="cadCategoriaDica">Use a categoria do produto para aplicar as regras de desconto da loja. Você também pode deixar vazio e preencher depois.</p>
          <div class="cad-2"><div><label class="f" for="cadMarca">Marca (opcional)</label><input id="cadMarca" autocomplete="off"></div>
            <div><label class="f" for="cadPreco">Preço (opcional)</label><input id="cadPreco" inputmode="decimal" autocomplete="off" placeholder="39,90"></div></div></div>
        <menu><button type="button" id="cadNao">Agora não</button><button type="button" class="primary" id="cadNovo">Cadastrar como novo</button></menu></form>`;
      document.body.appendChild(dlg);
      let lista = [], feito = false;
      const fim = v => { if (feito) return; feito = true; try { dlg.close(); } catch { /* já fechado */ } dlg.remove(); resolve(v); };
      const desenhaLista = () => {
        $('#cadLista', dlg).innerHTML = lista.length
          ? lista.map((c, i) => linhaCand(c, i, k => `<button type="button" class="sm" data-t="mesmo" data-i="${k}" title="É o mesmo produto, só com outro código de barras: o código passa a valer para ele">Mesmo produto</button><button type="button" class="sm subtle" data-t="erro" data-i="${k}" title="O código foi lido ou digitado errado: corrige só esta vez">Leitura errada</button>`)).join('')
          : '<div class="xs muted">Nenhum produto parecido. Cadastre como novo abaixo.</div>';
      };
      let deb = 0, seq = 0;
      const busca = async () => {
        const q = $('#cadBusca', dlg).value.trim(), n = ++seq;
        const r = q.length >= 3 ? await procura(q, ean) : [];
        if (n !== seq || feito) return;
        lista = r || []; desenhaLista();
        if (!lista.length && !$('#cadNome', dlg).value && (document.activeElement === $('#cadBusca', dlg) || document.activeElement === dlg)) $('#cadNome', dlg).focus();
      };
      $('#cadBusca', dlg).addEventListener('input', () => { clearTimeout(deb); deb = setTimeout(busca, 250); });
      $('#cadLista', dlg).addEventListener('click', e => {
        const b = e.target.closest('[data-t]'); if (!b) return;
        const c = lista[+b.dataset.i]; if (c) fim({ tipo: b.dataset.t, para: c.ean, nome: c.nome });
      });
      const novo = () => {
        const nome = $('#cadNome', dlg).value.trim();
        if (!nome) { toast('Informe o nome do produto', 'bad', 2500); return $('#cadNome', dlg).focus(); }
        const bruto = $('#cadPreco', dlg).value.trim(), preco = bruto ? parsePreco(bruto) : undefined;
        if (bruto && (preco === null || Number.isNaN(preco))) { toast('Preço inválido. Ex.: 39,90', 'bad', 3000); return $('#cadPreco', dlg).focus(); }
        fim({ tipo: 'novo', nome, categoria: $('#cadCategoria', dlg).value.trim() || undefined, marca: $('#cadMarca', dlg).value.trim() || undefined, preco });
      };
      $('#cadNovo', dlg).addEventListener('click', novo);
      $('#cadNao', dlg).addEventListener('click', () => fim(null));
      dlg.addEventListener('cancel', e => { e.preventDefault(); fim(null); });
      dlg.addEventListener('keydown', e => { if (e.key === 'Enter' && e.target.closest('#cadNome, #cadCategoria, #cadMarca, #cadPreco')) { e.preventDefault(); novo(); } });
      dlg.showModal();
      busca();
    });
  }

  function escolher(itens, { titulo = 'Qual é o produto?', sub = '' } = {}) {
    return new Promise(resolve => {
      $$('#dlgCad').forEach(d => d.remove());
      const dlg = document.createElement('dialog');
      dlg.id = 'dlgCad'; dlg.className = 'cad';
      dlg.innerHTML = `<form method="dialog"><h2>${esc(titulo)}</h2>${sub ? `<p class="muted small" style="margin:4px 0 12px">${esc(sub)}</p>` : ''}
        <div class="cad-lista" id="cadLista">${itens.map((c, i) => linhaCand(c, i, k => `<button type="button" class="sm primary" data-i="${k}">É este</button>`)).join('')}</div>
        <menu><button type="button" id="cadNao">Cancelar</button></menu></form>`;
      document.body.appendChild(dlg);
      let feito = false;
      const fim = v => { if (feito) return; feito = true; try { dlg.close(); } catch { /* já fechado */ } dlg.remove(); resolve(v); };
      $('#cadLista', dlg).addEventListener('click', e => { const b = e.target.closest('[data-i]'); if (b) fim(itens[+b.dataset.i]); });
      $('#cadNao', dlg).addEventListener('click', () => fim(null));
      dlg.addEventListener('cancel', e => { e.preventDefault(); fim(null); });
      dlg.showModal();
    });
  }

  // Conferência de Validade: o que bipei não bate com um lote do app. Devolve { modo: 'novo' } | { modo: 'corrigir', lote_id } | null.
  function decide({ nome, dados }) {
    return new Promise(resolve => {
      $$('#dlgCad').forEach(d => d.remove());
      const novoLote = dados.pergunta === 'novo_lote', cands = dados.candidatos || [], corr = !!dados.correcao;      // corr: a pessoa corrigiu uma linha já lida
      const dlg = document.createElement('dialog');
      dlg.id = 'dlgCad'; dlg.className = 'cad'; dlg.setAttribute('aria-labelledby', 'cadTitulo'); dlg.setAttribute('aria-describedby', 'cadLoteDica');
      dlg.innerHTML = `<form method="dialog"><h2 id="cadTitulo">${novoLote ? 'Produto novo neste endereço?' : corr ? 'São as mesmas unidades?' : 'Mesmo lote ou lote novo?'}</h2>
        <p class="muted small" style="margin:4px 0 12px">${esc(nome || 'Produto')} · ${corr ? 'você corrigiu a linha para o' : 'você bipou o'} lote <b>${esc(dados.lote)}</b>, validade <b>${esc(brData(dados.validade))}</b>, <b>${dados.total}</b> un${dados.endereco ? ' em ' + esc(dados.endereco) : ''}.</p>
        ${novoLote ? '<p id="cadLoteDica" style="margin:0 0 6px">Confira a embalagem e escolha o endereço do mapa. Se este item não estiver cadastrado neste local, você pode criar um lote novo com essa quantidade.</p>'
    : `<p id="cadLoteDica" style="margin:0 0 6px">${corr ? 'Se são as mesmas unidades, elas saem do registro antigo e ficam só no corrigido. Se são outras, os dois registros continuam e o estoque soma os dois. Na dúvida, escolha “Agora não” e confira na prateleira.</p>' : `Compare o código do lote, a validade e o endereço da embalagem. Só escolha corrigir se for o mesmo lote: o saldo anterior será substituído pela quantidade bipada. Se for outro lote, escolha lote novo. Na dúvida, deixe a leitura pendente e confira.</p>`}
        <div class="cad-lista" id="cadLista">${cands.map((l, i) => `<div class="cad-c"><div class="cad-n"><b>Lote ${esc(l.lote)} · val. ${esc(brData(l.validade))}</b><div class="xs muted">${l.qtd} un no app${l.endereco ? ' · ' + esc(l.endereco) : ''}</div></div><div class="cad-cb"><button type="button" class="${corr ? 'primary' : 'sm'}" data-i="${i}">${corr ? 'São as mesmas: corrigir' : 'É o mesmo lote: corrigir'}</button></div></div>`).join('')}</div>`}
        <menu><button type="button" id="cadNao" autofocus>Agora não</button><button type="button" ${corr ? '' : 'class="primary"'} id="cadNovo">${novoLote ? 'Criar lote novo' : corr ? 'São outras' : 'É um lote novo'}</button></menu></form>`;
      document.body.appendChild(dlg);
      let feito = false;
      const fim = v => { if (feito) return; feito = true; try { dlg.close(); } catch { /* já fechado */ } dlg.remove(); resolve(v); };
      const lista = $('#cadLista', dlg);
      if (lista) lista.addEventListener('click', e => { const b = e.target.closest('[data-i]'); if (b) fim({ modo: 'corrigir', lote_id: cands[+b.dataset.i].id }); });
      $('#cadNovo', dlg).addEventListener('click', () => fim({ modo: 'novo' }));
      $('#cadNao', dlg).addEventListener('click', () => fim(null));
      dlg.addEventListener('cancel', e => { e.preventDefault(); fim(null); });
      dlg.showModal();
    });
  }

  // Fechar o módulo (conferência de Validade): marca o que está no app e não foi bipado. Devolve { itens: [{ lote_id, acao }] } ou null (manter tudo).
  function faltantes({ modulos }) {
    return new Promise(resolve => {
      $$('#dlgCad').forEach(d => d.remove());
      const dlg = document.createElement('dialog');
      dlg.id = 'dlgCad'; dlg.className = 'cad';
      dlg.innerHTML = `<form method="dialog"><h2>Fechar o módulo</h2>
        <p class="muted small" style="margin:4px 0 12px">Estes lotes estão no app, mas você não bipou. Marque os que não estão mais na prateleira.</p>
        ${modulos.map(m => `<div class="cad-sec"><b>${esc(m.endereco)}</b> <span class="xs muted">· ${m.lidos} ${m.lidos === 1 ? 'linha conferida' : 'linhas conferidas'} · ${m.faltam.length} ${m.faltam.length === 1 ? 'não bipado' : 'não bipados'}</span>
          <div class="cad-lista">${m.faltam.map(l => `<label class="cad-c fal"><input type="checkbox" data-id="${l.id}"><div class="cad-n"><b>${esc(l.nome || l.ean)}</b><div class="xs muted">lote ${esc(l.lote)} · val. ${esc(brData(l.validade))} · ${l.qtd} un</div></div></label>`).join('')}</div></div>`).join('')}
        <div class="cad-sec"><label class="f" for="falAcao">O que aconteceu com os marcados?</label>
          <select id="falAcao"><option value="nao_achei">Não encontrei na prateleira (zerar o saldo)</option><option value="vendido">Foram vendidos (baixa por Venda)</option></select></div>
        <menu><button type="button" class="subtle" id="falTodos">Marcar todos</button><button type="button" id="cadNao">Manter tudo no estoque</button><button type="button" class="primary" id="falOk">Aplicar nos marcados</button></menu></form>`;
      document.body.appendChild(dlg);
      let feito = false;
      const fim = v => { if (feito) return; feito = true; try { dlg.close(); } catch { /* já fechado */ } dlg.remove(); resolve(v); };
      const caixas = () => $$('input[type=checkbox]', dlg);
      $('#falTodos', dlg).addEventListener('click', () => { const todos = caixas().every(x => x.checked); caixas().forEach(x => { x.checked = !todos; }); });
      $('#falOk', dlg).addEventListener('click', () => {
        const marcados = caixas().filter(x => x.checked);
        if (!marcados.length) { toast('Marque pelo menos um lote, ou escolha "Manter tudo no estoque"', 'bad', 3500); return; }
        const acao = $('#falAcao', dlg).value;
        fim({ itens: marcados.map(x => ({ lote_id: Number(x.dataset.id), acao })) });
      });
      $('#cadNao', dlg).addEventListener('click', () => fim(null));
      dlg.addEventListener('cancel', e => { e.preventDefault(); fim(null); });
      dlg.showModal();
    });
  }

  return { abre, escolher, procura, decide, faltantes };
})();
