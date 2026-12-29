import fs from 'node:fs';
import path from 'node:path';
import dotenv from 'dotenv';

dotenv.config();

function parseBool(value, defaultValue = false) {
  if (value === undefined || value === '') return defaultValue;
  return ['true', '1', 'yes', 'sim'].includes(String(value).trim().toLowerCase());
}

function parseNumberList(value) {
  if (!value) return new Set();
  return new Set(
    String(value)
      .split(',')
      .map((item) => item.replace(/\D/g, ''))
      .filter(Boolean)
  );
}

function loadSystemPrompt() {
  const promptPath = path.resolve(process.cwd(), 'prompt.txt');
  if (fs.existsSync(promptPath)) {
    const content = fs.readFileSync(promptPath, 'utf-8').trim();
    if (content) return content;
  }
  return 'Você é um assistente pessoal no WhatsApp. Responda em português do Brasil de forma clara, educada e objetiva.';
}

export const config = {
  aiProvider: (process.env.AI_PROVIDER || 'gemini').trim().toLowerCase(),
  gemini: {
    apiKey: process.env.GEMINI_API_KEY?.trim() || '',
    model: process.env.GEMINI_MODEL?.trim() || 'gemini-3.5-flash-lite',
  },
  groq: {
    apiKey: process.env.GROQ_API_KEY?.trim() || '',
    model: process.env.GROQ_MODEL?.trim() || 'llama-3.3-70b-versatile',
    whisperModel: process.env.GROQ_WHISPER_MODEL?.trim() || 'whisper-large-v3-turbo',
  },
  openrouter: {
    apiKey: process.env.OPENROUTER_API_KEY?.trim() || '',
    model: process.env.OPENROUTER_MODEL?.trim() || 'meta-llama/llama-3.3-70b-instruct:free',
  },
  anthropic: {
    apiKey: process.env.ANTHROPIC_API_KEY?.trim() || '',
    model: process.env.ANTHROPIC_MODEL?.trim() || 'claude-sonnet-4-5',
  },

  approvalMode: parseBool(process.env.APPROVAL_MODE, true),
  ownerNumber: (process.env.OWNER_NUMBER || '').replace(/\D/g, ''),
  autoSendVoiceReply: parseBool(process.env.AUTO_SEND_VOICE_REPLY, true),
  ttsVoice: (process.env.TTS_VOICE || 'pt-BR-AntonioNeural').trim(),

  debounceMs: Math.max(1, Number(process.env.DEBOUNCE_SECONDS || 4)) * 1000,
  humanPauseMs: Math.max(1, Number(process.env.HUMAN_PAUSE_MINUTES || 30)) * 60 * 1000,
  maxHistoryMessages: Math.max(2, Number(process.env.MAX_HISTORY_MESSAGES || 20)),

  respondGroups: parseBool(process.env.RESPOND_GROUPS, false),
  groupsOnlyWhenMentioned: parseBool(process.env.GROUPS_ONLY_WHEN_MENTIONED, true),

  activeHoursStart: (process.env.ACTIVE_HOURS_START || '').trim(),
  activeHoursEnd: (process.env.ACTIVE_HOURS_END || '').trim(),

  allowedNumbers: parseNumberList(process.env.ALLOWED_NUMBERS),
  blockedNumbers: parseNumberList(process.env.BLOCKED_NUMBERS),

  getSystemPrompt: loadSystemPrompt,
};

export function validateConfig() {
  const provider = config.aiProvider;
  const keyMap = {
    gemini: config.gemini.apiKey,
    groq: config.groq.apiKey,
    openrouter: config.openrouter.apiKey,
    anthropic: config.anthropic.apiKey,
  };

  if (!Object.hasOwn(keyMap, provider)) {
    throw new Error(`AI_PROVIDER inválido: "${provider}". Use: gemini, groq, openrouter ou anthropic.`);
  }

  if (!keyMap[provider]) {
    throw new Error(
      `Chave de API ausente para AI_PROVIDER="${provider}". Configure no arquivo .env antes de iniciar.`
    );
  }
}

export function isWithinActiveHours() {
  if (!config.activeHoursStart || !config.activeHoursEnd) return true;

  const parseMinutes = (hhmm) => {
    const [h, m] = hhmm.split(':').map(Number);
    if (Number.isNaN(h) || Number.isNaN(m)) return null;
    return h * 60 + m;
  };

  const start = parseMinutes(config.activeHoursStart);
  const end = parseMinutes(config.activeHoursEnd);
  if (start === null || end === null) return true;

  const now = new Date();
  const current = now.getHours() * 60 + now.getMinutes();

  if (start <= end) {
    return current >= start && current <= end;
  }
  return current >= start || current <= end;
}
