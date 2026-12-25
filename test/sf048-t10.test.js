'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ler = a => fs.readFileSync(path.join(__dirname, '../public', a), 'utf8');

const respira = () => new Promise(r => setImmediate(r));
const erroCam = name => Object.assign(new Error('mensagem em inglês do navegador'), { name });

// Scanner com tela e câmera de mentira. `camera` faz o papel do getUserMedia.
function scanner({ camera, app = false, seguro = true, semApi = false, nativo = true, formatos = ['ean_13'] } = {}) {
  const ouvintes = { window: {}, document: {} };
  const alvo = q => ({
    addEventListener: (t, f) => { (ouvintes[q][t] ||= new Set()).add(f); },
    removeEventListener: (t, f) => ouvintes[q][t]?.delete(f),
  });
  const emite = (q, t, e = {}) => [...(ouvintes[q][t] || [])].forEach(f => f(e));
  const el = () => ({ classList: { add() {}, remove() {}, toggle() {} }, style: {}, remove() {} });
  const nos = { video: { ...el(), readyState: 0, play: async () => {} }, '#scMsg': el(), '#scX': el(), '#scTorch': el() };
  const faixa = { paradas: 0, stop() { this.paradas++; } };
  const stream = { getTracks: () => [faixa], getVideoTracks: () => [faixa] };
  const pedidos = [], leitores = [];
  const getUserMedia = c => { pedidos.push(c); return camera ? camera(stream) : Promise.resolve(stream); };
  class BarcodeDetector { static async getSupportedFormats() { if (!formatos) throw new Error('serviço ausente'); return formatos; } async detect() { return []; } }
  class Leitor {
    constructor() { this.zerado = 0; leitores.push(this); }
    reset() { this.zerado++; }
    // como o ZXing de verdade: decodeFromConstraints abre a câmera por conta própria
    async decodeFromConstraints(c, v) { const s = await getUserMedia(c); v.srcObject = s; }
    async decodeFromStream(s, v) { v.srcObject = s; }
    decodeContinuously() {}
  }
  const ZXing = { BrowserMultiFormatReader: Leitor, DecodeHintType: {}, BarcodeFormat: {} };
  const window = { ...alvo('window'), ZXing, isSecureContext: seguro, ...(app ? { SFApp: {} } : {}), ...(nativo ? { BarcodeDetector } : {}) };
  const temporizadores = [];
  const ctx = vm.createContext({
    window, BarcodeDetector,
    navigator: semApi ? {} : { mediaDevices: { getUserMedia } },
    document: { ...alvo('document'), createElement: el, body: { appendChild() {}, style: {} } },
    $: s => nos[s], esc: String, ico: () => '', toast: () => {},
    setTimeout: (f, ms) => temporizadores.push({ f, ms }), requestAnimationFrame: () => 1, cancelAnimationFrame: () => {},
  });
  const S = vm.runInContext(ler('scanner.js') + '\nScanner;', ctx);
  return { S, nos, faixa, stream, pedidos, leitores, ouvintes, emite, temporizadores };
}

const falhaDe = async opcoes => {
  const t = scanner(opcoes);
  const erro = await t.S.abrir().then(() => null, e => e);
  assert.ok(erro, 'devia ter falhado');
  assert.doesNotMatch(erro.message, /vercel|inglês/i);
  assert.match(erro.message, /digitar o código\.$/);
  return erro.message;
};

