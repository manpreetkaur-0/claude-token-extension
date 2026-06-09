// Claude Token Meter — content.js
(function () {
  'use strict';

  const CHARS_PER_TOKEN = 4;
const BASE_MESSAGES    = { opus: 45, sonnet: 225, haiku: 1125 };
  const SESSION_MS = 5 * 60 * 60 * 1000;

  // ── Conversation store (populated from API, not DOM) ─────────────────────
  // Each entry: { role: 'human'|'assistant', text: string }
  let conversationStore = [];

  let state = {
    tokenCount: 0,
    model: 'sonnet',
    sessionStart: null,
    sessionUsedPct: 0,
    messagesLeft: null,
    hasAPIUsage: false,   // true when Claude's API has provided real usage data
    projectCap: null,
    projectTokensUsed: 0,
    projectName: null,
  };

  // ── Helpers ───────────────────────────────────────────────────────────────
  function estimateTokens(text) {
    return Math.ceil((text || '').length / CHARS_PER_TOKEN);
  }

  function detectModel() {
    const el = document.querySelector(
      '[data-testid="model-selector-dropdown"] span, button[aria-label*="model"] span'
    );
    if (el) {
      const t = el.textContent.toLowerCase();
      if (t.includes('opus'))  return 'opus';
      if (t.includes('haiku')) return 'haiku';
    }
    // Also check bottom bar text (visible in your screenshot: "Sonnet 4.6")
    const bars = document.querySelectorAll('[class*="bottom"] span, [class*="footer"] span, [class*="toolbar"] span');
    for (const b of bars) {
      const t = b.textContent.toLowerCase();
      if (t.includes('opus'))  return 'opus';
      if (t.includes('haiku')) return 'haiku';
      if (t.includes('sonnet')) return 'sonnet';
    }
    return 'sonnet';
  }

  function detectProjectName() {
    // data-testid (official)
    const byId = document.querySelector('[data-testid="project-name"], [data-testid="project-title"]');
    if (byId) return byId.textContent.trim();

    // Breadcrumb project link — Claude renders "ProjectName / ConvoTitle" in the header
    // and the project name is an <a href="/project/...">
    const projectLinks = document.querySelectorAll('a[href*="/project/"]');
    for (const link of projectLinks) {
      const text = link.textContent.trim();
      if (text.length > 0 && text.length < 60) return text;
    }

    // Fallback class-based selectors
    const fallback = document.querySelector('[class*="project"] h1, header nav a:first-of-type');
    if (fallback) {
      const text = fallback.textContent.trim();
      if (text.length > 0 && text.length < 60) return text;
    }

    return null;
  }

  function computeMessagesLeft(usedPct, model) {
    const base = BASE_MESSAGES[model] || BASE_MESSAGES.sonnet;
    return Math.max(0, Math.round(base * (1 - usedPct / 100)));
  }

  function getResetMinutes() {
    if (!state.sessionStart) return null;
    const remaining = SESSION_MS - (Date.now() - state.sessionStart);
    if (remaining <= 0) return 0;
    return Math.ceil(remaining / 60000);
  }

  // ── Receive network events from page-world.js (main world) ──────────────
  // page-world.js runs in the MAIN world and intercepts fetch/XHR/EventSource,
  // then dispatches CustomEvents on window that this isolated-world script receives.
  window.addEventListener('__tm', (e) => {
    const d = e.detail;
    if (!d) return;

    if (d.type === 'message') {
      const t = d.text;
      conversationStore.push({ role: d.role, text: t });
      chrome.runtime.sendMessage({ type: 'SAVE_MESSAGE', role: d.role, text: t }).catch(() => {});
    }

    if (d.type === 'model') {
      const m = d.model;
      state.model = m.includes('opus') ? 'opus' : m.includes('haiku') ? 'haiku' : 'sonnet';
    }

    if (d.type === 'usage') {
      if (d.sessionUsedPct !== undefined) { state.sessionUsedPct = d.sessionUsedPct; state.hasAPIUsage = true; }
      if (d.messagesLeft   !== undefined) { state.messagesLeft   = d.messagesLeft;   state.hasAPIUsage = true; }
    }

    if (d.type === 'sessionStart') {
      if (!state.sessionStart) state.sessionStart = Date.now();
    }

    if (d.type === 'sessionResetAt') {
      state.sessionStart = new Date(d.resetAt).getTime() - SESSION_MS;
    }

    if (d.type === 'streamEnd') {
      publishState();
    }

    if (d.type === 'fetchHistoryConversation') {
      chrome.runtime.sendMessage({
        type: 'SAVE_HISTORICAL_CONVERSATION',
        conversationId:   d.conversationId,
        conversationName: d.conversationName,
        createdAt:        d.createdAt,
        messages:         d.messages,
      }).catch(() => {});
    }

    if (d.type === 'fetchHistoryProgress' || d.type === 'fetchHistoryDone' || d.type === 'fetchHistoryError') {
      chrome.runtime.sendMessage({ type: 'FETCH_HISTORY_STATUS', detail: d }).catch(() => {});
    }
  });

  // ── Token count from store ────────────────────────────────────────────────
  function recountTokens() {
    return conversationStore.reduce((sum, t) => sum + estimateTokens(t.text), 0);
  }

  // ── Build conversation string for handoff ────────────────────────────────
  function buildConversationText() {
    // Try to seed from DOM if store is still empty (existing conversation loaded)
    if (conversationStore.length === 0) seedFromDOM();

    if (conversationStore.length === 0) {
      return domScrapeConversation(); // absolute last resort
    }
    return conversationStore
      .map(t => (t.role === 'human' ? 'Human' : 'Assistant') + ': ' + t.text)
      .join('\n\n---\n\n');
  }

  // ── DOM scrape fallback ───────────────────────────────────────────────────
  function domScrapeConversation() {
    const turns = [];

    // Claude.ai (as of 2025) renders each turn in a div with these patterns:
    // Human turns: element containing the user's text, often inside a div with
    //   data-testid containing "human" or inside a fieldset/form-like structure
    // Assistant turns: inside prose/markdown containers

    // Pattern A — data-testid on the turn wrapper
    const allTestIds = document.querySelectorAll('[data-testid]');
    const humanNodes = [], aiNodes = [];
    allTestIds.forEach(el => {
      const id = (el.getAttribute('data-testid') || '').toLowerCase();
      if (id.includes('human') || id.includes('user-turn') || id.includes('usermessage')) {
        humanNodes.push(el);
      } else if (id.includes('assistant') || id.includes('ai-turn') || id.includes('aimessage') || id.includes('claude')) {
        aiNodes.push(el);
      }
    });

    if (humanNodes.length > 0 || aiNodes.length > 0) {
      // Merge and sort by DOM position
      const all = [
        ...humanNodes.map(el => ({ el, role: 'Human' })),
        ...aiNodes.map(el => ({ el, role: 'Assistant' }))
      ].sort((a, b) => {
        const pos = a.el.compareDocumentPosition(b.el);
        return pos & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1;
      });
      all.forEach(({ el, role }) => {
        const text = el.innerText.trim();
        if (text.length > 5) turns.push(role + ': ' + text);
      });
      if (turns.length > 0) return turns.join('\n\n---\n\n');
    }

    // Pattern B — look for the chat scroll container and grab direct children
    // Claude wraps messages in a scrollable div; each child = one turn
    const scrollDivs = [...document.querySelectorAll('div')]
      .filter(d => {
        const style = window.getComputedStyle(d);
        return (style.overflowY === 'auto' || style.overflowY === 'scroll') &&
               d.children.length >= 2;
      })
      .sort((a, b) => b.children.length - a.children.length);

    for (const container of scrollDivs.slice(0, 3)) {
      const children = [...container.children].filter(c =>
        (c.innerText?.trim() || '').length > 20
      );
      if (children.length >= 2) {
        children.forEach((el, i) => {
          const label = i % 2 === 0 ? 'Human' : 'Assistant';
          turns.push(label + ': ' + el.innerText.trim());
        });
        if (turns.join('').length > 50) return turns.join('\n\n---\n\n');
      }
    }

    // Pattern C — prose containers (Claude responses are in markdown/prose divs)
    const proseEls = document.querySelectorAll(
      '[class*="prose"], [class*="markdown"], [class*="ProseMirror"]'
    );
    if (proseEls.length > 0) {
      [...proseEls].forEach((el, i) => {
        const text = el.innerText.trim();
        if (text.length > 20) {
          const label = i % 2 === 0 ? 'Assistant' : 'Human';
          turns.push(label + ': ' + text);
        }
      });
      if (turns.length > 0) return turns.join('\n\n---\n\n');
    }

    // Pattern D — grab all <p> tags from main content
    const main = document.querySelector('main') || document.body;
    const paras = [...main.querySelectorAll('p')]
      .map(p => p.innerText.trim())
      .filter(t => t.length > 30);
    if (paras.length > 2) return paras.join('\n\n');

    return '';
  }

  // ── Seed conversationStore from existing DOM on page load ─────────────────
  function seedFromDOM() {
    if (conversationStore.length > 0) return; // Already have API data
    const text = domScrapeConversation();
    if (!text || text.length < 30) return;

    // Parse the scraped text back into store entries
    const blocks = text.split(/\n\n---\n\n|\n\n/);
    for (const block of blocks) {
      if (block.startsWith('Human: ')) {
        conversationStore.push({ role: 'human', text: block.slice(7).trim() });
      } else if (block.startsWith('Assistant: ')) {
        conversationStore.push({ role: 'assistant', text: block.slice(11).trim() });
      }
    }
  }

  // ── Publish state ─────────────────────────────────────────────────────────
  function publishState() {
    state.model       = detectModel();
    state.projectName = detectProjectName();
    state.tokenCount  = recountTokens();

    // When Claude's API hasn't provided real usage data, estimate from conversation
    if (!state.hasAPIUsage) {
      const base    = BASE_MESSAGES[state.model] || BASE_MESSAGES.sonnet;
      const msgUsed = conversationStore.filter(m => m.role === 'assistant').length;
      state.sessionUsedPct = Math.min(100, Math.round((msgUsed / base) * 100));
      state.messagesLeft   = Math.max(0, base - msgUsed);
    } else if (state.messagesLeft === null) {
      state.messagesLeft = computeMessagesLeft(state.sessionUsedPct, state.model);
    }

    const payload = {
      tokenCount:       state.tokenCount,
      model:            state.model,
      sessionUsedPct:   state.sessionUsedPct,
      messagesLeft:     state.messagesLeft,
      resetMinutes:     getResetMinutes(),
      projectName:      state.projectName,
      projectCap:       state.projectCap,
      projectTokensUsed: state.projectTokensUsed,
      conversationText: buildConversationText(),
      storeSize:        conversationStore.length,
    };

    chrome.runtime.sendMessage({ type: 'STATE_UPDATE', payload });
    chrome.runtime.sendMessage({
      type:  'UPDATE_BADGE',
      text:  state.messagesLeft !== null ? String(state.messagesLeft) : '?',
      pct:   state.sessionUsedPct,
    });
  }

  // ── Messages from popup ───────────────────────────────────────────────────
  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg.type === 'GET_STATE') { publishState(); sendResponse({ ok: true }); }
    if (msg.type === 'SET_PROJECT_CAP') {
      state.projectCap = msg.cap;
      chrome.storage.local.set({ projectCap: msg.cap });
      publishState();
    }
    if (msg.type === 'FETCH_ALL_HISTORY') {
      window.dispatchEvent(new CustomEvent('__tm_cmd', { detail: { cmd: 'fetchAllHistory' } }));
      sendResponse({ ok: true });
    }
    if (msg.type === 'RESET_SESSION') {
      state.sessionStart    = Date.now();
      state.sessionUsedPct  = 0;
      state.messagesLeft    = null;
      state.hasAPIUsage     = false;
      conversationStore     = [];
      chrome.runtime.sendMessage({ type: 'NEW_SESSION' }).catch(() => {});
      publishState();
    }
    return true;
  });

  // ── Load saved cap & observe DOM ──────────────────────────────────────────
  chrome.storage.local.get(['projectCap'], (r) => { if (r.projectCap) state.projectCap = r.projectCap; });

  let debounce = null;
  function setupObserver() {
    new MutationObserver(() => {
      clearTimeout(debounce);
      debounce = setTimeout(publishState, 600);
    }).observe(document.body, { childList: true, subtree: true, characterData: true });

    setTimeout(() => { seedFromDOM(); publishState(); }, 1500);
    setTimeout(() => { seedFromDOM(); publishState(); }, 3500);
  }

  // document_start: document.body may not exist yet — wait for DOM
  if (document.body) {
    setupObserver();
  } else {
    document.addEventListener('DOMContentLoaded', setupObserver);
  }
})();
