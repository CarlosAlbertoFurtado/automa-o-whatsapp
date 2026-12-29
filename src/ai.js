import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile as execFileCb } from 'node:child_process';
import { promisify } from 'node:util';
import ffmpegPath from 'ffmpeg-static';
import { MsEdgeTTS, OUTPUT_FORMAT } from 'msedge-tts';
import { GoogleGenAI } from '@google/genai';
import Anthropic from '@anthropic-ai/sdk';
import { config } from './config.js';

const execFile = promisify(execFileCb);

let geminiClient = null;
let anthropicClient = null;

function getGeminiClient() {
  if (!geminiClient) {
    geminiClient = new GoogleGenAI({ apiKey: config.gemini.apiKey });
  }
  return geminiClient;
}

function getAnthropicClient() {
  if (!anthropicClient) {
    anthropicClient = new Anthropic({ apiKey: config.anthropic.apiKey });
  }
  return anthropicClient;
}

async function callGemini({ systemPrompt, history = [], userText = '', mediaItems = [] }) {
  const ai = getGeminiClient();

  const contents = history.map((msg) => ({
    role: msg.role === 'assistant' ? 'model' : 'user',
    parts: [{ text: msg.text }],
  }));

  const currentParts = [];
  if (userText) {
    currentParts.push({ text: userText });
  }
  for (const item of mediaItems) {
    currentParts.push({
      inlineData: {
        data: item.buffer.toString('base64'),
        mimeType: item.mimeType,
      },
    });
  }
  if (currentParts.length === 0) {
    currentParts.push({ text: 'Olá' });
  }

  contents.push({ role: 'user', parts: currentParts });

  const candidateModels = [...new Set([
    config.gemini.model,
    'gemini-2.5-flash-lite',
    'gemini-3-flash-preview',
    'gemini-2.5-flash',
  ])];

  let lastErr = null;
  for (const model of candidateModels) {
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        const response = await ai.models.generateContent({
          model,
          contents,
          config: systemPrompt ? { systemInstruction: systemPrompt } : undefined,
        });
        return (response.text || '').trim();
      } catch (err) {
        lastErr = err;
        const msg = String(err?.message || '');
        const isTransient = /503|429|UNAVAILABLE|high demand|RESOURCE_EXHAUSTED/i.test(msg);
        const isNotFound = /404|NOT_FOUND|no longer available/i.test(msg);
        if (isTransient && attempt < 2) {
          await new Promise((r) => setTimeout(r, 1500));
          continue;
        }
        if (isTransient || isNotFound) {
          break; // tenta o próximo modelo de fallback
        }
        throw err;
      }
    }
  }

  throw lastErr;
}

