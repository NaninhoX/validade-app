'use strict';
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const brl = n => (n === null || n === undefined ? '—' : n.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' }));
const brlK = n => (n === null || n === undefined ? '—' : Math.abs(n) >= 10000 ? 'R$ ' + (n / 1000).toFixed(0) + 'k' : Math.abs(n) >= 1000 ? 'R$ ' + (n / 1000).toFixed(1).replace('.', ',') + 'k' : 'R$ ' + Math.round(n));
const int = n => (n ?? 0).toLocaleString('pt-BR');
const brData = iso => (iso ? iso.split('-').reverse().join('/') : '');
const brDataHora = ts => (ts ? new Date(ts).toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' }) : '—');
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];

function parsePreco(v) {
  if (v === null || v === undefined) return null;
  if (typeof v === 'number') return Number.isFinite(v) && v >= 0 ? v : NaN;
  const s = String(v).replace(/R\$|\s/g, '');
  if (s === '') return null;
  if (!/^\d[\d.,]*$/.test(s)) return NaN;
  const vir = s.lastIndexOf(','), pto = s.lastIndexOf('.'), ult = Math.max(vir, pto);
  if (ult < 0) return Number(s);
  const dec = s.slice(ult + 1), ini = s.slice(0, ult);
  const outro = vir > pto ? '.' : ',';                       // o separador que não é o último
  const soUm = (s.match(vir > pto ? /,/g : /\./g) || []).length === 1;
  if (!soUm && !ini.includes(outro) && dec.length === 3) return Number(s.replace(/[.,]/g, ''));      // 1.299.990
  if (ini.includes(outro)) return Number(ini.replace(/[.,]/g, '') + '.' + dec);                       // 1.299,90 ou 1,299.90
  if (dec.length === 3 && ini !== '0' && ini.length <= 3) return Number(ini + dec);                   // 1.299 = mil duzentos e noventa e nove
  return Number(ini + '.' + dec);
}

function lsGet(k, d) { try { const v = localStorage.getItem(k); return v === null ? d : JSON.parse(v); } catch { return d; } }
function lsSet(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* modo privado */ } }

const nomeLoja = () => lsGet('eu', null)?.nome_loja || 'Minha loja';

// lançamentos guardados neste aparelho que ainda não chegaram ao servidor (mesmas chaves de mobile/src/sfapp.js)
const registrosPendentes = () => ['fila', 'confFila', 'confRondas', 'confPendCad', 'rejeitados', 'confRecusadas'].reduce((n, k) => n + (lsGet(k, [])?.length || 0), 0);

// copia para a área de transferência; o programa de computador nega a permissão do navegador, e aí vale a cópia por seleção
async function copiaTexto(texto) {
  try { await navigator.clipboard.writeText(texto); return true; } catch { /* tenta por seleção */ }
  const t = document.createElement('textarea');
  t.value = texto; t.readOnly = true; t.style.cssText = 'position:fixed;opacity:0';
  document.body.appendChild(t); t.select();
  try { return document.execCommand('copy'); } catch { return false; } finally { t.remove(); }
}

// troca de página: no app instalado cada página é um arquivo, no navegador é um endereço do servidor
const irPara = p => { location.href = window.SFApp ? SFApp.pagina(p) : p; };

// o último pedido alcançou o servidor? O selo do topo não diz "Online" enquanto a resposta for não.
const Rede = { falhou: false, marca(v) { if (this.falhou === v) return; this.falhou = v; if (typeof Fila !== 'undefined') Fila.atualiza(); } };

// Hora da loja: a do servidor. O aparelho pode estar com o relógio errado, e a ordem entre contagem, venda e recebimento sai desses horários.
// A diferença é medida a cada resposta e guardada, para valer também sem rede. Até 10 segundos é ruído da conexão.
const agoraLoja = () => Date.now() + lsGet('relogio', 0);
const agoraLojaISO = () => new Date(agoraLoja()).toISOString();
function acertaRelogio({ data, ida, volta }) {
  const servidor = Date.parse(data || '');
  if (!servidor || volta < ida || volta - ida > 10000) return;          // demorou demais: não dá para saber de quando é a hora
  const dif = servidor + 500 - (ida + volta) / 2;                       // o cabeçalho vem sem os milissegundos
  lsSet('relogio', Math.abs(dif) > 10000 ? Math.round(dif) : 0);
}

