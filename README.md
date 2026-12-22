# PatriotMatch — preparação de servidor de teste

**Não pronto para lançamento público.** Este é um protótipo de implantação, não uma implantação ativa.

Requer Node 18+, PostgreSQL persistente e um serviço de e-mail transacional. Defina `DATABASE_URL`, `NODE_ENV=production`, `PM_NO_OPEN=1`, `PM_BREVO_KEY` e `PM_MAIL_FROM` na plataforma; não inclua chaves em APKs ou no código. `PORT` é definido pela hospedagem. Sem `DATABASE_URL` o servidor não inicia.

O código grava um snapshot do estado em uma linha JSONB PostgreSQL e usa um advisory lock para impedir duas instâncias. Essa solução é experimental, limitada a uma instância e pode não escalar. O primeiro cadastro em produção **não** é administrador. O provisionamento seguro de administração ainda precisa ser implementado. A autenticação do endereço de e-mail na criação ainda não foi implementada. Não inserir dados reais até revisão de segurança e privacidade, testes com PostgreSQL real, teste real de entrega de e-mail, procedimento de backups e restauração, e adaptação do controle de requisições ao proxy de hospedagem.

`node tests/check.cjs` testa somente um banco simulado; não comprova funcionamento do PostgreSQL ou da rede real. O usuário deve configurar a hospedagem de sua própria conta e um banco persistente. O plano gratuito pode dormir e não garante disponibilidade; não usar disco local efêmero para dados reais. Não use este arquivo como prova de que o aplicativo está pronto para lançamento.