async function callOpenAICompatible({ url, apiKey, model, systemPrompt, history = [], userText = '', mediaItems = [], extraHeaders = {} }) {
  const messages = [];
  if (systemPrompt) {
    messages.push({ role: 'system', content: systemPrompt });
  }
  for (const msg of history) {
    messages.push({
      role: msg.role === 'assistant' ? 'assistant' : 'user',
      content: msg.text,
    });
  }

  const imageItems = mediaItems.filter((m) => m.mimeType.startsWith('image/'));
  if (imageItems.length > 0) {
    const contentParts = [];
    if (userText) contentParts.push({ type: 'text', text: userText });
    for (const img of imageItems) {
      contentParts.push({
        type: 'image_url',
        image_url: {
          url: `data:${img.mimeType};base64,${img.buffer.toString('base64')}`,
        },
      });
    }
    messages.push({ role: 'user', content: contentParts });
  } else {
    messages.push({ role: 'user', content: userText || 'Olá' });
  }

  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
      ...extraHeaders,
    },
    body: JSON.stringify({
      model,
      messages,
      temperature: 0.7,
    }),
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Erro da API (${res.status}): ${errText}`);
  }

  const data = await res.json();
  return (data.choices?.[0]?.message?.content || '').trim();
}

async function callAnthropic({ systemPrompt, history = [], userText = '', mediaItems = [] }) {
  const client = getAnthropicClient();

  const messages = history.map((msg) => ({
    role: msg.role === 'assistant' ? 'assistant' : 'user',
    content: msg.text,
  }));

  const currentContent = [];
  for (const item of mediaItems) {
    if (item.mimeType.startsWith('image/')) {
      currentContent.push({
        type: 'image',
        source: {
          type: 'base64',
          media_type: item.mimeType,
          data: item.buffer.toString('base64'),
        },
      });
    }
  }
  if (userText || currentContent.length === 0) {
    currentContent.push({ type: 'text', text: userText || 'Olá' });
  }

  messages.push({ role: 'user', content: currentContent });

  const response = await client.messages.create({
    model: config.anthropic.model,
    max_tokens: 1024,
    system: systemPrompt || undefined,
    messages,
  });

  return response.content
    .filter((block) => block.type === 'text')
    .map((block) => block.text)
    .join('\n')
    .trim();
}

export async function generateText({ systemPrompt, history = [], userText = '', mediaItems = [] }) {
  const provider = config.aiProvider;

  if (provider === 'gemini') {
    return callGemini({ systemPrompt, history, userText, mediaItems });
  }

  if (provider === 'groq') {
    return callOpenAICompatible({
      url: 'https://api.groq.com/openai/v1/chat/completions',
      apiKey: config.groq.apiKey,
      model: config.groq.model,
      systemPrompt,
      history,
      userText,
      mediaItems,
    });
  }

  if (provider === 'openrouter') {
    return callOpenAICompatible({
      url: 'https://openrouter.ai/api/v1/chat/completions',
      apiKey: config.openrouter.apiKey,
      model: config.openrouter.model,
      systemPrompt,
      history,
      userText,
      mediaItems,
      extraHeaders: {
        'HTTP-Referer': 'https://localhost',
        'X-Title': 'WhatsApp AI Assistant',
      },
    });
  }

  if (provider === 'anthropic') {
    return callAnthropic({ systemPrompt, history, userText, mediaItems });
  }

  throw new Error(`Provedor desconhecido: ${provider}`);
}

export async function transcribeAudio(buffer, mimeType = 'audio/ogg') {
  // 1. Se tiver chave Groq, usa Whisper (muito rápido e preciso para PT-BR)
  if (config.groq.apiKey) {
    const ext = mimeType.includes('mp4') ? 'm4a' : mimeType.includes('mpeg') ? 'mp3' : 'ogg';
    const form = new FormData();
    form.append('file', new Blob([buffer], { type: mimeType }), `audio.${ext}`);
    form.append('model', config.groq.whisperModel);
    form.append('language', 'pt');

    const res = await fetch('https://api.groq.com/openai/v1/audio/transcriptions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${config.groq.apiKey}` },
      body: form,
    });

    if (!res.ok) {
      const errText = await res.text();
      throw new Error(`Erro no Groq Whisper (${res.status}): ${errText}`);
    }
    const data = await res.json();
    return (data.text || '').trim();
  }

  // 2. Se tiver chave Gemini, usa compreensão nativa de áudio do Gemini
  if (config.gemini.apiKey) {
    const text = await callGemini({
      systemPrompt:
        'Transcreva exatamente o áudio a seguir em português do Brasil. Retorne APENAS a transcrição fiel do que foi falado, sem comentários extras.',
      userText: 'Transcreva este áudio.',
      mediaItems: [{ buffer, mimeType }],
    });
    return text.trim();
  }

  throw new Error(
    'Para transcrever áudios, configure GEMINI_API_KEY ou GROQ_API_KEY (ambas têm plano gratuito) no .env.'
  );
}

export async function polishVoiceReply({ rawTranscript, contactName, incomingSummary }) {
  const systemPrompt = `Você transforma instruções faladas pelo usuário (em áudio) na mensagem final por escrito que será enviada no WhatsApp para o contato.
Regras:
- Se o usuário falou em terceira pessoa dando uma instrução (ex: "diz pra ele que só posso amanhã às 14h" ou "fala que o valor é 200"), reescreva diretamente para o contato (ex: "Olá! Só consigo amanhã às 14h." ou "O valor fica em R$ 200.").
- Se o usuário já ditou a mensagem diretamente (ex: "Oi João, tudo bem? Fechado então"), apenas corrija pontuação e clareza mantendo o tom natural.
- Retorne APENAS o texto pronto para enviar no WhatsApp, sem aspas e sem explicações.`;

  const userText = `Contato: ${contactName}
Última mensagem do contato: ${incomingSummary}
O que o dono falou no áudio: "${rawTranscript}"`;

  return generateText({ systemPrompt, userText });
}

export async function rewriteReplyWithInstruction({ incomingSummary, currentSuggestion, instruction }) {
  const systemPrompt = `Você ajusta ou escreve a resposta final de WhatsApp seguindo a instrução do dono.
Regras:
- Se o dono escreveu uma instrução (ex: "fala que só posso sexta" ou "deixa mais formal"), gere a mensagem pronta para o contato.
- Se o dono já escreveu a frase literal pronta para enviar, apenas preserve ou faça um ajuste mínimo de pontuação se necessário.
- Retorne APENAS a mensagem final pronta para enviar, sem aspas nem comentários.`;

  const userText = `Mensagem recebida do contato: ${incomingSummary}
Sugestão anterior: ${currentSuggestion}
Texto/instrução do dono: ${instruction}`;

  return generateText({ systemPrompt, userText });
}

