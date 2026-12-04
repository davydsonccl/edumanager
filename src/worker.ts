import { Hono } from 'hono';
import { cors } from 'hono/cors';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcryptjs';
import nodemailer from 'nodemailer';

// Segredos e configurações vêm do ambiente (wrangler secret put / .dev.vars).
// Nunca coloque chaves no código: o repositório é público.
type Env = {
  DB: any;
  ASSETS?: { fetch: (req: Request) => Promise<Response> }; // arquivos do front (dist)
  JWT_SECRET?: string;          // obrigatório, mínimo 32 caracteres
  INIT_DB_TOKEN?: string;       // necessário para chamar /api/init-db sem ser super admin
  SMTP_ENC_KEY?: string;        // chave para criptografar a senha SMTP das escolas
  ALLOWED_ORIGINS?: string;     // origens liberadas no CORS, separadas por vírgula
  ALLOW_RESET_DB?: string;      // 'true' habilita /api/system/reset-db (nunca em produção)
  ADMIN_INITIAL_PASSWORD?: string; // senha do admin criado no primeiro init-db
};

const TOKEN_TTL = '12h';
const MAX_TENTATIVAS = 5;
const BLOQUEIO_MINUTOS = 15;
const SENHA_MIN = 8;
// Perfis que a escola cria. 'secretaria' (secretaria da rede) só é criado pelo super admin.
const PERFIS_VALIDOS = ['admin', 'professor', 'funcionario', 'aluno'];
const SITUACOES_MATRICULA = ['cursando', 'aprovado', 'reprovado', 'concluido', 'transferido', 'abandono', 'falecido', 'remanejado', 'cancelado'];
const STATUS_FREQUENCIA = ['P', 'F', 'FJ'];

class HttpError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

const getJwtSecret = (env: Env) => {
  const s = env.JWT_SECRET;
  if (!s || s.length < 32) {
    throw new Error('JWT_SECRET ausente ou curto demais. Configure com: wrangler secret put JWT_SECRET');
  }
  return s;
};

class DBWrapper {
  constructor(private d1: any) {}

  prepare(query: string) {
    const stmt = this.d1.prepare(query);
    return {
      get: async (...params: any[]): Promise<any> => {
        try {
          return await stmt.bind(...params).first();
        } catch (e: any) {
          console.error(`DB Error (get): ${e.message} | Query: ${query}`);
          throw e;
        }
      },
      all: async (...params: any[]): Promise<any[]> => {
        try {
          const res = await stmt.bind(...params).all();
          return res.results;
        } catch (e: any) {
          console.error(`DB Error (all): ${e.message} | Query: ${query}`);
          throw e;
        }
      },
      run: async (...params: any[]) => {
        const res = await stmt.bind(...params).run();
        return { lastInsertRowid: res?.meta?.last_row_id || res?.lastRowId || null };
      }
    };
  }

  async exec(query: string) {
    await this.d1.exec(query);
  }
}

const app = new Hono<{ Bindings: Env, Variables: { user: any } }>();

// CORS: o front é servido pelo próprio Worker (mesma origem). Outras origens só se listadas.
app.use('/api/*', async (c, next) => {
  const allowed = (c.env?.ALLOWED_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean);
  if (allowed.length === 0) return next();
  return cors({ origin: allowed })(c, next);
});

// Cabeçalhos de segurança básicos
app.use('*', async (c, next) => {
  await next();
  c.header('X-Content-Type-Options', 'nosniff');
  c.header('X-Frame-Options', 'DENY');
  c.header('Referrer-Policy', 'strict-origin-when-cross-origin');
});

// ---------- Registro de alterações (auditoria) ----------
// Toda requisição que altera dados (POST/PUT/PATCH/DELETE) de um usuário logado é registrada:
// quem, quando, em qual escola, o que (rota/entidade/id), resultado HTTP e os campos que mudaram.
const CHAVES_SECRETAS = new Set(['senha', 'nova_senha', 'novaSenha', 'senhaAtual', 'admin_senha', 'smtp_pass', 'password', 'token', 'code', 'reset_token']);
const CHAVES_IMAGEM = new Set(['foto', 'logo_url']);
const ROTAS_SEM_AUDITORIA = ['/api/login', '/api/forgot-password', '/api/verify-reset-code', '/api/reset-password-with-code'];
// Recurso da URL -> tabela, para guardar o "antes" de edições e exclusões
const TABELA_DO_RECURSO: Record<string, string> = {
  'alunos': 'alunos', 'funcionarios': 'funcionarios', 'cursos': 'cursos', 'disciplinas': 'disciplinas', 'turmas': 'turmas',
  'financeiro': 'financeiro', 'comunicados': 'comunicados', 'usuarios': 'usuarios', 'matriculas': 'matriculas',
  'professor-vinculos': 'professor_vinculos', 'solicitacoes-documentos': 'solicitacoes_documentos',
  'solicitacoes-financeiras': 'solicitacoes_financeiras', 'empresas': 'empresas', 'transferencias': 'transferencias', 'redes': 'redes'
};
const MAX_AUDITORIA = 20000;

const limparParaAuditoria = (v: any, depth = 0): any => {
  if (v === null || v === undefined) return v;
  if (Array.isArray(v)) return v.slice(0, 500).map(x => limparParaAuditoria(x, depth + 1));
  if (typeof v === 'object') {
    if (depth > 4) return '[...]';
    const out: any = {};
    for (const [k, val] of Object.entries(v)) {
      if (CHAVES_SECRETAS.has(k) || k === 'senha_hash') out[k] = val ? '[oculto]' : val;
      else if (CHAVES_IMAGEM.has(k)) out[k] = val ? '[imagem]' : val;
      else out[k] = limparParaAuditoria(val, depth + 1);
    }
    return out;
  }
  if (typeof v === 'string' && v.length > 2000) return v.slice(0, 2000) + '…';
  return v;
};
const jsonCurto = (v: any) => {
  if (v === undefined || v === null) return null;
  const s = JSON.stringify(v);
  return s.length > MAX_AUDITORIA ? s.slice(0, MAX_AUDITORIA) + '…' : s;
};
const mesmoValor = (a: any, b: any) => {
  if ((a === null || a === undefined || a === '') && (b === null || b === undefined || b === '')) return true;
  if (typeof b === 'boolean') return (a ? 1 : 0) === (b ? 1 : 0);
  if (typeof b === 'object') return JSON.stringify(b) === (typeof a === 'string' ? a : JSON.stringify(a));
  return String(a) === String(b);
};

