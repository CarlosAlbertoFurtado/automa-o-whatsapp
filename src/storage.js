import fs from 'node:fs';
import path from 'node:path';

const DATA_DIR = path.resolve(process.cwd(), 'data');
const STATE_FILE = path.join(DATA_DIR, 'state.json');
const CONTACTS_CSV = path.join(DATA_DIR, 'contatos.csv');

function ensureDataDir() {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
}

const defaultState = {
  globalPaused: false,
  approvalMode: null, // null = usa config.approvalMode
  nextApprovalId: 1,
  histories: {}, // { [jid]: [{ role: 'user'|'assistant', text: string, timestamp: number }] }
  pausedUntil: {}, // { [jid]: number }
  pendingApprovals: {}, // { [id]: { id, jid, contactName, incomingSummary, suggestedReply, createdAt, awaitingVoiceConfirm?: boolean } }
  scheduledMessages: [], // [{ id, jid, text, sendAt, createdAt }]
  knownContacts: {}, // { [jid]: { name, phone, firstSeen } }
};

let state = loadState();

function loadState() {
  ensureDataDir();
  if (!fs.existsSync(STATE_FILE)) {
    return structuredClone(defaultState);
  }
  try {
    const raw = fs.readFileSync(STATE_FILE, 'utf-8');
    const parsed = JSON.parse(raw);
    return { ...structuredClone(defaultState), ...parsed };
  } catch {
    return structuredClone(defaultState);
  }
}

export function saveState() {
  ensureDataDir();
  fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2), 'utf-8');
}

export function getApprovalMode(defaultMode) {
  return state.approvalMode === null ? defaultMode : state.approvalMode;
}

export function setApprovalMode(enabled) {
  state.approvalMode = Boolean(enabled);
  saveState();
}

export function isGlobalPaused() {
  return state.globalPaused;
}

export function setGlobalPaused(paused) {
  state.globalPaused = Boolean(paused);
  saveState();
}

export function pauseChat(jid, durationMs) {
  state.pausedUntil[jid] = durationMs === Infinity ? Number.MAX_SAFE_INTEGER : Date.now() + durationMs;
  saveState();
}

export function resumeChat(jid) {
  delete state.pausedUntil[jid];
  saveState();
}

export function isChatPaused(jid) {
  if (state.globalPaused) return true;
  const until = state.pausedUntil[jid];
  if (!until) return false;
  if (Date.now() > until) {
    delete state.pausedUntil[jid];
    saveState();
    return false;
  }
  return true;
}

export function getHistory(jid) {
  return state.histories[jid] || [];
}

export function appendHistory(jid, role, text, maxMessages = 20, timestamp = Date.now()) {
  if (!state.histories[jid]) {
    state.histories[jid] = [];
  }
  const already = state.histories[jid].some(
    (item) => item.role === role && item.text === text && Math.abs(item.timestamp - timestamp) < 5000
  );
  if (already) return;

  state.histories[jid].push({
    role,
    text,
    timestamp,
  });
  state.histories[jid].sort((a, b) => a.timestamp - b.timestamp);
  if (state.histories[jid].length > maxMessages) {
    state.histories[jid] = state.histories[jid].slice(-maxMessages);
  }
  saveState();
}

export function clearHistory(jid) {
  delete state.histories[jid];
  saveState();
}

export function createPendingApproval({ jid, contactName, incomingSummary, suggestedReply }) {
  const id = state.nextApprovalId++;
  const item = {
    id,
    jid,
    contactName,
    incomingSummary,
    suggestedReply,
    createdAt: Date.now(),
    awaitingVoiceConfirm: false,
  };
  state.pendingApprovals[String(id)] = item;
  saveState();
  return item;
}

export function getPendingApproval(id) {
  return state.pendingApprovals[String(id)] || null;
}

export function getLatestPendingApproval() {
  const items = Object.values(state.pendingApprovals);
  if (items.length === 0) return null;
  items.sort((a, b) => b.id - a.id);
  return items[0];
}

export function listPendingApprovals() {
  return Object.values(state.pendingApprovals).sort((a, b) => a.id - b.id);
}

export function updatePendingApproval(id, patch) {
  const existing = state.pendingApprovals[String(id)];
  if (!existing) return null;
  const updated = { ...existing, ...patch };
  state.pendingApprovals[String(id)] = updated;
  saveState();
  return updated;
}

export function removePendingApproval(id) {
  const existing = state.pendingApprovals[String(id)];
  delete state.pendingApprovals[String(id)];
  saveState();
  return existing || null;
}

export function addScheduledMessage({ jid, text, sendAt }) {
  const item = {
    id: Date.now(),
    jid,
    text,
    sendAt,
    createdAt: Date.now(),
  };
  state.scheduledMessages.push(item);
  saveState();
  return item;
}

export function popDueScheduledMessages() {
  const now = Date.now();
  const due = state.scheduledMessages.filter((item) => item.sendAt <= now);
  if (due.length > 0) {
    state.scheduledMessages = state.scheduledMessages.filter((item) => item.sendAt > now);
    saveState();
  }
  return due;
}

