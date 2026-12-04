import { Hono } from 'hono';
import { cors } from 'hono/cors';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcryptjs';
import nodemailer from 'nodemailer';

// Segredos e configurações vêm do ambiente (wrangler secret put / .dev.vars).
// Nunca coloque chaves no código: o repositório é público.
type Env = {
  DB: any;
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
const PERFIS_VALIDOS = ['admin', 'professor', 'funcionario', 'aluno'];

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

const toInt = (val: any) => {
  if (val === undefined || val === null || val === '') return null;
  const parsed = parseInt(val);
  return isNaN(parsed) ? null : parsed;
};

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
    "SELECT id, empresa_id, aluno_id, professor_id, funcionario_id, nome, perfil, super_admin, status, token_version FROM usuarios WHERE id = ?"
  ).get(decoded.id);
  if (!row || (row.status && row.status !== 'ativo')) return c.json({ error: 'Token inválido' }, 401);
  if ((row.token_version || 0) !== (decoded.tv || 0)) return c.json({ error: 'Sessão expirada' }, 401);

  const user: any = { ...row, super_admin: row.super_admin === 1 };

  // Super admin pode escolher a escola em foco
  const requested = toInt(c.req.header('x-empresa-id'));
  if (user.super_admin && requested) {
    const existe = await db.prepare("SELECT id FROM empresas WHERE id = ?").get(requested);
    if (!existe) return c.json({ error: 'Escola não encontrada' }, 404);
    user.empresa_id = requested;
  }

  c.set('user', user);
  await next();
};