// Memória das telas (SF-052, celular): a aba abre na hora com a última resposta de cada consulta, e quem chamou confere com o servidor depois.
// Vive só nesta página aberta: sair, trocar de pessoa ou de loja recarrega e apaga. Gravação nunca passa por aqui.
const Memoria = (() => {
  const guardadas = new Map();                    // consulta -> { texto, quando, vindo }
  let tela = null;                                // { usou: Map(consulta -> texto mostrado), nova } enquanto uma tela monta os pedidos dela
  function busca(path, opts = {}) {
    const g = guardadas.get(path) || {}; guardadas.delete(path); guardadas.set(path, g);
    if (guardadas.size > 40) guardadas.delete(guardadas.keys().next().value);
    const ida = Date.now(), vindo = api(path, { ...opts, direto: true }).then(d => {
      const texto = JSON.stringify(d ?? null);
      if (g.vindo === vindo) { g.vindo = null; if (texto.length < 1500000) { g.texto = texto; g.quando = ida; } else guardadas.delete(path); }
      return texto;
    }, e => { if (g.vindo === vindo) { g.vindo = null; if (e.status === 403) guardadas.delete(path); } throw e; });
    g.vindo = vindo;
    return vindo;
  }
  async function le(path, opts) {
    const g = guardadas.get(path);
    if (g?.texto && !tela.nova) { if (tela.conferir || Date.now() - g.quando > 5000) tela.usou.set(path, g.texto); return JSON.parse(g.texto); }
    return JSON.parse(await (g?.vindo && !tela.nova ? g.vindo : busca(path, opts)));
  }
  return {
    busca, le, montando: () => !!tela, tem: path => !!(guardadas.get(path)?.texto || guardadas.get(path)?.vindo),
    monta(t, f) { const antes = tela; tela = t; try { return f(); } finally { tela = antes; } },
    velha() { guardadas.forEach(g => { g.quando = 0; g.vindo = null; }); },          // gravou algo: o que está guardado pode ter mudado
  };
})();

