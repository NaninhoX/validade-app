'use strict';
const S = { identificado: false, login: false, usuario: null, admin: true, op: 'LOCAL', ops: [], cfg: null, resumo: null };
const ROTAS = {
  missoes: { titulo: 'Missões do dia', sub: () => 'Retiradas e conferências por risco' },
  retiradas: { titulo: 'Retiradas', sub: () => 'Vencidos e itens que vencem hoje' },
  geral: { titulo: 'Visão geral', sub: () => `Hoje, ${new Date().toLocaleDateString('pt-BR', { weekday: 'long', day: 'numeric', month: 'long' })}` },
  mapa: { titulo: 'Mapa da loja', sub: () => 'Calor por gôndola, lado e prateleira' },
  planograma: { titulo: 'Layout da loja', sub: () => 'Planejar espaço e remanejar módulos' },
  coletor: { titulo: 'Coletor', sub: () => 'Receber, conferir, dar baixa e buscar' },
  estoque: { titulo: 'Estoque', sub: () => 'Todos os lotes em loja' },
  mov: { titulo: 'Movimentações', sub: () => 'Tudo que o coletor e o painel registraram' },
  aprender: { titulo: 'Aprendizado', sub: () => 'O que o app previu, o que se achou e o que melhorou' },
  config: { titulo: 'Configurações', sub: () => 'Regras, equipe e dados' },
  conferencias: { titulo: 'Conferências', sub: () => 'Recebimento, validade e contagem' },
  conferencia: { titulo: 'Conferência', sub: () => 'Leia os códigos de barras em sequência' },
  tv: { titulo: 'Modo TV', sub: () => 'Painel para deixar aberto numa tela da loja' },
  folha: { titulo: 'Importar folha', sub: () => 'Foto da folha de papel para lançar lotes' },
};
const view = $('#view');
let token = 0;

// ---------- diálogo ----------
function dialogo({ titulo, sub, campos, ok = 'Confirmar' }) {
  return new Promise(resolve => {
    const dlg = $('#dlg');
    $('#dlgTitulo').textContent = titulo; $('#dlgSub').textContent = sub || ''; $('#dlgOk').textContent = ok;
    $('#dlgCampos').innerHTML = campos.map(c => `<div class="field"><label class="f" for="d_${c.id}">${esc(c.label)}</label>${
      c.tipo === 'select' ? `<select id="d_${c.id}">${c.opcoes.map(o => `<option>${esc(o)}</option>`).join('')}</select>`
        : `<input id="d_${c.id}" type="${c.tipo || 'text'}" ${c.min !== undefined ? `min="${c.min}"` : ''} value="${esc(c.valor ?? '')}" ${c.inputmode ? `inputmode="${c.inputmode}"` : ''} autocomplete="off">`}${c.dica ? `<div class="xs muted" id="h_${c.id}" style="margin-top:5px"></div>` : ''}</div>`).join('');
    campos.filter(c => c.dica).forEach(c => { const el = $('#d_' + c.id), h = $('#h_' + c.id); const f = () => { h.textContent = c.dica(el.value); }; el.addEventListener('input', f); f(); });
    const fim = v => { dlg.close(); resolve(v); };
    $('#dlgCancel').onclick = () => fim(null);
    $('#dlgForm').onsubmit = e => { e.preventDefault(); fim(Object.fromEntries(campos.map(c => [c.id, $('#d_' + c.id).value]))); };
    dlg.addEventListener('cancel', () => resolve(null), { once: true });
    dlg.showModal();
    const f0 = $('#d_' + campos[0].id); f0.focus(); if (f0.select) f0.select();
  });
}

async function enviar(body, msg, mudou) {
  try {
    const r = await api('/api/leituras', { method: 'POST', body: { client_id: uuid(), operador: S.op, ...body } });
    toast(msg + (r.avisos?.length ? ' — ' + r.avisos.join(' · ') : ''), 'ok', 4500);
    return true;
  } catch (e) {
    const velha = mudou && e.status === 409;
    toast(velha && /saldo mudou/i.test(e.message) ? mudou : e.message, 'bad', 5000);
    return velha;                                   // tela velha: quem chamou recarrega a lista
  }
}

