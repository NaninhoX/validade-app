'use strict';
// V-70 Ciclo que se Mede (SF-035): mostra se as mudanças testadas deram certo, a conta e o que se propõe mudar.
(() => {
  let escolhido = '', envio = null, enviando = false;     // mesmo pedido repetido leva o mesmo código, para não duplicar
  const br = dia => dia.split('-').reverse().join('/');
  const nomeTri = t => `${t.slice(-1)}º trimestre de ${t.slice(0, 4)}`;
  const anteriores = atual => {
    let ano = +atual.slice(0, 4), t = +atual.slice(-1);
    return Array.from({ length: 4 }, () => { const x = `${ano}-T${t}`; if (--t < 1) { t = 4; ano--; } return x; });
  };
  const lado = x => `${x.achados} de ${x.visitas} visitas`;
  const SITUACAO = {
    boa: () => 'continuou boa', piorou: () => 'piorou depois', revertida: () => 'foi desfeita',
    aguardando: a => `ainda não dá para dizer: esperar até ${br(a.ate)}`,
    sem_base: a => `ainda não dá para dizer: ${a.faltam.antes || a.faltam.depois
      ? `faltam ${a.faltam.antes} visitas com a regra de antes e ${a.faltam.depois} com a nova`
      : `faltam ${a.faltam_rondas.antes} rondas com a regra de antes e ${a.faltam_rondas.depois} com a nova`}`,
  };

  const origem = o => `<li><p class="meta-nome">${esc(o.nome)}</p>
    <dl class="meta-numeros">${[['Testadas', o.propostas], ['Em teste', o.abertas], ['Passaram', o.vencidas], ['Aprovadas', o.aprovadas], ['Boas após 30 dias', o.ainda_boas], ['Desfeitas', o.revertidas]]
    .map(([t, n]) => `<div><dt>${esc(t)}</dt><dd>${esc(n)}</dd></div>`).join('')}</dl>
    ${o.sem_dizer ? `<p class="muted small">${esc(o.sem_dizer)} aprovada(s): ainda não dá para dizer se continua boa.</p>` : ''}
    ${o.poucos_casos ? `<p class="muted small">Poucos casos: ${esc(o.acumulado.casos)} até aqui. Faltam ${esc(o.faltam)}.</p>` : ''}</li>`;

  const linhas = l => `<ul class="meta-conta">${l.map(x => `<li>${esc(x)}</li>`).join('')}</ul>`;

  function proposta(r) {
    const p = r.pendente;
    if (p) {
      return `<div class="meta-proposta" data-meta-id="${esc(p.id)}"><b>Proposta esperando a sua resposta</b>
        <p class="muted small">Feita em ${esc(br(p.dia))} por ${esc(p.por)}, sobre o ${esc(nomeTri(p.trimestre))}.</p>${linhas(p.conta)}
        <div class="meta-botoes"><button type="button" class="primary" data-meta-decidir="sim">Aprovar</button><button type="button" data-meta-decidir="nao">Recusar</button></div></div>`;
    }
    const muda = r.ordem.muda || r.vaga.proposta !== r.vaga.atual;
    return `<h3>A conta</h3>${linhas([...r.ordem.conta, r.vaga.conta])}
      ${muda ? '<p class="muted small">Nada muda sem a sua aprovação.</p><div class="meta-botoes"><button type="button" data-meta-propor>Criar proposta</button></div>'
    : '<p class="muted small">Não há mudança para propor agora.</p>'}`;
  }

  Aprender.secao({
    id: 'meta', ordem: 800, admin: true, titulo: 'O próprio ciclo está funcionando?',
    sub: 'De onde vieram as mudanças testadas na ronda e quantas continuaram boas.',
    html: async () => {
      const r = await api('/api/ciclo/meta' + (escolhido ? '?trimestre=' + encodeURIComponent(escolhido) : ''));
      const nenhuma = r.origens.every(o => !o.propostas);
      return `<label class="meta-periodo"><span class="muted small">Período</span>
          <select data-meta-tri>${anteriores(r.atual).map(t => `<option value="${t}"${t === r.trimestre ? ' selected' : ''}>${esc(nomeTri(t))}</option>`).join('')}</select></label>
        ${nenhuma ? '<p class="muted">Nenhuma mudança de regra foi testada neste período.</p>' : `<ul class="meta-origens">${r.origens.map(origem).join('')}</ul>`}
        ${r.acompanhadas.length ? `<h3>Aprovadas neste período</h3><ul class="meta-conta">${r.acompanhadas.map(a => `<li>${esc(a.frase)} <b>${esc(SITUACAO[a.situacao](a))}</b>.${a.antes && a.antes.visitas + a.depois.visitas ? ` <span class="muted small">Antes: achou algo em ${esc(lado(a.antes))}. Depois: ${esc(lado(a.depois))}.</span>` : ''}</li>`).join('')}</ul>` : ''}
        <p class="muted small">Hoje: procurar ideias em ${esc(r.ordem.atual.map(k => r.origens.find(o => o.origem === k).nome).join(', '))}. Endereço surpresa: ${Math.round(r.vaga.atual * 100)}% da ronda.</p>
        ${proposta(r)}
        ${r.revisoes.length ? `<details class="meta-antigas"><summary>Propostas respondidas</summary><ul class="meta-conta">${r.revisoes.map(v => `<li>${esc(br(v.dia))}: ${v.decisao === 'aprovada' ? 'aprovada' : 'recusada'} por ${esc(v.decidida_por)}.</li>`).join('')}</ul></details>` : ''}`;
    },
    ligar: el => {
      el.querySelector('[data-meta-tri]').addEventListener('change', ev => { escolhido = ev.target.value; Aprender.carrega('meta'); });
      const enviar = async (caminho, body, aviso) => {
        if (enviando) return;
        enviando = true;
        el.querySelectorAll('button').forEach(b => { b.disabled = true; });
        try {
          await api(caminho, { method: 'POST', body });
          envio = null;
          toast(aviso, 'ok');
        } catch (e) {
          toast(e.message, 'bad', 5000);
          if (e.status !== 409) return;                                   // sem conexão: o mesmo código vai de novo
          envio = null;
        } finally {
          enviando = false;
          el.querySelectorAll('button').forEach(b => { b.disabled = false; });
        }
        await Aprender.carrega('meta');
      };
      el.querySelector('[data-meta-propor]')?.addEventListener('click', () => {
        const trimestre = el.querySelector('[data-meta-tri]').value;
        if (envio?.trimestre !== trimestre) envio = { trimestre, client_id: uuid() };
        enviar('/api/ciclo/meta/propor', envio, 'Proposta criada');
      });
      // o código é o da proposta que está na tela; se outra pessoa já respondeu, o servidor recusa e a tela recarrega
      el.querySelectorAll('[data-meta-decidir]').forEach(botao => botao.addEventListener('click', () => {
        const aprovar = botao.dataset.metaDecidir === 'sim';
        enviar('/api/ciclo/meta/decidir', { id: el.querySelector('[data-meta-id]').dataset.metaId, aprovar }, aprovar ? 'Aprovada' : 'Recusada');
      }));
    },
  });
})();
