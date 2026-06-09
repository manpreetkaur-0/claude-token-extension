// background.js — service worker for Claude Token Meter

let latestState = {};

// ── Optional PostgreSQL backend sync ─────────────────────────────────────────
// The backend is purely additive — IndexedDB remains the primary store.
// If the server isn't running, everything works exactly as before.

const BACKEND_URL   = 'http://localhost:3001';
let backendOnline   = false;   // flips true when health check succeeds
let backendChecking = false;

async function checkBackendHealth() {
  if (backendChecking) return;
  backendChecking = true;
  try {
    const res = await fetch(`${BACKEND_URL}/api/health`, {
      signal: AbortSignal.timeout(1500),
    });
    const data = await res.json();
    backendOnline = data.ok === true;
  } catch (_) {
    backendOnline = false;
  } finally {
    backendChecking = false;
  }
}

async function backendSyncMessage(sessionId, platform, role, text) {
  if (!backendOnline) return;
  try {
    await fetch(`${BACKEND_URL}/api/messages`, {
      method:  'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId, platform: platform || 'claude', role, text, timestamp: Date.now() }),
      signal: AbortSignal.timeout(3000),
    });
  } catch (_) {
    backendOnline = false; // server went away — stop trying until next health check
  }
}

async function backendSyncConversation(conv) {
  if (!backendOnline) return;
  try {
    await fetch(`${BACKEND_URL}/api/conversations`, {
      method:  'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        conversationId:   conv.conversationId,
        platform:         'claude',
        conversationName: conv.conversationName,
        createdAt:        conv.createdAt,
        messages:         conv.messages,
      }),
      signal: AbortSignal.timeout(15000),
    });
  } catch (_) {
    backendOnline = false;
  }
}

// Check health on startup and every 30 seconds
checkBackendHealth();
setInterval(checkBackendHealth, 30_000);

// ── IndexedDB Chat History ────────────────────────────────────────────────────
const DB_NAME    = 'TokenMeterHistory';
const DB_VERSION = 2;

function openDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = (e) => {
      const db = e.target.result;
      if (!db.objectStoreNames.contains('sessions')) {
        const store = db.createObjectStore('sessions', { keyPath: 'id' });
        store.createIndex('tabId',     'tabId',     { unique: false });
        store.createIndex('startTime', 'startTime', { unique: false });
      }
      if (!db.objectStoreNames.contains('historical')) {
        const h = db.createObjectStore('historical', { keyPath: 'conversationId' });
        h.createIndex('createdAt', 'createdAt', { unique: false });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror   = () => reject(req.error);
  });
}

async function dbSaveHistorical(conv) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx  = db.transaction('historical', 'readwrite');
    const req = tx.objectStore('historical').put(conv);
    req.onsuccess = () => resolve();
    req.onerror   = () => reject(req.error);
  });
}

async function dbGetAllHistorical() {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const req = db.transaction('historical', 'readonly').objectStore('historical').getAll();
    req.onsuccess = () => resolve(req.result || []);
    req.onerror   = () => reject(req.error);
  });
}

async function dbGet(id) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const req = db.transaction('sessions').objectStore('sessions').get(id);
    req.onsuccess = () => resolve(req.result || null);
    req.onerror   = () => reject(req.error);
  });
}

async function dbPut(session) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx  = db.transaction('sessions', 'readwrite');
    const req = tx.objectStore('sessions').put(session);
    req.onsuccess = () => resolve();
    req.onerror   = () => reject(req.error);
  });
}

async function dbGetByTabId(tabId) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx    = db.transaction('sessions', 'readonly');
    const index = tx.objectStore('sessions').index('tabId');
    const req   = index.getAll(IDBKeyRange.only(tabId));
    req.onsuccess = () => resolve(req.result || []);
    req.onerror   = () => reject(req.error);
  });
}

// In-memory tab→session map (rebuilt from DB after service worker restart)
const tabSessions = {};

async function getOrCreateSessionId(tabId) {
  // Return cached session if still in DB
  if (tabSessions[tabId]) {
    const existing = await dbGet(tabSessions[tabId]);
    if (existing) return tabSessions[tabId];
  }

  // After SW restart: resume the most recent session for this tab from DB
  const sessions = await dbGetByTabId(tabId);
  if (sessions.length > 0) {
    sessions.sort((a, b) => b.startTime - a.startTime);
    tabSessions[tabId] = sessions[0].id;
    return sessions[0].id;
  }

  // Create brand-new session
  const sid = `s_${tabId}_${Date.now()}`;
  await dbPut({
    id: sid, tabId,
    platform:    'claude',
    startTime:   Date.now(),
    lastUpdated: Date.now(),
    messages:    [],
  });
  tabSessions[tabId] = sid;
  return sid;
}

async function appendMessageToDB(tabId, role, text) {
  try {
    const sid     = await getOrCreateSessionId(tabId);
    const session = await dbGet(sid);
    if (!session) return;
    session.messages.push({ role, text, timestamp: Date.now() });
    session.lastUpdated = Date.now();
    await dbPut(session);
    // Fire-and-forget sync to PostgreSQL backend (no-op when server is offline)
    backendSyncMessage(sid, session.platform || 'claude', role, text);
  } catch (e) {
    console.warn('[TokenMeter] DB write error:', e);
  }
}

