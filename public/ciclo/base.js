'use strict';
// Tela "Aprendizado": uma página só. Cada módulo do ciclo registra a sua seção com Aprender.secao(...) e nenhum cria tela nova.
const Aprender = (() => {
  const secoes = [];
  // { id, ordem, titulo, sub, admin, html: async () => string | null, ligar(el) }. html que devolve null esconde a seção.
  const secao = s => { secoes.push(s); secoes.sort((a, b) => a.ordem - b.ordem); };
  const visiveis = () => secoes.filter(s => !s.admin || S.admin);
  const casca = () => !visiveis().length ? '<section class="card"><h2>Só para quem administra a loja</h2><p class="muted">O Aprendizado mostra se a ronda está acertando e é acompanhado pelo gerente.</p></section>' : `<div class="apr">${visiveis().map(s => `<section class="card apr-sec" id="apr-${s.id}" aria-labelledby="aprt-${s.id}"><h2 id="aprt-${s.id}">${esc(s.titulo)}</h2>${s.sub ? `<p class="muted small">${esc(s.sub)}</p>` : ''}<div class="apr-corpo"><p class="muted">Carregando…</p></div></section>`).join('')}</div>`;
  async function carrega(id) {
    const s = secoes.find(x => x.id === id), el = document.getElementById('apr-' + id);
    if (!s || !el) return;
    const corpo = el.querySelector('.apr-corpo');
    try {
      const h = await s.html();
      if (!el.isConnected) return;                       // a pessoa já trocou de tela
      el.hidden = h === null;
      corpo.innerHTML = h ?? '';
      if (h !== null && s.ligar) s.ligar(corpo);
    } catch (e) {
      if (!el.isConnected) return;
      // programa novo com servidor de antes do ciclo: um aviso só, em vez de um erro por cartão
      if (e.status === 404 && /rota não encontrada/i.test(e.message)) {
        el.closest('.apr').innerHTML = '<section class="card"><h2>Ainda não disponível nesta loja</h2><p class="muted">O servidor da loja precisa ser atualizado para mostrar o Aprendizado. O resto do programa funciona normalmente.</p></section>';
        return;
      }
      corpo.innerHTML = `<p class="muted">${esc(e.status ? e.message : 'Sem conexão para carregar.')}</p><button class="sm" data-apr-tentar>Tentar de novo</button>`;
      corpo.querySelector('[data-apr-tentar]').addEventListener('click', () => carrega(id));
    }
  }
  const ligar = () => visiveis().forEach(s => carrega(s.id));
  return { secao, casca, ligar, carrega };
})();

// Chaves de ligar e desligar. O que muda a rotina de alguém nasce desligado (padrões em lib/ciclo.js).
Aprender.secao({
  id: 'chaves', ordem: 900, admin: true, titulo: 'O que está ligado', sub: 'Desligar não apaga o que já foi registrado.',
  html: async () => {
    const v = await api('/api/ciclo');
    const nomes = { ...('assistente' in v ? { assistente: ['Mostrar o que fazer primeiro', 'As prioridades aparecem no painel e no Coletor. Desligado, tudo continua funcionando.'] } : {}), diario: ['Registrar as previsões da ronda', 'Anota o que o app esperava e o que se achou.'], alarme: ['Conferir a integridade todo dia', 'Avisa se saldo, aviso ou retirada não fecharem.'],
      vagacega: ['Endereço surpresa na ronda', 'Cerca de um em cada dez endereços é sorteado. O tamanho só muda com a sua aprovação.'], disputa: ['Testar uma regra nova de ronda', 'Só começa quando você abrir um teste.'],
      ensaio: ['Comparar dois descontos', 'O preço continua sendo decisão sua.'], validade: ['Perguntar quando a validade fugir do normal', 'Aparece na entrada de mercadoria.'],
      tempo: ['Montar a ronda pelo tempo disponível', 'Usa o tempo médio da loja, nunca o de uma pessoa.'], pergunta: ['Uma pergunta por dia', 'Aparece no Coletor e pode ser ignorada.'], rede: ['Trocar regras com outras lojas', 'Só pesos de regra, por arquivo, com consentimento.'] };
    return `<div class="apr-chaves">${Object.entries(nomes).map(([k, [t, d]]) => `<label class="apr-chave"><input type="checkbox" data-chave="${k}" ${v[k] ? 'checked' : ''}><span><b>${esc(t)}</b><span class="muted small">${esc(d)}</span></span></label>`).join('')}</div>`;
  },
  ligar: el => el.querySelectorAll('[data-chave]').forEach(i => i.addEventListener('change', async () => {
    i.disabled = true;
    try { await api('/api/ciclo', { method: 'PUT', body: { [i.dataset.chave]: i.checked } }); toast('Salvo', 'ok'); }
    catch (e) { i.checked = !i.checked; toast(e.message, 'bad', 5000); }
    finally { i.disabled = false; }
  })),
});
