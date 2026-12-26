// Guarda a casca do app para abrir sem rede. As chamadas /api nunca passam pelo cache.
const VERSAO = 86;
const CACHE = 'validade-v' + VERSAO;
const CASCA = ['/', '/app.css', '/coletor.css', '/common.js', '/tema.js', '/scanner.js', '/mapa.js', '/mapa3d.js', '/geom.js', '/coletor.js', '/assistente.js', '/atualiza.js', '/causa.js', '/causa.css', '/folha.js', '/folha.css', '/auditoria.js', '/ciclo/ciclo.css', '/ciclo/base.js', '/ciclo/diario.js', '/ciclo/vagacega.js', '/ciclo/placar.js', '/ciclo/memoria.js', '/ciclo/disputa.js', '/ciclo/gemeo.js', '/ciclo/alarme.js', '/ciclo/recibo.js', '/ciclo/ensaio.js', '/ciclo/validade.js', '/ciclo/tempo.js', '/ciclo/pergunta.js', '/ciclo/meta.js', '/ciclo/rede.js', '/conferencias.js', '/offline.js', '/vendor/zxing.min.js', '/rma.js', '/tv.js', '/tv.css', '/planograma.js', '/planograma.css', '/tokens.css', '/complementos.css', '/mapa-toque.css', '/lista-nota.js', '/conferencias.css', '/cadastro.js', '/estoque.js', '/dashboard.js', '/manifest.webmanifest', '/icon.svg',
  '/coletor', '/redirect.js', '/briefing.js', '/briefing-semanal.js', '/conferencia.js',
  '/icones/icone-180.png', '/icones/icone-192.png', '/icones/icone-512.png',
  '/icones/icone-maskable-192.png', '/icones/icone-maskable-512.png', '/vendor/fonts/geist-latin-wght-normal.woff2', '/vendor/fonts/roboto-latin-400-normal.woff2', '/vendor/fonts/roboto-latin-500-normal.woff2', '/vendor/fonts/roboto-latin-700-normal.woff2'];

// A geração nova assume quando as abas da antiga são fechadas ou quando a única aba aberta pede (public/atualiza.js).
// Nunca por conta própria: não recarrega uma conferência aberta.
self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(CASCA.map(p => new Request(p, { cache: 'reload' })))));
});
self.addEventListener('message', e => {
  if (e.data !== 'assumir') return;
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true })
    .then(abas => (abas.length > 1 ? e.ports[0]?.postMessage('outras') : self.skipWaiting())));
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => {
    const antiga = /^validade-v(\d+)$/.exec(k);
    return antiga && Number(antiga[1]) < VERSAO;
  }).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});

// Os dados da loja e a fila não passam por aqui. Só casca e HTML comprovadamente estático;
// login, APIs, gravações, outras origens e páginas não listadas ficam com a rede normal.
const NA_CASCA = new Set(CASCA);
const PAGINAS = new Set(['/briefing', '/briefing.html', '/briefing-semanal', '/briefing-semanal.html',
  '/rma', '/rma.html', '/conferencia', '/conferencia.html']);
async function cacheAtual() { return caches.open(CACHE).catch(() => null); }
async function ler(cache, caminho) {
  if (!cache) return undefined;
  return cache.match(caminho).catch(() => undefined);
}
async function guardar(cache, caminho, r) {
  const diretivas = r.headers.get('Cache-Control') || '';
  if (!cache || !r.ok || r.status === 206 || r.redirected || /(?:^|,\s*)(?:private|no-store)\b/i.test(diretivas)) return;
  // Se o armazenamento estiver cheio, uma resposta da rede continua utilizável.
  try { await cache.put(caminho, r.clone()); } catch { /* segue sem cache */ }
}

self.addEventListener('fetch', e => {
  const u = new URL(e.request.url), caminho = u.pathname;
  if (e.request.method !== 'GET' || u.origin !== location.origin || caminho.startsWith('/api')) return;
  const casca = NA_CASCA.has(caminho), pagina = PAGINAS.has(caminho) && e.request.mode === 'navigate';
  if (!casca && !pagina) return;
  e.respondWith((async () => {
    const cache = await cacheAtual();
    if (casca) {
      const r = await ler(cache, caminho);
      if (r) return r;
    }
    let r;
    try { r = await fetch(e.request); }
    catch (erro) {
      if (pagina) {
        const antiga = await ler(cache, caminho) || await ler(cache, '/');
        if (antiga) return antiga;
      }
      throw erro;
    }
    await guardar(cache, caminho, r);
    return r;
  })());
});
