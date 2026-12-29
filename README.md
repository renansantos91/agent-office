# Agent Office

Escritório virtual 2D leve (Canvas 2D + PWA) e monitor real de tokens para acompanhar **Supervisores, Agentes e Subagentes** no **Google Antigravity**.

## O que faz

- **Escritório 2D em tempo real:** salas dinâmicas por projeto, Sala de Reunião, Sala de QA & Testes, Lobby e Lounge com personagens, móveis leves e FPS adaptativo (baixo consumo de RAM e CPU).
- **Hierarquia e interação:** diferencia supervisores, agentes, subagentes e o usuário, com nomes personalizados, envio de instruções, filtro de projetos e botão **Testar** para simulação.
- **Telemetria real de tokens:** leitura incremental dos logs locais do Antigravity (5h, Hoje, 7 dias, economia de cache e alertas de `/compact` e loops de erro), sem gastar tokens no monitoramento.
- **Híbrido (Desktop + Celular PWA):** abre dentro do Antigravity (painel lateral e tela cheia), no navegador local ou no celular (via rede local, Tailscale ou HTTPS protegido por PIN).

## Requisitos

- Node.js `22+`
- Google Antigravity

## Como instalar e rodar (Linux, macOS e Windows)

```bash
git clone https://github.com/renansantos91/agent-office.git
cd agent-office
npm install
npm run install-plugin
```

O comando `npm run install-plugin` compila a interface e o servidor e registra o plugin automaticamente no Antigravity.

### Abrindo o painel

- **No Antigravity:** clique no **`+`** do painel auxiliar ou em **Agent Office** na barra lateral esquerda.
- **No navegador:** acesse `http://localhost:4789` (ou rode `npm run dev:hub` para subir apenas o servidor web).
- **No celular (PWA):** clique em **Celular** no topo do painel, ative o acesso em rede (ou informe sua URL Tailscale/HTTPS), abra o link com PIN e selecione **Adicionar à tela inicial**.

## Comandos

```bash
npm run typecheck       # Verificação de tipos
npm run build           # Build da UI e do servidor
npm run install-plugin  # Build e atualização do plugin no Antigravity
npm run dev:hub         # Servidor Web/PWA standalone
```

## Segurança e privacidade

- Execução 100% local; nenhum dado ou log é enviado a servidores externos.
- Escuta apenas em `127.0.0.1` por padrão; acessos em rede exigem PIN gerado localmente.
- Hooks estritamente observacionais (nunca bloqueiam comandos ou ferramentas).