async function api(path, opts = {}) {
  if (typeof S !== 'undefined' && S.confirmando && path !== '/api/eu' && path !== '/api/logout') {
    if (!await S.confirmando) throw Object.assign(new Error('Aguardando confirmação da sessão.'), { rede: true });
  }
  const consulta = (opts.method || 'GET') === 'GET';
  if (consulta && !opts.direto && Memoria.montando()) return Memoria.le(path, opts);
  const bin = opts.body instanceof ArrayBuffer;
  const headers = { 'X-Requested-With': 'validade' };
  const lojaAtual = typeof S !== 'undefined' ? (S.identificado && S.loja) : lsGet('eu', null)?.loja;
  if (lojaAtual) headers['X-StockFlow-Loja'] = lojaAtual;
  if (opts.operadorFila) headers['X-Operador-Fila'] = encodeURIComponent(opts.operadorFila);
  if (opts.body !== undefined) headers['Content-Type'] = bin ? 'application/octet-stream' : 'application/json';
  // Consulta (GET) tenta de novo se a rede do celular falhar por um instante; gravação não repete sozinha (a fila do coletor cuida disso).
  const tentativas = opts.tentativas ?? ((opts.method || 'GET') === 'GET' ? 2 : 0);
  const semRede = () => { Rede.marca(true); return Object.assign(new Error('Não consegui falar com o servidor. Confira o Wi-Fi ou o sinal e tente de novo.'), { rede: true }); };
  // Só quem pede tem tempo limite (a fila do coletor): uma importação grande pode demorar de verdade.
  const corte = opts.limite ? new AbortController() : null, relogio = corte && setTimeout(() => corte.abort(), opts.limite);
  let r, ida, hora;
  for (let i = 0; ; i++) {
    try {
      ida = Date.now();
      r = await fetch(path, {
        method: opts.method || 'GET', headers, credentials: 'same-origin', signal: corte?.signal,
        body: opts.body === undefined ? undefined : (bin ? opts.body : JSON.stringify(opts.body)),
      });
      hora = { data: r.headers?.get?.('Date'), ida, volta: Date.now() };
      break;
    } catch {
      if (i >= tentativas || corte?.signal.aborted || !navigator.onLine) { clearTimeout(relogio); throw semRede(); }
      await new Promise(ok => setTimeout(ok, 600 * (i + 1)));
    }
  }
  let data = null, legivel = true;
  try { data = await r.json(); } catch { legivel = false; }
  clearTimeout(relogio);
  if (!legivel && corte?.signal.aborted) throw semRede();
  // 200 que não é do StockFlow (página de bloqueio da rede, portal do Wi-Fi): nada foi gravado, então conta como falta de rede
  if (r.ok && !legivel && r.status !== 204) { Rede.marca(true); throw Object.assign(new Error('A rede respondeu no lugar do servidor da loja. Pode ser bloqueio ou o portal do Wi-Fi.'), { rede: true }); }
  // PIN trocado, pessoa desativada ou sessão vencida: como no sair, a abertura sem rede não volta com essa pessoa (na tela do PIN, 401 é só PIN errado)
  if (r.status === 401 && data?.login && !location.pathname.startsWith('/login')) { const eu = lsGet('eu', null); if (eu) lsSet('eu', { loja: eu.loja, encerrada: true }); }
  if (r.status === 401 && !opts.semRedirect && !location.pathname.startsWith('/login')) {
    irPara('/login?volta=' + encodeURIComponent(location.pathname + location.hash));
    return new Promise(() => {});
  }
  if (legivel && !data?.rede) acertaRelogio(hora);       // rede: resposta do programa do computador, com a hora dele e não a do servidor
  if (!r.ok) { const e = new Error((data && data.erro) || `erro ${r.status}`); e.status = r.status; e.dados = data; if (data?.rede) { e.rede = true; Rede.marca(true); } throw e; }   // rede: o programa do computador avisa que não alcançou o servidor da loja
  Rede.marca(false);
  if (!consulta) { Memoria.velha(); if (typeof Event === 'function') document.dispatchEvent?.(new Event('sf:gravou')); }
  return data;
}

