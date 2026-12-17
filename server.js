// Controle de bipagem da expedição - Refer Comércio
// Bipe 1 (impressão) -> Bipe 2 (doca) -> pendências antes da coleta, com conferência no Mercado Livre.
const express = require('express');
const crypto = require('crypto');
const path = require('path');
const fs = require('fs');
const { DatabaseSync } = require('node:sqlite'); // SQLite embutido no Node, sem compilação

const PORT = process.env.PORT || 3000;
const DB_PATH = process.env.DB_PATH || path.join(__dirname, 'data', 'bipagem.db');
const SESSION_SECRET = process.env.SESSION_SECRET || 'troque-este-segredo';
const ADMIN_NOME = process.env.ADMIN_NOME || 'admin';
const ADMIN_PIN = process.env.ADMIN_PIN || '1234';
const ML_CLIENT_ID = process.env.ML_CLIENT_ID || '';
const ML_CLIENT_SECRET = process.env.ML_CLIENT_SECRET || '';
const BASE_URL = (process.env.BASE_URL || `http://localhost:${PORT}`).replace(/\/$/, '');
const CONTAS = (process.env.CONTAS || 'refer1,refer2').split(',').map((s) => s.trim()).filter(Boolean);
// Sem credenciais do ML o sistema roda em modo simulado (dados de exemplo).
const SIMULADO = process.env.MODO_SIMULADO === '1' || !ML_CLIENT_ID || !ML_CLIENT_SECRET;
const TZ = 'America/Sao_Paulo';

fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
const db = new DatabaseSync(DB_PATH);
db.exec('PRAGMA journal_mode = WAL');
db.exec(`
CREATE TABLE IF NOT EXISTS usuarios (id INTEGER PRIMARY KEY, nome TEXT UNIQUE NOT NULL, pin_hash TEXT NOT NULL, admin INTEGER DEFAULT 0);
CREATE TABLE IF NOT EXISTS contas_ml (conta TEXT PRIMARY KEY, ml_user_id TEXT, access_token TEXT, refresh_token TEXT, expira_em INTEGER);
CREATE TABLE IF NOT EXISTS etiquetas (
  envio_id TEXT PRIMARY KEY, conta TEXT, venda_id TEXT, produto TEXT, status TEXT NOT NULL,
  impressa_em TEXT, impressa_por TEXT, doca_em TEXT, doca_por TEXT,
  cancelada_em TEXT, devolvida_em TEXT, devolvida_por TEXT, coletada_em TEXT,
  ml_status TEXT, ml_conferido_em TEXT);
CREATE TABLE IF NOT EXISTS eventos (id INTEGER PRIMARY KEY, envio_id TEXT, tipo TEXT, usuario TEXT, em TEXT, detalhe TEXT);
CREATE INDEX IF NOT EXISTS idx_etq_status ON etiquetas(status, conta);
`);

const hashPin = (pin) => crypto.createHash('sha256').update(SESSION_SECRET + ':' + String(pin)).digest('hex');
if (!db.prepare('SELECT 1 FROM usuarios WHERE admin = 1').get()) {
  db.prepare('INSERT OR REPLACE INTO usuarios (nome, pin_hash, admin) VALUES (?, ?, 1)').run(ADMIN_NOME, hashPin(ADMIN_PIN));
}

const agora = () => new Date().toISOString();
const diaSP = (iso) => new Date(iso).toLocaleDateString('sv-SE', { timeZone: TZ });
const registrar = (envio, tipo, usuario, detalhe) =>
  db.prepare('INSERT INTO eventos (envio_id, tipo, usuario, em, detalhe) VALUES (?, ?, ?, ?, ?)').run(envio, tipo, usuario, agora(), detalhe || null);

