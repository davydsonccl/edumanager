# EduManager

Sistema de secretaria escolar para uma rede de escolas independentes (multi-escola), rodando em Cloudflare Workers + D1.

## Configuração obrigatória de segurança

O Worker não sobe sem `JWT_SECRET`. Configure os segredos antes do deploy:

```bash
npx wrangler secret put JWT_SECRET        # openssl rand -base64 48
npx wrangler secret put INIT_DB_TOKEN     # openssl rand -hex 24
npx wrangler secret put SMTP_ENC_KEY      # openssl rand -base64 32
```

Depois de cada deploy que mude o esquema, rode as migrações:

```bash
curl -X POST https://SEU-DOMINIO/api/init-db -H "x-init-token: $INIT_DB_TOKEN"
```

Veja `.env.example` para todas as variáveis.

## Rede de ensino (modelo SisLAME)

- **Rede**: cada escola pertence a uma rede (tabela `redes`). Na primeira migração todas as escolas existentes entram na "Rede principal". Transferências só acontecem entre escolas da mesma rede.
- **Secretaria da rede**: perfil `secretaria`, criado pelo super admin em *Escolas > Redes de ensino*. Consulta todas as escolas da rede (painel *Rede de Ensino*, cadastro único, duplicados, registro de alterações) e não altera dados das escolas.
- **Cadastro único do aluno**: CPF e código INEP não se repetem dentro da rede. Aluno que já existe em outra escola vem por transferência.
- **Matrícula por escola e ano letivo**, com situação (cursando, aprovado, reprovado, transferido, abandono...). Cada aluno tem no máximo uma matrícula "cursando" por ano na rede.
- **Educacenso**: campos de aluno, escola, turma e profissional; tela de pendências e planilhas CSV de conferência.
- **Registro de alterações**: toda escrita feita por um usuário logado fica na tabela `auditoria` (quem, quando, escola, campos alterados), com senhas ocultas.

Notas, frequência e matrículas não são apagadas ao excluir curso, turma ou disciplina: a exclusão é recusada se houver histórico.

## Rodar localmente

1. `npm install`
2. Copie `.env.example` para `.env` e preencha `JWT_SECRET` e `INIT_DB_TOKEN`
3. `npm run dev`