// ---------- ícones (traços 24×24) ----------
const ICONS = {
  grid: 'M4 4h7v9H4z M13 4h7v5h-7z M13 11h7v9h-7z M4 15h7v5H4z',
  map: 'M9 4 3 6.5v14L9 18l6 3 6-2.5v-14L15 7z M9 4v14 M15 7v14',
  box: 'M21 8 12 3 3 8v8l9 5 9-5z M3 8l9 5 9-5 M12 13v8',
  tag: 'M3 12V4h8l10 10-8 8z M7.5 7.5h.01',
  clock: 'M12 7v5l3 2 M21 12a9 9 0 1 1-3-6.7 M21 4v5h-5',
  sliders: 'M4 6h9 M17 6h3 M4 12h3 M11 12h9 M4 18h11 M19 18h1 M15 4v4 M9 10v4 M17 16v4',
  camera: 'M4 8h3l2-3h6l2 3h3v11H4z M12 17a4 4 0 1 0 0-8 4 4 0 0 0 0 8',
  scan: 'M4 8V5a1 1 0 0 1 1-1h3 M16 4h3a1 1 0 0 1 1 1v3 M20 16v3a1 1 0 0 1-1 1h-3 M8 20H5a1 1 0 0 1-1-1v-3 M7 12h10',
  download: 'M12 4v11 M7 11l5 5 5-5 M5 20h14',
  upload: 'M12 16V5 M7 9l5-5 5 5 M5 20h14',
  plus: 'M12 5v14 M5 12h14',
  x: 'M6 6l12 12 M18 6 6 18',
  tv: 'M3 5h18v11H3z M8 20h8 M12 16v4',
  check: 'M5 12l5 5 9-10',
  undo: 'M9 14 4 9l5-5 M4 9h10a6 6 0 0 1 0 12h-3',
  search: 'M11 18a7 7 0 1 0 0-14 7 7 0 0 0 0 14z M21 21l-5-5',
  alert: 'M12 3 2 20h20z M12 10v4 M12 17h.01',
  info: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18z M12 11v5 M12 8h.01',
  logout: 'M9 4H5v16h4 M16 8l4 4-4 4 M20 12H9',
  users: 'M9 11a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7z M2 20a7 7 0 0 1 14 0 M17 4.5a3.5 3.5 0 0 1 0 6.5 M22 20a7 7 0 0 0-4-6.3',
  chevron: 'M9 6l6 6-6 6',
  refresh: 'M20 11a8 8 0 1 0-2 6 M20 4v7h-7',
  move: 'M5 9l-3 3 3 3 M9 5l3-3 3 3 M15 19l-3 3-3-3 M19 9l3 3-3 3 M2 12h20 M12 2v20',
  minus: 'M5 12h14',
  edit: 'M4 20h4L19 9l-4-4L4 16z',
  printer: 'M7 8V4h10v4 M6 17H4v-7h16v7h-2 M7 14h10v6H7z',
  flame: 'M12 3c1 4 5 5 5 10a5 5 0 0 1-10 0c0-2 1-3 2-4 0 2 1 3 2 3 0-4-1-6 1-9z',
  layers: 'M12 3 3 8l9 5 9-5z M3 13l9 5 9-5',
  image: 'M4 5h16v14H4z M4 16l5-5 4 4 3-3 4 4 M9 9h.01',
  flash: 'M13 2 4 14h7l-1 8 9-12h-7z',
  rotate: 'M4 12a8 8 0 0 1 14-5 M20 4v5h-5 M20 12a8 8 0 0 1-14 5 M4 20v-5h5',
  lock: 'M6 11h12v9H6z M8 11V8a4 4 0 0 1 8 0v3',
  trend: 'M3 17l6-6 4 4 8-8 M15 7h6v6',
  more: 'M5 12h.01 M12 12h.01 M19 12h.01',
  clipboard: 'M9 4h6v3H9z M7 5H5v15h14V5h-2 M9 12h6 M9 16h4',
  menu: 'M4 6h16 M4 12h16 M4 18h16',
  sun: 'M12 16a4 4 0 1 0 0-8 4 4 0 0 0 0 8z M12 2v2 M12 20v2 M4.9 4.9l1.4 1.4 M17.7 17.7l1.4 1.4 M2 12h2 M20 12h2 M4.9 19.1l1.4-1.4 M17.7 6.3l1.4-1.4',
};
const ico = (nome, tam) => `<svg class="i" viewBox="0 0 24 24" aria-hidden="true"${tam ? ` style="width:${tam}px;height:${tam}px"` : ''}>${ICONS[nome].split(' M').map((d, i) => `<path d="${i ? 'M' : ''}${d}"/>`).join('')}</svg>`;

// ---------- feedback ----------
let toastTimer;
function toast(msg, tipo = '', ms = 3500) {
  let t = $('#toast');
  if (!t) { t = document.createElement('div'); t.id = 'toast'; t.setAttribute('role', 'status'); document.body.appendChild(t); }
  t.className = 'toast ' + tipo;
  t.innerHTML = ico(tipo === 'bad' ? 'alert' : tipo === 'ok' ? 'check' : 'info') + `<span>${esc(msg)}</span>`;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, ms);
}

function uuid() { return (crypto.randomUUID ? crypto.randomUUID() : 'id-' + Date.now() + '-' + Math.random().toString(16).slice(2)); }

// número que "sobe" até o valor (respeita prefers-reduced-motion)
function contar(el, alvo, fmt = int, ms = 800) {
  if (alvo === null || alvo === undefined) { el.textContent = '—'; return; }
  if (matchMedia('(prefers-reduced-motion: reduce), (max-width: 900px)').matches) { el.textContent = fmt(alvo); return; }     // no celular o número já entra pronto
  const t0 = performance.now();
  const passo = t => {
    const p = Math.min(1, (t - t0) / ms), e = p >= 1 ? 1 : 1 - Math.pow(2, -10 * p);
    el.textContent = fmt(alvo * e);
    if (p < 1) requestAnimationFrame(passo); else el.textContent = fmt(alvo);
  };
  requestAnimationFrame(passo);
}

