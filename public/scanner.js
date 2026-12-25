'use strict';
// Leitura de código de barras pela câmera do celular/Chrome.
// Usa o BarcodeDetector nativo (Chrome/Android) e cai para o ZXing quando não existe (ex.: Chrome no Windows).
// Para EAN só aceita leituras com dígito verificador correto, para não gravar produto errado.
const Scanner = (() => {
  function gtinValido(s) {
    if (!/^\d+$/.test(s) || ![8, 12, 13, 14].includes(s.length)) return false;
    const d = s.split('').map(Number), chk = d.pop();
    let soma = 0;
    d.reverse().forEach((x, i) => { soma += x * (i % 2 === 0 ? 3 : 1); });
    return (10 - (soma % 10)) % 10 === chk;
  }

  // DV da chave da NF-e (módulo 11, pesos 2 a 9 da direita para a esquerda)
  function chaveValida(c) {
    let soma = 0, peso = 2;
    for (let i = 42; i >= 0; i--) { soma += +c[i] * peso; peso = peso === 9 ? 2 : peso + 1; }
    const r = soma % 11;
    return (r < 2 ? 0 : 11 - r) === +c[43];
  }

  let zxingPronto = null;
  function carregaZxing() {
    if (window.ZXing) return Promise.resolve();
    zxingPronto = zxingPronto || new Promise((ok, erro) => {
      const s = document.createElement('script');
      s.src = '/vendor/zxing.min.js';
      s.onload = ok; s.onerror = () => { zxingPronto = null; s.remove(); erro(Object.assign(new Error('Não consegui carregar o leitor de código de barras'), { name: 'SemLeitor' })); };
      document.head.appendChild(s);
    });
    return zxingPronto;
  }

  let ac = null;                  // um só: criar um a cada bipe acumula áudio aberto no aparelho
  function beep(ok = true) {
    try {
      ac = ac || new (window.AudioContext || window.webkitAudioContext)();
      if (ac.state === 'suspended') ac.resume();
      const o = ac.createOscillator(), g = ac.createGain();
      o.frequency.value = ok ? 1040 : 240; o.connect(g); g.connect(ac.destination); g.gain.value = 0.1; o.start(); o.stop(ac.currentTime + (ok ? 0.1 : 0.3));
    } catch { /* sem áudio */ }
    if (navigator.vibrate) navigator.vibrate(ok ? 60 : 200);
  }

  // Texto de erro da câmera, em palavras de loja. Toda mensagem lembra que dá para digitar o código.
  function mensagemErro(e) {
    const nome = e && e.name;
    const texto = window.isSecureContext === false ? 'Este endereço está sem proteção (HTTP) e, assim, o navegador não libera a câmera. Abra o endereço que começa com https.'
      : nome === 'NotAllowedError' || nome === 'SecurityError' ? (window.SFApp
        ? 'Sem permissão para usar a câmera. Libere em Configurações do Android, Aplicativos, StockFlow, Permissões, Câmera.'
        : 'Sem permissão para usar a câmera. Toque no cadeado ao lado do endereço, libere a câmera e tente de novo.')
      : nome === 'NotFoundError' ? 'Nenhuma câmera encontrada neste aparelho.'
      : nome === 'NotReadableError' || nome === 'AbortError' ? 'A câmera está em uso por outro aplicativo. Feche o outro aplicativo e tente de novo.'
      : nome === 'SemSuporte' ? 'Este aparelho ou navegador não permite usar a câmera aqui.'
      : nome === 'SemLeitor' ? 'Não consegui carregar o leitor de código de barras.'
      : 'Não consegui abrir a câmera. Feche e tente de novo.';
    return texto + ' Você também pode digitar o código.';
  }

  // aceitar: 'ean' (só GTIN válido) | 'chave' (chave de acesso da NF-e: 44 números com dígito verificador) | 'texto' (qualquer código, ex.: etiqueta de endereço)
  // continuo: { montar(ctl), aoLer(valor, ctl) }  mantém a câmera aberta e chama aoLer a cada código novo (um código só conta de novo depois de sair do quadro)
  async function abrir({ titulo = 'Aponte para o código de barras', aceitar = 'ean', continuo = null } = {}) {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia)
      throw new Error(mensagemErro({ name: 'SemSuporte' }));

    const ov = document.createElement('div');
    ov.className = 'scan-ov' + (continuo ? ' continuo' : '');
    // poster vazio: sem ele o Android desenha um ícone de player enquanto a câmera abre
    ov.innerHTML = `<video playsinline muted poster="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7"></video><div class="scan-top"><b>${esc(titulo)}</b><button class="icon" id="scX" aria-label="Fechar">${ico('x')}</button></div>
      <div class="scan-frame"><i></i><i></i><i></i><i></i><span class="scan-line"></span></div>
      <div class="scan-bot"><span id="scMsg" class="small">Abrindo a câmera…</span><button id="scTorch" hidden>${ico('flash')} Lanterna</button></div>`;
    document.body.appendChild(ov);
    document.body.style.overflow = 'hidden';
    const video = $('video', ov), msg = $('#scMsg', ov);
    // a imagem e a linha de leitura só aparecem quando há imagem de verdade
    video.onloadeddata = video.onplaying = () => ov.classList.add('pronta');

    return new Promise(async (resolve, reject) => {
      let parou = false, stream = null, reader = null, raf = 0, pausado = false, ultimoVal = null, saiu = true, aceitoEm = 0;
      const limpa = () => {
        if (parou) return false;
        parou = true;
        document.removeEventListener('keydown', tecla);
        window.removeEventListener('hashchange', trocouTela);
        cancelAnimationFrame(raf);
        try { reader && reader.reset(); } catch { /* ok */ }
        (stream || video.srcObject)?.getTracks?.().forEach(t => t.stop());
        ov.classList.add('out');
        setTimeout(() => { ov.remove(); document.body.style.overflow = ''; }, 220);
        return true;
      };
      const fim = valor => { if (limpa()) resolve(valor); };
      const falha = err => { if (limpa()) reject(new Error(mensagemErro(err))); };
      const ctl = { ov, pausa: () => { pausado = true; }, retoma: () => { pausado = false; }, fecha: () => fim(null), beep, ativo: () => !parou };
      $('#scX', ov).onclick = () => fim(null);
      const tecla = e => { if (e.key === 'Escape') fim(null); };
      const trocouTela = () => fim(null);
      document.addEventListener('keydown', tecla);
      window.addEventListener('hashchange', trocouTela);

      const aceita = texto => {
        const t = String(texto || '').trim();
        if (!t) return false;
        if (aceitar === 'chave') {
          const dig = t.replace(/\D/g, '');
          return dig.length === 44 && chaveValida(dig) ? dig : false;
        }
        if (aceitar === 'ean') {
          const dig = t.replace(/\D/g, '');
          if (dig !== t || !gtinValido(dig)) return false;
          return dig;
        }
        return t;
      };
      // Leitura borrada ou de um pedaço do código passa no dígito verificador de vez em quando e vira um EAN que não existe. Por isso um código só vale
      // depois de aparecer igual em leituras seguidas por um tempinho (mais longo na câmera contínua, onde o aparelho está em movimento).
      const CONFIRMA_MS = continuo ? 320 : 200, CONFIRMA_N = 2, JANELA = continuo ? 700 : 1600;   // parado num código só, a mão treme e o foco vai e volta: aceita as duas leituras mais espaçadas
      let cand = null;
      const naoVi = () => { saiu = true; if (cand && Date.now() - cand.last > JANELA) { cand = null; ov.classList.remove('lendo'); } };
      const confirmado = v => {
        const agora = Date.now();
        if (!cand || cand.v !== v || agora - cand.last > JANELA) cand = { v, n: 0, desde: agora, last: agora };
        cand.n++; cand.last = agora;
        ov.classList.add('lendo');                                   // a moldura fica verde enquanto o código está sendo confirmado
        if (cand.n < CONFIRMA_N || agora - cand.desde < CONFIRMA_MS) return false;
        cand = null; ov.classList.remove('lendo');
        return true;
      };
      const achou = bruto => {
        const v = aceita(bruto);
        if (!v) return;
        leuAlgo = true;
        if (continuo && pausado) return;
        if (!confirmado(v)) return;
        if (continuo) {
          const agora = Date.now();
          if (v === ultimoVal && (!saiu || agora - aceitoEm < 700)) return;        // o mesmo código parado na frente da câmera não soma de novo
          ultimoVal = v; saiu = false; aceitoEm = agora;
          try { continuo.aoLer(v, ctl); } catch (e) { toast(e.message, 'bad', 4000); }
          return;
        }
        beep(); msg.textContent = '✓ ' + v;
        setTimeout(() => fim(v), 120);
      };

      const dicasZxing = () => {
        const Z = window.ZXing, hints = new Map();
        hints.set(Z.DecodeHintType.POSSIBLE_FORMATS, aceitar === 'ean'
          ? [Z.BarcodeFormat.EAN_13, Z.BarcodeFormat.EAN_8, Z.BarcodeFormat.UPC_A]
          : [Z.BarcodeFormat.EAN_13, Z.BarcodeFormat.EAN_8, Z.BarcodeFormat.UPC_A, Z.BarcodeFormat.CODE_128, Z.BarcodeFormat.CODE_39, Z.BarcodeFormat.QR_CODE, Z.BarcodeFormat.ITF]);
        hints.set(Z.DecodeHintType.TRY_HARDER, true);
        return hints;
      };
      // Plano B: o leitor nativo do Android (BarcodeDetector) às vezes fica mudo (depende de um módulo do Google que o aparelho atualiza sozinho).
      // Se ele não leu nada em alguns segundos, ou dá erro seguido, liga também o ZXing no mesmo vídeo; os dois alimentam a mesma confirmação.
      let leuAlgo = false, planoB = false, errosNativo = 0;
      const ligaPlanoB = async () => {
        if (planoB || parou) return;
        planoB = true;
        try {
          await carregaZxing();
          if (parou) return;
          const Z = window.ZXing;
          reader = new Z.BrowserMultiFormatReader(dicasZxing(), 200);
          reader.decodeContinuously(video, res => { if (parou) return; if (res) achou(res.getText()); });   // o mesmo vídeo: não abre a câmera outra vez
        } catch { /* sem o ZXing: fica só o nativo */ }
      };

      if (continuo && continuo.montar) continuo.montar(ctl);
      // A pessoa pode fechar antes de responder à permissão: a câmera que chegar depois é desligada na hora.
      const ligaCamera = async restricoes => {
        const s = await navigator.mediaDevices.getUserMedia(restricoes);
        if (parou) s.getTracks().forEach(t => t.stop());
        else stream = s;
        return !parou;
      };
      try {
        const restricoes = { video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } }, audio: false };
        // O leitor nativo pode existir e não saber ler nada (WebView do Android sem o serviço): aí vale o ZXing.
        const quer = aceitar === 'ean' ? ['ean_13', 'ean_8', 'upc_a'] : ['ean_13', 'ean_8', 'upc_a', 'code_128', 'code_39', 'qr_code', 'itf'];
        const suportados = 'BarcodeDetector' in window ? await BarcodeDetector.getSupportedFormats().catch(() => []) : [];
        const formatos = quer.filter(f => suportados.includes(f));
        if (parou) return;
        if (formatos.length) {
          if (!await ligaCamera(restricoes)) return;
          video.srcObject = stream; await video.play();
          const det = new BarcodeDetector({ formats: formatos });
          msg.textContent = 'Centralize o código dentro da moldura';
          let ultimo = 0;
          const laco = async t => {
            if (parou) return;
            if (t - ultimo > 110 && video.readyState >= 2) {
              ultimo = t;
              try { const r = await det.detect(video); errosNativo = 0; if (r.length) achou(r[0].rawValue); else naoVi(); } catch { if (++errosNativo >= 4) ligaPlanoB(); /* frame ruim */ }
            }
            raf = requestAnimationFrame(laco);
          };
          raf = requestAnimationFrame(laco);
          setTimeout(() => { if (!leuAlgo) ligaPlanoB(); }, 3500);
        } else {
          await carregaZxing();
          if (parou || !await ligaCamera(restricoes)) return;
          const Z = window.ZXing;
          reader = new Z.BrowserMultiFormatReader(dicasZxing(), 150);
          msg.textContent = 'Centralize o código dentro da moldura';
          reader.decodeFromStream(stream, video, (res) => { if (parou) return; if (res) achou(res.getText()); else naoVi(); })
            .then(() => { if (parou) reader.reset(); }).catch(e => falha(e));   // fechou enquanto o vídeo abria: para o laço de leitura
        }
        setTimeout(() => { if (!parou && !leuAlgo && !continuo) msg.textContent = 'Não leu? Afaste um palmo, firme a mão ou ligue a lanterna.'; }, 5000);
        // lanterna, quando o aparelho permite
        const trilha = (stream || video.srcObject)?.getVideoTracks?.()[0];
        const cap = trilha?.getCapabilities?.() || {};
        try { if (cap.focusMode?.includes?.('continuous')) await trilha.applyConstraints({ advanced: [{ focusMode: 'continuous' }] }); } catch { /* sem foco contínuo */ }
        if (cap.torch) {
          const b = $('#scTorch', ov); b.hidden = false;
          let on = false;
          b.onclick = async () => { on = !on; try { await trilha.applyConstraints({ advanced: [{ torch: on }] }); b.classList.toggle('primary', on); } catch { /* ignorado */ } };
        }
      } catch (e) {
        falha(e);
      }
    });
  }

  return { abrir, gtinValido, chaveValida, carregaZxing };
})();
