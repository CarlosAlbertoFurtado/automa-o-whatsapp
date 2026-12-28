# Assistente de WhatsApp com IA Gratuita (Aprovação + Voz + Automação)

Automação completa para WhatsApp em Node.js com:
- **API Gratuita por padrão:** Google Gemini (`gemini-3.5-flash-lite`) e/ou Groq (`llama-3.3-70b-versatile` + Whisper gratuito para áudio), além de suporte opcional a OpenRouter e Anthropic Claude.
- **Notificação e Modo Aprovação:** Avisa você no seu próprio WhatsApp sobre novas mensagens e pergunta antes de enviar qualquer resposta (`sim`, `não`, texto ou instrução).
- **Resposta por Voz (Áudio → Texto):** Grave um áudio respondendo à notificação falando o que quer dizer; a IA transcreve sua voz, formata em português claro e envia por escrito para o remetente.
- **Multimodal:** Entende áudios, imagens e PDFs recebidos dos contatos.
- **Automação completa:** Memória persistente em `data/state.json`, cadastro automático de contatos em `data/contatos.csv`, pausa automática quando você responde manualmente no celular, agendamento de mensagens (`!agendar`), resumo de conversas (`!resumo`) e horário de funcionamento.

---

## 1. Como conseguir sua chave de API gratuita

### Opção A: Google Gemini (Recomendado — 100% gratuito para começar)
1. Acesse [aistudio.google.com/apikey](https://aistudio.google.com/apikey) e faça login com sua conta Google.
2. Clique em **Create API key**.
3. Copie a chave gerada.

### Opção B: Groq (Opcional — gratuito e ultrarrápido + Whisper para áudio)
1. Acesse [console.groq.com/keys](https://console.groq.com/keys).
2. Crie uma chave gratuita e cole em `GROQ_API_KEY` (mesmo usando Gemini como IA principal, se você preencher `GROQ_API_KEY`, a transcrição de áudios usará o Whisper da Groq).

---

## 2. Configuração

1. Copie o arquivo `.env.example` para `.env`:
   ```powershell
   Copy-Item .env.example .env
   ```
2. Abra o arquivo `.env` e cole sua chave em `GEMINI_API_KEY=` (ou do provedor que escolher).
3. Edite o arquivo `prompt.txt` com as informações do seu atendimento, personalidade e regras.

---

## 3. Como rodar

No terminal, dentro da pasta do projeto:

```powershell
npm start
```

Na primeira vez, aparecerá um **QR Code** no terminal:
1. Abra o **WhatsApp** no seu celular.
2. Vá em **Dispositivos conectados** → **Conectar dispositivo**.
3. Aponte a câmera para o QR Code do terminal.

Pronto! A sessão fica salva na pasta `auth_info/` e você não precisa escanear de novo.

---

## 4. Como usar no dia a dia

Por padrão (`APPROVAL_MODE=true`), as notificações chegam no seu próprio chat **"Você / Mensagem para si mesmo"** (ou no número configurado em `OWNER_NUMBER`):

- **`sim`** ou **`1`** → envia a sugestão da IA para o contato.
- **`não`** → ignora e não envia nada.
- **Texto livre** → ajusta a resposta seguindo sua instrução (ou use `=seu texto exato` para enviar literalmente sem passar pela IA).
- **Áudio (nota de voz)** → fale o que deseja responder (ex: *"diz pra ele que amanhã às 14h está ótimo"*). A IA transcreve, formata e envia por escrito para o remetente.

### Comandos úteis no seu chat de controle:
- `!ajuda` — lista todos os comandos
- `!status` — mostra provedor, modo atual, pendências e estatísticas
- `!modo aprovar` / `!modo auto` — alterna entre perguntar antes ou responder automaticamente
- `!pendentes` — lista mensagens aguardando sua aprovação
- `!pausar` / `!retomar` — pausa ou retoma todo o bot
- `!resumo` — gera um resumo das conversas recentes
- `!enviar 5511999999999 Olá!` — envia uma mensagem direta
- `!agendar 5511999999999 14:30 Lembrete da reunião` — agenda envio para o horário informado