// ---------- sessão (cookie assinado) ----------
const assinar = (txt) => crypto.createHmac('sha256', SESSION_SECRET).update(txt).digest('base64url');
function criarSessao(res, u) {
  const corpo = Buffer.from(JSON.stringify({ nome: u.nome, admin: !!u.admin, exp: Date.now() + 14 * 3600e3 })).toString('base64url');
  const seguro = BASE_URL.startsWith('https') ? '; Secure' : '';
  res.setHeader('Set-Cookie', `sessao=${corpo}.${assinar(corpo)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=50400${seguro}`);
}
function lerSessao(req) {
  const m = /(?:^|;\s*)sessao=([^;]+)/.exec(req.headers.cookie || '');
  if (!m) return null;
  const [corpo, sig] = m[1].split('.');
  if (!corpo || !sig) return null;
  const esperado = assinar(corpo);
  if (sig.length !== esperado.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(esperado))) return null;
  try {
    const s = JSON.parse(Buffer.from(corpo, 'base64url').toString());
    return s.exp > Date.now() ? s : null;
  } catch { return null; }
}
const exigeLogin = (req, res, next) => { req.usuario = lerSessao(req); req.usuario ? next() : res.status(401).json({ erro: 'Faça login.' }); };
const exigeAdmin = (req, res, next) => { req.usuario = lerSessao(req); req.usuario && req.usuario.admin ? next() : res.status(403).json({ erro: 'Somente gestor.' }); };

// ---------- Mercado Livre ----------
async function tokenDa(conta) {
  const c = db.prepare('SELECT * FROM contas_ml WHERE conta = ?').get(conta);
  if (!c || !c.refresh_token) return null;
  if (c.expira_em > Date.now() + 60e3) return c.access_token;
  const r = await fetch('https://api.mercadolibre.com/oauth/token', {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
    body: new URLSearchParams({ grant_type: 'refresh_token', client_id: ML_CLIENT_ID, client_secret: ML_CLIENT_SECRET, refresh_token: c.refresh_token }),
  });
  if (!r.ok) { console.error('Falha ao renovar token', conta, r.status); return null; }
  const t = await r.json();
  db.prepare('UPDATE contas_ml SET access_token = ?, refresh_token = ?, expira_em = ? WHERE conta = ?')
    .run(t.access_token, t.refresh_token || c.refresh_token, Date.now() + t.expires_in * 1000, conta);
  return t.access_token;
}
async function mlGet(conta, caminho, formatoNovo = true) {
  const token = await tokenDa(conta);
  if (!token) return { ok: false, status: 0 };
  const headers = { authorization: 'Bearer ' + token };
  if (formatoNovo) headers['x-format-new'] = 'true';
  const r = await fetch('https://api.mercadolibre.com' + caminho, { headers });
  return { ok: r.ok, status: r.status, dados: r.ok ? await r.json() : null };
}
const descreverItens = (itens) => (itens || []).map((i) => (i.quantity > 1 ? i.quantity + 'x ' : '') + (i.description || (i.item && i.item.title) || '')).filter(Boolean).join(' + ');
// Venda e produto de um envio: o formato novo do envio não traz o número da venda,
// então busca nos itens do envio e, se preciso, no formato antigo e no pedido.
async function vendaEProduto(conta, envioId, s) {
  let vendaId = s.order_id || null, produto = '';
  const itens = await mlGet(conta, '/shipments/' + encodeURIComponent(envioId) + '/items');
  if (itens.ok && Array.isArray(itens.dados) && itens.dados.length) {
    vendaId = vendaId || itens.dados[0].order_id || null;
    produto = descreverItens(itens.dados);
  }
  if (!vendaId || !produto) {
    const antigo = await mlGet(conta, '/shipments/' + encodeURIComponent(envioId), false);
    if (antigo.ok) {
      vendaId = vendaId || antigo.dados.order_id || null;
      produto = produto || descreverItens(antigo.dados.shipping_items);
    }
  }
  let vendaCancelada = false;
  if (vendaId) {
    const ped = await mlGet(conta, '/orders/' + encodeURIComponent(vendaId));
    if (ped.ok) {
      vendaCancelada = ped.dados.status === 'cancelled';
      produto = produto || descreverItens(ped.dados.order_items);
    }
  }
  return { vendaId: vendaId ? String(vendaId) : null, produto, vendaCancelada };
}
const PRODUTOS_EXEMPLO = ['Aspirador 80 L 2400 W', 'Motor monofásico 1 cv', 'Inversora de solda 160 A', 'Compressor 10 pés 100 L', 'Furadeira de impacto 1/2"', 'Lavadora de alta pressão'];

