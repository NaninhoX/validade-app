'use strict';
// V-74 Ensaio de Desconto (SF-035): comparar dois descontos. A pessoa escolhe os lotes e os descontos e cola as etiquetas.
(() => {
  const FORA = { corrigido: 'o lote ou a validade foi corrigido', misturado: 'misturou com outra caixa', entrou: 'entrou mais unidade deste lote',
    contagem: 'a contagem achou menos e não diz para onde foi', outra_etiqueta: 'colaram outro desconto', sem_etiqueta: 'a etiqueta não foi registrada' };
  const SIT = { aberto: 'Na prateleira', vendeu: 'Saiu tudo por venda a tempo', sobrou: 'Não saiu tudo por venda a tempo' };
  const data = iso => String(iso).split('-').reverse().join('/');
  const de10 = n => String(n).replace('.', ',');
  const unid = n => `${int(n)} ${n === 1 ? 'unidade' : 'unidades'}`;
  const LEMBRETE = '<p class="muted small">Na oferta, informe a validade do produto ao cliente.</p>';
  const lote = l => `<b>${esc(l.nome)}</b><span class="muted small">Lote ${esc(l.lote)} · vence ${data(l.validade)}</span>`;

  const franqueza = d => `<p>Uma loja tem poucos lotes parecidos, e o resultado pode não sair. Um “par” são dois lotes parecidos, um para cada desconto.
    Mesmo uma diferença grande pede muitos pares: ${d.pares.map(p => `${de10(p.a)} contra ${de10(p.b)} em cada 10 lotes, ${int(p.pares)} pares`).join('; ')}.
    O app só aponta um vencedor com pelo menos ${int(d.minimo)} lotes contados de cada lado.</p>`;

  function frase(e) {
    const v = e.veredito, c = x => `${x.desconto}%: ${int(x.ok)} de ${int(x.n)} lotes`;
    if (v.pode) {
      if (!v.vencedor) return `Não deu para ver diferença entre os dois (${c(e.lados.a)}; ${c(e.lados.b)}). Isso não quer dizer que são iguais.`;
      return `O desconto de ${e.lados[v.vencedor].desconto}% tirou mais lotes a tempo (${c(e.lados.a)}; ${c(e.lados.b)}).`;
    }
    const falta = ['a', 'b'].filter(x => v.faltam[x]).map(x => `${int(v.faltam[x])} no de ${e.lados[x].desconto}%`).join(' e ');
    if (e.encerrado_em && !v.na_hora) return 'Ainda não dá para dizer: o teste foi encerrado antes do prazo.';
    if (!v.na_hora) return `Ainda não dá para dizer. O resultado só sai em ${data(e.prazo)}${falta ? ` e faltam lotes contados: ${falta}` : ''}.`;
    return `Ainda não dá para dizer: faltaram lotes contados (${falta}).`;
  }

  function quadro(e) {
    const linha = x => `<div class="ens-lado"><b>Desconto de ${x.desconto}%</b>
      <span>${int(x.ok)} de ${int(x.n)} lotes saíram por venda a tempo</span>
      <span>${unid(x.vendidas)} vendidas · ${unid(x.sobrou)} sobraram</span>
      <span>Cerca de ${brl(x.reais)} em vendas${x.sem_preco ? ` (${int(x.sem_preco)} sem preço)` : ''}</span>
      <span class="muted small">${int(x.abertos)} sem desfecho · ${int(x.fora)} fora da conta</span></div>`;
    return `<div class="ens-lados">${linha(e.lados.a)}${linha(e.lados.b)}</div>
      <p class="muted small">Só entram os lotes que já têm desfecho. Os reais são estimativa pelo preço cadastrado no começo do teste. Desconto maior rende menos por unidade, e isto não mostra lucro.</p>`;
  }

  const onde = l => l.onde.map(o => esc(o.endereco || 'sem endereço')).join(', ');
  const itens = lista => `<ul class="ens-lista">${lista.map(l => `<li>${lote(l)}<span class="small">${onde(l)} · ${l.desconto}% · ${l.situacao === 'fora' ? 'Fora da conta: ' + FORA[l.motivo] : SIT[l.situacao] || 'Falta colar'}</span></li>`).join('')}</ul>`;

  function andamento(e) {
    const colar = e.lotes.filter(l => l.situacao === 'colar');
    const grupos = ['a', 'b'].map(x => {
      const ls = colar.filter(l => l.lado === x);
      return ls.length ? `<h3>Cole a etiqueta de ${e.lados[x].desconto}% nestes lotes</h3><ul class="ens-lista">${ls.map(l => `<li>${lote(l)}
        ${l.onde.map(o => `<span class="ens-onde"><span>${esc(o.endereco || 'sem endereço')} · ${unid(o.qtd)}</span><button type="button" class="sm" data-colei="${o.lote_id}" data-pct="${l.desconto}">Já colei ${l.desconto}%</button></span>`).join('')}</li>`).join('')}</ul>` : '';
    }).join('');
    return `<p><b>${e.desconto_a}% contra ${e.desconto_b}%</b> · resultado em ${data(e.prazo)}</p>
      ${grupos}${grupos ? '<p class="muted small">Enquanto durar o teste, não troque estas etiquetas, mesmo que o Coletor sugira outro desconto.</p>' : ''}${LEMBRETE}
      <p class="ens-veredito">${esc(frase(e))}</p>${quadro(e)}
      <details class="ens-todos"><summary>Ver os ${int(e.lotes.length)} lotes</summary>${itens(e.lotes)}</details>
      <button type="button" data-encerrar="${esc(e.id)}">Encerrar o teste</button>`;
  }

  const anteriores = lista => (lista.length ? `<h3>Testes encerrados</h3>${lista.map(e => `<details class="ens-todos"><summary>${e.desconto_a}% contra ${e.desconto_b}% · começou em ${data(e.criado_em.slice(0, 10))}</summary>
    <p>${esc(frase(e))}</p>${quadro(e)}${itens(e.lotes)}</details>`).join('')}` : '');

  const formulario = d => `${franqueza(d)}
    <form class="ens-form" novalidate><label>Primeiro desconto (%)<input type="number" name="a" min="1" max="90" step="1" inputmode="numeric" value="20"></label>
      <label>Segundo desconto (%)<input type="number" name="b" min="1" max="90" step="1" inputmode="numeric" value="30"></label>
      <button type="submit">Ver lotes sugeridos</button></form>
    <div class="ens-sugestao" aria-live="polite"></div>`;

  async function ocupado(botao, fn) {
    botao.disabled = true;
    try { await fn(); } catch (e) { toast(e.message, 'bad', 5000); botao.disabled = false; }
  }
  const recarrega = () => Aprender.carrega('ensaio');

  async function sugestao(form, alvo, d) {
    const a = Number(form.elements.a.value), b = Number(form.elements.b.value);
    if (![a, b].every(n => Number.isInteger(n) && n >= 1 && n <= 90) || a === b) return toast('Escolha dois descontos diferentes, de 1 a 90.', 'bad', 5000);
    alvo.innerHTML = '<p class="muted">Carregando…</p>';
    let s;
    try { s = await api('/api/ciclo/ensaio/sugestao'); }
    catch (e) { alvo.innerHTML = `<p class="muted">${esc(e.status ? e.message : 'Sem conexão para carregar.')}</p>`; return; }
    if (!s.pares.length) { alvo.innerHTML = '<p class="muted">Não há dois lotes parecidos, sem etiqueta e em faixa de oferta. Tente outro dia.</p>'; return; }
    const pedido = uuid();
    alvo.innerHTML = `<p><b>${int(s.pares.length)} ${s.pares.length === 1 ? 'par encontrado' : 'pares encontrados'}.</b> ${s.pares.length < d.minimo ? `São menos que ${int(d.minimo)}: este teste vai mostrar os números, mas não vai apontar vencedor.` : ''}</p>
      <ul class="ens-lista">${s.pares.map(p => `<li><label class="ens-par"><input type="checkbox" checked value="${p.lotes.map(l => l.lote_id).join(',')}"><span>${p.lotes.map(l => `<span class="ens-um">${lote(l)}<span class="small">${esc(l.endereco)} · ${unid(l.qtd)}</span></span>`).join('')}</span></label></li>`).join('')}</ul>
      <p class="muted small">Ao começar, o app sorteia qual lote de cada par leva cada desconto. Nenhum preço muda sozinho.</p>${LEMBRETE}
      <button type="button" data-comecar>Começar o teste: ${a}% contra ${b}%</button>`;
    alvo.querySelector('[data-comecar]').addEventListener('click', ev => {
      const pares = [...alvo.querySelectorAll('input:checked')].map(i => i.value.split(',').map(Number));
      if (!pares.length) return toast('Escolha pelo menos um par.', 'bad', 5000);
      if (!confirm(`Começar o teste com ${pares.length} ${pares.length === 1 ? 'par' : 'pares'}: ${a}% contra ${b}%? Depois não dá para mudar.`)) return;
      ocupado(ev.target, async () => {
        await api('/api/ciclo/ensaio/abrir', { method: 'POST', body: { client_id: pedido, desconto_a: a, desconto_b: b, pares } });
        await recarrega();
      });
    });
  }

  let dados = null;
  Aprender.secao({
    id: 'ensaio', ordem: 700, admin: true, titulo: 'Comparar dois descontos', sub: 'Qual desconto tira o produto a tempo. O preço é sempre decisão sua.',
    html: async () => {
      const d = dados = await api('/api/ciclo/ensaio');
      if (!d.ligado) {
        return `<p class="muted">${d.aberto ? `Teste de ${d.aberto.desconto_a}% contra ${d.aberto.desconto_b}% pausado. ` : ''}Para usar, ligue “Comparar dois descontos” em “O que está ligado”, no fim desta página, e abra a tela de novo.</p>`;
      }
      return (d.aberto ? andamento(d.aberto) : formulario(d)) + anteriores(d.anteriores);
    },
    ligar: el => {
      const form = el.querySelector('.ens-form');
      if (form) {
        const alvo = el.querySelector('.ens-sugestao');
        form.addEventListener('submit', ev => { ev.preventDefault(); sugestao(form, alvo, dados); });
        form.addEventListener('input', () => { alvo.innerHTML = ''; });
      }
      el.querySelectorAll('[data-colei]').forEach(b => {
        const client_id = uuid();
        b.addEventListener('click', () => ocupado(b, async () => {
          // o mesmo lançamento de etiqueta que o Coletor faz
          await api('/api/leituras', { method: 'POST', body: { tipo: 'ETIQUETA', lote_id: +b.dataset.colei, desconto: +b.dataset.pct, client_id, operador: S.op } });
          toast('Etiqueta registrada', 'ok');
          await recarrega();
        }));
      });
      el.querySelector('[data-encerrar]')?.addEventListener('click', ev => {
        const cedo = dados.aberto.veredito.na_hora ? '' : ' Antes do prazo não sai resultado.';
        if (!confirm(`Encerrar o teste? Não dá para reabrir.${cedo}`)) return;
        ocupado(ev.target, async () => {
          await api('/api/ciclo/ensaio/encerrar', { method: 'POST', body: { id: ev.target.dataset.encerrar } });
          await recarrega();
        });
      });
    },
  });
})();