export async function summarizeChats(chats) {
  if (!chats || chats.length === 0) {
    return 'Nenhuma conversa recente registrada na memória.';
  }

  const formatted = chats
    .map((c) => {
      const lines = c.msgs
        .map((m) => `  - ${m.role === 'user' ? c.name : 'Você/Bot'}: ${m.text}`)
        .join('\n');
      return `Contato: ${c.name} (${c.jid})\n${lines}`;
    })
    .join('\n\n');

  return generateText({
    systemPrompt:
      'Resuma em tópicos curtos e claros as conversas recentes do WhatsApp abaixo, destacando pendências ou perguntas que precisam de atenção.',
    userText: formatted,
  });
}

export async function runOwnerAssistant({
  userPrompt,
  history = [],
  contacts = [],
  recentChats = [],
  pendingList = [],
  businessPrompt = '',
  mediaItems = [],
}) {
  const contactsText =
    contacts.length > 0
      ? contacts.map((c) => `- ${c.name} | tel: ${c.phone} | jid: ${c.jid}`).join('\n')
      : '(Nenhum contato sincronizado ainda)';

  const chatsText =
    recentChats.length > 0
      ? recentChats
          .map((c) => {
            const lines = c.msgs
              .map((m) => `    [${new Date(m.timestamp).toLocaleString('pt-BR')}] ${m.role === 'user' ? c.name : 'Você/Bot'}: ${m.text}`)
              .join('\n');
            return `- ${c.name} (jid: ${c.jid}):\n${lines}`;
          })
          .join('\n')
      : '(Nenhuma conversa recente registrada ainda)';

  const pendingText =
    pendingList.length > 0
      ? pendingList
          .map((p) => `- #${p.id} | ${p.contactName} (jid: ${p.jid}) | Recebido: "${p.incomingSummary}" | Sugestão: "${p.suggestedReply}"`)
          .join('\n')
      : '(Nenhuma aprovação pendente)';

  const systemPrompt = `Você é o assistente pessoal conectado DIRETAMENTE ao WhatsApp do dono.
Você TEM acesso real aos contatos, às conversas registradas pelo bot, PODE enviar e agendar mensagens diretamente pelo WhatsApp usando ações JSON, e PODE responder por áudio (voz) quando "replyWithAudio": true.
NUNCA diga "não tenho acesso ao seu WhatsApp", "copie e cole" ou "não consigo enviar áudios". Quando o dono pedir para mandar mensagem, procurar um contato ou responder alguém, EXECUTE a ação!
Quando for responder em áudio (ou quando o dono falar por áudio), escreva "replyToOwner" de forma natural e falada (sem asteriscos, emojis ou listas com símbolos), pois o texto será lido em voz alta.

Responda SEMPRE com um JSON válido (sem texto fora do JSON) neste formato:
{
  "action": "send_message" | "schedule_message" | "none",
  "jid": "jid exato do contato quando action for send_message ou schedule_message",
  "contactName": "nome do contato",
  "hhmm": "HH:MM (apenas para schedule_message)",
  "text": "mensagem exata que será enviada ao contato (bem escrita, natural em português)",
  "replyToOwner": "resposta curta para o dono confirmando o que foi feito ou respondendo a pergunta dele",
  "replyWithAudio": true ou false (defina true se o dono pediu para responder por áudio/voz)
}

Regras:
1. Se o dono pedir para procurar um contato e enviar/responder uma mensagem:
   - Procure o contato na lista de CONTATOS ou CONVERSAS RECENTES abaixo.
   - Se encontrar exatamente 1 contato correspondente, use "action": "send_message" com o "jid" exato dele e a mensagem pronta em "text".
   - Se encontrar mais de 1 contato com o mesmo nome, use "action": "none" e pergunte em "replyToOwner" qual deles ele quer (listando os nomes e telefones).
   - Se NÃO encontrar o contato na lista, use "action": "none" e avise em "replyToOwner" que não encontrou esse contato salvo ainda, pedindo o número com DDD (ou que a pessoa mande uma mensagem primeiro).
2. Se o dono pedir para agendar uma mensagem em um horário, use "action": "schedule_message" com "hhmm" no formato 24h (ex: "14:30").
3. Se o dono perguntar sobre mensagens recebidas, resumos ou quiser ajuda geral, use "action": "none" e responda em "replyToOwner" usando as CONVERSAS RECENTES e APROVAÇÕES PENDENTES abaixo.

4. Sempre baseie resumos e informações de mensagens nas CONVERSAS RECENTES REGISTRADAS e na DATA E HORA ATUAL abaixo, nunca repita resumos antigos do histórico se houver mensagens mais novas.

DATA E HORA ATUAL: ${new Date().toLocaleString('pt-BR')}

CONTATOS CONHECIDOS DO WHATSAPP:
${contactsText}

CONVERSAS RECENTES REGISTRADAS:
${chatsText}

APROVAÇÕES PENDENTES:
${pendingText}

CONTEXTO DO NEGÓCIO (prompt.txt):
${businessPrompt}`;

  const raw = await generateText({
    systemPrompt,
    history,
    userText: userPrompt,
    mediaItems,
  });

  try {
    const cleaned = raw
      .replace(/^```json\s*/i, '')
      .replace(/^```\s*/i, '')
      .replace(/```$/i, '')
      .trim();
    const parsed = JSON.parse(cleaned);
    if (parsed && typeof parsed === 'object' && parsed.action) {
      return parsed;
    }
  } catch {
    // Fallback para texto puro caso o modelo não retorne JSON
  }

  return { action: 'none', replyToOwner: raw, replyWithAudio: false };
}

function splitTextForTts(text, maxLen = 180) {
  const clean = String(text || '')
    .replace(/[*_`~]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!clean) return [];

  const chunks = [];
  let remaining = clean;
  while (remaining.length > maxLen) {
    let idx = remaining.lastIndexOf('.', maxLen);
    if (idx < 40) idx = remaining.lastIndexOf(' ', maxLen);
    if (idx < 1) idx = maxLen;
    chunks.push(remaining.slice(0, idx + 1).trim());
    remaining = remaining.slice(idx + 1).trim();
  }
  if (remaining) chunks.push(remaining);
  return chunks;
}