const registrarAuditoria = async (env: Env, reg: {
  user: any; acao: string; metodo?: string; rota?: string; entidade?: string | null; entidade_id?: any;
  status_http?: number; antes?: any; depois?: any; ip?: string | null; empresa_id?: any;
}) => {
  try {
    const db = new DBWrapper(env.DB);
    const u = reg.user || {};
    await db.prepare(`INSERT INTO auditoria (empresa_id, rede_id, usuario_id, usuario_nome, perfil, acao, metodo, rota, entidade, entidade_id, status_http, antes, depois, ip, criado_em)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      reg.empresa_id ?? u.empresa_id ?? null, u.rede_id ?? null, u.id ?? null, u.nome ?? null,
      u.super_admin ? 'super_admin' : (u.perfil ?? null),
      reg.acao, reg.metodo ?? null, reg.rota ?? null, reg.entidade ?? null, toInt(reg.entidade_id),
      reg.status_http ?? null, jsonCurto(reg.antes), jsonCurto(reg.depois), reg.ip ?? null, new Date().toISOString()
    );
  } catch (e: any) {
    // A auditoria nunca derruba a operação principal (ex.: tabela ainda não criada antes do init-db)
    console.error('Falha ao registrar auditoria:', e?.message);
  }
};

app.use('/api/*', async (c, next) => {
  const metodo = c.req.method;
  const rota = c.req.path;
  if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(metodo) || ROTAS_SEM_AUDITORIA.includes(rota)) return next();

  const partes = rota.split('/').filter(Boolean); // ['api', recurso, id?, sufixo?]
  const recurso = partes[1] || '';
  const idNaRota = partes[2] && /^\d+$/.test(partes[2]) ? toInt(partes[2]) : null;
  const sufixo = idNaRota ? partes[3] : partes[2];
  const tabela = TABELA_DO_RECURSO[recurso];

  let corpo: any = null;
  if (metodo !== 'DELETE') corpo = await c.req.json().catch(() => null); // o Hono guarda o corpo para o handler

  let antes: any = null;
  if (tabela && idNaRota) {
    try {
      antes = await new DBWrapper(c.env.DB).prepare(`SELECT * FROM ${tabela} WHERE id = ?`).get(idNaRota);
    } catch { antes = null; }
  }

  await next();

  const user = c.get('user');
  if (!user && rota !== '/api/init-db') return;

  // Só guarda o "antes" se o registro é da escola de quem alterou (ou se é super admin)
  if (antes && 'empresa_id' in antes && !user?.super_admin && antes.empresa_id !== user?.empresa_id) antes = null;

  let entidadeId: any = idNaRota;
  if (!entidadeId && c.res.headers.get('content-type')?.includes('application/json')) {
    const resp = await c.res.clone().json().catch(() => null);
    entidadeId = resp?.id ?? null;
  }

  const acao = sufixo ? sufixo : metodo === 'DELETE' ? 'excluir' : idNaRota || metodo === 'PUT' ? 'editar' : 'criar';
  let registroAntes: any = null;
  let registroDepois: any = limparParaAuditoria(corpo);
  if (antes && metodo === 'DELETE') {
    registroAntes = limparParaAuditoria(antes);
  } else if (antes && corpo && typeof corpo === 'object' && !Array.isArray(corpo)) {
    // Edição: guarda só os campos que mudaram
    registroAntes = {}; registroDepois = {};
    for (const [k, v] of Object.entries(corpo)) {
      if (!(k in antes) || mesmoValor(antes[k], v)) continue;
      registroAntes[k] = antes[k];
      registroDepois[k] = v;
    }
    registroAntes = limparParaAuditoria(registroAntes);
    registroDepois = limparParaAuditoria(registroDepois);
  }

  await registrarAuditoria(c.env, {
    user, acao, metodo, rota, entidade: recurso, entidade_id: entidadeId, status_http: c.res.status,
    antes: registroAntes, depois: registroDepois, ip: c.req.header('cf-connecting-ip') || null,
    empresa_id: antes?.empresa_id ?? user?.empresa_id ?? null
  });
});

const toInt = (val: any) => {
  if (val === undefined || val === null || val === '') return null;
  const parsed = parseInt(val);
  return isNaN(parsed) ? null : parsed;
};

// Fora de /api, entrega o front: ao atualizar /escolas, /alunos etc. volta o index.html do React
app.notFound((c) => {
  if (!c.req.path.startsWith('/api/') && c.env?.ASSETS && ['GET', 'HEAD'].includes(c.req.method)) {
    return c.env.ASSETS.fetch(c.req.raw);
  }
  return c.json({ error: 'Não encontrado' }, 404);
});

app.onError((err, c) => {
  if (err instanceof HttpError) {
    return c.json({ error: err.message }, err.status as any);
  }
  console.error(`Error: ${err.message}`, err.stack);
  return c.json({ error: 'Erro interno do servidor' }, 500);
});

// ---------- Utilidades de segurança ----------

const enc = new TextEncoder();

const toB64 = (buf: ArrayBuffer | Uint8Array) => {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
};
const fromB64 = (s: string) => Uint8Array.from(atob(s), ch => ch.charCodeAt(0));

const sha256 = async (text: string) => toB64(await crypto.subtle.digest('SHA-256', enc.encode(text)));

const randomCode = () => {
  const arr = new Uint32Array(1);
  crypto.getRandomValues(arr);
  return (arr[0] % 1000000).toString().padStart(6, '0');
};

const randomPassword = () => {
  const arr = new Uint8Array(12);
  crypto.getRandomValues(arr);
  return toB64(arr).replace(/[^a-zA-Z0-9]/g, 'x');
};

const aesKey = async (secret: string) =>
  crypto.subtle.importKey('raw', await crypto.subtle.digest('SHA-256', enc.encode(secret)), 'AES-GCM', false, ['encrypt', 'decrypt']);

const encryptSecret = async (env: Env, plain: string | null | undefined) => {
  if (!plain) return null;
  if (!env.SMTP_ENC_KEY) return plain;
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await aesKey(env.SMTP_ENC_KEY), enc.encode(plain));
  return `enc:${toB64(iv)}:${toB64(ct)}`;
};

const decryptSecret = async (env: Env, stored: string | null | undefined) => {
  if (!stored || !stored.startsWith('enc:')) return stored || null;
  if (!env.SMTP_ENC_KEY) throw new Error('SMTP_ENC_KEY não configurada');
  const [, ivB64, ctB64] = stored.split(':');
  const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromB64(ivB64) }, await aesKey(env.SMTP_ENC_KEY), fromB64(ctB64));
  return new TextDecoder().decode(pt);
};

// Remove a senha SMTP de qualquer resposta
const semSegredos = (empresa: any) => {
  if (!empresa) return empresa;
  const { smtp_pass, ...rest } = empresa;
  return { ...rest, smtp_pass_configurada: !!smtp_pass };
};

// Limite de tentativas (login e código de recuperação)
const estaBloqueado = async (db: DBWrapper, chave: string) => {
  const row = await db.prepare("SELECT bloqueado_ate FROM tentativas_acesso WHERE chave = ?").get(chave);
  return !!(row?.bloqueado_ate && row.bloqueado_ate > new Date().toISOString());
};
const registrarFalha = async (db: DBWrapper, chave: string) => {
  const row = await db.prepare("SELECT falhas FROM tentativas_acesso WHERE chave = ?").get(chave);
  const falhas = (row?.falhas || 0) + 1;
  const bloqueio = falhas >= MAX_TENTATIVAS ? new Date(Date.now() + BLOQUEIO_MINUTOS * 60000).toISOString() : null;
  if (row) {
    await db.prepare("UPDATE tentativas_acesso SET falhas = ?, bloqueado_ate = ? WHERE chave = ?").run(bloqueio ? 0 : falhas, bloqueio, chave);
  } else {
    await db.prepare("INSERT INTO tentativas_acesso (chave, falhas, bloqueado_ate) VALUES (?, ?, ?)").run(chave, falhas, bloqueio);
  }
};
const limparFalhas = async (db: DBWrapper, chave: string) => {
  await db.prepare("DELETE FROM tentativas_acesso WHERE chave = ?").run(chave);
};

const normEmail = (email: any) => (typeof email === 'string' ? email.trim().toLowerCase() : '');

// ---------- Autenticação e autorização ----------

const assinarToken = (env: Env, user: any) =>
  jwt.sign({ id: user.id, tv: user.token_version || 0 }, getJwtSecret(env), { expiresIn: TOKEN_TTL, algorithm: 'HS256' });

const auth = async (c: any, next: any) => {
  const header = c.req.header('authorization') || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;
  if (!token) return c.json({ error: 'Não autorizado' }, 401);

  let decoded: any;
  try {
    decoded = jwt.verify(token, getJwtSecret(c.env), { algorithms: ['HS256'] });
  } catch {
    return c.json({ error: 'Token inválido' }, 401);
  }

  // Sempre recarrega o usuário do banco: perfil, escola e status atuais valem mais que o token.
  const db = new DBWrapper(c.env.DB);
  const row = await db.prepare(
    "SELECT id, empresa_id, rede_id, aluno_id, professor_id, funcionario_id, nome, perfil, super_admin, status, token_version FROM usuarios WHERE id = ?"
  ).get(decoded.id);
  if (!row || (row.status && row.status !== 'ativo')) return c.json({ error: 'Token inválido' }, 401);
  if ((row.token_version || 0) !== (decoded.tv || 0)) return c.json({ error: 'Sessão expirada' }, 401);

  const user: any = { ...row, super_admin: row.super_admin === 1 };

  // Super admin escolhe qualquer escola em foco; a secretaria da rede, só escolas da própria rede.
  const requested = toInt(c.req.header('x-empresa-id'));
  if (user.perfil === 'secretaria' && !user.super_admin) {
    user.empresa_id = null;
    if (requested) {
      const escola = await db.prepare("SELECT id FROM empresas WHERE id = ? AND rede_id = ?").get(requested, user.rede_id);
      if (!escola) return c.json({ error: 'Escola não encontrada nesta rede' }, 404);
      user.empresa_id = requested;
    }
  } else {
    if (user.super_admin && requested) {
      const existe = await db.prepare("SELECT id FROM empresas WHERE id = ?").get(requested);
      if (!existe) return c.json({ error: 'Escola não encontrada' }, 404);
      user.empresa_id = requested;
    }
    const escola = user.empresa_id ? await db.prepare("SELECT rede_id FROM empresas WHERE id = ?").get(user.empresa_id) : null;
    user.rede_id = escola?.rede_id ?? null;
  }

  c.set('user', user);
  await next();
};

const isAdminUser = (u: any) => !!u && (u.super_admin || u.perfil === 'admin');
const isSecretariaRede = (u: any) => !!u && !u.super_admin && u.perfil === 'secretaria';

const superOnly = async (c: any, next: any) => {
  if (!c.get('user')?.super_admin) return c.json({ error: 'Acesso negado' }, 403);
  await next();
};

// Qualquer usuário da escola que não seja aluno
const staff = async (c: any, next: any) => {
  if (c.get('user')?.perfil === 'aluno') return c.json({ error: 'Acesso negado' }, 403);
  await next();
};

type Acao = 'acessar' | 'editar' | 'excluir';
const COLUNA_ACAO: Record<Acao, string> = { acessar: 'pode_acessar', editar: 'pode_editar', excluir: 'pode_excluir' };

const temPermissao = async (db: DBWrapper, u: any, telas: string[], acao: Acao) => {
  if (isAdminUser(u)) return true;
  if (u.perfil === 'aluno') return false;
  // Secretaria da rede consulta tudo da escola em foco; alterar exige permissão dada por aquela escola.
  if (isSecretariaRede(u)) {
    if (!u.empresa_id) return false;
    if (acao === 'acessar') return true;
  }
  const ph = telas.map(() => '?').join(',');
  const row = await db.prepare(
    `SELECT 1 AS ok FROM permissoes WHERE usuario_id = ? AND empresa_id = ? AND ${COLUNA_ACAO[acao]} = 1 AND tela IN (${ph}) LIMIT 1`
  ).get(u.id, u.empresa_id, ...telas);
  return !!row;
};

// Exige permissão da tela (configurada em Controle de Acesso). Admin e super admin passam sempre.
const perm = (telas: string | string[], acao: Acao) => async (c: any, next: any) => {
  const db = new DBWrapper(c.env.DB);
  const lista = Array.isArray(telas) ? telas : [telas];
  if (!(await temPermissao(db, c.get('user'), lista, acao))) return c.json({ error: 'Acesso negado' }, 403);
  await next();
};

// Confere que cada id informado pertence à escola do usuário. Ids nulos são ignorados.
const TABELAS_ESCOLA = ['alunos', 'turmas', 'cursos', 'disciplinas', 'funcionarios', 'financeiro', 'comunicados', 'usuarios', 'matriculas'] as const;
type TabelaEscola = typeof TABELAS_ESCOLA[number];

const exigirDaEscola = async (db: DBWrapper, empresaId: any, itens: [TabelaEscola, any][]) => {
  for (const [tabela, id] of itens) {
    if (id === null || id === undefined || id === '') continue;
    if (!TABELAS_ESCOLA.includes(tabela)) throw new Error('Tabela inválida');
    const row = await db.prepare(`SELECT id FROM ${tabela} WHERE id = ? AND empresa_id = ?`).get(toInt(id), empresaId);
    if (!row) throw new HttpError(404, 'Registro não encontrado nesta escola');
  }
};

// Aluno só pode consultar o próprio cadastro; demais perfis da escola consultam qualquer aluno da escola.
const alunoPermitido = async (c: any, db: DBWrapper, alunoIdRaw: any) => {
  const u = c.get('user');
  const alunoId = toInt(alunoIdRaw);
  if (!alunoId) throw new HttpError(400, 'Aluno inválido');
  if (u.perfil === 'aluno') {
    if (toInt(u.aluno_id) !== alunoId) throw new HttpError(403, 'Acesso negado');
  }
  await exigirDaEscola(db, u.empresa_id, [['alunos', alunoId]]);
  return alunoId;
};

// Atualiza só as colunas enviadas no corpo (campos opcionais, como os do Educacenso)
const CAMPOS_INEP_ESCOLA = ['codigo_inep', 'dependencia_administrativa', 'localizacao', 'municipio', 'uf', 'cep', 'codigo_municipio_ibge', 'situacao_funcionamento'];
const CAMPOS_INEP_TURMA = ['codigo_inep', 'etapa_educacenso', 'tipo_atendimento', 'tipo_mediacao'];
const CAMPOS_INEP_FUNCIONARIO = ['id_inep', 'data_nascimento', 'sexo', 'cor_raca', 'escolaridade', 'funcao_educacenso', 'tipo_vinculo'];
const atualizarCamposPresentes = async (db: DBWrapper, tabela: 'empresas' | 'turmas' | 'funcionarios', id: any, empresaId: any, data: any, campos: string[]) => {
  const presentes = campos.filter(k => data && k in data);
  if (presentes.length === 0 || !id) return;
  const valores = presentes.map(k => {
    const v = data[k];
    if (v === null || v === undefined) return null;
    const t = String(v).trim();
    return t === '' || t === 'null' || t === 'undefined' ? null : t.slice(0, 200);
  });
  const filtroEscola = tabela === 'empresas' ? '' : ' AND empresa_id = ?';
  await db.prepare(`UPDATE ${tabela} SET ${presentes.map(k => `${k} = ?`).join(', ')} WHERE id = ?${filtroEscola}`)
    .run(...valores, toInt(id), ...(tabela === 'empresas' ? [] : [empresaId]));
};

const escapeHtml = (s: any) => String(s ?? '').replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]!));

// Inicializa/migra o esquema. Só com o cabeçalho x-init-token (= INIT_DB_TOKEN) ou um super admin logado.
const initDbAuth = async (c: any, next: any) => {
  const initToken = c.req.header('x-init-token');
  const esperado = c.env.INIT_DB_TOKEN;
  if (esperado && initToken && esperado.length >= 16) {
    const [a, b] = await Promise.all([sha256(initToken), sha256(esperado)]);
    if (a === b) return next();
  }
  let permitido = false;
  const falha = await auth(c, async () => { permitido = !!c.get('user')?.super_admin; });
  if (falha) return falha;
  if (!permitido) return c.json({ error: 'Acesso negado' }, 403);
  await next();
};

app.post('/api/init-db', initDbAuth, async (c) => {
  console.log('Iniciando init-db...');
  if (!c.env.DB) {
    console.error('Erro: c.env.DB não encontrado');
    return c.json({ error: 'Database binding missing' }, 500);
  }
  const db = new DBWrapper(c.env.DB);
  let senhaAdminGerada: string | null = null;
  try {
    const schema = `
CREATE TABLE IF NOT EXISTS empresas (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  nome TEXT,
  cnpj TEXT,
  endereco TEXT,
  telefone TEXT,
  email TEXT,
  diretor TEXT,
  secretario TEXT,
  plano TEXT,
  logo_url TEXT,
  msg_cobranca_whatsapp TEXT,
  msg_cobranca_email TEXT,
  cor_primaria TEXT DEFAULT '#4f46e5',
  tema TEXT DEFAULT 'light',
  smtp_host TEXT,
  smtp_port INTEGER,
  smtp_user TEXT,
  smtp_pass TEXT,
  smtp_from TEXT
);
CREATE TABLE IF NOT EXISTS usuarios (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  empresa_id INTEGER,
  aluno_id INTEGER,
  professor_id INTEGER,
  funcionario_id INTEGER,
  curso_id INTEGER,
  turma_id INTEGER,
  ano_letivo INTEGER,
  nome TEXT,
  email TEXT UNIQUE,
  senha TEXT,
  perfil TEXT,
  super_admin INTEGER DEFAULT 0,
  primeiro_acesso INTEGER DEFAULT 1,
  status TEXT DEFAULT 'ativo',
  reset_token TEXT,
  reset_token_expires DATETIME
);
CREATE TABLE IF NOT EXISTS cursos (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  empresa_id INTEGER,
  nome TEXT,
  descricao TEXT,
  tipo TEXT DEFAULT 'regular'
);
CREATE TABLE IF NOT EXISTS disciplinas (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  empresa_id INTEGER,
  curso_id INTEGER,
  nome TEXT,
  carga_horaria INTEGER,
  tipo_avaliacao TEXT DEFAULT 'nota'
);
CREATE TABLE IF NOT EXISTS turmas (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  empresa_id INTEGER,
  curso_id INTEGER,
  nome TEXT,
  turno TEXT,
  capacidade INTEGER,
  ano_letivo INTEGER
);
CREATE TABLE IF NOT EXISTS alunos (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  empresa_id INTEGER,
  turma_id INTEGER,
  nome TEXT,
  cpf TEXT,
  rg TEXT,
  data_nascimento TEXT,
  cidade_nascimento TEXT,
  cep TEXT,
  endereco TEXT,
  numero TEXT,
  bairro TEXT,
  cidade TEXT,
  estado TEXT,
  foto TEXT,
  nome_pai TEXT,
  nome_mae TEXT,
  responsavel_legal TEXT,
  whatsapp_responsavel TEXT,
  email_responsavel TEXT,
  telefone TEXT,
  email TEXT,
  problemas_saude TEXT,
  problemas_saude_outros TEXT,
  uso_medicamentos INTEGER DEFAULT 0,
  medicamentos_quais TEXT,
  status TEXT DEFAULT 'ativo',
  posicao_sala INTEGER,
  fileira INTEGER,
  assento INTEGER,
  matricula TEXT,
  nis TEXT,
  cor_raca TEXT,
  deficiencia INTEGER DEFAULT 0,
  deficiencia_tipo TEXT,
  nacionalidade TEXT,
  certidao_nascimento TEXT,
  pais_origem TEXT,
  municipio_nascimento TEXT,
  zona_residencial TEXT,
  localizacao_diferenciada TEXT
);
CREATE TABLE IF NOT EXISTS transferencias (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  aluno_id INTEGER,
  escola_origem_id INTEGER,
  escola_destino_id INTEGER,
  tipo TEXT, -- 'interna' ou 'externa'
  escola_externa_nome TEXT,
  motivo TEXT,
  status TEXT DEFAULT 'pendente', -- 'pendente', 'aprovada', 'rejeitada', 'concluida'
  data_solicitacao TEXT,
  data_aprovacao TEXT,
  observacoes TEXT
);
CREATE TABLE IF NOT EXISTS funcionarios (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  empresa_id INTEGER,
  nome TEXT,
  cpf TEXT,
  rg TEXT,
  cep TEXT,
  endereco TEXT,
  numero TEXT,
  bairro TEXT,
  cidade TEXT,
  estado TEXT,
  telefone TEXT,
  email TEXT,
  foto TEXT,
  cargo TEXT,
  data_admissao TEXT,
  status TEXT DEFAULT 'ativo',
  disciplina_id INTEGER,
  turma_id INTEGER
);
CREATE TABLE IF NOT EXISTS permissoes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  empresa_id INTEGER,
  usuario_id INTEGER,
  tela TEXT,
  pode_acessar INTEGER DEFAULT 1,
  pode_editar INTEGER DEFAULT 0,
  pode_excluir INTEGER DEFAULT 0
);
CREATE TABLE IF NOT EXISTS professor_vinculos (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  empresa_id INTEGER,
  funcionario_id INTEGER,
  disciplina_id INTEGER,
  turma_id INTEGER
);
CREATE TABLE IF NOT EXISTS professores (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  empresa_id INTEGER,
  nome TEXT,
  especialidade TEXT
);
CREATE TABLE IF NOT EXISTS matriculas (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  empresa_id INTEGER,
  aluno_id INTEGER,
  turma_id INTEGER,
  data_matricula TEXT,
  status TEXT DEFAULT 'ativa'
);
CREATE TABLE IF NOT EXISTS notas (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  empresa_id INTEGER,
  aluno_id INTEGER,
  disciplina_id INTEGER,
  turma_id INTEGER,
  bimestre INTEGER,
  valor REAL,
  conceito TEXT,
  observacao TEXT
);
CREATE TABLE IF NOT EXISTS frequencias (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  empresa_id INTEGER,
  aluno_id INTEGER,
  disciplina_id INTEGER,
  turma_id INTEGER,
  data TEXT,
  status TEXT,
  justificativa TEXT
);
CREATE TABLE IF NOT EXISTS historico_remanejamentos (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  empresa_id INTEGER,
  aluno_id INTEGER,
  turma_anterior_id INTEGER,
  turma_nova_id INTEGER,
  data_remanejamento TEXT,
  motivo TEXT
);
CREATE TABLE IF NOT EXISTS financeiro (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  empresa_id INTEGER,
  aluno_id INTEGER,
  descricao TEXT,
  valor REAL,
  vencimento TEXT,
  status TEXT,
  metodo_pagamento TEXT
);
CREATE TABLE IF NOT EXISTS comunicados (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  empresa_id INTEGER,
  titulo TEXT,
  conteudo TEXT,
  data_postagem TEXT,
  alvo TEXT
);
CREATE TABLE IF NOT EXISTS comunicados_lidos (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  empresa_id INTEGER,
  comunicado_id INTEGER,
  aluno_id INTEGER,
  data_leitura TEXT
);
CREATE TABLE IF NOT EXISTS solicitacoes_documentos (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  empresa_id INTEGER,
  aluno_id INTEGER,
  tipo_documento TEXT,
  status TEXT DEFAULT 'pendente',
  data_solicitacao TEXT,
  observacao TEXT
);
CREATE TABLE IF NOT EXISTS solicitacoes_financeiras (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  empresa_id INTEGER,
  aluno_id INTEGER,
  financeiro_id INTEGER,
  status TEXT DEFAULT 'pendente',
  data_solicitacao TEXT,
  observacao TEXT
);
`;
    // Remove comentários e envia cada CREATE em uma linha: o exec do D1 separa comandos por quebra de linha,
    // e um comentário "--" no meio da tabela fazia a criação falhar sem aviso (a tabela transferencias nunca era criada).
    const queries = schema.replace(/--[^\n]*/g, '').split(';').map(q => q.replace(/\s+/g, ' ').trim()).filter(q => q.length > 0);
    
    for (const q of queries) {
      try {
        await db.exec(q);
      } catch (e: any) {
        console.error(`Init DB Query Error: ${e.message} | Query: ${q}`);
      }
    }

    // Migrations for existing tables
    const migrations = [
      "ALTER TABLE usuarios ADD COLUMN curso_id INTEGER",
      "ALTER TABLE usuarios ADD COLUMN turma_id INTEGER",
      "ALTER TABLE usuarios ADD COLUMN ano_letivo INTEGER",
      "ALTER TABLE empresas ADD COLUMN msg_cobranca_whatsapp TEXT",
      "ALTER TABLE empresas ADD COLUMN msg_cobranca_email TEXT",
      "ALTER TABLE alunos ADD COLUMN posicao_sala INTEGER",
      "ALTER TABLE alunos ADD COLUMN fileira INTEGER",
      "ALTER TABLE alunos ADD COLUMN assento INTEGER",
      "ALTER TABLE alunos ADD COLUMN whatsapp_responsavel TEXT",
      "ALTER TABLE alunos ADD COLUMN email_responsavel TEXT",
      "ALTER TABLE funcionarios ADD COLUMN disciplina_id INTEGER",
      "ALTER TABLE funcionarios ADD COLUMN turma_id INTEGER",
      "ALTER TABLE usuarios ADD COLUMN funcionario_id INTEGER",
      "ALTER TABLE usuarios ADD COLUMN super_admin INTEGER DEFAULT 0",
      "ALTER TABLE empresas ADD COLUMN cor_primaria TEXT DEFAULT '#4f46e5'",
      "ALTER TABLE empresas ADD COLUMN tema TEXT DEFAULT 'light'",
      "ALTER TABLE alunos ADD COLUMN matricula TEXT",
      "ALTER TABLE alunos ADD COLUMN nis TEXT",
      "ALTER TABLE alunos ADD COLUMN cor_raca TEXT",
      "ALTER TABLE alunos ADD COLUMN deficiencia INTEGER DEFAULT 0",
      "ALTER TABLE alunos ADD COLUMN deficiencia_tipo TEXT",
      "ALTER TABLE alunos ADD COLUMN nacionalidade TEXT",
      "ALTER TABLE alunos ADD COLUMN pais_origem TEXT",
      "ALTER TABLE alunos ADD COLUMN municipio_nascimento TEXT",
      "ALTER TABLE alunos ADD COLUMN zona_residencial TEXT",
      "ALTER TABLE alunos ADD COLUMN localizacao_diferenciada TEXT",
      "ALTER TABLE empresas ADD COLUMN smtp_host TEXT",
      "ALTER TABLE empresas ADD COLUMN smtp_port INTEGER",
      "ALTER TABLE empresas ADD COLUMN smtp_user TEXT",
      "ALTER TABLE empresas ADD COLUMN smtp_pass TEXT",
      "ALTER TABLE empresas ADD COLUMN smtp_from TEXT",
      "ALTER TABLE usuarios ADD COLUMN reset_token TEXT",
      "ALTER TABLE usuarios ADD COLUMN reset_token_expires DATETIME",
      "CREATE TABLE IF NOT EXISTS professor_vinculos (id INTEGER PRIMARY KEY AUTOINCREMENT, empresa_id INTEGER, funcionario_id INTEGER, disciplina_id INTEGER, turma_id INTEGER)",
      // Bancos antigos não tinham estas colunas (o login e a autenticação dependem delas)
      "ALTER TABLE usuarios ADD COLUMN status TEXT DEFAULT 'ativo'",
      "ALTER TABLE alunos ADD COLUMN status TEXT DEFAULT 'ativo'",
      "ALTER TABLE funcionarios ADD COLUMN status TEXT DEFAULT 'ativo'",
      // Segurança
      "ALTER TABLE usuarios ADD COLUMN token_version INTEGER DEFAULT 0",
      "ALTER TABLE usuarios ADD COLUMN reset_attempts INTEGER DEFAULT 0",
      "CREATE TABLE IF NOT EXISTS tentativas_acesso (chave TEXT PRIMARY KEY, falhas INTEGER DEFAULT 0, bloqueado_ate TEXT)",
      // Remove leituras duplicadas antes do índice único
      "DELETE FROM comunicados_lidos WHERE id NOT IN (SELECT MIN(id) FROM comunicados_lidos GROUP BY comunicado_id, aluno_id)",
      "DELETE FROM permissoes WHERE id NOT IN (SELECT MAX(id) FROM permissoes GROUP BY empresa_id, usuario_id, tela)",
      // Índices por escola (desempenho do isolamento)
      ...['usuarios', 'cursos', 'disciplinas', 'turmas', 'alunos', 'funcionarios', 'permissoes', 'professor_vinculos', 'matriculas', 'notas', 'frequencias', 'historico_remanejamentos', 'financeiro', 'comunicados', 'comunicados_lidos', 'solicitacoes_documentos', 'solicitacoes_financeiras']
        .map(t => `CREATE INDEX IF NOT EXISTS idx_${t}_empresa ON ${t}(empresa_id)`),
      "CREATE INDEX IF NOT EXISTS idx_notas_aluno ON notas(aluno_id)",
      "CREATE INDEX IF NOT EXISTS idx_frequencias_aluno ON frequencias(aluno_id)",
      "CREATE INDEX IF NOT EXISTS idx_transferencias_origem ON transferencias(escola_origem_id)",
      "CREATE INDEX IF NOT EXISTS idx_transferencias_destino ON transferencias(escola_destino_id)",
      // Unicidade (falha e é registrada no log se já houver duplicados; limpe-os e rode de novo)
      "CREATE UNIQUE INDEX IF NOT EXISTS uq_comunicados_lidos ON comunicados_lidos(comunicado_id, aluno_id)",
      "CREATE UNIQUE INDEX IF NOT EXISTS uq_permissoes ON permissoes(empresa_id, usuario_id, tela)",
      "CREATE UNIQUE INDEX IF NOT EXISTS uq_alunos_cpf ON alunos(empresa_id, cpf) WHERE cpf IS NOT NULL AND cpf <> ''",
      "CREATE UNIQUE INDEX IF NOT EXISTS uq_funcionarios_cpf ON funcionarios(empresa_id, cpf) WHERE cpf IS NOT NULL AND cpf <> ''",
      "CREATE UNIQUE INDEX IF NOT EXISTS uq_notas ON notas(empresa_id, aluno_id, disciplina_id, turma_id, bimestre)",
      "CREATE UNIQUE INDEX IF NOT EXISTS uq_frequencias ON frequencias(empresa_id, aluno_id, disciplina_id, data)",

      // ---- Etapa 1: integridade ----
      // Célula de frequência "em branco" não é registro: só P, F e FJ contam
      "DELETE FROM frequencias WHERE status IS NULL OR TRIM(status) = ''",
      // Registros que apontam para alunos que não existem mais (exclusões antigas). O financeiro é mantido.
      ...['notas', 'frequencias', 'matriculas', 'comunicados_lidos', 'solicitacoes_documentos', 'solicitacoes_financeiras', 'historico_remanejamentos', 'transferencias']
        .map(t => `DELETE FROM ${t} WHERE aluno_id IS NOT NULL AND aluno_id NOT IN (SELECT id FROM alunos)`),
      "UPDATE usuarios SET status = 'inativo' WHERE perfil = 'aluno' AND aluno_id IS NOT NULL AND aluno_id NOT IN (SELECT id FROM alunos)",
      "DELETE FROM professor_vinculos WHERE funcionario_id NOT IN (SELECT id FROM funcionarios)",
      "DELETE FROM professor_vinculos WHERE turma_id IS NOT NULL AND turma_id NOT IN (SELECT id FROM turmas)",
      "DELETE FROM professor_vinculos WHERE disciplina_id IS NOT NULL AND disciplina_id NOT IN (SELECT id FROM disciplinas)",
      "DELETE FROM permissoes WHERE usuario_id NOT IN (SELECT id FROM usuarios)",
      "CREATE INDEX IF NOT EXISTS idx_matriculas_aluno ON matriculas(aluno_id)",
      "CREATE INDEX IF NOT EXISTS idx_alunos_cpf ON alunos(cpf)",

      // ---- Etapa 2: registro de alterações ----
      `CREATE TABLE IF NOT EXISTS auditoria (
        id INTEGER PRIMARY KEY AUTOINCREMENT, empresa_id INTEGER, rede_id INTEGER, usuario_id INTEGER, usuario_nome TEXT, perfil TEXT,
        acao TEXT, metodo TEXT, rota TEXT, entidade TEXT, entidade_id INTEGER, status_http INTEGER,
        antes TEXT, depois TEXT, ip TEXT, criado_em TEXT)`,
      "CREATE INDEX IF NOT EXISTS idx_auditoria_empresa ON auditoria(empresa_id, criado_em)",
      "CREATE INDEX IF NOT EXISTS idx_auditoria_rede ON auditoria(rede_id, criado_em)",
      "CREATE INDEX IF NOT EXISTS idx_auditoria_entidade ON auditoria(entidade, entidade_id)",

      // ---- Etapa 3: rede, cadastro único e matrícula por escola e ano ----
      "CREATE TABLE IF NOT EXISTS redes (id INTEGER PRIMARY KEY AUTOINCREMENT, nome TEXT NOT NULL, cnpj TEXT, uf TEXT, municipio TEXT, codigo_ibge TEXT, criado_em TEXT)",
      "ALTER TABLE empresas ADD COLUMN rede_id INTEGER",
      "ALTER TABLE usuarios ADD COLUMN rede_id INTEGER",
      // Hoje todas as escolas já formam uma rede só (transferências entre todas): vira a "Rede principal"
      "INSERT INTO redes (nome, criado_em) SELECT 'Rede principal', datetime('now') WHERE NOT EXISTS (SELECT 1 FROM redes)",
      "UPDATE empresas SET rede_id = (SELECT MIN(id) FROM redes) WHERE rede_id IS NULL",
      "CREATE INDEX IF NOT EXISTS idx_empresas_rede ON empresas(rede_id)",
      "ALTER TABLE matriculas ADD COLUMN ano_letivo INTEGER",
      "ALTER TABLE matriculas ADD COLUMN situacao TEXT DEFAULT 'cursando'",
      "ALTER TABLE matriculas ADD COLUMN data_saida TEXT",
      "ALTER TABLE matriculas ADD COLUMN tipo_ingresso TEXT",
      "ALTER TABLE matriculas ADD COLUMN observacao TEXT",
      "UPDATE matriculas SET situacao = 'cursando' WHERE situacao IS NULL AND (status IS NULL OR status = 'ativa')",
      "UPDATE matriculas SET situacao = 'transferido', data_saida = COALESCE(data_saida, data_matricula) WHERE status = 'transferida' AND (situacao IS NULL OR situacao = 'cursando')",
      "UPDATE matriculas SET ano_letivo = (SELECT t.ano_letivo FROM turmas t WHERE t.id = matriculas.turma_id) WHERE ano_letivo IS NULL",
      "UPDATE matriculas SET ano_letivo = CAST(substr(data_matricula, 1, 4) AS INTEGER) WHERE ano_letivo IS NULL AND data_matricula GLOB '[0-9][0-9][0-9][0-9]*'",
      // Aluno enturmado sem matrícula ativa ganha uma (origem: migração)
      `INSERT INTO matriculas (empresa_id, aluno_id, turma_id, data_matricula, status, situacao, ano_letivo, tipo_ingresso)
        SELECT a.empresa_id, a.id, a.turma_id, date('now'), 'ativa', 'cursando', t.ano_letivo, 'migracao'
        FROM alunos a JOIN turmas t ON t.id = a.turma_id AND t.empresa_id = a.empresa_id
        WHERE NOT EXISTS (SELECT 1 FROM matriculas m WHERE m.aluno_id = a.id AND m.situacao = 'cursando' AND COALESCE(m.ano_letivo, 0) = COALESCE(t.ano_letivo, 0))`,
      // Uma matrícula "cursando" por aluno e ano em toda a rede: as mais antigas viram "remanejado"
      `UPDATE matriculas SET situacao = 'remanejado', status = 'encerrada', data_saida = COALESCE(data_saida, date('now'))
        WHERE situacao = 'cursando' AND id NOT IN (SELECT MAX(id) FROM matriculas WHERE situacao = 'cursando' GROUP BY aluno_id, COALESCE(ano_letivo, 0))`,
      "CREATE UNIQUE INDEX IF NOT EXISTS uq_matricula_cursando ON matriculas(aluno_id, COALESCE(ano_letivo, 0)) WHERE situacao = 'cursando'",

      // ---- Etapa 4: Educacenso ----
      ...['id_inep', 'sexo', 'nome_social', 'uf_nascimento', 'transporte_poder_publico', 'transporte_veiculos', 'deficiencias', 'recursos_avaliacao']
        .map(col => `ALTER TABLE alunos ADD COLUMN ${col} TEXT`),
      "ALTER TABLE alunos ADD COLUMN transporte_escolar INTEGER DEFAULT 0",
      "ALTER TABLE alunos ADD COLUMN certidao_nascimento TEXT",
      "CREATE INDEX IF NOT EXISTS idx_alunos_inep ON alunos(id_inep)",
      ...['codigo_inep', 'dependencia_administrativa', 'localizacao', 'municipio', 'uf', 'cep', 'codigo_municipio_ibge', 'situacao_funcionamento']
        .map(col => `ALTER TABLE empresas ADD COLUMN ${col} TEXT`),
      ...['codigo_inep', 'etapa_educacenso', 'tipo_atendimento', 'tipo_mediacao']
        .map(col => `ALTER TABLE turmas ADD COLUMN ${col} TEXT`),
      ...['id_inep', 'data_nascimento', 'sexo', 'cor_raca', 'escolaridade', 'funcao_educacenso', 'tipo_vinculo']
        .map(col => `ALTER TABLE funcionarios ADD COLUMN ${col} TEXT`),
      // Corrige campos Educacenso que foram gravados com o texto "null"
      ...([['empresas', CAMPOS_INEP_ESCOLA], ['turmas', CAMPOS_INEP_TURMA], ['funcionarios', CAMPOS_INEP_FUNCIONARIO]] as [string, string[]][])
        .flatMap(([tabela, campos]) => campos.map(col => `UPDATE ${tabela} SET ${col} = NULL WHERE ${col} IN ('null', 'undefined', '')`))
    ];

    for (const m of migrations) {
      try {
        // D1 exec trata quebras de linha como separador de comandos: envia cada migração em uma linha só
        await db.exec(m.replace(/\s+/g, ' ').trim());
      } catch (e: any) {
        // Ignore errors like "duplicate column name"
        if (!e.message.includes("duplicate column name")) {
          console.error(`Migration Error: ${e.message} | Query: ${m}`);
        }
      }
    }

    // Instalações antigas: o admin padrão tinha a senha "123". Se ADMIN_INITIAL_PASSWORD estiver definida,
    // ela substitui essa senha fraca.
    const adminPadrao = await db.prepare("SELECT id, senha FROM usuarios WHERE email = 'admin@admin.com'").get();
    if (adminPadrao && c.env.ADMIN_INITIAL_PASSWORD && c.env.ADMIN_INITIAL_PASSWORD.length >= SENHA_MIN && bcrypt.compareSync('123', adminPadrao.senha)) {
      await db.prepare("UPDATE usuarios SET senha = ?, primeiro_acesso = 1, token_version = COALESCE(token_version, 0) + 1 WHERE id = ?")
        .run(bcrypt.hashSync(c.env.ADMIN_INITIAL_PASSWORD, 10), adminPadrao.id);
    }

    // Seed initial data (só em banco vazio)
    const empresaCount = await db.prepare("SELECT count(*) as count FROM empresas").get() as any;
    if (empresaCount.count === 0) {
      const emp = await db.prepare("INSERT INTO empresas (nome, plano, rede_id) VALUES (?, ?, (SELECT MIN(id) FROM redes))").run("Escola EduManager", "Premium");
      const senhaInicial = c.env.ADMIN_INITIAL_PASSWORD && c.env.ADMIN_INITIAL_PASSWORD.length >= SENHA_MIN
        ? c.env.ADMIN_INITIAL_PASSWORD
        : (senhaAdminGerada = randomPassword());
      const hash = bcrypt.hashSync(senhaInicial, 10);
      await db.prepare("INSERT INTO usuarios (empresa_id, nome, email, senha, perfil, super_admin, primeiro_acesso) VALUES (?, ?, ?, ?, ?, ?, 1)")
        .run(emp.lastInsertRowid, 'Admin', 'admin@admin.com', hash, 'admin', 1);
    }

    return c.json({
      success: true,
      message: 'Banco de dados inicializado com sucesso!',
      // Mostrada uma única vez, só quando o admin inicial é criado sem ADMIN_INITIAL_PASSWORD
      ...(senhaAdminGerada ? { admin_email: 'admin@admin.com', admin_senha_temporaria: senhaAdminGerada } : {})
    });
  } catch (err: any) {
    console.error('Init DB Error:', err);
    return c.json({ error: 'Falha ao inicializar o banco' }, 500);
  }
});
app.get('/api/health', async (c) => {
  return c.json({ status: 'ok', timestamp: new Date().toISOString() });
});

// API Routes
app.post('/api/login', async (c) => {
  const db = new DBWrapper(c.env.DB);
  const body = await c.req.json().catch(() => ({}));
  const email = normEmail(body.email);
  const senha = typeof body.senha === 'string' ? body.senha : '';
  const chave = `login:${email}`;
  const erroGenerico = () => c.json({ error: 'E-mail ou senha inválidos' }, 401);

  if (!email || !senha) return erroGenerico();
  if (await estaBloqueado(db, chave)) {
    return c.json({ error: `Muitas tentativas. Tente novamente em ${BLOQUEIO_MINUTOS} minutos.` }, 429);
  }

  const user = await db.prepare("SELECT * FROM usuarios WHERE LOWER(email) = ?").get(email);
  // Compara mesmo sem usuário para não revelar quais e-mails existem pelo tempo de resposta
  const ok = bcrypt.compareSync(senha, user?.senha || '$2b$10$tsGKBtB6DKeSGk33DAEWTe0Gh.auT6UC/LXUugPIXaoJhh8M7kHiS');
  if (!user || !ok) {
    await registrarFalha(db, chave);
    return erroGenerico();
  }
  if (user.status && user.status !== 'ativo') return erroGenerico();
  await limparFalhas(db, chave);
  const escolaLogin = user.empresa_id ? await db.prepare("SELECT rede_id FROM empresas WHERE id = ?").get(user.empresa_id) : null;
  await registrarAuditoria(c.env, {
    user: { ...user, rede_id: user.rede_id ?? escolaLogin?.rede_id ?? null, super_admin: user.super_admin === 1 },
    acao: 'login', metodo: 'POST', rota: '/api/login', entidade: 'usuarios', entidade_id: user.id, status_http: 200,
    ip: c.req.header('cf-connecting-ip') || null
  });

  const token = assinarToken(c.env, user);
  return c.json({
    token,
    user: {
      id: user.id,
      nome: user.nome,
      email: user.email,
      perfil: user.perfil,
      empresa_id: user.empresa_id,
      super_admin: user.super_admin === 1,
      aluno_id: user.aluno_id,
      professor_id: user.professor_id,
      funcionario_id: user.funcionario_id,
      rede_id: user.rede_id ?? escolaLogin?.rede_id ?? null,
      primeiro_acesso: user.primeiro_acesso === 1
    }
  });
});

const RESPOSTA_RECUPERACAO = { success: true, message: 'Se o e-mail estiver cadastrado, você receberá um código de recuperação.' };

app.post('/api/forgot-password', async (c) => {
  const db = new DBWrapper(c.env.DB);
  const body = await c.req.json().catch(() => ({}));
  const email = normEmail(body.email);
  const chave = `forgot:${email}`;
  if (!email) return c.json(RESPOSTA_RECUPERACAO);
  if (await estaBloqueado(db, chave)) return c.json(RESPOSTA_RECUPERACAO);
  // Conta cada pedido para limitar envio em massa
  await registrarFalha(db, chave);

  const user = await db.prepare("SELECT * FROM usuarios WHERE LOWER(email) = ?").get(email);
  if (!user || (user.status && user.status !== 'ativo')) return c.json(RESPOSTA_RECUPERACAO);

  const resetCode = randomCode();
  const expires = new Date(Date.now() + 15 * 60 * 1000).toISOString(); // 15 minutos
  await db.prepare("UPDATE usuarios SET reset_token = ?, reset_token_expires = ?, reset_attempts = 0 WHERE id = ?")
    .run(await sha256(resetCode), expires, user.id);

  // Configuração SMTP da escola do usuário
  let smtpConfig: any = null;
  if (user.empresa_id) {
    smtpConfig = await db.prepare("SELECT * FROM empresas WHERE id = ?").get(user.empresa_id);
  } else if (user.super_admin === 1) {
    smtpConfig = await db.prepare("SELECT * FROM empresas WHERE smtp_host IS NOT NULL LIMIT 1").get();
  }

  if (!smtpConfig?.smtp_host) {
    console.warn(`[SMTP] SMTP não configurado para a escola do usuário ${user.id}`);
    return c.json(RESPOSTA_RECUPERACAO);
  }

  try {
    const transporter = nodemailer.createTransport({
      host: smtpConfig.smtp_host,
      port: parseInt(smtpConfig.smtp_port),
      secure: parseInt(smtpConfig.smtp_port) === 465,
      auth: {
        user: smtpConfig.smtp_user,
        pass: await decryptSecret(c.env, smtpConfig.smtp_pass) || undefined,
      },
    });

    await transporter.sendMail({
      from: smtpConfig.smtp_from || smtpConfig.email || 'noreply@edumanager.com',
      to: user.email,
      subject: 'Recuperação de Senha - EduManager',
      text: `Seu código de recuperação é: ${resetCode}. Ele expira em 15 minutos.`,
      html: `
        <div style="font-family: sans-serif; padding: 20px; color: #333; max-width: 600px; margin: 0 auto; border: 1px solid #e5e7eb; border-radius: 12px;">
          <h2 style="color: #4f46e5; margin-bottom: 20px;">Recuperação de Senha</h2>
          <p>Olá, <strong>${escapeHtml(user.nome)}</strong>.</p>
          <p>Você solicitou a recuperação de senha para sua conta no sistema <strong>EduManager</strong>.</p>
          <p>Utilize o código abaixo para validar sua identidade e definir uma nova senha:</p>
          <div style="background: #f3f4f6; padding: 30px; border-radius: 16px; text-align: center; font-size: 36px; font-weight: 800; letter-spacing: 8px; color: #1f2937; margin: 30px 0; border: 2px dashed #d1d5db;">
            ${resetCode}
          </div>
          <p style="font-size: 14px; color: #6b7280; text-align: center;">Este código é válido por <strong>15 minutos</strong>.</p>
          <div style="margin-top: 30px; padding-top: 20px; border-top: 1px solid #e5e7eb;">
            <p style="font-size: 12px; color: #9ca3af; line-height: 1.5;">
              Se você não solicitou esta alteração, por favor ignore este e-mail. Por segurança, não compartilhe este código com ninguém.
            </p>
          </div>
        </div>
      `
    });
  } catch (emailErr: any) {
    console.error('[SMTP Error] Falha ao enviar e-mail:', emailErr?.message);
  }

  return c.json(RESPOSTA_RECUPERACAO);
});

// Confere o código; cada erro conta, e após MAX_TENTATIVAS o código é invalidado.
const validarCodigo = async (db: DBWrapper, emailRaw: any, codeRaw: any) => {
  const email = normEmail(emailRaw);
  const code = typeof codeRaw === 'string' ? codeRaw.trim() : String(codeRaw ?? '');
  const user = email ? await db.prepare("SELECT * FROM usuarios WHERE LOWER(email) = ?").get(email) : null;
  const invalido = new HttpError(400, 'Código inválido ou expirado');
  if (!user || !user.reset_token || !user.reset_token_expires) throw invalido;
  if (user.reset_token_expires < new Date().toISOString()) throw invalido;
  if ((user.reset_attempts || 0) >= MAX_TENTATIVAS) throw invalido;
  if ((await sha256(code)) !== user.reset_token) {
    const tentativas = (user.reset_attempts || 0) + 1;
    if (tentativas >= MAX_TENTATIVAS) {
      await db.prepare("UPDATE usuarios SET reset_token = NULL, reset_token_expires = NULL, reset_attempts = 0 WHERE id = ?").run(user.id);
    } else {
      await db.prepare("UPDATE usuarios SET reset_attempts = ? WHERE id = ?").run(tentativas, user.id);
    }
    throw invalido;
  }
  return user;
};

app.post('/api/verify-reset-code', async (c) => {
  const db = new DBWrapper(c.env.DB);
  const { email, code } = await c.req.json().catch(() => ({}));
  await validarCodigo(db, email, code);
  return c.json({ success: true, message: 'Código verificado com sucesso. Agora você pode definir uma nova senha.' });
});

app.post('/api/reset-password-with-code', async (c) => {
  const db = new DBWrapper(c.env.DB);
  const { email, code, novaSenha } = await c.req.json().catch(() => ({}));
  if (typeof novaSenha !== 'string' || novaSenha.length < SENHA_MIN) {
    return c.json({ error: `A nova senha deve ter pelo menos ${SENHA_MIN} caracteres` }, 400);
  }
  const user = await validarCodigo(db, email, code);

  const hash = bcrypt.hashSync(novaSenha, 10);
  await db.prepare("UPDATE usuarios SET senha = ?, reset_token = NULL, reset_token_expires = NULL, reset_attempts = 0, primeiro_acesso = 0, token_version = COALESCE(token_version, 0) + 1 WHERE id = ?")
    .run(hash, user.id);
  await limparFalhas(db, `login:${normEmail(email)}`);

  return c.json({ success: true, message: 'Senha alterada com sucesso!' });
});

app.post('/api/change-password', auth, async (c) => {
  const db = new DBWrapper(c.env.DB);
  const { novaSenha, senhaAtual } = await c.req.json().catch(() => ({}));
  if (typeof novaSenha !== 'string' || novaSenha.length < SENHA_MIN) {
    return c.json({ error: `A nova senha deve ter pelo menos ${SENHA_MIN} caracteres` }, 400);
  }
  const atual = await db.prepare("SELECT * FROM usuarios WHERE id = ?").get(c.get('user').id);
  // Fora do primeiro acesso, exige a senha atual
  if (atual.primeiro_acesso !== 1) {
    if (typeof senhaAtual !== 'string' || !bcrypt.compareSync(senhaAtual, atual.senha)) {
      return c.json({ error: 'Senha atual incorreta' }, 400);
    }
  }
  const hash = bcrypt.hashSync(novaSenha, 10);
  await db.prepare("UPDATE usuarios SET senha = ?, primeiro_acesso = 0, token_version = COALESCE(token_version, 0) + 1 WHERE id = ?").run(hash, atual.id);
  // Tokens antigos deixam de valer; devolve um novo
  const novo = await db.prepare("SELECT id, token_version FROM usuarios WHERE id = ?").get(atual.id);
  return c.json({ success: true, token: assinarToken(c.env, novo) });
});


app.post('/api/usuarios/reset-password', auth, perm('Acesso', 'editar'), async (c) => {
  const db = new DBWrapper(c.env.DB);
  const user = c.get('user');
  const { usuario_id, nova_senha } = await c.req.json();
  const targetId = toInt(usuario_id);
  if (!targetId) return c.json({ error: 'ID de usuário inválido' }, 400);

  const target = await db.prepare("SELECT id, super_admin, perfil FROM usuarios WHERE id = ? AND empresa_id = ?").get(targetId, user.empresa_id);
  if (!target) return c.json({ error: 'Usuário não encontrado' }, 404);
  if (target.super_admin === 1 && !user.super_admin) {
    return c.json({ error: 'Acesso negado: Não é possível resetar senha de um Administrador Master' }, 403);
  }
  if (target.perfil === 'admin' && !isAdminUser(user)) {
    return c.json({ error: 'Acesso negado: somente administradores alteram outro administrador' }, 403);
  }
  if (typeof nova_senha !== 'string' || nova_senha.length < SENHA_MIN) {
    return c.json({ error: `A senha deve ter pelo menos ${SENHA_MIN} caracteres` }, 400);
  }

  const hash = bcrypt.hashSync(nova_senha, 10);
  await db.prepare("UPDATE usuarios SET senha = ?, primeiro_acesso = 1, token_version = COALESCE(token_version, 0) + 1 WHERE id = ? AND empresa_id = ?")
    .run(hash, targetId, user.empresa_id);
  return c.json({ success: true });
});

app.post('/api/usuarios/criar', auth, perm('Acesso', 'editar'), async (c) => {
  const db = new DBWrapper(c.env.DB);
  const user = c.get('user');
  const data = await c.req.json();
  const { nome, senha } = data;
  const email = normEmail(data.email);
  const perfil = data.perfil;
  const aluno_id = toInt(data.aluno_id);
  const professor_id = toInt(data.professor_id);
  const funcionario_id = toInt(data.funcionario_id);
  const curso_id = toInt(data.curso_id);
  const turma_id = toInt(data.turma_id);
  const ano_letivo = toInt(data.ano_letivo);

  if (!PERFIS_VALIDOS.includes(perfil)) return c.json({ error: 'Perfil inválido' }, 400);
  if (perfil === 'admin' && !isAdminUser(user)) return c.json({ error: 'Somente administradores criam outro administrador' }, 403);
  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return c.json({ error: 'E-mail inválido' }, 400);
  if (typeof senha !== 'string' || senha.length < SENHA_MIN) return c.json({ error: `A senha deve ter pelo menos ${SENHA_MIN} caracteres` }, 400);
  if (perfil === 'aluno' && !aluno_id) return c.json({ error: 'Usuário aluno precisa de um aluno vinculado' }, 400);
  await exigirDaEscola(db, user.empresa_id, [
    ['alunos', aluno_id], ['funcionarios', professor_id], ['funcionarios', funcionario_id], ['cursos', curso_id], ['turmas', turma_id]
  ]);

  const existente = await db.prepare("SELECT id FROM usuarios WHERE LOWER(email) = ?").get(email);
  if (existente) return c.json({ error: 'E-mail já cadastrado' }, 400);

  const hash = bcrypt.hashSync(senha, 10);
  const result = await db.prepare(`
    INSERT INTO usuarios (empresa_id, nome, email, senha, perfil, aluno_id, professor_id, funcionario_id, curso_id, turma_id, ano_letivo, primeiro_acesso, super_admin)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 0)
  `).run(user.empresa_id, nome, email, hash, perfil, aluno_id, professor_id, funcionario_id, curso_id, turma_id, ano_letivo);
  return c.json({ id: result.lastInsertRowid });
});

app.put('/api/usuarios/:id', auth, perm('Acesso', 'editar'), async (c) => {
  const db = new DBWrapper(c.env.DB);
  const user = c.get('user');
  const targetId = toInt(c.req.param('id'));

  const target = await db.prepare("SELECT id, super_admin, perfil FROM usuarios WHERE id = ? AND empresa_id = ?").get(targetId, user.empresa_id);
  if (!target) return c.json({ error: 'Usuário não encontrado' }, 404);
  if (target.super_admin === 1 && !user.super_admin) {
    return c.json({ error: 'Acesso negado: Não é possível editar um Administrador Master' }, 403);
  }

  const data = await c.req.json();
  const { nome, status } = data;
  const email = normEmail(data.email);
  const perfil = data.perfil;
  const curso_id = toInt(data.curso_id);
  const turma_id = toInt(data.turma_id);
  const ano_letivo = toInt(data.ano_letivo);

  if (!PERFIS_VALIDOS.includes(perfil)) return c.json({ error: 'Perfil inválido' }, 400);
  if ((perfil === 'admin' || target.perfil === 'admin') && !isAdminUser(user)) {
    return c.json({ error: 'Somente administradores alteram perfis de administrador' }, 403);
  }
  if (status && !['ativo', 'inativo'].includes(status)) return c.json({ error: 'Status inválido' }, 400);
  if (!email) return c.json({ error: 'E-mail inválido' }, 400);
  const emailEmUso = await db.prepare("SELECT id FROM usuarios WHERE LOWER(email) = ? AND id != ?").get(email, targetId);
  if (emailEmUso) return c.json({ error: 'E-mail já cadastrado' }, 400);
  await exigirDaEscola(db, user.empresa_id, [['cursos', curso_id], ['turmas', turma_id]]);

  await db.prepare(`
    UPDATE usuarios SET nome = ?, email = ?, perfil = ?, curso_id = ?, turma_id = ?, ano_letivo = ?, status = COALESCE(?, status),
      token_version = COALESCE(token_version, 0) + 1
    WHERE id = ? AND empresa_id = ?
  `).run(nome, email, perfil, curso_id, turma_id, ano_letivo, status || null, targetId, user.empresa_id);
  return c.json({ success: true });
});

app.delete('/api/usuarios/:id', auth, perm('Acesso', 'excluir'), async (c) => {
  const db = new DBWrapper(c.env.DB);
  const user = c.get('user');
  const id = toInt(c.req.param('id'));

  const target = await db.prepare("SELECT id, super_admin, perfil FROM usuarios WHERE id = ? AND empresa_id = ?").get(id, user.empresa_id);
  if (!target) return c.json({ error: 'Usuário não encontrado' }, 404);
  if (target.super_admin === 1 && !user.super_admin) {
    return c.json({ error: 'Acesso negado: Não é possível excluir um Administrador Master' }, 403);
  }
  if (target.perfil === 'admin' && !isAdminUser(user)) {
    return c.json({ error: 'Somente administradores excluem outro administrador' }, 403);
  }
  if (target.id === user.id) return c.json({ error: 'Você não pode excluir o próprio usuário' }, 400);

  await db.prepare("DELETE FROM permissoes WHERE usuario_id = ? AND empresa_id = ?").run(id, user.empresa_id);
  await db.prepare("DELETE FROM usuarios WHERE id = ? AND empresa_id = ?").run(id, user.empresa_id);
  return c.json({ success: true });
});

// Dados da escola: qualquer usuário logado lê (tema, nome), mas nunca a senha SMTP
app.get('/api/empresa', auth, async (c) => {
  const db = new DBWrapper(c.env.DB);
  const row = await db.prepare("SELECT * FROM empresas WHERE id = ?").get(c.get('user').empresa_id);
  return c.json(semSegredos(row));
});

app.post('/api/empresa', auth, perm('Configurações', 'editar'), async (c) => {
  const db = new DBWrapper(c.env.DB);
  const data = await c.req.json();
  const {
    nome, cnpj, endereco, telefone, email, diretor, secretario, logo_url,
    msg_cobranca_whatsapp, msg_cobranca_email, cor_primaria, tema,
    smtp_host, smtp_port, smtp_user, smtp_pass, smtp_from
  } = data;

  const currentUser = c.get('user');
  const existing = await db.prepare("SELECT cor_primaria, tema, smtp_pass FROM empresas WHERE id = ?").get(currentUser.empresa_id);

  // Só o super admin muda tema e cor
  const finalCor = currentUser.super_admin ? cor_primaria : (existing?.cor_primaria || '#4f46e5');
  const finalTema = currentUser.super_admin ? tema : (existing?.tema || 'light');
  // Senha SMTP em branco mantém a atual
  const finalSmtpPass = smtp_pass ? await encryptSecret(c.env, smtp_pass) : existing?.smtp_pass || null;

  await db.prepare(`
    UPDATE empresas SET
      nome = ?, cnpj = ?, endereco = ?, telefone = ?, email = ?,
      diretor = ?, secretario = ?, logo_url = ?,
      msg_cobranca_whatsapp = ?, msg_cobranca_email = ?,
      cor_primaria = ?, tema = ?,
      smtp_host = ?, smtp_port = ?, smtp_user = ?, smtp_pass = ?, smtp_from = ?
    WHERE id = ?
  `).run(
    nome, cnpj, endereco, telefone, email,
    diretor, secretario, logo_url,
    msg_cobranca_whatsapp, msg_cobranca_email,
    finalCor, finalTema,
    smtp_host, toInt(smtp_port), smtp_user, finalSmtpPass, smtp_from,
    currentUser.empresa_id
  );
  await atualizarCamposPresentes(db, 'empresas', currentUser.empresa_id, null, data, CAMPOS_INEP_ESCOLA);
  return c.json({ success: true });
});


    // Academic Endpoints
    app.get('/api/cursos', auth, staff, async (c) => {
  const db = new DBWrapper(c.env.DB);

      const rows = await db.prepare("SELECT * FROM cursos WHERE empresa_id = ?").all(c.get('user').empresa_id);
      return c.json(rows);
    });

    app.get('/api/disciplinas', auth, staff, async (c) => {
  const db = new DBWrapper(c.env.DB);

      const rows = await db.prepare("SELECT * FROM disciplinas WHERE empresa_id = ?").all(c.get('user').empresa_id);
      return c.json(rows);
    });

    app.get('/api/turmas', auth, staff, async (c) => {
  const db = new DBWrapper(c.env.DB);

      const rows = await db.prepare(`
        SELECT t.*, c.nome as curso_nome 
        FROM turmas t 
        JOIN cursos c ON t.curso_id = c.id 
        WHERE t.empresa_id = ?`).all(c.get('user').empresa_id);
      return c.json(rows);
    });

    // Student Endpoints
    app.get('/api/alunos', auth, staff, async (c) => {
      const db = new DBWrapper(c.env.DB);
      const empresa_id = c.get('user').empresa_id;

      const rows = await db.prepare(`
        SELECT a.*, t.nome as turma_nome, c.tipo as curso_tipo, m.data_matricula
        FROM alunos a
        LEFT JOIN turmas t ON a.turma_id = t.id
        LEFT JOIN cursos c ON t.curso_id = c.id
        LEFT JOIN matriculas m ON a.id = m.aluno_id AND a.turma_id = m.turma_id
        WHERE a.empresa_id = ?
      `).all(empresa_id || 0);
      return c.json(rows);
    });

    // ---------- Cadastro do aluno ----------
    // Campos gravados pelo formulário (inclui os do Educacenso). Listas são guardadas como JSON.
    const CAMPOS_ALUNO = [
      'nome', 'cpf', 'rg', 'data_nascimento', 'cidade_nascimento', 'cep', 'endereco', 'numero', 'bairro', 'cidade', 'estado',
      'foto', 'nome_pai', 'nome_mae', 'responsavel_legal', 'telefone', 'email', 'problemas_saude', 'problemas_saude_outros',
      'uso_medicamentos', 'medicamentos_quais', 'turma_id', 'posicao_sala', 'fileira', 'assento', 'whatsapp_responsavel', 'email_responsavel',
      // Educacenso
      'matricula', 'id_inep', 'nis', 'sexo', 'nome_social', 'cor_raca', 'nacionalidade', 'pais_origem', 'uf_nascimento', 'municipio_nascimento',
      'certidao_nascimento', 'zona_residencial', 'localizacao_diferenciada', 'deficiencia', 'deficiencia_tipo', 'deficiencias',
      'recursos_avaliacao', 'transporte_escolar', 'transporte_poder_publico', 'transporte_veiculos'
    ];
    const CAMPOS_ALUNO_INT = new Set(['turma_id', 'posicao_sala', 'fileira', 'assento']);
    const CAMPOS_ALUNO_BOOL = new Set(['uso_medicamentos', 'deficiencia', 'transporte_escolar']);
    const CAMPOS_ALUNO_LISTA = new Set(['problemas_saude', 'deficiencias', 'recursos_avaliacao', 'transporte_veiculos']);

    const valoresAluno = (data: any) => {
      const v: Record<string, any> = {};
      for (const k of CAMPOS_ALUNO) {
        const raw = data[k];
        if (CAMPOS_ALUNO_INT.has(k)) v[k] = toInt(raw);
        else if (CAMPOS_ALUNO_BOOL.has(k)) v[k] = raw ? 1 : 0;
        else if (CAMPOS_ALUNO_LISTA.has(k)) {
          const lista = Array.isArray(raw) ? raw : (typeof raw === 'string' && raw.startsWith('[') ? JSON.parse(raw) : []);
          v[k] = JSON.stringify(lista.filter((x: any) => typeof x === 'string').slice(0, 50));
        }
        else v[k] = raw === undefined || raw === '' ? null : raw;
      }
      v.cpf = v.cpf ? String(v.cpf).replace(/\D/g, '') || null : null;
      v.id_inep = v.id_inep ? String(v.id_inep).replace(/\D/g, '') || null : null;
      if (!v.deficiencia) { v.deficiencias = '[]'; v.deficiencia_tipo = null; }
      if (!v.transporte_escolar) { v.transporte_poder_publico = null; v.transporte_veiculos = '[]'; }
      return v;
    };

    // Cadastro único na rede: o mesmo CPF ou código INEP não pode existir em duas escolas da rede.
    // Na edição, só confere o campo que mudou (duplicados antigos aparecem em /api/rede/duplicados e não travam o cadastro).
    const conferirCadastroUnico = async (db: DBWrapper, user: any, v: any, alunoId: number | null, anterior: any = null) => {
      if (!v.nome || !String(v.nome).trim()) throw new HttpError(400, 'Nome do aluno é obrigatório');
      if (v.cpf && v.cpf.length !== 11) throw new HttpError(400, 'CPF deve ter 11 dígitos');
      if (v.id_inep && v.id_inep.length !== 12) throw new HttpError(400, 'O código INEP do aluno deve ter 12 dígitos');
      for (const [campo, rotulo] of [['cpf', 'CPF'], ['id_inep', 'código INEP']] as const) {
        if (!v[campo] || (anterior && anterior[campo] === v[campo])) continue;
        const outro = await db.prepare(`
          SELECT a.id, a.empresa_id, e.nome AS escola FROM alunos a JOIN empresas e ON e.id = a.empresa_id
          WHERE a.${campo} = ? AND a.id != ? AND (a.empresa_id = ? OR e.rede_id = ?) LIMIT 1
        `).get(v[campo], alunoId || 0, user.empresa_id, user.rede_id ?? -1);
        if (outro) {
          if (outro.empresa_id === user.empresa_id) throw new HttpError(400, `Já existe outro aluno nesta escola com este ${rotulo}.`);
          throw new HttpError(409, `Este aluno já tem cadastro na rede (${outro.escola}). Use a transferência para trazê-lo, em vez de criar um novo cadastro.`);
        }
      }
    };

    // Garante a matrícula "cursando" do aluno na turma (por escola e ano letivo da turma).
    const garantirMatricula = async (db: DBWrapper, empresaId: any, alunoId: number, turmaId: number | null, tipoIngresso = 'matricula') => {
      if (!turmaId) return null;
      const turma = await db.prepare("SELECT id, ano_letivo FROM turmas WHERE id = ? AND empresa_id = ?").get(turmaId, empresaId);
      if (!turma) throw new HttpError(404, 'Turma não encontrada nesta escola');
      const ano = turma.ano_letivo ?? null;
      const atual = await db.prepare("SELECT id, empresa_id, turma_id FROM matriculas WHERE aluno_id = ? AND situacao = 'cursando' AND COALESCE(ano_letivo, 0) = COALESCE(?, 0)").get(alunoId, ano);
      if (atual) {
        if (atual.empresa_id !== empresaId) throw new HttpError(409, 'O aluno já está matriculado em outra escola da rede neste ano. Use a transferência.');
        if (atual.turma_id !== turmaId) await db.prepare("UPDATE matriculas SET turma_id = ? WHERE id = ?").run(turmaId, atual.id);
        return atual.id;
      }
      // Novo ano letivo: matrículas "cursando" de anos anteriores nesta escola são concluídas
      if (ano) {
        await db.prepare("UPDATE matriculas SET situacao = 'concluido', status = 'encerrada', data_saida = COALESCE(data_saida, ?) WHERE aluno_id = ? AND empresa_id = ? AND situacao = 'cursando' AND ano_letivo IS NOT NULL AND ano_letivo < ?")
          .run(new Date().toISOString().split('T')[0], alunoId, empresaId, ano);
      }
      const r = await db.prepare("INSERT INTO matriculas (empresa_id, aluno_id, turma_id, data_matricula, status, situacao, ano_letivo, tipo_ingresso) VALUES (?, ?, ?, ?, 'ativa', 'cursando', ?, ?)")
        .run(empresaId, alunoId, turmaId, new Date().toISOString().split('T')[0], ano, tipoIngresso);
      return r.lastInsertRowid;
    };

    app.post('/api/alunos', auth, perm('Alunos', 'editar'), async (c) => {
      const db = new DBWrapper(c.env.DB);
      const user = c.get('user');
      const v = valoresAluno(await c.req.json());
      await exigirDaEscola(db, user.empresa_id, [['turmas', v.turma_id]]);
      await conferirCadastroUnico(db, user, v, null);

      const cols = [...CAMPOS_ALUNO, 'empresa_id'];
      const result = await db.prepare(`INSERT INTO alunos (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`)
        .run(...CAMPOS_ALUNO.map(k => v[k]), user.empresa_id);
      const alunoId = Number(result.lastInsertRowid);
      await garantirMatricula(db, user.empresa_id, alunoId, v.turma_id);
      return c.json({ id: alunoId });
    });

    // Employee Endpoints
    app.get('/api/funcionarios', auth, staff, async (c) => {
  const db = new DBWrapper(c.env.DB);

      const rows = await db.prepare("SELECT * FROM funcionarios WHERE empresa_id = ?").all(c.get('user').empresa_id);
      return c.json(rows);
    });

    app.post('/api/funcionarios', auth, perm('Funcionários', 'editar'), async (c) => {
  const db = new DBWrapper(c.env.DB);

      const data = await c.req.json();
      let { 
        nome, cpf, rg = null, cep = null, endereco = null, numero = null, bairro = null, cidade = null, estado = null, 
        telefone = null, email = null, foto = null, cargo = null, data_admissao = null
      } = data;
      
      // Clean CPF
      cpf = cpf ? cpf.replace(/\D/g, '') : null;
      if (cpf) {
        const existing = await db.prepare("SELECT id FROM funcionarios WHERE cpf = ? AND empresa_id = ?").get(cpf, c.get('user').empresa_id);
        if (existing) {
          return c.json({ error: 'Já existe um funcionário cadastrado com este CPF.' }, 400);
        }
      }

      const disciplina_id = toInt(data.disciplina_id);
      const turma_id = toInt(data.turma_id);
      await exigirDaEscola(db, c.get('user').empresa_id, [['disciplinas', disciplina_id], ['turmas', turma_id]]);

      const result = await db.prepare(`
        INSERT INTO funcionarios (
          nome, cpf, rg, cep, endereco, numero, bairro, cidade, estado, 
          telefone, email, foto, cargo, data_admissao, disciplina_id, turma_id, empresa_id
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        nome, cpf, rg, cep, endereco, numero, bairro, cidade, estado, 
        telefone, email, foto, cargo, data_admissao, disciplina_id, turma_id, c.get('user').empresa_id
      );
      await atualizarCamposPresentes(db, 'funcionarios', result.lastInsertRowid, c.get('user').empresa_id, data, CAMPOS_INEP_FUNCIONARIO);
      return c.json({ id: result.lastInsertRowid });
    });

    app.post('/api/funcionarios/:id', auth, perm('Funcionários', 'editar'), async (c) => {
      const db = new DBWrapper(c.env.DB);
      const data = await c.req.json();
      let { 
        nome, cpf, rg = null, cep = null, endereco = null, numero = null, bairro = null, cidade = null, estado = null, 
        telefone = null, email = null, foto = null, cargo = null, data_admissao = null
      } = data;
      
      // Clean CPF
      cpf = cpf ? cpf.replace(/\D/g, '') : null;
      if (cpf) {
        const existing = await db.prepare("SELECT id FROM funcionarios WHERE cpf = ? AND empresa_id = ? AND id != ?").get(cpf, c.get('user').empresa_id, c.req.param('id'));
        if (existing) {
          return c.json({ error: 'Já existe outro funcionário cadastrado com este CPF.' }, 400);
        }
      }

      const disciplina_id = toInt(data.disciplina_id);
      const turma_id = toInt(data.turma_id);
      await exigirDaEscola(db, c.get('user').empresa_id, [['disciplinas', disciplina_id], ['turmas', turma_id]]);

      await db.prepare(`
        UPDATE funcionarios SET 
          nome = ?, cpf = ?, rg = ?, cep = ?, endereco = ?, numero = ?, bairro = ?, cidade = ?, estado = ?, 
          telefone = ?, email = ?, foto = ?, cargo = ?, data_admissao = ?, disciplina_id = ?, turma_id = ?
        WHERE id = ? AND empresa_id = ?
      `).run(
        nome, cpf, rg, cep, endereco, numero, bairro, cidade, estado, 
        telefone, email, foto, cargo, data_admissao, disciplina_id, turma_id, c.req.param('id'), c.get('user').empresa_id
      );
      await atualizarCamposPresentes(db, 'funcionarios', c.req.param('id'), c.get('user').empresa_id, data, CAMPOS_INEP_FUNCIONARIO);
      return c.json({ success: true });
    });

    // Transfer Endpoints
    app.get('/api/empresas-rede', auth, perm('Transferências', 'acessar'), async (c) => {
      const db = new DBWrapper(c.env.DB);
      const empresa_id = c.get('user').empresa_id;
      // Só escolas da mesma rede
      const rows = await db.prepare("SELECT id, nome FROM empresas WHERE id != ? AND rede_id = ?").all(empresa_id || 0, c.get('user').rede_id ?? -1);
      return c.json(rows);
    });

    app.get('/api/todas-empresas', auth, superOnly, async (c) => {
      const db = new DBWrapper(c.env.DB);
      // Dados completos (menos a senha SMTP) para o formulário de edição não apagar campos
      const rows = await db.prepare("SELECT e.*, r.nome AS rede_nome FROM empresas e LEFT JOIN redes r ON r.id = e.rede_id ORDER BY e.nome").all();
      return c.json(rows.map(semSegredos));
    });

    app.post('/api/empresas', auth, superOnly, async (c) => {
      const db = new DBWrapper(c.env.DB);
      try {
        const body = await c.req.json();
        const { nome, cnpj, endereco, telefone, email, admin_email, admin_senha } = body;
        if (!nome) return c.json({ error: 'Nome da escola é obrigatório' }, 400);
        const rede = toInt(body.rede_id)
          ? await db.prepare("SELECT id FROM redes WHERE id = ?").get(toInt(body.rede_id))
          : await db.prepare("SELECT MIN(id) AS id FROM redes").get();
        if (!rede?.id) return c.json({ error: 'Rede não encontrada' }, 404);
        
        const res = await db.prepare("INSERT INTO empresas (nome, cnpj, endereco, telefone, email, rede_id) VALUES (?, ?, ?, ?, ?, ?)").run(nome, cnpj, endereco, telefone, email, rede.id);
        const empresaId = res.lastInsertRowid;
        await atualizarCamposPresentes(db, 'empresas', empresaId, null, body, CAMPOS_INEP_ESCOLA);

        // Ensure usuarios table has reset_token columns (in case init-db was run before they were added)
        try {
          await db.exec("ALTER TABLE usuarios ADD COLUMN reset_token TEXT");
        } catch (e) {}
        try {
          await db.exec("ALTER TABLE usuarios ADD COLUMN reset_token_expires DATETIME");
        } catch (e) {}

        // Create admin user for this school if credentials provided
        if (admin_email && admin_senha) {
          if (String(admin_senha).length < SENHA_MIN) return c.json({ error: `A senha do admin deve ter pelo menos ${SENHA_MIN} caracteres` }, 400);
          const jaExiste = await db.prepare("SELECT id FROM usuarios WHERE LOWER(email) = ?").get(normEmail(admin_email));
          if (jaExiste) return c.json({ error: 'E-mail do admin já cadastrado' }, 400);
          const hash = bcrypt.hashSync(admin_senha, 10);
          await db.prepare("INSERT INTO usuarios (empresa_id, nome, email, senha, perfil, super_admin) VALUES (?, ?, ?, ?, ?, ?)").run(empresaId, `Admin ${nome}`, normEmail(admin_email), hash, 'admin', 0);
        }
        
        return c.json({ id: empresaId });
      } catch (err: any) {
        console.error('Erro ao cadastrar empresa:', err);
        return c.json({ error: 'Erro ao cadastrar escola' }, 500);
      }
    });

    app.put('/api/empresas/:id', auth, superOnly, async (c) => {
      const db = new DBWrapper(c.env.DB);
      const body = await c.req.json();
      const { 
        nome, cnpj, endereco, telefone, email, cor_primaria, tema, 
        diretor, secretario, logo_url, msg_cobranca_whatsapp, msg_cobranca_email,
        smtp_host, smtp_port, smtp_user, smtp_from
      } = body;
      const atual = await db.prepare("SELECT smtp_pass FROM empresas WHERE id = ?").get(toInt(c.req.param('id')));
      if (!atual) return c.json({ error: 'Escola não encontrada' }, 404);
      const smtp_pass = body.smtp_pass ? await encryptSecret(c.env, body.smtp_pass) : atual.smtp_pass;
      await db.prepare(`
        UPDATE empresas SET 
          nome = ?, cnpj = ?, endereco = ?, telefone = ?, email = ?, 
          cor_primaria = ?, tema = ?, diretor = ?, secretario = ?, 
          logo_url = ?, msg_cobranca_whatsapp = ?, msg_cobranca_email = ?,
          smtp_host = ?, smtp_port = ?, smtp_user = ?, smtp_pass = ?, smtp_from = ?
        WHERE id = ?
      `).run(
        nome, cnpj, endereco, telefone, email, cor_primaria, tema, 
        diretor, secretario, logo_url, msg_cobranca_whatsapp, msg_cobranca_email,
        smtp_host, toInt(smtp_port), smtp_user, smtp_pass, smtp_from,
        c.req.param('id')
      );
      await atualizarCamposPresentes(db, 'empresas', c.req.param('id'), null, body, CAMPOS_INEP_ESCOLA);
      if ('rede_id' in body) {
        const rede = await db.prepare("SELECT id FROM redes WHERE id = ?").get(toInt(body.rede_id));
        if (!rede) return c.json({ error: 'Rede não encontrada' }, 404);
        await db.prepare("UPDATE empresas SET rede_id = ? WHERE id = ?").run(rede.id, toInt(c.req.param('id')));
      }
      return c.json({ success: true });
    });

    app.delete('/api/empresas/:id', auth, superOnly, async (c) => {
      const db = new DBWrapper(c.env.DB);
      const empresa_id = toInt(c.req.param('id'));

      // Cascading delete for all tables related to this empresa
      const tables = [
        'usuarios', 'cursos', 'disciplinas', 'turmas', 
        'alunos', 'matriculas', 'notas', 'frequencias', 
        'historico_remanejamentos', 'financeiro', 'comunicados', 
        'comunicados_lidos', 'solicitacoes_documentos', 'solicitacoes_financeiras',
        'funcionarios', 'permissoes', 'professor_vinculos', 'professores'
      ];

      for (const table of tables) {
        await db.prepare(`DELETE FROM ${table} WHERE empresa_id = ?`).run(empresa_id);
      }
      await db.prepare("DELETE FROM transferencias WHERE escola_origem_id = ? OR escola_destino_id = ?").run(empresa_id, empresa_id);

      await db.prepare("DELETE FROM empresas WHERE id = ?").run(empresa_id);
      return c.json({ success: true });
    });

    app.get('/api/transferencias', auth, perm('Transferências', 'acessar'), async (c) => {
      const db = new DBWrapper(c.env.DB);
      const empresa_id = c.get('user').empresa_id;
      
      const rows = await db.prepare(`
        SELECT t.*, a.nome as aluno_nome, e_origem.nome as escola_origem_nome, e_destino.nome as escola_destino_nome
        FROM transferencias t
        JOIN alunos a ON t.aluno_id = a.id
        LEFT JOIN empresas e_origem ON t.escola_origem_id = e_origem.id
        LEFT JOIN empresas e_destino ON t.escola_destino_id = e_destino.id
        WHERE t.escola_origem_id = ? OR t.escola_destino_id = ?
        ORDER BY t.data_solicitacao DESC
      `).all(empresa_id, empresa_id);
      
      return c.json(rows);
    });

    app.post('/api/transferencias', auth, perm('Transferências', 'editar'), async (c) => {
      const db = new DBWrapper(c.env.DB);
      const data = await c.req.json();
      const { tipo, escola_externa_nome, motivo, observacoes } = data;
      const aluno_id = toInt(data.aluno_id);
      const escola_origem_id = c.get('user').empresa_id;
      const data_solicitacao = new Date().toISOString();

      if (!['interna', 'externa'].includes(tipo)) return c.json({ error: 'Tipo de transferência inválido' }, 400);
      // O aluno precisa ser desta escola
      await exigirDaEscola(db, escola_origem_id, [['alunos', aluno_id]]);

      let escola_destino_id: number | null = null;
      if (tipo === 'interna') {
        escola_destino_id = toInt(data.escola_destino_id);
        if (!escola_destino_id || escola_destino_id === escola_origem_id) return c.json({ error: 'Escola de destino inválida' }, 400);
        const destino = await db.prepare("SELECT id FROM empresas WHERE id = ? AND rede_id = ?").get(escola_destino_id, c.get('user').rede_id ?? -1);
        if (!destino) return c.json({ error: 'Escola de destino não encontrada nesta rede' }, 404);
      }

      const pendente = await db.prepare("SELECT id FROM transferencias WHERE aluno_id = ? AND status = 'pendente'").get(aluno_id);
      if (pendente) return c.json({ error: 'Já existe uma transferência pendente para este aluno' }, 400);

      const res = await db.prepare(`
        INSERT INTO transferencias (aluno_id, escola_origem_id, escola_destino_id, tipo, escola_externa_nome, motivo, status, data_solicitacao, observacoes)
        VALUES (?, ?, ?, ?, ?, ?, 'pendente', ?, ?)
      `).run(aluno_id, escola_origem_id, escola_destino_id, tipo, tipo === 'externa' ? escola_externa_nome : null, motivo, data_solicitacao, observacoes);

      return c.json({ id: res.lastInsertRowid });
    });

    // Escola de destino pede um aluno de outra escola da rede pelo CPF
    app.post('/api/transferencias/requisitar', auth, perm('Transferências', 'editar'), async (c) => {
      const db = new DBWrapper(c.env.DB);
      const data = await c.req.json();
      const { motivo, observacoes } = data;
      const escola_origem_id = toInt(data.escola_origem_id);
      const escola_destino_id = c.get('user').empresa_id;
      const data_solicitacao = new Date().toISOString();
      const cpf = String(data.aluno_cpf || '').replace(/\D/g, '');
      const chave = `requisitar:${escola_destino_id}`;

      if (!escola_origem_id || escola_origem_id === escola_destino_id || cpf.length !== 11) {
        return c.json({ error: 'Dados inválidos' }, 400);
      }
      // Limita buscas para impedir varredura de CPFs de outras escolas
      if (await estaBloqueado(db, chave)) {
        return c.json({ error: `Muitas buscas sem resultado. Tente novamente em ${BLOQUEIO_MINUTOS} minutos.` }, 429);
      }

      const mesmaRede = await db.prepare("SELECT id FROM empresas WHERE id = ? AND rede_id = ?").get(escola_origem_id, c.get('user').rede_id ?? -1);
      if (!mesmaRede) return c.json({ error: 'Escola de origem não encontrada nesta rede' }, 404);
      const aluno = await db.prepare("SELECT id FROM alunos WHERE cpf = ? AND empresa_id = ?").get(cpf, escola_origem_id);
      if (!aluno) {
        await registrarFalha(db, chave);
        return c.json({ error: 'Aluno não encontrado na escola de origem com este CPF.' }, 404);
      }
      const pendente = await db.prepare("SELECT id FROM transferencias WHERE aluno_id = ? AND status = 'pendente'").get(aluno.id);
      if (pendente) return c.json({ error: 'Já existe uma transferência pendente para este aluno' }, 400);

      const res = await db.prepare(`
        INSERT INTO transferencias (aluno_id, escola_origem_id, escola_destino_id, tipo, motivo, status, data_solicitacao, observacoes)
        VALUES (?, ?, ?, 'interna', ?, 'pendente', ?, ?)
      `).run(aluno.id, escola_origem_id, escola_destino_id, motivo, data_solicitacao, observacoes);

      return c.json({ id: res.lastInsertRowid });
    });

    app.post('/api/transferencias/:id/status', auth, perm('Transferências', 'editar'), async (c) => {
      const db = new DBWrapper(c.env.DB);
      const { status, observacoes } = await c.req.json();
      const id = toInt(c.req.param('id'));
      const empresa_id = c.get('user').empresa_id;
      const data_aprovacao = new Date().toISOString();

      if (!['aprovada', 'rejeitada', 'cancelada'].includes(status)) return c.json({ error: 'Status inválido' }, 400);

      const transfer = await db.prepare("SELECT * FROM transferencias WHERE id = ?").get(id);
      if (!transfer || (transfer.escola_origem_id !== empresa_id && transfer.escola_destino_id !== empresa_id)) {
        return c.json({ error: 'Transferência não encontrada' }, 404);
      }
      if (transfer.status !== 'pendente') return c.json({ error: 'Esta transferência já foi finalizada' }, 400);

      if (status === 'aprovada') {
        if (transfer.escola_origem_id !== empresa_id) {
          return c.json({ error: 'Apenas a escola de origem pode aprovar a saída do aluno.' }, 403);
        }
        // O aluno ainda precisa estar na escola de origem
        const aluno = await db.prepare("SELECT id FROM alunos WHERE id = ? AND empresa_id = ?").get(transfer.aluno_id, transfer.escola_origem_id);
        if (!aluno) return c.json({ error: 'O aluno não pertence mais à escola de origem' }, 400);

        if (transfer.tipo === 'interna' && transfer.escola_destino_id) {
          const origem = transfer.escola_origem_id;
          const destino = transfer.escola_destino_id;
          await db.prepare("UPDATE alunos SET empresa_id = ?, turma_id = NULL WHERE id = ? AND empresa_id = ?").run(destino, transfer.aluno_id, origem);
          // Usuário do aluno muda de escola e perde as sessões abertas
          await db.prepare("UPDATE usuarios SET empresa_id = ?, turma_id = NULL, token_version = COALESCE(token_version, 0) + 1 WHERE aluno_id = ? AND empresa_id = ?").run(destino, transfer.aluno_id, origem);
          await db.prepare("DELETE FROM permissoes WHERE empresa_id = ? AND usuario_id IN (SELECT id FROM usuarios WHERE aluno_id = ?)").run(origem, transfer.aluno_id);

          // O histórico acadêmico acompanha o aluno; o financeiro fica com a escola de origem
          await db.prepare("UPDATE frequencias SET empresa_id = ? WHERE aluno_id = ? AND empresa_id = ?").run(destino, transfer.aluno_id, origem);
          await db.prepare("UPDATE notas SET empresa_id = ? WHERE aluno_id = ? AND empresa_id = ?").run(destino, transfer.aluno_id, origem);
          await db.prepare("UPDATE matriculas SET status = 'transferida', situacao = 'transferido', data_saida = ? WHERE aluno_id = ? AND empresa_id = ? AND situacao = 'cursando'")
            .run(data_aprovacao.split('T')[0], transfer.aluno_id, origem);
        } else if (transfer.tipo === 'externa') {
          await db.prepare("UPDATE alunos SET status = 'transferido', turma_id = NULL WHERE id = ? AND empresa_id = ?").run(transfer.aluno_id, empresa_id);
          await db.prepare("UPDATE matriculas SET status = 'transferida', situacao = 'transferido', data_saida = ? WHERE aluno_id = ? AND empresa_id = ? AND situacao = 'cursando'")
            .run(data_aprovacao.split('T')[0], transfer.aluno_id, empresa_id);
        }
      }

      await db.prepare(`
        UPDATE transferencias SET status = ?, data_aprovacao = ?, observacoes = COALESCE(?, observacoes)
        WHERE id = ?
      `).run(status, data_aprovacao, observacoes ?? null, id);

      return c.json({ success: true });
    });

    app.get('/api/escola-atual', auth, async (c) => {
      const db = new DBWrapper(c.env.DB);
      const row = await db.prepare("SELECT * FROM empresas WHERE id = ?").get(c.get('user').empresa_id);
      return c.json(semSegredos(row));
    });


    app.get('/api/professor-vinculos/:funcionarioId', auth, staff, async (c) => {
      const db = new DBWrapper(c.env.DB);
      const rows = await db.prepare("SELECT * FROM professor_vinculos WHERE funcionario_id = ? AND empresa_id = ?").all(c.req.param('funcionarioId'), c.get('user').empresa_id);
      return c.json(rows);
    });

    app.post('/api/professor-vinculos/add', auth, perm('Funcionários', 'editar'), async (c) => {
      const db = new DBWrapper(c.env.DB);
      const { funcionario_id, disciplina_id, turma_id } = await c.req.json();
      await exigirDaEscola(db, c.get('user').empresa_id, [['funcionarios', funcionario_id], ['disciplinas', disciplina_id], ['turmas', turma_id]]);
      
      const result = await db.prepare("INSERT INTO professor_vinculos (empresa_id, funcionario_id, disciplina_id, turma_id) VALUES (?, ?, ?, ?)")
        .run(c.get('user').empresa_id, funcionario_id, disciplina_id, turma_id);
        
      return c.json({ success: true, id: result.lastInsertRowid });
    });

    app.delete('/api/professor-vinculos/:id', auth, perm('Funcionários', 'editar'), async (c) => {
      const db = new DBWrapper(c.env.DB);
      const id = toInt(c.req.param('id'));
      await db.prepare("DELETE FROM professor_vinculos WHERE id = ? AND empresa_id = ?").run(id, c.get('user').empresa_id);
      return c.json({ success: true });
    });

    app.post('/api/professor-vinculos', auth, perm('Funcionários', 'editar'), async (c) => {
      const db = new DBWrapper(c.env.DB);
      const { funcionario_id, vinculos } = await c.req.json();
      const empresaId = c.get('user').empresa_id;
      await exigirDaEscola(db, empresaId, [['funcionarios', funcionario_id]]);
      if (vinculos && Array.isArray(vinculos)) {
        for (const v of vinculos) {
          await exigirDaEscola(db, empresaId, [['disciplinas', v.disciplina_id], ['turmas', v.turma_id]]);
        }
      }
      
      await db.prepare("DELETE FROM professor_vinculos WHERE funcionario_id = ? AND empresa_id = ?").run(funcionario_id, c.get('user').empresa_id);
      
      if (vinculos && Array.isArray(vinculos)) {
        for (const v of vinculos) {
          await db.prepare("INSERT INTO professor_vinculos (empresa_id, funcionario_id, disciplina_id, turma_id) VALUES (?, ?, ?, ?)")
            .run(c.get('user').empresa_id, funcionario_id, v.disciplina_id, v.turma_id);
        }
      }
      
      return c.json({ success: true });
    });

    app.delete('/api/funcionarios/:id', auth, perm('Funcionários', 'excluir'), async (c) => {
      const db = new DBWrapper(c.env.DB);
      const id = toInt(c.req.param('id'));
      const empresa_id = c.get('user').empresa_id;

      // 1. Delete professor vinculos
      await db.prepare("DELETE FROM professor_vinculos WHERE funcionario_id = ? AND empresa_id = ?").run(id, empresa_id);
      
      // 2. Delete linked user and their permissions
      const linkedUser = await db.prepare("SELECT id FROM usuarios WHERE (professor_id = ? OR funcionario_id = ?) AND empresa_id = ?").get(id, id, empresa_id) as any;
      if (linkedUser) {
        await db.prepare("DELETE FROM permissoes WHERE usuario_id = ? AND empresa_id = ?").run(linkedUser.id, empresa_id);
        await db.prepare("DELETE FROM usuarios WHERE id = ? AND empresa_id = ?").run(linkedUser.id, empresa_id);
      }

      // 3. Delete the funcionario
      await db.prepare("DELETE FROM funcionarios WHERE id = ? AND empresa_id = ?").run(id, empresa_id);
      
      return c.json({ success: true });
    });

    // Permission Endpoints
    app.get('/api/permissoes/:usuarioId', auth, async (c) => {
  const db = new DBWrapper(c.env.DB);
      const u = c.get('user');
      if (toInt(c.req.param('usuarioId')) !== u.id && !(await temPermissao(db, u, ['Acesso'], 'acessar'))) {
        return c.json({ error: 'Acesso negado' }, 403);
      }

      const rows = await db.prepare("SELECT * FROM permissoes WHERE usuario_id = ? AND empresa_id = ?").all(c.req.param('usuarioId'), c.get('user').empresa_id);
      return c.json(rows);
    });

    app.post('/api/permissoes', auth, perm('Acesso', 'editar'), async (c) => {
      const db = new DBWrapper(c.env.DB);
      const user = c.get('user');
      const { usuario_id, tela, pode_acessar, pode_editar, pode_excluir } = await c.req.json();
      const alvo = await db.prepare("SELECT id, perfil FROM usuarios WHERE id = ? AND empresa_id = ?").get(toInt(usuario_id), user.empresa_id);
      if (!alvo) return c.json({ error: 'Usuário não encontrado' }, 404);
      if (alvo.perfil === 'aluno') return c.json({ error: 'Alunos não recebem permissões de telas' }, 400);
      if (alvo.id === user.id && !isAdminUser(user)) return c.json({ error: 'Você não pode alterar as próprias permissões' }, 403);
      if (typeof tela !== 'string' || !tela) return c.json({ error: 'Tela inválida' }, 400);
      const existing = await db.prepare("SELECT id FROM permissoes WHERE usuario_id = ? AND tela = ? AND empresa_id = ?").get(usuario_id, tela, c.get('user').empresa_id) as any;
      
      if (existing) {
        await db.prepare("UPDATE permissoes SET pode_acessar = ?, pode_editar = ?, pode_excluir = ? WHERE id = ?").run(
          pode_acessar ? 1 : 0, 
          pode_editar ? 1 : 0, 
          pode_excluir ? 1 : 0, 
          existing.id
        );
      } else {
        await db.prepare("INSERT INTO permissoes (usuario_id, tela, pode_acessar, pode_editar, pode_excluir, empresa_id) VALUES (?, ?, ?, ?, ?, ?)")
          .run(usuario_id, tela, pode_acessar ? 1 : 0, pode_editar ? 1 : 0, pode_excluir ? 1 : 0, c.get('user').empresa_id);
      }
      return c.json({ success: true });
    });

    app.get('/api/usuarios', auth, perm('Acesso', 'acessar'), async (c) => {
      const db = new DBWrapper(c.env.DB);
      const user = c.get('user');

      let query = "SELECT id, nome, email, perfil, aluno_id, professor_id, funcionario_id, super_admin FROM usuarios WHERE empresa_id = ?";
      let params: any[] = [user.empresa_id];

      // Se não for super admin, não vê outros super admins
      if (!user.super_admin) {
        query += " AND (super_admin = 0 OR super_admin IS NULL)";
      }

      const rows = await db.prepare(query).all(...params);
      return c.json(rows);
    });

    app.post('/api/alunos/:id', auth, perm('Alunos', 'editar'), async (c) => {
      const db = new DBWrapper(c.env.DB);
      const user = c.get('user');
      const empresaId = user.empresa_id;
      const alunoId = toInt(c.req.param('id'));
      const data = await c.req.json();
      const v = valoresAluno(data);
      await exigirDaEscola(db, empresaId, [['alunos', alunoId], ['turmas', v.turma_id]]);
      const currentAluno = await db.prepare("SELECT turma_id, cpf, id_inep FROM alunos WHERE id = ? AND empresa_id = ?").get(alunoId, empresaId) as any;
      await conferirCadastroUnico(db, user, v, alunoId, currentAluno);
      if (currentAluno && currentAluno.turma_id !== v.turma_id) {
        await db.prepare("INSERT INTO historico_remanejamentos (empresa_id, aluno_id, turma_anterior_id, turma_nova_id, data_remanejamento, motivo) VALUES (?, ?, ?, ?, ?, ?)")
          .run(empresaId, alunoId, currentAluno.turma_id, v.turma_id, new Date().toISOString(), data.motivo_remanejamento || 'Remanejamento de turma');

        if (v.turma_id) {
          const antiga = currentAluno.turma_id ? await db.prepare("SELECT ano_letivo FROM turmas WHERE id = ? AND empresa_id = ?").get(currentAluno.turma_id, empresaId) : null;
          const nova = await db.prepare("SELECT curso_id, ano_letivo FROM turmas WHERE id = ? AND empresa_id = ?").get(v.turma_id, empresaId) as any;
          const mesmoAno = !antiga || (antiga.ano_letivo ?? null) === (nova?.ano_letivo ?? null);
          // Remanejamento dentro do mesmo ano leva notas e frequência do ano (casando disciplinas pelo nome)
          if (nova && mesmoAno && currentAluno.turma_id) {
            const newDisciplinas = await db.prepare("SELECT id, nome FROM disciplinas WHERE curso_id = ? AND empresa_id = ?").all(nova.curso_id, empresaId) as any[];
            for (const d of newDisciplinas) {
              for (const t of ['notas', 'frequencias']) {
                await db.prepare(`
                  UPDATE ${t} SET turma_id = ?, disciplina_id = ?
                  WHERE aluno_id = ? AND empresa_id = ? AND turma_id = ? AND disciplina_id IN (
                    SELECT id FROM disciplinas WHERE empresa_id = ? AND UPPER(TRIM(nome)) = UPPER(TRIM(?))
                  )
                `).run(v.turma_id, d.id, alunoId, empresaId, currentAluno.turma_id, empresaId, d.nome);
              }
            }
          }
          let tipo = 'rematricula';
          if (currentAluno.turma_id && mesmoAno) tipo = 'remanejamento';
          else if (!currentAluno.turma_id) {
            const ultima = await db.prepare("SELECT situacao FROM matriculas WHERE aluno_id = ? ORDER BY id DESC LIMIT 1").get(alunoId);
            tipo = ultima?.situacao === 'transferido' ? 'transferencia' : ultima ? 'rematricula' : 'matricula';
          }
          await garantirMatricula(db, empresaId, alunoId!, v.turma_id, tipo);
        }
      }

      await db.prepare(`UPDATE alunos SET ${CAMPOS_ALUNO.map(k => `${k} = ?`).join(', ')} WHERE id = ? AND empresa_id = ?`)
        .run(...CAMPOS_ALUNO.map(k => v[k]), alunoId, empresaId);
      return c.json({ success: true });
    });

    app.delete('/api/alunos/:id', auth, perm('Alunos', 'excluir'), async (c) => {
      const db = new DBWrapper(c.env.DB);
      const id = toInt(c.req.param('id'));
      const empresa_id = c.get('user').empresa_id;

      const existe = await db.prepare("SELECT id FROM alunos WHERE id = ? AND empresa_id = ?").get(id, empresa_id);
      if (!existe) return c.json({ error: 'Aluno não encontrado' }, 404);

      // Cadastro único: se o aluno tem vida escolar em outra escola (matrícula, notas, transferência), não se apaga.
      const historicoFora = await db.prepare(`
        SELECT (SELECT COUNT(*) FROM matriculas WHERE aluno_id = ? AND empresa_id != ?)
             + (SELECT COUNT(*) FROM notas WHERE aluno_id = ? AND empresa_id != ?)
             + (SELECT COUNT(*) FROM transferencias WHERE aluno_id = ? AND status = 'aprovada') AS n
      `).get(id, empresa_id, id, empresa_id, id);
      if (Number(historicoFora?.n) > 0) {
        return c.json({ error: 'Este aluno tem histórico em outra escola da rede e não pode ser excluído. Altere a situação dele para inativo.' }, 409);
      }

      // 1. Delete linked user and their permissions
      const linkedUser = await db.prepare("SELECT id FROM usuarios WHERE aluno_id = ? AND empresa_id = ?").get(id, empresa_id) as any;
      if (linkedUser) {
        await db.prepare("DELETE FROM permissoes WHERE usuario_id = ? AND empresa_id = ?").run(linkedUser.id, empresa_id);
        await db.prepare("DELETE FROM usuarios WHERE id = ? AND empresa_id = ?").run(linkedUser.id, empresa_id);
      }

      // 2. Delete related records in other tables
      const tables = [
        'matriculas', 'notas', 'frequencias', 'financeiro', 
        'solicitacoes_documentos', 'solicitacoes_financeiras', 
        'historico_remanejamentos', 'comunicados_lidos'
      ];
      for (const table of tables) {
        await db.prepare(`DELETE FROM ${table} WHERE aluno_id = ? AND empresa_id = ?`).run(id, empresa_id);
      }
      await db.prepare("DELETE FROM transferencias WHERE aluno_id = ? AND (escola_origem_id = ? OR escola_destino_id = ?)").run(id, empresa_id, empresa_id);

      // 3. Delete the aluno
      await db.prepare("DELETE FROM alunos WHERE id = ? AND empresa_id = ?").run(id, empresa_id);
      
      return c.json({ success: true });
    });

    // Exclusões acadêmicas não apagam histórico: se já houver notas, frequência ou matrículas, a exclusão é recusada.
    const contarHistorico = async (db: DBWrapper, empresaId: any, coluna: 'turma_id' | 'disciplina_id', ids: any[]) => {
      if (ids.length === 0) return 0;
      const ph = ids.map(() => '?').join(',');
      const tabelas = coluna === 'turma_id' ? ['notas', 'frequencias', 'matriculas'] : ['notas', 'frequencias'];
      let total = 0;
      for (const t of tabelas) {
        const r = await db.prepare(`SELECT COUNT(*) AS n FROM ${t} WHERE empresa_id = ? AND ${coluna} IN (${ph})`).get(empresaId, ...ids);
        total += Number(r?.n) || 0;
      }
      return total;
    };
    const MSG_HISTORICO = 'Existem notas, frequências ou matrículas ligadas a este registro. Para preservar o histórico escolar, ele não pode ser excluído.';

    app.delete('/api/cursos/:id', auth, perm('Acadêmico', 'excluir'), async (c) => {
      const db = new DBWrapper(c.env.DB);
      const id = toInt(c.req.param('id'));
      const empresa_id = c.get('user').empresa_id;
      await exigirDaEscola(db, empresa_id, [['cursos', id]]);

      const turmaIds = (await db.prepare("SELECT id FROM turmas WHERE curso_id = ? AND empresa_id = ?").all(id, empresa_id)).map((t: any) => t.id);
      const discIds = (await db.prepare("SELECT id FROM disciplinas WHERE curso_id = ? AND empresa_id = ?").all(id, empresa_id)).map((d: any) => d.id);
      if ((await contarHistorico(db, empresa_id, 'turma_id', turmaIds)) + (await contarHistorico(db, empresa_id, 'disciplina_id', discIds)) > 0) {
        return c.json({ error: MSG_HISTORICO }, 409);
      }

      for (const tid of turmaIds) {
        await db.prepare("UPDATE alunos SET turma_id = NULL WHERE turma_id = ? AND empresa_id = ?").run(tid, empresa_id);
        await db.prepare("DELETE FROM professor_vinculos WHERE turma_id = ? AND empresa_id = ?").run(tid, empresa_id);
        await db.prepare("DELETE FROM turmas WHERE id = ? AND empresa_id = ?").run(tid, empresa_id);
      }
      for (const did of discIds) {
        await db.prepare("DELETE FROM professor_vinculos WHERE disciplina_id = ? AND empresa_id = ?").run(did, empresa_id);
        await db.prepare("DELETE FROM disciplinas WHERE id = ? AND empresa_id = ?").run(did, empresa_id);
      }
      await db.prepare("DELETE FROM cursos WHERE id = ? AND empresa_id = ?").run(id, empresa_id);
      return c.json({ success: true });
    });

    app.delete('/api/disciplinas/:id', auth, perm('Acadêmico', 'excluir'), async (c) => {
      const db = new DBWrapper(c.env.DB);
      const id = toInt(c.req.param('id'));
      const empresa_id = c.get('user').empresa_id;
      await exigirDaEscola(db, empresa_id, [['disciplinas', id]]);
      if (await contarHistorico(db, empresa_id, 'disciplina_id', [id])) return c.json({ error: MSG_HISTORICO }, 409);

      await db.prepare("DELETE FROM professor_vinculos WHERE disciplina_id = ? AND empresa_id = ?").run(id, empresa_id);
      await db.prepare("DELETE FROM disciplinas WHERE id = ? AND empresa_id = ?").run(id, empresa_id);
      return c.json({ success: true });
    });

    app.delete('/api/turmas/:id', auth, perm('Acadêmico', 'excluir'), async (c) => {
      const db = new DBWrapper(c.env.DB);
      const id = toInt(c.req.param('id'));
      const empresa_id = c.get('user').empresa_id;
      await exigirDaEscola(db, empresa_id, [['turmas', id]]);
      if (await contarHistorico(db, empresa_id, 'turma_id', [id])) return c.json({ error: MSG_HISTORICO }, 409);

      await db.prepare("UPDATE alunos SET turma_id = NULL WHERE turma_id = ? AND empresa_id = ?").run(id, empresa_id);
      await db.prepare("DELETE FROM professor_vinculos WHERE turma_id = ? AND empresa_id = ?").run(id, empresa_id);
      await db.prepare("DELETE FROM turmas WHERE id = ? AND empresa_id = ?").run(id, empresa_id);
      return c.json({ success: true });
    });

    app.get('/api/system/stats', auth, superOnly, async (c) => {
      const db = new DBWrapper(c.env.DB);
      const [empresas, alunos, usuarios, financeiro] = await Promise.all([
        db.prepare("SELECT COUNT(*) as count FROM empresas").get() as any,
        db.prepare("SELECT COUNT(*) as count FROM alunos").get() as any,
        db.prepare("SELECT COUNT(*) as count FROM usuarios").get() as any,
        db.prepare("SELECT SUM(valor) as total FROM financeiro").get() as any
      ]);
      
      return c.json({
        totalEmpresas: empresas.count,
        totalAlunos: alunos.count,
        totalUsuarios: usuarios.count,
        totalFinanceiro: financeiro.total || 0
      });
    });

    app.post('/api/system/reset-db', auth, superOnly, async (c) => {
      if (c.env.ALLOW_RESET_DB !== 'true') {
        return c.json({ error: 'Reset do banco desabilitado neste ambiente' }, 403);
      }
      const db = new DBWrapper(c.env.DB);
      const tables = [
        'transferencias', 'tentativas_acesso', 'usuarios', 'empresas', 'cursos', 'disciplinas', 'turmas', 
        'alunos', 'matriculas', 'notas', 'frequencias', 
        'historico_remanejamentos', 'financeiro', 'comunicados', 
        'comunicados_lidos', 'solicitacoes_documentos', 'solicitacoes_financeiras',
        'funcionarios', 'permissoes', 'professor_vinculos', 'professores'
      ];
      
      for (const table of tables) {
        await db.exec(`DROP TABLE IF EXISTS ${table}`);
      }
      
      return c.json({ success: true, message: 'Banco de dados resetado. Recarregue a página para reinicializar o esquema.' });
    });

    app.post('/api/cursos', auth, perm('Acadêmico', 'editar'), async (c) => {
  const db = new DBWrapper(c.env.DB);

      const { nome, descricao, tipo } = await c.req.json();
      const result = await db.prepare("INSERT INTO cursos (nome, descricao, tipo, empresa_id) VALUES (?, ?, ?, ?)").run(nome, descricao, tipo || 'regular', c.get('user').empresa_id);
      return c.json({ id: result.lastInsertRowid });
    });

    app.post('/api/cursos/:id', auth, perm('Acadêmico', 'editar'), async (c) => {
  const db = new DBWrapper(c.env.DB);

      const { nome, descricao, tipo } = await c.req.json();
      await db.prepare("UPDATE cursos SET nome = ?, descricao = ?, tipo = ? WHERE id = ? AND empresa_id = ?").run(nome, descricao, tipo || 'regular', c.req.param('id'), c.get('user').empresa_id);
      return c.json({ success: true });
    });

    app.post('/api/disciplinas', auth, perm('Acadêmico', 'editar'), async (c) => {
  const db = new DBWrapper(c.env.DB);

      const data = await c.req.json();
      const { nome, tipo_avaliacao } = data;
      const carga_horaria = toInt(data.carga_horaria);
      const curso_id = toInt(data.curso_id);
      await exigirDaEscola(db, c.get('user').empresa_id, [['cursos', curso_id]]);

      const result = await db.prepare("INSERT INTO disciplinas (nome, carga_horaria, curso_id, tipo_avaliacao, empresa_id) VALUES (?, ?, ?, ?, ?)").run(nome, carga_horaria, curso_id, tipo_avaliacao || 'nota', c.get('user').empresa_id);
      return c.json({ id: result.lastInsertRowid });
    });

    app.post('/api/disciplinas/:id', auth, perm('Acadêmico', 'editar'), async (c) => {
  const db = new DBWrapper(c.env.DB);

      const data = await c.req.json();
      const { nome, tipo_avaliacao } = data;
      const carga_horaria = toInt(data.carga_horaria);
      const curso_id = toInt(data.curso_id);
      await exigirDaEscola(db, c.get('user').empresa_id, [['cursos', curso_id]]);

      await db.prepare("UPDATE disciplinas SET nome = ?, carga_horaria = ?, curso_id = ?, tipo_avaliacao = ? WHERE id = ? AND empresa_id = ?").run(nome, carga_horaria, curso_id, tipo_avaliacao || 'nota', c.req.param('id'), c.get('user').empresa_id);
      return c.json({ success: true });
    });

    app.post('/api/turmas', auth, perm('Acadêmico', 'editar'), async (c) => {
  const db = new DBWrapper(c.env.DB);

      const data = await c.req.json();
      const { nome, turno } = data;
      const capacidade = toInt(data.capacidade);
      const ano_letivo = toInt(data.ano_letivo);
      const curso_id = toInt(data.curso_id);
      await exigirDaEscola(db, c.get('user').empresa_id, [['cursos', curso_id]]);

      const result = await db.prepare("INSERT INTO turmas (nome, turno, capacidade, ano_letivo, curso_id, empresa_id) VALUES (?, ?, ?, ?, ?, ?)").run(nome, turno, capacidade, ano_letivo, curso_id, c.get('user').empresa_id);
      await atualizarCamposPresentes(db, 'turmas', result.lastInsertRowid, c.get('user').empresa_id, data, CAMPOS_INEP_TURMA);
      return c.json({ id: result.lastInsertRowid });
    });

    app.post('/api/turmas/:id', auth, perm('Acadêmico', 'editar'), async (c) => {
  const db = new DBWrapper(c.env.DB);

      const data = await c.req.json();
      const { nome, turno } = data;
      const capacidade = toInt(data.capacidade);
      const ano_letivo = toInt(data.ano_letivo);
      const curso_id = toInt(data.curso_id);
      await exigirDaEscola(db, c.get('user').empresa_id, [['cursos', curso_id]]);

      await db.prepare("UPDATE turmas SET nome = ?, turno = ?, capacidade = ?, ano_letivo = ?, curso_id = ? WHERE id = ? AND empresa_id = ?").run(nome, turno, capacidade, ano_letivo, curso_id, c.req.param('id'), c.get('user').empresa_id);
      await atualizarCamposPresentes(db, 'turmas', c.req.param('id'), c.get('user').empresa_id, data, CAMPOS_INEP_TURMA);
      return c.json({ success: true });
    });

    app.post('/api/matriculas', auth, perm('Alunos', 'editar'), async (c) => {
      const db = new DBWrapper(c.env.DB);
      const data = await c.req.json();
      const empresaId = c.get('user').empresa_id;
      const aluno_id = toInt(data.aluno_id);
      const turma_id = toInt(data.turma_id);
      if (!aluno_id || !turma_id) return c.json({ error: 'Aluno e turma são obrigatórios' }, 400);
      await exigirDaEscola(db, empresaId, [['alunos', aluno_id], ['turmas', turma_id]]);
      const tipo = ['matricula', 'rematricula', 'transferencia', 'remanejamento'].includes(data.tipo_ingresso) ? data.tipo_ingresso : 'matricula';
      const id = await garantirMatricula(db, empresaId, aluno_id, turma_id, tipo);
      await db.prepare("UPDATE alunos SET turma_id = ? WHERE id = ? AND empresa_id = ?").run(turma_id, aluno_id, empresaId);
      return c.json({ id });
    });

    // Encerra a matrícula do ano com a situação final (aprovado, reprovado, abandono...)
    app.post('/api/matriculas/:id/situacao', auth, perm('Alunos', 'editar'), async (c) => {
      const db = new DBWrapper(c.env.DB);
      const empresaId = c.get('user').empresa_id;
      const id = toInt(c.req.param('id'));
      const { situacao, observacao, data_saida } = await c.req.json();
      if (!SITUACOES_MATRICULA.includes(situacao)) return c.json({ error: 'Situação inválida' }, 400);
      const m = await db.prepare("SELECT * FROM matriculas WHERE id = ? AND empresa_id = ?").get(id, empresaId);
      if (!m) return c.json({ error: 'Matrícula não encontrada' }, 404);
      if (situacao === 'cursando') {
        const outra = await db.prepare("SELECT id FROM matriculas WHERE aluno_id = ? AND situacao = 'cursando' AND COALESCE(ano_letivo, 0) = COALESCE(?, 0) AND id != ?").get(m.aluno_id, m.ano_letivo, id);
        if (outra) return c.json({ error: 'O aluno já tem matrícula ativa neste ano' }, 409);
      }
      const hoje = new Date().toISOString().split('T')[0];
      await db.prepare("UPDATE matriculas SET situacao = ?, status = ?, data_saida = ?, observacao = COALESCE(?, observacao) WHERE id = ? AND empresa_id = ?")
        .run(situacao, situacao === 'cursando' ? 'ativa' : 'encerrada', situacao === 'cursando' ? null : (data_saida || hoje), observacao ?? null, id, empresaId);
      // Saiu da escola: tira da turma e marca o cadastro
      if (['transferido', 'abandono', 'falecido', 'cancelado'].includes(situacao)) {
        await db.prepare("UPDATE alunos SET turma_id = NULL, status = ? WHERE id = ? AND empresa_id = ? AND turma_id IS ?")
          .run(situacao === 'transferido' ? 'transferido' : 'inativo', m.aluno_id, empresaId, m.turma_id);
      }
      return c.json({ success: true });
    });

    // Histórico de matrículas do aluno em toda a rede (vida escolar)
    app.get('/api/alunos/:id/matriculas', auth, staff, async (c) => {
      const db = new DBWrapper(c.env.DB);
      const alunoId = await alunoPermitido(c, db, c.req.param('id'));
      const user = c.get('user');
      const rows = await db.prepare(`
        SELECT m.id, m.empresa_id, m.ano_letivo, m.situacao, m.tipo_ingresso, m.data_matricula, m.data_saida, m.observacao,
               e.nome AS escola_nome, t.nome AS turma_nome
        FROM matriculas m
        JOIN empresas e ON e.id = m.empresa_id
        LEFT JOIN turmas t ON t.id = m.turma_id AND t.empresa_id = m.empresa_id
        WHERE m.aluno_id = ? AND (m.empresa_id = ? OR e.rede_id = ?)
        ORDER BY COALESCE(m.ano_letivo, 0) DESC, m.id DESC
      `).all(alunoId, user.empresa_id, user.rede_id ?? -1);
      return c.json(rows);
    });

    app.get('/api/configuracoes', auth, perm('Configurações', 'acessar'), async (c) => {
      const db = new DBWrapper(c.env.DB);
      const row = await db.prepare("SELECT * FROM empresas WHERE id = ?").get(c.get('user').empresa_id);
      return c.json(semSegredos(row));
    });

    app.post('/api/configuracoes', auth, perm('Configurações', 'editar'), async (c) => {
      const db = new DBWrapper(c.env.DB);
      const body = await c.req.json();
      const { nome, cnpj, endereco, telefone, email, diretor, secretario, msg_cobranca_whatsapp, msg_cobranca_email } = body;
      await atualizarCamposPresentes(db, 'empresas', c.get('user').empresa_id, null, body, CAMPOS_INEP_ESCOLA);
      await db.prepare(`
        UPDATE empresas SET 
          nome = ?, cnpj = ?, endereco = ?, telefone = ?, email = ?, 
          diretor = ?, secretario = ?, msg_cobranca_whatsapp = ?, msg_cobranca_email = ? 
        WHERE id = ?
      `).run(nome, cnpj, endereco, telefone, email, diretor, secretario, msg_cobranca_whatsapp, msg_cobranca_email, c.get('user').empresa_id);
      return c.json({ success: true });
    });

    app.get('/api/matriculas', auth, staff, async (c) => {
      const db = new DBWrapper(c.env.DB);
      const rows = await db.prepare("SELECT * FROM matriculas WHERE empresa_id = ?").all(c.get('user').empresa_id);
      return c.json(rows);
    });

    // Pedagogical Endpoints
    app.post('/api/notas', auth, perm(['Professor', 'Acadêmico'], 'editar'), async (c) => {
  const db = new DBWrapper(c.env.DB);

      const data = await c.req.json();
      const { conceito, observacao } = data;
      const aluno_id = toInt(data.aluno_id);
      const disciplina_id = toInt(data.disciplina_id);
      const turma_id = toInt(data.turma_id);
      const empresaId = c.get('user').empresa_id;
      await exigirDaEscola(db, empresaId, [['alunos', aluno_id], ['disciplinas', disciplina_id], ['turmas', turma_id]]);
      const bimestre = toInt(data.bimestre);
      const valor = data.valor ? parseFloat(data.valor) : null;

      const existing = await db.prepare("SELECT id FROM notas WHERE aluno_id = ? AND disciplina_id = ? AND turma_id IS ? AND bimestre = ? AND empresa_id = ?")
        .get(aluno_id, disciplina_id, turma_id, bimestre, empresaId);
      if (existing) {
        await db.prepare("UPDATE notas SET valor = ?, conceito = ?, observacao = ? WHERE id = ?").run(valor, conceito, observacao, existing.id);
        return c.json({ id: existing.id });
      }
      const result = await db.prepare("INSERT INTO notas (aluno_id, disciplina_id, turma_id, bimestre, valor, conceito, observacao, empresa_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(aluno_id, disciplina_id, turma_id, bimestre, valor, conceito, observacao, empresaId);
      return c.json({ id: result.lastInsertRowid });
    });

    app.post('/api/notas-coletivas', auth, perm(['Professor', 'Acadêmico'], 'editar'), async (c) => {
      const db = new DBWrapper(c.env.DB);
      const { turma_id, disciplina_id, bimestre, notas } = await c.req.json();
      const empresaId = c.get('user').empresa_id;
      if (!Array.isArray(notas)) return c.json({ error: 'Lista de notas inválida' }, 400);
      await exigirDaEscola(db, empresaId, [['disciplinas', disciplina_id], ['turmas', turma_id]]);
      for (const nota of notas) {
        await exigirDaEscola(db, empresaId, [['alunos', nota.aluno_id]]);
      }
      
      for (const nota of notas) {
        // Check if exists to update or insert
        const existing = await db.prepare(`
          SELECT id FROM notas 
          WHERE aluno_id = ? AND disciplina_id = ? AND turma_id IS ? AND bimestre = ? AND empresa_id = ?
        `).get(toInt(nota.aluno_id), toInt(disciplina_id), toInt(turma_id), toInt(bimestre), empresaId) as any;

        if (existing) {
          await db.prepare(`
            UPDATE notas SET valor = ?, conceito = ?, observacao = ? 
            WHERE id = ?
          `).run(nota.valor, nota.conceito, nota.observacao, existing.id);
        } else {
          await db.prepare(`
            INSERT INTO notas (aluno_id, disciplina_id, turma_id, bimestre, valor, conceito, observacao, empresa_id) 
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
          `).run(nota.aluno_id, disciplina_id, turma_id, bimestre, nota.valor, nota.conceito, nota.observacao, c.get('user').empresa_id);
        }
      }
      return c.json({ success: true });
    });

    app.get('/api/boletim/:alunoId', auth, async (c) => {
  const db = new DBWrapper(c.env.DB);

      const rows = await db.prepare(`
        SELECT n.*, d.nome as disciplina, d.tipo_avaliacao
        FROM notas n 
        JOIN disciplinas d ON n.disciplina_id = d.id 
        WHERE n.aluno_id = ? AND n.empresa_id = ? 
        ORDER BY n.bimestre DESC, n.id DESC`).all(await alunoPermitido(c, db, c.req.param('alunoId')), c.get('user').empresa_id);
      return c.json(rows);
    });

    app.post('/api/frequencia', auth, perm(['Professor', 'Acadêmico'], 'editar'), async (c) => {
      const db = new DBWrapper(c.env.DB);
      const { aluno_id, disciplina_id, turma_id, data, status, justificativa } = await c.req.json();
      const empresaId = c.get('user').empresa_id;
      await exigirDaEscola(db, empresaId, [['alunos', aluno_id], ['disciplinas', disciplina_id], ['turmas', turma_id]]);
      if (!status) {
        // Desmarcar = apagar o registro do dia
        await db.prepare("DELETE FROM frequencias WHERE aluno_id = ? AND disciplina_id = ? AND data = ? AND empresa_id = ?").run(toInt(aluno_id), toInt(disciplina_id), data, empresaId);
        return c.json({ success: true });
      }
      if (!STATUS_FREQUENCIA.includes(status)) return c.json({ error: 'Status de frequência inválido (use P, F ou FJ)' }, 400);
      const existing = await db.prepare("SELECT id FROM frequencias WHERE aluno_id = ? AND disciplina_id = ? AND data = ? AND empresa_id = ?")
        .get(toInt(aluno_id), toInt(disciplina_id), data, empresaId);
      if (existing) {
        await db.prepare("UPDATE frequencias SET status = ?, justificativa = ? WHERE id = ?").run(status, justificativa ?? '', existing.id);
        return c.json({ id: existing.id });
      }
      const result = await db.prepare("INSERT INTO frequencias (aluno_id, disciplina_id, turma_id, data, status, justificativa, empresa_id) VALUES (?, ?, ?, ?, ?, ?, ?)").run(aluno_id, disciplina_id, turma_id, data, status, justificativa, c.get('user').empresa_id);
      return c.json({ id: result.lastInsertRowid });
    });

    app.get('/api/frequencia-stats/:turmaId/:disciplinaId', auth, staff, async (c) => {
      const { turmaId, disciplinaId } = c.req.param();
      const db = new DBWrapper(c.env.DB);
      const user = c.get('user');
      const empresa_id = user.empresa_id;
      
      const stats = await db.prepare(`
        SELECT 
          aluno_id,
          COUNT(CASE WHEN status = 'P' THEN 1 END) as presencas,
          COUNT(CASE WHEN status = 'FJ' THEN 1 END) as justificadas,
          COUNT(CASE WHEN status = 'F' THEN 1 END) as ausencias,
          COUNT(*) as total
        FROM frequencias
        WHERE turma_id = ? AND disciplina_id = ? AND empresa_id = ? AND status IN ('P', 'F', 'FJ')
        GROUP BY aluno_id
      `).all(toInt(turmaId), toInt(disciplinaId), empresa_id);
      
      const statsMap: any = {};
      if (Array.isArray(stats)) {
        stats.forEach((s: any) => {
          const perc = s.total > 0 ? ((s.presencas + s.justificadas) / s.total) * 100 : 100;
          statsMap[s.aluno_id] = {
            presencas: s.presencas,
            ausencias: s.ausencias,
            justificadas: s.justificadas,
            percentual: perc.toFixed(1)
          };
        });
      }
      
      return c.json(statsMap);
    });

    app.post('/api/frequencia-coletiva', auth, perm(['Professor', 'Acadêmico'], 'editar'), async (c) => {
      const db = new DBWrapper(c.env.DB);
      const { turma_id, disciplina_id, data, frequencias } = await c.req.json();
      const empresa_id = c.get('user').empresa_id;
      if (!Array.isArray(frequencias)) return c.json({ error: 'Lista de frequências inválida' }, 400);
      await exigirDaEscola(db, empresa_id, [['disciplinas', disciplina_id], ['turmas', turma_id]]);
      for (const freq of frequencias) {
        await exigirDaEscola(db, empresa_id, [['alunos', freq.aluno_id]]);
        if (freq.status && !STATUS_FREQUENCIA.includes(freq.status)) return c.json({ error: 'Status de frequência inválido (use P, F ou FJ)' }, 400);
      }
      
      for (const freq of frequencias) {
        const aluno_id = toInt(freq.aluno_id);
        const disc_id = toInt(disciplina_id);
        const t_id = toInt(turma_id);

        if (!freq.status) {
          await db.prepare("DELETE FROM frequencias WHERE aluno_id = ? AND disciplina_id = ? AND data = ? AND empresa_id = ?").run(aluno_id, disc_id, data, empresa_id);
          continue;
        }

        const existing = await db.prepare(`
          SELECT id FROM frequencias 
          WHERE aluno_id = ? AND disciplina_id = ? AND data = ? AND empresa_id = ?
        `).get(aluno_id, disc_id, data, empresa_id) as any;

        if (existing) {
          await db.prepare(`
            UPDATE frequencias SET status = ?, justificativa = ? 
            WHERE id = ?
          `).run(freq.status, freq.justificativa || '', existing.id);
        } else {
          await db.prepare(`
            INSERT INTO frequencias (aluno_id, disciplina_id, turma_id, data, status, justificativa, empresa_id) 
            VALUES (?, ?, ?, ?, ?, ?, ?)
          `).run(aluno_id, disc_id, t_id, data, freq.status, freq.justificativa || '', empresa_id);
        }
      }
      return c.json({ success: true });
    });

    app.get('/api/frequencia/:alunoId', auth, async (c) => {
  const db = new DBWrapper(c.env.DB);

      const alunoId = await alunoPermitido(c, db, c.req.param('alunoId'));
      const rows = await db.prepare("SELECT * FROM frequencias WHERE aluno_id = ? AND empresa_id = ? AND status IN ('P', 'F', 'FJ') ORDER BY data DESC").all(alunoId, c.get('user').empresa_id);
      const total = rows.length;
      const presentes = rows.filter((r: any) => r.status === 'P').length;
      const justificadas = rows.filter((r: any) => r.status === 'FJ').length;
      return c.json({ 
        historico: rows,
        percentual: total > 0 ? ((presentes + justificadas) / total) * 100 : 100
      });
    });

    app.get('/api/notas-turma/:turmaId/:disciplinaId/:bimestre', auth, staff, async (c) => {
      const db = new DBWrapper(c.env.DB);
      const rows = await db.prepare(`
        SELECT * FROM notas 
        WHERE turma_id = ? AND disciplina_id = ? AND bimestre = ? AND empresa_id = ?
      `).all(c.req.param('turmaId'), c.req.param('disciplinaId'), c.req.param('bimestre'), c.get('user').empresa_id);
      return c.json(rows);
    });

    app.get('/api/frequencia-turma/:turmaId/:disciplinaId/:data', auth, staff, async (c) => {
      const db = new DBWrapper(c.env.DB);
      const rows = await db.prepare(`
        SELECT * FROM frequencias 
        WHERE turma_id = ? AND disciplina_id = ? AND data = ? AND empresa_id = ?
      `).all(c.req.param('turmaId'), c.req.param('disciplinaId'), c.req.param('data'), c.get('user').empresa_id);
      return c.json(rows);
    });

    app.get('/api/frequencia-mensal/:turmaId/:disciplinaId/:mes/:ano', auth, staff, async (c) => {
      const { turmaId, disciplinaId, mes, ano } = c.req.param();
      const db = new DBWrapper(c.env.DB);
      const empresa_id = c.get('user').empresa_id;
      
      const startDate = `${ano}-${mes.padStart(2, '0')}-01`;
      const endDate = `${ano}-${mes.padStart(2, '0')}-31`; // Simplified, SQLite handles date strings well
      
      const rows = await db.prepare(`
        SELECT * FROM frequencias 
        WHERE turma_id = ? AND disciplina_id = ? AND empresa_id = ?
        AND data BETWEEN ? AND ?
      `).all(toInt(turmaId), toInt(disciplinaId), empresa_id, startDate, endDate);
      
      return c.json(rows);
    });

    // Financial Endpoints
    app.get('/api/financeiro', auth, staff, async (c) => {
  const db = new DBWrapper(c.env.DB);

      const rows = await db.prepare(`
        SELECT f.*, a.nome as aluno_nome, a.whatsapp_responsavel as aluno_telefone, a.email_responsavel as aluno_email, a.responsavel_legal, a.nome_mae 
        FROM financeiro f 
        LEFT JOIN alunos a ON f.aluno_id = a.id AND a.empresa_id = f.empresa_id
        WHERE f.empresa_id = ?`).all(c.get('user').empresa_id);
      return c.json(rows);
    });

    app.post('/api/financeiro', auth, perm('Financeiro', 'editar'), async (c) => {
  const db = new DBWrapper(c.env.DB);

      const data = await c.req.json();
      const { status, descricao, vencimento } = data;
      const aluno_id = toInt(data.aluno_id);
      const valor = data.valor ? parseFloat(data.valor) : 0;
      if (!aluno_id) return c.json({ error: 'Aluno obrigatório' }, 400);
      await exigirDaEscola(db, c.get('user').empresa_id, [['alunos', aluno_id]]);
      if (!Number.isFinite(valor) || valor < 0) return c.json({ error: 'Valor inválido' }, 400);

      const result = await db.prepare("INSERT INTO financeiro (aluno_id, valor, vencimento, status, descricao, empresa_id) VALUES (?, ?, ?, ?, ?, ?)").run(aluno_id, valor, vencimento, status, descricao || 'Mensalidade', c.get('user').empresa_id);
      return c.json({ id: result.lastInsertRowid });
    });

    app.put('/api/financeiro/:id', auth, perm('Financeiro', 'editar'), async (c) => {
  const db = new DBWrapper(c.env.DB);

      const { status } = await c.req.json();
      await db.prepare("UPDATE financeiro SET status = ? WHERE id = ? AND empresa_id = ?").run(status, c.req.param('id'), c.get('user').empresa_id);
      return c.json({ success: true });
    });

    app.delete('/api/financeiro/:id', auth, perm('Financeiro', 'excluir'), async (c) => {
      const db = new DBWrapper(c.env.DB);
      const id = toInt(c.req.param('id'));
      await db.prepare("DELETE FROM financeiro WHERE id = ? AND empresa_id = ?").run(id, c.get('user').empresa_id);
      return c.json({ success: true });
    });

    // Communication Endpoints
    app.get('/api/comunicados', auth, staff, async (c) => {
  const db = new DBWrapper(c.env.DB);

      const rows = await db.prepare("SELECT * FROM comunicados WHERE empresa_id = ? ORDER BY data_postagem DESC").all(c.get('user').empresa_id);
      return c.json(rows);
    });

    app.post('/api/comunicados', auth, perm('Comunicação', 'editar'), async (c) => {
  const db = new DBWrapper(c.env.DB);

      const { titulo, conteudo, alvo } = await c.req.json();
      const data = new Date().toISOString();
      const result = await db.prepare("INSERT INTO comunicados (empresa_id, titulo, conteudo, data_postagem, alvo) VALUES (?, ?, ?, ?, ?)").run(c.get('user').empresa_id, titulo, conteudo, data, alvo || 'todos');
      return c.json({ id: result.lastInsertRowid });
    });

    app.put('/api/comunicados/:id', auth, perm('Comunicação', 'editar'), async (c) => {
  const db = new DBWrapper(c.env.DB);

      const { titulo, conteudo, alvo } = await c.req.json();
      await db.prepare("UPDATE comunicados SET titulo = ?, conteudo = ?, alvo = ? WHERE id = ? AND empresa_id = ?").run(titulo, conteudo, alvo || 'todos', c.req.param('id'), c.get('user').empresa_id);
      return c.json({ success: true });
    });

    app.delete('/api/comunicados/:id', auth, perm('Comunicação', 'excluir'), async (c) => {
      const db = new DBWrapper(c.env.DB);
      const id = toInt(c.req.param('id'));
      const empresa_id = c.get('user').empresa_id;

      // Delete read status first
      await db.prepare("DELETE FROM comunicados_lidos WHERE comunicado_id = ? AND empresa_id = ?").run(id, empresa_id);
      // Then delete comunicado
      await db.prepare("DELETE FROM comunicados WHERE id = ? AND empresa_id = ?").run(id, empresa_id);
      
      return c.json({ success: true });
    });

    app.get('/api/comunicados-aluno/:alunoId', auth, async (c) => {
      const db = new DBWrapper(c.env.DB);
      const alunoId = await alunoPermitido(c, db, c.req.param('alunoId'));
      const rows = await db.prepare(`
        SELECT c.*, (SELECT COUNT(*) FROM comunicados_lidos cl WHERE cl.comunicado_id = c.id AND cl.aluno_id = ?) as lido
        FROM comunicados c 
        WHERE c.empresa_id = ? 
        AND (c.alvo = 'todos' OR c.alvo = 'alunos')
        ORDER BY c.data_postagem DESC
      `).all(alunoId, c.get('user').empresa_id);
      return c.json(rows);
    });

    app.get('/api/portal-aluno/:alunoId', auth, async (c) => {
      const db = new DBWrapper(c.env.DB);
      const alunoId = await alunoPermitido(c, db, c.req.param('alunoId'));
      const empresaId = c.get('user').empresa_id;

      const [notas, frequencia, financeiro] = await Promise.all([
        db.prepare(`
          SELECT d.nome as disciplina, AVG(n.valor) as media
          FROM notas n
          JOIN disciplinas d ON n.disciplina_id = d.id
          WHERE n.aluno_id = ? AND n.empresa_id = ?
          GROUP BY d.id
        `).all(alunoId, empresaId),
        db.prepare(`
          SELECT 
            COUNT(*) as total,
            SUM(CASE WHEN status IN ('P', 'FJ') THEN 1 ELSE 0 END) as presencas
          FROM frequencias
          WHERE aluno_id = ? AND empresa_id = ? AND status IN ('P', 'F', 'FJ')
        `).get(alunoId, empresaId),
        db.prepare(`
          SELECT id, descricao, valor, status, vencimento
          FROM financeiro
          WHERE aluno_id = ? AND empresa_id = ?
          ORDER BY vencimento DESC
        `).all(alunoId, empresaId)
      ]);

      const totalFreq = Number(frequencia?.total) || 0;
      const percentualFrequencia = totalFreq > 0 ? (Number(frequencia.presencas) || 0) / totalFreq * 100 : 100;

      return c.json({
        notas,
        frequencia: { percentual: percentualFrequencia },
        financeiro
      });
    });

    app.post('/api/comunicados/marcar-lido', auth, async (c) => {
      const db = new DBWrapper(c.env.DB);
      const { comunicado_id, aluno_id } = await c.req.json();
      const alunoId = await alunoPermitido(c, db, aluno_id);
      const empresaId = c.get('user').empresa_id;
      await exigirDaEscola(db, empresaId, [['comunicados', comunicado_id]]);
      const ja = await db.prepare("SELECT id FROM comunicados_lidos WHERE comunicado_id = ? AND aluno_id = ?").get(toInt(comunicado_id), alunoId);
      if (!ja) {
        await db.prepare("INSERT INTO comunicados_lidos (empresa_id, comunicado_id, aluno_id, data_leitura) VALUES (?, ?, ?, ?)")
          .run(empresaId, toInt(comunicado_id), alunoId, new Date().toISOString());
      }
      return c.json({ success: true });
    });

    app.get('/api/comunicados/stats/:id', auth, perm('Comunicação', 'acessar'), async (c) => {
      const db = new DBWrapper(c.env.DB);
      const rows = await db.prepare(`
        SELECT cl.id, a.nome, cl.data_leitura 
        FROM comunicados_lidos cl
        JOIN alunos a ON cl.aluno_id = a.id AND a.empresa_id = cl.empresa_id
        WHERE cl.comunicado_id = ? AND cl.empresa_id = ?
      `).all(toInt(c.req.param('id')), c.get('user').empresa_id);
      return c.json(rows);
    });

    // Aluno vê só as próprias solicitações; a equipe precisa da tela correspondente.
    const filtroSolicitacoes = async (c: any, db: DBWrapper, tela: string) => {
      const u = c.get('user');
      const alunoQuery = c.req.query('aluno_id');
      if (u.perfil === 'aluno') return await alunoPermitido(c, db, alunoQuery || u.aluno_id);
      if (!(await temPermissao(db, u, [tela], 'acessar'))) throw new HttpError(403, 'Acesso negado');
      return alunoQuery ? toInt(alunoQuery) : null;
    };

    app.get('/api/solicitacoes-documentos', auth, async (c) => {
      const db = new DBWrapper(c.env.DB);
      const alunoId = await filtroSolicitacoes(c, db, 'Secretaria');
      let query = "SELECT s.*, a.nome as aluno_nome FROM solicitacoes_documentos s JOIN alunos a ON s.aluno_id = a.id WHERE s.empresa_id = ?";
      const params: any[] = [c.get('user').empresa_id];
      if (alunoId) {
        query += " AND s.aluno_id = ?";
        params.push(alunoId);
      }
      const rows = await db.prepare(query).all(...params);
      return c.json(rows);
    });

    app.post('/api/solicitacoes-documentos', auth, async (c) => {
      const db = new DBWrapper(c.env.DB);
      const { aluno_id, tipo_documento, observacao } = await c.req.json();
      const alunoId = await alunoPermitido(c, db, aluno_id);
      await db.prepare("INSERT INTO solicitacoes_documentos (empresa_id, aluno_id, tipo_documento, data_solicitacao, observacao) VALUES (?, ?, ?, ?, ?)")
        .run(c.get('user').empresa_id, alunoId, tipo_documento, new Date().toISOString(), observacao);
      return c.json({ success: true });
    });

    app.put('/api/solicitacoes-documentos/:id', auth, perm('Secretaria', 'editar'), async (c) => {
      const db = new DBWrapper(c.env.DB);
      const { status } = await c.req.json();
      await db.prepare("UPDATE solicitacoes_documentos SET status = ? WHERE id = ? AND empresa_id = ?").run(status, toInt(c.req.param('id')), c.get('user').empresa_id);
      return c.json({ success: true });
    });

    app.get('/api/solicitacoes-financeiras', auth, async (c) => {
      const db = new DBWrapper(c.env.DB);
      const alunoId = await filtroSolicitacoes(c, db, 'Financeiro');
      let query = `
        SELECT s.*, a.nome as aluno_nome, f.descricao as financeiro_descricao 
        FROM solicitacoes_financeiras s 
        JOIN alunos a ON s.aluno_id = a.id 
        LEFT JOIN financeiro f ON s.financeiro_id = f.id AND f.empresa_id = s.empresa_id
        WHERE s.empresa_id = ?
      `;
      const params: any[] = [c.get('user').empresa_id];
      if (alunoId) {
        query += " AND s.aluno_id = ?";
        params.push(alunoId);
      }
      const rows = await db.prepare(query).all(...params);
      return c.json(rows);
    });

    app.post('/api/solicitacoes-financeiras', auth, async (c) => {
      const db = new DBWrapper(c.env.DB);
      const { aluno_id, financeiro_id, observacao } = await c.req.json();
      const alunoId = await alunoPermitido(c, db, aluno_id);
      const empresaId = c.get('user').empresa_id;
      const finId = toInt(financeiro_id);
      if (finId) {
        const fin = await db.prepare("SELECT id FROM financeiro WHERE id = ? AND aluno_id = ? AND empresa_id = ?").get(finId, alunoId, empresaId);
        if (!fin) return c.json({ error: 'Lançamento não encontrado' }, 404);
      }
      await db.prepare("INSERT INTO solicitacoes_financeiras (empresa_id, aluno_id, financeiro_id, data_solicitacao, observacao) VALUES (?, ?, ?, ?, ?)")
        .run(empresaId, alunoId, finId, new Date().toISOString(), observacao);
      return c.json({ success: true });
    });

    app.put('/api/solicitacoes-financeiras/:id', auth, perm('Financeiro', 'editar'), async (c) => {
      const db = new DBWrapper(c.env.DB);
      const { status } = await c.req.json();
      await db.prepare("UPDATE solicitacoes_financeiras SET status = ? WHERE id = ? AND empresa_id = ?").run(status, toInt(c.req.param('id')), c.get('user').empresa_id);
      return c.json({ success: true });
    });

    // =====================================================================
    // Educacenso: pendências de preenchimento e planilha de conferência
    // =====================================================================
    const vazio = (v: any) => v === null || v === undefined || String(v).trim() === '';
    const listaJson = (v: any): string[] => { try { const x = JSON.parse(v || '[]'); return Array.isArray(x) ? x : []; } catch { return []; } };

    const pendenciasEscola = async (db: DBWrapper, empresaId: any) => {
      const escola = await db.prepare("SELECT * FROM empresas WHERE id = ?").get(empresaId);
      const alunos = await db.prepare(`
        SELECT a.*, (SELECT COUNT(*) FROM matriculas m WHERE m.aluno_id = a.id AND m.empresa_id = a.empresa_id AND m.situacao = 'cursando') AS matriculas_ativas
        FROM alunos a WHERE a.empresa_id = ? AND (a.status IS NULL OR a.status = 'ativo') ORDER BY a.nome`).all(empresaId);
      const turmas = await db.prepare("SELECT * FROM turmas WHERE empresa_id = ? ORDER BY ano_letivo DESC, nome").all(empresaId);
      const funcionarios = await db.prepare("SELECT * FROM funcionarios WHERE empresa_id = ? AND (status IS NULL OR status = 'ativo') ORDER BY nome").all(empresaId);
      const hoje = new Date().toISOString().split('T')[0];

      const pEscola: string[] = [];
      if (!/^\d{8}$/.test(escola?.codigo_inep || '')) pEscola.push('Código INEP da escola (8 dígitos)');
      for (const [k, r] of [['dependencia_administrativa', 'Dependência administrativa'], ['localizacao', 'Localização (urbana/rural)'], ['municipio', 'Município'], ['uf', 'UF']]) {
        if (vazio(escola?.[k])) pEscola.push(r);
      }

      const pAlunos = alunos.map((a: any) => {
        const f: string[] = [];
        if (vazio(a.data_nascimento)) f.push('Data de nascimento');
        else if (a.data_nascimento > hoje) f.push('Data de nascimento no futuro');
        if (vazio(a.sexo)) f.push('Sexo');
        if (vazio(a.cor_raca)) f.push('Cor/raça');
        if (vazio(a.nacionalidade)) f.push('Nacionalidade');
        if ((a.nacionalidade || 'Brasileira') === 'Brasileira' && (vazio(a.uf_nascimento) || vazio(a.municipio_nascimento))) f.push('UF e município de nascimento');
        if (a.nacionalidade === 'Estrangeira' && vazio(a.pais_origem)) f.push('País de nacionalidade');
        if (vazio(a.nome_mae) && vazio(a.nome_pai)) f.push('Filiação (mãe ou pai)');
        if (vazio(a.zona_residencial)) f.push('Zona de residência');
        if (a.id_inep && !/^\d{12}$/.test(a.id_inep)) f.push('Código INEP do aluno inválido');
        if (a.cpf && !/^\d{11}$/.test(a.cpf)) f.push('CPF inválido');
        if (a.deficiencia && listaJson(a.deficiencias).length === 0 && vazio(a.deficiencia_tipo)) f.push('Tipo de deficiência/TEA/altas habilidades');
        if (a.transporte_escolar && vazio(a.transporte_poder_publico)) f.push('Poder público responsável pelo transporte');
        if (!a.matriculas_ativas) f.push('Sem matrícula ativa (enturmação)');
        return { id: a.id, nome: a.nome, faltando: f };
      }).filter((x: any) => x.faltando.length);

      const pTurmas = turmas.map((t: any) => {
        const f: string[] = [];
        if (vazio(t.etapa_educacenso)) f.push('Etapa de ensino');
        if (vazio(t.turno)) f.push('Turno');
        if (vazio(t.ano_letivo)) f.push('Ano letivo');
        if (vazio(t.tipo_mediacao)) f.push('Mediação didático-pedagógica');
        return { id: t.id, nome: t.nome, faltando: f };
      }).filter((x: any) => x.faltando.length);

      const pFunc = funcionarios.map((p: any) => {
        const f: string[] = [];
        if (vazio(p.cpf)) f.push('CPF');
        if (vazio(p.data_nascimento)) f.push('Data de nascimento');
        if (vazio(p.sexo)) f.push('Sexo');
        if (vazio(p.cor_raca)) f.push('Cor/raça');
        if (vazio(p.escolaridade)) f.push('Escolaridade');
        if (vazio(p.funcao_educacenso)) f.push('Função exercida na escola');
        return { id: p.id, nome: p.nome, faltando: f };
      }).filter((x: any) => x.faltando.length);

      return {
        escola: pEscola,
        alunos: pAlunos,
        turmas: pTurmas,
        funcionarios: pFunc,
        totais: { alunos: alunos.length, alunos_pendentes: pAlunos.length, turmas: turmas.length, turmas_pendentes: pTurmas.length, funcionarios: funcionarios.length, funcionarios_pendentes: pFunc.length }
      };
    };

    app.get('/api/educacenso/pendencias', auth, perm(['Educacenso', 'Alunos'], 'acessar'), async (c) => {
      const db = new DBWrapper(c.env.DB);
      const empresaId = c.get('user').empresa_id;
      if (!empresaId) return c.json({ error: 'Selecione uma escola' }, 400);
      return c.json(await pendenciasEscola(db, empresaId));
    });

    const csvCelula = (v: any) => {
      let s = v === null || v === undefined ? '' : String(v);
      if (/^[=+\-@]/.test(s)) s = "'" + s; // evita fórmulas ao abrir no Excel
      return /[;"\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    const gerarCsv = (colunas: [string, string][], linhas: any[]) =>
      '﻿' + [colunas.map(([, r]) => csvCelula(r)).join(';'), ...linhas.map(l => colunas.map(([k]) => csvCelula(l[k])).join(';'))].join('\r\n');

    app.get('/api/educacenso/exportar/:tipo', auth, perm(['Educacenso', 'Alunos'], 'acessar'), async (c) => {
      const db = new DBWrapper(c.env.DB);
      const empresaId = c.get('user').empresa_id;
      if (!empresaId) return c.json({ error: 'Selecione uma escola' }, 400);
      const tipo = c.req.param('tipo');
      let colunas: [string, string][] = [];
      let linhas: any[] = [];
      if (tipo === 'alunos') {
        colunas = [['id_inep', 'Código INEP'], ['nome', 'Nome'], ['nome_social', 'Nome social'], ['cpf', 'CPF'], ['data_nascimento', 'Nascimento'],
          ['sexo', 'Sexo'], ['cor_raca', 'Cor/raça'], ['nome_mae', 'Mãe'], ['nome_pai', 'Pai'], ['nacionalidade', 'Nacionalidade'], ['pais_origem', 'País'],
          ['uf_nascimento', 'UF nasc.'], ['municipio_nascimento', 'Município nasc.'], ['nis', 'NIS'], ['certidao_nascimento', 'Certidão'],
          ['zona_residencial', 'Zona'], ['localizacao_diferenciada', 'Localização diferenciada'], ['cep', 'CEP'], ['cidade', 'Município residência'], ['estado', 'UF residência'],
          ['deficiencias_txt', 'Deficiência/TEA/AH'], ['recursos_txt', 'Recursos para avaliações INEP'], ['transporte_txt', 'Transporte escolar'], ['transporte_poder_publico', 'Poder público transp.'], ['veiculos_txt', 'Veículos'],
          ['turma_nome', 'Turma'], ['etapa_educacenso', 'Etapa'], ['ano_letivo', 'Ano'], ['situacao', 'Situação']];
        linhas = (await db.prepare(`
          SELECT a.*, t.nome AS turma_nome, t.etapa_educacenso, m.ano_letivo, m.situacao
          FROM alunos a
          LEFT JOIN matriculas m ON m.aluno_id = a.id AND m.empresa_id = a.empresa_id AND m.situacao = 'cursando'
          LEFT JOIN turmas t ON t.id = m.turma_id AND t.empresa_id = a.empresa_id
          WHERE a.empresa_id = ? ORDER BY a.nome`).all(empresaId)).map((a: any) => ({
            ...a,
            deficiencias_txt: a.deficiencia ? (listaJson(a.deficiencias).join(', ') || a.deficiencia_tipo || 'Sim') : 'Não',
            recursos_txt: listaJson(a.recursos_avaliacao).join(', '),
            transporte_txt: a.transporte_escolar ? 'Sim' : 'Não',
            veiculos_txt: listaJson(a.transporte_veiculos).join(', ')
          }));
      } else if (tipo === 'turmas') {
        colunas = [['codigo_inep', 'Código INEP'], ['nome', 'Turma'], ['ano_letivo', 'Ano'], ['turno', 'Turno'], ['etapa_educacenso', 'Etapa'], ['tipo_mediacao', 'Mediação'], ['tipo_atendimento', 'Tipo de atendimento'], ['curso_nome', 'Curso'], ['alunos', 'Matrículas ativas']];
        linhas = await db.prepare(`
          SELECT t.*, c.nome AS curso_nome, (SELECT COUNT(*) FROM matriculas m WHERE m.turma_id = t.id AND m.empresa_id = t.empresa_id AND m.situacao = 'cursando') AS alunos
          FROM turmas t LEFT JOIN cursos c ON c.id = t.curso_id AND c.empresa_id = t.empresa_id WHERE t.empresa_id = ? ORDER BY t.ano_letivo DESC, t.nome`).all(empresaId);
      } else if (tipo === 'funcionarios') {
        colunas = [['id_inep', 'Código INEP'], ['nome', 'Nome'], ['cpf', 'CPF'], ['data_nascimento', 'Nascimento'], ['sexo', 'Sexo'], ['cor_raca', 'Cor/raça'], ['escolaridade', 'Escolaridade'], ['funcao_educacenso', 'Função'], ['tipo_vinculo', 'Vínculo'], ['cargo', 'Cargo']];
        linhas = await db.prepare("SELECT * FROM funcionarios WHERE empresa_id = ? AND (status IS NULL OR status = 'ativo') ORDER BY nome").all(empresaId);
      } else {
        return c.json({ error: 'Tipo inválido' }, 400);
      }
      return new Response(gerarCsv(colunas, linhas), {
        headers: { 'content-type': 'text/csv; charset=utf-8', 'content-disposition': `attachment; filename="educacenso-${tipo}.csv"` }
      });
    });

    // =====================================================================
    // Secretaria da rede: visão consolidada de todas as escolas da rede
    // =====================================================================
    const redeAuth = async (c: any, next: any) => {
      const u = c.get('user');
      if (!u?.super_admin && u?.perfil !== 'secretaria') return c.json({ error: 'Acesso negado' }, 403);
      await next();
    };
    // Secretaria: sempre a própria rede. Super admin: ?rede_id= ou a rede da escola em foco.
    const redeAlvo = async (c: any, db: DBWrapper) => {
      const u = c.get('user');
      if (!u.super_admin) {
        if (!u.rede_id) throw new HttpError(403, 'Usuário sem rede');
        return u.rede_id;
      }
      const pedida = toInt(c.req.query('rede_id'));
      if (pedida) {
        const r = await db.prepare("SELECT id FROM redes WHERE id = ?").get(pedida);
        if (!r) throw new HttpError(404, 'Rede não encontrada');
        return pedida;
      }
      return u.rede_id ?? (await db.prepare("SELECT MIN(id) AS id FROM redes").get())?.id;
    };

    app.get('/api/rede', auth, redeAuth, async (c) => {
      const db = new DBWrapper(c.env.DB);
      const redeId = await redeAlvo(c, db);
      return c.json(await db.prepare("SELECT * FROM redes WHERE id = ?").get(redeId));
    });

    app.get('/api/rede/escolas', auth, redeAuth, async (c) => {
      const db = new DBWrapper(c.env.DB);
      const redeId = await redeAlvo(c, db);
      return c.json(await db.prepare("SELECT id, nome, codigo_inep, municipio, uf, localizacao, dependencia_administrativa FROM empresas WHERE rede_id = ? ORDER BY nome").all(redeId));
    });

    app.get('/api/rede/resumo', auth, redeAuth, async (c) => {
      const db = new DBWrapper(c.env.DB);
      const redeId = await redeAlvo(c, db);
      const ano = toInt(c.req.query('ano')) || new Date().getFullYear();
      const escolas = await db.prepare(`
        SELECT e.id, e.nome, e.codigo_inep, e.municipio, e.localizacao,
          (SELECT COUNT(*) FROM alunos a WHERE a.empresa_id = e.id AND (a.status IS NULL OR a.status = 'ativo')) AS alunos_ativos,
          (SELECT COUNT(*) FROM matriculas m WHERE m.empresa_id = e.id AND m.situacao = 'cursando' AND m.ano_letivo = ?) AS matriculas_ano,
          (SELECT COUNT(*) FROM matriculas m WHERE m.empresa_id = e.id AND m.ano_letivo = ? AND m.situacao = 'transferido') AS transferidos_ano,
          (SELECT COUNT(*) FROM matriculas m WHERE m.empresa_id = e.id AND m.ano_letivo = ? AND m.situacao = 'abandono') AS abandonos_ano,
          (SELECT COUNT(*) FROM matriculas m WHERE m.empresa_id = e.id AND m.ano_letivo = ? AND m.situacao = 'aprovado') AS aprovados_ano,
          (SELECT COUNT(*) FROM matriculas m WHERE m.empresa_id = e.id AND m.ano_letivo = ? AND m.situacao = 'reprovado') AS reprovados_ano,
          (SELECT COUNT(*) FROM turmas t WHERE t.empresa_id = e.id AND t.ano_letivo = ?) AS turmas_ano,
          (SELECT COUNT(*) FROM funcionarios f WHERE f.empresa_id = e.id AND (f.status IS NULL OR f.status = 'ativo')) AS funcionarios,
          (SELECT ROUND(100.0 * SUM(CASE WHEN fr.status IN ('P', 'FJ') THEN 1 ELSE 0 END) / NULLIF(COUNT(*), 0), 1)
             FROM frequencias fr WHERE fr.empresa_id = e.id AND fr.status IN ('P', 'F', 'FJ') AND substr(fr.data, 1, 4) = ?) AS frequencia_media,
          (SELECT ROUND(AVG(n.valor), 2) FROM notas n JOIN turmas t2 ON t2.id = n.turma_id AND t2.empresa_id = n.empresa_id
             WHERE n.empresa_id = e.id AND n.valor IS NOT NULL AND t2.ano_letivo = ?) AS media_notas,
          (SELECT COUNT(*) FROM transferencias tr WHERE tr.status = 'pendente' AND (tr.escola_origem_id = e.id OR tr.escola_destino_id = e.id)) AS transferencias_pendentes,
          (SELECT COUNT(*) FROM alunos a WHERE a.empresa_id = e.id AND (a.status IS NULL OR a.status = 'ativo')
             AND (a.sexo IS NULL OR a.sexo = '' OR a.cor_raca IS NULL OR a.cor_raca = '' OR a.data_nascimento IS NULL OR a.data_nascimento = '')) AS alunos_sem_dados_censo
        FROM empresas e WHERE e.rede_id = ? ORDER BY e.nome
      `).all(ano, ano, ano, ano, ano, ano, String(ano), ano, redeId);
      const soma = (k: string) => escolas.reduce((acc: number, e: any) => acc + (Number(e[k]) || 0), 0);
      return c.json({
        ano,
        totais: {
          escolas: escolas.length,
          alunos_ativos: soma('alunos_ativos'), matriculas_ano: soma('matriculas_ano'), turmas_ano: soma('turmas_ano'),
          funcionarios: soma('funcionarios'), transferidos_ano: soma('transferidos_ano'), abandonos_ano: soma('abandonos_ano'),
          aprovados_ano: soma('aprovados_ano'), reprovados_ano: soma('reprovados_ano'),
          transferencias_pendentes: soma('transferencias_pendentes'), alunos_sem_dados_censo: soma('alunos_sem_dados_censo')
        },
        escolas
      });
    });

    // Busca no cadastro único: nome, CPF ou código INEP em todas as escolas da rede
    app.get('/api/rede/alunos', auth, redeAuth, async (c) => {
      const db = new DBWrapper(c.env.DB);
      const redeId = await redeAlvo(c, db);
      const busca = String(c.req.query('busca') || '').trim();
      if (busca.length < 3) return c.json([]);
      const digitos = busca.replace(/\D/g, '');
      const rows = await db.prepare(`
        SELECT a.id, a.nome, a.cpf, a.id_inep, a.data_nascimento, a.nome_mae, a.status, a.empresa_id, e.nome AS escola_nome, t.nome AS turma_nome
        FROM alunos a JOIN empresas e ON e.id = a.empresa_id
        LEFT JOIN turmas t ON t.id = a.turma_id AND t.empresa_id = a.empresa_id
        WHERE e.rede_id = ? AND (a.nome LIKE ? OR (? != '' AND (a.cpf = ? OR a.id_inep = ?)))
        ORDER BY a.nome LIMIT 50
      `).all(redeId, `%${busca}%`, digitos, digitos, digitos);
      return c.json(rows);
    });

    app.get('/api/rede/alunos/:id', auth, redeAuth, async (c) => {
      const db = new DBWrapper(c.env.DB);
      const redeId = await redeAlvo(c, db);
      const id = toInt(c.req.param('id'));
      const aluno = await db.prepare(`
        SELECT a.*, e.nome AS escola_nome FROM alunos a JOIN empresas e ON e.id = a.empresa_id WHERE a.id = ? AND e.rede_id = ?`).get(id, redeId);
      if (!aluno) return c.json({ error: 'Aluno não encontrado na rede' }, 404);
      delete aluno.foto;
      const matriculas = await db.prepare(`
        SELECT m.id, m.ano_letivo, m.situacao, m.tipo_ingresso, m.data_matricula, m.data_saida, e.nome AS escola_nome, t.nome AS turma_nome
        FROM matriculas m JOIN empresas e ON e.id = m.empresa_id LEFT JOIN turmas t ON t.id = m.turma_id AND t.empresa_id = m.empresa_id
        WHERE m.aluno_id = ? AND e.rede_id = ? ORDER BY COALESCE(m.ano_letivo, 0) DESC, m.id DESC`).all(id, redeId);
      const transferencias = await db.prepare(`
        SELECT tr.id, tr.tipo, tr.status, tr.data_solicitacao, tr.data_aprovacao, tr.escola_externa_nome, eo.nome AS origem, ed.nome AS destino
        FROM transferencias tr LEFT JOIN empresas eo ON eo.id = tr.escola_origem_id LEFT JOIN empresas ed ON ed.id = tr.escola_destino_id
        WHERE tr.aluno_id = ? AND (eo.rede_id = ? OR ed.rede_id = ?) ORDER BY tr.id DESC`).all(id, redeId, redeId);
      return c.json({ aluno, matriculas, transferencias });
    });

    // Possíveis cadastros duplicados na rede (mesmo CPF, ou mesmo nome + nascimento + mãe)
    app.get('/api/rede/duplicados', auth, redeAuth, async (c) => {
      const db = new DBWrapper(c.env.DB);
      const redeId = await redeAlvo(c, db);
      const porCpf = await db.prepare(`
        SELECT a.cpf AS chave, 'CPF' AS criterio, GROUP_CONCAT(a.id || ':' || a.nome || ' (' || e.nome || ')', ' | ') AS alunos, COUNT(*) AS qtd
        FROM alunos a JOIN empresas e ON e.id = a.empresa_id
        WHERE e.rede_id = ? AND a.cpf IS NOT NULL AND a.cpf != '' GROUP BY a.cpf HAVING COUNT(*) > 1`).all(redeId);
      const porNome = await db.prepare(`
        SELECT UPPER(TRIM(a.nome)) || ' / ' || a.data_nascimento AS chave, 'Nome + nascimento + mãe' AS criterio,
               GROUP_CONCAT(a.id || ':' || a.nome || ' (' || e.nome || ')', ' | ') AS alunos, COUNT(*) AS qtd
        FROM alunos a JOIN empresas e ON e.id = a.empresa_id
        WHERE e.rede_id = ? AND a.data_nascimento IS NOT NULL AND a.data_nascimento != ''
        GROUP BY UPPER(TRIM(a.nome)), a.data_nascimento, UPPER(TRIM(COALESCE(a.nome_mae, ''))) HAVING COUNT(*) > 1`).all(redeId);
      return c.json([...porCpf, ...porNome]);
    });

    // =====================================================================
    // Registro de alterações (consulta)
    // =====================================================================
    app.get('/api/auditoria', auth, async (c) => {
      const db = new DBWrapper(c.env.DB);
      const u = c.get('user');
      const where: string[] = [];
      const params: any[] = [];
      if (u.super_admin || u.perfil === 'secretaria') {
        // Visão da rede; ?empresa_id= filtra uma escola da rede
        const redeId = await redeAlvo(c, db);
        where.push('(a.rede_id = ? OR a.empresa_id IN (SELECT id FROM empresas WHERE rede_id = ?))');
        params.push(redeId, redeId);
        const escola = toInt(c.req.query('empresa_id'));
        if (escola) { where.push('a.empresa_id = ?'); params.push(escola); }
      } else {
        if (!(await temPermissao(db, u, ['Auditoria'], 'acessar'))) return c.json({ error: 'Acesso negado' }, 403);
        where.push('a.empresa_id = ?');
        params.push(u.empresa_id);
      }
      const filtros: [string, string][] = [['entidade', 'a.entidade = ?'], ['acao', 'a.acao = ?']];
      for (const [q, sql] of filtros) {
        const v = c.req.query(q);
        if (v) { where.push(sql); params.push(v); }
      }
      for (const [q, sql] of [['entidade_id', 'a.entidade_id = ?'], ['usuario_id', 'a.usuario_id = ?']] as const) {
        const v = toInt(c.req.query(q));
        if (v) { where.push(sql); params.push(v); }
      }
      const de = c.req.query('de'); const ate = c.req.query('ate');
      if (de) { where.push('a.criado_em >= ?'); params.push(de); }
      if (ate) { where.push('a.criado_em <= ?'); params.push(`${ate}T23:59:59.999Z`); }
      const busca = c.req.query('busca');
      if (busca) { where.push('(a.usuario_nome LIKE ? OR a.rota LIKE ?)'); params.push(`%${busca}%`, `%${busca}%`); }
      const limite = Math.min(toInt(c.req.query('limite')) || 100, 500);
      const pagina = Math.max(toInt(c.req.query('pagina')) || 1, 1);
      const rows = await db.prepare(`
        SELECT a.*, e.nome AS escola_nome FROM auditoria a LEFT JOIN empresas e ON e.id = a.empresa_id
        WHERE ${where.join(' AND ')} ORDER BY a.id DESC LIMIT ? OFFSET ?`).all(...params, limite, (pagina - 1) * limite);
      return c.json(rows);
    });

    // =====================================================================
    // Redes e usuários da secretaria (só super admin)
    // =====================================================================
    app.get('/api/redes', auth, superOnly, async (c) => {
      const db = new DBWrapper(c.env.DB);
      return c.json(await db.prepare("SELECT r.*, (SELECT COUNT(*) FROM empresas e WHERE e.rede_id = r.id) AS escolas FROM redes r ORDER BY r.nome").all());
    });

    app.post('/api/redes', auth, superOnly, async (c) => {
      const db = new DBWrapper(c.env.DB);
      const { nome, cnpj, uf, municipio, codigo_ibge } = await c.req.json();
      if (!nome || !String(nome).trim()) return c.json({ error: 'Nome da rede é obrigatório' }, 400);
      const r = await db.prepare("INSERT INTO redes (nome, cnpj, uf, municipio, codigo_ibge, criado_em) VALUES (?, ?, ?, ?, ?, ?)")
        .run(String(nome).trim(), cnpj || null, uf || null, municipio || null, codigo_ibge || null, new Date().toISOString());
      return c.json({ id: r.lastInsertRowid });
    });

    app.put('/api/redes/:id', auth, superOnly, async (c) => {
      const db = new DBWrapper(c.env.DB);
      const { nome, cnpj, uf, municipio, codigo_ibge } = await c.req.json();
      if (!nome || !String(nome).trim()) return c.json({ error: 'Nome da rede é obrigatório' }, 400);
      await db.prepare("UPDATE redes SET nome = ?, cnpj = ?, uf = ?, municipio = ?, codigo_ibge = ? WHERE id = ?")
        .run(String(nome).trim(), cnpj || null, uf || null, municipio || null, codigo_ibge || null, toInt(c.req.param('id')));
      return c.json({ success: true });
    });

    app.get('/api/redes/:id/usuarios', auth, superOnly, async (c) => {
      const db = new DBWrapper(c.env.DB);
      return c.json(await db.prepare("SELECT id, nome, email, status FROM usuarios WHERE perfil = 'secretaria' AND rede_id = ? ORDER BY nome").all(toInt(c.req.param('id'))));
    });

    app.post('/api/redes/:id/usuarios', auth, superOnly, async (c) => {
      const db = new DBWrapper(c.env.DB);
      const redeId = toInt(c.req.param('id'));
      const rede = await db.prepare("SELECT id FROM redes WHERE id = ?").get(redeId);
      if (!rede) return c.json({ error: 'Rede não encontrada' }, 404);
      const body = await c.req.json();
      const { nome, senha } = body;
      const email = normEmail(body.email);
      if (!nome) return c.json({ error: 'Nome é obrigatório' }, 400);
      if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return c.json({ error: 'E-mail inválido' }, 400);
      if (typeof senha !== 'string' || senha.length < SENHA_MIN) return c.json({ error: `A senha deve ter pelo menos ${SENHA_MIN} caracteres` }, 400);
      if (await db.prepare("SELECT id FROM usuarios WHERE LOWER(email) = ?").get(email)) return c.json({ error: 'E-mail já cadastrado' }, 400);
      const r = await db.prepare("INSERT INTO usuarios (empresa_id, rede_id, nome, email, senha, perfil, super_admin, primeiro_acesso) VALUES (NULL, ?, ?, ?, ?, 'secretaria', 0, 1)")
        .run(redeId, nome, email, bcrypt.hashSync(senha, 10));
      return c.json({ id: r.lastInsertRowid });
    });

    app.put('/api/redes/:id/usuarios/:usuarioId', auth, superOnly, async (c) => {
      const db = new DBWrapper(c.env.DB);
      const { status } = await c.req.json();
      if (!['ativo', 'inativo'].includes(status)) return c.json({ error: 'Status inválido' }, 400);
      await db.prepare("UPDATE usuarios SET status = ?, token_version = COALESCE(token_version, 0) + 1 WHERE id = ? AND rede_id = ? AND perfil = 'secretaria'")
        .run(status, toInt(c.req.param('usuarioId')), toInt(c.req.param('id')));
      return c.json({ success: true });
    });

export default app;
