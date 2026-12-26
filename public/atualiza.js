'use strict';
// Atualização ao abrir (SF-055, compilação 3), em paralelo com a loja: nada aqui segura a primeira tela.
// Site: a casca nova é procurada ao abrir. Se a pessoa ainda não tocou em nada e só há esta aba, a tela troca sozinha; senão, um aviso com um toque.
// Celular: o app procura no GitHub, baixa e confere o arquivo; instalar pede um toque, porque o Android fecha o app.
// Computador: quem cuida é o próprio programa (desktop/src/atualizar.js).
// Nunca troca a tela de quem está lendo, digitando ou com uma pergunta aberta. A fila fica no aparelho e não muda.
const Atualiza = (() => {
  const HORA = 3600000;
  let mexeu = false, procurar = null;
  for (const t of ['pointerdown', 'keydown', 'input']) window.addEventListener(t, () => { mexeu = true; }, { capture: true, passive: true });
  const livre = () => !mexeu && !document.querySelector('dialog[open], .scan-ov');

  function mostra(texto, botao, acao) {
    let el = $('#atualizacao');
    if (!el) { el = document.createElement('div'); el.id = 'atualizacao'; el.setAttribute('role', 'status'); document.body.appendChild(el); }
    el.innerHTML = `<span>${esc(texto)}</span><button type="button" class="sm primary">${esc(botao)}</button><button type="button" class="sm" aria-label="Agora não">Depois</button>`;
    const [vai, depois] = el.querySelectorAll('button');
    depois.onclick = () => el.remove();
    vai.onclick = async () => { vai.disabled = true; try { await acao(); } catch (e) { toast(e.message, 'bad', 6000); } finally { vai.disabled = false; } };
    return el;
  }

  // ---------- site ----------
  async function site() {
    const sw = navigator.serviceWorker, reg = await sw.register('/sw.js'), vistas = new WeakSet();
    let pedida = null;                                   // { sozinha }: a troca que esta aba pediu
    const oferece = w => mostra('Há uma versão nova do StockFlow.', 'Atualizar', () => assume(w, false));
    function assume(w, sozinha) {
      const canal = new MessageChannel();
      canal.port1.onmessage = () => {                    // outra aba aberta continuaria com a tela velha e a casca nova
        pedida = null; oferece(w);
        if (!sozinha) toast('Feche as outras abas do StockFlow e toque em Atualizar de novo.', 'bad', 7000);
      };
      pedida = { sozinha };
      w.postMessage('assumir', [canal.port2]);
    }
    sw.addEventListener('controllerchange', () => {
      if (!pedida) return;
      const { sozinha } = pedida; pedida = null;
      if (sozinha && !livre()) mostra('Há uma versão nova do StockFlow.', 'Atualizar', () => location.reload());
      else location.reload();
    });
    const chegou = w => {
      if (!w || vistas.has(w)) return;
      vistas.add(w);
      const pronta = () => { if (w.state === 'installed' && sw.controller) { if (livre()) assume(w, true); else oferece(w); } };      // sem controller é a primeira visita
      w.addEventListener('statechange', pronta); pronta();
    };
    reg.addEventListener('updatefound', () => chegou(reg.installing));
    chegou(reg.waiting); chegou(reg.installing);
    return async () => { await reg.update(); return !!(reg.installing || reg.waiting); };
  }

  // ---------- celular ----------
  function celular(nativo) {
    let andando = null;
    const nomeDe = r => 'StockFlow ' + r.nome;
    const instala = async () => { const x = await nativo.instalar(); if (x?.permissao) toast('Autorize o StockFlow a instalar atualizações, volte aqui e toque em Instalar de novo.', '', 8000); };
    const baixa = async r => { await nativo.baixar(); mostra(`${nomeDe(r)} pronto. O app fecha e você abre de novo.`, 'Instalar', instala); };
    async function vez(manual) {
      const r = await nativo.procurar();
      if (!r?.nova) return false;
      if (r.pronta || !r.medida || manual) await baixa(r);        // já baixado: só confere o arquivo de novo
      else mostra(`${nomeDe(r)} disponível: ${Math.max(1, Math.round(r.bytes / 1048576))} MB pelos dados do celular.`, 'Baixar', () => baixa(r));
      return true;
    }
    return manual => (andando ||= vez(manual).finally(() => { andando = null; }));
  }

  const nativo = window.SFApp && window.Capacitor?.Plugins?.Atualizador;
  const tem = !!nativo || (!window.SFApp && !document.documentElement?.hasAttribute('data-demo') && 'serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost'));
  async function inicia() {
    if (!tem) return;
    try { procurar = nativo ? celular(nativo) : await site(); } catch { /* navegador sem suporte: segue como está */ }
    if (!procurar) return;
    const calado = () => { if (navigator.onLine !== false) Promise.resolve(procurar(false)).catch(() => {}); };      // sem rede ou GitHub bloqueado: tenta depois, sem incomodar
    calado();
    setInterval(calado, 6 * HORA);
  }
  // pelo botão em Configurações: sempre responde
  async function agora() {
    if (!procurar) { toast('Não consegui procurar atualizações neste aparelho.', 'bad', 5000); return; }
    try { if (!await procurar(true)) toast('Você já tem a versão mais recente.', 'ok'); }
    catch (e) { toast(e?.message || 'Não consegui procurar atualizações agora.', 'bad', 6000); }
  }
  return { inicia, agora, tem: () => tem };
})();
Atualiza.inicia();
