'use strict';
// V-65 Diário de Previsões (SF-035): pede a ronda registrando a previsão e mostra, ao administrador, o que se achou.
const Diario = (() => {
  // Devolve o mesmo formato de GET /api/ronda (com ronda_id quando foi registrada).
  async function iniciar({ n, setores = [] } = {}) {
    // o mesmo código até dar certo: resposta perdida no caminho não vira uma segunda ronda
    const chave = JSON.stringify([(typeof S !== 'undefined' && S.op) || '', new Date().toLocaleDateString('en-CA'), n, setores]);
    let pedido = lsGet('diarioPedido', null);
    if (pedido?.chave !== chave) { pedido = { chave, id: uuid() }; lsSet('diarioPedido', pedido); }
    try {
      const r = await api('/api/ciclo/diario/iniciar', { method: 'POST', body: { client_id: pedido.id, n, setores }, tentativas: 2 });
      lsSet('diarioPedido', null);
      return r;
    } catch (e) {
      // servidor sem a rota (versão antiga) ou com defeito: a ronda sai do jeito de antes. Sem rede, o erro segue para a tela.
      if (e.rede || !(e.status === 404 || e.status === 405 || e.status >= 500)) throw e;
      return api('/api/ronda?n=' + encodeURIComponent(n) + (setores.length ? '&setores=' + encodeURIComponent(setores.join(',')).replace(/%2C/g, ',') : ''));
    }
  }

  const plural = (q, um, varios) => `${q} ${q === 1 ? um : varios}`;
  const frase = p => (p.pronto ? 'As rondas já bastam para o app começar a aprender.'
    : `${p.falta === 1 ? 'Falta' : 'Faltam'} ${plural(p.falta, 'semana', 'semanas')} com 4 rondas para o app começar a aprender.`);

  const linha = r => `<li>
    <b>${esc(brData(r.dia))}</b>${r.fechado ? '' : ' <span class="muted small">ainda pode mudar</span>'}
    <span>${esc(r.visitados)} de ${esc(plural(r.enderecos, 'endereço conferido', 'endereços conferidos'))}</span>
    <span class="muted small">${r.registrados ? `${esc(r.com_achado)} com algo diferente · ${esc(r.com_sabido)} com algo que o app já mostrava` : 'Nada registrado nos endereços.'}</span>
  </li>`;

  Aprender.secao({
    id: 'diario', ordem: 100, admin: true, titulo: 'O que o app previu e o que se achou',
    sub: 'Antes da ronda o app anota os endereços. Depois compara com o que foi registrado. Vale para a loja, não para uma pessoa.',
    html: async () => {
      const r = await api('/api/ciclo/diario');
      return `${r.ligado ? '' : '<p class="diario-aviso">O registro das previsões está desligado.</p>'}
        <p class="diario-frase">${esc(frase(r.portao))}</p>
        <p class="muted small">Uma ronda conta quando pelo menos metade dos endereços é conferida.</p>
        ${r.rondas.length ? `<ul class="diario-lista">${r.rondas.map(linha).join('')}</ul>`
    : '<p class="muted">Nenhuma ronda registrada ainda. Gere a ronda do dia no Coletor.</p>'}`;
    },
  });

  return { iniciar };
})();