// Devolve { encontrada, conta, venda_id, produto, cancelada, ml_status } para um número de envio.
async function consultarEnvio(envioId, contaPreferida) {
  if (SIMULADO) {
    const n = Number(envioId.slice(-4)) || 0;
    return { encontrada: true, conta: contaPreferida, venda_id: '2000' + envioId.slice(-6), produto: PRODUTOS_EXEMPLO[n % PRODUTOS_EXEMPLO.length] + ' (exemplo)',
      cancelada: envioId.endsWith('99'), ml_status: envioId.endsWith('99') ? 'cancelled' : 'ready_to_ship' };
  }
  const ordem = [contaPreferida, ...CONTAS.filter((c) => c !== contaPreferida)];
  let algumaConectada = false;
  for (const conta of ordem) {
    const env = await mlGet(conta, '/shipments/' + encodeURIComponent(envioId));
    if (env.status !== 0) algumaConectada = true;
    if (!env.ok) continue;
    const s = env.dados;
    const v = await vendaEProduto(conta, envioId, s);
    return { encontrada: true, conta, venda_id: v.vendaId, produto: v.produto, cancelada: s.status === 'cancelled' || v.vendaCancelada,
      ml_status: s.status + (s.substatus ? '/' + s.substatus : '') };
  }
  return { encontrada: false, semConexao: !algumaConectada };
}

// A etiqueta traz o envio em código de barras (só números) ou em QR (JSON com "id").
function extrairEnvio(codigo) {
  const txt = String(codigo || '').trim();
  try { const j = JSON.parse(txt); if (j && j.id) return String(j.id).replace(/\D/g, ''); } catch {}
  const m = txt.match(/\d{8,}/);
  return m ? m[0] : null;
}

// ---------- app ----------
const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

app.post('/api/login', (req, res) => {
  const { nome, pin } = req.body || {};
  const u = db.prepare('SELECT * FROM usuarios WHERE lower(nome) = lower(?)').get(String(nome || '').trim());
  if (!u || u.pin_hash !== hashPin(pin)) return res.status(401).json({ erro: 'Nome ou PIN incorreto.' });
  criarSessao(res, u);
  res.json({ nome: u.nome, admin: !!u.admin });
});
app.post('/api/logout', (req, res) => { res.setHeader('Set-Cookie', 'sessao=; Path=/; Max-Age=0'); res.json({ ok: true }); });
app.get('/api/eu', exigeLogin, (req, res) => {
  const conectadas = db.prepare('SELECT conta FROM contas_ml WHERE refresh_token IS NOT NULL').all().map((c) => c.conta);
  res.json({ nome: req.usuario.nome, admin: req.usuario.admin, contas: CONTAS, conectadas, simulado: SIMULADO });
});

app.get('/api/usuarios', exigeAdmin, (req, res) => res.json(db.prepare('SELECT nome, admin FROM usuarios ORDER BY nome').all()));
app.post('/api/usuarios', exigeAdmin, (req, res) => {
  const { nome, pin, admin } = req.body || {};
  if (!nome || !/^\d{4,8}$/.test(String(pin || ''))) return res.status(400).json({ erro: 'Informe nome e PIN de 4 a 8 números.' });
  db.prepare('INSERT INTO usuarios (nome, pin_hash, admin) VALUES (?, ?, ?) ON CONFLICT(nome) DO UPDATE SET pin_hash = excluded.pin_hash, admin = excluded.admin')
    .run(String(nome).trim(), hashPin(pin), admin ? 1 : 0);
  res.json({ ok: true });
});