// ---------- casca ----------
function pintaNav(nome) {
  if (nome === 'conferencia') nome = 'conferencias';
  $$('.nav[data-r], .sheet-item[data-r]').forEach(a => { if (a.dataset.r === nome) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current'); });
  const sec = ['mov', 'config', 'conferencias', 'aprender'].includes(nome);
  const mb = $('#maisBtn'); if (sec) mb.setAttribute('aria-current', 'page'); else mb.removeAttribute('aria-current');
  movePilula();
}
// marcador do menu lateral: desliza até o item ativo (só no menu lateral; no celular o menu é a barra de baixo)
function movePilula(sem) {
  const p = $('#pilula'), side = $('.side'), a = $('.side .nav[aria-current=page]');
  if (!p || !side) return;
  if (!a || a.offsetParent === null || getComputedStyle(p).display === 'none') { p.classList.remove('on'); side.classList.remove('com-pilula'); return; }
  const primeira = !p.classList.contains('on');
  p.classList.toggle('parada', !!sem || primeira);
  p.style.setProperty('--py', a.offsetTop + 'px'); p.style.height = a.offsetHeight + 'px';
  if (primeira) { void p.offsetWidth; p.classList.add('on'); requestAnimationFrame(() => p.classList.remove('parada')); }
  side.classList.add('com-pilula');
}
window.addEventListener('resize', () => movePilula(true));
if (document.fonts && document.fonts.ready) document.fonts.ready.then(() => movePilula(true));
function fechaMais() { $('#maisSheet').hidden = true; $('#maisBack').hidden = true; $('#maisBtn').setAttribute('aria-expanded', 'false'); }
function alternaMais() { const abre = $('#maisSheet').hidden; $('#maisSheet').hidden = !abre; $('#maisBack').hidden = !abre; $('#maisBtn').setAttribute('aria-expanded', String(abre)); }

// QUIETO: refaz a tela aberta sem voltar ao topo e sem apagar o que está nela.
// Só telas de leitura saem da memória. Coletor, conferência aberta, retiradas, missões e configurações sempre perguntam ao servidor antes.
const DA_MEMORIA = ['geral', 'estoque', 'mapa', 'mov', 'conferencias'];
const QUIETO = Symbol('quieto'), noCelular = () => matchMedia('(max-width: 900px)').matches;
let mexeu = false;                                 // a pessoa tocou ou digitou na tela aberta: ela não é trocada sozinha
['click', 'input', 'pointerdown'].forEach(t => view.addEventListener(t, () => { if (t !== 'pointerdown' || rota.atual?.startsWith('mapa')) mexeu = true; }, true));
async function rota(modo) {
  if (!S.identificado) return;
  const h = location.hash.replace(/^#\/?/, '') || 'geral';
  const [caminho, qs] = h.split('?');
  const [nome, param] = caminho.split('/');      // #/conferencia/12 => nome 'conferencia', id 12
  const r = ROTAS[nome] ? nome : 'geral';
  const q = new URLSearchParams(qs || '');
  if (param) q.set('id', param);
  const meu = ++token;
  const troca = () => {
    if (cel) { const t = $('#toast'); if (t && !t.classList.contains('bad')) t.hidden = true; }
    pintaNav(r); fechaMais();
    document.body.classList.toggle('modo-tv', r === 'tv');
    $('#voltar').hidden = r === 'geral';
    window.scrollTo(0, 0);
    $('#tTitulo').textContent = ROTAS[r].titulo; $('#tSub').textContent = ROTAS[r].sub();
    document.title = ROTAS[r].titulo + ' · StockFlow';
    view.style.animation = 'none'; void view.offsetWidth; view.style.animation = '';
    view.innerHTML = skeleton(r);
  };
  // troca de tela com transição: a página desliza no sentido do menu e o marcador do menu corre até o item novo
  const chave = r + '/' + (param || '');
  const anterior = rota.atual, mudou = anterior !== undefined && anterior !== chave;
  const ordem = Object.keys(ROTAS);
  document.documentElement.style.setProperty('--vt-dir', ordem.indexOf(r) < ordem.indexOf((rota.atual || '').split('/')[0]) ? -1 : 1);
  rota.atual = chave;
  const cel = noCelular(), mesma = cel && anterior === chave, quieto = cel && modo === QUIETO;
  // mesma tela pedida de novo (gravou, tentou outra vez): busca do servidor e deixa a atual no lugar até chegar
  const uso = cel && DA_MEMORIA.includes(r) ? { usou: new Map(), conferir: !quieto, nova: mesma && !quieto } : null, monta = f => (uso ? Memoria.monta(uso, f) : f());
  const alturaAntes = scrollY; mexeu = false; $('#novos').hidden = true;
  // a troca roda uma vez só e SEMPRE antes de a tela nova ser desenhada (senão o esqueleto cairia por cima do conteúdo)
  let trocou = false;
  const umaVez = () => { if (trocou || meu !== token) return; trocou = true; troca(); };
  // telas de leitura (coletor e conferências) abrem direto, sem transição: durante ela a tela não recebe toque nem foco, e o leitor já começa a bipar
  const telaDeLeitura = ['coletor', 'conferencia', 'conferencias'].includes(r) || ['coletor', 'conferencia', 'conferencias'].includes((anterior || '').split('/')[0]);
  if (mudou && !cel && !telaDeLeitura && document.startViewTransition && !document.hidden && !matchMedia('(prefers-reduced-motion: reduce)').matches) {
    try {
      const vt = document.startViewTransition(umaVez);
      vt.finished.catch(() => {}); vt.ready.catch(() => {});
      await Promise.race([vt.updateCallbackDone.catch(() => {}), new Promise(r => setTimeout(r, 400))]);
    } catch { /* sem transição */ }
  }
  if (!mesma) umaVez();
  if (meu !== token) return;
  try {
    if (mesma && !quieto) raiz.classList.add('conferindo');
    const html = await monta(() => PAGINAS[r](q, meu));
    if (meu !== token) return;
    if (typeof html === 'string') view.innerHTML = html;
    if (!S.admin) $$('a[href="/api/export.xlsx"]').forEach(a => a.hidden = true);
    if (PAGINAS[r].ligar) monta(() => PAGINAS[r].ligar(q));
    if (mesma) scrollTo(0, alturaAntes);
    raiz.classList.remove('conferindo');
    if (uso?.usou.size) confere(uso.usou, meu);
  } catch (e) {
    if (meu === token) raiz.classList.remove('conferindo');
    if (meu === token) {
      view.innerHTML = `<div class="callout warn">${ico('alert')}<div style="flex:1"><b>${e.rede ? 'Sem conexão' : 'Não consegui carregar'}</b><div class="small" style="margin:4px 0 12px">${esc(e.message)}</div><button id="tentar">${ico('refresh')} Tentar de novo</button></div></div>`;
      const b = $('#tentar'); if (b) b.addEventListener('click', () => rota());
    }
  }
}
const raiz = document.documentElement;
// A tela abriu com o que estava na memória: pergunta ao servidor se algo mudou. Só redesenha se mudou e se a pessoa não está no meio de algo.
async function confere(usou, meu) {
  raiz.classList.add('conferindo');
  const novas = await Promise.all([...usou].map(([p, texto]) => Memoria.busca(p).then(n => n !== texto, () => false)));
  if (meu !== token) return;
  raiz.classList.remove('conferindo');
  if (!novas.some(Boolean)) return;
  if (mexeu || scrollY > 600 || $('#dlg').open || view.contains(document.activeElement)) $('#novos').hidden = false; else rota(QUIETO);
}
// Consultas das abas principais, buscadas com o app parado, para a primeira visita também abrir na hora.
const listaEstoque = () => '/api/lotes?' + (lsGet('estVista', 'produto') === 'produto' ? 'agrupar=1&offset=0&limite=50' : 'offset=0&limite=100');
let aquecendo = false, aqueceu = 0;
async function aquece(tudo) {
  if (aquecendo || !S.identificado || !noCelular() || document.hidden || !navigator.onLine || navigator.connection?.saveData) return;
  aquecendo = true; aqueceu = Date.now();
  try {
    const estoque = ['/api/resumo', listaEstoque()];
    for (const p of tudo ? [...estoque, '/api/config', '/api/marcas', '/api/gondolas', '/api/fila?limite=8', '/api/mapa?resumo=1', '/api/mapa', '/api/conferencias?' + (lsGet('confFiltroTipo', '') ? 'tipo=' + lsGet('confFiltroTipo', '') : ''), '/api/eventos?limite=300', ...(S.admin ? ['/api/placar'] : [])] : estoque)
      if (!tudo || !Memoria.tem(p)) await Memoria.busca(p, { tentativas: 0 });
  } catch { /* sem rede: a aba busca quando for aberta */ } finally { aquecendo = false; }
}
let aqueceDepois = 0;
document.addEventListener('sf:gravou', () => { clearTimeout(aqueceDepois); aqueceDepois = setTimeout(() => aquece(false), Math.max(1500, 20000 - (Date.now() - aqueceu))); });
const skeleton = r => r === 'mapa' ? '' : `<div class="kpis">${'<div class="card skeleton" style="height:104px"></div>'.repeat(4)}</div><div class="card skeleton" style="height:320px;margin-top:18px"></div>`;
window.addEventListener('hashchange', () => rota());
// Uma aba pode ter trocado a sessão enquanto esta ainda guarda o painel.
function confereAba() {
  if (!S.identificado || !S.login) return;
  const eu = lsGet('eu', null);
  if (eu?.usuario?.nome === S.op && eu.usuario.papel === S.usuario.papel && eu.loja === S.loja && !eu.encerrada) return;
  S.identificado = false;
  ++token;
  document.body.replaceChildren();
  location.reload();
}
window.addEventListener('storage', e => { if (!e.key || e.key === 'eu') confereAba(); });
document.addEventListener('visibilitychange', () => { if (!document.hidden) confereAba(); });
// "Voltar" do navegador depois de sair: a página congelada traria a memória de quem estava antes
window.addEventListener('pageshow', e => { if (e.persisted) location.reload(); });

async function carregaResumo() {
  S.resumo = await api('/api/resumo');
  const venc = S.resumo.por_status[0]?.lotes || 0;
  const b = $('#nVenc'); const antes = b.textContent; b.hidden = !venc; b.textContent = venc; if (antes && antes !== String(venc)) piscar(b);
  return S.resumo;
}

// ---------- visão geral ----------
function donut(por) {
  const R = 70, C = 2 * Math.PI * R, total = por.reduce((a, s) => a + s.lotes, 0);
  let acc = 0;
  const segs = por.filter(s => s.lotes).map(s => { const len = s.lotes / total * C; const o = { s, len: Math.max(0, len - 2.5), off: acc }; acc += len; return o; });
  return `<div class="donut"><svg viewBox="0 0 190 190" role="img" aria-label="Distribuição dos lotes por status">
    <circle cx="95" cy="95" r="${R}" fill="none" stroke="var(--surface-2)" stroke-width="20"/>
    ${segs.map(g => `<circle class="seg-arc" cx="95" cy="95" r="${R}" stroke="${esc(g.s.cor)}" stroke-dasharray="0 ${C}" stroke-dashoffset="${-g.off}" data-len="${g.len}" data-c="${C}" data-status="${esc(g.s.status)}"><title>${esc(g.s.status)}: ${g.s.lotes} lotes</title></circle>`).join('')}
  </svg><div class="center"><div><b data-count="${total}">0</b><div class="xs muted">lotes</div></div></div></div>`;
}

// Muro de validade: barras por mês, em itens (unidades) ou em R$.
let MURO = { dados: [], cor: '#9f1239' };
// Organização visual, separada por identidade confirmada; sem login, só nesta abertura.
const PREF_PAINEL_PADRAO = Object.freeze({ ordem: 'padrao', muro: 'qtd' });
let prefPainelMemoria = null;
function chavePrefPainel(s = S) {
  if (!s.identificado || s.offlineInicio || !s.login || typeof s.loja !== 'string' || !s.loja.trim() || !s.usuario?.nome) return null;
  return 'sf:visao-geral:v1:' + JSON.stringify([s.loja, s.usuario.nome]);
}
function lerPrefPainel() {
  const chave = chavePrefPainel();
  const v = prefPainelMemoria?.chave === chave
    ? prefPainelMemoria.valor : chave ? lsGet(chave, null) : null;
  return { ordem: v?.ordem === 'tarefas' ? 'tarefas' : 'padrao', muro: v?.muro === 'valor' ? 'valor' : 'qtd' };
}
function mudarPrefPainel(alteracao) {
  const chave = chavePrefPainel(), valor = { ...lerPrefPainel(), ...alteracao };
  prefPainelMemoria = { chave, valor };
  if (!chave) return false;
  try {
    if (valor.ordem === PREF_PAINEL_PADRAO.ordem && valor.muro === PREF_PAINEL_PADRAO.muro) localStorage.removeItem(chave);
    else localStorage.setItem(chave, JSON.stringify(valor));
    return true;
  } catch { return false; }
}
const muroMet = () => lerPrefPainel().muro;
const muroSub = () => (muroMet() === 'valor' ? 'valor (R$) que vence por mês' : 'itens (unidades) que vencem por mês');
function muroBarras() {
  const met = muroMet(), d = MURO.dados;
  const max = Math.max(1, ...d.map(m => m[met]));
  const nomeMes = k => (k === 'Vencidos' ? 'Venc.' : k === 'Depois' ? '12m+' : new Date(k + '-15T12:00:00').toLocaleDateString('pt-BR', { month: 'short' }).replace('.', ''));
  const rot = v => (met === 'valor' ? (v >= 1000 ? (v / 1000).toFixed(1).replace('.', ',') + 'k' : Math.round(v)) : v >= 10000 ? Math.round(v / 1000) + 'k' : int(v));
  return d.map((m, i) => `<div class="b" title="${esc(nomeMes(m.chave))}: ${int(m.qtd)} itens · ${brl(m.valor)} · ${m.lotes} lotes"><span class="v">${rot(m[met])}</span><div class="col" style="height:${Math.max(1.5, m[met] / max * 100)}%;--c:${corMuro(m.chave, i - 1, MURO.cor)};--i:${i}"></div><span class="m">${esc(nomeMes(m.chave))}</span></div>`).join('');
}

const PAGINAS = {};
const abrirMissaoValidade = async e => {                       // começa uma conferência de Validade já no módulo escolhido
    const b = e.target.closest('[data-conf]'); if (!b) return;
    b.disabled = true;
    try {
      const abertas = await api('/api/conferencias?tipo=VALIDADE&limite=200');                     // já tem uma aberta neste módulo? continua nela
      const ja = (Array.isArray(abertas) ? abertas : abertas.itens || []).find(x => x.aberta && x.endereco === b.dataset.conf);
      if (ja) { location.hash = '#/conferencia/' + ja.id; return; }
      const c = await api('/api/conferencias', { method: 'POST', body: { tipo: 'VALIDADE', operador: S.op, endereco: b.dataset.conf, client_id: uuid() } }); location.hash = '#/conferencia/' + c.id; }
    catch (er) { b.disabled = false; toast(er.rede ? 'Sem internet: abra a conferência pela tela Conferências' : er.message, 'bad', 5000); }
  };
PAGINAS.missoes = async (_, versao) => {
  const {dia,itens,operadores} = await api('/api/missoes');
  if (versao!==token) return;
  const n = estado => itens.filter(x => x.estado===estado).length;
  view.innerHTML = `<div class="card sf-missoes">
    <div class="head"><div><h2>${int(n('Pendente'))} pendentes · ${int(n('Parcial'))} parciais · ${int(n('Concluída'))} concluídas</h2>
    <p class="sub">${brData(dia)} · Retiradas primeiro. Em cada grupo, a maior exposição vem antes.</p></div>
    <a href="#/geral">Visão geral</a></div>
    <div class="sf-filtros"><label>Exibir <select id="sfFiltro"><option value="abertas">Em aberto</option><option value="minhas">Minhas em aberto</option><option value="livres">Sem responsável</option><option value="fim">Concluídas</option></select></label>
    <span class="small muted">A baixa por RMA ou a conferência de validade confirma a execução de cada lote.</span></div>
    <div id="sfLista" aria-live="polite"></div></div>`;
  const filtro=$('#sfFiltro'), lista=$('#sfLista');
  function render() {
    const itensVisiveis = itens.filter(x => filtro.value==='fim' ? x.estado==='Concluída' :
      x.estado!=='Concluída' && (filtro.value==='minhas' ? x.responsavel===S.op : filtro.value==='livres' ? !x.responsavel : true));
    lista.innerHTML=itensVisiveis.map((x,i)=>{
      const fim=x.estado==='Concluída', ret=x.tipo==='retirar';
      const local=parseEndereco(x.endereco);
      const dono=fim || !S.admin ? esc(x.responsavel || 'Sem responsável') :
        `<select data-dono="${i}" aria-label="Responsável pelo lote ${esc(x.lote)}"><option value="">Sem responsável</option>${[...new Set([...operadores,x.responsavel])].filter(Boolean).map(nome=>`<option ${nome===x.responsavel?'selected':''}>${esc(nome)}</option>`).join('')}</select>`;
      const alvo=esc(`${x.nome}, lote ${x.lote}${x.endereco ? ', endereço '+x.endereco : ''}`);   // para quem usa leitor de tela
      const acao=fim ? `<a href="#/mov" aria-label="Movimentações: ${alvo}">Movimentações</a>` : ret ? `<a href="#/retiradas?id=${x.lote_id}" aria-label="Abrir retirada: ${alvo}">Abrir retirada →</a>` :
        local.valido ? `<button class="sm" data-conf="${esc(x.endereco)}" aria-label="Conferir endereço ${esc(x.endereco)}: ${esc(x.nome)}, lote ${esc(x.lote)}">Conferir endereço</button>` :
        `<a href="#/estoque?q=${encodeURIComponent(x.ean)}" aria-label="Revisar endereço no estoque: ${alvo}">Revisar endereço</a>`;
      return `<article><div><div class="small">${local.valido ? `<a href="#/mapa?g=${local.gondola}" aria-label="${esc(x.endereco)}, ver no mapa: ${esc(x.nome)}">${esc(x.endereco)} ↗</a>` : 'Sem endereço válido'} · ${ret?'Retirada':'Conferência'} · ${esc(x.estado)}</div>
        <h3>${esc(x.nome)}</h3>
        <div class="small">Lote ${esc(x.lote)} · ${esc(brData(x.validade))} · ${int(x.qtd)} un.${x.valor!=null?' · '+brl(x.valor):' · sem preço'}</div>
        ${x.prova?`<div class="small muted">${ret?int(x.unidades)+' un. retiradas hoje · ':''}Último registro #${x.prova.id} · ${esc(x.prova.por)} · ${esc(brDataHora(x.prova.em))}</div>`:''}</div>
        <div class="sf-dono">${dono}${acao}</div></article>`;
    }).join('') || '<p>Nenhuma missão neste filtro.</p>';
    $$('[data-dono]',lista).forEach(el=>el.onchange=async()=>{
      const item=itensVisiveis[+el.dataset.dono], nome=el.value;
      filtro.disabled=el.disabled=true;
      try {
        await api('/api/missoes',{ method:'POST',operadorFila:S.op,body:{dia,id:item.id,nome,anterior:item.responsavel,operador:S.op} });
        item.responsavel=nome; render(); toast('Responsável atualizado','ok');
      } catch(e) { el.value=item.responsavel; toast(e.message,'bad',5500); }
      finally { filtro.disabled=el.disabled=false; }
    });
  }
  filtro.onchange=render;
  lista.addEventListener('click',abrirMissaoValidade);
  render();
};
PAGINAS.retiradas = async (q, versao) => {
  const { itens, hojeRma } = await api('/api/retiradas');
  if (versao !== token) return;
  // de onde a pessoa veio: ao terminar, volta para lá
  const volta = { coletor: ['#/coletor', 'Voltar ao Coletor'], geral: ['#/geral', 'Voltar à Visão geral'] }[q.get('volta')] || ['#/missoes', 'Missões do dia'];
  const feita = S.retirou; S.retirou = null;
  if (q.has('id')) {
    const pos = itens.findIndex(x=>String(x.id)===q.get('id'));
    if (pos<0 && !feita) return `<div class="card"><p>Este lote saiu da fila: outra pessoa pode ter resolvido. Confira o saldo antes de retirar.</p><p><a href="${volta[0]}">${volta[1]}</a> · <a href="#/mov">Ver movimentações</a></p></div>`;
    if (pos>=0) itens.unshift(...itens.splice(pos,1));
  }
  const pend = itens.reduce((n, l) => n + l.qtd, 0);
  const feitas = hojeRma.reduce((n, e) => n - e.delta, 0);
  const linha = (l, i) => {
    const revisar = l.misto || l.a_confirmar || l.lote === 'S/L';
    const onde = l.endereco_ok && l.gondola
      ? `<a href="#/mapa?g=${encodeURIComponent(l.gondola)}" title="Ver no mapa">${esc(l.endereco)} ↗</a>`
      : esc(l.endereco || 'Sem endereço');
    return `<article class="ret-linha">
      <div><div class="small">${onde} · ${l.dias === 0 ? 'Vence hoje' : 'Vencido há ' + int(-l.dias) + ' d'}</div>
      <h3>${esc(l.nome || l.ean)}</h3>
      <div class="small">Lote <b>${esc(l.lote)}</b> · Validade ${brData(l.validade)} · EAN ${esc(l.ean)}</div>
      ${revisar ? '<p class="small">Confirme o lote e a validade no estoque antes de retirar.</p>' : ''}
      ${l.retiradas ? `<strong class="small">Parcial · ${int(l.retiradas)} un. retiradas hoje</strong>` : ''}</div>
      <div class="ret-acao"><b>${int(l.qtd)} un.</b>${revisar ? `<a href="#/estoque?q=${encodeURIComponent(l.ean)}">Revisar</a>` :
        `<button class="sm" data-ret="${i}" aria-label="Retirar lote ${esc(l.lote)} em ${esc(l.endereco)}">Retirar</button>`}</div>
    </article>`;
  };
  view.innerHTML = `<div class="ret-painel">
    <section class="card"><div class="head"><div><h2>Para retirar · ${int(pend)} un.</h2>
    <div class="sub">${int(itens.length)} lotes · ${q.has('id')?'lote selecionado primeiro':'parciais primeiro, depois por endereço'}</div></div>${feita ? '' : `<a class="small" href="${volta[0]}">${volta[1]}</a>`}</div>
    <div id="retAviso" role="status" tabindex="-1" ${feita ? '' : 'hidden'}>${feita ? `<p><b>${esc(feita)}</b> <a href="${volta[0]}">${volta[1]}</a></p>` : ''}</div>
    ${itens.map(linha).join('') || '<p>Nenhum lote para retirar. Confira as baixas de hoje.</p>'}</section>
    <section class="card"><div class="head"><div><h2>RMA hoje · ${int(feitas)} un.</h2><div class="sub">Todas as baixas por RMA, sem estornos</div></div></div>
    ${hojeRma.map(e => `<div class="ret-recibo"><b>Lote ${esc(e.lote)} · ${int(-e.delta)} un.</b><div class="small">${esc(e.endereco)} · ${esc(e.ean)}</div>
    <div class="small muted">${esc(e.operador)} · ${esc(brDataHora(e.ts))}</div><div class="small">${esc(e.causa || 'Sem causa registrada')}</div></div>`).join('') || '<p class="muted">Nenhuma baixa por RMA hoje.</p>'}
    <a href="#/mov" class="small">Ver movimentações →</a></section></div>`;
  const botoes = $$('[data-ret]');
  for (const b of botoes) b.onclick = async () => {
    const l = itens[+b.dataset.ret];
    const d = await Causa.dialogoBaixa({ titulo:'Registrar retirada por RMA', confirmarLote:l.lote,
      sub:`${l.nome || l.ean} · ${l.endereco} · validade ${brData(l.validade)} · saldo ${l.qtd} un.`,
      saldo:l.qtd, motivos:['RMA'] });
    if (!d || versao !== token) return;
    botoes.forEach(x => x.disabled = true);
    const body = { client_id:uuid(), operador:S.op, lote_id:l.id, qtd:d.qtd, causa:d.causa,
      conferencia:{ codigo:d.codigo, ean:l.ean, validade:l.validade, endereco:l.endereco, saldo:l.qtd, atualizado_em:l.atualizado_em } };
    try {
      const post = () => api('/api/retiradas', {method:'POST', operadorFila:S.op, body});
      let r;
      try { r = await post(); } catch (e) { if (!e.rede) throw e; r = await post(); }
      if (!r?.ok) throw Error('Confirmação ausente.');
      S.resumo = null;
      toast(r.duplicado ? 'Retirada já registrada. Confira o histórico.' :
        `Retirada registrada · saldo do lote: ${int(r.lote.qtd)} un.`, 'ok', 5000);
      if (versao === token) {
        S.retirou = `Lote ${l.lote}: ${int(d.qtd)} un. confirmadas. ${Number(r.lote.qtd) ? `Faltam ${int(r.lote.qtd)}.` : 'Retirada concluída.'}`;      // só o que o servidor confirmou
        carregaResumo().catch(() => {}); await rota(); $('#retAviso')?.focus({ preventScroll: true });
      }
    } catch (e) {
      if (versao !== token) return;
      const aviso = $('#retAviso');
      aviso.hidden = false;
      aviso.innerHTML = `<p>${e.status && e.status < 500 ? esc(e.message) : 'Confirmação pendente. Consulte o histórico antes de repetir a retirada.'}</p>
        <button class="sm">Atualizar fila</button> <a href="#/mov">Ver movimentações</a>`;
      aviso.querySelector('button').onclick = rota;
      aviso.scrollIntoView({block:'center'});
    }
  };
};


// Só o resumo segura a primeira tela. Fila, mapa, regras e placar têm o próprio cartão: espera curta para o caso normal e,
// se demorar ou falhar, o cartão avisa e tenta de novo sozinho. Falha nunca vira zero nem "nada".
const FOLGA_CARTAO = 300, PRAZO_CARTAO = 8000;
let geralAberta = null;
function consultaGeral(path) {
  const c = { path, estado: 'indo', dados: null, vez: 0, avisa: null };
  c.pede = opts => {
    const vez = ++c.vez;
    c.estado = 'indo';
    // a resposta boa vale sempre, mesmo atrasada; falha de pedido antigo não desfaz o novo
    const muda = estado => { if (estado !== 'ok' && (vez !== c.vez || c.estado === 'ok')) return; clearTimeout(prazo); c.estado = estado; c.avisa?.(); };
    const prazo = setTimeout(() => muda('falhou'), PRAZO_CARTAO);
    return api(path, opts).then(d => { c.dados = d; muda('ok'); }, () => muda('falhou'));
  };
  c.pronta = c.pede();
  return c;
}
const semResposta = (c, chave, oque, alto) => `<div style="min-height:${alto}px">${c.estado === 'indo' ? `<p class="muted small" role="status">Consultando ${oque}…</p>`
  : `<p class="small" role="status">Não consegui carregar ${oque}.</p><button type="button" class="sm" style="min-height:var(--toque,44px)" data-denovo="${chave}">Tentar de novo</button>`}</div>`;
const regrasDe = cfg => cfg.faixas.map((f, i) => ({ ...f, inicio: Math.max(1, (cfg.faixas[i-1]?.ate ?? 0) + 1) }))
  .filter(f => f.status !== 'Vencido' && (f.ate === null || f.ate > 0) && (f.desconto > 0 || f.desconto_racao > 0 || f.categorias?.some(c => c.pct > 0)));
const kpi = (i, rot, icone, valor, fmt, dica, cls = '', cor = 'var(--accent)', extra = '', attr = '') => `<div class="card kpi reveal ${cls}" style="--i:${i}"${attr}><div class="glow" style="background:${cor}"></div><div class="lbl">${ico(icone)}${rot}</div><div class="val" data-count="${valor}" data-fmt="${fmt}">0</div><div class="hint">${dica}</div>${extra}</div>`;

function kpisRegras(c, res) {
  const t = res.totais, ev = res.evitada, marca = ' data-sec="config"';
  const aviso = hint => `<div class="card kpi"${marca} data-extra><div class="lbl">${ico('trend')}Descontos por validade</div>${hint}</div>`;
  if (c.estado !== 'ok') return aviso(semResposta(c, 'config', 'os descontos', 56));
  // sem desconto configurado, perda e estimativa só repetiriam os vencidos e um zero
  if (!regrasDe(c.dados).length) return aviso(`<div class="hint">Nenhum configurado. Com eles, o painel estima a perda evitada.</div>${S.admin ? '<a class="ret-link" href="#/config">Configurar descontos →</a>' : ''}`);
  const metodo = `<details class="estimativa"><summary>Como estimamos</summary>
    <p>O sistema aplica aos itens vendidos a regra de desconto e o preço de cadastro de hoje. Para itens já vencidos, usa o valor integral. Pode incluir lotes marcados como vendidos na planilha antiga. O total pode mudar com a data e os preços.</p>
    <p>Em ${ev.ultimos.dias} dias, ${int(ev.ultimos.unidades)} un. consideradas em baixas por venda. No histórico, ${int(ev.sem_preco_un)} un. em risco sem preço ficaram fora do cálculo. Liquidações são separadas. A economia real exige conferência com o caixa.</p></details>`;
  return kpi(2, 'Perda potencial', 'trend', t.perda_potencial, 'brl', 'se vender com o desconto da regra', '', '#f97316', '', marca) + kpi(3, 'Estimativa pela regra atual', 'check', ev.evitada, 'brl', `acumulado · ${brl(ev.ultimos.evitada)} em ${ev.ultimos.dias} dias` + (ev.com_desconto?.unidades ? ` · ${int(ev.com_desconto.unidades)} un. em liquidação (${brl(ev.com_desconto.recuperado)} estimados)` : ''), 'ok', '#16a34a', metodo, marca);
}

// o miolo de cada cartão que depende de uma consulta secundária
const MIOLO = {
  fila: c => (c.estado !== 'ok' ? semResposta(c, 'fila', 'as tarefas de hoje', 260)
    : c.dados.length ? c.dados.map(r => `<div class="row click" data-q="${esc(r.ean)}" data-lote="${esc([r.ean, r.lote, r.validade, r.endereco || ''].join('|'))}"><span class="dot" style="--c:${esc(r.cor)}"></span>
        <div style="min-width:0"><div class="pname" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(r.nome || r.ean)}</div><div class="xs muted">${addr(r.endereco, r.endereco_ok)} lote ${esc(r.lote)} · ${r.qtd} un · ${esc(r.acao_sugerida)}</div></div>
        <div style="text-align:right">${pill(r.status, r.cor)}<div class="xs muted" style="margin-top:3px">${r.dias === 0 ? 'vence hoje' : r.dias < 0 ? 'venceu há ' + (-r.dias) + ' d' : 'em ' + r.dias + ' d'}</div></div></div>`).join('') : '<p class="muted">Nada urgente.</p>'),
  config: c => (c.estado !== 'ok' ? semResposta(c, 'config', 'as regras', 90)
    : regrasDe(c.dados).map(f => `<div class="row" style="grid-template-columns:auto 1fr;border:0;padding:0"><span class="pill" style="${corSelo(f.cor)}">${f.ate === null ? f.inicio + ' dias ou mais' : f.inicio + ' a ' + f.ate + ' dias'}</span><div>${resumoDesconto(f)}</div></div>`).join('') || '<span class="muted">Sem descontos configurados.</span>'),
  mapa: c => (c.estado !== 'ok' ? semResposta(c, 'mapa', 'as gôndolas', 230)
    : [...c.dados.gondolas].sort((a, b) => b.risco - a.risco).slice(0, 5).map(g => `<a class="row click" href="#/mapa?g=${g.id}" data-g="${g.id}" style="color:inherit"><span class="dot" style="--c:${esc(g.cor || '#94a3b8')}"></span><div><div class="pname">Gôndola ${g.id}</div><div class="xs muted">${g.vencidos} vencidos · ${g.nunca_contada ? 'nunca conferida' : g.dias_sem_ronda !== null ? 'conferida há ' + g.dias_sem_ronda + ' d' : ''}</div></div><b class="num">${brlK(g.risco)}</b></a>`).join('') || '<p class="muted">Sem dados.</p>'),
  placar: c => `<div class="head"><div><h2>Responsáveis</h2><div class="sub">Só administradores veem · ronda dos últimos 7 dias</div></div><a href="#/config" class="small">Editar →</a></div>
      ${c.estado !== 'ok' ? semResposta(c, 'placar', 'os responsáveis', 200) : c.dados.map(p => `<div class="row" style="grid-template-columns:auto minmax(0,1fr) auto"><div class="avatar" style="width:34px;height:34px">${esc(p.nome.slice(0, 1))}</div>
        <div style="min-width:0"><div class="pname">${esc((n => n.charAt(0) + n.slice(1).toLowerCase())(p.nome))} <span class="xs muted">setor${p.setores.length > 1 ? 'es' : ''} ${p.setores.join(', ')}</span></div>
        <div class="xs muted">${p.vencidos ? `<b style="color:var(--bad)">${p.vencidos} vencido${p.vencidos > 1 ? 's' : ''}</b> · ` : ''}${p.nunca_contadas ? p.nunca_contadas + ' nunca conferida' + (p.nunca_contadas > 1 ? 's' : '') : p.pior_dias_sem_ronda !== null ? 'pior: conferida há ' + p.pior_dias_sem_ronda + ' d' : 'sem estoque'} · ${p.ronda7_lotes ? `${p.ronda7_lotes} conferidos, ${String(p.ronda7_divergencia).replace('.', ',')}% não bateram` : 'sem conferência na semana'}</div></div>
        <b class="num">${brlK(p.risco)}</b></div>`).join('')}`,
};

const abreNoEstoque = el => el.addEventListener('click', () => { location.hash = '#/estoque?q=' + encodeURIComponent(el.dataset.q); });

// Pinta o que chegou depois da tela. Resposta de outra rota, pessoa ou loja não pinta nada.
function ligaCartoes({ meu, res, qs, desenhado }) {
  const marco = $('.resumo-kpis');
  const vale = () => meu === token && marco?.isConnected;
  const botoes = () => $$('#view [data-denovo]').forEach(b => { b.onclick = () => { const k = b.dataset.denovo; qs[k].pede({ direto: true }); qs[k].avisa(); }; });
  Object.entries(qs).forEach(([chave, c]) => {
    c.avisa = () => {
      if (!vale()) return;
      desenhado[chave] = c.estado;
      const ok = c.estado === 'ok';
      if (chave === 'config') {
        if (ok) S.cfg = c.dados;
        const velhos = $$('#view .kpi[data-sec="config"]');
        if (velhos.length) {
          velhos[0].insertAdjacentHTML('beforebegin', kpisRegras(c, res));
          velhos.forEach(e => e.remove());
          $$('#view .kpi[data-sec="config"] [data-count]').forEach(el => contar(el, +el.dataset.count, brl));
        }
      }
      if (chave === 'placar' && ok && !c.dados.length) { $('#view [data-sec="placar"]')?.remove(); return; }
      $$(`#view [data-sec="${chave}"]:not(.kpi)`).forEach(el => {
        el.innerHTML = MIOLO[chave](c);
        if (chave === 'fila') { $$('.row[data-q]', el).forEach(abreNoEstoque); Assistente.semRepetir(el); }
      });
      if (chave === 'mapa' && ok) $$('#filaConf span.addr[data-gon]').forEach(el => {
        if (c.dados.gondolas.some(g => g.id === Number(el.dataset.gon))) el.outerHTML = `<a class="addr" href="#/mapa?g=${Number(el.dataset.gon)}" title="Localizar gôndola no mapa">${el.innerHTML}</a>`;
      });
      botoes();
    };
    if (c.estado !== desenhado[chave]) c.avisa();
  });
  botoes();
}