const isAdminUser = (u: any) => !!u && (u.super_admin || u.perfil === 'admin');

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
    const queries = schema.split(';').map(q => q.trim()).filter(q => q.length > 0);
    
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
      "CREATE UNIQUE INDEX IF NOT EXISTS uq_frequencias ON frequencias(empresa_id, aluno_id, disciplina_id, data)"
    ];

    for (const m of migrations) {
      try {
        await db.exec(m);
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
      const emp = await db.prepare("INSERT INTO empresas (nome, plano) VALUES (?, ?)").run("Escola EduManager", "Premium");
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

    app.post('/api/alunos', auth, perm('Alunos', 'editar'), async (c) => {
  const db = new DBWrapper(c.env.DB);

      const data = await c.req.json();
      let { 
        nome, cpf, rg = null, data_nascimento, cidade_nascimento = null, 
        cep = null, endereco = null, numero = null, bairro = null, cidade = null, estado = null, 
        foto = null, nome_pai = null, nome_mae = null, responsavel_legal = null, 
        telefone = null, email = null, problemas_saude = [], problemas_saude_outros = null,
        uso_medicamentos = 0, medicamentos_quais = null, whatsapp_responsavel = null, email_responsavel = null
      } = data;
      
      // Clean CPF
      cpf = cpf ? cpf.replace(/\D/g, '') : null;
      if (cpf) {
        const existing = await db.prepare("SELECT id FROM alunos WHERE cpf = ? AND empresa_id = ?").get(cpf, c.get('user').empresa_id);
        if (existing) {
          return c.json({ error: 'Já existe um aluno cadastrado com este CPF.' }, 400);
        }
      }

      const turma_id = toInt(data.turma_id);
      const posicao_sala = toInt(data.posicao_sala);
      const fileira = toInt(data.fileira);
      const assento = toInt(data.assento);
      await exigirDaEscola(db, c.get('user').empresa_id, [['turmas', turma_id]]);

      const result = await db.prepare(`
        INSERT INTO alunos (
          nome, cpf, rg, data_nascimento, cidade_nascimento, 
          cep, endereco, numero, bairro, cidade, estado, 
          foto, nome_pai, nome_mae, responsavel_legal, 
          telefone, email, problemas_saude, problemas_saude_outros,
          uso_medicamentos, medicamentos_quais, turma_id, posicao_sala, 
          fileira, assento, whatsapp_responsavel, email_responsavel, empresa_id
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        nome, cpf, rg, data_nascimento, cidade_nascimento, 
        cep, endereco, numero, bairro, cidade, estado, 
        foto, nome_pai, nome_mae, responsavel_legal, 
        telefone, email, JSON.stringify(problemas_saude), problemas_saude_outros,
        uso_medicamentos ? 1 : 0, medicamentos_quais, turma_id, posicao_sala,
        fileira, assento, whatsapp_responsavel, email_responsavel, c.get('user').empresa_id
      );
      return c.json({ id: result.lastInsertRowid });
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
      return c.json({ success: true });
    });

    // Transfer Endpoints
    app.get('/api/empresas-rede', auth, perm('Transferências', 'acessar'), async (c) => {
      const db = new DBWrapper(c.env.DB);
      const empresa_id = c.get('user').empresa_id;
      const rows = await db.prepare("SELECT id, nome FROM empresas WHERE id != ?").all(empresa_id || 0);
      return c.json(rows);
    });

    app.get('/api/todas-empresas', auth, superOnly, async (c) => {
      const db = new DBWrapper(c.env.DB);
      const rows = await db.prepare("SELECT id, nome FROM empresas").all();
      return c.json(rows);
    });

    app.post('/api/empresas', auth, superOnly, async (c) => {
      const db = new DBWrapper(c.env.DB);
      try {
        const { nome, cnpj, endereco, telefone, email, admin_email, admin_senha } = await c.req.json();
        if (!nome) return c.json({ error: 'Nome da escola é obrigatório' }, 400);
        
        const res = await db.prepare("INSERT INTO empresas (nome, cnpj, endereco, telefone, email) VALUES (?, ?, ?, ?, ?)").run(nome, cnpj, endereco, telefone, email);
        const empresaId = res.lastInsertRowid;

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
        const destino = await db.prepare("SELECT id FROM empresas WHERE id = ?").get(escola_destino_id);
        if (!destino) return c.json({ error: 'Escola de destino não encontrada' }, 404);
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
          await db.prepare("UPDATE matriculas SET status = 'transferida' WHERE aluno_id = ? AND empresa_id = ?").run(transfer.aluno_id, origem);
        } else if (transfer.tipo === 'externa') {
          await db.prepare("UPDATE alunos SET status = 'transferido' WHERE id = ? AND empresa_id = ?").run(transfer.aluno_id, empresa_id);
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

      const data = await c.req.json();
      let { 
        nome, cpf, rg = null, data_nascimento, cidade_nascimento = null, 
        cep = null, endereco = null, numero = null, bairro = null, cidade = null, estado = null, 
        foto = null, nome_pai = null, nome_mae = null, responsavel_legal = null, 
        telefone = null, email = null, problemas_saude = [], problemas_saude_outros = null,
        uso_medicamentos = 0, medicamentos_quais = null, whatsapp_responsavel = null, email_responsavel = null, motivo_remanejamento = null 
      } = data;
      
      // Clean CPF
      cpf = cpf ? cpf.replace(/\D/g, '') : null;
      if (cpf) {
        const existing = await db.prepare("SELECT id FROM alunos WHERE cpf = ? AND empresa_id = ? AND id != ?").get(cpf, c.get('user').empresa_id, c.req.param('id'));
        if (existing) {
          return c.json({ error: 'Já existe outro aluno cadastrado com este CPF.' }, 400);
        }
      }

      const turma_id = toInt(data.turma_id);
      const posicao_sala = toInt(data.posicao_sala);
      const fileira = toInt(data.fileira);
      const assento = toInt(data.assento);
      
      const empresaId = c.get('user').empresa_id;
      const alunoId = toInt(c.req.param('id'));
      await exigirDaEscola(db, empresaId, [['alunos', alunoId], ['turmas', turma_id]]);

      // Check if turma changed to record history
      const currentAluno = await db.prepare("SELECT turma_id FROM alunos WHERE id = ? AND empresa_id = ?").get(alunoId, empresaId) as any;
      if (currentAluno && currentAluno.turma_id !== turma_id) {
        await db.prepare("INSERT INTO historico_remanejamentos (empresa_id, aluno_id, turma_anterior_id, turma_nova_id, data_remanejamento, motivo) VALUES (?, ?, ?, ?, ?, ?)")
          .run(empresaId, alunoId, currentAluno.turma_id, turma_id, new Date().toISOString(), motivo_remanejamento || 'Remanejamento de turma');
        
        if (turma_id) {
          // Carry over academic data (grades and attendance) matching by discipline name
          const newTurma = await db.prepare("SELECT curso_id FROM turmas WHERE id = ? AND empresa_id = ?").get(turma_id, empresaId) as any;
          if (newTurma) {
            const newDisciplinas = await db.prepare("SELECT id, nome FROM disciplinas WHERE curso_id = ? AND empresa_id = ?").all(newTurma.curso_id, empresaId) as any[];
            for (const d of newDisciplinas) {
              // Update grades
              await db.prepare(`
                UPDATE notas 
                SET turma_id = ?, disciplina_id = ? 
                WHERE aluno_id = ? AND empresa_id = ? AND disciplina_id IN (
                  SELECT id FROM disciplinas WHERE empresa_id = ? AND UPPER(TRIM(nome)) = UPPER(TRIM(?))
                )
              `).run(turma_id, d.id, alunoId, empresaId, empresaId, d.nome);

              // Update attendance
              await db.prepare(`
                UPDATE frequencias 
                SET turma_id = ?, disciplina_id = ? 
                WHERE aluno_id = ? AND empresa_id = ? AND disciplina_id IN (
                  SELECT id FROM disciplinas WHERE empresa_id = ? AND UPPER(TRIM(nome)) = UPPER(TRIM(?))
                )
              `).run(turma_id, d.id, alunoId, empresaId, empresaId, d.nome);
            }
          }
          
          // Also update the current matricula to the new turma
          await db.prepare("UPDATE matriculas SET turma_id = ? WHERE aluno_id = ? AND empresa_id = ?").run(turma_id, c.req.param('id'), c.get('user').empresa_id);
        }
      }

      await db.prepare(`
        UPDATE alunos SET 
          nome = ?, cpf = ?, rg = ?, data_nascimento = ?, cidade_nascimento = ?, 
          cep = ?, endereco = ?, numero = ?, bairro = ?, cidade = ?, estado = ?, 
          foto = ?, nome_pai = ?, nome_mae = ?, responsavel_legal = ?, 
          telefone = ?, email = ?, problemas_saude = ?, problemas_saude_outros = ?,
          uso_medicamentos = ?, medicamentos_quais = ?, turma_id = ?, posicao_sala = ?,
          fileira = ?, assento = ?, whatsapp_responsavel = ?, email_responsavel = ?
        WHERE id = ? AND empresa_id = ?
      `).run(
        nome, cpf, rg, data_nascimento, cidade_nascimento, 
        cep, endereco, numero, bairro, cidade, estado, 
        foto, nome_pai, nome_mae, responsavel_legal, 
        telefone, email, JSON.stringify(problemas_saude), problemas_saude_outros,
        uso_medicamentos ? 1 : 0, medicamentos_quais, turma_id, posicao_sala,
        fileira, assento, whatsapp_responsavel, email_responsavel, c.req.param('id'), c.get('user').empresa_id
      );
      return c.json({ success: true });
    });

    app.delete('/api/alunos/:id', auth, perm('Alunos', 'excluir'), async (c) => {
      const db = new DBWrapper(c.env.DB);
      const id = toInt(c.req.param('id'));
      const empresa_id = c.get('user').empresa_id;

      const existe = await db.prepare("SELECT id FROM alunos WHERE id = ? AND empresa_id = ?").get(id, empresa_id);
      if (!existe) return c.json({ error: 'Aluno não encontrado' }, 404);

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

    app.delete('/api/cursos/:id', auth, perm('Acadêmico', 'excluir'), async (c) => {
      const db = new DBWrapper(c.env.DB);
      const id = toInt(c.req.param('id'));
      const empresa_id = c.get('user').empresa_id;

      // 1. Get all turmas for this curso
      const turmas = await db.prepare("SELECT id FROM turmas WHERE curso_id = ? AND empresa_id = ?").all(id, empresa_id);
      const turmaIds = turmas.map((t: any) => t.id);

      if (turmaIds.length > 0) {
        const placeholders = turmaIds.map(() => '?').join(',');
        // Unlink students from these turmas
        await db.prepare(`UPDATE alunos SET turma_id = NULL WHERE turma_id IN (${placeholders}) AND empresa_id = ?`).run(...turmaIds, empresa_id);
        // Delete turmas
        await db.prepare(`DELETE FROM turmas WHERE id IN (${placeholders}) AND empresa_id = ?`).run(...turmaIds, empresa_id);
      }

      // 2. Delete disciplines
      await db.prepare("DELETE FROM disciplinas WHERE curso_id = ? AND empresa_id = ?").run(id, empresa_id);

      // 3. Delete the curso
      await db.prepare("DELETE FROM cursos WHERE id = ? AND empresa_id = ?").run(id, empresa_id);
      
      return c.json({ success: true });
    });

    app.delete('/api/disciplinas/:id', auth, perm('Acadêmico', 'excluir'), async (c) => {
      const db = new DBWrapper(c.env.DB);
      const id = toInt(c.req.param('id'));
      const empresa_id = c.get('user').empresa_id;

      // 1. Delete professor vinculos
      await db.prepare("DELETE FROM professor_vinculos WHERE disciplina_id = ? AND empresa_id = ?").run(id, empresa_id);
      
      // 2. Delete related notes and frequencies
      await db.prepare("DELETE FROM notas WHERE disciplina_id = ? AND empresa_id = ?").run(id, empresa_id);
      await db.prepare("DELETE FROM frequencias WHERE disciplina_id = ? AND empresa_id = ?").run(id, empresa_id);

      // 3. Delete the disciplina
      await db.prepare("DELETE FROM disciplinas WHERE id = ? AND empresa_id = ?").run(id, empresa_id);
      
      return c.json({ success: true });
    });

    app.delete('/api/turmas/:id', auth, perm('Acadêmico', 'excluir'), async (c) => {
      const db = new DBWrapper(c.env.DB);
      const id = toInt(c.req.param('id'));
      const empresa_id = c.get('user').empresa_id;

      // 1. Unlink students
      await db.prepare("UPDATE alunos SET turma_id = NULL WHERE turma_id = ? AND empresa_id = ?").run(id, empresa_id);
      
      // 2. Delete professor vinculos
      await db.prepare("DELETE FROM professor_vinculos WHERE turma_id = ? AND empresa_id = ?").run(id, empresa_id);

      // 3. Delete related notes and frequencies
      await db.prepare("DELETE FROM notas WHERE turma_id = ? AND empresa_id = ?").run(id, empresa_id);
      await db.prepare("DELETE FROM frequencias WHERE turma_id = ? AND empresa_id = ?").run(id, empresa_id);

      // 4. Delete the turma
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
      return c.json({ success: true });
    });

    app.post('/api/matriculas', auth, perm('Alunos', 'editar'), async (c) => {
  const db = new DBWrapper(c.env.DB);

      const data = await c.req.json();
      const aluno_id = toInt(data.aluno_id);
      const turma_id = toInt(data.turma_id);
      if (!aluno_id || !turma_id) return c.json({ error: 'Aluno e turma são obrigatórios' }, 400);
      await exigirDaEscola(db, c.get('user').empresa_id, [['alunos', aluno_id], ['turmas', turma_id]]);

      const data_matricula = new Date().toISOString().split('T')[0];
      const result = await db.prepare("INSERT INTO matriculas (aluno_id, turma_id, data_matricula, empresa_id) VALUES (?, ?, ?, ?)").run(aluno_id, turma_id, data_matricula, c.get('user').empresa_id);
      
      // Update student's turma_id as well
      await db.prepare("UPDATE alunos SET turma_id = ? WHERE id = ? AND empresa_id = ?").run(turma_id, aluno_id, c.get('user').empresa_id);
      
      return c.json({ id: result.lastInsertRowid });
    });

    app.get('/api/configuracoes', auth, perm('Configurações', 'acessar'), async (c) => {
      const db = new DBWrapper(c.env.DB);
      const row = await db.prepare("SELECT * FROM empresas WHERE id = ?").get(c.get('user').empresa_id);
      return c.json(semSegredos(row));
    });

    app.post('/api/configuracoes', auth, perm('Configurações', 'editar'), async (c) => {
      const db = new DBWrapper(c.env.DB);
      const { nome, cnpj, endereco, telefone, email, diretor, secretario, msg_cobranca_whatsapp, msg_cobranca_email } = await c.req.json();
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
        WHERE turma_id = ? AND disciplina_id = ? AND empresa_id = ?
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
      }
      
      for (const freq of frequencias) {
        const aluno_id = toInt(freq.aluno_id);
        const disc_id = toInt(disciplina_id);
        const t_id = toInt(turma_id);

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
      const rows = await db.prepare("SELECT * FROM frequencias WHERE aluno_id = ? AND empresa_id = ? ORDER BY data DESC").all(alunoId, c.get('user').empresa_id);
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
            SUM(CASE WHEN status IN ('P', 'FJ', 'presente') THEN 1 ELSE 0 END) as presencas
          FROM frequencias
          WHERE aluno_id = ? AND empresa_id = ?
        `).get(alunoId, empresaId),
        db.prepare(`
          SELECT id, descricao, valor, status, vencimento
          FROM financeiro
          WHERE aluno_id = ? AND empresa_id = ?
          ORDER BY vencimento DESC
        `).all(alunoId, empresaId)
      ]);

      const percentualFrequencia = frequencia.total > 0 ? (frequencia.presencas / frequencia.total) * 100 : 100;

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

export default app;