app.post('/api/bipe', exigeLogin, async (req, res) => {
  try {
    const { etapa, codigo } = req.body || {};
    const conta = CONTAS.includes(req.body && req.body.conta) ? req.body.conta : CONTAS[0];
    const quem = req.usuario.nome;
    const envio = extrairEnvio(codigo);
    if (!envio) return res.json({ resultado: 'invalido', mensagem: 'Código não reconhecido como etiqueta.' });
    if (!['impressao', 'doca'].includes(etapa)) return res.status(400).json({ erro: 'Etapa inválida.' });

    const atual = db.prepare('SELECT * FROM etiquetas WHERE envio_id = ?').get(envio);
    const ml = await consultarEnvio(envio, (atual && atual.conta) || conta);
    if (!ml.encontrada && !atual) {
      return res.json({ resultado: 'nao_encontrada', envio_id: envio,
        mensagem: ml.semConexao ? 'Nenhuma conta do ML conectada. Avise o gestor.' : 'Envio não encontrado nas contas do ML.' });
    }
    const base = { envio_id: envio, conta: ml.conta || (atual && atual.conta) || conta, venda_id: ml.venda_id || (atual && atual.venda_id) || null,
      produto: ml.produto || (atual && atual.produto) || '' };

    if (ml.encontrada && ml.cancelada) {
      if (!atual) {
        const col = etapa === 'doca' ? 'doca' : 'impressa';
        db.prepare(`INSERT INTO etiquetas (envio_id, conta, venda_id, produto, status, ${col}_em, ${col}_por, cancelada_em, ml_status) VALUES (?,?,?,?,?,?,?,?,?)`)
          .run(envio, base.conta, base.venda_id, base.produto, 'cancelada', agora(), quem, agora(), ml.ml_status);
      } else if (!['cancelada', 'devolvida'].includes(atual.status)) {
        db.prepare("UPDATE etiquetas SET status = 'cancelada', cancelada_em = ?, ml_status = ? WHERE envio_id = ?").run(agora(), ml.ml_status, envio);
      }
      registrar(envio, 'alerta_cancelada', quem, etapa);
      const e = db.prepare('SELECT * FROM etiquetas WHERE envio_id = ?').get(envio);
      return res.json({ resultado: 'cancelada', ...base, impressa_em: e.impressa_em, cancelada_em: e.cancelada_em, ja_devolvida: e.status === 'devolvida' });
    }

    if (etapa === 'impressao') {
      if (atual) return res.json({ resultado: 'duplicada', ...base, mensagem: `Já bipada por ${atual.impressa_por} (${atual.status}).`, impressa_em: atual.impressa_em });
      db.prepare('INSERT INTO etiquetas (envio_id, conta, venda_id, produto, status, impressa_em, impressa_por, ml_status) VALUES (?,?,?,?,?,?,?,?)')
        .run(envio, base.conta, base.venda_id, base.produto, 'aberta', agora(), quem, ml.ml_status || null);
      registrar(envio, 'bipe_impressao', quem);
      return res.json({ resultado: 'ok', ...base });
    }

    // doca
    if (atual && ['pronta', 'coletada'].includes(atual.status)) {
      return res.json({ resultado: 'duplicada', ...base, mensagem: `Já bipada na doca por ${atual.doca_por}.` });
    }
    if (!atual) {
      db.prepare('INSERT INTO etiquetas (envio_id, conta, venda_id, produto, status, doca_em, doca_por, ml_status) VALUES (?,?,?,?,?,?,?,?)')
        .run(envio, base.conta, base.venda_id, base.produto, 'pronta', agora(), quem, ml.ml_status || null);
      registrar(envio, 'bipe_doca', quem, 'sem bipe de impressão');
      return res.json({ resultado: 'ok', ...base, aviso: 'Esta etiqueta não tinha bipe de impressão.' });
    }
    db.prepare("UPDATE etiquetas SET status = 'pronta', doca_em = ?, doca_por = ?, ml_status = ? WHERE envio_id = ?").run(agora(), quem, ml.ml_status || atual.ml_status, envio);
    registrar(envio, 'bipe_doca', quem);
    res.json({ resultado: 'ok', ...base });
  } catch (e) {
    console.error(e);
    res.status(500).json({ erro: 'Falha ao consultar. Tente de novo.' });
  }
});

app.post('/api/devolver', exigeLogin, (req, res) => {
  const envio = String((req.body && req.body.envio_id) || '');
  const r = db.prepare("UPDATE etiquetas SET status = 'devolvida', devolvida_em = ?, devolvida_por = ? WHERE envio_id = ? AND status = 'cancelada'").run(agora(), req.usuario.nome, envio);
  if (r.changes) registrar(envio, 'devolvida_estoque', req.usuario.nome);
  res.json({ ok: r.changes > 0 });
});