for (const nativo of [true, false]) {
  const leitor = nativo ? 'leitor nativo' : 'ZXing';
  test(`${leitor}: permissão negada diz onde liberar, no app e no navegador`, async () => {
    const camera = () => Promise.reject(erroCam('NotAllowedError'));
    assert.match(await falhaDe({ camera, nativo, app: true }), /Configurações do Android, Aplicativos, StockFlow, Permissões, Câmera/);
    const web = await falhaDe({ camera, nativo });
    assert.match(web, /cadeado ao lado do endereço/);
    assert.doesNotMatch(web, /Android/);
  });

  test(`${leitor}: sem câmera, câmera ocupada e erro desconhecido`, async () => {
    const com = name => falhaDe({ nativo, camera: () => Promise.reject(erroCam(name)) });
    assert.match(await com('NotFoundError'), /Nenhuma câmera/);
    assert.match(await com('NotReadableError'), /outro aplicativo/);
    assert.match(await com('QualquerOutroError'), /Não consegui abrir a câmera/);
  });

  test(`${leitor}: fechar antes de responder à permissão encerra a trilha`, async () => {
    let libera;
    const t = scanner({ nativo, camera: s => new Promise(r => { libera = () => r(s); }) });
    const p = t.S.abrir();
    await respira();
    t.nos['#scX'].onclick();
    assert.equal(await p, null);
    libera(); await respira(); await respira();
    assert.ok(t.faixa.paradas > 0, 'a câmera ficou ligada');
  });

  test(`${leitor}: fechar, Esc e troca de tela encerram a trilha e soltam os ouvintes`, async () => {
    for (const fecha of [t => t.nos['#scX'].onclick(), t => t.emite('document', 'keydown', { key: 'Escape' }), t => t.emite('window', 'hashchange')]) {
      const t = scanner({ nativo });
      let fim = 'aberto';
      t.S.abrir().then(v => { fim = v; });
      await respira(); await respira();
      fecha(t); await respira();
      assert.equal(fim, null);
      assert.ok(t.faixa.paradas > 0);
      assert.equal(t.ouvintes.window.hashchange?.size || 0, 0);
      assert.equal(t.ouvintes.document.keydown?.size || 0, 0);
    }
  });
}

test('erro depois de a câmera abrir encerra a trilha', async () => {
  const t = scanner();
  t.nos.video.play = () => Promise.reject(erroCam('AbortError'));
  await assert.rejects(t.S.abrir(), /digitar o código\.$/);
  assert.ok(t.faixa.paradas > 0);
});

test('o plano B usa o mesmo vídeo, sem abrir a câmera outra vez', async () => {
  const t = scanner();
  t.S.abrir();
  await respira(); await respira();
  t.temporizadores.find(x => x.ms === 3500).f();
  await respira(); await respira();
  assert.equal(t.leitores.length, 1);
  assert.equal(t.pedidos.length, 1);
});

test('endereço sem proteção (HTTP) e aparelho sem suporte a câmera', async () => {
  assert.match(await falhaDe({ semApi: true, seguro: false }), /sem proteção \(HTTP\)/);
  assert.match(await falhaDe({ semApi: true }), /não permite usar a câmera/);
});

test('folha: dois caminhos, tirar foto e galeria, com o mesmo tratamento do arquivo', async () => {
  const eventos = {}, raiz = { innerHTML: '', addEventListener: (t, f) => { eventos[t] = f; } }, lidos = [];
  const ctx = vm.createContext({
    $: () => raiz, uuid: () => '1', ico: () => '', esc: String,
    URL: { createObjectURL: a => { lidos.push(a.name); return 'blob:x'; }, revokeObjectURL() {} },
    Image: class { set src(_) { this.onerror(); } },
  });
  vm.runInContext(ler('folha.js') + '\nFolha;', ctx).ligar();
  const tela = raiz.innerHTML;
  assert.match(tela, /for="folhaCam"[^>]*>[^<]*Tirar foto</);
  assert.match(tela, /for="folhaArq"[^>]*>[^<]*Escolher da galeria</);
  assert.match(tela, /id="folhaCam"[^>]*accept="image\/\*"[^>]*capture="environment"/);
  assert.doesNotMatch(tela.match(/<input[^>]*id="folhaArq"[^>]*>/)[0], /capture/);
  for (const id of ['folhaCam', 'folhaArq']) eventos.change({ target: { id, files: [{ name: id }], dataset: {} } });
  await respira();
  assert.deepEqual(lidos, ['folhaCam', 'folhaArq']);
});

test('leitor nativo que existe e não lê nada (WebView sem o serviço) passa para o ZXing', async () => {
  for (const formatos of [[], ['aztec'], null]) {
    const t = scanner({ formatos }); const fim = t.S.abrir();
    for (let i = 0; i < 6; i++) await respira();
    assert.equal(t.leitores.length, 1, String(formatos)); assert.equal(t.pedidos.length, 1);
    t.nos['#scX'].onclick(); assert.equal(await fim, null); assert.ok(t.faixa.paradas >= 1);
  }
});
