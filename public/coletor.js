'use strict';
// Coletor: aba do app (entrada, ronda, baixa, busca) + fila de envio offline compartilhada com o topo do app.
const Fila = (() => {
  const ler = () => lsGet('fila', []);
  const rejeitados = () => lsGet('rejeitados', []);
  let corrida = null, denovo = false;
  const donos = new Map(), rotulos = new Map();   // quem espera a resposta de cada leitura e como mostrá-la se for recusada
  const grava = (chave, valor) => localStorage.setItem(chave, JSON.stringify(valor));
  const guarda = body => grava('fila', [...ler(), body]);
  const enviarLeitura = async body => {
   let r;
   try {
    r = await api('/api/leituras', {
     method: 'POST', body: { ...body, conferir_operador: true }, tentativas: 0, semRedirect: true,
     limite: 20000,        // envio pendurado não segura a fila; repetir é seguro porque o client_id é o mesmo
    });
   } catch (e) {
    if (e.status === 401) marcaSessao(true); else if (!adiavel(e)) marcaSessao(false);
    throw e;
   }
   if (r?.ok !== true) throw new Error('Resposta inesperada do servidor.');   // sem confirmação, a leitura continua no aparelho
   marcaSessao(false);
   return r;
  };
  // recusa definitiva só quando o StockFlow explica o motivo; 402 ou 404 de hospedagem ou proxy é problema passageiro
  const adiavel = e => !e.status || !e.dados?.erro || [401, 403, 408, 425, 429].includes(e.status) || e.status >= 500;
  const remove = body => grava('fila', ler().filter(item => item.client_id !== body.client_id));
  // Recusado de outra pessoa fica guardado: só o autor descarta ou tenta de novo.
  const bloqueado = body => {
    const autor = (rejeitados().find(r => r.body.client_id === body.client_id)?.body || body).operador;
    if (typeof S === 'undefined' || !S.login || !autor || autor === S.op) return false;
    toast(`Este lançamento é de ${autor}. Só essa pessoa pode corrigir, reenviar ou descartar.`, 'bad', 6000);
    return true;
  };
  const descarta = body => { if (bloqueado(body)) return; grava('rejeitados', rejeitados().filter(item => item.body.client_id !== body.client_id)); atualiza(); };

  // Uma leitura recusada pelo destino físico precisa de endereço novo, não do mesmo envio.
  const revisar = r => r?.conflito || /layout.*mudou|saldo mudou|conte de novo|não existe no mapa atual da loja|endereço "[^\r\n]*" fora do padrão/i.test(r?.erro || '');
  const refaz = body => {
    if (bloqueado(body) || revisar(rejeitados().find(r => r.body.client_id === body.client_id))) return;
    guarda(body); descarta(body); enviar(); };   // recusado volta para a fila com o mesmo client_id

  // Produto sem cadastro: repetir o envio não resolve. A pessoa diz qual é o produto e a mesma leitura segue.
  const faltaCadastro = r => !!r?.semCadastro || /EAN não cadastrado/.test(r?.erro || '');
  async function cadastra(body, r) {           // r: resposta de CadProduto.abre
    if (bloqueado(body)) return;
    if (r.tipo === 'mesmo') await api('/api/produtos/codigo-novo', { method: 'POST', operadorFila: body.operador, body: { de: body.ean, para: r.para, alias: true } });
    const outras = r.tipo === 'erro' ? [] : rejeitados().filter(x => faltaCadastro(x) && x.body.ean === body.ean && x.body.client_id !== body.client_id && !(S.login && x.body.operador !== S.op)).map(x => x.body);
    const novo = r.tipo === 'novo' ? { ...body, nome: r.nome, categoria: r.categoria, marca: r.marca, preco: r.preco ?? body.preco } : r.tipo === 'erro' ? { ...body, ean: r.para } : body;
    for (const b of [novo, ...outras]) { guarda(b); descarta(b); }
    await enviar();
  }

  const pendencias = () => ler().length + lsGet('confFila', []).length + lsGet('confRondas', []).length;
  // Sessão vencida (401): a fila fica como está, a tela avisa e o login só abre com um toque.
  let vencida = false;
  const aEnviar = () => {            // o que sobe quando esta pessoa entrar de novo
    if (typeof S === 'undefined' || !S.login) return pendencias();
    return ler().filter(i => i.operador === S.op).length
      + lsGet('confFila', []).filter(i => (i.autorFila || i.body?.operador) === S.op).length
      + lsGet('confRondas', []).filter(i => i.operador === S.op).length;
  };
  const textoSessao = n => `Sua sessão terminou. Entre de novo para enviar ${n} lançamento(s).`;
  const entrar = () => irPara('/login?volta=' + encodeURIComponent(location.pathname + location.hash));
  function marcaSessao(v) {
    if (vencida === v) return;
    vencida = v;                     // avisa só na virada; a espera deixa este aviso por cima do "salvo no aparelho"
    if (v) setTimeout(() => { const n = aEnviar(); if (vencida && n) toast(textoSessao(n), 'bad', 8000); }, 0);
  }

  function atualiza() {
    const n = pendencias(), p = $('#sync'), t = $('#syncTxt');
    const recusados = rejeitados().length, sessao = vencida ? aEnviar() : 0;
    const aviso = $('#sessao');
    if (aviso) {
      aviso.hidden = !sessao;
      const html = sessao ? `${esc(textoSessao(sessao))} <button class="sm">Entrar de novo</button>` : '';
      if (aviso.innerHTML !== html) aviso.innerHTML = html;      // não repete o anúncio a cada volta da fila
      aviso.onclick = e => { if (e.target.closest('button')) entrar(); };
    }
    if (p) {
      const semRede = typeof Rede !== 'undefined' && Rede.falhou;
      p.className = 'sync' + (!navigator.onLine || sessao || recusados || semRede ? ' off' : n ? ' pend' : '');
      t.textContent = !navigator.onLine ? `Offline${n ? ' · ' + n : ''}` : sessao ? `Entrar de novo · ${sessao}` : recusados ? `${recusados} a resolver` : semRede ? `Sem conexão${n ? ' · ' + n : ''}` : n ? `${n} no aparelho` : 'Online';
    }
    const rej = rejeitados(), box = $('#rejeitados');
    if (box) {
      box.hidden = !rej.length;
      box.innerHTML = rej.length ? `<b>${rej.length === 1 ? '1 leitura espera' : rej.length + ' leituras esperam'} você</b>` + rej.map(r => `<div class="rej-i"><span>${esc(r.rotulo || r.body.ean || 'lote ' + r.body.lote_id)}: ${faltaCadastro(r) ? 'este produto ainda não está cadastrado. A leitura está guardada.' : esc(r.erro)}</span> ${faltaCadastro(r)
        ? `<button class="sm primary" data-cadastra="${esc(r.body.client_id)}">Cadastrar e enviar</button>`
        : revisar(r)
        ? `<button class="sm" data-revisar="${esc(r.body.client_id)}">Conferir endereço</button>`
        : `<button class="sm" data-refaz="${esc(r.body.client_id)}">Tentar de novo</button>`} <button class="sm" data-descarta="${esc(r.body.client_id)}">Descartar</button></div>`).join('') : '';
    }
  }

  // uma volta na fila, em ordem; devolve false se precisou parar (sem rede ou falha temporária)
  async function passada() {
    if (typeof S !== 'undefined' && S.confirmando) return false;
    if (!navigator.onLine) return false;
    for (const body of ler()) {
      // A outra aba pode ter confirmado este lançamento durante a requisição anterior.
      if (!body.client_id || !ler().some(item => item.client_id === body.client_id)) continue;
      if (typeof S !== 'undefined' && S.login && body.operador !== S.op) continue;
      let resposta;
      try {
        const r = await enviarLeitura(body);
        remove(body);
        resposta = { r };
      } catch (e) {
        if (adiavel(e)) return false;
        const rej = rejeitados();
        if (!rej.some(item => item.body.client_id === body.client_id)) {
          rej.push({ body, erro: e.message, semCadastro: e.status === 422 && !body.nome, conflito: e.status === 409 && ['CONTAGEM', 'AJUSTE'].includes(body.tipo), rotulo: rotulos.get(body.client_id) });
          grava('rejeitados', rej);
        }
        remove(body);
        resposta = { erro: e };
      }
      const dono = donos.get(body.client_id);
      donos.delete(body.client_id); rotulos.delete(body.client_id);
      atualiza();
      if (dono) dono(resposta);
      else if (resposta.erro) toast(resposta.erro.status === 422 && !body.nome ? `Falta cadastrar o produto ${body.ean}. Resolva no Coletor.` : 'Lançamento recusado: ' + resposta.erro.message, 'bad', 8000);
      else if (resposta.r?.avisos?.length) toast(resposta.r.avisos.join(' · '));
    }
    return true;
  }

  // Um envio por vez. Quem chamar durante o envio recebe a mesma promessa e garante mais uma volta (leitura que acabou de entrar).
  function enviar() {
    if (corrida) { denovo = true; return corrida; }
    corrida = (async () => {
      try { do { denovo = false; if (!(await passada())) break; } while (denovo); }
      catch { toast('Não foi possível atualizar a fila no aparelho.', 'bad', 5000); }
      finally { corrida = null; atualiza(); }
    })();
    return corrida;
  }

  // A leitura JÁ está gravada (guarda). Espera a resposta por até `espera` ms para a tela não travar no Wi-Fi ruim.
  // Devolve { r } ou { erro } se o servidor respondeu a tempo; senão null, e o resultado chega depois em `tarde`.
  function despacha(body, { espera, tarde, rotulo }) {
    return new Promise(ok => {
      let solto = false, relogio = null;
      const solta = v => { if (solto) return; solto = true; clearTimeout(relogio); ok(v); };
      donos.set(body.client_id, res => { if (solto) tarde(res); else solta(res); });
      if (rotulo) rotulos.set(body.client_id, rotulo);
      relogio = setTimeout(() => solta(null), espera);
      enviar().then(() => solta(null));                  // o envio parou sem confirmar (sem rede): libera já
    });
  }

  function inicia() {
    window.addEventListener('online', enviar);
    window.addEventListener('offline', atualiza);
    setInterval(() => {
      enviar();
      if (typeof Rede !== 'undefined' && Rede.falhou && navigator.onLine) api('/api/ping', { tentativas: 0 }).catch(() => {});   // com a fila vazia, é o que faz o selo voltar
    }, 10000);
    window.addEventListener('storage', atualiza);
    $('#sync').addEventListener('click', async () => {
      await enviar();
      if (vencida && navigator.onLine && aEnviar()) return entrar();
      if (typeof Conferencias !== 'undefined') await Conferencias.sincronizar();
      atualiza();
      const n = pendencias();
      const alheios = typeof S !== 'undefined' && S.login && (ler().some(i => i.operador !== S.op)
        || lsGet('confFila', []).some(i => (i.autorFila || i.body?.operador) !== S.op)
        || lsGet('confRondas', []).some(i => i.operador !== S.op));
      const revisar = rejeitados().length || lsGet('confRecusadas', []).length || lsGet('confPendCad', []).length;
      const mensagem = alheios ? 'Há leituras de outra conta. Entre com o operador que registrou os itens.'
        : n ? `${n} registro(s) no aparelho. Aguarde a confirmação do servidor.`
        : revisar ? 'Há itens a revisar no coletor ou nas conferências.' : 'Fila de envio vazia.';
      toast(mensagem, n || revisar ? '' : 'ok', 4000);
    });
    atualiza(); enviar();
  }

  return { ler, rejeitados, atualiza, enviar, inicia, guarda, enviarLeitura, adiavel, despacha, descarta, refaz, cadastra, revisar, bloqueado, sessao: v => { marcaSessao(v); atualiza(); }, vencida: () => vencida };
})();

