'use strict';
// V-73 Recibo do Salvo (SF-035): página do mês para o dono. Só o que foi registrado; nada de "quanto teria perdido".
(() => {
  // [título, explicação, aparece mesmo zerado]
  const GRUPOS = {
    perda_sem_aviso: ['Perdeu sem aviso', 'Saiu como perda e não havia etiqueta registrada antes.', true],
    perda_aviso: ['Perdeu depois do aviso', 'Tinha etiqueta e mesmo assim saiu como perda.', true],
    venda_aviso: ['Saiu por venda depois do aviso', 'A venda veio depois da etiqueta. Isso não prova que foi a etiqueta que vendeu.', true],
    venda_sem_aviso: ['Saiu por venda sem aviso', 'Vendido sem etiqueta registrada antes.', true],
    venda_vencido: ['Venda registrada depois da validade', 'Confira a data e a prateleira.'],
    avaria: ['Quebrou ou estragou', 'Baixa por avaria. Não entra nas perdas com ou sem aviso.'],
    outra: ['Saiu por outro motivo', 'Furto, doação ou outro.'],
    contagem: ['Faltou na contagem', 'A contagem baixou o saldo e não diz para onde o produto foi.'],
    nao_da: ['Não dá para dizer', 'A história do lote começa numa planilha importada ou está incompleta.', true],
    na_loja: ['Ainda na loja', 'Saldo no fim do período.', true],
  };
  const TIPOS = { IMPORT: 'Veio da planilha', RECEBIMENTO: 'Entrou', CONTAGEM: 'Contagem', AJUSTE: 'Ajuste', BAIXA: 'Saiu', ETIQUETA: 'Etiqueta', TRANSF_SAIDA: 'Mudou de lugar', MISTURA_SAIDA: 'Passou para outra caixa', MISTURA_ENTRADA: 'Recebeu de outra caixa' };
  const PASSO = 30;
  const un = n => `${int(n)} ${n === 1 ? 'unidade' : 'unidades'}`;
  const data = iso => (iso ? String(iso).split('-').reverse().join('/') : '');
  const nomeMes = m => new Date(m + '-15T12:00:00').toLocaleDateString('pt-BR', { month: 'long', year: 'numeric' });
  const valor = x => [x.unidades > x.sem_preco_un ? brl(x.valor) : '', x.sem_preco_un ? `${int(x.sem_preco_un)} sem preço` : ''].filter(Boolean).join(' · ');
  let dados = null;

  function passo(e) {
    let texto = TIPOS[e.tipo] || e.tipo;
    if (e.tipo === 'BAIXA' || e.tipo === 'ETIQUETA') texto += e.motivo ? `: ${e.motivo}` : '';
    else if (e.tipo === 'TRANSF_SAIDA') texto += `: ${e.endereco || 'sem endereço'} para ${e.motivo || 'outro endereço'}`;
    const q = e.tipo === 'ETIQUETA' || e.tipo === 'TRANSF_SAIDA' ? '' : e.qtd ? `${e.qtd > 0 ? '+' : '−'}${int(Math.abs(e.qtd))}` : 'sem mudar o saldo';
    return `<li><b>${data(e.dia)}</b> ${esc(texto)}${q ? ` (${q})` : ''}${e.por ? ` <span class="muted">por ${esc(e.por)}</span>` : ''}</li>`;
  }

  const itens = (g, de) => g.lotes.slice(de, de + PASSO).map(x => {
    const l = dados.lotes[x.i];
    return `<details class="rec-lote" data-i="${x.i}"><summary><span class="rec-nome">${esc(l.nome)}</span><span class="muted small">Lote ${esc(l.lote)} · vence ${data(l.validade)}</span><span class="small">${un(x.unidades)}${valor(x) ? ` · ${valor(x)}` : ''}</span></summary><ol class="rec-trilha"></ol></details>`;
  }).join('') + (g.lotes.length > de + PASSO ? `<button type="button" class="sm noprint" data-mais="${de + PASSO}">Mostrar mais (${int(g.lotes.length - de - PASSO)})</button>` : '');

  function corpo() {
    if (!dados.total.unidades) return '<p class="muted">Nenhum movimento de produto neste mês.</p>';
    const linhas = dados.grupos.filter(g => g.unidades || GRUPOS[g.id][2]).map(g => {
      const [titulo, explica] = GRUPOS[g.id];
      return `<details class="rec-grupo" data-g="${g.id}"><summary><span class="rec-titulo">${titulo}</span><span class="rec-qtd">${un(g.unidades)}</span><span class="rec-valor">${g.unidades ? valor(g) : ''}</span><span class="muted small rec-explica">${explica}</span></summary><div class="rec-lotes">${g.unidades ? '' : '<p class="muted small">Nada neste grupo.</p>'}</div></details>`;
    }).join('');
    return `<p><b>${esc(nomeMes(dados.mes))}${dados.parcial ? ' (até agora)' : ''}:</b> saíram ${un(dados.total.saidas)} e ${dados.total.na_loja === 1 ? 'fica 1 unidade' : `ficam ${un(dados.total.na_loja)}`} na loja.</p>
      <div>${linhas}</div>
      <p class="muted small">“Aviso” aqui é a etiqueta de desconto registrada no app antes da saída. Os valores usam o preço de venda cadastrado no dia, sem desconto.</p>`;
  }

  // busca uma vez por lote e por mês; o mesmo lote em outro grupo aproveita a resposta
  async function mostraTrilha(d) {
    const ol = d.querySelector('.rec-trilha'), l = dados.lotes[d.dataset.i], mes = dados.mes;
    ol.innerHTML = '<li class="muted">Carregando…</li>';
    try {
      l.busca ||= api('/api/ciclo/recibo/trilha?' + new URLSearchParams({ ean: l.ean, lote: l.lote || '', validade: l.validade || '', mes }));
      ol.innerHTML = (await l.busca).trilha.map(passo).join('');
    } catch (e) {
      l.busca = null;
      ol.innerHTML = `<li><span class="muted">${esc(e.status ? e.message : 'Sem conexão para carregar.')}</span> <button type="button" class="sm noprint" data-trilha>Tentar de novo</button></li>`;
    }
  }

  function ligarGrupos(el) {
    // toggle não sobe pela árvore: escuta na descida
    el.addEventListener('toggle', ev => {
      const d = ev.target;
      if (!d.open) return;
      if (d.matches('.rec-grupo')) {
        const g = dados.grupos.find(x => x.id === d.dataset.g), alvo = d.querySelector('.rec-lotes');
        if (g.unidades && !alvo.firstElementChild) alvo.innerHTML = itens(g, 0);
      } else if (d.matches('.rec-lote')) {
        if (!d.querySelector('.rec-trilha').firstElementChild) mostraTrilha(d);
      }
    }, true);
    el.addEventListener('click', ev => {
      const tentar = ev.target.closest('[data-trilha]');
      if (tentar) return mostraTrilha(tentar.closest('.rec-lote'));
      const b = ev.target.closest('[data-mais]');
      if (!b) return;
      const g = dados.grupos.find(x => x.id === b.closest('.rec-grupo').dataset.g);
      b.insertAdjacentHTML('beforebegin', itens(g, +b.dataset.mais));
      b.remove();
    });
  }

  Aprender.secao({
    id: 'recibo', ordem: 300, admin: true, titulo: 'Recibo do mês', sub: 'O que ficou registrado sobre os lotes, com o que se perdeu junto.',
    html: async () => {
      dados = await api('/api/ciclo/recibo');
      const [a, m] = dados.mes_atual.split('-').map(Number);
      const opcoes = Array.from({ length: 13 }, (_, i) => {
        const v = new Date(Date.UTC(a, m - 1 - i, 1)).toISOString().slice(0, 7);
        return `<option value="${v}">${esc(nomeMes(v))}</option>`;
      }).join('');
      return `<div class="rec-barra"><label class="rec-mes noprint">Mês <select>${opcoes}</select></label><button type="button" class="noprint" data-imprimir>${ico('printer')} Imprimir</button></div>
        <div class="rec-corpo" aria-live="polite">${corpo()}</div>`;
    },
    ligar: el => {
      const alvo = el.querySelector('.rec-corpo'), sel = el.querySelector('select'), imprimir = el.querySelector('[data-imprimir]');
      let vez = 0;
      const carrega = async () => {
        const esta = ++vez;
        imprimir.disabled = true;
        alvo.innerHTML = '<p class="muted">Carregando…</p>';
        try {
          const d = await api('/api/ciclo/recibo?mes=' + encodeURIComponent(sel.value));
          if (esta !== vez) return;                       // a pessoa já pediu outro mês
          dados = d;
          alvo.innerHTML = corpo();
          imprimir.disabled = false;
        } catch (e) {
          if (esta !== vez) return;
          alvo.innerHTML = `<p class="muted">${esc(e.status ? e.message : 'Sem conexão para carregar.')}</p><button type="button" class="sm">Tentar de novo</button>`;
          alvo.querySelector('button').addEventListener('click', carrega);
        }
      };
      sel.addEventListener('change', carrega);
      imprimir.addEventListener('click', () => {
        if (window.SFApp) return toast('Para imprimir, abra esta tela no computador da loja.', '', 6000);   // no app, window.print não faz nada
        document.body.classList.add('imprime-recibo');
        addEventListener('afterprint', () => document.body.classList.remove('imprime-recibo'), { once: true });
        window.print();
      });
      ligarGrupos(alvo);
    },
  });
})();
