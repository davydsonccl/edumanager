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

## Rodar localmente

1. `npm install`
2. Copie `.env.example` para `.env` e preencha `JWT_SECRET` e `INIT_DB_TOKEN`
3. `npm run dev`