app.get('/api/resumo', exigeLogin, (req, res) => {
  const conta = CONTAS.includes(req.query.conta) ? req.query.conta : CONTAS[0];
  const hoje = diaSP(agora());
  const linhas = db.prepare("SELECT * FROM etiquetas WHERE conta = ? AND status IN ('aberta','pronta','cancelada') ORDER BY impressa_em").all(conta);
  const abertas = linhas.filter((l) => l.status === 'aberta');
  const doDia = (l) => l.impressa_em && diaSP(l.impressa_em) === hoje;
  const devolvidasHoje = db.prepare("SELECT * FROM etiquetas WHERE conta = ? AND status = 'devolvida'").all(conta).filter((l) => diaSP(l.devolvida_em) === hoje);
  res.json({
    conta, hoje,
    prontas: linhas.filter((l) => l.status === 'pronta'),
    abertas_hoje: abertas.filter(doDia),
    abertas_anteriores: abertas.filter((l) => !doDia(l)).map((l) => ({ ...l, dias: Math.max(1, Math.round((new Date(hoje) - new Date(diaSP(l.impressa_em))) / 864e5)) })),
    canceladas: linhas.filter((l) => l.status === 'cancelada'),
    devolvidas_hoje: devolvidasHoje,
  });
});

app.post('/api/fechar-coleta', exigeLogin, (req, res) => {
  const conta = CONTAS.includes(req.body && req.body.conta) ? req.body.conta : CONTAS[0];
  const prontas = db.prepare("SELECT envio_id FROM etiquetas WHERE conta = ? AND status = 'pronta'").all(conta);
  const quando = agora();
  db.exec('BEGIN');
  try {
    for (const p of prontas) {
      db.prepare("UPDATE etiquetas SET status = 'coletada', coletada_em = ? WHERE envio_id = ?").run(quando, p.envio_id);
      registrar(p.envio_id, 'coleta_fechada', req.usuario.nome);
    }
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
  res.json({ coletadas: prontas.length });
});

app.get('/api/historico', exigeAdmin, (req, res) => {
  const dias = Math.min(90, Math.max(1, Number(req.query.dias) || 7));
  const desde = new Date(Date.now() - dias * 864e5).toISOString();
  const etiquetas = db.prepare('SELECT * FROM etiquetas WHERE COALESCE(impressa_em, doca_em) >= ? ORDER BY COALESCE(impressa_em, doca_em) DESC LIMIT 2000').all(desde);
  const alertas = db.prepare("SELECT * FROM eventos WHERE tipo = 'alerta_cancelada' AND em >= ? ORDER BY em DESC LIMIT 500").all(desde);
  res.json({ etiquetas, alertas });
});

app.get('/api/diag/envio/:id', exigeAdmin, async (req, res) => {
  const id = encodeURIComponent(String(req.params.id).replace(/\D/g, ''));
  const resumo = (r) => ({ http: r.status, chaves: r.dados && !Array.isArray(r.dados) ? Object.keys(r.dados) : undefined, lista: Array.isArray(r.dados) ? r.dados.length : undefined,
    chaves_item: Array.isArray(r.dados) && r.dados[0] ? Object.keys(r.dados[0]) : undefined });
  const saida = {};
  for (const conta of CONTAS) {
    const novo = await mlGet(conta, '/shipments/' + id);
    if (novo.status === 0) { saida[conta] = 'não conectada'; continue; }
    const itens = await mlGet(conta, '/shipments/' + id + '/items');
    const antigo = await mlGet(conta, '/shipments/' + id, false);
    const vendaId = (novo.dados && novo.dados.order_id) || (Array.isArray(itens.dados) && itens.dados[0] && itens.dados[0].order_id) || (antigo.dados && antigo.dados.order_id);
    const ped = vendaId ? await mlGet(conta, '/orders/' + vendaId) : { status: null };
    saida[conta] = {
      envio_novo: { ...resumo(novo), status: novo.dados && novo.dados.status, substatus: novo.dados && novo.dados.substatus, order_id: novo.dados && novo.dados.order_id },
      itens: { ...resumo(itens), descricao: Array.isArray(itens.dados) ? descreverItens(itens.dados) : undefined },
      envio_antigo: { ...resumo(antigo), order_id: antigo.dados && antigo.dados.order_id, itens: antigo.dados ? descreverItens(antigo.dados.shipping_items) : undefined },
      pedido: { http: ped.status, status: ped.dados && ped.dados.status, itens: ped.dados ? descreverItens(ped.dados.order_items) : undefined },
    };
  }
  res.json(saida);
});

// ---------- conexão das contas do ML (gestor) ----------
app.get('/ml/conectar', exigeAdmin, (req, res) => {
  if (!ML_CLIENT_ID) return res.status(400).send('Configure ML_CLIENT_ID e ML_CLIENT_SECRET.');
  const conta = CONTAS.includes(req.query.conta) ? req.query.conta : null;
  if (!conta) return res.status(400).send('Conta inválida.');
  const estado = conta + '.' + assinar('ml:' + conta);
  res.redirect('https://auth.mercadolivre.com.br/authorization?response_type=code&client_id=' + encodeURIComponent(ML_CLIENT_ID) +
    '&redirect_uri=' + encodeURIComponent(BASE_URL + '/ml/callback') + '&state=' + encodeURIComponent(estado));
});
app.get('/ml/callback', async (req, res) => {
  const [conta, sig] = String(req.query.state || '').split('.');
  if (!CONTAS.includes(conta) || sig !== assinar('ml:' + conta) || !req.query.code) return res.status(400).send('Autorização inválida.');
  const r = await fetch('https://api.mercadolibre.com/oauth/token', {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
    body: new URLSearchParams({ grant_type: 'authorization_code', client_id: ML_CLIENT_ID, client_secret: ML_CLIENT_SECRET, code: String(req.query.code), redirect_uri: BASE_URL + '/ml/callback' }),
  });
  if (!r.ok) return res.status(502).send('O Mercado Livre recusou a autorização (' + r.status + ').');
  const t = await r.json();
  db.prepare('INSERT INTO contas_ml (conta, ml_user_id, access_token, refresh_token, expira_em) VALUES (?,?,?,?,?) ON CONFLICT(conta) DO UPDATE SET ml_user_id = excluded.ml_user_id, access_token = excluded.access_token, refresh_token = excluded.refresh_token, expira_em = excluded.expira_em')
    .run(conta, String(t.user_id || ''), t.access_token, t.refresh_token, Date.now() + t.expires_in * 1000);
  res.redirect('/#painel');
});

// ---------- reconferência automática ----------
// A cada 5 min: etiquetas abertas/prontas que foram canceladas viram alerta; coletadas são conferidas no ML.
async function reconferir() {
  if (SIMULADO) return;
  const pend = db.prepare("SELECT * FROM etiquetas WHERE status IN ('aberta','pronta') OR (status = 'coletada' AND ml_conferido_em IS NULL)").all();
  for (const e of pend) {
    try {
      const ml = await consultarEnvio(e.envio_id, e.conta);
      if (!ml.encontrada) continue;
      if (e.status !== 'coletada' && ml.cancelada) {
        db.prepare("UPDATE etiquetas SET status = 'cancelada', cancelada_em = ?, ml_status = ? WHERE envio_id = ?").run(agora(), ml.ml_status, e.envio_id);
        registrar(e.envio_id, 'cancelada_detectada', 'sistema', 'estava ' + e.status);
      } else if (e.status === 'coletada') {
        const saiu = /^(shipped|delivered|not_delivered)/.test(ml.ml_status) || /picked_up|in_hub|in_packing_list/.test(ml.ml_status);
        if (saiu) db.prepare('UPDATE etiquetas SET ml_conferido_em = ?, ml_status = ? WHERE envio_id = ?').run(agora(), ml.ml_status, e.envio_id);
        else if (Date.now() - new Date(e.coletada_em).getTime() > 24 * 3600e3) {
          db.prepare("UPDATE etiquetas SET status = 'divergente', ml_status = ? WHERE envio_id = ?").run(ml.ml_status, e.envio_id);
          registrar(e.envio_id, 'divergencia_coleta', 'sistema', 'ML não registrou a coleta em 24 h');
        }
      } else if (ml.ml_status !== e.ml_status) {
        db.prepare('UPDATE etiquetas SET ml_status = ? WHERE envio_id = ?').run(ml.ml_status, e.envio_id);
      }
    } catch (err) { console.error('reconferir', e.envio_id, err.message); }
  }
}
setInterval(() => reconferir().catch((e) => console.error(e)), 5 * 60e3).unref();

app.listen(PORT, () => console.log(`Bipagem da expedição em ${BASE_URL} ${SIMULADO ? '(MODO SIMULADO)' : ''}`));