const Coletor = (() => {
  let modo = 'entrada', tipoEntrada = 'RECEBIMENTO', produtoAtual = null;
  let rondaLayout = '', baixaLayout = '';          // versão do layout da lista que a pessoa está vendo (servidor antigo não manda)
  let rondaItens = [], rondaFeitos = new Set(), bipados = new Set(), rondaEnd = '', rondaTs = 0, rondaChave = '';
  let tempoN = null, tempoTela = null;                 // quantos endereços cabem no tempo que a pessoa disse ter
  let turno = lsGet('turno', null), emTurno = -1;      // ronda do dia (guardada no aparelho até o fim do dia)
  let VALMIN = 0, MINHAS = [];       // validade mínima no recebimento; setores (gôndola-lado) sob responsabilidade de quem está logado
  let CFG = null, ultimo = null, ultimoLote = null, ultimoTally = null, undoTimer, ac;
  const enter = {};

  const nome = () => (typeof S !== 'undefined' && S.op) || 'COLETOR';
  // A versão inicial é uma string vazia válida. Não a substitua pela versão atual.
  const comLayout = (body, layout) => ({ ...body, layout: layout ?? '' });
  function saldoVisto(it) {
    if (it?.qtd == null) return {};
    return { saldo_visto: it.qtd, atualizado_visto: it.atualizado_em };
  }
  function loteDaEntrada(body, produto) {
    if (!produto?.produto?.ean || kEan(produto.produto.ean) !== kEan(body.ean)) return undefined;
    const lote = body.lote.trim().toUpperCase() || 'S/L';
    return produto.lotes?.find(l => l.lote === lote && l.validade === body.validade && l.endereco === body.endereco);
  }
  const saldoDaEntrada = (body, produto) => (body.tipo === 'CONTAGEM' ? saldoVisto(loteDaEntrada(body, produto)) : {});

  // Últimos lançamentos deste aparelho em cada lote. A contagem seguinte diz quais são, e o servidor não os confunde com movimento
  // de outra pessoa. Vale também para o que ainda está na fila.
  const chaveLote = l => [kEan(l.ean), l.lote, l.validade, l.endereco].join('|');
  const passosDe = l => lsGet('passos', []).find(p => p[0] === chaveLote(l))?.[1] || [];
  function guardaPasso(lotes, id) {
    let todos = lsGet('passos', []);
    for (const l of lotes) { const k = chaveLote(l), ids = passosDe(l); todos = [...todos.filter(p => p[0] !== k), [k, [...ids, id].slice(-20)]]; }
    lsSet('passos', todos.slice(-300));
  }

  // "Completei outra caixa": repetir depois de uma falha usa o mesmo código, e o servidor não move duas vezes.
  // Mudou o que a tela mostra dos lotes, é outro pedido.
  function idMistura(origem, destino, qtd) {
    const chave = [nome(), ...[origem, destino].flatMap(l => [l.id, l.qtd, l.atualizado_em]), qtd].join('|');
    const antes = lsGet('mistura', null);
    if (antes?.chave === chave) return antes.id;
    const id = uuid();
    lsSet('mistura', { chave, id });
    return id;
  }

  // ---------- som / vibração ----------
  function beep(ok = true) {
    try {
      ac = ac || new (window.AudioContext || window.webkitAudioContext)();
      const o = ac.createOscillator(), g = ac.createGain();
      o.frequency.value = ok ? 880 : 220; o.connect(g); g.connect(ac.destination);
      g.gain.value = 0.08; o.start(); o.stop(ac.currentTime + (ok ? 0.08 : 0.3));
    } catch { /* sem áudio */ }
    if (!ok && navigator.vibrate) navigator.vibrate(200);
  }

  const ESPERA = 250;          // ms que a tela espera o servidor antes de seguir com a leitura só gravada no aparelho
  let ultimoPedido = '';       // resposta atrasada de um lançamento antigo não troca o "Desfazer" do mais novo

  // depois(r): o servidor confirmou (na hora ou depois). recusado(): recusou depois que a tela já tinha seguido.
  // lotes: os lotes em que o lançamento mexe (na mudança de endereço, origem e destino).
  async function lancar(body, { rotulo = '', depois, recusado, espera = ESPERA, lotes = [] } = {}) {
    body = { client_id: uuid(), operador: nome(), ts: agoraLojaISO(), ...body };
    const anteriores = body.tipo === 'CONTAGEM' && lotes.length ? passosDe(lotes[0]) : [];
    if (anteriores.length) body.depois_de = anteriores;
    ultimoPedido = body.client_id;
    try { Fila.guarda(body); }
    catch {
      // aparelho sem espaço: só segue com a confirmação do servidor
      let r;
      try { r = await Fila.enviarLeitura(body); }
      catch (e) { beep(false); throw Fila.adiavel(e) ? new Error('Não foi possível guardar a leitura no aparelho. Confira o saldo antes de repetir.') : e; }
      guardaPasso(lotes, body.client_id);
      beep(true); depois?.(r);
      return r;
    }
    guardaPasso(lotes, body.client_id);
    const tarde = ({ r, erro }) => {
      if (erro) {
        beep(false); toast(erro.status === 422 && !body.nome ? `Falta cadastrar ${rotulo || body.ean}. A leitura está guardada: resolva no Coletor.` : `Recusado pelo servidor: ${rotulo || body.ean || ''} — ${erro.message}`, 'bad', 8000);
        recusado?.();
        return;
      }
      if (r.avisos?.length) { beep(false); toast(r.avisos.join(' · '), '', 6000); }
      if (body.client_id === ultimoPedido) depois?.(r);
    };
    const res = await Fila.despacha(body, { espera, tarde, rotulo });
    if (res?.erro) {
      if (!Fila.revisar(Fila.rejeitados().find(x => x.body.client_id === body.client_id))) Fila.descarta(body);
      beep(false); throw res.erro;
    }      // recusa na hora: fica na tela para corrigir
    Fila.atualiza(); beep(true);
    if (res) { depois?.(res.r); return res.r; }
    const u = $('#undo'); if (u) u.hidden = true; ultimo = null;            // o "Desfazer" anterior não se confunde com este, ainda não confirmado
    return { fila: true, avisos: [] };
  }

  // Antes de mexer no estoque por fora da fila (desfazer, misturar, validade), o que está no aparelho precisa subir.
  async function filaEnviada() {
    await Fila.enviar();
    if (!Fila.ler().some(x => x.operador === nome())) return true;
    toast('Ainda há leituras no aparelho. Espere o envio e tente de novo.', 'bad', 4500);
    return false;
  }

  function aoEnter(id, fn) { enter[id] = fn; $('#' + id).addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); fn(); } }); }

  async function carregaEnderecos() {
    let l = lsGet('enderecos', []);
    try { l = (await api('/api/enderecos')).map(e => e.endereco).filter(Boolean); lsSet('enderecos', l); } catch { /* cache */ }
    const dl = $('#listaEnd'); if (dl) dl.innerHTML = l.map(e => `<option value="${esc(e)}">`).join('');
  }

  // ---------- HTML ----------
  function html() {
    return `<div class="cwrap">
  <div id="sessao" class="rej" role="alert" hidden></div>
  <div id="rejeitados" class="rej" role="alert" hidden></div>
  <div class="seg cmodes" role="group" aria-label="Modo do coletor">
    <button data-modo="entrada" aria-pressed="true">Entrada</button><button data-modo="ronda" aria-pressed="false">Ronda</button><button data-modo="auditoria" aria-pressed="false">Auditoria</button>
    <button data-modo="baixa" aria-pressed="false">Baixa</button><button data-modo="busca" aria-pressed="false">Buscar</button>
  </div>
  ${typeof Assistente === 'undefined' ? '' : Assistente.linha()}
  <section id="m-entrada">
    <div class="seg" role="group" aria-label="Tipo de entrada">
      <button id="tReceber" aria-pressed="true">Receber (soma)</button>
      <button id="tContar" aria-pressed="false">Contar (define)</button>
      <button id="tPreco" aria-pressed="false">Só preço</button>
    </div>
    <div class="f-wrap fx"><label class="f" for="end"><span class="step">1</span>Endereço</label>
      <div class="end-box"><div class="in"><input id="end" list="listaEnd" autocomplete="off" autocapitalize="characters" spellcheck="false" aria-describedby="endDesc endFonte" placeholder="Digite ou leia: 1-A-1"><button class="cam" data-cam="end" aria-label="Ler etiqueta do endereço">${ico('camera', 24)}</button></div>
      <div class="xs muted end-estado" id="endDesc" role="status"></div>
      <div class="xs muted" id="endFonte" hidden></div>
      <details class="end-lista" id="endLista"${matchMedia('(max-width: 900px)').matches ? '' : ' open'}><summary>Escolher na planta</summary><div id="endChips"></div></details>
      <details class="coletor-ajuda"><summary><span aria-hidden="true">?</span> Como ler um endereço</summary><p>Em 1-A-1, o primeiro número é a gôndola, A é o lado e o último número é o módulo. Para pontas e pallets, use o código da etiqueta ou escolha na planta. Sem câmera, digite o código no campo.</p></details></div><datalist id="listaEnd"></datalist></div>
    <div class="f-wrap"><label class="f" for="ean"><span class="step">2</span>Código de barras (EAN)</label>
      <div class="in"><input id="ean" inputmode="numeric" autocomplete="off" placeholder="bipe ou use a câmera"><button class="cam" data-cam="ean" aria-label="Ler código pela câmera">${ico('camera', 24)}</button></div></div>
    <div id="prod" class="prod" hidden></div>
    <div id="cadRapido" hidden>
      <div class="f-wrap"><label class="f" for="cNome">Produto novo — nome</label><input id="cNome" autocomplete="off"></div>
      <div class="f-wrap"><label class="f" for="cCategoria">Categoria (opcional)</label><input id="cCategoria" maxlength="60" placeholder="Ex.: Higiene"></div>
      <div class="f-wrap"><label class="f" for="cPreco">Preço (opcional)</label><input id="cPreco" inputmode="decimal" autocomplete="off"></div>
    </div>
    <div class="f-wrap" id="precoWrap" hidden><label class="f" for="pPreco">Preço de venda <span class="muted" id="pPrecoRot">(este produto ainda não tem preço)</span></label>
      <input id="pPreco" inputmode="decimal" autocomplete="off" placeholder="ex.: 39,90"></div>
    <div class="par"><div class="f-wrap fx"><label class="f" for="lote"><span class="step">3</span>Lote</label><input id="lote" autocomplete="off" autocapitalize="characters"></div>
    <div class="f-wrap fx"><label class="f" for="val"><span class="step">4</span>Validade</label><input id="val" inputmode="numeric" autocomplete="off" placeholder="ex.: 150327" aria-describedby="valDica"></div></div>
    <div class="val-pe fx"><span class="xs muted" id="valDica">Dia/mês/ano ou mês/ano</span><button type="button" class="sm" id="valIlegivel" style="margin-top:6px;justify-self:start">Não consegui ler a validade</button></div>
    <div class="prev fx" id="prev" aria-live="polite"></div>
    <div class="f-wrap fx"><label class="f" for="qtd"><span class="step">5</span>Quantidade</label><input id="qtd" inputmode="numeric" autocomplete="off"></div>
    <div id="avisos"></div>
    <button id="salvar" class="primary big">Salvar</button>
    <div id="perguntaDia"></div>
  </section>

  <section id="m-ronda" hidden>
    <div id="rTopo" class="rd-topo" hidden></div>
    <div id="rDia"></div>
    <div id="rEscolha" hidden>
      <button id="rVoltaDia" class="sm" style="margin-bottom:12px">${ico('chevron')} Ronda do dia</button>
      <div class="f-wrap"><label class="f" for="rEnd">Endereço da ronda</label>
        <div class="in"><input id="rEnd" list="listaEnd" autocomplete="off" autocapitalize="characters" placeholder="bipe a etiqueta ou digite (1-B-3)"><button class="cam" data-cam="rEnd" aria-label="Ler etiqueta do endereço">${ico('camera', 24)}</button></div></div>
      <button id="rCarregar" class="big primary">Carregar endereço</button>
    </div>
    <div id="rCorpo" hidden>
      <div style="display:flex;gap:10px;align-items:center;justify-content:space-between;margin-bottom:6px">
        <button id="rTrocar" class="sm">${ico('chevron')} <span id="rTrocarTxt">Trocar endereço</span></button><span class="small muted" id="rConta"></span>
      </div>
      <div id="rInfo" class="muted small"></div>
      <div class="prog" id="rProg"><i></i></div>
      <div class="f-wrap"><label class="f" for="rBusca">Bipe um produto para localizá-lo na lista</label>
        <div class="in"><input id="rBusca" inputmode="numeric" autocomplete="off"><button class="cam" data-cam="rBusca" aria-label="Ler código pela câmera">${ico('camera', 24)}</button></div></div>
      <div id="rLista"></div>
      <button id="rNovo" class="big">＋ Item que não estava na lista</button>
      <div id="rFim" class="rfim" hidden>
        <button id="rPular" class="big">Pular</button>
        <button id="rTodos" class="big">Todos conferem</button>
        <button id="rConcluir" class="big primary">Concluir endereço</button>
      </div>
    </div>
  </section>

  <section id="m-auditoria" hidden></section>

  <section id="m-baixa" hidden>
    <div class="f-wrap"><label class="f" for="bEan">Código de barras (EAN)</label>
      <div class="in"><input id="bEan" inputmode="numeric" autocomplete="off" placeholder="bipe ou use a câmera"><button class="cam" data-cam="bEan" aria-label="Ler código pela câmera">${ico('camera', 24)}</button></div></div>
    <div id="bLista"></div>
  </section>

  <section id="m-busca" hidden>
    <div class="f-wrap"><label class="f" for="sEan">EAN ou parte do nome</label>
      <div class="in"><input id="sEan" autocomplete="off" placeholder="onde está esse produto?"><button class="cam" data-cam="sEan" aria-label="Ler código pela câmera">${ico('camera', 24)}</button></div></div>
    <div id="sLista"></div>
  </section>

  <a class="btn folha-link" href="#/folha" style="margin:18px 0 12px">${ico('camera')} Importar folha de papel</a>
  <div class="off-prep"><button class="sm" id="offPrep" aria-describedby="offInfo">${ico('download')} Preparar para o modo avião</button><span class="xs muted" id="offInfo" role="status"></span></div>
  <details class="coletor-ajuda"><summary><span aria-hidden="true">?</span> Como trabalhar sem internet</summary><p>Com internet, prepare o aparelho antes de sair e abra a ronda que vai usar. As leituras feitas sem rede ficam neste aparelho. Ao voltar a conexão, aguarde o envio e revise as recusas antes de sair da conta.</p></details>

  <div class="undo" id="undo" hidden><span id="undoTxt"></span><button id="undoBtn">Desfazer</button></div>
</div>`;
  }

  // ---------- modos ----------
  function setModo(m, foco = true) {
    modo = m; lsSet('coletorModo', m);
    $$('.cmodes button').forEach(b => b.setAttribute('aria-pressed', b.dataset.modo === m));
    ['entrada', 'ronda', 'auditoria', 'baixa', 'busca'].forEach(x => { $('#m-' + x).hidden = x !== m; });
    if (m === 'auditoria') { Auditoria.abre($('#m-auditoria')); return; }
    if (m === 'ronda' && !$('#rDia').hidden) desenhaDia();
    if (!foco || matchMedia('(pointer: coarse)').matches) return;   // no celular não abre o teclado sozinho
    ({ entrada: () => ($('#end').value ? $('#ean') : $('#end')), ronda: () => $('#rEnd'), baixa: () => $('#bEan'), busca: () => $('#sEan') }[m]()).focus({ preventScroll: true });
  }

  function mostraUndo(grupo, txt, loteId = null, tally = null) {
    if (typeof S !== 'undefined' && !S.admin) return;
    ultimo = grupo; ultimoLote = loteId; ultimoTally = tally;
    if (!grupo) return;
    $('#undoTxt').textContent = txt; $('#undo').hidden = false;
    clearTimeout(undoTimer); undoTimer = setTimeout(() => { const u = $('#undo'); if (u) u.hidden = true; }, 45000);
  }

  // ---------- endereço ----------
  const normEndColetor = v => String(v || '').trim().toUpperCase().replace(/\s+/g, '').replace(/[\u2013\u2014_.\/]/g, '-');
  function partes(v) {
    const e = normEndColetor(v), p = e.match(/^(\d{1,2})-P(\d{1,2})$/);
    if (p) return { g: +p[1], lado: 'P', nivel: +p[2] };
    const m = e.match(/^(\d{1,2})(?:-(A|B|F|C|PE|PD)(?:-(\d{1,2}))?)?$/);
    return m ? { g: +m[1], lado: m[2] || null, nivel: m[3] ? +m[3] : null } : null;
  }
  let GONDS = [], EndCfg = null, EndCfgDoCache = false, palletsVerificados = false, plantaVindo = false;      // plantaVindo: o aviso de planta guardada só aparece se o servidor não responder
  const face = l => l === 'A' || l === 'B';
  const quantidadeModulos = (g, lado) => EndCfg?.estrutura?.[g]?.porLado?.[lado] ?? EndCfg?.estrutura?.[g]?.modulos ?? 5;
  const idsPallet = g => EndCfg?.palletsColetor?.[g];
  function configurarEnderecos(x, cache = false) {
    EndCfg = CFG = x;
    EndCfgDoCache = cache;
    palletsVerificados = false;
    VALMIN = x.validade_minima || 0;
    setAreas(x.areas, x);
    GONDS = Object.keys(x.estrutura || {}).map(Number).filter(g => Number.isInteger(g) && g >= 1 && g <= 40);
    if (!x.universal) GONDS.push(...Array.from({ length: 18 }, (_, i) => i + 1));
    atualizaEnd();
  }
  const gondolasConhecidas = () => EndCfg ? [...new Set([...GONDS, ...AREAS.map(Number)])].sort((a, b) => a - b) : [];
  const endLabel = g => AREAS.includes(g) ? `Área ${g}` : `Gôndola ${g}`;
  const endTexto = q => `${endLabel(q.g)}${q.lado === 'P' ? ` · pallet ${q.nivel}` : q.lado ? ` · ${LADO_TXT[q.lado]}${q.nivel !== null ? ` · ${face(q.lado) ? 'módulo' : 'posição'} ${q.nivel}` : ''}` : ''}`;
  // Na falta de planta, conserva a validação de formato. O servidor continua autoritativo.
  // Um lote histórico existente pode ser contado sem aumentar saldo; a ronda e a baixa continuam por ID.
  function validaEndColetor(v, { tipo = tipoEntrada, salvar = false, lote, qtd } = {}) {
    const endereco = normEndColetor(v), p = parseEndereco(endereco), q = partes(endereco), ids = gondolasConhecidas();
    const conhecida = q && ids.includes(q.g), area = conhecida && AREAS.includes(q.g);
    const lados = conhecida && !area ? ladosDe(q.g) : [];
    const lado = lados.includes(q?.lado) ? q.lado : null;
    const limite = face(lado) ? quantidadeModulos(q.g, lado) : 0;
    const pallets = area ? idsPallet(q.g) : undefined;
    const fora = !!(EndCfg?.universal && q && (!conhecida || (area
      ? q.lado && (q.lado !== 'P' || (palletsVerificados && pallets && !pallets.includes(q.nivel)))
      : q.lado && (!lado || (face(lado) && q.nivel > limite)))));
    const historico = fora && tipo === 'CONTAGEM' && q.g >= 1 && q.g <= 40 &&
      (face(q.lado) ? q.nivel >= 1 && q.nivel <= 10 : q.lado === 'P' ? q.nivel >= 1 && q.nivel <= 40 : q.nivel === null || q.nivel >= 1 && q.nivel <= 10);
    const ok = fora ? historico && (!salvar || !!lote && qtd <= lote.qtd) : p.valido;
    const msg = !endereco ? 'Digite, leia a etiqueta ou escolha na planta.'
      : historico ? salvar && !ok
        ? 'Fora da planta: só é possível confirmar ou reduzir um lote existente. Confira o lote na ronda ou escolha outro endereço.'
        : 'Endereço fora da planta. Só confirme ou reduza o saldo de um lote existente.'
      : fora ? 'Endereço fora da planta disponível. Confira a etiqueta ou escolha um endereço da lista.'
      : p.valido && q ? endTexto(q)
      : conhecida && !area && !lado ? `Escolha o lado ou a ponta de ${endLabel(q.g).toLowerCase()}.`
      : conhecida && face(lado) ? `Escolha um módulo de 1 a ${limite} no ${LADO_TXT[lado]}.`
      : 'Confira o formato do endereço. Exemplo: 1-A-1.';
    return { endereco, ok, fora, historico, msg, q, ids, area, lados, lado, limite, pallets };
  }

  const marcaIlegivel = on => { const b = $('#valIlegivel'); b.setAttribute('aria-pressed', String(on)); b.textContent = on ? 'Validade ilegível: entra como “a confirmar” (toque para desfazer)' : 'Não consegui ler a validade'; };
  function atualizaEnd() {
    const campo = $('#end'), chips = $('#endChips');
    if (!campo || !chips) return;
    const { msg, fora, historico, q, ids, area, lados, lado, limite, pallets } = validaEndColetor(campo.value);
    const desc = $('#endDesc'), fonte = $('#endFonte');
    if (desc.textContent !== msg) desc.textContent = msg;
    if (fora && !historico) campo.setAttribute('aria-invalid', 'true'); else campo.removeAttribute('aria-invalid');
    const data = EndCfg?.plantaEm && new Date(EndCfg.plantaEm).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
    fonte.hidden = !!EndCfg && (!EndCfgDoCache || plantaVindo) && !(area && !palletsVerificados);
    fonte.textContent = !EndCfg ? 'Sem planta disponível: confirme o endereço na etiqueta da loja.'
      : EndCfgDoCache ? 'Planta guardada neste aparelho' + (data ? ' em ' + data : '') + '. Pode estar desatualizada.'
      : 'A lista de pallets ainda não foi confirmada. Confira o código na etiqueta.';

    const focado = chips.contains(document.activeElement) ? document.activeElement : null;
    const linha = (rot, itens) => `<div class="end-opcoes" role="group" aria-label="${rot}"><span class="small muted" aria-hidden="true">${rot}</span>${itens}</div>`;
    const botao = (k, v, r, nome, ativo) => `<button type="button" class="chip sq" data-${k}="${v}" aria-pressed="${ativo}" aria-label="${nome}">${r}</button>`;
    let html = ids.length ? linha('Local', ids.map(g => botao('g', g, g, endLabel(g), q?.g === g)).join('')) : `<p class="xs muted">${EndCfg ? 'Nenhum local cadastrado na planta.' : 'A planta ainda não está disponível. Digite ou leia a etiqueta.'}</p>`;
    if (area) {
      html += Array.isArray(pallets) && pallets.length ? linha('Pallet', botao('pallet', 'nenhum', 'Sem pallet', `Área ${q.g} sem pallet`, !q.lado)
        + pallets.map(n => botao('pallet', n, 'P' + n, 'Pallet ' + n, q.lado === 'P' && q.nivel === n)).join(''))
        : '<p class="xs muted">Use só o número da área ou digite o código da etiqueta do pallet.</p>';
    } else if (lados.length) {
      html += linha('Lado', lados.map(l => botao('lado', l, l, LADO_TXT[l], l === lado)).join(''));
      if (limite) html += linha('Módulo', Array.from({ length: limite }, (_, i) => i + 1)
        .map(n => botao('nivel', n, n, 'Módulo ' + n, q.nivel === n)).join(''));
    }
    if (chips.innerHTML !== html) {
      chips.innerHTML = html;
      if (focado) {
        const k = ['g', 'lado', 'nivel', 'pallet'].find(a => a in focado.dataset);
        const novo = k && [...chips.querySelectorAll('button')].find(b => b.dataset[k] === focado.dataset[k]);
        (novo || $('#endLista summary'))?.focus({ preventScroll: true });
      }
    }
    lsSet('ultimoEnd', campo.value);
  }

  // ---------- entrada ----------
  let precosSalvos = 0;
  function setTipo(t) {
    tipoEntrada = t;
    $('#tReceber').setAttribute('aria-pressed', t === 'RECEBIMENTO'); $('#tContar').setAttribute('aria-pressed', t === 'CONTAGEM'); $('#tPreco').setAttribute('aria-pressed', t === 'PRECO');
    $$('.fx').forEach(e => { e.hidden = t === 'PRECO'; });                      // "Só preço": só EAN e preço
    $('#salvar').textContent = t === 'PRECO' ? 'Salvar preço' + (precosSalvos ? ' · ' + precosSalvos + (precosSalvos === 1 ? ' feito' : ' feitos') : '') : 'Salvar';
    if (produtoAtual && produtoAtual.produto && !produtoAtual.offline) mostraPrecoCampo(produtoAtual.produto);
    if (t !== 'PRECO') atualizaEnd();
  }

  // Campo de preço: sempre visível ao contar e no modo "Só preço" (já preenchido com o atual); ao receber, só se o produto não tem preço.
  function mostraPrecoCampo(p) {
    const mostra = tipoEntrada !== 'RECEBIMENTO' || !p.preco;
    $('#precoWrap').hidden = !mostra;
    if (mostra) { $('#pPreco').value = p.preco ? String(p.preco).replace('.', ',') : ''; $('#pPrecoRot').textContent = p.preco ? '(atual: ' + brl(p.preco) + ')' : '(este produto ainda não tem preço)'; }
    return mostra;
  }

  async function salvarPreco() {
    const ean = $('#ean').value.replace(/\D/g, '');
    if (!ean) { toast('Bipe o produto', 'bad'); beep(false); return $('#ean').focus(); }
    if (!produtoAtual) { await buscaProdutoEntrada(); if (!produtoAtual) return; }
    let nome, preco;
    if (!produtoAtual.cadastrado && !produtoAtual.offline) {
      nome = $('#cNome').value.trim(); preco = $('#cPreco').value.trim();
      if (!nome) { toast('Informe o nome do produto novo', 'bad'); beep(false); return $('#cNome').focus(); }
    } else if (produtoAtual.produto) { nome = produtoAtual.produto.nome; preco = $('#pPreco').value.trim(); }
    else { toast('Sem conexão: o preço não foi salvo', 'bad', 4000); return; }
    if (!/^\d+([.,]\d{1,2})?$/.test(preco)) { toast('Preço inválido (ex.: 39,90)', 'bad'); beep(false); return ($('#pPreco').hidden ? $('#cPreco') : $('#pPreco')).focus(); }
    $('#salvar').disabled = true;
    try {
      await api('/api/produtos', { method: 'POST', body: { ean, nome, preco, categoria: !produtoAtual.cadastrado ? $('#cCategoria').value.trim() || undefined : undefined } });
      beep(true); precosSalvos++;
      toast('R$ ' + preco + ' · ' + nome, 'ok', 2200);
      ['ean', 'cNome', 'cCategoria', 'cPreco', 'pPreco'].forEach(id => { $('#' + id).value = ''; });
      $('#prod').hidden = true; $('#cadRapido').hidden = true; $('#precoWrap').hidden = true; produtoAtual = null;
      setTipo('PRECO'); $('#ean').focus();
    } catch (e) { beep(false); toast(e.status ? e.message : 'Sem conexão: o preço não foi salvo', 'bad', 5000); }
    finally { const b = $('#salvar'); if (b) b.disabled = false; }
  }

  let busca = 0;                // resposta atrasada de um bipe anterior é ignorada
  async function buscaProdutoEntrada() {
    const ean = $('#ean').value.trim();
    if (!ean) return;
    const n = ++busca, cat = Catalogo.get(ean);
    produtoAtual = null;
    $('#prod').hidden = true; $('#cadRapido').hidden = true; $('#precoWrap').hidden = true;
    const box = $('#prod');
    // Produto do catálogo do aparelho (com preço): nome na hora, sem esperar a rede. Os lotes chegam depois.
    const adiantado = tipoEntrada !== 'PRECO' && !!cat?.preco;
    if (adiantado) {
      produtoAtual = { offline: true, cadastrado: true, lotes: [], produto: { nome: cat.nome, preco: cat.preco } };
      box.hidden = false; box.innerHTML = `<b>${esc(cat.nome)}</b><span class="muted small">${cat.preco == null ? 'sem preço' : brl(cat.preco)} · consultando os lotes…</span>`;
      $('#lote').focus();
    }
    let resposta;
    try { resposta = await api('/api/produto/' + encodeURIComponent(ean.replace(/\D/g, ''))); }
    catch (e) {
      if (n !== busca) return;
      if (e.status) { toast(e.message, 'bad'); return; }
      resposta = { offline: true, cadastrado: !!cat || (Catalogo.tamanho() === 0 && !lsGet('catQuando', 0)), lotes: [], produto: cat ? { nome: cat.nome, preco: cat.preco } : null };
    }
    if (n !== busca) return;
    produtoAtual = resposta;
    if (produtoAtual.offline && !produtoAtual.cadastrado) {
      beep(false);
      $('#cadRapido').hidden = false; $('#cNome').focus();
      box.hidden = false; box.innerHTML = '<b>EAN fora do catálogo deste aparelho</b><span class="muted small">Sem conexão. Informe o nome: o produto é cadastrado quando a rede voltar.</span>';
      return;
    } else if (produtoAtual.offline) {
      box.hidden = false; box.innerHTML = (produtoAtual.produto ? `<b>${esc(produtoAtual.produto.nome)}</b>` : '<b>Sem conexão</b>') + '<span class="muted small">Sem conexão: o lançamento sobe quando a rede voltar.</span>';
    } else if (!produtoAtual.cadastrado) {
      beep(false);
      $('#cadRapido').hidden = false; $('#cNome').focus();
      box.hidden = false; box.innerHTML = '<b>EAN não cadastrado</b><span class="muted small">Informe o nome para cadastrar agora.</span>';
      return;
    } else {
      const p = produtoAtual.produto;
      box.hidden = false;
      box.innerHTML = `<b>${esc(p.nome)}</b><span class="muted small">${p.preco != null ? brl(p.preco) : 'sem preço'}${p.marca ? ' · ' + esc(p.marca) : ''}</span>` +
        (produtoAtual.lotes.length ? `<div class="chips">${produtoAtual.lotes.map(l => `<button class="lotechip" data-lote="${esc(l.lote)}" data-val="${esc(l.validade)}" data-end="${esc(l.endereco)}">${esc(l.lote)} · ${esc(brData(l.validade))} · ${l.qtd}un · ${esc(l.endereco || 'sem end.')}</button>`).join('')}</div>` : '<span class="muted small">Nenhum lote em estoque.</span>');
      if (mostraPrecoCampo(p) && !adiantado && (tipoEntrada === 'PRECO' || !p.preco)) { $('#pPreco').focus(); return; }
    }
    if (!adiantado) $('#lote').focus();             // quem já foi para o lote pode estar digitando a validade
  }

  function previaValidade() {
    const v = $('#val').value.trim(), el = $('#prev');
    if (!v) { el.textContent = ''; return null; }
    const iso = parseData(v);
    if (!iso) { el.innerHTML = document.activeElement === $('#val') && v.replace(/\D/g, '').length < 6 ? '' : '<span style="color:var(--bad)">data inválida</span>'; return null; }   // no meio da digitação ainda não é erro
    const d = diasAte(iso);
    const cor = d <= 0 ? 'var(--bad)' : d <= 30 ? '#f97316' : d <= 90 ? 'var(--warn)' : 'var(--good)';
    el.innerHTML = `<b style="color:${cor}">${brData(iso)}</b> · ${d < 0 ? 'vencido há ' + (-d) + ' dias' : d === 0 ? 'vence hoje' : 'em ' + d + ' dias'}`
      + (tipoEntrada === 'RECEBIMENTO' && VALMIN && d > 0 && d < VALMIN ? ` · <span style="color:var(--warn)">abaixo do mínimo de ${VALMIN} dias para receber — confira com o CD</span>` : '');
    return iso;
  }

  async function salvarEntrada() {
    if (tipoEntrada === 'PRECO') return salvarPreco();
    if ($('#salvar').disabled) return;               // Enter duplo do leitor não grava a mesma entrada duas vezes
    const ean = $('#ean').value.replace(/\D/g, ''), end = validaEndColetor($('#end').value);
    const endereco = end.endereco, validade = previaValidade(), qtd = $('#qtd').value.trim(), ilegivel = $('#valIlegivel').getAttribute('aria-pressed') === 'true' && tipoEntrada === 'RECEBIMENTO' && !$('#val').value.trim();
    if (!end.ok) { toast(end.msg, 'bad'); beep(false); return $('#end').focus(); }
    if (!ean) { toast('Bipe o produto', 'bad'); beep(false); return $('#ean').focus(); }
    if (!validade && !ilegivel) { toast('Validade inválida. Se não der para ler, toque em “Não consegui ler a validade”.', 'bad', 4500); beep(false); return $('#val').focus(); }
    if (!/^\d{1,5}$/.test(qtd) || (tipoEntrada === 'RECEBIMENTO' && +qtd < 1)) { toast(qtd.length > 5 ? 'Quantidade grande demais. Você bipou o código neste campo?' : 'Quantidade inválida', 'bad', 4500); beep(false); return $('#qtd').focus(); }
    const body = comLayout({ tipo: tipoEntrada, ean, lote: $('#lote').value, validade, endereco, qtd: +qtd }, produtoAtual?.layout ?? EndCfg?.layout ?? '');
    const revisado = validaEndColetor(endereco, { salvar: true, lote: loteDaEntrada(body, produtoAtual), qtd: body.qtd });
    if (!revisado.ok) { toast(revisado.msg, 'bad'); beep(false); return $('#end').focus(); }
    Object.assign(body, saldoDaEntrada(body, produtoAtual));
    if (ilegivel) body.validade_confirmar = true;           // entra com a validade mais curta conhecida e fica "a confirmar"
    if (produtoAtual && !produtoAtual.cadastrado) {
      if (!$('#cNome').value.trim()) { toast('Informe o nome do produto novo', 'bad'); beep(false); return $('#cNome').focus(); }
      body.nome = $('#cNome').value.trim(); body.categoria = $('#cCategoria').value.trim() || undefined; body.preco = $('#cPreco').value.trim();
    }
    const pp = $('#pPreco').value.trim();
    if (!$('#precoWrap').hidden && pp) {
      const pv = parsePreco(pp);
      if (pv === null || Number.isNaN(pv)) { toast('Preço inválido. Digite só números, ex.: 39,90 ou 1.299,90', 'bad', 4000); beep(false); return $('#pPreco').focus(); }
      body.preco = pv;
    }
    $('#salvar').disabled = true;
    if (tipoEntrada === 'RECEBIMENTO' && validade && typeof ValidadeEsperada !== 'undefined'
        && !await ValidadeEsperada.pergunta({ ean, nome: produtoAtual?.produto?.nome || body.nome, validade })) {
      $('#salvar').disabled = false; return $('#val').focus();
    }
    try {
      const nomeProd = produtoAtual?.produto?.nome || body.nome || ean, recebe = tipoEntrada === 'RECEBIMENTO';
      busca++;
      $('#avisos').innerHTML = '';
      const depois = r => {
        const box = $('#avisos'); if (box) box.innerHTML = (r.avisos || []).map(a => `<div class="aviso">${ico('alert')}<span>${esc(a)}</span></div>`).join('');
        if (r.grupo && $('#undo')) mostraUndo(r.grupo, `${recebe ? 'Recebido' : 'Contado'}: ${qtd} × ${nomeProd}`);
      };
      const r = await lancar(body, { rotulo: `${qtd} × ${nomeProd}`, depois, lotes: [{ ean, lote: body.lote.trim().toUpperCase() || 'S/L', validade, endereco }] });
      if (r.avisos?.length) beep(false);
      const feito = `${recebe ? '+' : '='}${qtd} ${nomeProd}`;
      toast(r.fila ? feito + ' · salvo no aparelho, aguardando o servidor' : feito, r.fila ? '' : 'ok', 2500);
      ['ean', 'lote', 'val', 'qtd', 'cNome', 'cCategoria', 'cPreco', 'pPreco'].forEach(id => { $('#' + id).value = ''; });
      marcaIlegivel(false);                     // o texto volta junto: a próxima leitura não parece já marcada
      $('#prev').textContent = ''; $('#prod').hidden = true; $('#cadRapido').hidden = true; $('#precoWrap').hidden = true; produtoAtual = null;
      $('#ean').focus();
      if (![...$('#listaEnd').options].some(o => o.value === endereco)) carregaEnderecos();     // só busca de novo se o endereço é novo
    } catch (e) { toast(e.message, 'bad', 5000); }
    finally { const b = $('#salvar'); if (b) b.disabled = false; }
  }

  // ---------- ronda ----------
  const hojeLocal = () => new Date().toLocaleDateString('en-CA');
  const kEan = x => String(x || '').replace(/\D/g, '').replace(/^0+/, '');
  const exigeBip = it => it.dias <= 30;           // vencendo em até 30 dias só confirma com o código lido
  const salvaTurno = () => lsSet('turno', turno);
  const conta = k => { if (turno && emTurno >= 0 && !turno.fim) { turno.tally[k] = (turno.tally[k] || 0) + 1; salvaTurno(); } };
  const novoTally = () => ({ conf: 0, fix: 0, zero: 0, ret: 0, etq: 0, mov: 0, semBip: 0 });

  function mostraRonda(tela) {
    $('#rDia').hidden = tela !== 'dia'; $('#rEscolha').hidden = tela !== 'escolha'; $('#rCorpo').hidden = tela !== 'corpo';
    if (tela === 'dia') desenhaDia();
    barraTurno(tela);
  }

  // "X de N endereços" + barra no topo enquanto a ronda do dia está aberta (a lista do dia já mostra a sua própria)
  function barraTurno(tela) {
    const b = $('#rTopo'); if (!b) return;
    const aberto = turno && !turno.fim && turno.dia === hojeLocal();
    b.hidden = !aberto || tela === 'dia';
    if (b.hidden) return;
    const feitos = turno.itens.filter(i => i.feito).length, pulados = turno.itens.filter(i => i.pulou && !i.feito).length;
    b.innerHTML = `<div class="rd-head"><b>${feitos} de ${turno.n} endereços</b><span class="muted small">${pulados ? pulados + (pulados > 1 ? ' pulados · ' : ' pulado · ') : ''}ronda do dia</span></div>
      <div class="prog" role="progressbar" aria-valuemin="0" aria-valuemax="${turno.n}" aria-valuenow="${feitos}"><i style="width:${turno.n ? feitos / turno.n * 100 : 0}%"></i></div>`;
  }

  async function gerarTurno() {
    const n = tempoN ?? +lsGet('rondaN', 10);
    const b = $('#rGerar'); if (b) b.disabled = true;
    try {
      const minhas = MINHAS.length && lsGet('rondaMinhas', true);
      const r = await Diario.iniciar({ n, setores: minhas ? MINHAS : [] });
      if (!r.enderecos.length) { toast('Nada para conferir hoje — todos os endereços já foram vistos', 'ok', 4000); return; }
      turno = { dia: hojeLocal(), n: r.enderecos.length, criado: agoraLoja(), fim: null, cobertura: r.cobertura, semEnd: (r.sem_endereco && r.sem_endereco.lotes) || 0, setores: r.setores || {}, nomes: r.nomes_gondolas || {}, minhas: !!minhas,
        itens: r.enderecos.map(e => ({ e: e.endereco, g: e.gondola, lotes: e.lotes, venc: e.vencidos, urg: e.urgentes, etq: e.etiquetar, dias: e.dias_sem, ok: e.valido, sorteado: e.sorteado, feito: false, pulou: false })),
        tally: novoTally() };
      salvaTurno(); emTurno = -1; desenhaDia();
    } catch (e) { toast(e.status ? e.message : 'Sem conexão para montar a ronda', 'bad', 4000); }
    finally { const x = $('#rGerar'); if (x) x.disabled = false; }
  }

  async function carregaMinhas() {
    try {
      const r = await api('/api/setores');
      MINHAS = Object.entries(r).flatMap(([g, lados]) => Object.entries(lados).filter(([, s]) => s.resp.includes(nome())).map(([l]) => `${g}-${l}`));
    } catch { /* sem rede: segue sem filtro */ }
    const box = $('#rFiltro'); if (!box) return;
    const so = lsGet('rondaMinhas', true);
    box.innerHTML = MINHAS.length ? `<div class="chips" style="margin-top:14px"><button class="chip" data-minhas="${so ? 0 : 1}" aria-pressed="${so}">Só os meus setores</button></div>` : '';
  }

  async function painelSemana() {
    const box = $('#rPainel'); if (!box) return;
    try {
      const p = await api('/api/ronda/painel?dias=7');
      if (!$('#rPainel')) return;
      box.innerHTML = p.length ? `<div class="rd-painel"><div class="rp-h"><span>Últimos 7 dias</span><span>Endereços</span><span>Itens</span><span>Divergência</span></div>` +
        p.slice(0, 7).map(d => `<div><span>${esc(brData(d.dia).slice(0, 5))}</span><span>${d.enderecos}</span><span>${d.lotes}</span><span>${d.divergencia === null ? '—' : d.divergencia.toLocaleString('pt-BR') + '%'}</span></div>`).join('') + '</div>'
        : '<p class="small muted">Ainda não há rondas registradas. Divergência = itens que não bateram com o sistema.</p>';
    } catch { box.innerHTML = ''; }
  }

  function chipsEnd(t) {
    const c = [`<span class="rc">${t.lotes} lote${t.lotes > 1 ? "s" : ""}</span>`];
    if (t.venc) c.push(`<span class="rc bad">${t.venc} vencido${t.venc > 1 ? 's' : ''}</span>`);
    if (t.urg) c.push(`<span class="rc warn">${t.urg} vence${t.urg > 1 ? 'm' : ''} em até 30 d</span>`);
    for (const [p, q] of Object.entries(t.etq || {}).sort((a, b) => b[0] - a[0])) c.push(`<span class="rc tag">${q} p/ etiquetar ${p}%</span>`);
    c.push(`<span class="rc">${t.dias === null ? 'nunca conferido' : 'conferido há ' + t.dias + ' d'}</span>`);
    if (!t.ok) c.push('<span class="rc warn">fora do padrão</span>');
    return c.join('');
  }

  // nome e responsáveis do setor (lado) deste endereço
  function setorTxt(t) {
    const p = parseEndereco(t.e), s = ((turno.setores || {})[p.gondola] || {})[p.lado];
    return s && s.nome ? ' · ' + esc(s.nome) : '';                     // só o nome do setor; os responsáveis ocupavam a tela e a ronda já é dos meus
  }

  function desenhaDia() {
    const box = $('#rDia'); if (!box) return;
    if (turno && turno.dia !== hojeLocal() && !turno.fim) { turno = null; salvaTurno(); }
    if (!turno) {
      const n = +lsGet('rondaN', 10);
      box.innerHTML = `<div class="rd-start">
        <h2>Ronda do dia</h2>
        <p class="muted">O app escolhe os endereços onde há mais a perder ou mais tempo sem conferir, já na ordem de caminhada.</p>
        <div class="f" style="margin-top:14px">Quantos endereços hoje?</div>
        <div class="chips" id="rTam" style="margin-top:6px">${[5, 10, 20].map(x => `<button class="chip" data-n="${x}" aria-pressed="${x === n}">${x}</button>`).join('')}</div>
        <div id="rTempo"></div>
        <div id="rFiltro"></div>
        <button id="rGerar" class="big primary" style="margin-top:16px">Gerar ronda de hoje</button>
        <div id="rPainel" style="margin-top:18px"></div>
        <button id="rManual" class="sm" style="margin-top:14px">Conferir um endereço específico</button></div>`;
      painelSemana(); carregaMinhas();
      tempoN = null;
      tempoTela = typeof RondaTempo === 'undefined' ? null : RondaTempo.montar($('#rTempo'), {
        setores: () => (lsGet('rondaMinhas', true) ? MINHAS : []),
        aoEscolher: escolhido => { tempoN = escolhido; const marcado = escolhido ?? +lsGet('rondaN', 10); $$('#rTam .chip').forEach(c => c.setAttribute('aria-pressed', +c.dataset.n === marcado)); },
      });
      return;
    }
    if (turno.fim) { box.innerHTML = resumoTurno(); return; }
    const feitos = turno.itens.filter(i => i.feito).length;
    const prox = turno.itens.findIndex(i => !i.feito && !i.pulou);
    let g = null;
    const cartoes = turno.itens.map((t, k) => {
      const cab = t.g !== g ? `<div class="rd-g">${t.g >= 99 ? 'Sem gôndola' : esc((turno.nomes || {})[t.g] || 'Gôndola ' + t.g)}</div>` : '';
      g = t.g;
      return cab + `<button class="alvo ${t.feito ? 'feito' : ''} ${k === prox ? 'prox' : ''}" data-i="${k}" id="al-${k}">
        <span class="aend">${esc(t.e)}</span><span class="adesc">${esc(descEndereco(t.e)) || ''}${setorTxt(t)}${t.pulou && !t.feito ? ' · pulado' : ''}</span>
        <span class="achips">${VagaCega.marca(t)}${t.feito ? '<span class="rc ok">conferido</span>' : chipsEnd(t)}</span>
        <span class="ach">${t.feito ? ico('check') : ico('chevron')}</span></button>`;
    }).join('');
    box.innerHTML = `<div class="rd-head"><b>${feitos} de ${turno.n} endereços</b><span class="muted small">cobre ${turno.cobertura.toLocaleString('pt-BR')}% da exposição estimada${turno.minhas ? ' das suas gôndolas' : ''}</span></div>
      <div class="prog"><i style="width:${turno.n ? feitos / turno.n * 100 : 0}%"></i></div>
      ${turno.semEnd ? `<div class="callout warn" style="margin-bottom:10px">${ico('alert')}<div><b>${turno.semEnd} lote${turno.semEnd > 1 ? 's' : ''} sem endereço.</b> Eles não aparecem no mapa: ache onde estão e lance o endereço.</div></div>` : ''}
      ${cartoes}
      <div class="rd-foot">${feitos === turno.n ? '<button id="rEncerrar" class="big primary">Ver resultado da ronda</button>' : '<button id="rEncerrar" class="sm">Encerrar ronda agora</button>'}</div>`;
    const alvo = $('#al-' + prox); if (alvo && feitos) alvo.scrollIntoView({ block: 'center' });
  }

  function resumoTurno() {
    const t = turno.tally, itens = t.conf + t.fix + t.zero, div = itens ? (t.fix + t.zero) / itens * 100 : 0;
    const feitos = turno.itens.filter(i => i.feito).length;
    const min = Math.max(1, Math.round((turno.fim - turno.criado) / 60000));
    const leitura = itens < 10 ? '' : div < 10 ? 'O sistema está bem calibrado: quase tudo bateu com a prateleira.'
      : div > 40 ? 'Muita coisa não bateu: a contagem inicial está desatualizada. Vale repetir a ronda nestes endereços nos próximos dias.' : 'Parte do estoque não bateu — as correções já foram aplicadas.';
    const cel = (v, rot) => `<div class="rs-c"><b>${v}</b><span>${rot}</span></div>`;
    return `<div class="rd-start"><h2>Ronda ${feitos === turno.n ? 'concluída' : 'encerrada'}</h2>
      <p class="muted">${feitos} de ${turno.n} endereços em ${min} min${feitos ? ` · ${(min / feitos).toLocaleString('pt-BR', { maximumFractionDigits: 1 })} min por endereço` : ''}</p>
      <div class="rs-grid">${cel(itens, 'itens conferidos')}${cel(`${t.fix + t.zero} <small>(${div.toLocaleString('pt-BR', { maximumFractionDigits: 0 })}%)</small>`, 'não bateram')}${cel(t.etq, 'etiquetas coladas')}${cel(t.ret, 'vencidos retirados')}${cel(t.mov, 'itens movidos')}${cel(t.semBip, 'sem leitura do código')}</div>
      ${leitura ? `<p class="small" style="margin:14px 0">${esc(leitura)}</p>` : ''}
      <button id="rNova" class="big primary">Nova ronda</button></div>`;
  }

  function encerraTurno() {
    if (!turno) return;
    turno.fim = Math.max(turno.criado, agoraLoja()); salvaTurno(); emTurno = -1; mostraRonda('dia');
    if (typeof Conferencias !== 'undefined') Conferencias.registrarRonda(turno, nome());   // cria o resumo em Conferências (reenvia sozinho se estiver offline)
  }

  function proximoDoTurno(de) {
    const k = turno.itens.findIndex((t, i) => i > de && !t.feito && !t.pulou);
    return k >= 0 ? k : turno.itens.findIndex(t => !t.feito && !t.pulou);
  }

  function avancaTurno() {
    const k = proximoDoTurno(emTurno);
    if (k < 0) { if (turno.itens.every(t => t.feito)) return encerraTurno(); emTurno = -1; return mostraRonda('dia'); }
    abreTurno(k);
  }

  function abreTurno(i) { emTurno = i; carregaRonda(turno.itens[i].e); }

  async function carregaRonda(end, manter = false) {
    end = (end || '').trim().toUpperCase();
    if (!end) return;
    if (!manter && end === rondaChave && Date.now() - rondaTs < 500) return; // Enter + change disparam juntos
    rondaChave = end; rondaTs = Date.now();
    try {
      let r;
      try { r = await api('/api/enderecos/' + encodeURIComponent(end), { tentativas: 0 }); Local.set('end:' + end, r); }
      catch (er) {
        if (!er.rede) throw er;
        r = await Local.get('end:' + end);
        if (!r) { const e2 = new Error('Sem conexão e este endereço não foi guardado. Antes de ficar offline, use “Preparar para o modo avião”.'); e2.status = 400; throw e2; }
        toast('Sem conexão: usando os dados guardados deste endereço', '', 3000);
      }
      if (!manter || rondaEnd !== r.endereco) { rondaFeitos = new Set(); bipados = new Set(); }
      // contagem que ainda está na fila deste aparelho vale na tela (o servidor pode não ter recebido)
      for (const p of Fila.ler()) if (p.tipo === 'CONTAGEM') { const it = r.itens.find(i => i.id === p.lote_id); if (it) { it.qtd = p.qtd; rondaFeitos.add(it.id); } }
      rondaEnd = r.endereco; rondaLayout = r.layout ?? ''; rondaItens = r.itens.filter(i => i.qtd !== 0);
      $('#rEnd').value = rondaEnd;
      const pos = emTurno >= 0 ? `<b>Endereço ${emTurno + 1} de ${turno.n}</b> · ` : '';
      $('#rInfo').innerHTML = pos + (descEndereco(rondaEnd) ? esc(descEndereco(rondaEnd)) + ' · ' : '') + (r.ultima_contagem ? `última contagem ${brDataHora(r.ultima_contagem)}` : 'nunca contado')
        + (r.endereco_ok ? '' : ' · <span style="color:var(--warn)">endereço fora do padrão — mova os itens para o endereço certo</span>');
      $('#rTrocarTxt').textContent = emTurno >= 0 ? 'Lista' : 'Trocar endereço';
      $('#rFim').hidden = emTurno < 0;
      mostraRonda('corpo');
      desenhaRonda();
      window.scrollTo({ top: 0 });
      if (!matchMedia('(pointer: coarse)').matches) $('#rBusca').focus({ preventScroll: true });
    } catch (e) { toast(e.status ? e.message : 'Sem conexão para carregar a ronda', 'bad'); }
  }

  // um cartão da ronda; k = posição na primeira montagem (animação em escada), null = troca de um cartão só
  function cartao(i, k) {
        const feito = rondaFeitos.has(i.id), venc = i.dias <= 0, precisaBip = !venc && exigeBip(i) && !bipados.has(i.id);
        const faixa = venc ? '<div class="etq venc">Vencido: retirar da prateleira e mandar para RMA (CD)</div>'
          : i.etiquetar ? `<div class="etq">${ico('tag')}<span>Etiquetar ${i.desconto}% e levar para a frente</span><button class="sm primary" data-r="etq" data-id="${i.id}">Etiquetei</button></div>`
          : i.etiquetado ? `<div class="etq ok">${ico('check')}<span>Etiquetado ${i.desconto}%</span></div>` : '';
        return `
      <div class="citem ${feito ? 'feito' : ''} ${k === null ? 'fixo' : ''}" id="ri-${i.id}" ${k === null ? '' : `style="animation-delay:${Math.min(k, 8) * 40}ms"`}>
        <div><div class="pname">${esc(i.nome || i.ean)}</div><div class="muted small">lote ${esc(i.lote)} · ${esc(i.ean)}${i.desconto ? ` · oferta ${i.desconto}%` : ''}${i.misto ? ` · <b style="color:var(--warn)">misturado com lote mais antigo: vale ${esc(brData(i.validade_efetiva))}</b>` : ''}${i.a_confirmar ? ' · <b style="color:var(--warn)">validade a confirmar</b>' : ''}</div>${i.preco == null ? `<button class="sm subtle" data-r="preco" data-id="${i.id}" style="margin:4px 0 0 -10px">＋ Informar preço</button>` : `<div class="xs muted">${brl(i.preco)}</div>`}</div>
        <div style="text-align:right">${pill(i.status, i.cor)}<div class="small" style="margin-top:3px">${esc(brData(i.misto ? i.validade_efetiva : i.validade))}</div></div>
        ${faixa}
        <div class="acts">
          ${venc ? `<button data-r="ret" data-id="${i.id}" class="primary">Retirei (RMA)</button>` : ''}
          ${venc ? '' : `<button data-r="${precisaBip ? 'bip' : 'ok'}" data-id="${i.id}" class="${feito || !i.endereco_ok ? '' : 'primary'}">${precisaBip ? ico('camera') + ' Bipar para confirmar' : ico('check') + ' ' + i.qtd + ' un. conferem'}</button>`}
          <button data-r="fix" data-id="${i.id}">Corrigir</button>
          <button data-r="zero" data-id="${i.id}" class="danger">Não achei</button>
          <button data-r="mov" data-id="${i.id}" class="${i.endereco_ok ? '' : 'primary'}">${ico('move')} Mover</button>
          ${rondaItens.some(x => x.ean === i.ean && x.id !== i.id) ? `<button data-r="mist" data-id="${i.id}">Completei outra caixa</button>` : ''}
          ${i.a_confirmar ? `<button data-r="cval" data-id="${i.id}" class="primary">Confirmar validade</button>` : ''}
        </div>
        ${precisaBip && !feito ? `<button class="sm subtle" data-r="semcod" data-id="${i.id}" style="justify-self:start;grid-column:1/-1">Código ilegível ou sem etiqueta</button>` : ''}
      </div>`;
  }

  function progressoRonda() {
    const feitos = rondaItens.filter(i => rondaFeitos.has(i.id)).length;
    $('#rProg').firstElementChild.style.width = rondaItens.length ? (feitos / rondaItens.length * 100) + '%' : '100%';
    $('#rConta').textContent = `${feitos} de ${rondaItens.length} conferidos`;
    const tudo = rondaItens.every(i => rondaFeitos.has(i.id));
    const cc = $('#rConcluir'); if (cc) cc.classList.toggle('primary', tudo);
  }

  function desenhaRonda() {
    progressoRonda();
    $('#rLista').classList.toggle('longa', rondaItens.length > 30);
    $('#rLista').innerHTML = (rondaItens.length ? '' : '<p class="muted" style="margin-bottom:12px">Nada neste endereço (ou tudo já foi retirado). Use “＋ Item” para incluir o que encontrar.</p>') +
      rondaItens.map(cartao).join('');
  }

  // Troca só o cartão que mudou (e os do mesmo produto, por causa do "Completei outra caixa"): redesenhar 200 itens trava o coletor.
  function atualizaCartao(it) {
    if (!rondaItens.length) return desenhaRonda();
    const atual = rondaItens.find(x => x.id === it.id);          // o endereço pode ter sido recarregado nesse meio tempo
    if (!atual) $('#ri-' + it.id)?.remove();
    for (const x of atual ? [atual] : rondaItens.filter(x => x.ean === it.ean)) { const el = $('#ri-' + x.id); if (el) el.outerHTML = cartao(x, null); }
    progressoRonda();
  }

  // o servidor recusou depois que a tela já tinha marcado: desmarca e recarrega o que vale
  function voltaAtras(end, loteId, tally) {
    if (turno && !turno.fim) {
      if (turno.tally[tally] > 0) turno.tally[tally]--;
      turno.itens.filter(i => i.e === end).forEach(i => { i.feito = false; });
      salvaTurno();
    }
    if (rondaEnd === end) rondaFeitos.delete(loteId);
    if (modo !== 'ronda' || !$('#rCorpo')) return;
    if (!$('#rCorpo').hidden && rondaEnd === end) carregaRonda(end, true);
    else if (!$('#rDia').hidden) desenhaDia();
  }

  // opcoes.lote: confirmação em lote, não espera o servidor nem redesenha (quem chamou redesenha no fim)
  async function registra(it, qtd, motivo, tally, { lote = false, layout = rondaLayout } = {}) {
    const end = rondaEnd;
    await lancar(comLayout({ tipo: 'CONTAGEM', lote_id: it.id, ean: it.ean, qtd, motivo, ...saldoVisto(it) }, layout), {
      rotulo: `${qtd} × ${it.nome || it.ean} em ${end}`, espera: lote ? 0 : ESPERA, lotes: [it],
      depois: r => { if (r.grupo && $('#undo')) mostraUndo(r.grupo, `${motivo.replace('Ronda: ', '')}: ${qtd} × ${it.nome}`, it.id, tally); },
      recusado: () => voltaAtras(end, it.id, tally),
    });
    if (rondaEnd !== end) return;
    rondaFeitos.add(it.id); it.qtd = qtd; conta(tally);
    const atual = rondaItens.find(x => x.id === it.id); if (atual) atual.qtd = qtd;
    if (qtd === 0) rondaItens = rondaItens.filter(x => x.id !== it.id);
    if (!lote) atualizaCartao(it);
  }

  async function acaoRonda(b) {
    const it = rondaItens.find(i => i.id === +b.dataset.id);
    if (!it) return;
    const a = b.dataset.r, layout = rondaLayout;   // guardado agora: um diálogo aberto não troca a versão da lista tocada
    if (a === 'ok') return registra(it, it.qtd, 'Ronda: confere', 'conf');
    if (a === 'preco') {
      const d = await dialogo({ titulo: 'Preço de venda', sub: it.nome || it.ean, campos: [{ id: 'p', label: 'Preço (R$)', valor: '', inputmode: 'decimal' }] });
      if (!d) return;
      const p = d.p.trim();
      const pv = parsePreco(p);
      if (pv === null || Number.isNaN(pv)) { toast('Preço inválido. Digite só números, ex.: 39,90 ou 1.299,90', 'bad', 4000); return; }
      const r = await api('/api/produtos', { method: 'POST', body: { ean: it.ean, nome: it.nome, preco: pv } });
      rondaItens.filter(x => x.ean === it.ean).forEach(x => { x.preco = r.preco; });
      toast('Preço salvo', 'ok', 1800);
      return desenhaRonda();
    }
    if (a === 'mist') {
      const outros = rondaItens.filter(x => x.ean === it.ean && x.id !== it.id), rot = x => 'lote ' + x.lote + ' · vence ' + brData(x.validade_efetiva || x.validade);
      const d = await dialogo({ titulo: 'Completou outra caixa', sub: `${it.nome} · lote ${it.lote} (sobras foram para outra caixa)`, ok: 'Registrar',
        campos: [{ id: 'q', label: 'Quantas unidades passaram', valor: it.qtd, inputmode: 'numeric' }, { id: 'd', label: 'Para qual lote', tipo: 'select', opcoes: outros.map(rot) }] });
      if (!d || !/^\d+$/.test(d.q.trim()) || +d.q < 1 || +d.q > it.qtd) { if (d) toast('Quantidade inválida', 'bad'); return; }
      const alvo = outros[Math.max(0, outros.map(rot).indexOf(d.d))];
      if (!(await filaEnviada())) return;
      try {
        await api('/api/lotes/misturar', { method: 'POST', body: { client_id: idMistura(it, alvo, +d.q), origem_id: it.id, destino_id: alvo.id, qtd: +d.q } });
        lsSet('mistura', null);
        toast('Registrado. O lote ' + alvo.lote + ' agora vale pela validade mais curta.', 'ok', 3500);
        return carregaRonda(rondaEnd, true);       // os dois lotes mudaram no servidor: a próxima contagem parte do saldo novo
      } catch (e) {
        if (!e.dados?.vencido) { toast(e.message, 'bad', 5000); return desenhaRonda(); }
        // vencido não completa outra caixa: recarrega (a lista pode ser de antes de vencer) e leva até a retirada
        toast(e.message, 'bad', 8000);
        await carregaRonda(rondaEnd, true);
        const retira = document.querySelector('#ri-' + it.id + ' [data-r="ret"]');
        retira?.scrollIntoView({ block: 'center' });
        return retira?.focus();
      }
    }
    if (a === 'cval') {
      const d = await dialogo({ titulo: 'Confirmar validade', sub: `${it.nome} · lote ${it.lote}`, campos: [{ id: 'v', label: 'Validade (DDMMAA, DD/MM/AAAA ou MM/AA)', valor: '', inputmode: 'numeric' }] });
      if (!d) return;
      const iso = parseData(d.v.trim()); if (!iso) { toast('Data inválida', 'bad'); return; }
      if (!(await filaEnviada())) return;
      try {
        await api('/api/lotes/' + it.id + '/confirmar-validade', { method: 'POST', body: { validade: iso } });
        toast('Validade confirmada', 'ok', 2500);
        return carregaRonda(rondaEnd, true);
      } catch (e) { toast(e.message, 'bad', 5000); return; }
    }
    if (a === 'bip') {
      const v = await Scanner.abrir({ titulo: `Bipe: ${it.nome || it.ean}`, aceitar: 'ean' });
      if (!v) return;
      if (kEan(v) !== kEan(it.ean)) { beep(false); toast('Esse código não é deste produto', 'bad', 3500); return; }
      bipados.add(it.id);
      return registra(it, it.qtd, 'Ronda: confere', 'conf', { layout });
    }
    if (a === 'semcod') {
      if (!confirm('Confirmar sem ler o código? Isso fica registrado.')) return;
      bipados.add(it.id);
      conta('semBip');
      return registra(it, it.qtd, 'Ronda: confere (sem bipar)', 'conf', { layout });
    }
    if (a === 'fix') {
      const d = await dialogo({ titulo: 'Quantidade contada', sub: `${it.nome} · lote ${it.lote} (sistema: ${it.qtd})`, campos: [{ id: 'q', label: 'Quantidade real', valor: it.qtd, inputmode: 'numeric' }] });
      if (!d || !/^\d+$/.test(d.q.trim())) return;
      return registra(it, +d.q, 'Ronda: corrigido', 'fix', { layout });
    }
    if (a === 'zero') {
      if (!confirm(`Confirma que NÃO há mais "${it.nome}" (lote ${it.lote}) aqui?`)) return;
      return registra(it, 0, 'Ronda: não encontrado', 'zero', { layout });
    }
    if (a === 'ret') {
      const causa = await Causa.escolherCausa({ titulo: `Retirar ${it.qtd} un. para o RMA`, sub: `${it.nome} · lote ${it.lote} (vencido). Por que perdemos este item?` });
      if (!causa) return;
      const end = rondaEnd;
      await lancar(comLayout({ tipo: 'BAIXA', lote_id: it.id, qtd: it.qtd, motivo: 'RMA', causa }, layout), {
        rotulo: `retirada de ${it.qtd} × ${it.nome} em ${end}`, lotes: [it], recusado: () => voltaAtras(end, it.id, 'ret'),
        depois: r => { if (r.grupo && $('#undo')) mostraUndo(r.grupo, `Retirado: ${it.qtd} × ${it.nome}`, it.id, 'ret'); },
      });
      conta('ret');
      rondaItens = rondaItens.filter(x => x.id !== it.id);
      return atualizaCartao(it);
    }
    if (a === 'etq') {
      const end = rondaEnd;
      await lancar(comLayout({ tipo: 'ETIQUETA', lote_id: it.id, desconto: it.desconto }, layout), {
        rotulo: `etiqueta de ${it.nome} em ${end}`, lotes: [it], recusado: () => voltaAtras(end, it.id, 'etq'),
        depois: r => { if (r.grupo && $('#undo')) mostraUndo(r.grupo, `Etiquetado ${it.desconto}%: ${it.nome}`, null, 'etq'); },
      });
      it.etiquetado = true; it.etiquetar = false; conta('etq');
      return atualizaCartao(it);
    }
    if (a === 'mov') {
      const validaDestino = v => validaEndColetor(v, { tipo: 'TRANSFERENCIA' });
      const d = await dialogo({ titulo: 'Mover de endereço', sub: `${it.nome} · lote ${it.lote} (aqui: ${it.qtd})`, campos: [
        { id: 'q', label: 'Quantidade a mover', valor: it.qtd, inputmode: 'numeric' },
        { id: 'dest', label: 'Endereço de destino', valor: '', dica: v => v.trim() ? validaDestino(v).msg : 'Digite o endereço da etiqueta para onde vai o produto.' }] });
      if (!d) return;
      const q = d.q.trim(), destino = validaDestino(d.dest), dest = destino.endereco;
      if (!/^\d+$/.test(q) || +q < 1 || +q > it.qtd) { toast('Quantidade inválida', 'bad'); return; }
      if (!destino.ok) { toast('Destino: ' + destino.msg, 'bad', 5000); return; }
      if (dest === normEndColetor(it.endereco)) { toast('Escolha um destino diferente do endereço atual.', 'bad'); return; }
      const end = rondaEnd;
      await lancar(comLayout({ tipo: 'TRANSFERENCIA', lote_id: it.id, qtd: +q, endereco_destino: dest }, layout), {
        rotulo: `mudança de ${q} × ${it.nome} para ${dest}`, lotes: [it, { ...it, endereco: dest }], recusado: () => voltaAtras(end, it.id, 'mov'),
        depois: r => { if (r.grupo && $('#undo')) mostraUndo(r.grupo, `Movido: ${q} × ${it.nome} → ${dest}`, null, 'mov'); },
      });
      conta('mov');
      if (+q === it.qtd) rondaItens = rondaItens.filter(x => x.id !== it.id); else it.qtd -= +q;
      return atualizaCartao(it);
    }
  }

  // ---------- ligação dos eventos ----------
  function ligar() {
    const cacheEnd = 'estrutura:' + JSON.stringify([S.loja, S.op]);
    const campoEnd = $('#end'), sessaoAtual = () => campoEnd === $('#end') && cacheEnd === 'estrutura:' + JSON.stringify([S.loja, S.op]);
    const anterior = lsGet(cacheEnd, null);
    EndCfg = null; EndCfgDoCache = false; palletsVerificados = false;
    plantaVindo = true;
    if (anterior) configurarEnderecos(anterior, true);
    api('/api/config').then(async x => {
      let cfg;
      if (!x.estrutura) x.estrutura = cfg = await api('/api/gondolas').catch(() => ({}));
      if (!sessaoAtual()) return;
      // O token de layout não data os pallets. Não reaproveite lista antiga como lista verificada.
      x.plantaEm = Date.now();
      lsSet(cacheEnd, x);
      configurarEnderecos(x);
      if (!x.areas?.length) return;
      cfg = cfg || await api('/api/gondolas').catch(() => null);
      if (!cfg || !sessaoAtual() || EndCfg !== x) return;
      x.palletsColetor = Object.fromEntries(x.areas.flatMap(g => Array.isArray(cfg[g]?.pallets)
        ? [[g, [...new Set(cfg[g].pallets.map(p => +p.id).filter(n => Number.isInteger(n) && n >= 1 && n <= 40))].sort((a, b) => a - b)]]
        : []));
      palletsVerificados = true;
      lsSet(cacheEnd, x);
      atualizaEnd();
    }).catch(() => { if (sessaoAtual()) { plantaVindo = false; atualizaEnd(); } });
    $$('.cmodes button').forEach(b => b.addEventListener('click', () => setModo(b.dataset.modo)));
    const botaoOff = $('#offPrep'), estadoOff = $('#offInfo');
    let preparando = false;
    const offInfo = (falhou = false) => {
      const p = Offline.pronto();
      estadoOff.textContent = (falhou ? 'Não foi possível preparar agora. ' : '') + (p
        ? `Dados guardados em ${new Date(p.em).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })} · ${int(p.catalogo)} produtos${p.ronda ? ' · ' + p.ronda + ' endereços da ronda' : ''}`
        : 'Com internet, guarde os produtos e os endereços da sua ronda.');
    };
    botaoOff.addEventListener('click', async () => {
      if (preparando) return;
      preparando = true; botaoOff.setAttribute('aria-disabled', 'true');
      estadoOff.textContent = 'Preparando o aparelho. Aguarde.';
      let ok = false;
      try { ok = await Offline.preparar(); } catch { /* a falha aparece no estado abaixo */ }
      finally { preparando = false; botaoOff.removeAttribute('aria-disabled'); offInfo(!ok); }
    });
    offInfo();
    $('#tReceber').addEventListener('click', () => setTipo('RECEBIMENTO'));
    $('#tContar').addEventListener('click', () => setTipo('CONTAGEM'));
    $('#tPreco').addEventListener('click', () => setTipo('PRECO'));
    Auditoria.liga($('#m-auditoria'));
    if (typeof PerguntaDoDia !== 'undefined') PerguntaDoDia.montar($('#perguntaDia'));
    if (typeof Assistente !== 'undefined') Assistente.ligarLinha();

    // câmera
    $$('button.cam').forEach(b => b.addEventListener('click', async () => {
      const id = b.dataset.cam, texto = id === 'end' || id === 'rEnd';
      try {
        const v = await Scanner.abrir({ titulo: texto ? 'Aponte para a etiqueta do endereço' : 'Aponte para o código de barras do produto', aceitar: texto ? 'texto' : 'ean' });
        if (!v) return;
        const el = $('#' + id);
        el.value = v; el.dispatchEvent(new Event('input')); el.dispatchEvent(new Event('change'));
        if (enter[id]) enter[id]();
      } catch (er) { toast(er.message, 'bad', 6000); }
    }));

    // desfazer e recusados
    $('#undoBtn').addEventListener('click', async () => {
      if (!ultimo || !(await filaEnviada()) || !ultimo) return;
      try {
        await api('/api/desfazer', { method: 'POST', body: { grupo: ultimo } });
        toast('Desfeito', 'ok'); $('#undo').hidden = true; ultimo = null;
        if (ultimoLote) rondaFeitos.delete(ultimoLote);
        if (ultimoTally && turno && !turno.fim && turno.tally[ultimoTally] > 0) { turno.tally[ultimoTally]--; salvaTurno(); }
        if (modo === 'ronda' && rondaEnd && !$('#rCorpo').hidden) carregaRonda(rondaEnd, true);
      }
      catch (e) { toast(e.message, 'bad', 5000); }
    });
    $('#rejeitados').addEventListener('click', async e => {
      const b = e.target.closest('button[data-cadastra], button[data-revisar], button[data-refaz], button[data-descarta]'); if (!b) return;
      const r = Fila.rejeitados().find(x => x.body.client_id === (b.dataset.cadastra || b.dataset.revisar || b.dataset.refaz || b.dataset.descarta));   // pelo código: outra aba pode ter mudado a lista
      if (!r) return;
      if (Fila.bloqueado(r.body)) return;      // antes de abrir ou perguntar qualquer coisa
      if (b.dataset.cadastra) {
        const c = await CadProduto.abre({ ean: r.body.ean });
        if (!c) return;
        try { await Fila.cadastra(r.body, c); if (!Fila.rejeitados().some(x => x.body.client_id === r.body.client_id)) toast(Fila.ler().length ? 'Cadastro guardado. Sobe quando a rede voltar.' : 'Produto cadastrado e leitura enviada.', 'ok', 4000); }
        catch (er) { toast(er.message, 'bad', 6000); }
        return;
      }
      if (b.dataset.revisar) {
        // Consultar dados atuais sem copiar saldo antigo nem reenviar o lançamento.
        setModo('busca', false);
        $('#sLista').innerHTML = '';
        $('#sEan').value = r.body.ean || '';
        if (r.body.ean) enter.sEan(); else $('#sEan').focus();
        $('#sEan').scrollIntoView({ block: 'center' });
        toast('Confira o endereço, faça uma nova leitura e só então descarte a recusa antiga.', '', 8000);
        return;
      }
      if (b.dataset.descarta && !confirm(Fila.revisar(r) ? 'Já conferiu o saldo atual? Descartar remove apenas o aviso desta leitura recusada.' : `Descartar a leitura de ${r.rotulo || r.body.ean || 'lote ' + r.body.lote_id}? Ela não vai entrar no estoque e não dá para recuperar.`)) return;
      (b.dataset.refaz ? Fila.refaz : Fila.descarta)(r.body);
    });

    // entrada
    $('#endChips').addEventListener('click', e => {
      const b = e.target.closest('button.chip');
      if (!b) return;
      const campo = $('#end'), q = partes(campo.value);
      if (b.dataset.g) {
        const g = Number(b.dataset.g);
        const area = AREAS.includes(g);
        const lado = q && !area && ladosDe(g).includes(q.lado) ? q.lado : null;
        const nivel = face(lado) && q.nivel >= 1 && q.nivel <= quantidadeModulos(g, lado) ? q.nivel : null;
        const preservaArea = area && (q?.lado === 'P' && (!idsPallet(g) || idsPallet(g).includes(q.nivel)) || q && !q.lado);
        if (q?.g === g && parseEndereco(campo.value).valido && (preservaArea || (lado && (!face(lado) || nivel)))) return;
        campo.value = lado ? `${g}-${lado}${nivel ? '-' + nivel : ''}` : String(g);
      } else if (q && b.dataset.pallet) {
        campo.value = b.dataset.pallet === 'nenhum' ? String(q.g) : `${q.g}-P${b.dataset.pallet}`;
      } else if (q) {
        const lado = b.dataset.lado || q.lado;
        const nivel = b.dataset.nivel || (face(lado) && face(q.lado) && q.nivel >= 1 && q.nivel <= quantidadeModulos(q.g, lado) ? q.nivel : null);
        campo.value = `${q.g}-${lado}${nivel ? '-' + nivel : ''}`;
      }
      atualizaEnd();
    });
    $('#end').addEventListener('input', atualizaEnd);
    $('#end').addEventListener('change', e => { e.target.value = normEndColetor(e.target.value); atualizaEnd(); });
    aoEnter('end', () => {
      const end = validaEndColetor($('#end').value);
      $('#end').value = end.endereco;
      atualizaEnd();
      if (end.ok) $('#ean').focus();
      else { $('#endLista').open = true; $('#endLista summary').focus(); }
    });
    aoEnter('ean', buscaProdutoEntrada);
    aoEnter('cNome', () => $('#cCategoria').focus());
    aoEnter('cCategoria', () => $('#cPreco').focus());
    aoEnter('cPreco', () => (tipoEntrada === 'PRECO' ? salvarPreco() : $('#lote').focus()));
    aoEnter('pPreco', () => (tipoEntrada === 'PRECO' ? salvarPreco() : $('#lote').focus()));
    aoEnter('lote', () => $('#val').focus());
    aoEnter('val', () => $('#qtd').focus());
    aoEnter('qtd', salvarEntrada);
    $('#salvar').addEventListener('click', salvarEntrada);
    $('#val').addEventListener('input', previaValidade); $('#val').addEventListener('blur', previaValidade);
    $('#valIlegivel').addEventListener('click', () => { const on = $('#valIlegivel').getAttribute('aria-pressed') !== 'true'; marcaIlegivel(on); if (on) { $('#val').value = ''; $('#prev').textContent = ''; } });
    $('#prod').addEventListener('click', e => {
      const c = e.target.closest('button[data-lote]');
      if (!c) return;
      $('#lote').value = c.dataset.lote; $('#val').value = brData(c.dataset.val); previaValidade();
      if (!$('#end').value) { $('#end').value = c.dataset.end; atualizaEnd(); }
      $('#qtd').focus();
    });

    // ronda
    aoEnter('rEnd', () => carregaRonda($('#rEnd').value));
    $('#rEnd').addEventListener('change', () => { if ($('#rEnd').value.trim()) { emTurno = -1; carregaRonda($('#rEnd').value); } });
    $('#rCarregar').addEventListener('click', () => { emTurno = -1; carregaRonda($('#rEnd').value); });
    $('#rVoltaDia').addEventListener('click', () => mostraRonda('dia'));
    $('#rTrocar').addEventListener('click', () => {
      if (emTurno >= 0) { emTurno = -1; mostraRonda('dia'); return; }
      $('#rEnd').value = ''; rondaChave = ''; mostraRonda('escolha');
    });
    $('#rDia').addEventListener('click', e => {
      const t = e.target.closest('button, a');
      if (!t) return;
      if (t.dataset.n) { lsSet('rondaN', +t.dataset.n); desenhaDia(); }
      else if (t.dataset.minhas) { const liga = t.dataset.minhas === '1'; lsSet('rondaMinhas', liga); t.setAttribute('aria-pressed', liga); t.dataset.minhas = liga ? '0' : '1'; tempoN = null; tempoTela?.refazer(); }
      else if (t.id === 'rGerar') gerarTurno();
      else if (t.id === 'rManual') { emTurno = -1; mostraRonda('escolha'); }
      else if (t.id === 'rNova') { turno = null; salvaTurno(); desenhaDia(); }
      else if (t.id === 'rEncerrar') {
        if (turno.itens.every(i => i.feito) || confirm('Encerrar a ronda agora? Os endereços que faltam continuam na fila de amanhã.')) encerraTurno();
      } else if (t.classList.contains('alvo')) abreTurno(+t.dataset.i);
    });
    $('#rPular').addEventListener('click', () => { turno.itens[emTurno].pulou = true; salvaTurno(); avancaTurno(); });
    $('#rTodos').addEventListener('click', async () => {
      // confirma de uma vez o que bate: só o que não é vencido e não exige bipar (vencidos e itens a vencer em até 30 dias continuam um a um)
      const alvo = rondaItens.filter(i => !rondaFeitos.has(i.id) && i.dias > 0 && !exigeBip(i) && i.endereco_ok !== false);
      const fica = rondaItens.filter(i => !rondaFeitos.has(i.id)).length - alvo.length;
      if (!alvo.length) { toast(fica ? 'Os itens que sobraram precisam ser conferidos um a um' : 'Tudo já foi conferido', fica ? 'bad' : 'ok', 3500); return; }
      if (!confirm('Confirmar que as quantidades de ' + alvo.length + ' ' + (alvo.length === 1 ? 'item batem' : 'itens batem') + ' com a prateleira?' + (fica ? '\n' + fica + ' ' + (fica === 1 ? 'item fica' : 'itens ficam') + ' para conferir um a um (vencido, vence em até 30 dias ou fora do padrão).' : ''))) return;
      $('#rTodos').disabled = true;
      try { for (const it of alvo) await registra(it, it.qtd, 'Ronda: confere', 'conf', { lote: true }); toast(alvo.length + ' conferidos', 'ok', 2500); }
      catch (e) { toast(e.message, 'bad', 5000); }
      finally { desenhaRonda(); const b = $('#rTodos'); if (b) b.disabled = false; }
    });
    $('#rConcluir').addEventListener('click', () => {
      const falta = rondaItens.filter(i => !rondaFeitos.has(i.id)).length;
      const semEtiqueta = rondaItens.filter(i => i.etiquetar).length;
      const avisos = [];
      if (falta) avisos.push(`${falta} item(ns) ainda sem conferir`);
      if (semEtiqueta) avisos.push(`${semEtiqueta} item(ns) sem etiqueta de desconto`);
      if (avisos.length && !confirm(`${avisos.join(' e ')}. Concluir este endereço mesmo assim?`)) return;
      turno.itens[emTurno].feito = true; salvaTurno(); avancaTurno();
    });
    $('#rLista').addEventListener('click', async e => {
      const b = e.target.closest('button[data-r]');
      if (!b || b.disabled) return;
      b.disabled = true;
      try { await acaoRonda(b); }
      catch (er) { toast(er.message || 'Não consegui registrar', 'bad', 5000); }
      finally { b.disabled = false; }
    });
    aoEnter('rBusca', () => {
      const v = $('#rBusca').value.replace(/\D/g, ''); $('#rBusca').value = '';
      if (!v) return;
      const alvo = rondaItens.find(i => kEan(i.ean) === kEan(v) && !rondaFeitos.has(i.id)) || rondaItens.find(i => kEan(i.ean) === kEan(v));
      if (!alvo) { beep(false); toast('Este produto não estava na lista do endereço. Use “＋ Item que não estava na lista”.', 'bad', 4500); return; }
      beep(true);
      const el = $('#ri-' + alvo.id), longa = $('#rLista').classList.contains('longa');
      el.classList.add('destaque'); el.scrollIntoView({ block: 'center', behavior: longa ? 'auto' : 'smooth' });
      if (longa) requestAnimationFrame(() => el.scrollIntoView({ block: 'center' }));         // a altura dos itens fora da tela é estimada
      setTimeout(() => $('#ri-' + alvo.id)?.classList.remove('destaque'), 2500);
      if (exigeBip(alvo) && !rondaFeitos.has(alvo.id) && alvo.dias > 0) {      // ler o código é a confirmação dos itens que vencem logo
        bipados.add(alvo.id);
        registra(alvo, alvo.qtd, 'Ronda: confere', 'conf').catch(er => toast(er.message || 'Não consegui registrar', 'bad', 5000));
      }
    });
    $('#rNovo').addEventListener('click', () => { $('#end').value = rondaEnd; atualizaEnd(); setTipo('CONTAGEM'); setModo('entrada'); $('#ean').focus(); });

    // baixa
    aoEnter('bEan', async () => {
      const ean = $('#bEan').value.replace(/\D/g, '');
      if (!ean) return;
      try {
        const r = await api('/api/produto/' + ean);
        if (!r.cadastrado) { beep(false); $('#bLista').innerHTML = '<p style="color:var(--bad)">EAN não cadastrado.</p>'; return; }
        window.__baixaLotes = r.lotes; baixaLayout = r.layout ?? '';
        $('#bLista').innerHTML = `<div class="prod"><b>${esc(r.produto.nome)}</b></div>` + (r.lotes.length ? r.lotes.map(l => `
          <div class="citem"><div><div class="pname">lote ${esc(l.lote)}</div><div class="muted small">${addr(l.endereco, l.endereco_ok)} · ${l.qtd} un.</div></div>
          <div style="text-align:right">${pill(l.status, l.cor)}<div class="small" style="margin-top:3px">${esc(brData(l.validade))}</div></div>
          <div class="acts"><button class="primary" data-b="${l.id}">Dar baixa</button></div></div>`).join('') : '<p class="muted">Sem estoque deste produto.</p>');
        beep(true);
      } catch (e) { toast('Não consegui consultar: ' + e.message, 'bad'); }
    });
    $('#bLista').addEventListener('click', async e => {
      const b = e.target.closest('button[data-b]');
      if (!b) return;
      const l = window.__baixaLotes.find(x => x.id === +b.dataset.b), layout = baixaLayout;
      CFG = CFG || await api('/api/config').catch(() => ({ motivos_baixa: ['Venda', 'Liquidação', 'RMA', 'Avaria', 'Furto', 'Retirada Preventiva', 'Doação', 'Outro'] }));
      const d = await Causa.dialogoBaixa({ sub: `lote ${l.lote} · saldo ${l.qtd}`, saldo: l.qtd, motivos: CFG.motivos_baixa, vencido: l.dias <= 0 });
      if (!d) return;
      try {
        const r = await lancar(comLayout({ tipo: 'BAIXA', lote_id: l.id, qtd: d.qtd, motivo: d.motivo, causa: d.causa }, layout), {
          rotulo: `baixa de ${d.qtd} × lote ${l.lote}`, lotes: [l],
          depois: x => { if (x.grupo && $('#undo')) mostraUndo(x.grupo, `Baixa: ${d.qtd} × lote ${l.lote} (${d.motivo})`); },
        });
        toast(r.fila ? 'Baixa salva no aparelho, aguardando o servidor' : 'Baixa registrada', r.fila ? '' : 'ok', 2500);
        $('#bEan').value = ''; $('#bLista').innerHTML = ''; $('#bEan').focus();
      } catch (er) { toast(er.message, 'bad', 5000); }
    });

    // busca
    aoEnter('sEan', async () => {
      const v = $('#sEan').value.trim();
      if (!v) return;
      try {
        const soDig = /^\d{8,14}$/.test(v);
        const lotes = soDig ? (await api('/api/produto/' + v)).lotes : (await api('/api/lotes?limite=40&q=' + encodeURIComponent(v))).itens;
        beep(true);
        $('#sLista').innerHTML = lotes.length ? lotes.map(l => `
          <div class="citem"><div><div class="pname">${esc(l.nome || l.ean)}</div><div class="muted small">lote ${esc(l.lote)} · ${l.qtd} un.</div></div>
          <div style="text-align:right">${pill(l.status, l.cor)}<div class="small" style="margin-top:3px">${esc(brData(l.validade))}</div></div>
          <div style="grid-column:1/-1"><div style="font:700 26px var(--font-display);letter-spacing:-.02em">${esc(l.endereco || 'sem endereço')}</div><div class="small muted">${esc(descEndereco(l.endereco))}</div></div></div>`).join('') : '<p class="muted">Nada encontrado em estoque.</p>';
      } catch (e) { toast('Não consegui consultar: ' + e.message, 'bad'); }
      $('#sEan').select();
    });

    $('#end').value = lsGet('ultimoEnd', ''); atualizaEnd();
    setModo(lsGet('coletorModo', 'entrada'), false);
    carregaEnderecos();
    Fila.atualiza();
  }

  return { html, ligar };
})();
