  // a loja aparece antes do PIN: o último nome conhecido na hora, o do servidor logo depois
  const mostraLoja = nome => { $('#loja').textContent = nome || 'StockFlow'; };
  mostraLoja(lsGet('lojaNome', ''));
  if (window.SFApp) $('#trocarLoja').hidden = false;
  (async () => {
    const onde = $('#onde');
    try {
      const p = await api('/api/ping', { tentativas: 0, semRedirect: true });
      const nome = String(p.nome_loja || p.loja || '').slice(0, 60);   // servidor antigo só informa o código
      lsSet('lojaNome', nome); mostraLoja(nome);
      const servidor = window.SFApp ? SFApp.servidor() : document.documentElement.dataset.onde;   // no navegador o endereço já está na barra
      if (servidor) { onde.textContent = servidor === 'local' ? 'Loja guardada neste computador' : servidor.replace(/^https:\/\//, ''); onde.hidden = false; }
    } catch { onde.textContent = 'Sem conexão com a loja agora.'; onde.hidden = false; }
  })();
  $('#nome').value = lsGet('ultimoNome', '');
  (lsGet('ultimoNome', '') ? $('#pin') : $('#nome')).focus();
  $('#pin').addEventListener('input', () => { const v = $('#pin').value, s = v.replace(new RegExp(String.fromCharCode(92) + 'D', 'g'), ''); if (v !== s) $('#pin').value = s; });   // só números, mesmo se vier colado com espaço
  $('#ver').addEventListener('click', () => { const p = $('#pin'); const mostra = p.type === 'password'; p.type = mostra ? 'text' : 'password'; $('#ver').textContent = mostra ? 'ocultar' : 'ver'; p.focus(); });
  if (lsGet('ultimoNome', '')) { const o = $('#outro'); o.hidden = false; o.addEventListener('click', e => { e.preventDefault(); $('#nome').value = ''; o.hidden = true; $('#nome').focus(); }); }
  $('#f').addEventListener('submit', async e => {
    e.preventDefault();
    $('#err').textContent = '';
    const nome = $('#nome').value.trim(), pin = $('#pin').value.replace(new RegExp(String.fromCharCode(92) + 'D', 'g'), '');
    const falha = msg => { $('#err').textContent = msg; $('#f').classList.remove('shake'); void $('#f').offsetWidth; $('#f').classList.add('shake'); };
    if (!nome) { falha('Digite o seu nome.'); return $('#nome').focus(); }
    if (pin.length < 6 || pin.length > 8) { falha('O PIN tem de 6 a 8 números (você digitou ' + pin.length + ').'); return $('#pin').focus(); }
    $('#ok').disabled = true;
    try {
      const chave = n => 'sf:aparelho:' + n.trim().toUpperCase().replace(/\s+/g, ' ');
      const aparelho = lsGet(chave(nome), '');
      const u = await api('/api/login', { method: 'POST', body: { nome, pin, aparelho }, semRedirect: true });
      if (u.aparelho) {
        lsSet(chave(nome), u.aparelho);
        lsSet(chave(u.nome), u.aparelho);
      }
      if (window.SFApp) SFApp.entrou(u.token);
      lsSet('ultimoNome', u.nome);
      // O PIN foi aceito: guarda quem entrou já aqui. Se a rede cair antes de o painel abrir, o aparelho não volta para esta tela.
      const eu = lsGet('eu', null);
      if (eu) lsSet('eu', { ...eu, encerrada: undefined, login: true, usuario: { nome: u.nome, papel: u.papel }, operadores: [] });
      const volta = new URLSearchParams(location.search).get('volta');
      irPara(volta && volta.startsWith('/') && !volta.startsWith('//') ? volta : '/');
    } catch (er) {
      $('#err').textContent = er.message;
      $('#f').classList.remove('shake'); void $('#f').offsetWidth; $('#f').classList.add('shake');
      $('#pin').value = ''; $('#pin').focus(); $('#ok').disabled = false;
    }
  });