// Build handoff text from DB depending on scope
async function buildHistoryText(tabId, scope) {
  try {
    if (scope === 'full') {
      const sid     = await getOrCreateSessionId(tabId);
      const session = await dbGet(sid);
      if (!session || !session.messages.length) return null;
      return session.messages
        .map(m => (m.role === 'human' ? 'Human' : 'Assistant') + ': ' + m.text)
        .join('\n\n---\n\n');
    }

    if (scope === 'all') {
      const sessions = await dbGetByTabId(tabId);
      if (!sessions.length) return null;
      sessions.sort((a, b) => a.startTime - b.startTime);
      const parts = sessions.map(s => {
        const date = new Date(s.startTime).toLocaleString();
        const body = s.messages
          .map(m => (m.role === 'human' ? 'Human' : 'Assistant') + ': ' + m.text)
          .join('\n\n---\n\n');
        return `[Session: ${date}]\n\n${body}`;
      });
      return parts.join('\n\n═══════════════\n\n');
    }

    if (scope === 'allConversations') {
      const convs = await dbGetAllHistorical();
      if (!convs.length) return null;
      convs.sort((a, b) => (a.createdAt || '') < (b.createdAt || '') ? -1 : 1);
      const parts = convs.map(c => {
        const date = c.createdAt ? new Date(c.createdAt).toLocaleString() : 'Unknown date';
        const body = c.messages
          .map(m => (m.role === 'human' ? 'Human' : 'Assistant') + ': ' + m.text)
          .join('\n\n---\n\n');
        return `[${c.conversationName} — ${date}]\n\n${body}`;
      });
      return parts.join('\n\n═══════════════\n\n');
    }
  } catch (e) {
    console.warn('[TokenMeter] DB read error:', e);
  }
  return null;
}

// ── Message handler ───────────────────────────────────────────────────────────
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  const tabId = sender.tab?.id;

  if (msg.type === 'STATE_UPDATE') {
    latestState = msg.payload;
    chrome.runtime.sendMessage({ type: 'STATE_UPDATE', payload: msg.payload }).catch(() => {});
  }

  if (msg.type === 'UPDATE_BADGE') {
    if (!tabId) return;
    const pct   = msg.pct || 0;
    const color = pct >= 80 ? '#ef4444' : pct >= 60 ? '#f59e0b' : '#22c55e';
    chrome.action.setBadgeText({ text: msg.text, tabId });
    chrome.action.setBadgeBackgroundColor({ color, tabId });
  }

  if (msg.type === 'GET_LATEST_STATE') {
    sendResponse(latestState);
    return true;
  }

  if (msg.type === 'GET_BACKEND_STATUS') {
    // Re-check then reply so the popup always gets a fresh reading
    checkBackendHealth().then(() => {
      sendResponse({ online: backendOnline, url: BACKEND_URL });
    });
    return true;
  }

  // Save a message to DB (sent by content.js after each captured message)
  if (msg.type === 'SAVE_MESSAGE') {
    if (tabId) appendMessageToDB(tabId, msg.role, msg.text);
  }

  // Start a fresh session for this tab (sent by content.js on Reset)
  if (msg.type === 'NEW_SESSION') {
    if (tabId) delete tabSessions[tabId];
  }

  // Save a fully-fetched historical conversation
  if (msg.type === 'SAVE_HISTORICAL_CONVERSATION') {
    const conv = {
      conversationId:   msg.conversationId,
      conversationName: msg.conversationName,
      createdAt:        msg.createdAt,
      messages:         msg.messages,
    };
    dbSaveHistorical(conv).catch(e => console.warn('[TokenMeter] historical DB write error:', e));
    backendSyncConversation(conv);
  }

  // Forward fetch progress to popup (if open)
  if (msg.type === 'FETCH_HISTORY_STATUS') {
    chrome.runtime.sendMessage({ type: 'FETCH_HISTORY_STATUS', detail: msg.detail }).catch(() => {});
  }

  if (msg.type === 'HANDOFF') {
    const { target, text, scope, tabId: msgTabId, sourcePlatform } = msg;
    const urls = {
      chatgpt: 'https://chat.openai.com/',
      gemini:  'https://gemini.google.com/app',
      grok:    'https://grok.com/',
      claude:  'https://claude.ai/new',
    };
    const url = urls[target];
    if (!url) return;

    const platformNames = {
      claude:  'Claude',
      chatgpt: 'ChatGPT',
      gemini:  'Gemini',
      grok:    'Grok',
    };
    const srcName = platformNames[sourcePlatform] || 'Claude';

    const resolvedTabId = msgTabId || tabId;

    const doHandoff = (finalText) => {
      const payload = finalText && finalText.trim().length > 20
        ? `Here is my conversation from ${srcName}. Please continue from where it left off:\n\n` + finalText
        : null;
      if (payload) {
        chrome.storage.local.set({
          pendingHandoff: { target, text: payload, timestamp: Date.now() }
        }, () => chrome.tabs.create({ url }));
      } else {
        chrome.tabs.create({ url });
      }
    };

    if ((scope === 'full' || scope === 'all' || scope === 'allConversations') && resolvedTabId) {
      buildHistoryText(resolvedTabId, scope).then(historyText => {
        doHandoff(historyText || text);
      });
    } else {
      doHandoff(text);
    }

    return true;
  }

  return true;
});