PAGINAS.geral = async (_, meu) => {
  const resumo = carregaResumo();
  // os pedidos saem todos antes da primeira espera: é o que deixa a memória do celular responder por eles
  const qs = { fila: consultaGeral('/api/fila?limite=8'), mapa: consultaGeral('/api/mapa?resumo=1'), config: consultaGeral('/api/config'), ...(S.admin ? { placar: consultaGeral('/api/placar') } : {}) };
  const res = await resumo;
  let folga;
  await Promise.race([Promise.all(Object.values(qs).map(c => c.pronta)), new Promise(ok => { folga = setTimeout(ok, FOLGA_CARTAO); })]);
  clearTimeout(folga);
  const desenhado = Object.fromEntries(Object.entries(qs).map(([k, c]) => [k, c.estado]));
  if (meu === token) {
    geralAberta = { meu, res, qs, desenhado };
    if (qs.config.estado === 'ok') S.cfg = qs.config.dados;
  }
  const mapa = qs.mapa.estado === 'ok' ? qs.mapa.dados : { gondolas: [] }, placar = qs.placar;
  const t = res.totais, por = res.por_status, q = res.qualidade;
  MURO = { dados: res.muro, cor: por[0].cor };
  const cob = res.cobertura;
  const medida = (nome, pct, base, desc) => `<div><span class="small">${nome}</span>
    <strong>${base ? pct.toLocaleString('pt-BR') + '%' : '—'}</strong>
    <div class="meter"><i style="width:${base ? Math.min(100,pct) : 0}%;--c:var(--accent)"></i></div>
    <span class="xs muted">${base ? desc : 'Sem base para cálculo'}</span></div>`;
  return `
  ${Assistente.painel()}
  <div class="kpis resumo-kpis">
    ${kpi(0, 'Valor em estoque', 'box', t.valor, 'brl', `${int(t.itens)} itens · ${t.lotes} lotes`, '', 'var(--accent)', tendHtml(res, 'valor_total', { descerEBom: null }))}
    ${kpi(1, 'Valor em risco', 'flame', t.valor_em_risco, 'brl', 'em alerta ou vencido', 'bad', '#e11d48', tendHtml(res, 'valor_risco', { descerEBom: true }))}
    ${kpisRegras(qs.config, res)}
    ${kpi(4, 'Vencidos em loja', 'alert', por[0].lotes, 'int', por[0].lotes ? `${brl(por[0].valor)} para retirar` : 'nada vencido', por[0].lotes ? 'bad' : '', '#9f1239', '<a class="ret-link" href="#/retiradas">Abrir retiradas →</a>' + tendHtml(res, 'vencido_lotes', { descerEBom: true, fmt: int, un: ' lotes' }))}
    ${cob.modulos ? kpi(5, 'Módulos conferidos', 'clipboard', Math.round(cob.pct_modulos), 'pct', `${cob.modulos_ok} de ${cob.modulos} módulos em ${cob.dias} dias`, cob.pct_modulos >= 80 ? 'ok' : cob.pct_modulos >= 40 ? '' : 'bad') : '<div class="card kpi"><div class="lbl">Módulos conferidos</div><div class="val">—</div><div class="hint">Sem endereços com estoque</div></div>'}
  </div>
  <div id="painelBlocos">
  <div class="grid cols-2" data-painel-bloco="graficos">
    <div class="card reveal" style="--i:4"><div class="head"><h2>Validade do estoque</h2><span class="sub">toque numa fatia para filtrar</span></div>
      <div class="donut-wrap">${donut(por)}
        <div class="legend">${por.map(s => `<div class="row click" data-status="${esc(s.status)}"><span class="dot" style="--c:${esc(s.cor)}"></span><div><div>${esc(s.status)}</div><div class="xs muted">${brl(s.valor)}</div></div><b class="num" style="font-size:17px">${s.lotes}</b></div>`).join('')}</div></div></div>
    <div class="card reveal" style="--i:5"><div class="head"><h2>Muro de validade</h2>
        <div class="seg" id="muroMet" role="group" aria-label="Medida do muro"><button data-met="qtd" aria-pressed="${muroMet() === 'qtd'}">Itens</button><button data-met="valor" aria-pressed="${muroMet() === 'valor'}">R$</button></div></div>
      <div class="xs muted" id="muroSub" style="margin:-6px 0 4px">${muroSub()}</div>
      <div class="muro" id="muro">${muroBarras()}</div></div>
  </div>
  <div class="grid cols-2" data-painel-bloco="conferir">
    <div class="card reveal" style="--i:5"><div class="head"><div><h2>Cobertura de validade</h2><div class="sub">estoque em módulos conferidos nos últimos ${res.cobertura.dias} dias · meta 100%</div></div></div>
      <div class="cobertura-dupla">
        ${medida('Por módulo', cob.pct_modulos, cob.modulos, cob.modulos_ok + ' de ' + cob.modulos + ' módulos')}
        ${medida('Por valor', cob.pct_valor, cob.valor, brl(cob.valor_ok) + ' de ' + brl(cob.valor))}
      </div>
      ${res.cobertura_pessoas.length ? '<p class="xs muted">Por responsável · percentual do valor conferido</p>' : ''}
      ${res.cobertura_pessoas.length ? res.cobertura_pessoas.map(p => `<div style="margin-bottom:10px"><div style="display:flex;justify-content:space-between;font-size:13px"><span>${esc((n => n.charAt(0) + n.slice(1).toLowerCase())(p.nome))} <span class="xs muted">${p.ok} de ${p.modulos} módulos</span></span><b class="num">${String(p.pct_valor).replace('.', ',')}%</b></div><div class="meter" style="margin-top:4px"><i style="width:${Math.min(100, p.pct_valor)}%"></i></div></div>`).join('') : '<p class="muted small">Defina os responsáveis dos setores em Configurações para ver a cobertura por pessoa.</p>'}</div>
    <div class="card reveal" style="--i:6"><div class="head"><div><h2>Conferir hoje</h2><div class="sub">módulos que mais precisam, por valor × dias sem conferir</div></div><a href="#/mapa" class="small">Ver no mapa →</a></div>
      <div id="filaConf">${res.fila_conferencia.length ? res.fila_conferencia.slice(0, 8).map(m => `<div class="row" style="grid-template-columns:auto minmax(0,1fr) auto">${mapa.gondolas.some(g => g.id === Number(m.gondola)) ? `<a class="addr" href="#/mapa?g=${Number(m.gondola)}" title="Localizar gôndola no mapa">${esc(m.endereco)}</a>` : `<span class="addr" data-gon="${Number(m.gondola)}">${esc(m.endereco)}</span>`}
        <div style="min-width:0"><div class="pname">${brlK(m.valor)} em ${m.lotes} ${m.lotes === 1 ? 'lote' : 'lotes'}</div><div class="xs muted">${m.dias === null ? 'nunca conferido' : 'conferido há ' + m.dias + ' d'}${m.resp.length ? ' · ' + esc(m.resp.map(n => n.charAt(0) + n.slice(1).toLowerCase()).join(', ')) : ''}</div></div>
        <button class="sm" data-conf="${esc(m.endereco)}">Conferir</button></div>`).join('') : !cob.modulos ? '<p class="muted">Sem módulos com estoque para conferir.</p>' : '<p class="muted">Tudo conferido nos últimos ' + res.cobertura.dias + ' dias.</p>'}</div></div>
  </div>
  <div class="grid cols-2" data-painel-bloco="fazer">
    <div class="card reveal geral-curta" style="--i:6"><div class="head"><h2>Fazer hoje</h2><a href="#/estoque" class="small">Ver estoque →</a></div>
      <div data-sec="fila">${MIOLO.fila(qs.fila)}</div></div>
    <div class="grid" style="align-content:start">
      <div class="card reveal" style="--i:7"><div class="head"><h2>Regra de prevenção vigente</h2></div>
        <div data-sec="config" style="display:grid;gap:10px">${MIOLO.config(qs.config)}</div></div>
      <div class="card reveal" style="--i:8"><div class="head"><h2>Gôndolas que pedem atenção</h2><a href="#/mapa" class="small">Abrir mapa →</a></div>
        <div data-sec="mapa">${MIOLO.mapa(qs.mapa)}</div></div>
    </div>
  </div>
  </div>
  <div class="card reveal" id="cardCausas" style="--i:9;margin-top:18px"></div>
  <div id="audCard" style="margin-top:18px"></div>
  <div id="hojeCard" style="margin-top:18px"></div>
  <div class="grid cols-2" style="margin-top:18px">
    <div class="card reveal" style="--i:9"><div class="head"><h2>Marcas com maior perda potencial</h2></div>
      ${(() => { const m = Math.max(1, ...res.marcas.map(x => x.perda)); return res.marcas.slice(0, 7).map(x => `<div style="margin-bottom:12px"><div style="display:flex;justify-content:space-between;font-size:13px"><span>${esc(x.marca)}</span><b class="num">${brl(x.perda)}</b></div><div class="meter" style="margin-top:6px"><i style="width:${x.perda / m * 100}%"></i></div></div>`).join(''); })()}</div>
    ${placar && !(placar.estado === 'ok' && !placar.dados.length) ? `<div class="card reveal" style="--i:9" data-sec="placar">${MIOLO.placar(placar)}</div>` : ''}
    <div class="card reveal" style="--i:10"><div class="head"><h2>Qualidade dos dados</h2></div>
      ${[[q.vencidos_em_estoque, 'lotes vencidos ainda no estoque', 'retirar e dar baixa'], [q.endereco_fora_padrao, 'lotes com endereço fora do padrão', q.enderecos_fora_padrao.map(e => e.endereco).join(', ') || ''], [q.produtos_sem_preco, q.produtos_sem_preco === 1 ? 'produto em estoque sem preço' : 'produtos em estoque sem preço', 'toque para informar no Estoque', '#/estoque?sempreco=1'], [q.sem_endereco, 'lotes sem endereço', ''], [q.sem_cadastro, 'lotes de EAN sem cadastro', '']]
        .map(([n, a, b, link]) => `<${link && n ? `a href="${link}"` : 'div'} class="row${link && n ? ' click' : ''}" style="grid-template-columns:auto 1fr;color:inherit;opacity:${n ? 1 : .5}"><b class="num" style="font-size:20px;min-width:38px;color:${n ? 'var(--warn)' : 'var(--good)'}">${n}</b><div><div>${a}</div>${b && n ? `<div class="xs muted">${esc(b)}</div>` : ''}</div></${link && n ? 'a' : 'div'}>`).join('')}</div>
  </div>
  <details class="painel-pref">
    <summary>Preferências da visão geral</summary>
    <p class="small muted" id="painelPrefDica">Mude a ordem dos cartões e use Itens ou R$ no Muro de validade. Os alertas, os números e as ações continuam os mesmos.</p>
    <div class="painel-pref-controles">
      <div class="so-pc"><label class="f" for="painelOrdem">Ordem dos cartões</label><select id="painelOrdem" aria-describedby="painelPrefDica"><option value="padrao">Padrão</option><option value="tarefas">Tarefas primeiro</option></select></div>
      <button class="sm" type="button" id="painelRestaurar">Restaurar padrão</button>
    </div>
    <p class="small" id="painelPrefAviso" role="status"></p>
  </details>`;
};
// Celular: primeiro o que fazer hoje. O que é de consulta fica junto, fechado, no fim.
function resumeGeral(blocos) {
  const mais = document.createElement('details'), dentro = document.createElement('div'), kpis = $('.resumo-kpis');
  mais.className = 'card mais-geral'; mais.innerHTML = '<summary>Mais indicadores</summary>'; mais.append(dentro);
  const cartao = q => kpis.querySelector(q)?.closest('.card');
  const porTitulo = t => [...kpis.children].find(c => c.querySelector('.lbl')?.textContent.trim() === t);
  const grade = document.createElement('div'); grade.className = 'kpis resumo-kpis';
  grade.append(...['Perda potencial', 'Estimativa pela regra atual'].map(porTitulo).concat(cartao('[data-extra] .lbl') || kpis.querySelector('[data-extra]')).filter(Boolean));
  const vencidos = porTitulo('Vencidos em loja'); if (vencidos) kpis.prepend(vencidos, porTitulo('Valor em risco'));
  const [fazer, conferir, graficos] = ['fazer', 'conferir', 'graficos'].map(b => blocos.querySelector(`[data-painel-bloco="${b}"]`));
  const resto = []; for (let e = blocos.nextElementSibling; e && !e.matches('.painel-pref'); e = e.nextElementSibling) resto.push(e);
  dentro.append(grade, graficos.firstElementChild, conferir.firstElementChild, fazer.lastElementChild, ...resto);
  mais.open = lsGet('geralMais', false) === true;
  mais.addEventListener('toggle', () => lsSet('geralMais', mais.open));
  blocos.after(mais);
}
PAGINAS.geral.ligar = () => {
  Assistente.ligarPainel();
  const ks = $('.kpis');
  if (ks && matchMedia('(hover: hover) and (pointer: fine)').matches && !matchMedia('(prefers-reduced-motion: reduce)').matches) {   // cartões inclinam para o ponteiro
    let atual = null;
    const solta = () => { if (atual) { atual.classList.remove('tilt'); atual = null; } };
    ks.addEventListener('pointermove', e => {
      const c = e.target.closest('.card.kpi');
      if (c !== atual) { solta(); atual = c; if (c) { c.style.animation = 'none'; c.style.opacity = 1; c.classList.add('tilt'); } }
      if (!c) return;
      const r = c.getBoundingClientRect(), x = (e.clientX - r.left) / r.width, y = (e.clientY - r.top) / r.height;
      c.style.setProperty('--ry', ((x - .5) * 9).toFixed(2) + 'deg'); c.style.setProperty('--rx', ((.5 - y) * 9).toFixed(2) + 'deg');
      c.style.setProperty('--mx', (x * 100).toFixed(1) + '%'); c.style.setProperty('--my', (y * 100).toFixed(1) + '%');
    });
    ks.addEventListener('pointerleave', solta);
  }
  Causa.montaCard($('#cardCausas'));
  Auditoria.cartao($('#audCard'));
  Conferencias.cartaoHoje($('#hojeCard'));
  $$('[data-count]').forEach(el => contar(el, +el.dataset.count, el.dataset.fmt === 'brl' ? brl : el.dataset.fmt === 'pct' ? n => int(n) + '%' : int));
  const fc = $('#filaConf');
  if (fc) fc.addEventListener('click', abrirMissaoValidade);
  requestAnimationFrame(() => requestAnimationFrame(() => $$('.seg-arc').forEach(c => { c.style.strokeDasharray = `${c.dataset.len} ${c.dataset.c - c.dataset.len}`; })));
  $$('[data-status]').forEach(el => el.addEventListener('click', () => { location.hash = '#/estoque?status=' + encodeURIComponent(el.dataset.status); }));
  $$('.row[data-q]').forEach(abreNoEstoque);
  const seg = $('#muroMet'), controleOrdem = $('#painelOrdem'), blocos = $('#painelBlocos'), celular = matchMedia('(max-width: 700px)').matches;
  function ordenarPainel() {
    const { ordem } = lerPrefPainel();
    const ids = ordem === 'tarefas' || celular ? ['fazer', 'conferir', 'graficos'] : ['graficos', 'conferir', 'fazer'];
    controleOrdem.value = ordem;
    // Atualize também a ordem real do DOM, para Tab e leitor de tela seguirem o que aparece.
    if (Array.from(blocos.children).some((e, i) => e.dataset.painelBloco !== ids[i]))
      blocos.append(...ids.map(id => blocos.querySelector(`[data-painel-bloco="${id}"]`)));
  }
  function atualizarMuro() {
    $$('#muroMet button').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.met === muroMet())));
    $('#muroSub').textContent = muroSub(); $('#muro').innerHTML = muroBarras();
  }
  ordenarPainel();
  if (celular) resumeGeral(blocos);
  if (geralAberta?.meu === token) ligaCartoes(geralAberta);
  controleOrdem.addEventListener('change', () => {
    const gravou = mudarPrefPainel({ ordem: controleOrdem.value === 'tarefas' ? 'tarefas' : 'padrao' });
    ordenarPainel();
    $('#painelPrefAviso').textContent = gravou ? 'Ordem salva neste aparelho.' : 'Ordem aplicada nesta abertura.';
  });
  $('#painelRestaurar').addEventListener('click', () => {
    const gravou = mudarPrefPainel(PREF_PAINEL_PADRAO);
    ordenarPainel(); atualizarMuro();
    $('#painelPrefAviso').textContent = gravou ? 'Padrão restaurado neste aparelho.' : 'Padrão restaurado nesta abertura.';
  });
  if (seg) seg.addEventListener('click', e => {
    const b = e.target.closest('button[data-met]'); if (!b) return;
    mudarPrefPainel({ muro: b.dataset.met === 'valor' ? 'valor' : 'qtd' });
    atualizarMuro();
  });
};