// valor que mudou: pisca em azul suave e assenta (respeita prefers-reduced-motion pelo CSS)
function piscar(el) { if (!el) return; el.classList.remove('mudou'); void el.offsetWidth; el.classList.add('mudou'); setTimeout(() => el.classList.remove('mudou'), 1500); }

// Mesma regra do servidor: mês/ano => último dia do mês.
function parseData(v) {
  const s = String(v ?? '').trim();
  if (!s) return null;
  const ult = (y, m) => new Date(Date.UTC(y, m, 0)).getUTCDate();
  const ano = a => (a < 100 ? 2000 + a : a);
  const ok = (y, m, d) => (y >= 2000 && y <= 2100 && m >= 1 && m <= 12 && d >= 1 && d <= ult(y, m) ? `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}` : null);
  let m = s.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (m) return ok(+m[1], +m[2], +m[3]);
  const p = s.split(/[\/\-.\s]+/).filter(Boolean);
  if (p.length === 3 && p.every(x => /^\d+$/.test(x))) return ok(ano(+p[2]), +p[1], +p[0]);
  if (p.length === 2 && p.every(x => /^\d+$/.test(x))) { const y = ano(+p[1]), mo = +p[0]; return ok(y, mo, mo >= 1 && mo <= 12 ? ult(y, mo) : 1); }
  const d = s.replace(/\D/g, '');
  if (d.length === 6) return ok(ano(+d.slice(4)), +d.slice(2, 4), +d.slice(0, 2));
  if (d.length === 8) return ok(+d.slice(4), +d.slice(2, 4), +d.slice(0, 2));
  if (d.length === 4) { const y = ano(+d.slice(2)), mo = +d.slice(0, 2); return ok(y, mo, mo >= 1 && mo <= 12 ? ult(y, mo) : 1); }
  return null;
}

function diasAte(iso) {
  const hoje = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo' }).format(new Date());
  return Math.round((Date.parse(iso + 'T00:00:00Z') - Date.parse(hoje + 'T00:00:00Z')) / 864e5);
}

// Endereço GÔNDOLA-LADO-PRATELEIRA (mesma regra do servidor)
// gôndolas que são áreas livres com pallets (sacarias etc.); vem de /api/config e /api/mapa
let AREAS = [19];
let PONTAS = [9, 10], ESTRUTURA = {};
const setAreas = (l, cfg = {}) => {
  AREAS = (l || [19]).map(Number);
  PONTAS = cfg.pontas || [9, 10];
  ESTRUTURA = cfg.estrutura || {};
};

function parseEndereco(e) {
  e = String(e || '').trim().toUpperCase().replace(/\s+/g, '').replace(/[–—_.\/]/g, '-');
  let m;
  if (!e) return { valido: false, texto: '' };
  const ok = (g, l, n) => ({ valido: g >= 1 && g <= 40 && (n === null || (n >= 1 && n <= 10)) && (/^[AB]$/.test(l) || (PONTAS.includes(g) ? /^P[ED]$/ : /^[FC]$/).test(l)), gondola: g, lado: l, nivel: n });
  if ((m = e.match(/^(\d{1,2})$/)) && AREAS.includes(+m[1])) return { valido: true, gondola: +m[1], lado: null, nivel: null };
  if ((m = e.match(/^(\d{1,2})-P(\d{1,2})$/)) && AREAS.includes(+m[1])) return { valido: +m[2] >= 1 && +m[2] <= 40, gondola: +m[1], lado: 'P', nivel: +m[2] };
  if ((m = e.match(/^(\d{1,2})-(F|C|PE|PD)$/))) return ok(+m[1], m[2], null);
  if ((m = e.match(/^(\d{1,2})-(F|C|PE|PD)-(10|[1-9])$/))) return ok(+m[1], m[2], +m[3]);
  if ((m = e.match(/^(\d{1,2})-([AB])-(10|[1-9])$/))) return ok(+m[1], m[2], +m[3]);
  return { valido: false, texto: e };
}
const LADO_TXT = { A: 'lado A', B: 'lado B', F: 'ponta da frente', C: 'ponta das costas', PE: 'ponta esquerda', PD: 'ponta direita', P: 'pallet' };
const ladosDe = g => AREAS.includes(+g) ? ['P'] : [...(ESTRUTURA[g]?.lados || 'AB'), ...(PONTAS.includes(+g) ? ['PE','PD'] : ['F','C'])];
function descEndereco(e) {
  const p = parseEndereco(e);
  if (!p.gondola) return '';
  return `Gôndola ${p.gondola}${p.lado ? " · " + LADO_TXT[p.lado] : ""}${p.nivel ? (p.lado === 'P' ? ' ' : ' · módulo ') + p.nivel : ''}`;
}

