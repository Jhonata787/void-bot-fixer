# VOID BOT FIXER AI

## No celular (Termux)
    pkg install nodejs-lts unzip
    unzip void-bot-fixer.zip && cd void-bot-fixer
    echo "GEMINI_API_KEY=cole_sua_chave" > .env
    npm start
Abra http://127.0.0.1:3000 no Chrome. Menu > "Adicionar à tela inicial".
No PC é o mesmo, com Node 20 ou mais novo. O app não tem dependências.

O seletor de arquivos do Android já libera o ZIP escolhido; não há permissão extra a pedir.

## Configuração (.env)
- GEMINI_API_KEY: chave grátis em aistudio.google.com (há limite de uso; o Google pode usar o que for enviado).
  Sem ela, só diagnóstico.
- AI_MODEL (padrão gemini-3.8-flash), AI_MAX_TOKENS, PORT, DATA_DIR
- HOST=0.0.0.0 exige ACCESS_TOKEN com 12+ caracteres. Use HTTPS na frente se for para a internet.

## Como funciona
1. Guarda o original somente leitura em data/jobs/<id>/original.zip.
2. Valida o ZIP (path traversal, bomba, senha, links, CRC).
3. Análise estática: sintaxe, JSON, importações, dependências, APIs antigas do Baileys.
4. Testa o original, manda o código para a IA e testa de novo (até 3 rodadas).
5. Recusa correção que remova comando ou export, apague credencial ou quebre sintaxe.
6. Gera o relatório e o fixed.zip.

## Limites
- Conexão com o WhatsApp e resposta dos comandos não são testadas.
- Reparo focado em Node.js; TypeScript e Python vão para a IA sem teste.
- A detecção de funções removidas cobre `case`, `command/cmd/pattern` e exports nomeados.
- Credenciais são ocultadas por padrões conhecidos; um formato incomum pode passar para a IA.
- "Executar o código" usa o modelo de permissões do Node: restringe disco e processos, NÃO a rede.
  Não é uma sandbox completa. Para bot de terceiros, rode o servidor isolado.
- Módulos nativos não são compilados (--ignore-scripts) e aparecem como inconclusivos.

## Teste
    npm test                 # IA simulada
    VBF_ONLINE=1 npm test    # também instala e carrega os módulos

## APK
O APK é a tela do app; o motor continua rodando no Termux (npm start).
1. Suba o conteúdo desta pasta para um repositório no GitHub (incluindo .github).
2. Aba Actions > APK > Run workflow.
3. Baixe o artefato void-bot-fixer-apk, extraia e instale o app-debug.apk.