// ---------- coletor ----------
PAGINAS.coletor = async () => Coletor.html();
PAGINAS.coletor.ligar = () => Coletor.ligar();
PAGINAS.conferencias = async () => { await Conferencias.lista(view); return null; };
PAGINAS.conferencia = async q => { await Conferencias.burst(view, q.get('id')); return null; };
PAGINAS.folha = async () => Folha.html();
PAGINAS.folha.ligar = () => Folha.ligar();
PAGINAS.aprender = async () => Aprender.casca();
PAGINAS.aprender.ligar = () => Aprender.ligar();

// ---------- mapa ----------
PAGINAS.mapa = async q => { await Mapa.render(view, { admin: S.admin }, q); return null; };

// Tendência dos KPIs: usa as fotos diárias registradas (res.tendencia). Com menos de 2 pontos não mostra nada. descerEBom: true, false ou null (neutro).
function tendKpi(res, campo, { descerEBom = null, fmt = brl, un = '' } = {}) {
  const p = (res.tendencia && res.tendencia.pontos) || [];
  if (p.length < 2) return null;
  const jan = p.slice(-8), a = jan[0], b = jan[jan.length - 1];
  const d = Number(b[campo]) - Number(a[campo]);
  const dias = Math.round((Date.parse(b.data) - Date.parse(a.data)) / 864e5);
  return { v: jan.map(x => Number(x[campo])), cls: !d || descerEBom === null ? 'neutro' : (d < 0) === descerEBom ? 'bom' : 'mau',
    txt: !d ? `estável há ${dias} d` : `${d > 0 ? '▲' : '▼'} ${fmt(Math.abs(d))}${un} em ${dias} d` };
}
function tendHtml(res, campo, o) {
  const t = tendKpi(res, campo, o);
  if (!t) return '';
  const mn = Math.min(...t.v), mx = Math.max(...t.v);
  const pts = t.v.map((y, i) => `${(i * 72 / (t.v.length - 1)).toFixed(1)},${(mx === mn ? 11 : 20 - (y - mn) / (mx - mn) * 18).toFixed(1)}`).join(' ');
  return `<div class="tend ${t.cls}"><span>${t.txt}</span><svg viewBox="0 0 72 22" aria-hidden="true"><polyline points="${pts}"/></svg></div>`;
}

