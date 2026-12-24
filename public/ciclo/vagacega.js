'use strict';
// V-66 Vaga Cega (SF-035): marca do endereço sorteado no cartão da ronda e a seção do gerente.
const VagaCega = {
  marca: item => (item && item.sorteado ? `<span class="rc vc-marca">${esc('Surpresa: sorteado para conferir onde a gente olha pouco')}</span>` : ''),
};

Aprender.secao({
  id: 'vagacega', ordem: 150, admin: true, titulo: 'Endereço surpresa',
  html: async () => {
    const v = await api('/api/ciclo/vagacega');
    const resultado = v.faltam
      ? `Ainda não dá para dizer: ${v.visitas} ${v.visitas === 1 ? 'endereço surpresa conferido' : 'endereços surpresa conferidos'}. ${v.faltam === 1 ? 'Falta 1' : 'Faltam ' + v.faltam}.`
      : `${v.com_achado} de ${v.visitas} endereços surpresa tinham algo.`;
    return `<p>Parte dos endereços da ronda é sorteada: cerca de um em cada dez, até você aprovar outro tamanho. Assim o app descobre o que acontece onde quase ninguém olha.</p>
      ${v.ligado ? '' : '<p class="muted small vc-nota">Está desligado. Ligue em “O que está ligado”.</p>'}
      <p class="vc-nota">${esc(resultado)}</p>`;
  },
});