export function registerContact(jid, name, phone) {
  if (!jid) return;
  const existing = state.knownContacts[jid];
  if (existing) {
    if (name && (!existing.name || existing.name === 'Sem nome') && name !== existing.name) {
      existing.name = name;
      saveState();
    }
    return;
  }

  const firstSeen = new Date().toISOString();
  state.knownContacts[jid] = { name: name || 'Sem nome', phone, firstSeen };
  saveState();

  if (jid.endsWith('@g.us')) return;

  ensureDataDir();
  const needsHeader = !fs.existsSync(CONTACTS_CSV);
  const safeName = `"${String(name || 'Sem nome').replace(/"/g, '""')}"`;
  const row = `${firstSeen},${phone},${safeName},${jid}\n`;
  if (needsHeader) {
    fs.writeFileSync(CONTACTS_CSV, 'data_primeiro_contato,telefone,nome,jid\n' + row, 'utf-8');
  } else {
    fs.appendFileSync(CONTACTS_CSV, row, 'utf-8');
  }
}

export function upsertContacts(contacts) {
  if (!Array.isArray(contacts) || contacts.length === 0) return;
  let changed = false;
  for (const c of contacts) {
    const rawJid = c?.id;
    if (!rawJid || rawJid.endsWith('@g.us') || rawJid === 'status@broadcast') continue;
    const jid = rawJid.replace(/:\d+@/, '@');
    const name = (c.name || c.notify || c.verifiedName || '').trim();
    const phone = jid.split('@')[0].replace(/\D/g, '');
    const existing = state.knownContacts[jid];
    if (!existing) {
      state.knownContacts[jid] = {
        name: name || phone || 'Sem nome',
        phone,
        firstSeen: new Date().toISOString(),
      };
      changed = true;
    } else if (name && (existing.name === 'Sem nome' || existing.name === existing.phone || c.name)) {
      if (existing.name !== name) {
        existing.name = name;
        changed = true;
      }
    }
  }
  if (changed) saveState();
}

export function getAllContacts(limit = 300) {
  return Object.entries(state.knownContacts)
    .map(([jid, info]) => ({
      jid,
      name: info.name || 'Sem nome',
      phone: info.phone || jid.split('@')[0],
    }))
    .filter((c) => c.name && c.name !== 'Sem nome')
    .slice(0, limit);
}

export function upsertGroupChats(chats) {
  if (!Array.isArray(chats) || chats.length === 0) return;
  let changed = false;
  for (const ch of chats) {
    const rawJid = ch?.id;
    if (!rawJid || !rawJid.endsWith('@g.us')) continue;
    const jid = rawJid.replace(/:\d+@/, '@');
    const name = (ch.name || ch.subject || '').trim();
    if (!name) continue;
    const existing = state.knownContacts[jid];
    if (!existing || existing.name !== name) {
      state.knownContacts[jid] = {
        name: `Grupo: ${name}`,
        phone: jid.split('@')[0],
        firstSeen: existing?.firstSeen || new Date().toISOString(),
      };
      changed = true;
    }
  }
  if (changed) saveState();
}

export function importHistoryMessages(messages, maxMessages = 20) {
  if (!Array.isArray(messages) || messages.length === 0) return;
  let imported = 0;

  for (const m of messages) {
    const rawJid = m?.key?.remoteJid;
    if (!rawJid || rawJid === 'status@broadcast' || rawJid.endsWith('@newsletter')) {
      continue;
    }
    const jid = rawJid.replace(/:\d+@/, '@');
    let content = m.message;
    if (!content) continue;
    if (content.ephemeralMessage) content = content.ephemeralMessage.message;
    if (content.viewOnceMessage) content = content.viewOnceMessage.message;
    if (content.viewOnceMessageV2) content = content.viewOnceMessageV2.message;
    if (!content) continue;

    const rawText = (
      content.conversation ||
      content.extendedTextMessage?.text ||
      content.imageMessage?.caption ||
      content.videoMessage?.caption ||
      content.documentMessage?.caption ||
      (content.audioMessage ? '[Áudio recebido]' : '')
    ).trim();
    if (!rawText) continue;

    const isGroup = jid.endsWith('@g.us');
    const text = isGroup && !m.key.fromMe
      ? `[${m.pushName || (m.key.participant || jid).split('@')[0]}]: ${rawText}`
      : rawText;

    if (!state.histories[jid]) state.histories[jid] = [];
    const ts = Number(m.messageTimestamp || 0) * 1000 || Date.now();
    const role = m.key.fromMe ? 'assistant' : 'user';

    const already = state.histories[jid].some((item) => item.text === text && Math.abs(item.timestamp - ts) < 5000);
    if (!already) {
      state.histories[jid].push({ role, text, timestamp: ts });
      imported++;
    }
  }

  if (imported > 0) {
    for (const jid of Object.keys(state.histories)) {
      state.histories[jid].sort((a, b) => a.timestamp - b.timestamp);
      if (state.histories[jid].length > maxMessages) {
        state.histories[jid] = state.histories[jid].slice(-maxMessages);
      }
    }
    saveState();
  }
}

export function getStats() {
  return {
    globalPaused: state.globalPaused,
    activeChats: Object.keys(state.histories).length,
    pausedChats: Object.keys(state.pausedUntil).length,
    pendingApprovals: Object.keys(state.pendingApprovals).length,
    scheduledMessages: state.scheduledMessages.length,
    knownContacts: Object.keys(state.knownContacts).length,
  };
}

export function getRecentChatsSummaryInput(limitChats = 10) {
  const entries = Object.entries(state.histories)
    .map(([jid, msgs]) => ({
      jid,
      name: state.knownContacts[jid]?.name || jid.split('@')[0],
      lastTs: msgs[msgs.length - 1]?.timestamp || 0,
      msgs: msgs.slice(-6),
    }))
    .filter((c) => c.msgs.length > 0)
    .sort((a, b) => b.lastTs - a.lastTs)
    .slice(0, limitChats);

  return entries;
}