// ---------- estoque ----------
const E = { ordem: '', dir: 'asc', por: '', desde: '', q: '', status: '', gondola: '', marca: '', offset: 0, total: 0, marcas: [] };
const qs1 = q => [...q.values()].some(Boolean);
PAGINAS.estoque = async q => {
  E.q = q.get('q') || ''; E.status = q.get('status') || ''; E.gondola = q.get('gondola') || ''; E.marca = q.get('marca') || ''; E.sempreco = ['1', 'antigo', 'semcad'].includes(q.get('sempreco')) ? q.get('sempreco') : ''; E.vista = lsGet('estVista', 'produto');
  const mem = Memoria.montando();
  if (mem && !qs1(q)) api(listaEstoque()).catch(() => {});         // a lista sai junto com o resto, e não depois
  const [res, cfg, todas, gcfg] = await Promise.all([S.resumo && !mem ? Promise.resolve(S.resumo) : carregaResumo(), S.cfg && !mem ? Promise.resolve(S.cfg) : api('/api/config'), api('/api/marcas').catch(e => { if (e.status !== 404) throw e; return api('/api/lotes?limite=1'); }),   // servidor antigo não tem /api/marcas
    api('/api/gondolas').catch(() => ({}))]);
  S.cfg = cfg; E.marcas = todas.marcas;
  const gond = [...new Set([...Array.from({ length: 19 }, (_, i) => i + 1), ...Object.keys(gcfg).map(Number)])].sort((a, b) => a - b);
  return `<div class="grid" style="gap:14px">
    <div class="reveal filters">
      <div class="search"><span id="ss"></span><input id="fq" type="search" placeholder="Produto, EAN ou lote" value="${esc(E.q)}" aria-label="Buscar produto, EAN, lote ou endereço"></div>
      <button type="button" class="solo-m" id="fabre" aria-expanded="false">Filtros</button>
      <select id="fgond" aria-label="Gôndola"><option value="">Todas as gôndolas</option>${gond.map(g => `<option ${E.gondola == g ? 'selected' : ''} value="${g}">${g} · ${esc((gcfg[g] && gcfg[g].nome) || 'Gôndola')}</option>`).join('')}</select>
      <select id="fmarca" aria-label="Marca"><option value="">Todas as marcas</option>${E.marcas.map(m => `<option ${E.marca === m ? 'selected' : ''}>${esc(m)}</option>`).join('')}</select>
      <select id="fpreco" aria-label="Preço"><option value="">Com e sem preço</option><option value="1" ${E.sempreco === '1' ? 'selected' : ''}>Só sem preço</option><option value="antigo" ${E.sempreco === 'antigo' ? 'selected' : ''}>Preço desatualizado (+60 d ou sem data)</option><option value="semcad" ${E.sempreco === 'semcad' ? 'selected' : ''}>Produto sem cadastro</option></select>
      <select id="fpor" aria-label="Colocado por"><option value="">Colocado por: todos</option>${E.por ? `<option selected>${esc(E.por)}</option>` : ''}</select>
      <select id="fdesde" aria-label="Quando foi colocado">${[['', 'Qualquer data'], ['1', 'Colocado hoje'], ['7', 'Últimos 7 dias'], ['30', 'Últimos 30 dias']].map(([v, t]) => `<option value="${v}" ${E.desde === v ? 'selected' : ''}>${t}</option>`).join('')}</select>
    </div>
    <div class="reveal" style="--i:1;display:flex;gap:10px;justify-content:space-between;align-items:center;flex-wrap:wrap"><div class="seg scrollx" id="fst"><button data-st="" aria-pressed="${E.status === ''}">Todos</button>${res.por_status.map(s => `<button data-st="${esc(s.status)}" aria-pressed="${E.status === s.status}">${esc(s.status)} <span class="faint">${s.lotes}</span></button>`).join('')}</div><div class="seg" id="vista"><button data-v="produto" aria-pressed="${E.vista === 'produto'}">Por produto</button><button data-v="lote" aria-pressed="${E.vista === 'lote'}">Por lote</button></div></div>
    <div class="card flush reveal" id="cardGrp" style="--i:2" ${E.vista === 'produto' ? '' : 'hidden'}><div class="head"><h2>Estoque por produto</h2><span class="sub" id="estInfoG"></span><div class="eg-tools"><button class="sm subtle solo-m" id="egSel" aria-pressed="false">Selecionar</button><button class="sm subtle" id="egAbre">Expandir tudo</button><button class="sm subtle" id="egFecha">Recolher tudo</button></div></div>
      <div class="sel-bar" id="selBar" hidden><span id="selTxt"></span><span class="sel-ac"><button class="sm primary" data-s="baixa">Dar baixa</button><button class="sm" data-s="mover">Mover…</button><button class="sm" data-s="csv">Exportar CSV</button><button class="sm subtle" data-s="todos">Todos</button><button class="sm subtle" data-s="limpar">Limpar</button></span></div>
      <div class="eg-scroll"><div class="eg" id="eg"><div class="eg-head" id="egHead"><span class="eg-ck"><input type="checkbox" id="egTodos" aria-label="Selecionar todos os lotes"></span><span></span><span data-o="produto" tabindex="0">Produto</span><span data-o="status" tabindex="0">Status</span><span class="num" data-o="qtd" tabindex="0">Qtd</span><span class="c-venc" data-o="validade" tabindex="0">1º vencimento</span><span class="num c-dias" data-o="dias" tabindex="0">Dias</span><span class="num" data-o="preco" tabindex="0">Preço</span><span data-o="atualizado" tabindex="0">Atualizado</span><span class="num c-valor" data-o="valor" tabindex="0">Valor</span><span></span></div><div id="egBody"></div></div></div>
      <div style="padding:14px 20px"><button id="maisG" hidden>Carregar mais</button></div></div>
    <div class="card flush reveal" id="cardFlat" style="--i:2" ${E.vista === 'produto' ? 'hidden' : ''}><div class="head"><h2 id="estTit">Estoque</h2><span class="sub" id="estInfo"></span></div>
      <div class="scroll" style="max-height:calc(100vh - 330px);margin-top:12px"><table class="resp" id="estTab"><thead><tr><th data-o="status" tabindex="0">Status</th><th data-o="produto" tabindex="0">Produto</th><th data-o="lote" tabindex="0">Lote</th><th class="num" data-o="qtd" tabindex="0">Qtd</th><th data-o="validade" tabindex="0">Validade</th><th class="num" data-o="dias" tabindex="0">Dias</th><th data-o="endereco" tabindex="0">Endereço</th><th class="num" data-o="preco" tabindex="0">Preço</th><th class="num" data-o="oferta" tabindex="0">Oferta</th><th></th></tr></thead><tbody id="est"></tbody></table></div>
      <div style="padding:14px 20px"><button id="maisEst" hidden>Carregar mais</button></div></div>
  </div>`;
};
PAGINAS.estoque.ligar = () => {
  $('#ss').innerHTML = ico('search');
  // no celular os seletores ficam atrás do botão "Filtros", que diz quantos estão valendo
  const contaFiltros = () => { const n = [E.gondola, E.marca, E.sempreco, E.por, E.desde].filter(Boolean).length; $('#fabre').textContent = n ? `Filtros (${n})` : 'Filtros'; };
  contaFiltros();
  $('#fabre').addEventListener('click', () => $('#fabre').setAttribute('aria-expanded', $('.filters').classList.toggle('aberto')));
  $('.filters').addEventListener('change', contaFiltros);
  $('#fst [aria-pressed=true]')?.scrollIntoView({ block: 'nearest', inline: 'center' });
  const recarrega = () => (E.vista === 'produto' ? EstGrp.carrega(true) : carregaEstoque(true));
  let deb;
  $('#fq').addEventListener('input', e => { clearTimeout(deb); deb = setTimeout(() => { E.q = e.target.value.trim(); recarrega(); }, 250); });
  $('#fgond').addEventListener('change', e => { E.gondola = e.target.value; recarrega(); });
  $('#fmarca').addEventListener('change', e => { E.marca = e.target.value; recarrega(); });
  $('#fpreco').addEventListener('change', e => { E.sempreco = e.target.value; recarrega(); });
  $('#fpor').addEventListener('change', e => { E.por = e.target.value; recarrega(); });
  $('#fdesde').addEventListener('change', e => { E.desde = e.target.value; recarrega(); });
  $('#fst').addEventListener('click', e => { const b = e.target.closest('button[data-st]'); if (!b) return; E.status = b.dataset.st; $$('#fst button').forEach(x => x.setAttribute('aria-pressed', x === b)); recarrega(); });
  $('#maisEst').addEventListener('click', () => carregaEstoque(false));
  // ordenar clicando no título da coluna: crescente, decrescente e volta à ordem padrão (validade)
  const marcaOrdem = () => $$('#estTab th[data-o]').forEach(t => { if (t.dataset.o === E.ordem) t.setAttribute('aria-sort', E.dir === 'desc' ? 'descending' : 'ascending'); else t.removeAttribute('aria-sort'); });
  const ordena = t => { const o = t.dataset.o; if (E.ordem !== o) { E.ordem = o; E.dir = 'asc'; } else if (E.dir === 'asc') E.dir = 'desc'; else { E.ordem = ''; E.dir = 'asc'; } marcaOrdem(); recarrega(); };
  $('#estTab thead').addEventListener('click', e => { const t = e.target.closest('th[data-o]'); if (t) ordena(t); });
  $('#estTab thead').addEventListener('keydown', e => { if (e.key !== 'Enter' && e.key !== ' ') return; const t = e.target.closest('th[data-o]'); if (t) { e.preventDefault(); ordena(t); } });
  marcaOrdem();
  $('#est').addEventListener('click', acaoLote);
  EstGrp.liga();
  $('#vista').addEventListener('click', e => {
    const b = e.target.closest('button[data-v]');
    if (!b || b.dataset.v === E.vista) return;
    E.vista = b.dataset.v; lsSet('estVista', E.vista);
    $$('#vista button').forEach(x => x.setAttribute('aria-pressed', String(x === b)));
    $('#cardGrp').hidden = E.vista !== 'produto'; $('#cardFlat').hidden = E.vista === 'produto';
    recarrega();
  });
  recarrega();
};

// opções do filtro "Colocado por": quem já colocou lotes (a seleção atual fica mesmo que a pessoa não apareça mais)
function preencheQuem(lista) {
  const s = $('#fpor');
  if (!s) return;
  const nomes = [...new Set([...(lista || []), ...(E.por ? [E.por] : [])])];
  s.innerHTML = '<option value="">Colocado por: todos</option>' + nomes.map(n => `<option ${n === E.por ? 'selected' : ''}>${esc(n)}</option>`).join('');
}

async function carregaEstoque(reset) {
  if (reset) { E.offset = 0; $('#est').innerHTML = ''; }
  const p = new URLSearchParams({ offset: E.offset, limite: 100 });
  if (E.ordem) { p.set('ordem', E.ordem); p.set('dir', E.dir); }
  for (const k of ['q', 'status', 'gondola', 'marca', 'sempreco', 'por', 'desde']) if (E[k]) p.set(k, E[k]);
  const r = await api('/api/lotes?' + p);
  preencheQuem(r.quem);
  E.total = r.total;
  $('#est').insertAdjacentHTML('beforeend', r.itens.map((l, i) => `
    <tr style="animation:rise .35s var(--ease) both;animation-delay:${Math.min(i, 14) * 25}ms"><td class="c-st">${pill(l.status, l.cor)}</td>
    <td class="c-pr"><div class="pname">${esc(l.nome || '(sem cadastro)')}</div><div class="xs muted">${esc(l.ean)}${l.marca ? ' · ' + esc(l.marca) : ''}</div></td>
    <td class="c-lt" data-l="Lote">${esc(l.lote)}${l.colocado_tipo ? `<div class="xs muted">${esc(colocadoTxt(l.colocado_por, l.colocado_em, l.colocado_tipo))}</div>` : ''}<div class="xs eg-conf ${confTxt(l).cls}">${esc(confTxt(l).txt)}</div></td><td class="c-qt num" data-l="Qtd">${l.qtd}</td><td class="c-vl nowrap" data-l="Validade">${brData(l.validade)}</td><td class="c-dd num" data-l="Dias">${l.dias}</td><td class="c-en">${addr(l.endereco, l.endereco_ok)}</td>
    <td class="c-pc num" data-l="Preço">${l.preco === null || l.preco === undefined ? `<button class="sm" data-act="preco" data-id="${l.id}">sem preço</button>` : brl(l.preco)}</td><td class="c-of num">${l.desconto ? `<b>${l.desconto}%</b>${l.preco_desc !== null ? `<div class="xs muted">${brl(l.preco_desc)}</div>` : ''}` : '—'}</td>
    <td class="c-ac nowrap"><button class="icon subtle sm" data-act="baixa" data-id="${l.id}" title="Dar baixa">${ico('minus')}</button><button class="icon subtle sm" data-act="ajuste" data-id="${l.id}" title="Ajustar quantidade">${ico('edit')}</button><button class="icon subtle sm" data-act="mover" data-id="${l.id}" title="Mover de endereço">${ico('move')}</button></td></tr>`).join('')|| (reset ? '<tr><td colspan="10" class="muted" style="padding:32px;text-align:center">Nenhum lote com esses filtros.</td></tr>' : ''));
  E.offset += r.itens.length;
  $('#estInfo').textContent = `${int(Math.min(E.offset, E.total))} de ${int(E.total)} lotes`;
  $('#maisEst').hidden = E.offset >= E.total;
  window.__lotes = Object.assign(window.__lotes || {}, Object.fromEntries(r.itens.map(l => [l.id, l])));
}

async function acaoLote(e) {
  const b = e.target.closest('button[data-act]');
  if (!b) return;
  const l = window.__lotes[b.dataset.id];
  const nome = `${l.nome || l.ean} · lote ${l.lote} · ${l.endereco || 'sem endereço'}`;
  let ok = false;
  if (b.dataset.act === 'preco') {
    const d = await dialogo({ titulo: 'Preço de venda', sub: l.nome || l.ean, campos: [{ id: 'p', label: 'Preço (R$)', inputmode: 'decimal' }] });
    if (!d) return;
    const pv = parsePreco(d.p);
    if (pv === null || Number.isNaN(pv)) return toast('Preço inválido. Digite só números, ex.: 39,90 ou 1.299,90', 'bad', 4000);
    try { await api('/api/produtos', { method: 'POST', body: { ean: l.ean, nome: l.nome || l.ean, preco: pv } }); toast('Preço salvo', 'ok'); ok = true; }
    catch (er) { return toast(er.message, 'bad', 5000); }
  } else if (b.dataset.act === 'baixa') {
    const d = await Causa.dialogoBaixa({ sub: `${nome} — saldo ${l.qtd}`, saldo: l.qtd, motivos: S.cfg.motivos_baixa, vencido: l.dias <= 0 });
    if (d) ok = await enviar({ tipo: 'BAIXA', lote_id: l.id, qtd: d.qtd, motivo: d.motivo, causa: d.causa }, 'Baixa registrada');
  } else if (b.dataset.act === 'ajuste') {
    const d = await dialogo({ titulo: 'Ajustar quantidade', sub: `${nome} — saldo ${l.qtd}`, campos: [{ id: 'qtd', label: 'Quantidade contada', tipo: 'number', min: 0, valor: l.qtd, inputmode: 'numeric' }] });
    // vai o saldo que a tela mostrava: se outra pessoa mexeu no lote, o servidor recusa e a lista é recarregada
    if (d) ok = await enviar({ tipo: 'AJUSTE', lote_id: l.id, qtd: d.qtd, motivo: 'Ajuste pelo painel', saldo_visto: l.qtd, atualizado_visto: l.atualizado_em }, 'Quantidade ajustada',
      'O saldo mudou e nada foi gravado. Confira o número novo na lista e ajuste de novo.');
  } else {
    const d = await dialogo({ titulo: 'Mover de endereço', sub: `${nome} — saldo ${l.qtd}`, campos: [
      { id: 'qtd', label: 'Quantidade a mover', tipo: 'number', min: 1, valor: l.qtd, inputmode: 'numeric' },
      { id: 'dest', label: 'Endereço de destino (gôndola-lado-prateleira)', dica: v => (parseEndereco(v).valido ? descEndereco(v) : v ? 'Use o padrão 1-B-3 (lado A ou B, prateleira 1–5) ou 1-F / 1-C para pontas' : '') }] });
    if (d) ok = await enviar({ tipo: 'TRANSFERENCIA', lote_id: l.id, qtd: d.qtd, endereco_destino: d.dest }, 'Lote movido');
  }
  if (ok) { carregaResumo(); if (E.vista === 'produto') return EstGrp.recarrega(); const n = E.offset; E.offset = 0; $('#est').innerHTML = ''; do { await carregaEstoque(false); } while (E.offset < Math.min(n, E.total) && E.offset > 0); }
}


// ---------- movimentações ----------
const TIPO_TXT = { IMPORT: 'Carga inicial', RECEBIMENTO: 'Recebimento', CONTAGEM: 'Contagem', AJUSTE: 'Ajuste', BAIXA: 'Baixa', ETIQUETA: 'Etiqueta de desconto', TRANSF_SAIDA: 'Transferência (saída)', TRANSF_ENTRADA: 'Transferência (entrada)' };
const TIPO_COR = { IMPORT: '#8e8e93', RECEBIMENTO: '#22c55e', CONTAGEM: '#2f7de1', AJUSTE: '#f59e0b', BAIXA: '#e11d48', ETIQUETA: '#14b8a6', TRANSF_SAIDA: '#8b5cf6', TRANSF_ENTRADA: '#8b5cf6' };
PAGINAS.mov = async () => {
  const ev = await api('/api/eventos?limite=300');
  return `<div class="card reveal"><div class="tl">${ev.map((e, i) => `<div class="ev" style="--c:${TIPO_COR[e.tipo] || '#8e8e93'};${e.desfeito ? 'opacity:.45' : ''};${i < 12 ? `animation:rise .4s var(--ease) both;animation-delay:${i * 35}ms` : ''}">
    <div style="display:flex;gap:12px;align-items:baseline;justify-content:space-between;flex-wrap:wrap"><div><b>${esc(TIPO_TXT[e.tipo] || e.tipo)}</b>${e.historico ? ' <span class="xs faint">(histórico)</span>' : ''} · ${esc(e.nome || e.ean)}</div><div class="xs muted">${brDataHora(e.ts)} · ${esc(e.operador || '')}</div></div>
    <div class="xs muted" style="margin-top:2px">${e.lote ? 'lote ' + esc(e.lote) + ' · ' : ''}${e.endereco ? addr(e.endereco, U_ok(e.endereco)) + ' · ' : ''}<b style="color:${e.delta < 0 ? 'var(--bad)' : 'var(--good)'}">${e.delta > 0 ? '+' : ''}${e.delta}</b>${e.qtd_depois !== null ? ` → saldo ${e.qtd_depois}` : ''}${e.motivo ? ' · ' + esc(e.motivo) : ''}${e.causa ? ' · causa: ' + esc(e.causa) : ''}
    ${S.admin && !e.desfeito && !e.historico && e.tipo !== 'IMPORT' ? `<button class="sm subtle" data-grupo="${esc(e.grupo)}" style="margin-left:8px">${ico('undo')} Desfazer</button>` : ''}${e.desfeito ? ' · <i>desfeito</i>' + (e.estornado_por ? ' por '+esc(e.estornado_por)+' · '+brDataHora(e.estornado_em) : '') : ''}</div></div>`).join('')}</div></div>`;
};
const U_ok = e => parseEndereco(e).valido;
PAGINAS.mov.ligar = () => view.firstElementChild?.addEventListener('click', async e => {
  const b = e.target.closest('button[data-grupo]');
  if (!b || !confirm('Desfazer este lançamento?')) return;
  try { await api('/api/desfazer', { method: 'POST', body: { grupo: b.dataset.grupo } }); toast('Lançamento desfeito', 'ok'); rota(); }
  catch (er) { toast(er.message, 'bad', 5000); }
});

// ---------- configurações ----------
function resumoDesconto(f) {
  const partes = (f.categorias || []).map(c => esc(c.nome) + ' <b>' + c.pct + '%</b>');
  if (f.legadoRacao !== false && f.desconto_racao !== f.desconto) partes.push('Ração (regra anterior) <b>' + f.desconto_racao + '%</b>');
  partes.push('Geral <b>' + f.desconto + '%</b>');
  return partes.join(' · ');
}