export async function textToSpeech(text) {
  const clean = String(text || '')
    .replace(/[*_`~#]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!clean) return null;

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-tts-'));
  try {
    const rawMp3 = path.join(tmpDir, 'voice.mp3');
    const outOgg = path.join(tmpDir, 'output.ogg');

    try {
      const voice = config.ttsVoice || 'pt-BR-AntonioNeural';
      console.log(`🎙️ Gerando voz neural: ${voice}`);
      const tts = new MsEdgeTTS();
      await tts.setMetadata(voice, OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3);
      const { audioStream } = tts.toStream(clean);
      const chunks = [];
      for await (const chunk of audioStream) {
        chunks.push(chunk);
      }
      fs.writeFileSync(rawMp3, Buffer.concat(chunks));

      await execFile(ffmpegPath, [
        '-y',
        '-i',
        rawMp3,
        '-c:a',
        'libopus',
        '-b:a',
        '48k',
        '-ar',
        '48000',
        '-ac',
        '1',
        outOgg,
      ]);
      return fs.readFileSync(outOgg);
    } catch (edgeErr) {
      console.warn('[EdgeTTS fallback]', edgeErr.message);
      // Fallback para Google TTS caso Edge TTS falhe
      const chunks = splitTextForTts(clean, 180);
      const chunkFiles = [];
      for (let i = 0; i < chunks.length; i++) {
        const url = `https://translate.google.com/translate_tts?ie=UTF-8&q=${encodeURIComponent(
          chunks[i]
        )}&tl=pt-BR&client=tw-ob`;
        const res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' } });
        if (!res.ok) throw new Error(`Falha ao gerar áudio TTS (${res.status})`);
        const filePath = path.join(tmpDir, `chunk_${i}.mp3`);
        fs.writeFileSync(filePath, Buffer.from(await res.arrayBuffer()));
        chunkFiles.push(filePath);
      }

      const listFile = path.join(tmpDir, 'list.txt');
      fs.writeFileSync(
        listFile,
        chunkFiles.map((f) => `file '${f.replace(/'/g, "'\\''")}'`).join('\n'),
        'utf-8'
      );

      await execFile(ffmpegPath, [
        '-y',
        '-f',
        'concat',
        '-safe',
        '0',
        '-i',
        listFile,
        '-c:a',
        'libopus',
        '-b:a',
        '48k',
        '-ar',
        '48000',
        '-ac',
        '1',
        outOgg,
      ]);
      return fs.readFileSync(outOgg);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}
