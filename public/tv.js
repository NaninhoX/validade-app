'use strict';
// Modo TV: painel de parede, no tema do app, que se atualiza sozinho a cada minuto (#/tv).
// Dados: /api/resumo (KPIs, status, muro, marcas), /api/mapa (planta com calor), /api/fila (o que fazer),
// /api/conferencias/hoje e /api/auditoria/painel (rotina do dia). Tudo desenhado em SVG/HTML, sem biblioteca.
(() => {
  const SP = 'America/Sao_Paulo';
  const horaSP = d => d.toLocaleTimeString('pt-BR', { timeZone: SP, hour: '2-digit', minute: '2-digit', second: '2-digit' });
  const MESES = ['jan', 'fev', 'mar', 'abr', 'mai', 'jun', 'jul', 'ago', 'set', 'out', 'nov', 'dez'];
  let timer = null, DADOS = null;

  const rotuloMes = k => (/^\d{4}-\d{2}$/.test(k) ? MESES[+k.slice(5) - 1] + (k.slice(2, 4) !== new Date().getFullYear().toString().slice(2) ? '/' + k.slice(2, 4) : '') : k === 'Vencidos' ? 'Venc.' : k);

  async function busca() {
    const opc = u => api(u).catch(() => null);
    const [resumo, mapa, fila, hoje, aud] = await Promise.all([api('/api/resumo'), opc('/api/mapa?resumo=1'), opc('/api/fila?limite=8'), opc('/api/conferencias/hoje'), opc('/api/auditoria/painel?semanas=4')]);
    return { resumo, mapa, fila, hoje, aud };
  }

  const kpi = (rot, val, hint, cls = '', num = null) => `<div class="tv-kpi ${cls}"><span class="tv-kl">${rot}</span><b${num === null ? '' : ` data-v="${num}"`}>${val}</b><small>${hint}</small></div>`;

  function kpis(d) {
    const t = d.resumo.totais, venc = d.resumo.por_status[0] || { valor: 0, lotes: 0 };
    const tt = (campo, o) => { const x = tendKpi(d.resumo, campo, o); return x ? ' · ' + x.txt : ''; };
    return `<div class="tv-kpis">
      ${kpi('Valor em estoque', brl(t.valor), `${int(t.itens)} itens · ${int(t.lotes)} lotes` + tt('valor_total', { descerEBom: null }), '', t.valor)}
      ${kpi('Vencido na loja', brl(venc.valor), `${int(venc.lotes)} lotes para retirar` + tt('vencido_valor', { descerEBom: true }), venc.lotes ? 'bad' : 'ok', venc.valor)}
      ${kpi('Valor em risco', brl(t.valor_em_risco), 'conforme as faixas de validade da loja' + tt('valor_risco', { descerEBom: true }), 'warn', t.valor_em_risco)}
      ${kpi('Perda potencial', brl(t.perda_potencial), 'se vender com o desconto da regra', '', t.perda_potencial)}
      ${kpi('Perda potencial evitada', brl(d.resumo.evitada ? d.resumo.evitada.evitada : 0), d.resumo.evitada && d.resumo.evitada.evitada ? 'acumulado · ' + brl(d.resumo.evitada.ultimos.evitada) + ' em ' + d.resumo.evitada.ultimos.dias + ' dias' : 'sem vendas registradas', 'ok')}
    </div>`;
  }

  // rosca por status, com o total de lotes no centro
  function rosca(d) {
    const ps = d.resumo.por_status.filter(s => s.lotes > 0), tot = ps.reduce((s, x) => s + x.lotes, 0);
    const R = 70, C = 2 * Math.PI * R; let off = 0;
    const arcos = ps.map(s => { const len = s.lotes / (tot || 1) * C, a = `<circle r="${R}" cx="90" cy="90" fill="none" stroke="${s.cor}" stroke-width="26" stroke-dasharray="${len} ${C - len}" stroke-dashoffset="${-off}" transform="rotate(-90 90 90)"/>`; off += len; return a; }).join('');
    return `<div class="tv-rosca"><svg viewBox="0 0 180 180" role="img" aria-label="Lotes por status">${arcos}<text x="90" y="88" text-anchor="middle" class="tv-rn">${int(tot)}</text><text x="90" y="110" text-anchor="middle" class="tv-rs">lotes</text></svg>
      <ul>${d.resumo.por_status.map(s => `<li><i style="background:${s.cor}"></i><span>${esc(s.status)}</span><b>${int(s.lotes)}</b></li>`).join('')}</ul></div>`;
  }

  // muro de validade: barras por mês
  function muro(d) {
    const m = d.resumo.muro.filter(x => x.chave !== 'Depois' || x.qtd > 0), max = Math.max(1, ...m.map(x => x.qtd));
    const W = 560, H = 190, bw = W / m.length;
    const barras = m.map((x, i) => {
      const h = Math.round(x.qtd / max * (H - 44)), cor = corMuro(x.chave, i - 1, d.resumo.por_status[0].cor);
      return `<g><rect x="${i * bw + bw * .18}" y="${H - 22 - h}" width="${bw * .64}" height="${Math.max(h, x.qtd ? 2 : 0)}" rx="3" fill="${cor}"/>
        <text x="${i * bw + bw / 2}" y="${H - 26 - h}" text-anchor="middle" class="tv-bv">${x.qtd ? int(x.qtd) : ''}</text>
        <text x="${i * bw + bw / 2}" y="${H - 6}" text-anchor="middle" class="tv-bl">${esc(rotuloMes(x.chave))}</text></g>`;
    }).join('');
    return `<svg viewBox="0 0 ${W} ${H}" class="tv-muro" role="img" aria-label="Itens que vencem por mês">${barras}</svg>`;
  }

  // planta da loja com calor por gôndola (cor do pior status), proporcional ao layout salvo
  function planta(d) {
    if (!d.mapa) return '<div class="tv-vazio">Mapa indisponível nesta atualização.</div>';
    const L = d.mapa.layout; if (!L || !L.gondolas.length) return '<div class="tv-vazio">Planta ainda não desenhada.</div>';
    const por = new Map(d.mapa.gondolas.map(g => [g.id, g]));
    const max = Math.max(1, ...d.mapa.gondolas.map(g => g.risco || 0));
    const pc = (v, tot) => (v / tot * 100).toFixed(3) + '%';
    const caixas = L.gondolas.map((g, i) => {
      const x = por.get(g.id), tem = x && x.lotes, cor = tem ? x.cor : 'var(--tv-vazio)';
      const alt = tem ? 0.18 + 0.82 * Math.sqrt((x.risco || 0) / max) : 0.06;
      return `<div class="tv-g${tem ? '' : ' vz'}" style="left:${pc(g.x, L.largura)};top:${pc(g.y, L.altura)};width:${pc(g.w, L.largura)};height:${pc(g.h, L.altura)};--hc:${cor};--t:${alt.toFixed(3)};--i:${i}">
        <i class="tp"></i><i class="wf"></i><i class="wl"></i>${x && x.vencidos ? `<b>${x.vencidos}</b>` : ''}</div>`;
    }).join('');
    return `<div class="tv-p3d" role="img" aria-label="Planta da loja em 3D: a altura de cada gôndola é o valor em risco"><div class="tv-p3" style="aspect-ratio:${L.largura}/${L.altura}">${caixas}</div></div>`;
  }

  function topGondolas(d) {
    if (!d.mapa) return '<div class="tv-vazio">Mapa indisponível nesta atualização.</div>';
    const g = d.mapa.gondolas.filter(x => x.risco > 0 || x.vencidos).sort((a, b) => b.risco - a.risco).slice(0, 5), max = Math.max(1, ...g.map(x => x.risco));
    if (!g.length) return '<div class="tv-vazio">Nenhum local em risco.</div>';
    return g.map(x => {
      const tipo = (d.mapa.areas || []).includes(x.id) ? 'Área' : 'Gôndola';
      const nome = d.mapa.gondolas_cfg?.[x.id]?.nome;
      const rotulo = tipo + ' ' + x.id + (nome ? ' — ' + nome : '');
      return `<div class="tv-bar"><span title="${esc(rotulo)}">${esc(rotulo)}</span><div><i style="width:${Math.max(4, x.risco / max * 100)}%;background:${x.cor}"></i></div><b>${brlK(x.risco)}</b></div>`;
    }).join('');
  }

  function marcas(d) {
    const m = d.resumo.marcas.slice(0, 5), max = Math.max(1, ...m.map(x => x.perda));
    return m.map(x => `<div class="tv-bar"><span>${esc(x.marca)}</span><div><i style="width:${Math.max(4, x.perda / max * 100)}%"></i></div><b>${brlK(x.perda)}</b></div>`).join('');
  }

  function fazer(d) {
    if (!d.fila) return '<div class="tv-vazio">Fila indisponível nesta atualização.</div>';
    if (!d.fila.length) return '<div class="tv-vazio">Nada urgente agora.</div>';
    return '<div class="tv-lista"><div class="tv-rola">' + d.fila.slice(0, 14).map(i => {
      const venc = i.dias <= 0;
      return `<div class="tv-fz"><i style="background:${i.cor}"></i><div><b>${esc(i.nome || i.ean)}</b><small>${esc(i.endereco || 'sem endereço')} · ${i.qtd} un. · ${venc ? 'venceu há ' + (-i.dias) + ' d' : 'vence em ' + i.dias + ' d'}</small></div><span class="tv-ac ${venc ? 'tv-ret' : 'tv-etq'}">${venc ? 'Retirar' : i.desconto ? 'Etiquetar ' + i.desconto + '%' : 'Frente'}</span></div>`;
    }).join('') + '</div></div>';
  }

  function rotina(d) {
    const h = d.hoje;
    const sem = d.aud && d.aud.semanas ? d.aud.semanas.filter(s => s.acuracia !== null) : [], ult = sem[sem.length - 1];
    const cel = (n, r, cls = '') => `<div class="tv-c ${cls}"><b>${int(n)}</b><span>${r}</span></div>`;
    const resumo = h ? `<div class="tv-rotina">${cel(h.rondas, h.rondas === 1 ? 'ronda hoje' : 'rondas hoje')}${cel(h.conferencias, h.conferencias === 1 ? 'conferência' : 'conferências')}${cel(h.auditorias, h.auditorias === 1 ? 'auditoria' : 'auditorias')}${cel(h.a_processar || 0, 'a processar', h.a_processar ? 'warn' : '')}</div>` : '<div class="tv-vazio">Rotina indisponível nesta atualização.</div>';
    return `${resumo}
      <div class="tv-conf">${d.resumo.cobertura ? `Cobertura de validade: <b>${String(d.resumo.cobertura.pct_valor).replace('.', ',')}%</b> do estoque conferido em ${d.resumo.cobertura.dias} dias${d.resumo.fila_conferencia && d.resumo.fila_conferencia[0] ? ' · próximo: <b>' + d.resumo.fila_conferencia[0].endereco + '</b>' : ''}` : ''}</div>
      <div class="tv-conf">${ult ? `Confiança dos dados: <b>${ult.acuracia.toLocaleString('pt-BR')}%</b> na última auditoria` : d.aud ? 'Confiança dos dados: ainda sem auditoria concluída' : 'Confiança dos dados: auditoria indisponível nesta atualização'}</div>`;
  }

  function corpo(d, anima) {
    const rv = anima ? ' reveal' : '';
    const card = (tit, sub, html, i, extra = '') => `<section class="tv-card${rv} ${extra}" style="--i:${i}"><header><h2>${tit}</h2><span>${sub}</span></header>${html}</section>`;
    return `${kpis(d)}
      <div class="tv-grade">
        ${card('Validade do estoque', 'lotes por status', rosca(d), 1, 'a')}
        ${card('Muro de validade', 'itens que vencem por mês', muro(d), 2, 'b')}
        ${card('Planta da loja', 'cor = pior status · altura = valor em risco', planta(d), 3, 'c')}
        ${card('Fazer agora', 'o que mais pesa, em ordem', fazer(d), 4, 'd')}
        ${card('Locais em risco', 'valor em risco', topGondolas(d), 5, 'e')}
        ${card('Marcas que mais pesam', 'perda estimada', marcas(d), 6, 'f')}
        ${card('Rotina de hoje', 'rondas, conferências e auditorias', rotina(d), 7, 'g')}
      </div>`;
  }

  function html(d) {
    const agora = new Date();
    return `<div class="tv" id="tvRaiz">
      <header class="tv-top">
        <div class="tv-nome">${ico('map')}<span>${esc(nomeLoja())}</span><small>Controle de validade</small></div>
        <div class="tv-rel"><b id="tvHora">${horaSP(agora)}</b><span id="tvData">${esc(agora.toLocaleDateString('pt-BR', { timeZone: SP, weekday: 'long', day: 'numeric', month: 'long' }))}</span><small id="tvAtu">Atualizado às ${horaSP(agora).slice(0, 5)}</small></div>
        <button class="btn tv-sair" id="tvTema" type="button">${ico('sun')} Claro ou escuro</button>
        <a class="btn tv-sair" href="#/geral">${ico('x')} Sair do modo TV</a>
      </header>
      <div id="tvCorpo" class="tv-corpo">${corpo(d, true)}</div>
    </div>`;
  }

  // movimento: os números contam até o valor (do zero na entrada, do valor anterior a cada atualização) e a lista "Fazer agora" rola sozinha
  const valoresKpi = () => $$('.tv-kpi b[data-v]').map(el => +el.dataset.v);
  function vida(antes) {
    const parado = matchMedia('(prefers-reduced-motion: reduce)').matches;
    $$('.tv-kpi b[data-v]').forEach((el, i) => {
      const alvo = +el.dataset.v, de = antes ? antes[i] : 0;
      if (parado || !isFinite(alvo) || de === alvo || de === undefined) return;
      const t0 = performance.now(), ms = antes ? 1400 : 1100;
      const passo = t => { const p = Math.min(1, (t - t0) / ms), e = 1 - Math.pow(1 - p, 4); el.textContent = brl(de + (alvo - de) * e); if (p < 1) requestAnimationFrame(passo); else el.textContent = brl(alvo); };
      requestAnimationFrame(passo);
      if (antes) { el.classList.remove('mudou'); void el.offsetWidth; el.classList.add('mudou'); }
    });
    medeRola(); setTimeout(medeRola, 1600);                              // de novo depois que a tela assenta
  }
  function medeRola() {
    const parado = matchMedia('(prefers-reduced-motion: reduce)').matches;
    const lista = $('.tv-lista'), rola = $('.tv-rola');
    if (lista && rola && !rola.classList.contains('anda')) {
      const sobra = rola.scrollHeight - lista.clientHeight;
      if (sobra > 8 && !parado) { rola.style.setProperty('--rola', -sobra + 'px'); rola.style.animationDuration = Math.max(12, sobra / 14) + 's'; rola.classList.add('anda'); }
    }
  }

  function inicia() {
    clearInterval(timer);
    setTimeout(() => vida(null), 60);
    let seg = 0, ocupado = false, ultima = horaSP(new Date()).slice(0, 5);
    timer = setInterval(async () => {
      const raiz = $('#tvRaiz');
      if (!raiz || !location.hash.startsWith('#/tv')) { clearInterval(timer); timer = null; return; }
      const agora = new Date();
      $('#tvHora').textContent = horaSP(agora);
      $('#tvData').textContent = agora.toLocaleDateString('pt-BR', { timeZone: SP, weekday: 'long', day: 'numeric', month: 'long' });
      if (document.hidden) { seg = 60; return; }        // aba escondida não busca; ao voltar, atualiza na hora
      if (++seg < 60 || ocupado) return;
      seg = 0; ocupado = true;
      const atu = $('#tvAtu');
      try {
        const d = await busca();
        if (!$('#tvRaiz') || !location.hash.startsWith('#/tv')) return;
        const antes = valoresKpi();
        DADOS = d; $('#tvCorpo').innerHTML = corpo(d, false);
        vida(antes);
        ultima = horaSP(new Date()).slice(0, 5); atu.classList.remove('off'); atu.textContent = 'Atualizado às ' + ultima;
      } catch { if (atu) { atu.classList.add('off'); atu.textContent = 'Sem conexão: dados de ' + ultima; } }
      finally { ocupado = false; }
    }, 1000);
  }

  PAGINAS.tv = async () => { DADOS = await busca(); return html(DADOS); };
  PAGINAS.tv.ligar = () => {
    if (!$('#tvRaiz')) return;
    $('#tvTema').addEventListener('click', () => {                       // a mesma escolha de Aparência, guardada neste aparelho
      const escuro = getComputedStyle(document.documentElement).colorScheme === 'dark';
      $(`#segTema [data-v=${escuro ? 'claro' : 'escuro'}]`).click();
    });
    inicia();
  };
})();