function ligarRegras() {
  const painel = $('#sfRegras'), cfg = S.cfg;
  if (!painel) return;
  const moderno = !!cfg.regras_categorias;
  const faixas = structuredClone(cfg.faixas);
  const chave = s => s.trim().replace(/\s+/g, ' ').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase();
  const nomes = new Map();
  for (const f of faixas) for (const c of f.categorias || []) nomes.set(chave(c.nome), c.nome);
  let legado = faixas.some(f => f.legadoRacao !== false), atual = legado ? 'legado' : '';
  let opcoes = [];
  const sf = $('#salvaFaixas');
  function desenhar() {
    const selecionada = atual.startsWith('cat:') ? nomes.get(atual.slice(4)) : null;
    const cab = selecionada || (atual === 'legado' ? 'Ração' : '');
    const campo = (i, k, valor, rot, dica = '') => `<input type="number" aria-label="${esc(rot + ' · ' + faixas[i].status)}" min="0" ${k === 'ate' ? 'step="1"' : 'max="100" step="any"'} data-i="${i}" data-k="${k}" value="${valor ?? ''}" placeholder="${dica}" ${S.admin && i ? '' : 'disabled'}>`;
    painel.innerHTML = `${moderno ? `<label class="f" for="sfCategoria">Categoria para comparar com a regra geral</label>
      <select id="sfCategoria" aria-describedby="sfDicaCategoria"><option value="">Somente geral</option>${legado ? '<option value="legado">Ração · regra anterior</option>' : ''}${[...nomes].map(([k,v]) => `<option value="cat:${esc(k)}">${esc(v)}</option>`).join('')}</select>
      ${S.admin ? `<div class="sf-linha"><input id="sfNovaCat" aria-label="Nova categoria" list="sfCategorias" placeholder="Ex.: Higiene" maxlength="60"><datalist id="sfCategorias">${opcoes.map(x => '<option value="' + esc(x) + '"></option>').join('')}</datalist><button type="button" id="sfAddCat">Adicionar</button></div>
        ${cab ? '<button class="sm subtle" type="button" id="sfTirarCat">Remover regra desta categoria</button>' : ''}` : ''}
      <p class="small muted" id="sfDicaCategoria">${selecionada ? (legado ? 'Deixe o campo vazio para usar a regra de ração, quando aplicável, ou a geral.' : 'Deixe o campo vazio para usar o desconto geral.') + ' Digite 0 para não sugerir desconto. Use o mesmo nome da categoria no cadastro do produto.' : legado && atual === 'legado' ? 'Regra anterior por tipo de produto. Uma categoria específica tem prioridade.' : 'A regra geral vale para os produtos sem exceção de categoria.'}</p>` : '<p class="small muted">O servidor atual aceita apenas as regras antigas.</p>'}
      <div class="scroll"><table><thead><tr><th>Status</th><th>Até (dias)</th><th>Geral %</th>${cab ? '<th>' + esc(cab) + ' %</th>' : ''}</tr></thead>
      <tbody id="faixas">${faixas.map((f,i) => `<tr><td>${pill(f.status,f.cor)}</td><td>${f.ate === null ? 'acima' : campo(i,'ate',f.ate,'Até quantos dias')}</td><td>${campo(i,'desconto',f.desconto,'Geral %')}</td>${cab ? '<td>' + campo(i,'especial', !i ? 0 : selecionada ? f.categorias?.find(c => chave(c.nome) === chave(selecionada))?.pct : f.desconto_racao,cab + ' %', selecionada && legado ? 'Padrão' : 'Geral') + '</td>' : ''}</tr>`).join('')}</tbody></table></div>
      ${moderno && S.admin ? '<button class="sm" type="button" id="sfSimular" aria-describedby="sfDicaSimulacao">Simular no estoque</button><p id="sfDicaSimulacao" class="small muted">Confira o efeito das alterações nos lotes atuais. A simulação não salva nada.</p><p id="sfImpacto" role="status" class="small"></p>' : ''}`;
    if ($('#sfCategoria')) $('#sfCategoria').value = atual;
  }
  function ler() {
    for (const el of painel.querySelectorAll('#faixas input:not(:disabled)')) {
      const f = faixas[+el.dataset.i], k = el.dataset.k, v = el.valueAsNumber;
      const cat = atual.startsWith('cat:') && k === 'especial';
      if (!el.validity.valid || (!cat && !Number.isFinite(v))) { el.focus(); toast('Confira o valor de ' + el.getAttribute('aria-label'), 'bad'); return false; }
      if (cat) {
        const nome = nomes.get(atual.slice(4));
        f.categorias = (f.categorias || []).filter(c => chave(c.nome) !== chave(nome));
        if (Number.isFinite(v)) f.categorias.push({ nome, pct: v });
      } else f[k === 'especial' ? 'desconto_racao' : k] = v;
    }
    if (moderno) for (const f of faixas) {
      f.categorias ||= [];
      f.legadoRacao = legado;
      if (!legado) f.desconto_racao = f.desconto;
    }
    return true;
  }
  desenhar();
  if (moderno && sf) api('/api/config/categorias').then(lista => {
    opcoes = lista;
    painel.querySelector('#sfCategorias')?.replaceChildren(...lista.map(x => new Option(x,x)));
  }).catch(() => {});
  let revisao = 0;
  const avisoPrevia = 'As regras mudaram. Simule novamente para atualizar a prévia.';
  function invalidar() {
    revisao++;
    const aviso = $('#sfImpacto', painel), botao = $('#sfSimular', painel);
    if (aviso?.textContent && aviso.textContent !== avisoPrevia) aviso.textContent = avisoPrevia;
    botao?.removeAttribute('aria-disabled');
  }
  painel.addEventListener('input', e => { if (e.target.closest('#faixas input')) invalidar(); });
  painel.addEventListener('change', e => {
    if (e.target.id !== 'sfCategoria') return;
    if (!ler()) { e.target.value = atual; return; }
    invalidar();
    atual = e.target.value; desenhar(); $('#sfCategoria').focus();
  });
  painel.addEventListener('click', async e => {
    const botao = e.target.closest('button');
    if (!sf || !botao || !['sfAddCat','sfTirarCat','sfSimular'].includes(botao.id) ||
      botao.getAttribute('aria-disabled') === 'true' || !ler()) return;
    if (botao.id === 'sfSimular') {
      const aviso = $('#sfImpacto', painel), inicio = ++revisao;
      const atualizada = () => inicio === revisao && aviso.isConnected;
      botao.setAttribute('aria-disabled', 'true');
      aviso.textContent = 'Simulando no estoque…';
      try {
        const r = await api('/api/config/previa', { method: 'POST', body: { faixas }, limite: 12000 });
        if (atualizada()) aviso.textContent = `Lotes avaliados: ${r.lotes}. Mudanças de faixa: ${r.status}. Descontos alterados: ${r.mudam}. Novas etiquetas: ${r.etiquetas}. Nada foi salvo.`;
      } catch (err) {
        if (atualizada()) aviso.textContent = 'Não foi possível simular. ' + err.message;
      } finally {
        if (atualizada()) botao.removeAttribute('aria-disabled');
      }
      return;
    }
    if (botao.id === 'sfAddCat') {
      const entrada = $('#sfNovaCat'), nome = entrada.value.trim().replace(/\s+/g,' '), k = chave(nome);
      if (!k || nomes.has(k) || nomes.size >= 40) {
        entrada.focus();
        return toast('Use uma categoria nova. Limite de 40 categorias.', 'bad');
      }
      nomes.set(k,nome); atual = 'cat:' + k;
    } else {
      if (!confirm('Remover esta regra ao salvar? Os produtos passarão a seguir as demais regras.')) return;
      if (atual === 'legado') legado = false;
      else {
        nomes.delete(atual.slice(4));
        for (const f of faixas) f.categorias = f.categorias?.filter(c => chave(c.nome) !== atual.slice(4)) || [];
      }
      atual = '';
    }
    invalidar();
    desenhar(); $('#sfCategoria').focus();
  });
  sf?.addEventListener('click', async () => {
    if (!ler()) return;
    const val = $('#valMin');
    if (!val.value || !val.reportValidity()) return val.focus();
    invalidar();
    sf.disabled = true;
    try {
      await api('/api/config', { method: 'PUT', body: { faixas, validade_minima: Number(val.value), ...(moderno ? { anteriores: cfg.faixas } : {}) } });
      toast('Regras salvas', 'ok'); S.resumo = null; rota();
    } catch (e) { toast(e.message, 'bad', 5000); }
    finally { sf.disabled = false; }
  });
}

function cartaoPlano(pref, gondolas) {
  if (!pref) return '';
  const { plano } = pref;
  const opcoes = Object.entries(gondolas).filter(([,g]) => g.tipo === 'gondola');
  return `<section class="card sf-plano" aria-labelledby="sfPlanoTitulo">
    <div class="head"><div><h2 id="sfPlanoTitulo">Personalização da loja</h2>
    <div class="sub">Plano ${esc(plano.nome)} · Layout e prateleiras</div></div>
    <details class="sf-ajuda"><summary aria-label="Ajuda sobre os planos">?</summary>
      <p>Essencial permite ajustar cada módulo. Profissional também guarda um padrão para a loja. Rede acrescenta medidas por gôndola. Ajuda e acessibilidade estão disponíveis em todos os planos.</p>
    </details></div>
    <p class="small">Selecione um módulo em Layout da loja para ajustar a largura, a quantidade de prateleiras e a altura de cada uma.</p>
    <form id="sfMedidas">
      <label class="f" for="sfDestino">Medidas para novos módulos</label>
      <select id="sfDestino"><option value="">Padrão da loja</option>
      ${opcoes.filter(([id]) => plano.porGondola || pref.excecoes[id]).map(([id,g]) => `<option value="${esc(id)}">Gôndola ${esc(id)}${g.nome ? ' · ' + esc(g.nome) : ''}</option>`).join('')}</select>
      <div class="sf-par">
        <label>Prateleiras<input id="sfQtd" type="number" min="1" max="10" required></label>
        <label>Altura em cm<input id="sfAlt" type="number" min="10" max="250" required></label>
      </div>
      <p class="small muted" id="sfOrigem"></p>
      <p class="small muted">Vale ao criar um plano para módulos sem configuração anterior. Preserva rascunhos, planos aplicados e estoque.</p>
      <div class="sf-botoes"><button id="sfGravar" class="primary">Salvar medidas</button>
      <button type="button" id="sfHerdar" hidden>Usar padrão da loja</button></div>
      <div role="status" class="small" id="sfResultado"></div>
    </form></section>`;
}
function ligarPlano() {
  const form = $('#sfMedidas');
  if (!form) return;
  const destino = $('#sfDestino'), qtd = $('#sfQtd'), altura = $('#sfAlt'), salvar = $('#sfGravar'), herdar = $('#sfHerdar'), aviso = $('#sfResultado');
  let pref = S.setCfg.preferencias;
  function mostrar() {
    const id = destino.value, proprio = pref.excecoes[id], modelo = proprio || pref.padrao;
    const pode = id ? pref.plano.porGondola : pref.plano.padrao;
    qtd.value = modelo.quantidade;
    altura.value = modelo.altura;
    qtd.disabled = altura.disabled = salvar.hidden = !pode;
    herdar.hidden = !pode || !proprio;
    $('#sfOrigem').textContent = !pode ? 'Medidas preservadas. Você pode editar módulos individualmente no layout.' :
      !id ? 'O padrão vale para gôndolas sem medidas próprias.' : proprio ? 'Esta gôndola tem medidas próprias.' : 'Esta gôndola usa o padrão da loja.';
    aviso.textContent = '';
  }
  async function gravar(medidas) {
    if (destino.disabled || salvar.hidden) return;
    destino.disabled = salvar.disabled = herdar.disabled = qtd.disabled = altura.disabled = true;
    try {
      pref = await api('/api/personalizacao', { method: 'PUT', body: { versao: pref.versao, gondola: destino.value ? Number(destino.value) : null, medidas } });
      mostrar();
      aviso.textContent = 'Medidas salvas.';
    } catch (e) { aviso.textContent = e.message; }
    finally { destino.disabled = salvar.disabled = herdar.disabled = qtd.disabled = altura.disabled = false; }
  }
  destino.addEventListener('change', mostrar);
  form.addEventListener('submit', e => { e.preventDefault(); gravar({ quantidade: qtd.valueAsNumber, altura: altura.valueAsNumber }); });
  herdar.addEventListener('click', () => gravar(null));
  mostrar();
}

