'use strict';
// Conferências: lista de sessões, tela de bipagem em rajada (#/conferencia/ID) e resumo automático da ronda do dia.
// As leituras vão para uma fila local (como a do coletor): aparecem na hora, seguem para o servidor em ordem e o reenvio
// nunca soma duas vezes (cada leitura leva um client_id).
const Conferencias = (() => {
  const TIPOS = {
    RECEBIMENTO: { nome: 'Recebimento', desc: 'Bipe o que chegou e some as quantidades. Só registra: não altera o estoque.' },
    VALIDADE: { nome: 'Validade', desc: 'Confira lote e validade do que está na prateleira. Só corrige o estoque: a quantidade bipada vira a do lote (não soma).' },
    CONTAGEM: { nome: 'Contagem', desc: 'Bipe e conte, com endereço opcional. Só registra: não altera o estoque.' },
    RONDA: { nome: 'Ronda do dia', desc: '' },
  };
  const nomeTipo = t => (TIPOS[t] || {}).nome || t;
  const hora = ts => (ts ? new Date(ts).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' }) : '—');
  const dataBr = ts => (ts ? new Date(ts).toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit', year: 'numeric' }) : '');
  const durTxt = m => (m >= 60 ? `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, '0')} min` : `${m} min`);
  const op = () => (typeof S !== 'undefined' && S.op) || 'LOCAL';
  const pl = (n, s, p) => `${int(n)} ${n === 1 ? s : p}`;

  // ---------- fila de operações (guardada no aparelho) ----------
  const fila = () => lsGet('confFila', []);
  const salvaFila = l => {
    try { localStorage.setItem('confFila', JSON.stringify(l)); }
    catch (erro) { toast('Não foi possível salvar a fila. Confira o armazenamento do aparelho.', 'bad', 7000); throw erro; }
    if (typeof Fila !== 'undefined') Fila.atualiza();
  };
  const autor = o => o.autorFila || o.body?.operador;
  const minha = o => typeof S !== 'undefined' && S.identificado && S.op && (!S.login || autor(o) === S.op);
  // Com login, o que outra pessoa ainda não enviou não se apaga nem se altera por aqui.
  const alheia = (o, quem = typeof S !== 'undefined' && S.op) => typeof S !== 'undefined' && !!S.login && !!autor(o) && autor(o) !== quem;
  const donos = (ops, quem) => [...new Set(ops.filter(o => alheia(o, quem)).map(o => nomeCurto(autor(o))))].join(' e ');
  function confirmaEnvio(o) {
    // Nunca remova pela posição de uma resposta que pode vir de outra aba.
    const atual = fila();
    const i = atual.findIndex(x => o.filaId ? x.filaId === o.filaId : JSON.stringify(x) === JSON.stringify(o));
    if (i >= 0) { atual.splice(i, 1); salvaFila(atual); }
  }
  const empilha = o => {
    const l = fila();
    l.push({ ...o, filaId: uuid(), autorFila: autor(o) || op() });
    salvaFila(l);
  };
  const estadoTxt = c => (c.aberta ? 'Aberta' : c.tipo === 'RONDA' ? 'Fechada' : c.processada ? 'Processada' : 'Finalizada');
  const estadoCor = c => (c.aberta ? '--c:var(--good);--ct:var(--good-ink)' : c.tipo === 'RONDA' || c.processada ? '--c:var(--brand);--ct:var(--brand-mark)' : '--c:var(--warn);--ct:var(--warn-ink)');
  let drenando = false, ativo = null;      // ativo: estado da tela de bipagem aberta
  let cameraAberta = false;                 // com a câmera contínua aberta o nome de produto novo só é pedido depois
  const ehLocal = id => String(id).startsWith('L');
  const mapaIds = () => lsGet('confMapa', {});
  const idServidor = id => (ehLocal(id) ? mapaIds()[id] || null : id);
  // A conferência criada sem rede (L...) ganha número ao subir. O que ficou guardado com o código antigo continua sendo dela.
  const mesmaConf = (a, b) => String(idServidor(a) || a) === String(idServidor(b) || b);
  const temPend = id => fila().some(o => mesmaConf(o.conf, id));
  const nomeDe = ean => (ativo && ativo.nomes[ean]) || (Catalogo.get(ean) || {}).nome || null;
  // leituras de produto sem cadastro e leituras recusadas ficam guardadas à parte: nunca travam as leituras seguintes nem se perdem
  const pendCad = () => lsGet('confPendCad', []);
  const salvaPendCad = l => localStorage.setItem('confPendCad', JSON.stringify(l));
  const recusadas = () => lsGet('confRecusadas', []);
  const salvaRecusadas = l => localStorage.setItem('confRecusadas', JSON.stringify(l));
  const cidDe = o => decodeURIComponent(String(o.url).split('/').pop());
  const naLinha = (x, o) => mesmaConf(x.conf, o.conf) && !!x.body && x.body.client_id === cidDe(o);
  // a correção (PUT) que espera resposta, só a de quem está mexendo: a de outra pessoa nunca entra
  const correcaoDe = (l, o) => l.findIndex(x => x.metodo === 'PUT' && naLinha(x, o) && !alheia(x, autor(o)));
  // com a remoção da linha na fila não se pergunta mais; a correção só sai do aparelho quando o servidor aceitar a remoção
  const cancelada = p => p.metodo === 'PUT' && fila().some(o => o.metodo === 'DELETE' && naLinha(p, o) && !alheia(p, autor(o)));
  const pendDe = id => pendCad().filter(o => mesmaConf(o.conf, id) && !cancelada(o));
  const recusadasDe = id => recusadas().filter(x => mesmaConf(x.o.conf, id));
  const pendSemCad = id => pendDe(id).filter(o => !o.decisao);          // produto sem cadastro
  const pendDecide = id => pendDe(id).filter(o => o.decisao);             // lote que não bate com o do app: espera a decisão

  // guarda a conferência aberta no aparelho (rascunho e índice): é o que deixa abrir, bipar e finalizar sem internet
  function salvaCache() {
    const a = ativo; if (!a) return;
    lsSet('confCache:' + a.id, { c: a.c, rows: a.rows, nomes: a.nomes });
    const itens = a.rows.reduce((s, r) => s + r.qtd, 0);
    const ix = lsGet('confIndex', []).filter(x => String(x.id) !== String(a.id));
    ix.unshift({ id: a.id, tipo: a.c.tipo, operador: a.c.operador, nota: a.c.nota, aberta_em: a.c.aberta_em, fechada_em: a.c.fechada_em || null, itens, eans: new Set(a.rows.map(r => r.ean)).size, linhas: a.rows.length,
      minutos: a.c.fechada_em ? Math.max(0, Math.round((Date.parse(a.c.fechada_em) - Date.parse(a.c.aberta_em)) / 60000)) : 0, aberta: !a.c.fechada_em, processada: !!a.c.processada });
    lsSet('confIndex', ix.slice(0, 40));
  }

  // Outra edição de uma linha cuja correção espera a resposta. Devolve true (a edição ficou guardada na correção),
  // false (segue para o servidor) ou 'trocada' (a fila mudou: ler de novo).
  function juntaNaCorrecao(o, l, i) {
    const p = l[i];
    if (o.body.edicao_id && o.body.edicao_id === p.body.edicao_id) {       // é ela mesma: já está guardada, ou é a resposta dela a caminho
      if (!o.body.modo) return true;
      l.splice(i, 1); salvaPendCad(l); return false;
    }
    // só vale o que a pessoa mudou no que estava vendo; o resto continua como na correção que espera
    const antes = o.antes || p.body, muda = k => o.body[k] !== undefined && String(o.body[k] || '') !== String(antes[k] || '');
    const qtd = muda('qtd') ? o.body.qtd : p.body.qtd, campos = ['lote', 'validade', 'endereco'].filter(muda);
    if (!campos.length) {                                                  // só a quantidade: a pergunta continua valendo
      if (p.decisao.total !== undefined) p.decisao.total += qtd - p.body.qtd;
      p.body.qtd = qtd; salvaPendCad(l); return true;
    }
    // lote, validade ou endereço novo: a decisão antiga não vale mais, e o servidor pergunta de novo
    const { modo, lote_id, ...body } = p.body;
    Object.assign(body, { qtd, edicao_id: o.body.edicao_id, qtd_vista: p.body.qtd_vista ?? o.body.qtd_vista, operador: o.body.operador });
    for (const k of campos) body[k] = o.body[k];
    const f = fila(), j = f.findIndex(x => x.filaId === o.filaId);
    f[j] = { ...o, body, antes: undefined }; salvaFila(f);                 // primeiro grava o destino, depois tira da origem
    l.splice(i, 1); salvaPendCad(l);
    return 'trocada';
  }

  // Edição de linha: entra na fila e, se há correção esperando, junta já (a pergunta pode ser respondida antes de a fila andar).
  function corrige(o) {
    empilha(o);
    const f = fila(), novo = f.at(-1);
    if (o.metodo !== 'PUT' || correcaoDe(pendCad(), novo) < 0 || f.slice(0, -1).some(x => x.metodo !== 'POST' && mesmaConf(x.conf, o.conf) && cidDe(x) === cidDe(o))) return;
    try { if (aplicaNaPend(novo) === true) confirmaEnvio(novo); }
    catch { toast('Não foi possível juntar a correção agora. Ela continua guardada neste aparelho.', 'bad', 6000); }
  }

  // editar ou remover uma leitura que ainda espera cadastro acontece na própria lista de espera (o servidor ainda não a conhece)
  function aplicaNaPend(o) {
    if (o.metodo === 'POST') return false;
    const l = pendCad(), meu = correcaoDe(l, o);
    if (meu >= 0) return o.metodo === 'PUT' && juntaNaCorrecao(o, l, meu);
    const i = l.findIndex(x => x.metodo === 'POST' && naLinha(x, o));
    if (i < 0) return false;
    // todas as leituras em espera da mesma linha (mesmo EAN/lote/validade/endereço) valem juntas
    const b0 = l[i].body, mesma = x => x.metodo === 'POST' && mesmaConf(x.conf, o.conf) && x.body && ['ean', 'lote', 'validade', 'endereco'].every(k => (x.body[k] || '') === (b0[k] || ''));
    const de = donos(l.filter(mesma), autor(o));
    if (de) { toast(`A linha não foi alterada: há leitura de ${de} em espera.`, 'bad', 7000); return true; }
    if (o.metodo === 'DELETE') { for (let j = l.length - 1; j >= 0; j--) if (mesma(l[j])) l.splice(j, 1); }
    else {
      for (const k of ['qtd', 'lote', 'validade', 'endereco']) if (o.body && o.body[k] !== undefined) l[i].body[k] = o.body[k];
      for (let j = l.length - 1; j > i; j--) if (mesma(l[j])) l.splice(j, 1);    // a quantidade editada já é o total da linha
    }
    salvaPendCad(l);
    return true;
  }

  // ---------- versão da linha ----------
  // Cada correção leva a versão da linha que a pessoa via; se a linha mudou em outro aparelho, o servidor recusa em vez de desfazer.
  // O que este aparelho mesmo mandou não conta como mudança: a resposta traz a versão nova e ela passa para o que vem atrás na fila.
  const numV = v => (/^\d+\./.test(v || '') ? parseInt(v, 10) : -1);
  const emSeguida = (tinha, nova) => numV(nova) === (tinha ? numV(tinha) + 1 : 0);       // sem versão: linha criada aqui, que acabou de nascer lá
  function levaVersao(o, r) {
    const nova = r.versao || r.item?.versao, cid = o.metodo === 'POST' ? r.linha || r.item?.client_id : /\/itens\//.test(o.url) ? cidDe(o) : null;
    if (!nova || !cid) return;
    const l = fila(); let mudou = false;
    for (const x of l) {
      if (x.filaId === o.filaId || !/\/itens\/./.test(x.url) || !mesmaConf(x.conf, o.conf) || cidDe(x) !== cid || alheia(x, autor(o)) || x.body?.modo) continue;
      if (!emSeguida(x.body ? x.body.versao_vista : x.versao, nova)) continue;
      if (x.body) x.body.versao_vista = nova; else x.versao = nova;
      mudou = true;
    }
    if (mudou) salvaFila(l);
    const linha = ativo && mesmaConf(ativo.id, o.conf) && ativo.rows.find(x => x.cid === cid);
    if (linha && emSeguida(linha.versao, nova)) linha.versao = nova;
  }
  // Correção de linha vai por PATCH. Servidor anterior não conhece e recusa inteiro; por PUT ele aceitaria, dobrando o estoque na troca de lote
  // e apagando leituras no reenvio.
  const corrigeLinha = o => o.metodo === 'PUT' && /\/itens\//.test(o.url);
  const SERVIDOR_ANTIGO = 'O servidor da loja está numa versão anterior e ainda não corrige linhas com segurança. Nada foi alterado e a correção continua guardada aqui. Depois que o servidor for atualizado, toque em tentar de novo. Com pressa, remova a linha e leia o produto outra vez';

  // leituras desta conferência que o servidor ainda não aceitou
  const esperando = id => [...pendDe(id), ...recusadasDe(id).map(x => x.o)].map(o => o.body?.client_id).filter(Boolean);
  // o fechamento feito sem rede não valeu: a conferência volta a aparecer aberta neste aparelho
  function reabre(id) {
    const ids = new Set([String(id), String(idServidor(id) || id)]), abre = c => { c.aberta = true; c.fechada_em = null; };
    if (ativo && mesmaConf(ativo.id, id)) abre(ativo.c);
    for (const k of ids) { const r = lsGet('confCache:' + k, null); if (r) { abre(r.c); lsSet('confCache:' + k, r); } }
    const ix = lsGet('confIndex', []); for (const c of ix) if (ids.has(String(c.id))) abre(c);
    lsSet('confIndex', ix);
  }

  // subiu: segue pela conferência do servidor. Com a câmera aberta espera, porque trocar de tela a fecharia no meio de uma leitura
  function segueNoServidor() {
    if (cameraAberta || !ativo || !ehLocal(ativo.id) || !idServidor(ativo.id) || temPend(ativo.id)) return false;
    location.hash = '#/conferencia/' + idServidor(ativo.id);
    return true;
  }

  async function drena() {
    if (typeof S !== 'undefined' && S.confirmando) return;
    if (typeof S === 'undefined' || !S.identificado || !S.op || !navigator.onLine) return;
    if (navigator.locks) return navigator.locks.request('stockflow-conf', { ifAvailable: true }, lock => lock && enviaFila());
    return enviaFila();
  }
  async function enviaFila() {
    if (drenando) return;
    drenando = true;
    try {
      for (;;) {
        const f = fila();
        if (!f.length) break;
        // Uma pessoa não pode fechar uma conferência que ainda tem leituras de outra conta na frente.
        const o = f.find((x, i) => minha(x) && !f.slice(0, i).some(y => mesmaConf(y.conf, x.conf)));
        if (!o) break;
        const junta = aplicaNaPend(o);
        if (junta) { if (junta === true) confirmaEnvio(o); continue; }
        if (String(o.url).endsWith('/fechar') && esperando(o.conf).some(cid => !(o.cientes || []).includes(cid))) {
          reabre(o.conf); confirmaEnvio(o);
          toast('A conferência continua aberta: há leitura esperando cadastro, decisão ou revisão. Resolva e feche de novo.', 'bad', 7000);
          continue;
        }
        let url = o.url;
        if (ehLocal(o.conf) && !o.criar) {
          const sid = mapaIds()[o.conf];
          if (!sid) {
            const l = recusadas();
            l.push({ o, motivo: 'Criação da conferência ainda não confirmada. Revise antes de reenviar.', em: agoraLoja() });
            localStorage.setItem('confRecusadas', JSON.stringify(l));
            confirmaEnvio(o); continue;
          }
          url = url.replace('/conferencias/' + o.conf, '/conferencias/' + sid);
        }
        try {
          if (o.metodo === 'DELETE' && o.versao) url += '?versao_vista=' + encodeURIComponent(o.versao);
          const r = await api(url, { method: corrigeLinha(o) ? 'PATCH' : o.metodo, body: o.body, tentativas: 0, operadorFila: autor(o), semRedirect: true });
          Fila.sessao?.(false);
          try { levaVersao(o, r || {}); } catch { /* sem espaço: a próxima correção só pede para conferir a linha */ }
          if (o.criar) { const m = mapaIds(); m[o.conf] = r.id; localStorage.setItem('confMapa', JSON.stringify(m)); }
          if (o.metodo === 'DELETE') { const l = pendCad(), resto = l.filter(p => !(p.metodo === 'PUT' && naLinha(p, o) && !alheia(p, autor(o)))); if (resto.length < l.length) salvaPendCad(resto); }
          confirmaEnvio(o);
          if (ativo && mesmaConf(ativo.id, o.conf)) {
            if (r.nome && o.body && o.body.ean) { ativo.nomes[o.body.ean] = r.nome; ativo.rows.filter(x => x.ean === o.body.ean).forEach(x => { x.nome = r.nome; }); }
            if (r.item && o.metodo === 'POST' && ativo.ultimo) ativo.ultimo.total = r.item.qtd;
            if (r.estoque && o.metodo === 'POST' && r.item && r.item.qtd === o.body.qtd) {            // primeira leitura da linha: mostra o que mudou no estoque
              if (r.estoque.acao === 'ajustado') toast(`Estoque ajustado: o app tinha ${r.estoque.antes} un., agora ${r.estoque.depois}`, '', 4500);
              else if (r.estoque.acao === 'corrigido') toast(`Lote corrigido (era ${r.estoque.de.lote}, ${brData(r.estoque.de.validade)})`, 'ok', 4500);
            }
            if (r.avisos && r.avisos.length) toast(r.avisos.join(' · '), '', 5000);
          }
        } catch (e) {
          if (e.status === 401) Fila.sessao?.(true);                                  // sessão vencida: avisa; a fila espera o novo login
          if (Fila.adiavel(e) && !(e.dados && e.dados.sem_permissao)) break;           // sem permissão é definitivo: não pode travar a fila
          if (e.status === 422 && o.metodo === 'POST' && o.body && !o.body.nome) {   // EAN novo: sai da fila (não trava as seguintes) e espera o cadastro
            const l = pendCad(); l.push(o); salvaPendCad(l);
          } else if (e.status === 409 && e.dados && e.dados.pergunta && o.metodo === 'POST') {   // Validade: o lote não bate com o do app, espera a decisão
            const l = pendCad(); l.push({ ...o, decisao: e.dados }); salvaPendCad(l);
          } else if (e.status === 409 && e.dados && e.dados.pergunta && o.ean) {   // corrigiu o lote de uma linha: mesma pergunta, a linha fica como estava até a resposta
            const l = pendCad(); l.push({ ...o, body: { ...o.body, ean: o.ean, client_id: decodeURIComponent(o.url.split('/').pop()) }, decisao: e.dados }); salvaPendCad(l);
            if (ativo && mesmaConf(ativo.id, o.conf)) setTimeout(decidePendentes, 0);
          } else {
            const motivo = e.status === 404 && corrigeLinha(o) && /rota não encontrada/i.test(e.message) ? SERVIDOR_ANTIGO : e.message;
            const l = recusadas(); l.push({ o, motivo, em: agoraLoja() }); salvaRecusadas(l);
            toast(motivo, 'bad', 6000);
            if (ativo && mesmaConf(ativo.id, o.conf)) ativo.sujo = true;           // só leitura recusada suja a lista (ir para a espera não é recusa)
          }
          confirmaEnvio(o);
        }
        if (ativo) desenha();
      }
    } catch {
      toast('Sincronização interrompida. Verifique o espaço no aparelho antes de tentar de novo.', 'bad', 6000);
    } finally {
      drenando = false;
      if (ativo) {
        desenha();
        if (segueNoServidor()) return;
        if (!temPend(ativo.id) && !ehLocal(ativo.id)) recarrega();
      }
    }
  }

  const avisaAlheias = ops => { const de = donos(ops); if (de) toast(`Há leitura de ${de} em espera. Só essa pessoa pode resolver.`, 'bad', 7000); };
  // cadastrar na hora os produtos novos lidos nesta conferência (ou ligar ao produto certo) e mandar as leituras de novo
  async function cadastraPendentes() {
    const a = ativo;
    if (!a) return;
    avisaAlheias(pendDe(a.id));
    for (const ean of [...new Set(pendSemCad(a.id).filter(o => !alheia(o)).map(o => o.body.ean))]) {
      const r = await CadProduto.abre({ ean });
      if (!r) continue;
      try {
        let ean2 = ean;
        if (r.tipo === 'mesmo') await api('/api/produtos/codigo-novo', { method: 'POST', operadorFila: op(), body: { de: ean, para: r.para, alias: true } });
        else if (r.tipo === 'erro') ean2 = r.para;
        const resto = [];
        for (const o of pendCad()) {
          if (!mesmaConf(o.conf, a.id) || o.body.ean !== ean || o.decisao || alheia(o)) { resto.push(o); continue; }
          if (r.tipo === 'novo') Object.assign(o.body, { nome: r.nome, marca: r.marca, categoria: r.categoria, preco: r.preco });
          o.body.ean = ean2; empilha(o);
        }
        salvaPendCad(resto);
        const nome = r.nome || null;
        a.rows.filter(x => x.ean === ean).forEach(x => { x.ean = ean2; if (nome) x.nome = nome; });
        if (nome) a.nomes[ean2] = nome;
        if (a.ultimo && [ean, ean2].includes(a.ultimo.ean)) mostraProduto(ean2, nome || nomeDe(ean2), a.ultimo.total);      // o quadro do último lido já com o nome
      } catch (e) { toast(e.message, 'bad', 6000); }
    }
    await drena();
    await decidePendentes();
    if (ativo === a) { desenha(); if (!pendDe(a.id).length && !recusadasDe(a.id).length) recarrega(); }
  }
  // Validade: decide, uma vez por lote, se o que foi bipado é o mesmo lote com dado corrigido ou um lote novo
  async function decidePendentes() {
    const a = ativo;
    if (!a) return;
    const chave = o => [o.body.ean, o.body.lote || '', o.body.validade || '', o.body.endereco || '', o.metodo === 'PUT' ? o.body.client_id : ''].join('|');
    const minhas = () => pendDecide(a.id).filter(o => !alheia(o)), adiadas = new Set(), sessao = () => JSON.stringify([S.op, S.loja, S.identificado]), de = sessao();
    for (;;) {
      const primeira = minhas().find(o => !adiadas.has(chave(o)));
      if (!primeira) break;
      const k = chave(primeira), vista = JSON.stringify(minhas().filter(o => chave(o) === k));
      const total = minhas().filter(o => chave(o) === k).reduce((s, o) => s + (o.metodo === 'PUT' ? o.decisao.total ?? o.body.qtd : o.body.qtd || 1), 0);
      const r = await CadProduto.decide({ nome: nomeDe(primeira.body.ean), dados: { ...primeira.decisao, total, correcao: primeira.metodo === 'PUT' } });
      if (ativo !== a || sessao() !== de) return;                          // outra pessoa, outra loja ou outra tela: a resposta não vale para o que está aberto
      if (!r) { adiadas.add(k); continue; }
      // outra aba mudou ou resolveu a correção com a pergunta aberta: só vale o que a pessoa leu na pergunta
      if (JSON.stringify(minhas().filter(o => chave(o) === k)) !== vista) { toast('Esta correção mudou em outra aba. Confira de novo antes de responder.', 'bad', 6000); continue; }
      const resto = [];
      for (const o of pendCad()) {
        if (!(mesmaConf(o.conf, a.id) && o.decisao && chave(o) === k && !alheia(o) && !cancelada(o))) { resto.push(o); continue; }
        const { decisao, ...op } = o;
        op.body = { ...op.body, modo: r.modo, lote_id: r.lote_id }; empilha(op);
      }
      salvaPendCad(resto);
    }
    await drena();
  }
  // O estoque mudou depois da leitura: reenviar a mesma leitura seria recusado sempre.
  const venceu = x => /^a linha mudou|^este identificador|(saldo|lote|layout da loja|destino) mudou|layout da loja moveu/i.test(x.motivo || '');
  const tentaRecusadas = () => { const a = ativo; if (!a) return; const resto = []; for (const x of recusadas()) { if (mesmaConf(x.o.conf, a.id) && !venceu(x) && !alheia(x.o)) empilha(x.o); else resto.push(x); } salvaRecusadas(resto); drena(); };
  const descartaRecusadas = () => {
    const a = ativo; if (!a) return;
    salvaRecusadas(recusadas().filter(x => !mesmaConf(x.o.conf, a.id) || alheia(x.o)));
    const de = donos(recusadasDe(a.id).map(x => x.o));
    if (de) toast(`Ficaram leituras recusadas de ${de}. Só essa pessoa pode descartar.`, 'bad', 7000);
    a.sujo = true; desenha(); recarrega();
  };
  function alertas() {
    const el = $('#cfAlertas');
    if (!el || !ativo) return;
    const pc = pendSemCad(ativo.id), pd = pendDecide(ativo.id), rc = recusadasDe(ativo.id), eans = new Set(pc.map(o => o.body.ean)).size;
    el.innerHTML = (pc.length ? `<div class="callout warn" style="margin-bottom:12px">${ico('alert')}<div><b>${pl(eans, 'produto sem cadastro', 'produtos sem cadastro')}</b> (${pl(pc.length, 'leitura', 'leituras')}). Enquanto não forem cadastrados, ${ativo.c.tipo === 'VALIDADE' ? 'nada disso entra no estoque' : 'a leitura não é registrada'}.<div style="margin-top:8px"><button class="sm primary" id="cfCad">Cadastrar agora</button></div></div></div>` : '')
      + (pd.length ? `<div class="callout warn" style="margin-bottom:12px">${ico('alert')}<div><b>${pl(pd.length, 'leitura espera', 'leituras esperam')} a sua decisão</b>: o lote não bate com o que o app tem neste endereço. Nada foi alterado no estoque ainda.<div style="margin-top:8px"><button class="sm primary" id="cfDecide">Decidir agora</button></div></div></div>` : '')
      + (rc.length ? `<div class="callout warn" style="margin-bottom:12px">${ico('alert')}<div><b>${pl(rc.length, 'leitura recusada', 'leituras recusadas')}</b>: ${esc([...new Set(rc.map(x => x.motivo))].join(' · '))}.${rc.some(venceu) ? ' Conte de novo o produto. Se ele já está na lista abaixo, corrija a quantidade na linha; se não está, leia outra vez. Depois descarte este aviso.' : ''}<div style="margin-top:8px">${rc.every(venceu) ? '' : '<button class="sm" id="cfRetry">Tentar de novo</button> '}<button class="sm subtle" id="cfDescarta">Descartar</button></div></div></div>` : '');
  }

  // ---------- tela de bipagem ----------
  const chaveLinha = x => [x.ean, x.lote || '', x.validade || '', x.endereco || ''].join('|');

  function paraLocal(d) {
    return d.itens.map(i => ({ cid: i.client_id || String(i.id), id: i.id, ean: i.ean, nome: i.nome, qtd: i.qtd, lote: i.lote, validade: i.validade, endereco: i.endereco, esperado: i.esperado, versao: i.versao, por: i.por || {}, t: Date.parse(i.atualizado_em || i.criado_em) || 0 }));
  }

  // Outras pessoas bipando na mesma conferência: a cada poucos segundos traz o que mudou, desde que este aparelho não tenha nada na fila
  async function sincroniza() {
    const a = ativo;
    if (!a || !a.c.aberta || ehLocal(a.id) || document.hidden || !navigator.onLine || drenando) return;
    if (temPend(a.id)) return;
    try {
      const d = await api('/api/conferencias/' + a.id, { tentativas: 0 });
      if (ativo !== a || temPend(a.id)) return;
      const assina = rs => JSON.stringify(rs.map(r => [r.cid, r.qtd, r.lote, r.validade, r.endereco, r.versao]));
      if (d.conferencia.fechada_em) { toast('Esta conferência foi finalizada por outra pessoa.', '', 4000); setTimeout(() => location.reload(), 1500); a.c.aberta = false; return; }
      const novas = paraLocal(d);
      if (assina(novas) === assina(a.rows) && !d.conferencia.fechada_em === !!a.c.aberta) { a.c = d.conferencia; contador(); return; }
      a.c = d.conferencia; a.rows = novas;
      for (const r of a.rows) if (!r.nome) r.nome = nomeDe(r.ean);
      desenha();
    } catch { /* sem rede ou conferência apagada: segue com o que tem */ }
  }

  async function recarrega() {
    if (!ativo) return;
    const id = ativo.id;
    try {
      const d = await api('/api/conferencias/' + id);
      if (!ativo || ativo.id !== id || temPend(id)) return;      // leitura nova no meio do caminho: vale a local
      ativo.c = d.conferencia; ativo.rows = paraLocal(d); ativo.sujo = false;
      desenha();
    } catch { /* offline: segue com o que tem */ }
  }

  async function burst(view, id) {
    let c, rows, nomes = {}, offlineAgora = false;
    const rasc = lsGet('confCache:' + id, null);
    if (ehLocal(id)) {
      const sid = mapaIds()[id];
      if (sid && !temPend(id)) { location.hash = '#/conferencia/' + sid; return; }
      if (!rasc) throw new Error('Esta conferência não está mais neste aparelho.');
      ({ c, rows } = rasc); nomes = rasc.nomes || {}; offlineAgora = true;
    } else if (rasc && temPend(id)) {                                    // há leituras ainda não enviadas: vale o rascunho, que as tem
      ({ c, rows } = rasc); nomes = rasc.nomes || {};
    } else {
      try { const d = await api('/api/conferencias/' + encodeURIComponent(id)); c = d.conferencia; rows = paraLocal(d); }
      catch (e) { if (!e.rede || !rasc) throw e; ({ c, rows } = rasc); nomes = rasc.nomes || {}; offlineAgora = true; }
    }
    ativo = { id: c.id, c, rows, nomes, ultimo: null, pendente: null, sujo: false, histo: [] };
    if (offlineAgora) toast('Sem conexão: o que você bipar fica neste aparelho e sobe quando a internet voltar.', '', 5000);
    for (const r of ativo.rows) if (r.nome) ativo.nomes[r.ean] = r.nome;
    for (const r of ativo.rows) if (!r.nome) r.nome = nomeDe(r.ean);
    const editavel = c.aberta && c.tipo !== 'RONDA';
    const eVal = c.tipo === 'VALIDADE', eEnd = c.tipo === 'VALIDADE' || c.tipo === 'CONTAGEM';
    view.innerHTML = `<div class="cf cwrap" id="cf">
      <div class="card cf-head"><div class="cf-tit"><div><b>${esc(nomeTipo(c.tipo))}</b> <span class="muted">#${c.id} · ${esc(c.operador)}${c.nota ? ' · NF ' + esc(c.nota) : ''}</span></div>
        <span class="pill" id="cfEstado" style="${estadoCor(c)}">${estadoTxt(c)}</span></div>
        <div class="cf-cont" id="cfCont" aria-live="polite"></div><div class="xs" id="cfEquipe"></div>
        <div class="cf-acoes">
          ${editavel && c.pode_finalizar === false ? `<div class="muted" id="cfSoDono">O que você bipar já fica salvo. Quem fecha esta conferência é ${esc(c.operador)} ou um administrador.</div>`
    : editavel ? `<button class="primary" id="cfFechar">${ico('check')} Fechar conferência</button><button class="sm subtle" id="cfApagar">Descartar</button>`
    : `<a class="btn primary" href="/api/conferencias/${c.id}.txt" download title="Primeira linha em branco e EAN;quantidade por linha. Importe no sistema da loja se aceitar esse formato.">${ico('download')} TXT (EAN e quantidade)</a><a class="btn" href="/conferencia?id=${c.id}" target="_blank" rel="noopener">${ico('printer')} Imprimir ou salvar em PDF</a><a class="btn" href="/api/conferencias/${c.id}.csv" download>${ico('download')} CSV</a>${c.tipo !== 'RONDA' && !c.processada ? `<button id="cfProc">${ico('check')} Marcar como processada</button>` : ''}`}
        </div><div class="xs muted" id="cfSync">${c.processada ? `Processada${c.processada_por ? ' por ' + esc(c.processada_por) : ''} em ${dataBr(c.processada_em)} às ${hora(c.processada_em)}${c.min_ate_processar !== null ? ' (' + durTxt(c.min_ate_processar) + ' depois de finalizar)' : ''}` : ''}</div></div>
      <div id="cfAlertas"></div>
      ${c.tipo === 'RECEBIMENTO' && !c.aberta ? `<div class="callout" style="margin-bottom:14px">${ico('info')}<div><b>O estoque não mudou.</b> Esta conferência é o registro do que chegou. Para as unidades entrarem no estoque, com lote e validade, <a href="#/coletor">dê entrada no Coletor</a>.</div></div>` : ''}
      ${c.tipo === 'RONDA' ? `<div class="callout" style="margin-bottom:14px">${ico('info')}<div>Resumo da ronda do dia${c.obs ? ': ' + esc(c.obs) : ''}. Mostra o que foi contado; “sistema” é o saldo antes da contagem. Somente leitura.</div></div>` : ''}
      ${editavel ? `
      ${eEnd ? `<div class="f-wrap"><label class="f" for="cfEnd">Endereço (opcional)</label><div class="in"><input id="cfEnd" autocomplete="off" autocapitalize="characters" aria-describedby="cfDicaEnd cfEstadoEnd" placeholder="ex.: 1-A-1" value="${esc(c.endereco || '')}"><button class="cam" id="cfCamEnd" aria-label="Ler etiqueta do endereço">${ico('camera', 24)}</button></div><p id="cfDicaEnd" class="xs muted cf-end-ajuda">Use a etiqueta ou o código do mapa (gôndola, lado e módulo). Pontas e pallets dependem da estrutura. Um endereço antigo pode precisar ser localizado no mapa antes de corrigir.</p><p id="cfEstadoEnd" class="xs cf-end-estado" role="status" aria-live="polite"></p></div>` : ''}
      ${ListaNota.pode(c) && (c.tipo === 'RECEBIMENTO' || c.tipo === 'CONTAGEM') ? `<div class="cf-lista-nota"><button class="sm" id="cfCarrega">${ico('upload')} Carregar a lista da nota ou da contagem</button><button class="sm" id="cfChave">${ico('camera')} Bipar a chave da nota</button>
        <div class="xs muted" style="margin-top:6px">Planilha, CSV, TXT ou XML da NF-e. Cada produto fica laranja até chegar na quantidade, verde quando bate e vermelho quando passa.</div></div>` : ''}
      <div class="f-wrap"><label class="f" for="cfEan">Código de barras (EAN)</label>
        <div class="in"><input id="cfEan" inputmode="numeric" autocomplete="off" placeholder="bipe ou use a câmera"><button class="cam" id="cfCam" aria-label="Ler código pela câmera">${ico('camera', 24)}</button></div>
        <div class="xs muted" style="margin-top:6px">Cada leitura soma 1 na mesma linha. Digite <b>+12</b> e Enter para somar 12 ao último produto.</div></div>
      <div id="cfProd" class="cf-prod" hidden aria-live="polite"></div>
      ${eVal ? `<div id="cfVal" hidden>
        <div class="f-wrap"><label class="f" for="cfLote">Lote</label><input id="cfLote" autocomplete="off" autocapitalize="characters"></div>
        <div class="f-wrap"><label class="f" for="cfValid">Validade (DDMMAA, DD/MM/AAAA ou MM/AA)</label><input id="cfValid" inputmode="numeric" autocomplete="off" placeholder="ex.: 150327"><div class="xs muted" id="cfPrev" style="margin-top:6px;min-height:16px"></div></div>
        <button class="primary big" id="cfAdd">${ico('plus')} Adicionar</button></div>` : ''}` : ''}
      <div class="cf-lista-h"><h2>Lidos</h2><span class="xs muted" id="cfN"></span>${editavel ? `<button class="sm" id="cfDes" style="margin-left:auto">${ico('undo')} Desfazer última leitura</button>` : ''}</div>
      <div id="cfLista"></div></div>`;

    desenha();
    const relogio = setInterval(() => { if (!document.body.contains($('#cf')) || !ativo || ativo.id !== c.id) clearInterval(relogio); else contador(); }, 20000);
    const sinc = setInterval(() => { if (!document.body.contains($('#cf')) || !ativo || ativo.id !== c.id) clearInterval(sinc); else sincroniza(); }, 6000);   // várias pessoas na mesma conferência
    if (c.aberta && c.tipo !== 'RONDA' && String(c.operador).toUpperCase() !== String(op()).toUpperCase() && !ehLocal(c.id)) toast('Você entrou na conferência de ' + nomeCurto(c.operador) + '. As leituras de vocês se somam: combinem quem confere cada módulo.', '', 7000);

    $('#cfLista').addEventListener('click', e => {
      const ed = e.target.closest('[data-ed]'), del = e.target.closest('[data-del]');
      if (ed) editaLinha(ed.dataset.ed);
      if (del) removeLinha(del.dataset.del);
    });
    $('#cfAlertas').addEventListener('click', e => {
      if (e.target.closest('#cfCad')) cadastraPendentes();
      else if (e.target.closest('#cfDecide')) decidePendentes().then(() => { if (ativo) { desenha(); recarrega(); } });
      else if (e.target.closest('#cfRetry')) tentaRecusadas();
      else if (e.target.closest('#cfDescarta')) descartaRecusadas();
    });
    const pr = $('#cfProc');
    if (pr) pr.addEventListener('click', async () => {
      if (!confirm('Confirma que esta conferência já foi lançada (processada) no sistema da loja?')) return;
      try { await api('/api/conferencias/' + c.id + '/processar', { method: 'POST', body: { operador: op() } }); toast('Marcada como processada', 'ok', 2500); burst(view, c.id); }
      catch (er) { toast(er.message, 'bad', 6000); }
    });
    if (!editavel) { drena(); return; }

    const eanIn = $('#cfEan');
    const foco = () => { if (!matchMedia('(pointer: coarse)').matches) eanIn.focus({ preventScroll: true }); };
    eanIn.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); if (entrada(eanIn.value) !== false) eanIn.value = ''; } });
    $('#cfCam').addEventListener('click', () => camera());
    if (eEnd) {
      const en = $('#cfEnd');
      ligarEndereco(en, $('#cfEstadoEnd'), c);
      $('#cfCamEnd').addEventListener('click', async () => {
        try { const v = await Scanner.abrir({ titulo: 'Aponte para a etiqueta do endereço', aceitar: 'texto' }); if (v) { en.value = v.toUpperCase(); en.dispatchEvent(new Event('change')); if (!problemaEndereco(en.value.trim())) eanIn.focus(); else en.focus(); } }
        catch (er) { toast(er.message, 'bad', 6000); }
      });
    }
    if (eVal) {
      const lote = $('#cfLote'), val = $('#cfValid');
      val.addEventListener('input', () => { const p = parseData(val.value); $('#cfPrev').textContent = val.value.trim() ? (p ? brData(p) + (diasAte(p) < 0 ? ' · já vencido' : '') : 'data inválida') : ''; });
      lote.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); val.focus(); } });
      val.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); confirmaValidade(); } });
      $('#cfAdd').addEventListener('click', confirmaValidade);
    }
    const bc = $('#cfCarrega'); if (bc) bc.addEventListener('click', () => ListaNota.abre({ conferencia: c, recarrega: async () => { ativo.sujo = true; await recarrega(); } }));
    const bk = $('#cfChave'); if (bk) bk.addEventListener('click', async () => {
      try {
        const v = await Scanner.abrir({ titulo: 'Aponte para o código de barras da nota (DANFE)', aceitar: 'chave' });
        if (!v) return;
        const nf = String(+v.slice(25, 34)), serie = String(+v.slice(22, 25));
        if (ehLocal(c.id)) { guardaLocal(c, { nota: nf }); drena(); }
        else await api('/api/conferencias/' + c.id, { method: 'PUT', body: { nota: nf, operador: op() } });
        ativo.c.nota = nf; toast('Nota ' + nf + ' (série ' + serie + ') anotada na conferência', 'ok', 3500);
        const t = $('.cf-tit .muted'); if (t && !/NF /.test(t.textContent)) t.textContent += ' · NF ' + nf;
      } catch (er) { toast(er.message, 'bad', 6000); }
    });
    const bf = $('#cfFechar'); if (bf) bf.addEventListener('click', fechar);
    const bd = $('#cfDes'); if (bd) bd.addEventListener('click', desfaz);
    const ba = $('#cfApagar'); if (ba) ba.addEventListener('click', () => descartar(c));
    foco();
    drena();
  }

  const nomeCurto = n => String(n || '').charAt(0) + String(n || '').slice(1).toLowerCase();
  // quem já bipou nesta conferência (soma por pessoa das linhas); com mais de uma pessoa aparece a equipe
  function equipe() {
    const t = new Map();
    for (const r of ativo.rows) for (const [n, q] of Object.entries(r.por || {})) t.set(n, (t.get(n) || 0) + Number(q));
    return [...t].map(([nome, itens]) => ({ nome, itens })).filter(p => p.itens > 0).sort((a, b) => b.itens - a.itens);
  }

  function contador() {
    if (!ativo || !$('#cfCont')) return;
    const itens = ativo.rows.reduce((s, r) => s + r.qtd, 0), eans = new Set(ativo.rows.map(r => r.ean)).size;
    const min = ativo.c.aberta ? Math.max(0, Math.round((agoraLoja() - Date.parse(ativo.c.aberta_em)) / 60000)) : ativo.c.minutos;
    $('#cfCont').innerHTML = `<b>${int(itens)}</b> ${itens === 1 ? 'item' : 'itens'} · <b>${eans}</b> ${eans === 1 ? 'EAN' : 'EANs'} · <b>${min}</b> min`;
    const eq = $('#cfEquipe');
    if (eq) { const ps = equipe(); eq.innerHTML = ps.length > 1 ? 'Equipe: ' + ps.map(p => '<b>' + esc(nomeCurto(p.nome)) + '</b> ' + int(p.itens)).join(' · ') : ''; }
  }

  function desenha() {
    if (!ativo || !$('#cfLista')) return;
    salvaCache();
    contador();
    const pend = fila().filter(o => mesmaConf(o.conf, ativo.id)).length;
    alertas();
    $('#cfSync').textContent = pend ? (navigator.onLine ? (Fila.vencida?.() ? `Sua sessão terminou: ${pend} leitura(s) sobem quando você entrar de novo` : `Enviando ${pend}…`) : `Sem conexão: ${pend} leitura(s) guardada(s) neste aparelho`) : '';
    const aberta = ativo.c.aberta && ativo.c.tipo !== 'RONDA';
    const lista = [...ativo.rows].sort((a, b) => b.t - a.t);
    const varios = equipe().length > 1;
    const eRonda = ativo.c.tipo === 'RONDA';
    $('#cfN').textContent = lista.length ? pl(lista.length, 'linha', 'linhas') : '';
    $('#cfLista').innerHTML = lista.length ? lista.map(r => {
      const cls = r.esperado === null || r.esperado === undefined ? '' : r.qtd === r.esperado ? 'ok' : r.qtd > r.esperado ? 'mais' : 'menos';
      const diff = cls === '' ? '' : cls === 'ok' ? 'igual' : (r.qtd > r.esperado ? '+' : '−') + Math.abs(r.qtd - r.esperado);
      const partes = [r.ean, r.lote ? 'lote ' + esc(r.lote) : '', r.validade ? 'val. ' + brData(r.validade) : '', r.endereco ? esc(r.endereco) : '',
        cls ? `${eRonda ? 'sistema' : 'esperado'} ${r.esperado}${diff === 'igual' ? '' : ' (' + diff + ')'}` : '',
        varios ? Object.entries(r.por || {}).map(([n, q]) => esc(nomeCurto(n)) + ' ' + q).join(' + ') : ''].filter(Boolean);
      return `<div class="cf-item ${cls}">
        <div class="cf-info"><div class="cf-nome">${esc(r.nome || ativo.nomes[r.ean] || 'Produto ' + r.ean)}</div><div class="xs muted">${partes.join(' · ')}</div></div>
        ${aberta ? `<button class="cf-qtd" data-ed="${esc(r.cid)}" aria-label="Editar ${esc(r.nome || r.ean)}">${int(r.qtd)}</button><button class="icon subtle" data-del="${esc(r.cid)}" aria-label="Remover linha">${ico('x')}</button>`
    : `<div class="cf-qtd ro">${int(r.qtd)}</div>`}</div>`;
    }).join('') : '<p class="muted" style="padding:10px 2px">Nenhuma leitura ainda.</p>';
  }

  // Linha com leitura de outra pessoa ainda na fila ou em espera não se remove nem se edita.
  function linhaDeOutro(r) {
    const de = donos([...fila().filter(o => o.metodo === 'POST'), ...pendCad()].filter(o => mesmaConf(o.conf, ativo.id) && o.body?.ean && chaveLinha(o.body) === chaveLinha(r)));
    if (de) toast(`Esta linha tem leitura de ${de} em espera. Só essa pessoa pode alterar.`, 'bad', 7000);
    return !!de;
  }

  // ---------- leitura ----------
  function entrada(bruto) {
    const t = String(bruto || '').trim();
    if (!t) return;
    const m = t.match(/^\+\s*(\d{1,5})$/);
    if (m) {
      const u = ativo.ultimo;
      if (!u) { toast('Leia um produto antes de usar +N', 'bad'); return; }
      return soma({ ean: u.ean, lote: u.lote, validade: u.validade, endereco: u.endereco }, +m[1]);
    }
    const ean = t.replace(/\D/g, '');
    if (ean !== t || ean.length < 4 || ean.length > 14) { toast('Código inválido: confira os números', 'bad'); return; }
    if (ean.length < 8) return achaPeloFinal(ean);                       // o "macete" da loja: só os últimos dígitos do código
    if (ativo.c.tipo !== 'VALIDADE') return soma({ ean }, 1);
    // validade: pede lote e validade; repetindo o EAN já vêm preenchidos com os da leitura anterior
    ativo.pendente = ean;
    const u = ativo.ultimo && ativo.ultimo.ean === ean ? ativo.ultimo : null;
    $('#cfVal').hidden = false;
    $('#cfLote').value = u ? u.lote || '' : ''; $('#cfValid').value = u ? brData(u.validade) : ''; $('#cfValid').dispatchEvent(new Event('input'));
    mostraProduto(ean, nomeDe(ean), null, 'Informe lote e validade');
    $('#cfLote').focus(); $('#cfLote').select();
  }

  async function achaPeloFinal(d) {
    const r = (await CadProduto.procura(d)) || [];
    if (!r.length) { toast('Nenhum produto com código terminado em ' + d, 'bad', 3500); return; }
    const p = r.length === 1 && d.length >= 6 ? r[0] : await CadProduto.escolher(r, { titulo: 'Qual é o produto?', sub: 'Código terminado em ' + d });
    if (p) { ativo.nomes[p.ean] = p.nome; entrada(p.ean); }
  }

  function confirmaValidade() {
    const ean = ativo.pendente;
    if (!ean) { toast('Leia o código de barras primeiro', 'bad'); return; }
    const validade = parseData($('#cfValid').value);
    if (!validade) { toast('Validade inválida', 'bad'); $('#cfValid').focus(); return; }
    const lote = $('#cfLote').value.trim().toUpperCase() || 'S/L';
    const endereco = ($('#cfEnd') && $('#cfEnd').value.trim().toUpperCase()) || '';
    if (!enderecoParaLeitura(endereco)) return;
    ativo.pendente = null; $('#cfVal').hidden = true; $('#cfValid').value = ''; $('#cfLote').value = '';
    soma({ ean, lote, validade, endereco }, 1);
    $('#cfEan').focus();
  }

  function mostraProduto(ean, nome, total, extra) {
    const p = $('#cfProd'); if (!p) return;
    p.hidden = false;
    p.innerHTML = `<div class="cf-prod-n">${esc(nome || 'Produto ' + ean)}</div><div class="xs muted">${ean}${total ? ` · agora ${int(total)} nesta linha` : ''}${extra ? ' · ' + esc(extra) : ''}</div>`;
  }

  function enderecoParaLeitura(v) {
    const erro = problemaEndereco(v);
    if (!erro) return true;
    toast(erro, 'bad', 5000);
    const campo = $('#cfEnd');
    if (campo && campo.value.trim().toUpperCase() === v) { campo.setAttribute('aria-invalid', 'true'); campo.focus(); }
    return false;
  }

  // soma n à linha (ean, lote, validade, endereço): atualiza a tela na hora e manda para a fila
  function soma(k, n) {
    const a = ativo, c = a.c;
    k = { ean: k.ean, lote: c.tipo === 'VALIDADE' ? k.lote : null, validade: c.tipo === 'VALIDADE' ? k.validade : null,
      endereco: c.tipo === 'RECEBIMENTO' ? null : (k.endereco !== undefined ? (k.endereco || null) : (($('#cfEnd') && $('#cfEnd').value.trim().toUpperCase()) || null)) };
    if (!enderecoParaLeitura(k.endereco)) return false;
    const client_id = uuid();
    let linha = a.rows.find(r => chaveLinha(r) === chaveLinha(k));
    if (linha) { linha.qtd += n; linha.t = Date.now(); } else { linha = { cid: client_id, ...k, nome: nomeDe(k.ean), qtd: n, esperado: null, t: Date.now() }; a.rows.push(linha); }
    a.ultimo = { ...k, total: linha.qtd };
    (a.histo = a.histo || []).push({ k, n });
    mostraProduto(k.ean, linha.nome, linha.qtd);
    empilha({ conf: a.id, metodo: 'POST', url: `/api/conferencias/${a.id}/itens`, body: { client_id, ean: k.ean, qtd: n, lote: k.lote, validade: k.validade, endereco: k.endereco || '', operador: op(), ts: agoraLojaISO() } });
    desenha();
    drena().then(() => { if (ativo && ativo.id === a.id && ativo.ultimo && ativo.ultimo.ean === k.ean) { const r = ativo.rows.find(x => chaveLinha(x) === chaveLinha(k)); mostraProduto(k.ean, (r && r.nome) || ativo.nomes[k.ean], r && r.qtd); } });
    return true;
  }

  // A leitura carrega seu próprio endereço. Não tratar a gravação do endereço da sessão como
  // confirmada enquanto o servidor não responder, nem esconder falhas ou sobrescrever dica antiga.
  // Serializa alterações de endereço da mesma conferência, inclusive ao voltar à tela.
  // O endereço de cada leitura ainda viaja com a própria leitura na fila existente.
  const gravacoesEndereco = new Map();
  // Última versão do endereço que esta página confirmou ou que a pessoa aceitou, por conferência.
  // Só ela e a versão recebida ao abrir a tela valem: a atualização de fundo não conta como vista.
  const versoesEndereco = new Map();
  const lojaEndereco = () => (typeof S !== 'undefined' && S.loja) || '';
  function gravarEnderecoSessao(c, endereco) {
    const loja = lojaEndereco(), operador = op(), chave = JSON.stringify([loja, c.id]);
    return new Promise((resolve, reject) => {
      let f = gravacoesEndereco.get(chave);
      if (!f) { f = { enviando: false, proxima: null }; gravacoesEndereco.set(chave, f); }
      if (f.proxima) f.proxima.resolve(false); // só a edição mais recente que ainda não saiu interessa
      f.proxima = { c, endereco, operador, resolve, reject };
      if (f.enviando) return;
      f.enviando = true;
      async function envia() {
        while (f.proxima) {
          const p = f.proxima; f.proxima = null;
          // Não enviar uma edição pendente com o login ou a loja de outra pessoa.
          if (lojaEndereco() !== loja || op() !== p.operador) {
            p.reject(new Error('A sessão mudou; informe o endereço novamente na conferência.')); continue;
          }
          try {
            const vista = Math.max(p.c.endereco_versao ?? 0, versoesEndereco.get(chave) ?? 0);   // sem versão: rascunho ou servidor antigo; vale a inicial
            const r = await api('/api/conferencias/' + c.id, { method: 'PUT', body: { endereco: p.endereco, operador: p.operador, endereco_versao: vista } });
            if (Number.isInteger(r?.endereco_versao)) versoesEndereco.set(chave, r.endereco_versao);
            p.resolve(true);
          } catch (er) { p.reject(er); }
        }
        f.enviando = false;
        gravacoesEndereco.delete(chave);
      }
      envia();
    });
  }

  // Use apenas a estrutura universal conhecida. Em legado ou sem cache, o servidor continua
  // decidindo. A lista resumida de configuração não traz IDs de pallets: isso também fica no servidor.
  function problemaEndereco(v) {
    if (!v) return '';
    const p = parseEndereco(v);
    if (!p.valido) return 'Código inválido. Confira a etiqueta ou o mapa.';
    const cfg = (typeof S !== 'undefined' && S.cfg) || (typeof lsGet !== 'undefined' ? lsGet('config', null) : null);
    if (!cfg?.universal || !cfg.estrutura || p.gondola == null) return '';
    const g = cfg.estrutura[p.gondola], e = 'Endereço não consta no mapa conhecido da loja. Atualize o app e confira o local.';
    if (!g) return e;
    if (cfg.areas?.map(Number).includes(+p.gondola)) return p.lado === 'P' || p.lado === null ? '' : e;
    if (p.lado === 'A' || p.lado === 'B') {
      if (typeof g.lados === 'string' && !g.lados.includes(p.lado)) return e;
      const max = g.porLado?.[p.lado] ?? g.modulos;
      if (Number.isFinite(max) && p.nivel > max) return e;
    }
    return '';
  }
  const guardaLocal = (c, dados) => empilha({ conf: c.id, metodo: 'PUT', url: '/api/conferencias/' + c.id, body: { ...dados, operador: op() } });
  function ligarEndereco(en, aviso, c) {
    let revisao = 0;
    const estado = (txt, erro, campoInvalido = erro) => {
      aviso.textContent = txt;
      aviso.classList.toggle('bad', !!erro);
      if (campoInvalido) en.setAttribute('aria-invalid', 'true');
      else en.removeAttribute('aria-invalid');
    };
    en.addEventListener('input', () => {
      revisao++;
      const erro = problemaEndereco(en.value.trim());
      estado(erro, !!erro);
    });
    // Outro aparelho trocou o endereço desta conferência: mostra os dois e espera a escolha. As leituras seguem com o do campo.
    function escolha(d, v, rev) {
      const deles = d.endereco || '', nome = e => e || 'sem endereço';
      estado(`Outro aparelho deixou esta conferência em ${nome(deles)}. Neste está ${nome(v)}, que vale para as suas leituras. Qual fica?`, true, false);
      const botao = (texto, fn) => {
        const b = document.createElement('button');
        b.type = 'button'; b.className = 'sm'; b.textContent = texto;
        b.addEventListener('click', () => { if (revisao === rev && en.isConnected) return fn(); });
        aviso.append(b);
      };
      const aceita = () => { c.endereco_versao = d.endereco_versao; versoesEndereco.set(JSON.stringify([lojaEndereco(), c.id]), d.endereco_versao); };   // vale mesmo se for menor (banco restaurado)
      botao('Manter ' + nome(v), () => { aceita(); return confirma(); });
      botao('Usar ' + nome(deles), () => { aceita(); revisao++; en.value = deles; estado(deles ? 'Endereço da sessão: ' + deles + '.' : 'Sessão sem endereço padrão.', false); en.focus(); });
    }
    async function confirma() {
      const v = en.value.trim(), rev = ++revisao;
      const erro = problemaEndereco(v);
      if (erro) { estado(erro, true); return; }
      const atual = () => revisao === rev && en.isConnected && en.value.trim() === v;
      if (ehLocal(c.id)) {      // criada sem rede: vai na fila, atrás da criação, e fica no rascunho
        guardaLocal(c, { endereco: v }); c.endereco = v || null;
        const r = lsGet('confCache:' + c.id, null); if (r) { r.c.endereco = c.endereco; lsSet('confCache:' + c.id, r); }
        estado(v ? 'Endereço guardado neste aparelho. Sobe junto com a conferência.' : 'Sessão sem endereço padrão.', false);
        drena(); return;
      }
      estado('Confirmando endereço da sessão…', false);
      try {
        if (!await gravarEnderecoSessao(c, v)) return;
        if (atual()) estado(v ? 'Endereço da sessão atualizado.' : 'Sessão sem endereço padrão.', false);
      } catch (er) {
        if (!atual()) return;
        if (er.dados?.endereco_mudou) escolha(er.dados, v, rev);
        else if (er.rede || navigator.onLine === false) estado('Sem conexão: o endereço digitado acompanha a próxima leitura. A sessão ainda não foi atualizada.', false);
        else estado('Endereço da sessão não confirmado: ' + (er.message || 'tente novamente'), true, false);
      }
    }
    en.addEventListener('change', confirma);
  }

  function desfaz() {
    const a = ativo; if (!a || !a.c.aberta) return false;
    const h = (a.histo || []).at(-1);
    if (!h) { toast('Não há leitura para desfazer neste aparelho', 'bad', 2500); return false; }
    const linha = a.rows.find(r => chaveLinha(r) === chaveLinha(h.k));
    if (linha && linhaDeOutro(linha)) return false;
    a.histo.pop();
    if (!linha) return false;
    const vista = linha.qtd, nova = vista - h.n;
    if (nova <= 0) { a.rows = a.rows.filter(x => x !== linha); empilha({ conf: a.id, metodo: 'DELETE', url: `/api/conferencias/${a.id}/itens/${encodeURIComponent(linha.cid)}`, body: undefined, versao: linha.versao }); }
    else { linha.qtd = nova; linha.t = Date.now(); corrige({ conf: a.id, metodo: 'PUT', url: `/api/conferencias/${a.id}/itens/${encodeURIComponent(linha.cid)}`, ean: linha.ean, antes: { qtd: vista }, body: { qtd: nova, operador: op(), edicao_id: uuid(), qtd_vista: vista, versao_vista: linha.versao } }); }
    const ant = a.histo[a.histo.length - 1];
    const l2 = ant && a.rows.find(r => chaveLinha(r) === chaveLinha(ant.k));
    a.ultimo = l2 ? { ...ant.k, total: l2.qtd } : null;
    desenha(); drena();
    return true;
  }

  async function editaLinha(cid) {
    const a = ativo, r = a.rows.find(x => x.cid === cid);
    if (!r || linhaDeOutro(r)) return;
    // com uma correção sua esperando resposta, o formulário mostra o que foi pedido nela
    const vista = r.qtd, pend = pendCad()[correcaoDe(pendCad(), { conf: a.id, url: encodeURIComponent(cid), autorFila: op() })];
    const v0 = pend ? { ...r, ...pend.body } : r, antes = { qtd: v0.qtd, lote: v0.lote, validade: v0.validade, endereco: v0.endereco };
    const campos = [{ id: 'qtd', label: 'Quantidade', valor: v0.qtd, inputmode: 'numeric' }];
    if (a.c.tipo === 'VALIDADE') campos.push({ id: 'lote', label: 'Lote', valor: v0.lote || '' }, { id: 'validade', label: 'Validade', valor: brData(v0.validade) });
    if (a.c.tipo !== 'RECEBIMENTO') campos.push({ id: 'endereco', label: 'Endereço (opcional)', valor: v0.endereco || '' });
    const d = await dialogo({ titulo: r.nome || r.ean, sub: pend ? 'Esta linha tem uma correção esperando a sua resposta' : 'Corrigir esta linha', campos, ok: 'Salvar' });
    if (!d) return;
    const qtd = Number(d.qtd);
    if (!Number.isInteger(qtd) || qtd < 1) { toast('Quantidade inválida', 'bad'); return; }
    const body = { qtd, operador: op(), edicao_id: uuid(), qtd_vista: vista, versao_vista: r.versao };
    if (a.c.tipo === 'VALIDADE') {
      const v = parseData(d.validade); if (!v) { toast('Validade inválida', 'bad'); return; }
      body.lote = d.lote.trim().toUpperCase() || 'S/L'; body.validade = v;
    }
    if (a.c.tipo !== 'RECEBIMENTO') {
      const e = d.endereco.trim().toUpperCase();
      if (e && !parseEndereco(e).valido) { toast('Código de endereço inválido. Confira a etiqueta ou o mapa da loja antes de corrigir.', 'bad'); return; }
      body.endereco = e;
    }
    Object.assign(r, { qtd, lote: body.lote ?? r.lote, validade: body.validade ?? r.validade, endereco: body.endereco !== undefined ? (body.endereco || null) : r.endereco, t: Date.now() });
    corrige({ conf: a.id, metodo: 'PUT', url: `/api/conferencias/${a.id}/itens/${encodeURIComponent(cid)}`, body, ean: r.ean, antes });
    desenha(); drena();
  }

  function removeLinha(cid) {
    const a = ativo, r = a.rows.find(x => x.cid === cid);
    if (!r || linhaDeOutro(r) || !confirm(`Remover ${r.nome || r.ean} (${r.qtd}) da conferência?`)) return;
    a.rows = a.rows.filter(x => x !== r);
    empilha({ conf: a.id, metodo: 'DELETE', url: `/api/conferencias/${a.id}/itens/${encodeURIComponent(cid)}`, body: undefined, versao: r.versao });
    desenha(); drena();
  }

  // Descartar apaga também o que esta pessoa deixou em espera; com trabalho de outra pessoa ainda no aparelho, não descarta.
  async function descartar(c) {
    const nela = o => mesmaConf(o.conf, c.id), soDaqui = ehLocal(c.id) && !idServidor(c.id);
    const de = donos([...fila().filter(nela), ...pendDe(c.id), ...recusadasDe(c.id).map(x => x.o)]);
    if (de) { toast(`Não dá para descartar: há trabalho de ${de} ainda não enviado.`, 'bad', 7000); return; }
    if (!confirm('Descartar esta conferência? As leituras dela serão apagadas' + (c.tipo === 'VALIDADE' ? ' e o que entrou no estoque por ela será estornado.' : '.'))) return;
    try {
      if (!soDaqui) { await esvazia(); await api('/api/conferencias/' + (idServidor(c.id) || c.id), { method: 'DELETE' }); }
      if (soDaqui) salvaFila(fila().filter(o => !nela(o)));
      salvaPendCad(pendCad().filter(o => !nela(o))); salvaRecusadas(recusadas().filter(x => !nela(x.o)));
      if (soDaqui) { localStorage.removeItem('confCache:' + c.id); lsSet('confIndex', lsGet('confIndex', []).filter(x => String(x.id) !== String(c.id))); }
      location.hash = '#/conferencias';
    } catch (er) { toast(er.message, 'bad', 6000); }
  }

  async function esvazia() {
    await drena();
    if (temPend(ativo.id)) throw new Error('Há leituras ainda não enviadas. Conecte-se à internet e tente de novo.');
  }

  async function fechar() {
    const a = ativo;
    const itens = a.rows.reduce((s, r) => s + r.qtd, 0), eans = new Set(a.rows.map(r => r.ean)).size;
    if (!a.rows.length && !pendDe(a.id).length) { toast('Nenhum item lido', 'bad'); return; }
    if (pendDe(a.id).length) {
      if (confirm(`Há ${pendDe(a.id).length} leitura(s) esperando cadastro ou decisão que ainda NÃO foram registradas.\n\nResolver agora?`)) { await cadastraPendentes(); await decidePendentes(); }
    }
    const semResolver = [...pendDe(a.id), ...recusadasDe(a.id).map(x => x.o).filter(o => o.body?.client_id)], de = donos(semResolver);
    if (semResolver.length && !confirm(`Ainda há ${pl(semResolver.length, 'leitura', 'leituras')} sem resolver${de ? ', inclusive de ' + de : ''}. Fechar mesmo assim? Elas não serão registradas nem alterarão o estoque.`)) return;
    if (!confirm(`Fechar a conferência de ${nomeTipo(a.c.tipo).toLowerCase()}?\n\n${pl(itens, 'item', 'itens')} em ${pl(eans, 'EAN', 'EANs')}. Depois de fechada não dá para alterar. Você poderá imprimir a lista em ordem alfabética.`)) return;
    if (navigator.onLine) {
      await drena();
      if (a.sujo) { await recarrega(); toast('Algumas leituras foram recusadas. Confira a lista e feche de novo.', 'bad', 6000); return; }
    }
    if (a.c.tipo === 'VALIDADE') {                                        // fechar o módulo: o que o app tem ali e não foi bipado
      const sid = idServidor(a.id);
      if (sid && navigator.onLine && !temPend(a.id)) {
        let enviando = false;
        try {
          const f = await api('/api/conferencias/' + sid + '/faltantes');
          if (f.modulos.length) {
            const r = await CadProduto.faltantes(f);
            const visto = new Map(f.modulos.flatMap(m => m.faltam).map(l => [l.id, l.visto_ate]));
            if (r) { enviando = true; const x = await api('/api/conferencias/' + sid + '/faltantes', { method: 'POST', body: { itens: r.itens.map(i => ({ ...i, visto_ate: visto.get(i.lote_id) })), operador: op() } }); toast(pl(x.resolvidos, 'lote atualizado no estoque', 'lotes atualizados no estoque'), 'ok', 4000); }
          }
        } catch (er) {
          // recusa do servidor, ou dúvida se a baixa entrou: a conferência continua aberta, senão os lotes ficariam sem resolver
          if (!er.rede || enviando) { toast(er.message + ' A conferência continua aberta.', 'bad', 7000); return; }
          toast('Sem conexão: não deu para conferir o que ficou de fora do módulo.', '', 6000);
        }
      } else toast('Sem conexão: não deu para conferir o que ficou de fora do módulo. Isso só aparece com internet.', '', 6000);
    }
    const ts = agoraLojaISO();
    empilha({ conf: a.id, metodo: 'POST', url: `/api/conferencias/${a.id}/fechar`, body: { operador: op(), ts }, cientes: esperando(a.id) });
    a.c.fechada_em = ts; a.c.aberta = false; salvaCache();
    await drena();
    if (a.c.aberta) { if (ativo === a) desenha(); return; }                  // surgiu leitura para resolver
    const recusa = x => mesmaConf(x.o.conf, a.id) && String(x.o.url).endsWith('/fechar');
    if (!temPend(a.id) && recusadas().some(x => recusa(x) && x.em >= Date.parse(ts))) {      // o servidor não deixou finalizar: volta a ficar aberta
      salvaRecusadas(recusadas().filter(x => !recusa(x)));
      a.c.fechada_em = null; a.c.aberta = true; salvaCache(); desenha(); recarrega();
      return;
    }
    if (!temPend(a.id) && idServidor(a.id)) {
      // no app do celular não há impressão: em vez da folha de papel, mostra a conferência fechada
      const aqui = '#/conferencia/' + idServidor(a.id);
      if (!window.SFApp) irPara(`/conferencia?id=${idServidor(a.id)}`);
      else { toast('Conferência fechada.', 'ok', 3000); if (location.hash === aqui) burst(document.getElementById('view'), idServidor(a.id)); else location.hash = aqui; }
      return;
    }
    toast('Conferência finalizada neste aparelho. Ela sobe quando ' + (navigator.onLine && Fila.vencida?.() ? 'você entrar de novo.' : 'a internet voltar.'), 'ok', 7000);
    location.hash = '#/conferencias';
  }

  // ---------- câmera contínua: lê um código atrás do outro, com a lista numa gaveta por cima da imagem ----------
  async function camera() {
    const a = ativo, tipo = a.c.tipo;
    let g = null, ctl = null;
    const pedeQtd = () => !!lsGet('confPedeQtd', false);
    const cor = r => (r.esperado === null || r.esperado === undefined ? '' : r.qtd === r.esperado ? 'ok' : r.qtd > r.esperado ? 'mais' : 'menos');

    const resumo = () => {
      const itens = a.rows.reduce((s, r) => s + r.qtd, 0), eans = new Set(a.rows.map(r => r.ean)).size, u = a.ultimo;
      const lin = u && a.rows.find(r => chaveLinha(r) === chaveLinha(u));
      $('#gavU', g).textContent = lin ? `${lin.nome || 'Produto ' + lin.ean} · ${int(lin.qtd)}${lin.esperado != null ? ' de ' + int(lin.esperado) : ''}` : 'Leia o primeiro código';
      $('#gavT', g).textContent = `${pl(itens, 'item', 'itens')} · ${pl(eans, 'EAN', 'EANs')}`;
      g.classList.toggle('ok', !!lin && cor(lin) === 'ok'); g.classList.toggle('mais', !!lin && cor(lin) === 'mais'); g.classList.toggle('menos', !!lin && cor(lin) === 'menos');
      $('#gavDes', g).disabled = !(a.histo || []).length;
      if (!$('#gavC', g).hidden) lista();
    };
    const lista = () => {
      const l = [...a.rows].sort((x, y) => y.t - x.t);
      $('#gavL', g).innerHTML = l.length ? l.map(r => `<button class="gi ${cor(r)}" data-c="${esc(r.cid)}"><span><b>${esc(r.nome || 'Produto ' + r.ean)}</b><small>${esc([r.ean, r.lote ? 'lote ' + r.lote : '', r.validade ? brData(r.validade) : '', r.esperado != null ? 'esperado ' + r.esperado : ''].filter(Boolean).join(' · '))}</small></span><em>${int(r.qtd)}</em></button>`).join('') : '<p class="gav-vazio">Nenhuma leitura ainda.</p>';
    };
    const abreForm = (html, aoOk, aoCancelar) => {
      ctl.pausa();
      const f = $('#gavF', g); f.hidden = false; f.innerHTML = html;
      const fecha = () => { f.hidden = true; f.innerHTML = ''; ctl.retoma(); };
      const ok = () => { if (aoOk(f) !== false) fecha(); };
      f.querySelector('[data-ok]').addEventListener('click', ok);
      f.querySelector('[data-x]').addEventListener('click', () => { fecha(); if (aoCancelar) aoCancelar(); });
      f.onkeydown = e => { if (e.key === 'Enter') { e.preventDefault(); ok(); } };
      return f;
    };
    const confirma = (nome, ean) => { ctl.beep(true); resumo(); g.classList.remove('flash'); void g.offsetWidth; g.classList.add('flash'); };

    const aoLer = ean => {
      const nome = nomeDe(ean);
      if (!nome && Catalogo.tamanho() > 0) {                 // não está no catálogo do aparelho: quase sempre é leitura errada
        ctl.beep(false);
        const sug = Catalogo.porFinal(ean, 3);                  // mesmos últimos 6 dígitos: pode ser o mesmo produto com o código lido errado
        const f = abreForm(`<div class="gav-fn">Código não encontrado<small>${ean}</small></div><p class="gav-aviso">Pode ser leitura errada. Aponte de novo, ou confirme se é um produto novo.</p>
          ${sug.length ? `<div class="gav-sug"><small>Parece com:</small>${sug.map((s, i) => `<button type="button" data-sug="${i}">${esc((s.nome || s.ean).slice(0, 44))}</button>`).join('')}</div>` : ''}
          <div class="gav-fb"><button data-x>Ler de novo</button><button class="primary" data-ok>É produto novo</button></div>`, () => { processa(ean, null); }, () => {});
        f.querySelectorAll('[data-sug]').forEach(b => b.addEventListener('click', () => { const s = sug[+b.dataset.sug]; f.querySelector('[data-x]').click(); ativo.nomes[s.ean] = s.nome; processa(s.ean, s.nome); }));
        return;
      }
      processa(ean, nome);
    };
    const processa = (ean, nome) => {
      if (tipo === 'VALIDADE') {
        const u = a.ultimo && a.ultimo.ean === ean ? a.ultimo : null;
        const f = abreForm(`<div class="gav-fn">${esc(nome || 'Produto ' + ean)}<small>${ean}${nome ? '' : ' · ainda sem nome neste aparelho'}</small></div>
          <div class="gav-fc"><label>Lote<input id="gfL" autocomplete="off" autocapitalize="characters" value="${esc(u ? u.lote || '' : '')}"></label>
          <label>Validade<input id="gfV" inputmode="numeric" autocomplete="off" placeholder="150327" value="${u && u.validade ? brData(u.validade) : ''}"></label>
          <label>Qtd<input id="gfQ" inputmode="numeric" autocomplete="off" value="1"></label></div>
          <div class="gav-fp" id="gfP"></div>
          <div class="gav-fb"><button data-x>Cancelar</button><button class="primary" data-ok>Adicionar</button></div>`,
          form => {
            const validade = parseData($('#gfV', form).value), qtd = Number($('#gfQ', form).value);
            if (!validade) { toast('Validade inválida (ex.: 150327)', 'bad', 2500); $('#gfV', form).focus(); return false; }
            if (!Number.isInteger(qtd) || qtd < 1) { toast('Quantidade inválida', 'bad', 2500); return false; }
            if (!soma({ ean, lote: $('#gfL', form).value.trim().toUpperCase() || 'S/L', validade, endereco: ($('#cfEnd') && $('#cfEnd').value.trim().toUpperCase()) || '' }, qtd)) return false;
            confirma(nome, ean);
          }, () => {});
        const v = $('#gfV', f); v.addEventListener('input', () => { const p = parseData(v.value); $('#gfP', f).textContent = v.value.trim() ? (p ? brData(p) + (diasAte(p) < 0 ? ' · já vencido' : '') : 'data inválida') : ''; });
        ($('#gfL', f).value ? $('#gfV', f) : $('#gfL', f)).focus();
        return;
      }
      if (pedeQtd()) {
        const f = abreForm(`<div class="gav-fn">${esc(nome || 'Produto ' + ean)}<small>${ean}</small></div>
          <div class="gav-q">${[1, 2, 3, 5, 6, 10, 12, 20].map(n => `<button type="button" data-n="${n}">${n}</button>`).join('')}</div>
          <div class="gav-fc"><label>Quantidade<input id="gfQ" inputmode="numeric" autocomplete="off" value="1"></label></div>
          <div class="gav-fb"><button data-x>Cancelar</button><button class="primary" data-ok>Adicionar</button></div>`,
          form => { const qtd = Number($('#gfQ', form).value); if (!Number.isInteger(qtd) || qtd < 1) { toast('Quantidade inválida', 'bad', 2500); return false; } if (!soma({ ean }, qtd)) return false; confirma(nome, ean); }, () => {});
        f.querySelectorAll('[data-n]').forEach(b => b.addEventListener('click', () => { $('#gfQ', f).value = b.dataset.n; f.querySelector('[data-ok]').click(); }));
        $('#gfQ', f).focus(); $('#gfQ', f).select();
        return;
      }
      if (soma({ ean }, 1)) confirma(nome, ean); else ctl.beep(false);
    };

    const montar = c2 => {
      ctl = c2;
      g = document.createElement('div');
      g.className = 'gav';
      g.innerHTML = `<div class="gav-bar"><button class="gav-abre" id="gavAbre" aria-expanded="false" aria-controls="gavC"><span class="gav-u" id="gavU"></span><span class="gav-t" id="gavT"></span><span class="gav-seta">${ico('chevron')}</span></button>
          <button class="gav-des" id="gavDes" aria-label="Desfazer última leitura">${ico('undo')}</button></div>
        <div class="gav-corpo" id="gavC" hidden>
          <div class="gav-op"><div class="seg" role="group" aria-label="Quantidade por leitura"><button id="gavUm" aria-pressed="${!pedeQtd()}">Somar 1</button><button id="gavPed" aria-pressed="${pedeQtd()}">Perguntar qtd</button></div></div>
          <div class="gav-mais"><span>Somar ao último:</span>${[2, 5, 10, 12].map(n => `<button data-mais="${n}">+${n}</button>`).join('')}</div>
          <div class="gav-lista" id="gavL"></div>
        </div>
        <div class="gav-form" id="gavF" hidden></div>`;
      c2.ov.appendChild(g);
      $('#gavAbre', g).addEventListener('click', () => { const c3 = $('#gavC', g), abre = c3.hidden; c3.hidden = !abre; $('#gavAbre', g).setAttribute('aria-expanded', abre); g.classList.toggle('aberta', abre); if (abre) lista(); });
      $('#gavDes', g).addEventListener('click', () => { if (desfaz()) { ctl.beep(false); resumo(); } });
      $('#gavUm', g).addEventListener('click', () => { lsSet('confPedeQtd', false); $('#gavUm', g).setAttribute('aria-pressed', 'true'); $('#gavPed', g).setAttribute('aria-pressed', 'false'); });
      $('#gavPed', g).addEventListener('click', () => { lsSet('confPedeQtd', true); $('#gavUm', g).setAttribute('aria-pressed', 'false'); $('#gavPed', g).setAttribute('aria-pressed', 'true'); });
      g.addEventListener('click', e => {
        const m = e.target.closest('[data-mais]');
        if (m) { if (!a.ultimo) { toast('Leia um produto antes', 'bad', 2000); return; } if (soma({ ean: a.ultimo.ean, lote: a.ultimo.lote, validade: a.ultimo.validade, endereco: a.ultimo.endereco }, +m.dataset.mais)) confirma(); return; }
        const gi = e.target.closest('.gi');
        if (gi) {
          const r = a.rows.find(x => x.cid === gi.dataset.c); if (!r || linhaDeOutro(r)) return;
          const vista = r.qtd, pend = pendCad()[correcaoDe(pendCad(), { conf: a.id, url: encodeURIComponent(r.cid), autorFila: op() })], mostrada = pend ? pend.body.qtd : vista;
          abreForm(`<div class="gav-fn">${esc(r.nome || r.ean)}<small>corrigir a quantidade desta linha</small></div><div class="gav-fc"><label>Quantidade<input id="gfQ" inputmode="numeric" value="${mostrada}"></label></div><div class="gav-fb"><button data-x>Cancelar</button><button class="primary" data-ok>Salvar</button></div>`,
            form => {
              const q = Number($('#gfQ', form).value); if (!Number.isInteger(q) || q < 1) { toast('Quantidade inválida', 'bad', 2500); return false; }
              r.qtd = q; r.t = Date.now(); a.histo = []; corrige({ conf: a.id, metodo: 'PUT', url: `/api/conferencias/${a.id}/itens/${encodeURIComponent(r.cid)}`, ean: r.ean, antes: { qtd: mostrada }, body: { qtd: q, operador: op(), edicao_id: uuid(), qtd_vista: vista, versao_vista: r.versao } }); desenha(); drena(); resumo();
            }, () => {});
          $('#gfQ', g).focus(); $('#gfQ', g).select();
        }
      });
      resumo();
    };

    cameraAberta = true;
    try { await Scanner.abrir({ titulo: nomeTipo(tipo), aceitar: 'ean', continuo: { montar, aoLer } }); }
    catch (er) { toast(er.message, 'bad', 6000); }
    finally { cameraAberta = false; desenha(); drena().then(async () => { if (ativo && ativo.id === a.id && pendDe(a.id).length) { await cadastraPendentes(); if (ativo && ativo.id === a.id) desenha(); } segueNoServidor(); }); }
  }

  // ---------- lista ----------
  async function lista(view) {
    ativo = null;
    const f = { tipo: lsGet('confFiltroTipo', ''), data: '', operador: '' };
    const filtros = () => new URLSearchParams(Object.entries(f).filter(([, v]) => v)).toString();
    view.innerHTML = `<div class="cf grid" style="gap:14px">
      <div class="card" id="cfNova" hidden><div class="head"><div><h2>Nova conferência</h2><div class="sub">Escolha o tipo</div></div><button class="icon subtle" id="cfNovaX" aria-label="Fechar">${ico('x')}</button></div>
        <div class="cf-tipos" id="cfTipos">${['RECEBIMENTO', 'VALIDADE', 'CONTAGEM'].map(t => `<button class="cf-tipo" data-t="${t}" aria-pressed="false"><b>${TIPOS[t].nome}</b><span class="small muted">${TIPOS[t].desc}</span></button>`).join('')}</div>
        <div class="f-wrap" id="cfNotaW" style="margin-top:14px"><label class="f" for="cfNota">Número da NF (opcional)</label><input id="cfNota" inputmode="numeric" autocomplete="off" maxlength="40"></div>
        <button class="primary big" id="cfComecar" disabled>Começar a bipar</button></div>
      <div class="off-prep"><button class="sm" id="offPrepC">${ico('download')} Preparar para o modo avião</button><span class="xs muted" id="offInfoC"></span></div>
      <div class="cf-bipa"><label class="f" for="cfBipa">Abrir pelo número</label><input id="cfBipa" autocomplete="off" inputmode="numeric" placeholder="Número (ex.: 44)"><span class="xs muted" id="cfBipaMsg"></span></div>
      <div class="cf-barra"><button class="primary" id="cfNovo">${ico('plus')} Nova conferência</button>
        <select id="cfFTipo" aria-label="Tipo"><option value="">Todos os tipos</option>${Object.keys(TIPOS).map(t => `<option value="${t}" ${f.tipo === t ? 'selected' : ''}>${TIPOS[t].nome}</option>`).join('')}</select>
        <input type="date" id="cfFData" aria-label="Dia"><select id="cfFOp" aria-label="Operador"><option value="">Todos os operadores</option></select></div>
      <div class="card" id="cfLista2"><div class="skeleton" style="height:80px"></div></div></div>`;
    const offInfo = () => { const p = Offline.pronto(); $('#offInfoC').textContent = p ? `Pronto: ${int(p.catalogo)} produtos neste aparelho` : 'Baixa os produtos para bipar sem internet (nomes e catálogo)'; };
    $('#offPrepC').addEventListener('click', async () => { $('#offPrepC').disabled = true; await Offline.preparar(); $('#offPrepC').disabled = false; offInfo(); });
    offInfo();
    let tipoNovo = null;
    const bipa = $('#cfBipa');
    bipa.addEventListener('keydown', async e => {                       // o leitor digita o código e termina com Enter
      if (e.key !== 'Enter') return;
      e.preventDefault();
      const m = /^\s*(?:CONF)?\s*(\d{1,9})\s*$/i.exec(bipa.value);
      if (!m) { $('#cfBipaMsg').textContent = 'Digite só o número da conferência (ex.: 44).'; bipa.select(); return; }
      try { await api('/api/conferencias/' + m[1]); location.hash = '#/conferencia/' + m[1]; }
      catch (er) { $('#cfBipaMsg').textContent = er.status === 404 ? 'Conferência ' + m[1] + ' não encontrada.' : er.message; bipa.select(); }
    });
    if (matchMedia('(pointer: fine)').matches) bipa.focus();             // no PC o cursor já fica pronto para o leitor
    $('#cfNovo').addEventListener('click', () => { $('#cfNova').hidden = !$('#cfNova').hidden; });
    $('#cfNovaX').addEventListener('click', () => { $('#cfNova').hidden = true; });
    $('#cfTipos').addEventListener('click', e => {
      const b = e.target.closest('[data-t]'); if (!b) return;
      tipoNovo = b.dataset.t;
      $$('#cfTipos .cf-tipo').forEach(x => x.setAttribute('aria-pressed', x === b));
      $('#cfComecar').disabled = false;
      $('#cfNotaW').hidden = tipoNovo !== 'RECEBIMENTO' && tipoNovo !== 'VALIDADE' && tipoNovo !== 'CONTAGEM';
    });
    $('#cfComecar').addEventListener('click', async () => {
      if (!tipoNovo) return;
      $('#cfComecar').disabled = true;
      const client_id = uuid(), nota = $('#cfNota').value.trim(), ts = agoraLojaISO();
      try {
        const c = await api('/api/conferencias', { method: 'POST', body: { tipo: tipoNovo, nota, client_id, operador: op(), ts }, tentativas: 0 });
        location.hash = '#/conferencia/' + c.id;
      } catch (e) {
        if (!e.rede) { toast(e.message, 'bad', 5000); $('#cfComecar').disabled = false; return; }
        // sem internet: a conferência nasce no aparelho e é criada no servidor quando a rede voltar
        const lid = 'L' + client_id.replace(/-/g, '').slice(0, 10);
        const c = { id: lid, tipo: tipoNovo, operador: op(), nota: nota || null, endereco: null, aberta_em: ts, fechada_em: null, aberta: true, itens: 0, linhas: 0, eans: 0, minutos: 0, processada: false };
        empilha({ conf: lid, criar: true, metodo: 'POST', url: '/api/conferencias', body: { tipo: tipoNovo, nota, client_id, operador: op(), ts } });
        lsSet('confCache:' + lid, { c, rows: [], nomes: {} });
        const ix = lsGet('confIndex', []); ix.unshift({ id: lid, tipo: tipoNovo, operador: op(), nota: nota || null, aberta_em: ts, fechada_em: null, itens: 0, eans: 0, linhas: 0, minutos: 0, aberta: true, processada: false }); lsSet('confIndex', ix.slice(0, 40));
        location.hash = '#/conferencia/' + lid;
      }
    });
    const ops = new Set([...(S.ops || []), op()].filter(Boolean).map(x => String(x).toUpperCase()));
    const linhaConf = c => `<a class="row click cf-row" href="#/conferencia/${c.id}" style="color:inherit">
          <span class="pill" style="${estadoCor(c)}">${estadoTxt(c)}${ehLocal(c.id) && !idServidor(c.id) ? ' · só neste aparelho' : temPend(c.id) ? ' · a enviar' : ''}</span>
          <div><div class="pname"><b>${esc(nomeTipo(c.tipo))}</b> <span class="muted">· ${esc(c.operador)}${c.nota ? ' · NF ' + esc(c.nota) : ''}</span></div>
            <div class="xs muted">${dataBr(c.aberta_em)} · ${hora(c.aberta_em)}${c.fechada_em ? ' às ' + hora(c.fechada_em) : ''} · ${durTxt(c.minutos)}</div></div>
          <div style="text-align:right"><b class="num">${int(c.itens)}</b> <span class="xs muted">${c.itens === 1 ? 'item' : 'itens'}</span><div class="xs muted">${pl(c.eans, 'EAN', 'EANs')}</div></div></a>`;
    const carrega = async () => {
      let rows, offline = false;
      try { rows = await api('/api/conferencias?' + filtros(), { tentativas: 0 }); }
      catch (e) {
        if (!e.rede) throw e;
        offline = true;                                                    // sem internet: mostra o que está neste aparelho
        rows = lsGet('confIndex', []).filter(x => (!f.tipo || x.tipo === f.tipo) && (!f.operador || String(x.operador).toUpperCase() === f.operador));
      }
      // conferências criadas offline que ainda não subiram aparecem no topo
      if (!offline) { const locais = lsGet('confIndex', []).filter(x => ehLocal(x.id) && !idServidor(x.id) && (!f.tipo || x.tipo === f.tipo)); rows = [...locais, ...rows]; }
      rows.forEach(r => ops.add(String(r.operador).toUpperCase()));
      const sel = $('#cfFOp'); sel.innerHTML = '<option value="">Todos os operadores</option>' + [...ops].sort().map(o => `<option ${f.operador === o ? 'selected' : ''}>${esc(o)}</option>`).join('');
      $('#cfLista2').innerHTML = (offline ? `<div class="callout warn" style="margin-bottom:10px">${ico('alert')}<div><b>Sem conexão.</b> Aparecem só as conferências deste aparelho; as demais voltam quando a internet voltar.</div></div>` : '') + (rows.length ? rows.map(linhaConf).join('') : '<p class="muted">Nenhuma conferência encontrada.</p>');
    };
    $('#cfFTipo').addEventListener('change', e => { f.tipo = e.target.value; lsSet('confFiltroTipo', f.tipo); carrega(); });
    $('#cfFData').addEventListener('change', e => { f.data = e.target.value; carrega(); });
    $('#cfFOp').addEventListener('change', e => { f.operador = e.target.value; carrega(); });
    await carrega();
  }

  // ---------- cartão "Hoje" da Visão geral ----------
  async function cartaoHoje(el) {
    if (!el) return;
    try {
      const h = await api('/api/conferencias/hoje');
      const cel = (n, rot, href) => `<a class="hoje-c" href="${href}"><b class="num">${int(n)}</b><span class="xs muted">${rot}</span></a>`;
      el.innerHTML = `<div class="card reveal"><div class="head"><h2>Hoje</h2><span class="sub">o que já foi feito no dia</span></div>
        <div class="hoje">${cel(h.rondas, h.rondas === 1 ? 'ronda' : 'rondas', '#/coletor')}${cel(h.conferencias, h.conferencias === 1 ? 'conferência' : 'conferências', '#/conferencias')}${cel(h.auditorias, h.auditorias === 1 ? 'auditoria' : 'auditorias', '#/coletor')}</div>
        ${h.abertas ? `<div class="xs muted" style="margin-top:8px">${pl(h.abertas, 'conferência aberta', 'conferências abertas')} · <a href="#/conferencias">ver</a></div>` : ''}${h.a_processar ? `<div class="xs muted" style="margin-top:6px"><b style="color:var(--warn)">${pl(h.a_processar, 'conferência finalizada', 'conferências finalizadas')}</b> esperando processar no sistema da loja · <a href="#/conferencias">ver</a></div>` : ''}</div>`;
    } catch { el.innerHTML = ''; }
  }

  // ---------- ronda do dia: o coletor chama ao encerrar o turno ----------
  const rondasPend = () => lsGet('confRondas', []);
  let enviandoRondas = false;
  async function enviaRondas() {
    if (typeof S !== 'undefined' && S.confirmando) return;
    if (enviandoRondas) return;
    enviandoRondas = true;
    try {
      for (const b of rondasPend()) {
        if (!minha({ autorFila: b.operador })) continue;
        try { await api('/api/conferencias/ronda', { method: 'POST', body: b, tentativas: 0, operadorFila: b.operador, semRedirect: true }); lsSet('confRondas', rondasPend().filter(x => x.client_id !== b.client_id)); }
        catch (e) {
          if (!Fila.adiavel(e)) toast('Resumo de ronda não confirmado. ' + e.message, 'bad', 5000);
          break;
        }
      }
    } finally { enviandoRondas = false; if (typeof Fila !== 'undefined') Fila.atualiza(); }
  }
  function registrarRonda(turno, operador) {
    if (!turno || !turno.fim) return;
    const client_id = 'turno-' + turno.criado;
    if (rondasPend().some(x => x.client_id === client_id)) return enviaRondas();
    lsSet('confRondas', [...rondasPend(), { client_id, inicio: turno.criado, fim: turno.fim, feitos: turno.itens.filter(i => i.feito).length, total: turno.n, operador }]);
    return enviaRondas();
  }
  window.addEventListener('online', () => { enviaRondas(); drena(); });
  setInterval(() => { enviaRondas(); if (fila().length) drena(); }, 20000);
  setTimeout(() => { enviaRondas(); if (fila().length) drena(); }, 3000);

  return { burst, lista, cartaoHoje, registrarRonda, sincronizar: () => Promise.all([enviaRondas(), drena()]) };
})();
