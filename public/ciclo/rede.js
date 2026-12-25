'use strict';
// V-79 Aprendizado entre Lojas (SF-035): arquivo baixado e carregado à mão. O que se vê na tela é o que sai no arquivo.
(() => {
  const data = iso => String(iso).split('-').reverse().join('/');
  const num = v => String(v).replace('.', ',');

  const dormindo = d => `<p>Ainda não vale: são precisas ${d.minimo_lojas} lojas usando o app antes de uma regra de fora dizer alguma coisa.</p>
    <p>E nada sai daqui sem autorização por escrito de quem cuida da loja.</p>`;

  function autorizacao(d) {
    if (d.consentimento) {
      return `<p class="small">Autorizado por ${esc(d.consentimento.quem)} em ${esc(data(d.consentimento.dia))}.</p>
        <details class="rede-texto"><summary>Ler o que foi autorizado</summary><p>${esc(d.consentimento.texto)}</p></details>
        <button type="button" data-rede-retirar>Retirar a autorização</button>`;
    }
    return `<p class="rede-aceite">${esc(d.texto)}</p>
      <label class="rede-marca"><input type="checkbox" data-rede-li><span>Li e autorizo.</span></label>
      <button type="button" data-rede-aceitar="${int(d.versao_texto)}" disabled>Autorizar</button>`;
  }

  function saida(d) {
    if (!d.consentimento) return '';
    if (!d.confirmadas) return '<p class="muted">Ainda não há regra testada e aprovada para levar.</p>';
    return `<button type="button" data-rede-ver>Ver o que sai no arquivo</button>
      <div data-rede-previa aria-live="polite"></div>`;
  }

  function sugestoes(d) {
    if (!d.carga) return '<p class="muted">Nenhum arquivo carregado ainda.</p>';
    const c = d.carga;
    const certas = d.sugestoes.map(s => `<li><b>${s.igual ? `Esta loja já usa o valor ${esc(num(s.valor))}.` : esc(s.frase)}</b>
      <span class="muted small">${int(s.lojas)} de ${int(s.total)} lojas chegaram a este valor.${s.igual ? '' : ' É só sugestão: nada mudou na sua ronda.'}</span></li>`).join('');
    const abertas = d.sem.map(s => `<li><b>${esc(s.assunto)}: ainda não dá para dizer.</b>
      <span class="muted small">${s.motivo === 'discordam' ? 'As lojas discordam.' : `${s.faltam === 1 ? 'Falta 1 loja' : `Faltam ${int(s.faltam)} lojas`} com o mesmo resultado.`}</span></li>`).join('');
    return `<p class="small">Última carga em ${esc(data(c.dia))}, por ${esc(c.quem)}: ${int(c.arquivos)} arquivo(s), ${int(c.lojas)} de outras lojas.</p>
      ${certas || abertas ? `<ul class="rede-lista">${certas}${abertas}</ul>` : '<p class="muted">Não sobrou nada de outras lojas nesses arquivos.</p>'}`;
  }

  function entrada(d) {
    return `<h3 class="rede-h">Receber de outras lojas</h3>
      <p class="muted small">O arquivo não diz de que loja veio e pode ser inventado. Carregue só o que recebeu de quem você conhece. Escolha todos de uma vez: cada carga substitui a anterior.</p>
      <label class="f">Arquivos recebidos<input type="file" accept=".json,application/json" multiple data-rede-arquivos></label>
      <button type="button" data-rede-carregar disabled>Carregar arquivos</button>
      ${sugestoes(d)}`;
  }

  function baixar(conteudo) {
    if (window.SFApp) return toast('Para salvar o arquivo, abra esta tela no computador da loja.', '', 6000);   // no app, o download não salva arquivo
    const url = URL.createObjectURL(new Blob([conteudo], { type: 'application/json' }));
    const a = document.createElement('a');
    a.href = url; a.download = 'regras-stockflow.json';
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  Aprender.secao({
    id: 'rede', ordem: 850, admin: true, titulo: 'Aprender com outras lojas', sub: 'Troca de regras da ronda por arquivo, à mão.',
    html: async () => {
      const d = await api('/api/ciclo/rede');
      if (!d.ligado) return dormindo(d) + (d.consentimento ? autorizacao(d) : '');
      if (!d.disponivel) return '<p class="muted">O teste de regras da ronda ainda não está disponível. Sem ele não há o que trocar.</p>' + (d.consentimento ? autorizacao(d) : '');
      return `<p class="muted small">Uma regra de fora só aparece quando ${d.minimo_lojas} lojas chegam ao mesmo resultado, e nunca muda a sua ronda sozinha.</p>
        <h3 class="rede-h">Levar as regras desta loja</h3>${autorizacao(d)}${saida(d)}
        ${entrada(d)}`;
    },
    ligar: el => {
      const $el = s => el.querySelector(s);
      const envia = async (botao, caminho, body, ok) => {
        botao.disabled = true;
        try { await api(caminho, { method: 'POST', body }); toast(ok, 'ok'); Aprender.carrega('rede'); }
        catch (e) { botao.disabled = false; toast(e.message, 'bad', 6000); }
      };
      const li = $el('[data-rede-li]'), aceitar = $el('[data-rede-aceitar]');
      if (li) {
        const pedido = uuid();
        li.addEventListener('change', () => { aceitar.disabled = !li.checked; });
        // vai a versão do texto que estava na tela, não a que o servidor tiver agora
        aceitar.addEventListener('click', () => envia(aceitar, '/api/ciclo/rede/consentir', { aceito: true, versao: Number(aceitar.dataset.redeAceitar), client_id: pedido }, 'Autorização registrada'));
      }
      const retirar = $el('[data-rede-retirar]');
      if (retirar) {
        const pedido = uuid();
        retirar.addEventListener('click', () => envia(retirar, '/api/ciclo/rede/consentir', { aceito: false, client_id: pedido }, 'Autorização retirada'));
      }
      const ver = $el('[data-rede-ver]');
      if (ver) ver.addEventListener('click', async () => {
        const alvo = $el('[data-rede-previa]');
        ver.disabled = true;
        alvo.innerHTML = '<p class="muted">Carregando…</p>';
        try {
          const conteudo = JSON.stringify(await api('/api/ciclo/rede/exportar', { method: 'POST' }), null, 2);
          alvo.innerHTML = `<p class="small">É exatamente isto, e nada mais:</p><pre class="rede-previa" tabindex="0">${esc(conteudo)}</pre><button type="button" class="primary" data-rede-baixar>Baixar arquivo</button>`;
          alvo.querySelector('[data-rede-baixar]').addEventListener('click', () => baixar(conteudo));
        } catch (e) { alvo.innerHTML = `<p class="muted">${esc(e.status ? e.message : 'Sem conexão para gerar o arquivo.')}</p>`; }
        finally { ver.disabled = false; }
      });
      const arquivos = $el('[data-rede-arquivos]'), carregar = $el('[data-rede-carregar]');
      if (arquivos) {
        arquivos.addEventListener('change', () => { carregar.disabled = !arquivos.files.length; });
        carregar.addEventListener('click', async () => {
          const lista = [...arquivos.files];
          if (lista.length > 50 || lista.some(f => f.size > 8192)) return toast('Arquivos demais ou grandes demais. Nada foi carregado.', 'bad', 6000);
          envia(carregar, '/api/ciclo/rede/importar', { arquivos: await Promise.all(lista.map(f => f.text())) }, 'Arquivos carregados');
        });
      }
    },
  });
})();