PAGINAS.config = async () => {
  const [cfg, users, layout, setores, preferencias, gondolas] = await Promise.all([api('/api/config'), S.admin ? api('/api/usuarios').catch(() => null) : null,
    S.admin ? api('/api/layout').catch(() => null) : null, S.admin ? api('/api/setores').catch(() => ({})) : null,
    S.admin ? api('/api/personalizacao').catch(() => null) : null, S.admin ? api('/api/gondolas').catch(() => ({})) : {}]);
  S.cfg = cfg;
  const ativos = (users || []).filter(u => u.ativo).map(u => u.nome);
  const gIds = [...new Set([...Object.keys(gondolas).map(Number), ...(layout ? layout.gondolas.map(g => g.id) : []), ...Object.keys(setores || {}).map(Number)])].sort((a, b) => a - b);
  setAreas(cfg.areas, cfg);
  const ladosDe2 = g => {
    if (cfg.areas?.includes(g)) return ['P'];
    const lados = gondolas[g]?.lados || 'AB';
    return [...lados, ...((cfg.pontas || [9,10]).includes(g) ? ['PE', 'PD'] : ['F', 'C'])];
  };
  const ROT_LADO = { P: 'Área livre', A: 'Lado A', B: 'Lado B', F: 'Frente', C: 'Costas', PE: 'Pta. esq.', PD: 'Pta. dir.' };
  S.setCfg = { preferencias, gIds, ativos, ladosDe: ladosDe2, rotulos: ROT_LADO, setores: JSON.parse(JSON.stringify(setores || {})), sel: ativos[0] || null };
  const cartaoResp = !S.admin || !users ? '' : `<div class="card reveal" style="--i:3;grid-column:1/-1"><div class="head"><div><h2>Setores das gôndolas</h2><div class="sub">Defina quem acompanha cada lado no mapa e na ronda.</div></div><details class="sf-ajuda"><summary aria-label="Ajuda sobre responsáveis">?</summary><p>Escolha a pessoa e o setor para atribuir ou remover a responsabilidade, sem arrastar. Por exemplo, Ana cuida do lado A da gôndola 1. Depois, salve os setores. Ser responsável por um lado não muda as permissões de acesso.</p></details></div>
      <div id="setGrid"></div>
      <details class="setor-nomes"><summary>Dar nome aos setores (opcional, ex.: “Higiene”)</summary><div id="setNomes"></div></details>
      <div class="setor-salvar"><button type="button" class="primary" id="salvaSetores">${ico('check')} Salvar setores</button><p id="setAviso" role="status" class="small"></p></div></div>`;
  return `<div class="grid cols-2" style="align-items:start">
    <div class="grid">
      ${cartaoPlano(preferencias, gondolas)}
      <div class="card reveal"><div class="head"><div><h2>Regras de desconto</h2><div class="sub">Uma regra só para o painel, o mapa e o coletor</div></div><details class="sf-ajuda"><summary aria-label="Ajuda sobre regras de desconto">?</summary><p>Se a faixa vai até 15 dias, um lote com 15 dias restantes entra nela. Lotes vencidos não recebem sugestão de desconto. Para testar uma exceção, compare a regra geral com a categoria do produto e use “Simular no estoque” antes de salvar.</p></details></div>
        <div class="callout" style="margin-bottom:14px">${ico('info')}<div><b>Prevenção vigente:</b> consulte as faixas abaixo. Após salvar, os descontos passam a valer no painel, no mapa e no coletor.</div></div>
        <div id="sfRegras"></div>
        <label class="small" style="display:flex;gap:10px;align-items:center;flex-wrap:wrap;margin-top:14px">Avisar no recebimento quando o lote chegar com menos de <input type="number" id="valMin" min="0" max="365" style="width:90px" value="${cfg.validade_minima ?? 90}" ${S.admin ? '' : 'disabled'}> dias <span class="xs muted">(0 = não avisar)</span></label>
        ${S.admin ? `<div style="margin-top:14px"><button class="primary" id="salvaFaixas">${ico('check')} Salvar regras</button></div>` : '<p class="small muted" style="margin-top:12px">Só administradores podem alterar.</p>'}</div>
      <div class="card reveal" style="--i:1"><div class="head"><h2>Dados</h2></div>
        <div class="editbar"><a class="btn" href="/api/export.xlsx" download>${ico('download')} Exportar .xlsx</a> <a class="btn" href="/briefing" target="_blank" rel="noopener">Briefing do dia (1 página)</a> <a class="btn" href="/briefing-semanal" target="_blank" rel="noopener">Briefing semanal (1 página)</a> <a class="btn" href="/rma" target="_blank" rel="noopener">Lista de avaria e RMA</a> <a class="btn" href="#/folha">${ico('camera')} Importar folha</a>
</div>
        ${S.admin ? `<hr style="border:0;border-top:1px solid var(--line);margin:18px 0"><h3 style="margin-bottom:8px">Importar planilha</h3><p class="small muted" style="margin-bottom:10px">Formato do Controle_Validade (abas Produtos, FIFO, Histórico, Recebimento) ou o arquivo exportado aqui. Limite de ~4 MB; para a carga grande, use <code>npm run import</code>.</p>
        <input type="file" id="arq" accept=".xlsx"><label class="small" style="display:flex;gap:8px;align-items:center;margin:12px 0"><input type="checkbox" id="subst" style="width:auto;min-height:0"> Substituir todo o estoque e as movimentações atuais</label>
        <button id="importar">${ico('upload')} Importar</button><pre id="impRel" class="small" style="white-space:pre-wrap;margin-top:12px"></pre>` : ''}</div>
    </div>
    ${S.admin ? `<div class="card reveal" style="--i:2"><div class="head"><div><h2>Equipe</h2><div class="sub">${S.login ? 'Cada pessoa entra com nome e PIN' : 'Login desligado neste computador — crie os acessos antes de publicar'}</div></div><button class="sm" id="novoUser">${ico('plus')} Novo</button></div>
      ${users ? users.map(u => `<div class="row" style="grid-template-columns:auto 1fr auto;${u.ativo ? '' : 'opacity:.5'}"><div class="avatar" style="width:36px;height:36px">${esc(u.nome.slice(0, 1))}</div><div><div class="pname">${esc(u.nome)}</div><div class="xs muted">${u.papel === 'admin' ? 'Administrador' : 'Operador'} · ${u.bloqueado_ate && u.bloqueado_ate > new Date().toISOString() ? '<span style="color:var(--bad)">bloqueado por tentativas erradas (crie um PIN novo para liberar)</span>' : u.tem_pin ? 'PIN definido' + (u.falhas ? ` · <span style="color:var(--warn)">${u.falhas} tentativa${u.falhas > 1 ? 's' : ''} errada${u.falhas > 1 ? 's' : ''}</span>` : '') : '<span style="color:var(--warn)">sem PIN (não consegue entrar)</span>'}${u.ativo ? '' : ' · inativo'}</div></div>
        <div class="nowrap"><button class="sm" data-pin="${esc(u.nome)}">${ico('lock')} PIN</button> <button class="sm subtle" data-ativo="${esc(u.nome)}" data-v="${u.ativo ? 0 : 1}">${u.ativo ? 'Desativar' : 'Ativar'}</button></div></div>`).join('') : '<p class="muted">Não foi possível listar.</p>'}</div>` : ''}
    ${S.admin && lsGet('eu', {}).nome_loja !== undefined ? `<div class="card reveal" style="--i:2"><div class="head"><div><h2>Nome da loja</h2><div class="sub">Aparece no menu, na TV e nos relatórios</div></div></div><form id="fLoja" style="display:flex;gap:10px"><input id="cfgLoja" maxlength="60" aria-label="Nome da loja" value="${esc(lsGet('eu', null)?.nome_loja || '')}" placeholder="Ex.: Pet Shop Centro" style="flex:1;min-width:0"><button class="primary">Salvar</button></form></div>` : ''}
    ${S.admin ? `<div class="card reveal" style="--i:2" id="cartaoCel"><div class="head"><div><h2>Conectar outro aparelho</h2><div class="sub">Ligue mais um computador ou celular a esta loja</div></div></div><div id="celCorpo" class="small muted">Verificando o endereço da loja…</div></div>` : ''}
    ${cartaoResp}
  </div>`;
};
async function mostraConectar() {
  const c = $('#celCorpo'); if (!c) return;
  let p;
  try { p = await api('/api/ping'); } catch { c.textContent = 'Sem conexão com o servidor agora.'; return; }
  if (p.api !== 1) { c.textContent = 'O servidor desta loja está numa versão anterior e ainda não aceita o app do celular.'; return; }
  if (!p.endereco) { c.textContent = 'Esta loja só existe neste computador. Outro computador ou celular só entra quando ela tiver um servidor com endereço próprio (https).'; return; }
  c.innerHTML = '<div id="celQr" style="background:#fff;padding:12px;border-radius:12px;width:max-content;max-width:100%" role="img" aria-label="Código para conectar o celular"></div><p style="margin:12px 0 0"><b>Celular:</b> abra o app StockFlow e leia o código acima.</p><p style="margin:6px 0 0"><b>Computador:</b> instale o StockFlow, responda que a loja já usa e cole o endereço abaixo.</p><div style="display:flex;flex-wrap:wrap;gap:10px;align-items:center;margin-top:12px"><code id="celEnd" style="overflow-wrap:anywhere;user-select:all;font-size:14px;color:var(--ink)"></code><button class="sm" id="celCopia">Copiar endereço</button></div>';
  $('#celEnd').textContent = p.endereco;
  $('#celCopia').addEventListener('click', async () => (await copiaTexto(p.endereco)) ? toast('Endereço copiado', 'ok') : toast('Não deu para copiar. Selecione o endereço e use Ctrl+C.', 'bad'));
  try { await Scanner.carregaZxing(); $('#celQr').appendChild(new ZXing.BrowserQRCodeSvgWriter().write(p.endereco, 200, 200)); } catch { $('#celQr').remove(); }
}
PAGINAS.config.ligar = () => {
  ligarPlano();
  mostraConectar();
  // no celular não há menu "Sobre": a versão fica aqui, com a compilação para quem relata um problema
  if (window.SFApp) fetch('/versao.json').then(r => r.json()).then(v => { if (v.nome && rota.atual?.startsWith('config') && !$('#versaoApp')) view.insertAdjacentHTML('beforeend', `<p class="small muted" id="versaoApp" style="text-align:center;margin-top:16px">StockFlow ${esc(v.nome)}${v.compilacao ? ' · compilação ' + int(v.compilacao) : ''}</p>`); }).catch(() => {});
  const SC = S.setCfg, sgrid = $('#setGrid');
  const nomeBonito = n => n.charAt(0) + n.slice(1).toLowerCase();
  const tem = (g, l, p) => !!(SC.setores[g] && SC.setores[g][l] && SC.setores[g][l].resp.includes(p));
  const poe = (g, l, p, v) => {
    const s = ((SC.setores[g] = SC.setores[g] || {})[l] = SC.setores[g][l] || { nome: '', resp: [] });
    s.resp = s.resp.filter(x => x !== p); if (v) s.resp.push(p);
  };
  let armado = null, arrastou = false, alvoEscolhido = '', edicao = 0;
  const avisoSetores = $('#setAviso');
  const nomesDe = (g, l) => (SC.setores[g] && SC.setores[g][l] && SC.setores[g][l].resp) || [];
  const alvos = new Map(SC.gIds.flatMap(g => SC.ladosDe(g).map(l => [
    g + '-' + l, { g, l, rotulo: `Gôndola ${g} · ${SC.rotulos[l]}` },
  ])));
  const guardaEdicao = mensagem => {
    edicao++;
    if (avisoSetores) {
      const atual = mensagem ? mensagem + ' Salve os setores para confirmar.' : 'Alterações não salvas.';
      if (avisoSetores.textContent !== atual) avisoSetores.textContent = atual;
    }
  };
  const atualizarAtalho = () => {
    const pessoa = $('#setPessoa', sgrid), setor = $('#setDestino', sgrid), aplicar = $('#setAtribuir', sgrid);
    if (!aplicar) return;
    pessoa.value = armado || '';
    setor.value = alvoEscolhido;
    const alvo = alvos.get(alvoEscolhido);
    const remover = !!(armado && alvo && tem(alvo.g, alvo.l, armado));
    aplicar.textContent = remover ? 'Remover responsável' : 'Atribuir responsável';
    aplicar.disabled = !armado || !alvo;
    sgrid.querySelectorAll('.nome-card').forEach(card => card.setAttribute('aria-pressed', String(card.dataset.p === armado)));
  };
  const desenhaSet = () => {
    if (!sgrid) return;
    if (!SC.ativos.length) { sgrid.innerHTML = '<p class="muted">Cadastre a equipe primeiro.</p>'; return; }
    if (!alvos.size) { sgrid.innerHTML = '<p class="muted">Nenhum setor por aqui. Configure uma gôndola no mapa primeiro.</p>'; return; }
    sgrid.innerHTML = `<fieldset class="set-atalho" aria-describedby="setComo">
      <legend>Escolher responsável</legend>
      <p class="small muted" id="setComo">Escolha uma pessoa e um setor. Use o botão para atribuir ou remover.</p>
      <div class="set-atalho-campos">
        <div><label class="f" for="setPessoa">Pessoa</label><select id="setPessoa"><option value="">Escolher pessoa</option>${SC.ativos.map(n => `<option value="${esc(n)}">${esc(nomeBonito(n))}</option>`).join('')}</select></div>
        <div><label class="f" for="setDestino">Setor</label><select id="setDestino"><option value="">Escolher setor</option>${[...alvos].map(([id, alvo]) => `<option value="${esc(id)}">${esc(alvo.rotulo)}</option>`).join('')}</select></div>
        <button type="button" id="setAtribuir" disabled>Atribuir responsável</button>
      </div>
    </fieldset>
    <div class="set-pal"><p class="small muted">Se preferir, arraste o nome ou toque no nome e depois no lado da gôndola.</p>
      <div class="chips" style="margin:8px 0 0">${SC.ativos.map(n => `<button class="chip nome-card" type="button" data-p="${esc(n)}" aria-pressed="${armado === n}">${esc(nomeBonito(n))}</button>`).join('')}</div></div>
    <div class="set-gs">${SC.gIds.map(g => `<div class="set-g"><b class="set-n">${g}</b><div class="set-ls">${SC.ladosDe(g).map(l => `<div class="set-l" data-g="${g}" data-l="${l}"><span class="set-ln">${SC.rotulos[l]}</span><span class="set-tags">${nomesDe(g, l).map(n => {
      const a = alvos.get(g + '-' + l);
      return `<button type="button" class="tag-nome" data-x="${esc(n)}" aria-label="${esc('Remover ' + nomeBonito(n) + ' de ' + a.rotulo)}">${esc(nomeBonito(n))}</button>`;
    }).join('')}</span></div>`).join('')}</div></div>`).join('')}</div>`;
    atualizarAtalho();
  };
  function alterarResponsavel(g, l, pessoa, adicionar, foco) {
    poe(g, l, pessoa, adicionar);
    const alvo = alvos.get(g + '-' + l);
    guardaEdicao(adicionar
      ? `${nomeBonito(pessoa)} agora acompanha ${alvo.rotulo}.`
      : `${nomeBonito(pessoa)} não acompanha mais ${alvo.rotulo}.`);
    desenhaSet();
    if (foco) $(foco, sgrid)?.focus({ preventScroll: foco === '#setAtribuir' });
  }
  const ligaDnd = () => {
    sgrid.addEventListener('change', e => {
      if (e.target.id === 'setPessoa') armado = e.target.value || null;
      else if (e.target.id === 'setDestino') alvoEscolhido = e.target.value;
      else return;
      atualizarAtalho();
    });
    sgrid.addEventListener('click', e => {
      if (arrastou) { arrastou = false; return; }
      const x = e.target.closest('.tag-nome'), card = e.target.closest('.nome-card'), slot = e.target.closest('.set-l');
      if (e.target.closest('#setAtribuir')) {
        const alvo = alvos.get(alvoEscolhido);
        if (armado && alvo) alterarResponsavel(alvo.g, alvo.l, armado, !tem(alvo.g, alvo.l, armado), '#setAtribuir');
        return;
      }
      if (x && slot) {
        alvoEscolhido = slot.dataset.g + '-' + slot.dataset.l;
        if (SC.ativos.includes(x.dataset.x)) armado = x.dataset.x;
        alterarResponsavel(+slot.dataset.g, slot.dataset.l, x.dataset.x, false, '#setPessoa');
        return;
      }
      if (card) { armado = armado === card.dataset.p ? null : card.dataset.p; atualizarAtalho(); return; }
      if (slot && armado) {
        const g = +slot.dataset.g, l = slot.dataset.l;
        alvoEscolhido = g + '-' + l;
        alterarResponsavel(g, l, armado, !tem(g, l, armado));
      }
    });
    sgrid.addEventListener('pointerdown', e => {
      const card = e.target.closest('.nome-card'); if (!card || e.button > 0) return;
      const nome = card.dataset.p, x0 = e.clientX, y0 = e.clientY; let fant = null, alvo = null;
      const sobre = ev => {
        const s = document.elementFromPoint(ev.clientX, ev.clientY)?.closest('.set-l');
        return s && sgrid.contains(s) ? s : null;
      };
      const mover = ev => {
        if (!fant && Math.hypot(ev.clientX - x0, ev.clientY - y0) < 6) return;
        if (!fant) { fant = document.createElement('div'); fant.className = 'nome-fantasma'; fant.textContent = nomeBonito(nome); document.body.appendChild(fant); }
        fant.style.transform = `translate(${ev.clientX + 8}px, ${ev.clientY + 8}px)`;
        const s = sobre(ev); if (s !== alvo) { if (alvo) alvo.classList.remove('alvo'); alvo = s; if (alvo) alvo.classList.add('alvo'); }
      };
      const fim = ev => {
        window.removeEventListener('pointermove', mover); window.removeEventListener('pointerup', fim); window.removeEventListener('pointercancel', fim);
        if (!fant) return;                                   // foi só um toque: o clique arma o nome
        const s = sobre(ev); fant.remove(); if (alvo) alvo.classList.remove('alvo');
        arrastou = true; setTimeout(() => { arrastou = false; }, 0);
        if (s && ev.type === 'pointerup') {
          alterarResponsavel(+s.dataset.g, s.dataset.l, nome, true);
        }
      };
      window.addEventListener('pointermove', mover); window.addEventListener('pointerup', fim); window.addEventListener('pointercancel', fim);
    });
  };
  if (sgrid) {
    desenhaSet(); ligaDnd();
    $('#setNomes').innerHTML = `<div class="rg">${SC.gIds.map(g => `<div class="rg-row nm"><b class="rg-n">${g}</b>${SC.ladosDe(g).map(l => `<input type="text" maxlength="40" data-g="${g}" data-l="${l}" placeholder="${SC.rotulos[l]}" value="${esc((SC.setores[g] && SC.setores[g][l] && SC.setores[g][l].nome) || '')}" aria-label="Nome do setor, gôndola ${g}, ${SC.rotulos[l]}">`).join('')}</div>`).join('')}</div>`;
    $('#setNomes').addEventListener('input', e => {
      const i = e.target.closest('input[data-l]'); if (!i) return;
      const s = ((SC.setores[i.dataset.g] = SC.setores[i.dataset.g] || {})[i.dataset.l] = SC.setores[i.dataset.g][i.dataset.l] || { nome: '', resp: [] });
      s.nome = i.value.trim();
      guardaEdicao();
    });
  }
  const ss = $('#salvaSetores');
  if (ss) ss.addEventListener('click', async () => {
    if (ss.getAttribute('aria-disabled') === 'true') return;
    const inicio = edicao, r = {};
    for (const g of Object.keys(SC.setores)) for (const l of Object.keys(SC.setores[g])) {
      const s = SC.setores[g][l]; if (s.nome || s.resp.length) (r[g] = r[g] || {})[l] = { nome: s.nome, resp: s.resp };
    }
    ss.setAttribute('aria-disabled', 'true');
    avisoSetores.textContent = 'Salvando setores…';
    try {
      await api('/api/setores', { method: 'PUT', body: r });
      avisoSetores.textContent = edicao === inicio ? 'Setores salvos.' : 'Ainda há alterações não salvas.';
    } catch (e) {
      avisoSetores.textContent = 'Não foi possível salvar. ' + e.message;
    } finally {
      ss.removeAttribute('aria-disabled');
    }
  });
  ligarRegras();
  $('#fLoja')?.addEventListener('submit', async e => {
    e.preventDefault();
    try { const r = await api('/api/config', { method: 'PUT', body: { nome_loja: $('#cfgLoja').value } }); lsSet('eu', { ...lsGet('eu', {}), nome_loja: r.nome_loja }); $('#nomeLoja').textContent = nomeLoja(); toast('Nome da loja salvo', 'ok'); }
    catch (er) { toast(er.message, 'bad', 5000); }
  });
  const imp = $('#importar');
  if (imp) imp.addEventListener('click', async () => {
    const f = $('#arq').files[0];
    if (!f) return toast('Escolha um arquivo .xlsx', 'bad');
    const subst = $('#subst').checked;
    if (subst && !confirm('Isso apaga o estoque e as movimentações atuais. Continuar?')) return;
    $('#impRel').textContent = 'Importando…';
    try {
      const r = await api('/api/import' + (subst ? '?substituir=1' : ''), { method: 'POST', body: await f.arrayBuffer() });
      $('#impRel').textContent = `Produtos: ${r.produtos}\nLotes: ${r.lotes} (${r.lotes_agrupados} agrupados)\nBaixas históricas: ${r.baixas_historico}\nRecebimentos históricos: ${r.recebimentos_historico}` + (r.avisos.length ? '\n\nAvisos:\n- ' + r.avisos.slice(0, 15).join('\n- ') : '');
      S.resumo = null; carregaResumo();
    } catch (e) { $('#impRel').textContent = ''; toast(e.message, 'bad', 6000); }
  });
  const nu = $('#novoUser');
  if (nu) nu.addEventListener('click', async () => {
    const d = await dialogo({ titulo: 'Novo usuário', sub: 'O PIN tem de 6 a 8 números.', campos: [{ id: 'nome', label: 'Nome' }, { id: 'pin', label: 'PIN (aparece na tela para você conferir)', tipo: 'text', inputmode: 'numeric' }, { id: 'papel', label: 'Papel', tipo: 'select', opcoes: ['operador', 'admin'] }], ok: 'Criar' });
    if (d) try { await api('/api/usuarios', { method: 'POST', body: d }); toast('Usuário criado', 'ok'); rota(); } catch (e) { toast(e.message, 'bad', 5000); }
  });
  $$('[data-pin]').forEach(b => b.addEventListener('click', async () => {
    const d = await dialogo({ titulo: 'Novo PIN', sub: b.dataset.pin, campos: [{ id: 'pin', label: 'PIN (6 a 8 números — aparece na tela para você conferir)', tipo: 'text', inputmode: 'numeric' }], ok: 'Salvar' });
    if (d) try { await api('/api/usuarios/' + encodeURIComponent(b.dataset.pin), { method: 'PUT', body: { pin: d.pin } }); toast('PIN atualizado', 'ok'); rota(); } catch (e) { toast(e.message, 'bad', 5000); }
  }));
  $$('[data-ativo]').forEach(b => b.addEventListener('click', async () => {
    try { await api('/api/usuarios/' + encodeURIComponent(b.dataset.ativo), { method: 'PUT', body: { ativo: b.dataset.v === '1' } }); rota(); } catch (e) { toast(e.message, 'bad', 5000); }
  }));
};

