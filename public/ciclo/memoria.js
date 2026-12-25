'use strict';
// V-69 Memória do que Não Funcionou (SF-035): lista o que já se tentou e deixa a loja anotar o dela.
(() => {
  const FRASES = {
    disputa: { pior: 'foi pior que a regra atual nestes dados', igual: 'não achou mais que a regra atual', sem_resposta: 'ainda não deu para dizer', interrompida: 'o teste parou antes do fim' },
    loja: { pior: 'piorou', igual: 'não melhorou', sem_resposta: 'não deu para saber', interrompida: 'paramos antes do fim' },
  };
  const OPCOES = { igual: 'Não melhorou', pior: 'Piorou', sem_resposta: 'Não deu para saber', interrompida: 'Paramos antes do fim' };
  let envio = null, enviando = false;     // mesmo conteúdo tentado de novo leva o mesmo código, para não duplicar

  const linha = r => {
    const n = r.numeros, contas = n ? `Regra atual: ${n.antes.achados} de ${n.antes.casos} visitas com achado. Mudança testada: ${n.testado.achados} de ${n.testado.casos}.` : '';
    return `<li><p>${esc(r.texto.replace(/[.:;]+$/, ''))}: ${esc(FRASES[r.origem]?.[r.resultado] ?? '')}. ${esc(r.dia.split('-').reverse().join('/'))}.</p>
      <p class="muted small">Motivo: ${esc(r.motivo)}${r.origem === 'loja' ? ' · anotado pela loja' : ''}</p>${contas ? `<p class="muted small">${esc(contas)}</p>` : ''}</li>`;
  };

  Aprender.secao({
    id: 'memoria', ordem: 600, admin: true, titulo: 'O que já tentamos', sub: 'O que não deu certo fica guardado, para não repetir.',
    html: async () => {
      const { itens, ha_mais } = await api('/api/ciclo/memoria');
      return `${itens.length ? `<ul class="mem-lista">${itens.map(linha).join('')}</ul>` : '<p class="muted">Nada anotado ainda.</p>'}
        ${ha_mais ? '<p class="muted small">Aparecem só os 50 mais recentes.</p>' : ''}
        <form class="mem-form"><b>Anotar algo que a loja já tentou</b>
          <label class="f">O que foi tentado<input name="texto" maxlength="120" required autocomplete="off"></label>
          <label class="f">O que aconteceu<select name="resultado">${Object.entries(OPCOES).map(([v, t]) => `<option value="${v}">${t}</option>`).join('')}</select></label>
          <label class="f">Por quê<input name="motivo" maxlength="200" required autocomplete="off"></label>
          <button type="submit">Anotar</button></form>`;
    },
    ligar: el => {
      const f = el.querySelector('.mem-form');
      f.addEventListener('submit', async ev => {
        ev.preventDefault();
        if (enviando) return;
        const d = { texto: f.elements.texto.value.trim(), resultado: f.elements.resultado.value, motivo: f.elements.motivo.value.trim() };
        if (!d.texto || !d.motivo) return toast('Diga o que foi tentado e por quê.', 'bad');
        const chave = JSON.stringify(d), botao = f.querySelector('button');
        if (envio?.chave !== chave) envio = { chave, id: uuid() };
        enviando = botao.disabled = true;
        try {
          await api('/api/ciclo/memoria', { method: 'POST', body: { client_id: envio.id, ...d } });
          envio = null;
          toast('Anotado', 'ok');
          await Aprender.carrega('memoria');
        } catch (e) { toast(e.message, 'bad', 5000); }     // o que foi digitado continua na tela
        finally { enviando = botao.disabled = false; }
      });
    },
  });
})();
