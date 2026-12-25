'use strict';
/* Planograma vivo: a gôndola desenhada de frente, em proporção. No computador o admin arrasta módulos e produtos;
   no celular (e para a equipe) é leitura do módulo e a lista de mudanças com "feito". Pointer Events, sem drag do HTML5. */
(() => {
  const celular = matchMedia('(max-width: 700px)');
  const semMovimento = matchMedia('(prefers-reduced-motion: reduce)');
  const clone = o => JSON.parse(JSON.stringify(o));
  const nLados = { A: 'lado A', B: 'lado B' };

  let D = null;                                   // resposta de /api/planograma
  let doc = null;                                 // plano em edição
  let undo = [], redo = [], sel = null, trocando = null, arrasto = null, escala = 1.2;
  let salvando = null, sujo = false, timerSalvar = null, novoId = 0;
  const ver = { g: null, g2: '', busca: '', cores: lsGet('pl.cores', 'validade'), aberto: null, mg: null, ml: 'A', mi: 0 };

  const raiz = () => $('.pl');
  const plano = () => D && D.plano;
  const editando = () => !celular.matches && D.admin && plano()?.status === 'rascunho';

  async function carrega() {
    D = await api('/api/planograma');
    doc = plano() ? plano().doc : null;
    undo = []; redo = []; sel = null; trocando = null; sujo = false;
    if (doc) {
      const gs = Object.keys(doc.gondolas);
      if (!doc.gondolas[ver.g]) ver.g = gs.find(g => temProduto(g)) || gs[0];
      if (!doc.gondolas[ver.g2]) ver.g2 = '';
      if (!doc.gondolas[ver.mg]) ver.mg = ver.g;
    }
  }
  const temProduto = g => Object.values(doc.gondolas[g]).some(ms => ms.some(m => m.prateleiras.some(p => p.itens.length)));

  // ---------- onde está cada coisa ----------
  function achaMod(id) {
    for (const [g, lados] of Object.entries(doc.gondolas)) for (const [lado, lista] of Object.entries(lados)) {
      const i = lista.findIndex(m => m.id === id);
      if (i >= 0) return { g, lado, i, lista, m: lista[i] };
    }
    return null;
  }
  function achaItem(id) {
    for (const [g, lados] of Object.entries(doc.gondolas)) for (const [lado, lista] of Object.entries(lados)) for (const [i, m] of lista.entries()) {
      for (const [k, p] of m.prateleiras.entries()) {
        const j = p.itens.findIndex(it => it.id === id);
        if (j >= 0) return { g, lado, i, lista, m, k, p, j, it: p.itens[j] };
      }
    }
    return null;
  }
  const todosMods = () => Object.values(doc.gondolas).flatMap(l => Object.values(l).flat());
  const copias = it => todosMods().flatMap(m => m.prateleiras.flatMap(p => p.itens)).filter(x => x.de === it.de && x.ean === it.ean).length;
  const id = p => p + Date.now().toString(36) + (++novoId);

  const nomeProd = ean => D.produtos[ean]?.nome || ean;
  const marca = ean => D.produtos[ean]?.marca || '';
  const larguraDe = ean => D.larguras.produtos[ean] || D.larguras.padrao;
  // depois de aplicado, o estoque já está no endereço novo (o do módulo); antes, no de origem
  function onde(it) {
    if (plano().status !== 'aplicado') return it.de;
    const x = achaItem(it.id);
    return x ? `${x.g}-${x.lado}-${x.i + 1}` : it.de;
  }
  const estoqueDe = it => D.estoque[onde(it) + '|' + it.ean];
  const larguraUsada = p => p.itens.reduce((s, it) => s + it.frentes * larguraDe(it.ean), 0);
  const soma = lista => lista.reduce((s, m) => s + m.largura, 0);
  const sobra = m => Math.max(0, ...m.prateleiras.map(p => larguraUsada(p) - m.largura));
  const cm = v => Math.round(v * 10) / 10 + ' cm';

  function cor(it) {
    if (ver.cores === 'marca') {
      const s = marca(it.ean) || nomeProd(it.ean);
      let h = 0; for (const c of s) h = (h * 31 + c.charCodeAt(0)) % 360;
      return `hsl(${h} 58% 46%)`;
    }
    return estoqueDe(it)?.cor || 'var(--faint)';
  }
  const casa = it => !ver.busca || (nomeProd(it.ean) + ' ' + marca(it.ean) + ' ' + it.ean).toLowerCase().includes(ver.busca.toLowerCase());

  // ---------- desenho ----------
  function htmlItem(it, ed) {
    const e = estoqueDe(it), w = Math.max(10, it.frentes * larguraDe(it.ean) * escala);
    const info = `${nomeProd(it.ean)} · ${it.frentes} ${it.frentes > 1 ? 'frentes' : 'frente'} · ${e ? `${e.qtd} un. em ${onde(it)}, ${e.status}` : 'sem estoque agora'}`;
    const busca = ver.busca ? (casa(it) ? ' achou' : ' apagado') : '';
    const tag = ed ? 'button type="button"' : 'div';
    return `<${tag} class="pl-item${busca}${sel?.id === it.id ? ' sel' : ''}" data-item="${esc(it.id)}" data-k="${esc(it.id)}" style="width:${w}px;--c:${esc(cor(it))};--f:${it.frentes}" title="${esc(info)}" aria-label="${esc(info)}">
      <span class="pl-nome">${esc(marca(it.ean) || nomeProd(it.ean))}</span><span class="pl-q">${e ? int(e.qtd) : 0} un.</span></${ed ? 'button' : 'div'}>`;
  }

  function htmlMod(m, end, ed) {
    const s = sobra(m);
    const prats = m.prateleiras.map((p, k) => {
      const passa = larguraUsada(p) - m.largura;
      return `<div class="pl-prat${passa > 0 ? ' cheia' : ''}" data-shelf="${esc(m.id)}|${k}" style="height:${p.altura * escala}px"${passa > 0 ? ` title="Não cabe: faltam ${cm(passa)}"` : ''}>${p.itens.map(it => htmlItem(it, ed)).join('')}</div>`;
    }).join('');
    const tag = ed ? 'button type="button"' : 'div';
    return `<section class="pl-mod${sel?.id === m.id ? ' sel' : ''}${trocando === m.id ? ' trocando' : ''}" data-mod="${esc(m.id)}" data-k="${esc(m.id)}" style="width:${m.largura * escala}px">
      <${tag} class="pl-testeira" data-testeira="${esc(m.id)}" aria-label="Módulo ${esc(end)}${m.nome ? ', ' + esc(m.nome) : ''}${s ? ', não cabe' : ''}">
        <b>${esc(end)}</b><span>${esc(m.nome || (m.origem === end ? '' : m.origem ? 'era ' + m.origem : 'novo'))}</span>${s ? `<em>+${cm(s)}</em>` : ''}</${ed ? 'button' : 'div'}>
      <div class="pl-corpo">${prats}</div></section>`;
  }

  function htmlLinha(g, lado, ed) {
    const lista = doc.gondolas[g][lado];
    const orig = plano().base?.gondolas[g]?.[lado];
    const passa = orig ? soma(lista) - soma(orig) : 0;
    return `<div class="pl-face"><h3>Gôndola ${esc(g)}, ${nLados[lado]} <span class="muted">${lista.length} módulos, ${cm(soma(lista))}</span>
      ${passa > 0 ? `<span class="pl-alerta">${ico('alert', 13)} ${cm(passa)} a mais do que a gôndola tem hoje</span>` : ''}</h3>
      <div class="pl-linha" data-row="${esc(g)}|${lado}">${lista.map((m, i) => htmlMod(m, `${g}-${lado}-${i + 1}`, ed)).join('') || '<div class="pl-oco">Solte um módulo aqui</div>'}</div></div>`;
  }

  const gondolasVistas = () => [ver.g, ver.g2].filter((g, i, a) => g && doc.gondolas[g] && a.indexOf(g) === i);

  function calculaEscala() {
    const c = $('#plPalco');
    if (!c || arrasto) return;
    const linhas = gondolasVistas().flatMap(g => Object.values(doc.gondolas[g]));
    const maior = Math.max(1, ...linhas.map(soma)), n = Math.max(1, ...linhas.map(l => l.length));
    escala = Math.min(2, Math.max(1.05, (c.clientWidth - 40 - n * 6) / maior));
  }

  function desenhaPalco() {
    const c = $('#plPalco');
    if (!c) return;
    calculaEscala();
    c.innerHTML = gondolasVistas().map(g => Object.keys(doc.gondolas[g]).map(l => htmlLinha(g, l, editando())).join('')).join('')
      || '<div class="callout"><div>Nenhuma gôndola com módulos no plano. <a href="#/mapa">Confira a estrutura no mapa</a>.</div></div>';
  }

  function desenhaChips() {
    const el = $('#plChips');
    if (!el) return;
    el.innerHTML = Object.keys(doc.gondolas).map(g => {
      const its = Object.values(doc.gondolas[g]).flat().flatMap(m => m.prateleiras.flatMap(p => p.itens));
      const achou = ver.busca && its.some(casa);
      const cheio = Object.values(doc.gondolas[g]).flat().some(m => sobra(m) > 0);
      return `<button type="button" data-chip="${g}" aria-pressed="${g === ver.g}" class="${achou ? 'achou' : ''}${cheio ? ' cheio' : ''}" title="Gôndola ${g}${D.gondolas[g]?.nome ? ': ' + esc(D.gondolas[g].nome) : ''}${cheio ? ' (há prateleira que não cabe)' : ''}">${g}</button>`;
    }).join('');
  }

  // ---------- painel lateral ----------
  const bt = (acao, rot, extra = '') => `<button type="button" class="sm" data-a="${acao}" ${extra}>${rot}</button>`;
  const passos = (acao, valor, rot) => `<div class="pl-passos">${bt(acao + '-', ico('minus', 14), `aria-label="Menos ${rot}"`)}<output>${valor}</output>${bt(acao + '+', ico('plus', 14), `aria-label="Mais ${rot}"`)}</div>`;

  function desenhaPainel() {
    const el = $('#plPainel');
    if (!el) return;
    const foco = el.contains(document.activeElement) ? document.activeElement.dataset.a || document.activeElement.id : null;
    const x = sel && (sel.tipo === 'mod' ? achaMod(sel.id) : achaItem(sel.id));
    if (!x) {
      el.innerHTML = `<h2>Remanejar módulos</h2>
        <p class="small muted">Arraste a faixa com o endereço para mudar o módulo de posição. Solte sobre o número de outra gôndola para transferi-lo. Selecione um módulo para dividir, juntar ou trocar de lugar.</p>
        <details class="pl-ajuda"><summary>Ajuda de edição e medidas</summary><p class="small muted">Pelo teclado: Tab até o módulo ou produto e use as setas. No produto, + e − mudam as frentes. As medidas são em centímetros; largura é de uma extremidade até a outra e altura é o vão de cada prateleira. O rascunho não muda o estoque.</p></details>
        <label class="f" for="plPadrao">Largura de uma frente sem medida (estimada)</label>
        <div class="pl-cm"><input id="plPadrao" type="number" min="2" max="100" step="0.5" value="${D.larguras.padrao}"><span>cm</span></div>`;
    } else if (sel.tipo === 'mod') {
      const { g, lado, i, lista, m } = x;
      const podeRemover = !m.origem && !m.absorveu.length && m.prateleiras.every(p => p.itens.every(it => copias(it) > 1));
      el.innerHTML = `<h2>Módulo ${g}-${lado}-${i + 1}</h2>
        <p class="small muted">${m.origem ? `Hoje é o ${esc(m.origem)}` : 'Módulo novo'}${m.absorveu.length ? `, junto com ${esc(m.absorveu.join(', '))}` : ''}</p>
        <label class="f" for="plNome">Nome</label><input id="plNome" maxlength="40" value="${esc(m.nome)}" placeholder="ex.: Fantasia">
        <label class="f" for="plLarg">Largura</label><div class="pl-cm"><input id="plLarg" type="number" min="20" max="300" value="${m.largura}"><span>cm</span></div>
        <div class="pl-titulo">Prateleiras <details class="sf-ajuda"><summary aria-label="Ajuda sobre prateleiras">?</summary><p>Conte de cima para baixo. Os botões acrescentam ou retiram a última prateleira. Mova os produtos antes de retirar uma prateleira ocupada. O estoque permanece no mesmo endereço.</p></details></div>
        ${passos('prat', m.prateleiras.length, 'prateleiras')}
        <div class="pl-alturas">${m.prateleiras.map((p,k) => `<label>Altura ${k + 1}<input id="plAlt${k}" data-altura="${k}" type="number" min="10" max="250" step="1" value="${p.altura}"> cm</label>`).join('')}</div>
        <p class="xs muted" aria-live="polite">Altura útil total · ${cm(m.prateleiras.reduce((s,p) => s + p.altura, 0))}</p>
        <label class="f">Mover</label><div class="pl-acoes">${bt('m-esq', 'Para a esquerda', i === 0 ? 'disabled' : '')}${bt('m-dir', 'Para a direita', i === lista.length - 1 ? 'disabled' : '')}</div>
        <label class="f" for="plDest">Levar para</label><select id="plDest"><option value="">Escolha o lado</option>${Object.entries(doc.gondolas).flatMap(([gg, ls]) => Object.keys(ls)
          .filter(l => !(gg === g && l === lado) && ls[l].length < 10).map(l => `<option value="${gg}|${l}">Gôndola ${gg}, ${nLados[l]}</option>`)).join('')}</select>
        <div class="pl-acoes">${bt('trocar', trocando === m.id ? 'Clique no outro módulo' : 'Trocar com outro')}${bt('duplicar', 'Duplicar', lista.length >= 10 ? 'disabled' : '')}
          ${bt('dividir', 'Dividir ao meio', lista.length >= 10 || m.largura < 40 ? 'disabled' : '')}${bt('juntar', 'Juntar com o da direita', i === lista.length - 1 || m.largura + (lista[i + 1]?.largura || 0) > 300 ? 'disabled' : '')}
          ${podeRemover ? bt('remover', 'Remover este módulo') : ''}</div>
        <p class="xs muted">No plano, duplicar distribui os produtos pelas frentes das cópias. O saldo da loja permanece igual até a aplicação.</p>`;
    } else {
      const { it, m, g, lado, i, k } = x, e = estoqueDe(it), medida = D.larguras.produtos[it.ean];
      el.innerHTML = `<h2>${esc(nomeProd(it.ean))}</h2>
        <p class="small muted">${g}-${lado}-${i + 1}, prateleira ${k + 1} de cima. ${e ? `${int(e.qtd)} un. hoje em ${esc(it.de)}, ${esc(e.status)}.` : `Sem estoque em ${esc(it.de)}.`}</p>
        <label class="f">Frentes</label>${passos('frente', it.frentes, 'frentes')}
        <label class="f" for="plProd">Largura de uma frente ${medida ? '' : '<span class="pl-est">estimada</span>'}</label>
        <div class="pl-cm"><input id="plProd" type="number" min="1" max="150" step="0.5" value="${larguraDe(it.ean)}"><span>cm</span></div>
        <label class="f">Prateleira</label><div class="pl-acoes">${bt('i-cima', 'Subir', k === 0 ? 'disabled' : '')}${bt('i-baixo', 'Descer', k === m.prateleiras.length - 1 ? 'disabled' : '')}</div>
        <label class="f">Módulo</label><div class="pl-acoes">${bt('i-esq', 'Para a esquerda', i === 0 ? 'disabled' : '')}${bt('i-dir', 'Para a direita', i === x.lista.length - 1 ? 'disabled' : '')}</div>
        ${copias(it) > 1 ? `<div class="pl-acoes">${bt('tirar', 'Remover esta cópia')}</div>` : ''}`;
    }
    if (sel?.tipo === 'mod' && x) {
      el.querySelector('[data-a="prat-"]').disabled = x.m.prateleiras.length === 1;
      el.querySelector('[data-a="prat+"]').disabled = x.m.prateleiras.length === 10;
    }
    if (foco) (el.querySelector(`[data-a="${foco}"]`) || el.querySelector('#' + CSS.escape(foco)))?.focus();
  }

  function desenhaBarra() {
    const u = $('#plUndo'), r = $('#plRedo');
    if (u) { u.disabled = !undo.length; r.disabled = !redo.length; }
  }
  function estado(txt, ruim) { const el = $('#plSalvo'); if (el) { el.textContent = txt; el.classList.toggle('ruim', !!ruim); } }

  // redesenha e faz cada peça deslizar do lugar antigo para o novo
  function redesenha() {
    const palco = $('#plPalco');
    if (!palco) return;
    const antes = new Map($$('[data-k]', palco).map(e => [e.dataset.k, e.getBoundingClientRect()]));
    const ativo = palco.contains(document.activeElement) ? document.activeElement.closest('[data-k]')?.dataset.k : null;
    const rolagem = $$('.pl-linha', palco).map(e => [e.dataset.row, e.scrollLeft]);
    desenhaPalco(); desenhaPainel(); desenhaBarra(); desenhaChips();
    for (const [row, x] of rolagem) { const el = $(`[data-row="${row}"]`, palco); if (el) el.scrollLeft = x; }
    if (ativo) { const el = $(`[data-k="${CSS.escape(ativo)}"]`, palco); (el?.matches('button') ? el : el?.querySelector('.pl-testeira'))?.focus(); }
    if (semMovimento.matches) return;
    const delta = e => { const a = antes.get(e.dataset.k); if (!a) return null; const d = e.getBoundingClientRect(); return { x: a.left - d.left, y: a.top - d.top }; };
    const feitos = $$('[data-k]', palco).map(e => [e, delta(e)]);
    const deMod = new Map(feitos.filter(([e]) => e.dataset.mod).map(([e, d]) => [e, d]));
    for (const [e, d] of feitos) {
      if (!d) continue;
      const pai = e.dataset.item ? deMod.get(e.closest('.pl-mod')) : null;       // o produto não anda duas vezes junto com o módulo
      const x = d.x - (pai?.x || 0), y = d.y - (pai?.y || 0);
      if (Math.abs(x) > 1 || Math.abs(y) > 1) e.animate([{ transform: `translate(${x}px,${y}px)` }, { transform: 'none' }], { duration: 200, easing: 'cubic-bezier(.22,1,.36,1)' });
    }
  }

  // ---------- alterações, desfazer e salvar ----------
  function mexer(fn) {
    const antes = JSON.stringify(doc);
    if (fn() === false || JSON.stringify(doc) === antes) return false;
    guardar(antes); redesenha();
    return true;
  }
  function guardar(antes) { undo.push(antes); if (undo.length > 100) undo.shift(); redo = []; agendaSalvar(); }
  function volta(de, para) {
    if (!de.length || !editando()) return;
    para.push(JSON.stringify(doc));
    doc = plano().doc = JSON.parse(de.pop());
    if (sel && !(sel.tipo === 'mod' ? achaMod(sel.id) : achaItem(sel.id))) sel = null;
    redesenha(); agendaSalvar();
  }
  function agendaSalvar() { sujo = true; estado('Salvando…'); clearTimeout(timerSalvar); timerSalvar = setTimeout(salva, 400); }
  async function salva() {
    clearTimeout(timerSalvar);
    if (salvando) { await salvando; return sujo ? salva() : undefined; }
    if (!sujo) return;
    const p = plano();
    sujo = false;
    salvando = api(`/api/planograma/${p.id}`, { method: 'PUT', body: { versao: p.versao, doc } })
      .then(r => { p.versao = r.versao; if (!sujo) estado('Salvo'); })
      .catch(async e => {
        if (e.rede) { sujo = true; estado('Sem conexão: não salvo', true); return; }
        toast(e.message, 'bad', 6000);
        if (raiz()) { await carrega(); monta(); }
      })
      .finally(() => { salvando = null; });
    await salvando;
  }

  // ---------- operações (devolvem false quando não dá) ----------
  function moveMod(mid, g, lado, idx) {
    const x = achaMod(mid), dest = doc.gondolas[g]?.[lado];
    if (!x || !dest || (dest !== x.lista && dest.length >= 10)) return false;
    x.lista.splice(x.i, 1);
    dest.splice(Math.max(0, Math.min(dest.length, idx)), 0, x.m);
  }
  function trocaMod(a, b) {
    const x = achaMod(a), y = achaMod(b);
    if (!x || !y || a === b) return false;
    x.lista[x.i] = y.m; y.lista[y.i] = x.m;
  }
  function moveItem(iid, mid, k, idx) {
    const x = achaItem(iid), m = achaMod(mid)?.m, p = m?.prateleiras[k];
    if (!x || !p || (p !== x.p && p.itens.length >= 60)) return false;
    x.p.itens.splice(x.j, 1);
    p.itens.splice(Math.max(0, Math.min(p.itens.length, idx)), 0, x.it);
  }
  function frentes(iid, d) {
    const x = achaItem(iid);
    if (!x) return false;
    x.it.frentes = Math.max(1, Math.min(50, x.it.frentes + d));
  }
  function duplica(mid) {
    const x = achaMod(mid);
    if (!x || x.lista.length >= 10) return false;
    const n = clone(x.m);
    n.id = id('m'); n.origem = null; n.absorveu = [];
    for (const p of n.prateleiras) for (const it of p.itens) it.id = id('i');
    x.lista.splice(x.i + 1, 0, n);
    sel = { tipo: 'mod', id: n.id };
  }
  function divide(mid) {
    const x = achaMod(mid);
    if (!x || x.lista.length >= 10 || x.m.largura < 40) return false;
    const meia = Math.floor(x.m.largura / 2);
    const n = { id: id('m'), nome: '', largura: x.m.largura - meia, origem: null, absorveu: [],
      prateleiras: x.m.prateleiras.map(p => ({ altura: p.altura, itens: p.itens.splice(Math.ceil(p.itens.length / 2)) })) };
    x.m.largura = meia;
    x.lista.splice(x.i + 1, 0, n);
  }
  function junta(mid) {
    const x = achaMod(mid), o = x?.lista[x.i + 1];
    if (!o || x.m.largura + o.largura > 300) return false;
    const m = x.m;
    o.prateleiras.forEach((p, k) => {
      const d = m.prateleiras[k] || (m.prateleiras[k] = { altura: p.altura, itens: [] });
      d.altura = Math.max(d.altura, p.altura);
      for (const it of p.itens) {
        const igual = d.itens.find(a => a.de === it.de && a.ean === it.ean);
        if (igual) igual.frentes = Math.min(50, igual.frentes + it.frentes); else d.itens.push(it);
      }
    });
    m.largura += o.largura;
    m.absorveu.push(...(o.origem ? [o.origem] : []), ...o.absorveu);
    x.lista.splice(x.i + 1, 1);
  }
  function prateleiras(mid, d) {
    const m = achaMod(mid)?.m;
    if (!m) return false;
    if (d > 0) { if (m.prateleiras.length >= 10) return false; m.prateleiras.push({ altura: m.prateleiras.at(-1).altura, itens: [] }); return; }
    if (m.prateleiras.length <= 1) return false;
    if (m.prateleiras.at(-1).itens.length) {
      toast('Mova os produtos da última prateleira antes de retirá-la.', 'bad');
      return false;
    }
    m.prateleiras.pop();
  }

  function acao(a) {
    const s = sel && sel.id;
    const x = sel?.tipo === 'mod' ? achaMod(s) : achaItem(s);
    if (!x) return;
    if (a === 'trocar') { trocando = trocando ? null : s; redesenha(); return; }
    const feitas = {
      'prat-': () => prateleiras(s, -1), 'prat+': () => prateleiras(s, 1),
      'm-esq': () => moveMod(s, x.g, x.lado, x.i - 1), 'm-dir': () => moveMod(s, x.g, x.lado, x.i + 1),
      duplicar: () => duplica(s), dividir: () => divide(s), juntar: () => junta(s),
      remover: () => { x.lista.splice(x.i, 1); sel = null; },
      'frente-': () => frentes(s, -1), 'frente+': () => frentes(s, 1),
      'i-cima': () => moveItem(s, x.m.id, x.k - 1, 99), 'i-baixo': () => moveItem(s, x.m.id, x.k + 1, 99),
      'i-esq': () => moveItem(s, x.lista[x.i - 1].id, Math.min(x.k, x.lista[x.i - 1].prateleiras.length - 1), 99),
      'i-dir': () => moveItem(s, x.lista[x.i + 1].id, Math.min(x.k, x.lista[x.i + 1].prateleiras.length - 1), 0),
      tirar: () => { x.p.itens.splice(x.j, 1); sel = null; },
    };
    if (feitas[a]) mexer(feitas[a]);
  }

  function seleciona(tipo, sid) {
    if (tipo === 'mod' && trocando && trocando !== sid) {
      const a = trocando; trocando = null; sel = { tipo: 'mod', id: a };
      mexer(() => trocaMod(a, sid));
      return;
    }
    sel = { tipo, id: sid };
    $$('#plPalco .sel').forEach(e => e.classList.remove('sel'));
    $(`#plPalco [data-k="${CSS.escape(sid)}"]`)?.classList.add('sel');
    desenhaPainel();
  }

  // ---------- arrastar (Pointer Events) ----------
  let semClique = false;
  function aperta(e) {
    if (!e.isPrimary || e.button !== 0 || !raiz() || !editando()) return;
    const item = e.target.closest('#plPalco [data-item]');
    const testeira = !item && e.target.closest('#plPalco [data-testeira]');
    if (!item && !testeira) return;
    arrasto = { tipo: item ? 'item' : 'mod', id: item ? item.dataset.item : testeira.dataset.testeira, x: e.clientX, y: e.clientY, ligado: false, pid: e.pointerId };
  }
  function arrasta(e) {
    const a = arrasto;
    if (!a || e.pointerId !== a.pid) return;
    if (!raiz()) return solta(null, true);
    if (!a.ligado) {
      if (Math.hypot(e.clientX - a.x, e.clientY - a.y) < 6) return;
      const el = $(`#plPalco [data-k="${CSS.escape(a.id)}"]`);
      if (!el) { arrasto = null; return; }
      const r = el.getBoundingClientRect();
      a.ligado = true; a.antes = JSON.stringify(doc); a.dx = a.x - r.left; a.dy = a.y - r.top; a.vista = ver.g;
      a.fantasma = el.cloneNode(true);
      a.fantasma.removeAttribute('data-k'); a.fantasma.classList.add('pl-fantasma');
      a.fantasma.style.height = r.height + 'px';
      raiz().appendChild(a.fantasma);
      raiz().classList.add('arrastando');
      el.classList.add('origem');
    }
    e.preventDefault();
    a.fantasma.style.transform = `translate(${e.clientX - a.dx}px,${e.clientY - a.dy}px)`;
    if (e.clientY < 90) window.scrollBy(0, -14); else if (e.clientY > innerHeight - 50) window.scrollBy(0, 14);
    const alvo = document.elementFromPoint(e.clientX, e.clientY);
    const chip = a.tipo === 'mod' ? alvo?.closest('[data-chip]') : null;
    if (chip?.dataset.chip !== a.chip) {
      clearTimeout(a.espera); $$('.pl-chips .alvo').forEach(c => c.classList.remove('alvo'));
      a.chip = chip?.dataset.chip;
      if (chip) {
        chip.classList.add('alvo');
        // parado em cima do número, a gôndola abre para soltar na posição exata
        a.espera = setTimeout(() => { if (arrasto === a) { ver.g = a.chip; redesenha(); marcaOrigem(); $(`[data-chip="${a.chip}"]`)?.classList.add('alvo'); } }, 700);
      }
    }
    if (chip) return;
    let mudou = false;
    const antes = JSON.stringify(doc);
    if (a.tipo === 'mod') {
      const linha = alvo?.closest('.pl-linha');
      if (!linha) return;
      linha.scrollLeft += e.clientX > linha.getBoundingClientRect().right - 40 ? 14 : e.clientX < linha.getBoundingClientRect().left + 40 ? -14 : 0;
      const [g, lado] = linha.dataset.row.split('|');
      // posição calculada pelas larguras, não pela tela: assim o módulo não fica pulando enquanto os outros deslizam
      // vale o meio da peça arrastada, não o dedo
      const x = e.clientX - a.dx + achaMod(a.id).m.largura * escala / 2 - linha.getBoundingClientRect().left + linha.scrollLeft - 8;
      let idx = 0, ini = 0;
      for (const m of doc.gondolas[g][lado]) {
        if (m.id === a.id) continue;
        if (x > ini + m.largura * escala / 2) idx++;
        ini += m.largura * escala + 6;
      }
      const atual = achaMod(a.id);
      if (atual.g === g && atual.lado === lado && atual.i === idx) return;
      mudou = moveMod(a.id, g, lado, idx) !== false;
    } else {
      const prat = alvo?.closest('[data-shelf]');
      if (!prat) return;
      const [mid, k] = prat.dataset.shelf.split('|');
      const idx = $$('[data-item]', prat).filter(el => el.dataset.item !== a.id).filter(el => { const r = el.getBoundingClientRect(); return e.clientX > r.left + r.width / 2; }).length;
      const atual = achaItem(a.id);
      if (atual.m.id === mid && atual.k === +k && atual.j === idx) return;
      mudou = moveItem(a.id, mid, +k, idx) !== false;
    }
    if (mudou && JSON.stringify(doc) !== antes) { redesenha(); marcaOrigem(); }
  }
  const marcaOrigem = () => $(`#plPalco [data-k="${CSS.escape(arrasto.id)}"]`)?.classList.add('origem');

  function solta(e, cancela) {
    const a = arrasto;
    if (!a || (e && e.pointerId !== a.pid)) return;
    arrasto = null;
    if (!a.ligado) return;
    clearTimeout(a.espera); a.fantasma.remove(); raiz()?.classList.remove('arrastando');
    semClique = true; setTimeout(() => { semClique = false; }, 0);
    if (cancela) { doc = plano().doc = JSON.parse(a.antes); ver.g = a.vista; redesenha(); return; }
    if (a.chip) {                                              // solto em cima do número: vai para o fim daquela gôndola
      const x = achaMod(a.id), lados = doc.gondolas[a.chip];
      const lado = lados[x.lado] ? x.lado : Object.keys(lados)[0];
      if (x.g !== a.chip && moveMod(a.id, a.chip, lado, 99) === false) toast('Esse lado já tem 10 módulos.', 'bad');
      ver.g = a.chip;
    }
    sel = { tipo: a.tipo, id: a.id };
    if (JSON.stringify(doc) !== a.antes) guardar(a.antes);
    redesenha();
  }

  // ---------- teclado ----------
  function tecla(e) {
    if (!raiz() || !D || !editando() || document.querySelector('dialog[open]')) return;
    if (e.key === 'Escape') { if (arrasto) solta(null, true); else if (trocando) { trocando = null; redesenha(); } return; }
    const digitando = e.target.closest?.('input, select, textarea');
    if (!digitando && (e.ctrlKey || e.metaKey)) {
      const k = e.key.toLowerCase();
      if (k === 'z' && !e.shiftKey) { e.preventDefault(); volta(undo, redo); }
      else if (k === 'y' || (k === 'z' && e.shiftKey)) { e.preventDefault(); volta(redo, undo); }
      return;
    }
    const item = e.target.closest?.('#plPalco [data-item]'), testeira = e.target.closest?.('#plPalco [data-testeira]');
    if (digitando || (!item && !testeira)) return;
    const seta = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[e.key];
    const mais = e.key === '+' || e.key === '=', menos = e.key === '-';
    if (!seta && !(item && (mais || menos))) return;
    e.preventDefault();
    if (item) {
      const iid = item.dataset.item;
      sel = { tipo: 'item', id: iid };
      if (!seta) return void (mexer(() => frentes(iid, mais ? 1 : -1)) || desenhaPainel());
      const x = achaItem(iid), [dx, dy] = seta;
      if (dy) mexer(() => moveItem(iid, x.m.id, x.k + dy, 99));
      else if (x.j + dx >= 0 && x.j + dx < x.p.itens.length) mexer(() => moveItem(iid, x.m.id, x.k, x.j + dx));
      else { const v = x.lista[x.i + dx]; if (v) mexer(() => moveItem(iid, v.id, Math.min(x.k, v.prateleiras.length - 1), dx > 0 ? 0 : 99)); }
    } else {
      const mid = testeira.dataset.testeira, x = achaMod(mid), [dx, dy] = seta;
      sel = { tipo: 'mod', id: mid };
      if (dx) mexer(() => moveMod(mid, x.g, x.lado, x.i + dx));
      else {   // cima e baixo percorrem os lados das gôndolas que estão na tela
        const faces = gondolasVistas().flatMap(g => Object.keys(doc.gondolas[g]).map(l => [g, l]));
        const f = faces[faces.findIndex(([g, l]) => g === x.g && l === x.lado) + dy];
        if (f) mexer(() => moveMod(mid, f[0], f[1], x.i));
      }
      desenhaPainel();
    }
  }

  // ---------- lista de mudanças ----------
  const TITULOS = { novo: 'Montar', modulo: 'Mover módulos inteiros', produto: 'Passar produtos', arrumar: 'Arrumar prateleiras', retirar: 'Desmontar' };

  function htmlPasso(m) {
    const p = plano(), f = p.feitos[m.chave];
    const n = m.tipo === 'modulo' ? m.produtos.length : 0;       // a lista completa fica em "Ver módulo" e na folha
    const det = m.tipo === 'modulo' ? (n ? `Vai com ${n} ${n > 1 ? 'produtos' : 'produto'}, ${int(m.produtos.reduce((t, x) => t + x.qtd, 0))} un.` : 'Módulo vazio')
      : m.nome ? `<b>${esc(m.nome)}</b>${m.tipo === 'produto' ? `, ${int(m.qtd)} un.` : ''}` : '';
    return `<li class="pl-passo${f ? ' feito' : ''}">
      <label><input type="checkbox" data-feito="${esc(m.chave)}" ${f ? 'checked' : ''}><span><span class="pl-txt">${esc(m.texto)}</span>
        <span class="pl-det">${det}</span>${f ? `<span class="xs muted">Feito por ${esc(f.por || '?')} em ${brDataHora(f.em)}</span>` : ''}</span></label>
      ${m.modulo && achaMod(m.modulo) ? `<button type="button" class="sm subtle" data-ver="${esc(m.chave)}" aria-expanded="${ver.aberto === m.chave}">${ver.aberto === m.chave ? 'Fechar' : 'Ver módulo'}</button>` : ''}
      ${ver.aberto === m.chave ? `<div class="pl-mini" data-mini="${esc(m.modulo)}"></div>` : ''}</li>`;
  }

  function htmlLista() {
    const p = plano(), n = p.mudancas.length, ok = p.mudancas.filter(m => p.feitos[m.chave]).length;
    const grupos = Object.keys(TITULOS).map(t => [t, p.mudancas.filter(m => m.tipo === t)]).filter(([, l]) => l.length);
    return `<div class="pl-lista"><div class="pl-progresso"><b>${ok} de ${n} feitos</b><progress max="${Math.max(1, n)}" value="${ok}"></progress></div>
      <p class="xs muted">Endereços de antes à esquerda, novos à direita. Prateleiras contadas de cima para baixo.</p>
      ${grupos.map(([t, l]) => `<h3>${TITULOS[t]}</h3><ol>${l.map(htmlPasso).join('')}</ol>`).join('')}</div>`;
  }

  // um módulo desenhado na largura que couber
  function desenhaModulo(el, mid) {
    const x = achaMod(mid);
    if (!el || !x) return;
    const velha = escala;
    escala = Math.min(2.4, el.clientWidth / x.m.largura);
    el.innerHTML = htmlMod(x.m, `${x.g}-${x.lado}-${x.i + 1}`, false) +
      `<ul class="pl-conteudo">${x.m.prateleiras.map((p, k) => p.itens.map(it => `<li><i style="--c:${esc(cor(it))}"></i><span>${esc(nomeProd(it.ean))}<small>Prateleira ${k + 1}, ${it.frentes} ${it.frentes > 1 ? 'frentes' : 'frente'}${estoqueDe(it) ? `, ${int(estoqueDe(it).qtd)} un., ${esc(estoqueDe(it).status)}` : ''}</small></span></li>`).join('')).join('') || '<li><span class="muted">Módulo sem produtos</span></li>'}</ul>`;
    escala = velha;
  }

  function htmlLeitor() {
    const gs = Object.keys(doc.gondolas).filter(g => Object.values(doc.gondolas[g]).some(ms => ms.length));
    if (!gs.length) return '<div class="pl-leitor"><h3>Ver um módulo</h3><p class="muted">Este plano não contém módulos de gôndola. Áreas livres e pallets são vistos no <a href="#/mapa">mapa da loja</a>.</p></div>';
    if (!gs.includes(ver.mg)) ver.mg = gs[0];
    const lados = Object.keys(doc.gondolas[ver.mg]).filter(l => doc.gondolas[ver.mg][l].length);
    if (!lados.includes(ver.ml)) ver.ml = lados[0];
    const lista = doc.gondolas[ver.mg][ver.ml];
    ver.mi = Math.max(0, Math.min(ver.mi, lista.length - 1));
    return `<div class="pl-leitor"><h3>Ver um módulo</h3>
      <div class="pl-sel"><select id="plMg" aria-label="Gôndola">${gs.map(g => `<option value="${g}" ${g === ver.mg ? 'selected' : ''}>Gôndola ${g}${D.gondolas[g]?.nome ? ' — ' + esc(D.gondolas[g].nome) : ''}</option>`).join('')}</select>
        <select id="plMl" aria-label="Lado">${lados.map(l => `<option value="${l}" ${l === ver.ml ? 'selected' : ''}>${nLados[l]}</option>`).join('')}</select></div>
      <div class="pl-pager"><button type="button" data-pag="-1" ${ver.mi === 0 ? 'disabled' : ''}>Anterior</button><span>Módulo ${lista.length ? ver.mi + 1 : 0} de ${lista.length}</span><button type="button" data-pag="1" ${ver.mi >= lista.length - 1 ? 'disabled' : ''}>Próximo</button></div>
      <details class="pl-ajuda"><summary>Como ler o módulo?</summary><p class="small muted">Escolha a gôndola e o lado; avançar ou voltar percorre só os módulos desse lado. As prateleiras são contadas de cima para baixo. O número de frentes mostra o espaço reservado ao produto, não a quantidade em estoque.</p></details>
      <div class="pl-mini" data-mini="${esc(lista[ver.mi]?.id || '')}"></div></div>`;
  }

  // ---------- telas ----------
  const SITUACAO = { rascunho: 'Rascunho', publicado: 'Publicado', aplicado: 'Aplicado na loja' };

  function monta() {
    const el = raiz();
    if (!el) return;
    const p = plano(), leitura = celular.matches || !D.admin;
    el.classList.toggle('leitura', leitura);
    if (!p) {
      el.innerHTML = `<div class="card pl-vazio">${ico('layers', 34)}<h2>${D.admin ? 'Planejar o espaço da loja' : 'Nada para mudar agora'}</h2>
        <p class="muted">${D.admin ? (celular.matches ? 'Crie o plano no computador. Depois de publicado, consulte aqui os módulos e marque cada mudança no corredor.' : 'Remaneje módulos entre gôndolas, confira as medidas e imprima a lista de mudanças. O rascunho usa a distribuição atual e preserva o estoque.') : 'Quando o gerente publicar um layout, a lista de mudanças aparece aqui.'}</p>
        ${D.admin && !celular.matches ? '<button type="button" class="primary" data-a="criar">Criar plano de espaço</button>' : ''}
        <div class="pl-resumo pl-distribuicao"><strong>Distribuição atual</strong>
          <p>${new Set(Object.keys(D.estoque || {}).map(k => k.split('|')[0]).filter(Boolean)).size} endereços com estoque · ${Object.keys(D.produtos || {}).length} produtos com estoque</p>
          <a href="#/mapa">Ver mapa da loja →</a></div></div>`;
      return;
    }
    const quando = p.status === 'publicado' ? `em ${brDataHora(p.publicado_em)}` : p.status === 'aplicado' ? `em ${brDataHora(p.aplicado_em)}` : '';
    const suspenso = D.plano_suspenso === true;
    const acoes = acoesDoPlano(p, suspenso);
    const topo = `<div class="pl-topo"><span class="pl-sit ${p.status}">${SITUACAO[p.status]} ${quando}</span>${editando() ? '<span id="plSalvo" class="pl-salvo" role="status">Salvo</span>' : ''}<span class="pl-grow"></span>${acoes}</div>
      <section class="pl-resumo" aria-label="Planejamento do espaço"><strong>Plano de espaço · Remanejamento de módulos</strong>
        <p role="status">${situacaoEstoque(p, suspenso)}</p></section>`;

    if (celular.matches && p.status === 'rascunho') {
      el.innerHTML = topo + '<div class="callout">' + ico('info') + '<div>Rascunho em edição no computador. A lista de mudanças aparece aqui depois de publicada.</div></div>' + htmlLeitor();
    } else if (leitura) {
      el.innerHTML = topo + htmlLista() + htmlLeitor();
    } else {
      el.innerHTML = `${topo}
        <div class="pl-barra">
          ${editando() ? `<button type="button" class="icon" id="plUndo" data-a="desfazer" title="Desfazer (Ctrl+Z)" aria-label="Desfazer">${ico('undo')}</button><button type="button" class="icon pl-espelho" id="plRedo" data-a="refazer" title="Refazer (Ctrl+Y)" aria-label="Refazer">${ico('undo')}</button>` : ''}
          <div class="seg" role="group" aria-label="Cores">${['validade', 'marca'].map(c => `<button type="button" data-cores="${c}" aria-pressed="${ver.cores === c}">Cor por ${c}</button>`).join('')}</div>
          <input id="plBusca" type="search" placeholder="Buscar produto ou marca" aria-label="Buscar produto" value="${esc(ver.busca)}">
          <select id="plG2" aria-label="Ver outra gôndola junto"><option value="">Ver outra gôndola junto</option>${Object.keys(doc.gondolas).map(g => `<option value="${g}" ${g === ver.g2 ? 'selected' : ''}>Junto: gôndola ${g}</option>`).join('')}</select>
        </div>
        <nav class="pl-chips" id="plChips" aria-label="Gôndolas"></nav>
        <div class="pl-area${editando() ? ' editavel' : ''}"><div id="plPalco" class="pl-palco"></div>${editando() ? '<aside id="plPainel" class="card pl-painel" aria-label="Detalhes"></aside>' : ''}</div>
        ${p.status === 'rascunho' ? '' : htmlLista()}`;
      desenhaPalco(); desenhaPainel(); desenhaBarra(); desenhaChips();
    }
    if (p.status !== 'rascunho') el.insertAdjacentHTML('beforeend', htmlFolha());
    $$('[data-mini]', el).forEach(m => desenhaModulo(m, m.dataset.mini));
  }

  function acoesDoPlano(p, suspenso) {
    return !D.admin || celular.matches ? '' : {
      rascunho: '<button type="button" class="subtle" data-a="descartar">Descartar</button><button type="button" class="primary" data-a="publicar">Publicar</button>',
      publicado: `<button type="button" class="subtle" data-a="descartar">Descartar</button><button type="button" data-a="reabrir">Voltar a editar</button><button type="button" class="${suspenso ? 'primary' : ''}" data-a="imprimir">${ico('printer')} Imprimir plano</button>${suspenso ? '' : '<button type="button" class="primary" data-a="aplicar">Aplicar na loja</button>'}`,
      aplicado: `<button type="button" class="${suspenso ? 'primary' : ''}" data-a="imprimir">${ico('printer')} Imprimir plano</button>${suspenso ? '' : `<button type="button" data-a="estornar">${ico('undo')} Estornar</button>`}<button type="button" class="primary" data-a="criar">Novo rascunho</button>`,
    }[p.status];
  }

  function situacaoEstoque(p, suspenso) {
    const texto = p.status === 'aplicado' ? 'Plano aplicado ao estoque.' : p.status === 'publicado'
      ? 'Plano publicado. Publicar e marcar tarefas não altera os saldos nem os endereços do estoque.'
      : 'Simule a ocupação e remaneje módulos. O rascunho não altera o estoque.';
    return texto + (suspenso ? ' Aplicação e estorno suspensos.' + (p.status === 'publicado' ? ' Aguarde a liberação antes de mover os produtos.' : '') : '');
  }

  function htmlFolha() {
    const p = plano();
    return `<div class="pl-folha"><h1>Plano de espaço · Remanejamento de módulos</h1><p>Plano ${p.id}, publicado em ${brDataHora(p.publicado_em)} por ${esc(p.publicado_por || '?')}. Prateleiras contadas de cima para baixo.</p>
      <p><strong>${situacaoEstoque(p, D.plano_suspenso === true)}</strong></p>
      <table><thead><tr><th>Nº</th><th>O que fazer</th><th>Produto e quantidade</th><th>Feito</th></tr></thead><tbody>
      ${p.mudancas.map((m, i) => `<tr><td>${i + 1}</td><td>${esc(m.texto)}</td><td>${m.tipo === 'modulo' ? m.produtos.map(x => `${esc(x.nome)} (${int(x.qtd)})`).join('<br>') : esc(m.nome || '')}${m.tipo === 'produto' ? ` (${int(m.qtd)})` : ''}</td><td>${p.feitos[m.chave] ? esc(p.feitos[m.chave].por || 'sim') : ''}</td></tr>`).join('')}
      </tbody></table></div>`;
  }

  // ---------- confirmação ----------
  function confirma(titulo, texto, ok) {
    return new Promise(resolve => {
      const d = document.createElement('dialog');
      d.innerHTML = `<form method="dialog"><h2>${esc(titulo)}</h2><p class="small" style="margin-top:8px">${texto}</p><menu><button value="">Cancelar</button><button value="ok" class="primary">${esc(ok)}</button></menu></form>`;
      const fim = v => { d.close(); d.remove(); resolve(v); };                 // não depende do evento "close", que atrasa em aba sem foco
      d.querySelector('form').addEventListener('submit', e => { e.preventDefault(); fim(e.submitter?.value === 'ok'); });
      d.addEventListener('cancel', () => fim(false));
      document.body.appendChild(d); d.showModal();
    });
  }

  async function fluxo(a) {
    const p = plano(), url = p && `/api/planograma/${p.id}`;
    const post = (u, body = {}) => api(u, { method: 'POST', body });
    if (a === 'imprimir') return window.SFApp ? toast('Para imprimir, abra esta tela no computador da loja.', '', 6000) : window.print();   // no app, window.print não faz nada
    if (a === 'criar') await post('/api/planograma');
    if (a === 'publicar') {
      await salva();
      if (sujo) return toast('Ainda há alterações sem salvar. Confira a conexão.', 'bad');
      const cheios = todosMods().filter(m => sobra(m) > 0).map(m => { const x = achaMod(m.id); return `${x.g}-${x.lado}-${x.i + 1}`; });
      if (!await confirma('Publicar o layout?', `A equipe recebe a lista de mudanças. O estoque não muda.${cheios.length ? ` <b>Atenção: em ${esc(cheios.join(', '))} os produtos não cabem na largura do módulo.</b>` : ''}`, 'Publicar')) return;
      await post(url + '/publicar', { versao: p.versao });
      toast('Publicado. O estoque não mudou.', 'ok');
    }
    if (a === 'reabrir') await post(url + '/reabrir');
    if (a === 'descartar') {
      if (!await confirma('Descartar este layout?', 'O plano sai da tela. O estoque não muda.', 'Descartar')) return;
      await post(url + '/descartar');
    }
    if (a === 'aplicar') {
      let prev = await api(url + '/previa');
      for (;;) {
        const n = prev.lotes;
        if (!await confirma('Aplicar na loja?', `${prev.mudou ? '<b>O estoque mudou depois da publicação; os números abaixo são os de agora.</b> ' : ''}<b>${int(n)} ${n === 1 ? 'lote vai mudar' : 'lotes vão mudar'} de endereço</b> (${int(prev.unidades)} unidades). O saldo de cada produto não muda. Dá para estornar.`, `Aplicar ${int(n)} ${n === 1 ? 'lote' : 'lotes'}`)) return;
        try { await post(url + '/aplicar', { assinatura: prev.assinatura }); break; }
        catch (e) { if (e.status === 409 && e.dados?.assinatura) { prev = e.dados; continue; } throw e; }
      }
      toast('Aplicado: os endereços dos lotes foram atualizados.', 'ok');
    }
    if (a === 'estornar') {
      if (!await confirma('Estornar a aplicação?', 'Os lotes voltam para os endereços de antes. O que entrou ou saiu depois continua valendo.', 'Estornar')) return;
      await post(url + '/estornar');
      toast('Estornado: os endereços voltaram.', 'ok');
    }
    await carrega(); monta();
  }

  // ---------- eventos ----------
  async function clique(e) {
    if (semClique) return;
    const t = e.target;
    const b = t.closest('[data-a]');
    if (b) {
      if (b.dataset.a === 'desfazer') return volta(undo, redo);
      if (b.dataset.a === 'refazer') return volta(redo, undo);
      if (b.closest('#plPainel')) return acao(b.dataset.a);
      b.disabled = true;
      try { await fluxo(b.dataset.a); }
      catch (err) { toast(err.message, 'bad', 6000); await carrega(); monta(); }
      finally { b.disabled = false; }
      return;
    }
    const chip = t.closest('[data-chip]');
    if (chip) { ver.g = chip.dataset.chip; sel = null; return redesenha(); }
    const c = t.closest('[data-cores]');
    if (c) { ver.cores = c.dataset.cores; lsSet('pl.cores', ver.cores); $$('[data-cores]').forEach(x => x.setAttribute('aria-pressed', x.dataset.cores === ver.cores)); return redesenha(); }
    const v = t.closest('[data-ver]');
    if (v) { ver.aberto = ver.aberto === v.dataset.ver ? null : v.dataset.ver; monta(); $(`[data-ver="${CSS.escape(v.dataset.ver)}"]`)?.focus(); return; }
    const pg = t.closest('[data-pag]');
    if (pg) { ver.mi += +pg.dataset.pag; return monta(); }
    if (!editando()) return;
    const item = t.closest('#plPalco [data-item]');
    if (item) return seleciona('item', item.dataset.item);
    const mod = t.closest('#plPalco [data-mod]');
    if (mod) return seleciona('mod', mod.dataset.mod);
  }

  async function mudou(e) {
    const t = e.target;
    try {
      if (t.dataset.feito !== undefined) {
        const p = plano(), chave = t.dataset.feito, feito = t.checked;
        try { await api(`/api/planograma/${p.id}/feito`, { method: 'POST', body: { chave, feito } }); }
        catch (err) { t.checked = !feito; throw err; }
        if (feito) p.feitos[chave] = { por: S.op, em: new Date().toISOString() }; else delete p.feitos[chave];
        const y = window.scrollY; monta(); window.scrollTo(0, y);
        return $(`[data-feito="${CSS.escape(chave)}"]`)?.focus({ preventScroll: true });
      }
      if (t.id === 'plMg') { ver.mg = t.value; ver.mi = 0; return monta(); }
      if (t.id === 'plMl') { ver.ml = t.value; ver.mi = 0; return monta(); }
      if (t.id === 'plG2') { ver.g2 = t.value; return redesenha(); }
      if (t.dataset.altura !== undefined) {
        const v = t.valueAsNumber;
        if (!Number.isInteger(v) || v < 10 || v > 250) { toast('Use uma altura inteira de 10 a 250 cm.', 'bad'); return desenhaPainel(); }
        return void mexer(() => { achaMod(sel.id).m.prateleiras[+t.dataset.altura].altura = v; });
      }
      if (t.id === 'plNome') return void mexer(() => { achaMod(sel.id).m.nome = t.value.trim(); });
      if (t.id === 'plLarg') { const v = +t.value; if (!(v >= 20 && v <= 300)) { toast('Largura do módulo: de 20 a 300 cm.', 'bad'); return desenhaPainel(); } return void mexer(() => { achaMod(sel.id).m.largura = v; }); }
      if (t.id === 'plDest' && t.value) { const [g, l] = t.value.split('|'), mid = sel.id; if (!gondolasVistas().includes(g)) ver.g2 = g; const s2 = $('#plG2'); if (s2) s2.value = ver.g2; return void mexer(() => moveMod(mid, g, l, 99)); }
      if (t.id === 'plProd' || t.id === 'plPadrao') {
        const body = t.id === 'plPadrao' ? { padrao: t.value } : { ean: achaItem(sel.id).it.ean, cm: t.value };
        D.larguras = await api('/api/planograma/larguras', { method: 'PUT', body });
        redesenha();
      }
    } catch (err) { toast(err.message, 'bad', 5000); desenhaPainel(); }
  }

  function digita(e) {
    if (e.target.id !== 'plBusca') return;
    ver.busca = e.target.value.trim();
    desenhaPalco(); desenhaChips();
  }
  function enterBusca(e) {
    if (e.target.id !== 'plBusca' || e.key !== 'Enter') return;
    // Enter pula para a próxima gôndola que tem o produto
    const gs = Object.keys(doc.gondolas).filter(g => Object.values(doc.gondolas[g]).flat().some(m => m.prateleiras.some(p => p.itens.some(casa))));
    if (!gs.length) return toast('Nenhum produto com esse nome no layout.');
    ver.g = gs[(gs.indexOf(ver.g) + 1) % gs.length];
    redesenha();
  }

  window.addEventListener('pointermove', arrasta, { passive: false });
  window.addEventListener('pointerup', e => solta(e, false));
  window.addEventListener('pointercancel', e => solta(e, true));
  document.addEventListener('keydown', tecla);
  celular.addEventListener('change', () => { if (raiz() && D) monta(); });
  let tempo = null;
  window.addEventListener('resize', () => { clearTimeout(tempo); tempo = setTimeout(() => { if (raiz() && D && plano()) { desenhaPalco(); $$('.pl [data-mini]').forEach(m => desenhaModulo(m, m.dataset.mini)); } }, 150); });

  PAGINAS.planograma = async () => {
    if (sujo || salvando) await salva();
    try { await carrega(); }
    catch (e) {
      if (e.status !== 404) throw e;                                     // servidor de versão anterior ao Layout
      return `<div class="callout">${ico('layers')}<div><b>O Layout ainda não funciona nesta loja</b><p style="margin:4px 0 0">O servidor dela está numa versão anterior. O Layout abre sozinho quando o servidor for atualizado; as outras telas continuam funcionando.</p></div></div>`;
    }
    return '<div class="pl"></div>';
  };
  PAGINAS.planograma.ligar = () => {
    const el = raiz();
    if (!el) return;
    el.addEventListener('pointerdown', aperta);
    el.addEventListener('click', clique);
    el.addEventListener('change', mudou);
    el.addEventListener('input', digita);
    el.addEventListener('keydown', enterBusca);
    monta();
  };
})();