// ---------- início ----------
(async () => {
  for (const [id, ic] of [['i-geral', 'grid'], ['i-mapa', 'map'], ['i-estoque', 'layers'], ['i-mov', 'clock'], ['i-config', 'sliders'], ['i-coletor', 'scan'], ['i-mais', 'more'], ['i-conferencias', 'clipboard'], ['m-conferencias', 'clipboard'],
    ['i-aprender', 'trend'], ['m-aprender', 'trend'], ['i-tv', 'tv'], ['m-tv', 'tv'], ['i-planograma', 'layers'], ['m-planograma', 'layers'], ['m-mov', 'clock'], ['m-config', 'sliders'], ['m-export', 'download'], ['m-sair', 'logout']]) $('#' + id).innerHTML = ico(ic, 22);
  $('#atualiza').innerHTML = ico('refresh');
  $('#export').innerHTML = ico('download') + ' Exportar planilha (.xlsx)';
  $('#brief').innerHTML = ico('clock') + ' Briefing do dia';
  $('#briefS').innerHTML = ico('trend') + ' Briefing semanal';
  $('#menuBtn').innerHTML = ico('menu');
  $('#aparBtn').innerHTML = ico('sun');
  $('#relBtn').innerHTML = ico('clipboard') + ' Relatórios <span class="caret">' + ico('chevron') + '</span>';
  // menus suspensos
  const menus = [['relBtn', 'relMenu'], ['aparBtn', 'aparMenu']];
  const fechaMenus = () => menus.forEach(([b, m]) => { $('#' + m).hidden = true; $('#' + b).setAttribute('aria-expanded', 'false'); });
  menus.forEach(([b, m]) => $('#' + b).addEventListener('click', e => { e.stopPropagation(); const abre = $('#' + m).hidden; fechaMenus(); $('#' + m).hidden = !abre; $('#' + b).setAttribute('aria-expanded', String(abre)); }));
  document.addEventListener('click', e => { if (!e.target.closest('.menu')) fechaMenus(); });
  document.addEventListener('keydown', e => { if (e.key === 'Escape') fechaMenus(); });
  window.addEventListener('hashchange', fechaMenus);
  $$('#relMenu a').forEach(a => a.addEventListener('click', fechaMenus));
  // aparência: tema e densidade (o que a pessoa escolhe fica neste aparelho)
  const html = document.documentElement;
  const marca = (id, v) => $$('#' + id + ' button').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.v === v)));
  const aplicaTema = v => { if (v === 'claro') html.dataset.theme = 'light'; else if (v === 'escuro') html.dataset.theme = 'dark'; else delete html.dataset.theme; marca('segTema', v); };
  const aplicaDens = v => { html.classList.toggle('compacto', v === 'compacto'); marca('segDens', v); };
  aplicaTema(lsGet('tema', 'auto')); aplicaDens(lsGet('densidade', 'confortavel'));
  $('#segTema').addEventListener('click', e => { const b = e.target.closest('button[data-v]'); if (b) { lsSet('tema', b.dataset.v); aplicaTema(b.dataset.v); } });
  $('#segDens').addEventListener('click', e => { const b = e.target.closest('button[data-v]'); if (b) { lsSet('densidade', b.dataset.v); aplicaDens(b.dataset.v); } });
  // menu lateral: expandido ou só ícones (no PC)
  const aplicaLado = v => {
    const trilho = v === 'trilho';
    html.classList.toggle('trilho', trilho);
    const mb = $('#menuBtn'); mb.title = trilho ? 'Expandir menu' : 'Recolher menu'; mb.setAttribute('aria-label', mb.title); mb.setAttribute('aria-expanded', String(!trilho));
    $$('.side .nav[data-r]').forEach(a => { const l = $('.lbl', a); if (!l) return; if (trilho) a.title = l.textContent; else a.removeAttribute('title'); });
  };
  aplicaLado(lsGet('lateral', 'cheia'));
  $('#menuBtn').addEventListener('click', () => { const v = html.classList.contains('trilho') ? 'cheia' : 'trilho'; lsSet('lateral', v); aplicaLado(v); });
  // teclado do celular aberto: a barra de baixo sai do caminho e o campo ganha a altura dela
  let alto = innerHeight, largo = innerWidth;
  const teclado = () => {
    if (innerWidth !== largo) { largo = innerWidth; alto = innerHeight; }
    const agora = window.visualViewport?.height ?? innerHeight; alto = Math.max(alto, agora);
    html.classList.toggle('teclado', alto - agora > 150 && !!document.activeElement?.matches('input, textarea, select, [contenteditable]'));
  };
  (window.visualViewport || window).addEventListener('resize', teclado);
  $('#voltar').innerHTML = ico('chevron');
  $('#voltar').addEventListener('click', () => { if (history.length > 1) history.back(); else location.hash = '#/geral'; });
  $('#maisBtn').addEventListener('click', alternaMais);
  if (window.Escala?.cabe()) {
    const marcaEscala = () => $$('#segEscala button').forEach(b => b.setAttribute('aria-pressed', String(+b.dataset.v === Escala.atual())));
    marcaEscala(); $('#maisBtn').addEventListener('click', marcaEscala); $('#segEscala').addEventListener('click', e => { const b = e.target.closest('button[data-v]'); if (b) { Escala.escolhe(+b.dataset.v); marcaEscala(); } });
  }
  $('#maisBack').addEventListener('click', fechaMais);
  $$('.sheet-item').forEach(a => a.addEventListener('click', fechaMais));
  document.addEventListener('keydown', e => { if (e.key === 'Escape') fechaMais(); });
  const salvo = lsGet('eu', null);
  const rapido = window.SFApp && salvo?.login && !salvo.encerrada && salvo.usuario?.nome &&
    ['admin','operador'].includes(salvo.usuario.papel) && salvo.loja &&
    salvo.loja === localStorage.getItem('sf:loja') && localStorage.getItem('sf:sessao');
  const consulta = () => api('/api/eu', { semRedirect: true, limite: 15000 });
  try {
    let eu;
    try { eu = rapido ? salvo : await consulta(); }   // o 401 é tratado aqui, para ficar guardado no aparelho
    catch (e) {
      if (e.status === 401) {
        // PIN trocado, pessoa desativada ou sessão vencida: como no sair, a abertura sem rede não volta com essa pessoa (401 ilegível não conta)
        const guardado = lsGet('eu', null);
        if (guardado && e.dados?.login) lsSet('eu', { loja: guardado.loja, encerrada: true });
        return irPara('/login?volta=' + encodeURIComponent(location.pathname + location.hash));
      }
      if (!e.rede || !lsGet('eu', null) || lsGet('eu', null)?.encerrada) throw e;
      eu = lsGet('eu'); S.offlineInicio = true;                     // sem rede: abre com a identificação guardada; o coletor e as conferências funcionam
      toast('Sem conexão: modo offline. O que você registrar sobe quando a internet voltar.', '', 6000);
    }
    const anterior = lsGet('eu', null);
    const pendente = ['fila','confFila','confRondas','confPendCad'].some(k => lsGet(k, []).length);
    if ((anterior || pendente) && (anterior?.loja || '') !== (eu.loja || '')) {
      view.innerHTML = '<div class="card"><h2>Este navegador está vinculado a outra loja</h2><p>Use o endereço exclusivo da loja. Preserve os dados locais até conferir e sincronizar a fila na origem.</p></div>';
      return;
    }
    S.loja = eu.loja || '';
    lsSet('eu', eu);
    $('#nomeLoja').textContent = nomeLoja();
    S.login = eu.login; S.usuario = eu.usuario; S.admin = !eu.login || eu.usuario?.papel === 'admin';
    S.op = eu.usuario ? eu.usuario.nome : (lsGet('operador', eu.operadores[0] || 'LOCAL'));
    S.ops = eu.operadores; S.identificado = true;
  } catch (e) {
    // no programa e no celular a tela do PIN está sempre no aparelho: ela mostra a loja, a falta de conexão e a troca de loja
    if (e.rede && (window.SFApp || document.documentElement.dataset.onde)) return irPara('/login');
    toast(e.rede ? 'Sem conexão com o servidor. Verifique a internet e recarregue.' : 'Não consegui falar com o servidor: ' + e.message, 'bad', 8000); return;
  }
  $('#meNome').textContent = S.op; $('#avatar').textContent = S.op.slice(0, 1);
  $('#mePapel').textContent = S.login ? (S.admin ? 'Administrador' : 'Operador') : 'Modo local';
  if (S.login) {
    const limparSessao = () => {
      // Mantém só o vínculo da fila para impedir troca acidental de loja.
      lsSet('eu', { loja: S.loja, encerrada: true });
      if (window.SFApp) SFApp.saiu();
    };
    const sair = async () => {
      try { await api('/api/logout', { method: 'POST', body: {}, limite: 5000, semRedirect: true }); }
      catch {
        if (!window.SFApp) return toast('Não foi possível encerrar a sessão. Verifique a conexão e tente de novo.', 'bad', 8000);
        limparSessao();
        window.alert('Você saiu deste aparelho. Sem confirmação do servidor, a sessão remota ainda pode estar ativa.');
        return irPara('/login');
      }
      limparSessao();
      irPara('/login');
    };
    const s = $('#sair'); s.hidden = false; s.innerHTML = ico('logout'); s.addEventListener('click', sair);
    const ms = $('#maisSair'); ms.hidden = false; ms.addEventListener('click', sair);
  }
  $('#atualiza').addEventListener('click', () => { S.resumo = null; rota(); });
  $('#novos').addEventListener('click', () => rota(QUIETO));
  if (!S.admin) $$('[data-r=aprender]').forEach(a => { a.hidden = true; });       // só há o que ver para quem administra
  function sincroniza() {
    setTimeout(() => aquece(true), 2500);
    Fila.inicia();
    if (S.login && lsGet('confFila', []).some(x => !x.autorFila && !x.body?.operador))
      toast('Há pendências antigas sem operador. Revise a conferência antes de apagar dados do aparelho.', 'bad', 9000);
    Conferencias.sincronizar();
    api('/api/config').then(x => { lsSet('config', x); setAreas(x.areas, x); }).catch(() => { const x = lsGet('config', null); if (x) setAreas(x.areas, x); });
    carregaResumo().catch(() => {});
  }
  // No app, só a interface local fica disponível antes da confirmação.
  async function confirma() {
    try {
      const atual = await consulta();
      if (lsGet('eu', null)?.encerrada) return false;
      if (atual.loja !== S.loja) { location.replace('/conectar.html?revalidar=1'); return false; }
      lsSet('eu', atual);
      if (!atual.login || atual.usuario?.nome !== S.op || atual.usuario?.papel !== S.usuario.papel) {
        location.reload();
        return false;
      }
      S.offlineInicio = false;
      S.confirmando = null;
      sincroniza();
      return true;
    } catch (e) {
      if (e.status === 401) {
        S.identificado = false;
        irPara('/login?volta=' + encodeURIComponent(location.pathname + location.hash));
      } else if (e.rede || e.status >= 500) {
        toast('Sem conexão. Suas leituras ficam neste aparelho até a sessão ser confirmada.', '', 6000);
        const repete = () => {
          clearTimeout(prazo);
          window.removeEventListener('online', repete);
          if (S.identificado && !lsGet('eu', null)?.encerrada) S.confirmando = confirma();
        };
        const prazo = setTimeout(repete, 15000);
        window.addEventListener('online', repete);
      } else location.replace('/conectar.html?revalidar=1');
      return false;
    }
  }
  if (rapido || (window.SFApp && S.offlineInicio && localStorage.getItem('sf:sessao'))) {
    S.offlineInicio = true;
    S.confirmando = confirma();
  } else sincroniza();
  if (!location.hash && S.login && !S.admin) location.hash = '#/coletor';   // operador da loja entra direto no coletor
  rota();
  document.dispatchEvent(new Event('sf:pronto'));      // a abertura do app do celular espera por isto (mobile/src/abertura.js)
})();
if (!window.SFApp && !document.documentElement.hasAttribute('data-demo') && 'serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost')) navigator.serviceWorker.register('/sw.js').catch(() => {});
setInterval(() => { if (!document.hidden && (location.hash === '' || location.hash === '#/geral') && !$('#dlg').open) { S.resumo = null; Memoria.velha(); rota(QUIETO); } }, 120000);
