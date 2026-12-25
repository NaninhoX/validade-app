// Aplica tema, densidade e menu guardados antes de a tela aparecer. Fica em arquivo porque a política de segurança recusa script dentro da página.
(() => { try{var d=document.documentElement,t=JSON.parse(localStorage.getItem("tema")||"null"),n=JSON.parse(localStorage.getItem("densidade")||"null"),l=JSON.parse(localStorage.getItem("lateral")||"null");if(t==="claro")d.dataset.theme="light";else if(t==="escuro")d.dataset.theme="dark";if(n==="compacto")d.classList.add("compacto");if(l==="trilho")d.classList.add("trilho")}catch(e){} })();
// Escala do celular (SF-051): a página inteira encolhe por igual, como o zoom do navegador no computador, para caber mais na tela.
// O dedo não encolhe: --toque cresce na mesma medida. Se o aparelho ignorar a escala, a conta dá 1 e tudo fica como antes.
(() => { try {
  const raiz = document.documentElement, meta = document.querySelector('meta[name=viewport]'), base = meta.content, OPCOES = [100, 90, 80];
  const largura = () => Math.min(window.outerWidth || screen.width, screen.width);
  const cabe = () => matchMedia('(pointer: coarse)').matches && Math.min(screen.width, screen.height) <= 520;
  const atual = () => { let v = null; try { v = JSON.parse(localStorage.getItem('escala')); } catch { /* sem armazenamento */ } return OPCOES.includes(v) ? v : 90; };
  let posta = '';
  const mede = () => raiz.style.setProperty('--toque', Math.min(56, Math.max(44, 44 * innerWidth / largura())).toFixed(1) + 'px');
  const aplica = () => {
    if (!cabe()) return;
    const e = atual() / 100, novo = e === 1 ? base : `width=${Math.round(largura() / e)}, initial-scale=${e}, minimum-scale=${e}, viewport-fit=cover`;
    raiz.classList.add('escala');
    if (novo !== posta) { posta = novo; meta.content = novo; }
    mede();
  };
  aplica(); document.addEventListener('DOMContentLoaded', mede); addEventListener('resize', aplica);
  window.Escala = { cabe, atual, escolhe: v => { try { localStorage.setItem('escala', JSON.stringify(v)); } catch { /* vale só agora */ } aplica(); } };
} catch { /* sem escala, a tela abre no tamanho normal */ } })();
