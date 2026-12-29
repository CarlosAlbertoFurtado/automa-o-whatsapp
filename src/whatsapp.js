import makeWASocket, {
  DisconnectReason,
  downloadMediaMessage,
  fetchLatestBaileysVersion,
  useMultiFileAuthState,
} from '@whiskeysockets/baileys';
import pino from 'pino';
import qrcode from 'qrcode-terminal';
import { config, isWithinActiveHours } from './config.js';
import {
  generateText,
  polishVoiceReply,
  rewriteReplyWithInstruction,
  runOwnerAssistant,
  summarizeChats,
  textToSpeech,
  transcribeAudio,
} from './ai.js';
import {
  addScheduledMessage,
  appendHistory,
  clearHistory,
  createPendingApproval,
  getAllContacts,
  getApprovalMode,
  getHistory,
  getLatestPendingApproval,
  getPendingApproval,
  getRecentChatsSummaryInput,
  getStats,
  importHistoryMessages,
  isChatPaused,
  isGlobalPaused,
  listPendingApprovals,
  pauseChat,
  popDueScheduledMessages,
  registerContact,
  removePendingApproval,
  resumeChat,
  setApprovalMode,
  setGlobalPaused,
  updatePendingApproval,
  upsertContacts,
  upsertGroupChats,
} from './storage.js';

const logger = pino({ level: 'silent' });
const sentByBotIds = new Set();
const debounceBuffers = new Map();
const notificationMsgToApprovalId = new Map();
const groupSubjectCache = new Map();

async function resolveGroupName(sock, jid) {
  if (groupSubjectCache.has(jid)) return groupSubjectCache.get(jid);
  try {
    const meta = await sock.groupMetadata(jid);
    if (meta?.subject) {
      const label = `Grupo: ${meta.subject}`;
      groupSubjectCache.set(jid, label);
      registerContact(jid, label, jid.split('@')[0]);
      return label;
    }
  } catch {
    // Ignora falha ao buscar metadados do grupo
  }
  return `Grupo (${jid.split('@')[0]})`;
}

function normalizeJid(jid) {
  if (!jid) return '';
  return jid.replace(/:\d+@/, '@');
}

function extractPhone(jid) {
  return normalizeJid(jid).split('@')[0].replace(/\D/g, '');
}

function unwrapMessage(msg) {
  let content = msg.message;
  if (!content) return null;
  if (content.ephemeralMessage) content = content.ephemeralMessage.message;
  if (content.viewOnceMessage) content = content.viewOnceMessage.message;
  if (content.viewOnceMessageV2) content = content.viewOnceMessageV2.message;
  return content;
}

function extractText(content) {
  if (!content) return '';
  return (
    content.conversation ||
    content.extendedTextMessage?.text ||
    content.imageMessage?.caption ||
    content.videoMessage?.caption ||
    content.documentMessage?.caption ||
    ''
  ).trim();
}

async function sendTrackedMessage(sock, jid, payload) {
  const sent = await sock.sendMessage(jid, payload);
  if (sent?.key?.id) {
    sentByBotIds.add(sent.key.id);
    if (sentByBotIds.size > 500) {
      const first = sentByBotIds.values().next().value;
      sentByBotIds.delete(first);
    }
  }
  return sent;
}

async function sendApprovalNotification(sock, ownerJid, pending) {
  const modeNote = config.autoSendVoiceReply
    ? '• Envie um *áudio* falando o que quer responder (será transcrito e enviado por escrito)'
    : '• Envie um *áudio* falando o que quer responder (mostrarei o texto antes de enviar)';

  const text =
    `📩 *Nova mensagem de ${pending.contactName}* (${extractPhone(pending.jid)})\n` +
    `🆔 *#${pending.id}*\n\n` +
    `💬 *Recebido:*\n${pending.incomingSummary}\n\n` +
    `🤖 *Sugestão de resposta:*\n${pending.suggestedReply}\n\n` +
    `*Como responder:*\n` +
    `• \`sim\` ou \`1\` → enviar a sugestão\n` +
    `• \`não\` → ignorar\n` +
    `• Ou digite o que quer responder / instrução\n` +
    modeNote;

  const sent = await sendTrackedMessage(sock, ownerJid, { text });
  if (sent?.key?.id) {
    notificationMsgToApprovalId.set(sent.key.id, pending.id);
  }
}