// "quem colocou o lote aí e quando": texto curto para a lista e o mapa
const ROTULO_COLOCADO = { RECEBIMENTO: 'Recebido por', TRANSF_ENTRADA: 'Movido por', CONTAGEM: 'Contado por', AJUSTE: 'Ajustado por' };
const quandoCurto = ts => { if (!ts) return ''; const d = new Date(ts); return isNaN(d) ? '' : d.toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit' }) + ' ' + d.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' }); };
const colocadoTxt = (por, em, tipo) => (!tipo ? '' : tipo === 'IMPORT' ? 'Carga inicial da planilha' : `${ROTULO_COLOCADO[tipo] || 'Colocado por'} ${por || '?'} · ${quandoCurto(em)}`);
// "conferido há X dias por Y" do lote (vem da última contagem)
const confTxt = l => {
  if (!l.conferido_em) return { txt: 'Nunca conferido', cls: 'nunca' };
  const d = Math.max(0, Math.round((Date.now() - Date.parse(l.conferido_em)) / 864e5));
  return { txt: 'Conferido ' + (d === 0 ? 'hoje' : 'há ' + d + ' d') + (l.conferido_por ? ' por ' + l.conferido_por : ''), cls: d > 60 ? 'velho' : 'ok' };
};
// selo cheio na cor da faixa; o texto sai branco ou preto, o que tiver contraste de pelo menos 4,5:1
const corSelo = cor => {
  const c = /^#[0-9a-f]{6}$/i.test(cor || '') ? cor : '#6e6e73';
  const l = [1, 3, 5].map(i => parseInt(c.slice(i, i + 2), 16) / 255).map(v => (v <= .04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4));
  return `--c:${c};--ct:${1.05 / (l[0] * .2126 + l[1] * .7152 + l[2] * .0722 + .05) >= 4.5 ? '#fff' : '#161616'}`;
};
const pill = (status, cor) => `<span class="pill" style="${corSelo(cor)}">${esc(status)}</span>`;
// muro de validade: a mesma cor na Visão geral e no Modo TV (i = posição do mês; 0 é o mês atual)
const corMuro = (chave, i, corVencido) => (chave === 'Vencidos' ? corVencido : chave === 'Depois' ? '#22c55e' : i <= 1 ? '#f97316' : i === 2 ? '#eab308' : i <= 4 ? '#3b82f6' : '#06b6d4');
const addr = (e, ok = true) => `<span class="addr${ok === false ? ' bad' : ''}" title="${esc(descEndereco(e) || 'fora do padrão')}">${esc(e || 'sem endereço')}</span>`;

// ---------- versão à vista ----------
// Uma só para site, Windows e celular, igual à de desktop/package.json (test/sf055-atualiza.test.js confere). Aparece na entrada, no fim da
// barra lateral e em Configurações: é a das telas que estão abertas neste aparelho, que é o que interessa a quem relata um problema.
const VERSAO_APP = '0.4.4';
if (typeof document !== 'undefined' && document.querySelectorAll) for (const el of document.querySelectorAll('[data-versao]')) el.textContent = 'StockFlow ' + VERSAO_APP;