function resolveTargetPending(content, text) {
  const quotedId = content?.extendedTextMessage?.contextInfo?.stanzaId;
  if (quotedId && notificationMsgToApprovalId.has(quotedId)) {
    const id = notificationMsgToApprovalId.get(quotedId);
    const found = getPendingApproval(id);
    if (found) return { pending: found, cleanedText: text };
  }

  const hashMatch = text.match(/^#(\d+)\s*(.*)$/s);
  if (hashMatch) {
    const found = getPendingApproval(hashMatch[1]);
    if (found) return { pending: found, cleanedText: hashMatch[2].trim() };
  }

  return { pending: getLatestPendingApproval(), cleanedText: text };
}

async function handleOwnerCommand(sock, ownerJid, text) {
  const lower = text.toLowerCase().trim();

  if (lower === '!ajuda' || lower === '!help') {
    await sendTrackedMessage(sock, ownerJid, {
      text:
        `🛠️ *Comandos do Assistente*\n\n` +
        `• \`!status\` — mostra estado atual e pendências\n` +
        `• \`!modo aprovar\` — pergunta antes de enviar (padrão)\n` +
        `• \`!modo auto\` — responde contatos automaticamente\n` +
        `• \`!pendentes\` — lista mensagens aguardando aprovação\n` +
        `• \`!pausar\` / \`!retomar\` — pausa ou retoma todo o bot\n` +
        `• \`!resumo\` — resume as conversas recentes\n` +
        `• \`!enviar 5511999999999 texto\` — envia mensagem direta\n` +
        `• \`!agendar 5511999999999 HH:MM texto\` — agenda envio para hoje/amanhã`,
    });
    return true;
  }

  if (lower === '!status') {
    const stats = getStats();
    const mode = getApprovalMode(config.approvalMode) ? 'Aprovação (pergunta antes)' : 'Automático';
    await sendTrackedMessage(sock, ownerJid, {
      text:
        `📊 *Status do Bot*\n` +
        `• Provedor de IA: \`${config.aiProvider}\`\n` +
        `• Modo: *${mode}*\n` +
        `• Estado global: ${stats.globalPaused ? '⏸️ Pausado' : '✅ Ativo'}\n` +
        `• Pendentes de aprovação: ${stats.pendingApprovals}\n` +
        `• Mensagens agendadas: ${stats.scheduledMessages}\n` +
        `• Conversas na memória: ${stats.activeChats}\n` +
        `• Contatos salvos no CSV: ${stats.knownContacts}`,
    });
    return true;
  }

  if (lower === '!modo aprovar' || lower === '!modo manual') {
    setApprovalMode(true);
    await sendTrackedMessage(sock, ownerJid, {
      text: '✅ Modo alterado para *Aprovação* (vou sempre te perguntar antes de enviar).',
    });
    return true;
  }

  if (lower === '!modo auto' || lower === '!modo automatico') {
    setApprovalMode(false);
    await sendTrackedMessage(sock, ownerJid, {
      text: '⚡ Modo alterado para *Automático* (vou responder os contatos diretamente).',
    });
    return true;
  }

  if (lower === '!pausar') {
    setGlobalPaused(true);
    await sendTrackedMessage(sock, ownerJid, { text: '⏸️ Bot pausado globalmente.' });
    return true;
  }

  if (lower === '!retomar') {
    setGlobalPaused(false);
    await sendTrackedMessage(sock, ownerJid, { text: '▶️ Bot retomado globalmente.' });
    return true;
  }

  if (lower === '!pendentes') {
    const list = listPendingApprovals();
    if (list.length === 0) {
      await sendTrackedMessage(sock, ownerJid, { text: '✨ Nenhuma mensagem pendente de aprovação.' });
    } else {
      const lines = list.map(
        (p) => `*#${p.id}* — ${p.contactName} (${extractPhone(p.jid)})\n💬 ${p.incomingSummary.slice(0, 80)}`
      );
      await sendTrackedMessage(sock, ownerJid, { text: `📋 *Pendentes:*\n\n${lines.join('\n\n')}` });
    }
    return true;
  }

  if (lower === '!resumo') {
    await sendTrackedMessage(sock, ownerJid, { text: '⏳ Gerando resumo das conversas recentes...' });
    const chats = getRecentChatsSummaryInput(10);
    const summary = await summarizeChats(chats);
    await sendTrackedMessage(sock, ownerJid, { text: `📝 *Resumo das Conversas:*\n\n${summary}` });
    return true;
  }

  if (lower.startsWith('!enviar ')) {
    const match = text.match(/^!enviar\s+(\d{8,15})\s+(.+)$/s);
    if (!match) {
      await sendTrackedMessage(sock, ownerJid, {
        text: '❌ Formato: `!enviar 5511999999999 Sua mensagem aqui`',
      });
      return true;
    }
    const targetJid = `${match[1]}@s.whatsapp.net`;
    const msgText = match[2].trim();
    await sendTrackedMessage(sock, targetJid, { text: msgText });
    appendHistory(targetJid, 'assistant', msgText, config.maxHistoryMessages);
    await sendTrackedMessage(sock, ownerJid, { text: `✅ Mensagem enviada para ${match[1]}.` });
    return true;
  }

  if (lower.startsWith('!agendar ')) {
    const match = text.match(/^!agendar\s+(\d{8,15})\s+(\d{2}:\d{2})\s+(.+)$/s);
    if (!match) {
      await sendTrackedMessage(sock, ownerJid, {
        text: '❌ Formato: `!agendar 5511999999999 14:30 Sua mensagem aqui`',
      });
      return true;
    }
    const [, phone, hhmm, msgText] = match;
    const [hh, mm] = hhmm.split(':').map(Number);
    const targetDate = new Date();
    targetDate.setHours(hh, mm, 0, 0);
    if (targetDate.getTime() <= Date.now()) {
      targetDate.setDate(targetDate.getDate() + 1);
    }
    addScheduledMessage({
      jid: `${phone}@s.whatsapp.net`,
      text: msgText.trim(),
      sendAt: targetDate.getTime(),
    });
    await sendTrackedMessage(sock, ownerJid, {
      text: `⏰ Agendado para *${phone}* em ${targetDate.toLocaleString('pt-BR')}.`,
    });
    return true;
  }

  if (lower === '!limpar') {
    clearHistory(ownerJid);
    await sendTrackedMessage(sock, ownerJid, { text: '🧹 Memória do seu chat pessoal com a IA foi limpa.' });
    return true;
  }

  return false;
}

async function handleOwnerFreeChat(sock, ownerJid, msg, content, text) {
  const hasAudio = Boolean(content?.audioMessage);
  let userPrompt = text;
  const mediaItems = [];

  try {
    if (hasAudio) {
      const audioBuffer = await downloadMediaMessage(msg, 'buffer', {});
      const mimeType = content.audioMessage.mimetype || 'audio/ogg';
      userPrompt = await transcribeAudio(audioBuffer, mimeType);
      await sendTrackedMessage(sock, ownerJid, {
        text: `🎙️ *Você disse:* "${userPrompt}"`,
      });
    } else if (content?.imageMessage) {
      const buffer = await downloadMediaMessage(msg, 'buffer', {});
      mediaItems.push({ buffer, mimeType: content.imageMessage.mimetype || 'image/jpeg' });
      if (!userPrompt) userPrompt = 'Analise esta imagem.';
    } else if (content?.documentMessage?.mimetype === 'application/pdf') {
      const buffer = await downloadMediaMessage(msg, 'buffer', {});
      mediaItems.push({ buffer, mimeType: 'application/pdf' });
      if (!userPrompt) userPrompt = 'Resuma e explique este documento PDF.';
    }

    if (!userPrompt && mediaItems.length === 0) return;

    appendHistory(ownerJid, 'user', userPrompt, config.maxHistoryMessages);
    const history = getHistory(ownerJid).slice(0, -1);

    const result = await runOwnerAssistant({
      userPrompt,
      history,
      contacts: getAllContacts(300),
      recentChats: getRecentChatsSummaryInput(20),
      pendingList: listPendingApprovals(),
      businessPrompt: config.getSystemPrompt(),
      mediaItems,
    });

    if (result.action === 'send_message' && result.jid && result.text) {
      await sendTrackedMessage(sock, result.jid, { text: result.text });
      appendHistory(result.jid, 'assistant', result.text, config.maxHistoryMessages);
      const confirmMsg =
        result.replyToOwner ||
        `✅ *Mensagem enviada para ${result.contactName || extractPhone(result.jid)}:*\n"${result.text}"`;
      await sendTrackedMessage(sock, ownerJid, { text: confirmMsg });
      appendHistory(ownerJid, 'assistant', confirmMsg, config.maxHistoryMessages);
      return;
    }

    if (result.action === 'schedule_message' && result.jid && result.text && result.hhmm) {
      const [hh, mm] = String(result.hhmm).split(':').map(Number);
      if (!Number.isNaN(hh) && !Number.isNaN(mm)) {
        const targetDate = new Date();
        targetDate.setHours(hh, mm, 0, 0);
        if (targetDate.getTime() <= Date.now()) {
          targetDate.setDate(targetDate.getDate() + 1);
        }
        addScheduledMessage({
          jid: result.jid,
          text: result.text,
          sendAt: targetDate.getTime(),
        });
        const confirmMsg =
          result.replyToOwner ||
          `⏰ Agendado para *${result.contactName || extractPhone(result.jid)}* às ${result.hhmm}:\n"${result.text}"`;
        await sendTrackedMessage(sock, ownerJid, { text: confirmMsg });
        appendHistory(ownerJid, 'assistant', confirmMsg, config.maxHistoryMessages);
        return;
      }
    }

    const reply = result.replyToOwner || 'Pronto!';
    const wantsAudio =
      hasAudio ||
      Boolean(result.replyWithAudio) ||
      /\b(por [aá]udio|em [aá]udio|mand[ae]r? [aá]udio|fala comigo|responda com voz|por voz)\b/i.test(userPrompt);

    if (wantsAudio) {
      try {
        const audioBuf = await textToSpeech(reply);
        if (audioBuf) {
          await sendTrackedMessage(sock, ownerJid, {
            audio: audioBuf,
            mimetype: 'audio/ogg; codecs=opus',
            ptt: true,
          });
          console.log(`🔊 Resposta em áudio enviada (${audioBuf.length} bytes)`);
          appendHistory(ownerJid, 'assistant', reply, config.maxHistoryMessages);
          return;
        }
      } catch (ttsErr) {
        console.error('[TTS erro]', ttsErr.message);
      }
    }

    await sendTrackedMessage(sock, ownerJid, { text: reply });
    appendHistory(ownerJid, 'assistant', reply, config.maxHistoryMessages);
  } catch (err) {
    await sendTrackedMessage(sock, ownerJid, {
      text: `❌ Erro ao processar sua solicitação: ${err.message}`,
    });
  }
}

async function handleOwnerMessage(sock, ownerJid, msg, content, text) {
  if (text.startsWith('!')) {
    const handled = await handleOwnerCommand(sock, ownerJid, text);
    if (handled) return;
  }

  const hasAudio = Boolean(content?.audioMessage);
  const { pending, cleanedText } = resolveTargetPending(content, text);

  if (!pending) {
    await handleOwnerFreeChat(sock, ownerJid, msg, content, text);
    return;
  }

  // 1. Dono respondeu com ÁUDIO (reconhecimento de voz)
  if (hasAudio) {
    try {
      await sendTrackedMessage(sock, ownerJid, {
        text: `🎙️ Ouvindo e transcrevendo sua resposta para *${pending.contactName}* (#${pending.id})...`,
      });
      const audioBuffer = await downloadMediaMessage(msg, 'buffer', {});
      const mimeType = content.audioMessage.mimetype || 'audio/ogg';
      const rawTranscript = await transcribeAudio(audioBuffer, mimeType);
      const finalReply = await polishVoiceReply({
        rawTranscript,
        contactName: pending.contactName,
        incomingSummary: pending.incomingSummary,
      });

      if (config.autoSendVoiceReply) {
        await sendTrackedMessage(sock, pending.jid, { text: finalReply });
        appendHistory(pending.jid, 'assistant', finalReply, config.maxHistoryMessages);
        removePendingApproval(pending.id);
        await sendTrackedMessage(sock, ownerJid, {
          text:
            `✅ *Enviado por escrito para ${pending.contactName}* (#${pending.id}):\n` +
            `"${finalReply}"\n\n` +
            `_(O que você falou: "${rawTranscript}")_`,
        });
      } else {
        updatePendingApproval(pending.id, {
          suggestedReply: finalReply,
          awaitingVoiceConfirm: true,
        });
        await sendTrackedMessage(sock, ownerJid, {
          text:
            `📝 *Transcrição pronta para ${pending.contactName}* (#${pending.id}):\n` +
            `"${finalReply}"\n\n` +
            `Responda \`sim\` para enviar ou \`não\` para cancelar.`,
        });
      }
    } catch (err) {
      await sendTrackedMessage(sock, ownerJid, {
        text: `❌ Erro ao transcrever seu áudio: ${err.message}`,
      });
    }
    return;
  }

  // 2. Dono respondeu com TEXTO
  const cmd = cleanedText.toLowerCase();
  if (['sim', 's', 'ok', '1', 'enviar', 'aprovar'].includes(cmd)) {
    await sendTrackedMessage(sock, pending.jid, { text: pending.suggestedReply });
    appendHistory(pending.jid, 'assistant', pending.suggestedReply, config.maxHistoryMessages);
    removePendingApproval(pending.id);
    await sendTrackedMessage(sock, ownerJid, {
      text: `✅ Enviado para *${pending.contactName}* (#${pending.id}).`,
    });
    return;
  }

  if (['nao', 'não', 'n', '0', 'ignorar', 'cancelar'].includes(cmd)) {
    removePendingApproval(pending.id);
    await sendTrackedMessage(sock, ownerJid, {
      text: `🚫 Mensagem #${pending.id} (${pending.contactName}) ignorada.`,
    });
    return;
  }

  if (cleanedText) {
    try {
      const finalReply = cleanedText.startsWith('=')
        ? cleanedText.slice(1).trim()
        : await rewriteReplyWithInstruction({
            incomingSummary: pending.incomingSummary,
            currentSuggestion: pending.suggestedReply,
            instruction: cleanedText,
          });

      await sendTrackedMessage(sock, pending.jid, { text: finalReply });
      appendHistory(pending.jid, 'assistant', finalReply, config.maxHistoryMessages);
      removePendingApproval(pending.id);
      await sendTrackedMessage(sock, ownerJid, {
        text: `✅ *Enviado para ${pending.contactName}* (#${pending.id}):\n"${finalReply}"`,
      });
    } catch (err) {
      await sendTrackedMessage(sock, ownerJid, {
        text: `❌ Erro ao ajustar/enviar resposta: ${err.message}`,
      });
    }
  }
}

async function processContactBatch(sock, ownerJid, jid, batch) {
  const contactName = batch.contactName || extractPhone(jid);
  const combinedParts = [];
  const mediaItems = [];

  for (const item of batch.items) {
    if (item.text) combinedParts.push(item.text);
    if (item.media) mediaItems.push(item.media);
  }

  const userText = combinedParts.join('\n').trim();
  const incomingSummary = userText || '[Mídia recebida]';

  appendHistory(jid, 'user', incomingSummary, config.maxHistoryMessages);
  const history = getHistory(jid).slice(0, -1);

  try {
    const suggestedReply = await generateText({
      systemPrompt: config.getSystemPrompt(),
      history,
      userText,
      mediaItems,
    });

    if (!suggestedReply) return;

    if (getApprovalMode(config.approvalMode)) {
      const pending = createPendingApproval({
        jid,
        contactName,
        incomingSummary,
        suggestedReply,
      });
      await sendApprovalNotification(sock, ownerJid, pending);
    } else {
      await sock.sendPresenceUpdate('composing', jid);
      await sendTrackedMessage(sock, jid, { text: suggestedReply });
      await sock.sendPresenceUpdate('paused', jid);
      appendHistory(jid, 'assistant', suggestedReply, config.maxHistoryMessages);
    }
  } catch (err) {
    console.error(`[Erro IA] ${jid}:`, err.message);
    await sendTrackedMessage(sock, ownerJid, {
      text: `⚠️ Erro ao processar mensagem de *${contactName}*: ${err.message}`,
    });
  }
}

export async function startWhatsAppBot() {
  const { state, saveCreds } = await useMultiFileAuthState('auth_info');
  const { version } = await fetchLatestBaileysVersion();

  const sock = makeWASocket({
    version,
    logger,
    auth: state,
    printQRInTerminal: false,
    syncFullHistory: true,
  });

  let myJid = '';
  let myLid = '';
  let ownerNotifyJid = '';

  const isOwnerChat = (jid, msg) => {
    const altJid = normalizeJid(msg?.key?.remoteJidAlt);
    if (ownerNotifyJid && (jid === ownerNotifyJid || altJid === ownerNotifyJid)) {
      return true;
    }
    if (ownerNotifyJid === myJid && (jid === myJid || (myLid && jid === myLid))) {
      return true;
    }
    return false;
  };

  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('contacts.upsert', (contacts) => {
    upsertContacts(contacts);
  });

  sock.ev.on('contacts.update', (contacts) => {
    upsertContacts(contacts);
  });

  sock.ev.on('groups.upsert', (groups) => {
    upsertGroupChats(groups);
  });

  sock.ev.on('messaging-history.set', ({ contacts, chats, messages }) => {
    if (contacts?.length) {
      upsertContacts(contacts);
      console.log(`📇 Contatos sincronizados: ${contacts.length}`);
    }
    if (chats?.length) {
      upsertGroupChats(chats);
    }
    if (messages?.length) {
      importHistoryMessages(messages, config.maxHistoryMessages);
      console.log(`💬 Mensagens históricas importadas: ${messages.length}`);
    }
  });

  sock.ev.on('connection.update', async (update) => {
    const { connection, lastDisconnect, qr } = update;

    if (qr) {
      console.log('\n📱 Escaneie o QR Code abaixo com o seu WhatsApp:\n');
      qrcode.generate(qr, { small: true });
    }

    if (connection === 'open') {
      myJid = normalizeJid(sock.user?.id);
      myLid = normalizeJid(sock.user?.lid);
      ownerNotifyJid = config.ownerNumber ? `${config.ownerNumber}@s.whatsapp.net` : myJid;

      console.log('\n✅ WhatsApp conectado com sucesso!');
      console.log(`🤖 Provedor de IA: ${config.aiProvider}`);
      console.log(
        `🛡️ Modo: ${getApprovalMode(config.approvalMode) ? 'Aprovação (pergunta antes de enviar)' : 'Automático'}`
      );
      console.log(`🔔 Notificações enviadas para: ${ownerNotifyJid}\n`);
    }

    if (connection === 'close') {
      const statusCode = lastDisconnect?.error?.output?.statusCode;
      const shouldReconnect = statusCode !== DisconnectReason.loggedOut;
      console.log('⚠️ Conexão fechada. Reconectando:', shouldReconnect);
      if (shouldReconnect) {
        setTimeout(() => startWhatsAppBot(), 3000);
      } else {
        console.log('❌ Sessão desconectada. Apague a pasta auth_info e escaneie o QR Code novamente.');
      }
    }
  });

  // Loop de mensagens agendadas (a cada 15 segundos)
  const scheduler = setInterval(async () => {
    if (!myJid) return;
    const due = popDueScheduledMessages();
    for (const item of due) {
      try {
        await sendTrackedMessage(sock, item.jid, { text: item.text });
        appendHistory(item.jid, 'assistant', item.text, config.maxHistoryMessages);
        await sendTrackedMessage(sock, ownerNotifyJid, {
          text: `⏰ Mensagem agendada enviada para *${extractPhone(item.jid)}*:\n"${item.text}"`,
        });
      } catch (err) {
        console.error('[Agendamento erro]', err.message);
      }
    }
  }, 15000);

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    const isHistorySync = type !== 'notify';
    if (isHistorySync && messages?.length) {
      console.log(`📥 [SYNC] Sincronizando ${messages.length} mensagem(ns) recebida(s) enquanto estava offline...`);
    }

    for (const msg of messages) {
      const rawJid = msg.key.remoteJid;
      if (!rawJid || rawJid === 'status@broadcast' || rawJid.endsWith('@newsletter')) continue;

      const jid = normalizeJid(rawJid);
      const msgId = msg.key.id;

      // Ignora mensagens enviadas pelo próprio bot
      if (msgId && sentByBotIds.has(msgId)) continue;

      const content = unwrapMessage(msg);
      if (!content) continue;

      const msgTs = Number(msg.messageTimestamp || 0) * 1000 || Date.now();
      const text = extractText(content);

      if (isHistorySync) {
        if (isOwnerChat(jid, msg)) continue;
        const isGroup = jid.endsWith('@g.us');
        const phone = extractPhone(jid);
        if (isGroup) {
          await resolveGroupName(sock, jid);
        } else {
          registerContact(jid, msg.pushName, phone);
        }

        let syncText = text;
        if (!syncText && content.audioMessage) {
          const isRecent = Date.now() - msgTs < 24 * 60 * 60 * 1000;
          if (isRecent) {
            try {
              const buffer = await downloadMediaMessage(msg, 'buffer', {});
              const transcript = await transcribeAudio(buffer, content.audioMessage.mimetype || 'audio/ogg');
              syncText = `[Áudio transcrito]: ${transcript}`;
            } catch {
              syncText = '[Áudio recebido]';
            }
          } else {
            syncText = '[Áudio recebido]';
          }
        } else if (!syncText && content.imageMessage) {
          syncText = '[Imagem recebida]';
        } else if (!syncText && content.documentMessage) {
          syncText = `[Documento: ${content.documentMessage.fileName || 'arquivo'}]`;
        }

        if (syncText) {
          const label =
            isGroup && !msg.key.fromMe
              ? `[${msg.pushName || extractPhone(msg.key.participant || jid)}]: ${syncText}`
              : syncText;
          appendHistory(
            jid,
            msg.key.fromMe ? 'assistant' : 'user',
            label,
            config.maxHistoryMessages,
            msgTs
          );
        }
        continue;
      }

      console.log(
        `[MSG] ${jid} | fromMe=${Boolean(msg.key.fromMe)} | ${text ? text.slice(0, 50) : '[mídia/áudio]'}`
      );

      // Mensagem no chat de controle/notificação do dono
      if (isOwnerChat(jid, msg)) {
        await handleOwnerMessage(sock, jid, msg, content, text);
        continue;
      }

      // Se o dono respondeu manualmente em outro chat pelo celular -> registra na memória e pausa o bot naquele chat
      if (msg.key.fromMe) {
        if (text.trim().toLowerCase() === '!retomar') {
          resumeChat(jid);
        } else if (text.trim().toLowerCase() === '!limpar') {
          clearHistory(jid);
        } else {
          if (text) appendHistory(jid, 'assistant', text, config.maxHistoryMessages);
          pauseChat(jid, config.humanPauseMs);
        }
        continue;
      }

      const isGroup = jid.endsWith('@g.us');
      const phone = extractPhone(jid);
      if (isGroup) {
        await resolveGroupName(sock, jid);
      } else {
        registerContact(jid, msg.pushName, phone);
      }

      if (config.blockedNumbers.has(phone)) continue;
      if (config.allowedNumbers.size > 0 && !config.allowedNumbers.has(phone)) continue;

      // Extrai texto + transcrição de áudio + mídia (sempre, para a IA saber tudo que chegou!)
      let processedText = text;
      let mediaItem = null;

      try {
        if (content.audioMessage) {
          const buffer = await downloadMediaMessage(msg, 'buffer', {});
          const mimeType = content.audioMessage.mimetype || 'audio/ogg';
          const transcript = await transcribeAudio(buffer, mimeType);
          processedText = `[Áudio transcrito]: ${transcript}`;
        } else if (content.imageMessage) {
          const buffer = await downloadMediaMessage(msg, 'buffer', {});
          mediaItem = {
            buffer,
            mimeType: content.imageMessage.mimetype || 'image/jpeg',
          };
          if (!processedText) processedText = '[Imagem enviada pelo contato]';
        } else if (content.documentMessage) {
          const mimeType = content.documentMessage.mimetype || '';
          if (mimeType === 'application/pdf') {
            const buffer = await downloadMediaMessage(msg, 'buffer', {});
            mediaItem = { buffer, mimeType };
            if (!processedText) {
              processedText = `[PDF enviado: ${content.documentMessage.fileName || 'documento.pdf'}]`;
            }
          }
        }
      } catch (err) {
        console.error(`[Erro mídia] ${jid}:`, err.message);
        processedText = processedText || '[Mídia não pôde ser baixada]';
      }

      if (!processedText && !mediaItem) continue;

      const senderLabel = isGroup
        ? `[${msg.pushName || extractPhone(msg.key.participant || jid)}]: ${processedText}`
        : processedText;

      // Verifica se o bot deve apenas observar/registrar (grupos desativados, pausado ou fora do horário)
      let shouldSkipReply = !isWithinActiveHours() || isChatPaused(jid) || isGlobalPaused();
      if (isGroup) {
        if (!config.respondGroups) {
          shouldSkipReply = true;
        } else if (config.groupsOnlyWhenMentioned) {
          const mentioned = content?.extendedTextMessage?.contextInfo?.mentionedJid || [];
          const isMentioned = mentioned.some((m) => normalizeJid(m) === myJid);
          if (!isMentioned) shouldSkipReply = true;
        }
      }

      if (shouldSkipReply) {
        appendHistory(jid, 'user', senderLabel, config.maxHistoryMessages);
        continue;
      }

      // Debounce para juntar mensagens seguidas do mesmo contato
      const existing = debounceBuffers.get(jid) || {
        contactName: msg.pushName || phone,
        items: [],
        timer: null,
      };
      if (existing.timer) clearTimeout(existing.timer);
      existing.items.push({ text: senderLabel, media: mediaItem });
      existing.timer = setTimeout(() => {
        debounceBuffers.delete(jid);
        processContactBatch(sock, ownerNotifyJid, jid, existing);
      }, config.debounceMs);
      debounceBuffers.set(jid, existing);
    }
  });

  process.on('SIGINT', () => {
    clearInterval(scheduler);
    process.exit(0);
  });
}
