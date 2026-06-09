// platform-content.js — scrapes conversations on ChatGPT / Gemini / Grok for cross-LLM handoff

(function () {
  'use strict';

  // ── Per-platform scrapers ─────────────────────────────────────────────────

  function chatGPTScraper() {
    const msgs = [];
    document.querySelectorAll('[data-message-author-role]').forEach(el => {
      const role = el.getAttribute('data-message-author-role');
      if (role !== 'user' && role !== 'assistant') return;
      const text = el.innerText?.trim();
      if (text && text.length > 2) {
        msgs.push({ role: role === 'user' ? 'human' : 'assistant', text });
      }
    });
    return msgs;
  }

  const SCRAPERS = {
    'chatgpt.com': chatGPTScraper,
    'chat.openai.com': function () {
      const msgs = [];
      // ChatGPT marks every message bubble with data-message-author-role
      document.querySelectorAll('[data-message-author-role]').forEach(el => {
        const role = el.getAttribute('data-message-author-role');
        if (role !== 'user' && role !== 'assistant') return;
        const text = el.innerText?.trim();
        if (text && text.length > 2) {
          msgs.push({ role: role === 'user' ? 'human' : 'assistant', text });
        }
      });
      return msgs;
    },

    'gemini.google.com': function () {
      const msgs = [];

      // Primary: named selectors Google uses
      const userEls = [...document.querySelectorAll(
        '.user-query-text, .query-text, [class*="user-query"], .user-query'
      )];
      const aiEls = [...document.querySelectorAll(
        '.model-response-text, .response-text, [class*="model-response"], .model-response'
      )];

      if (userEls.length || aiEls.length) {
        const combined = [
          ...userEls.map(el => ({ el, role: 'human' })),
          ...aiEls.map(el => ({ el, role: 'assistant' })),
        ].sort((a, b) =>
          a.el.compareDocumentPosition(b.el) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1
        );
        combined.forEach(({ el, role }) => {
          const text = el.innerText?.trim();
          if (text && text.length > 5) msgs.push({ role, text });
        });
        if (msgs.length) return msgs;
      }

      // Fallback: conversation-turn containers (alternating human/assistant)
      const turns = document.querySelectorAll('.conversation-turn, [class*="conversation-turn"]');
      turns.forEach((turn, i) => {
        const text = turn.innerText?.trim();
        if (text && text.length > 5) {
          msgs.push({ role: i % 2 === 0 ? 'human' : 'assistant', text });
        }
      });
      return msgs;
    },

    'grok.com': function () {
      const msgs = [];

      // Primary: role-bearing class names
      const allMsgEls = [...document.querySelectorAll('[class*="message"], [class*="Message"]')];
      const userEls = allMsgEls.filter(el =>
        /user|User/.test(el.className) || el.getAttribute('data-role') === 'user'
      );
      const aiEls = allMsgEls.filter(el =>
        /assistant|Assistant|bot|Bot|grok|Grok/.test(el.className) ||
        el.getAttribute('data-role') === 'assistant'
      );

      if (userEls.length || aiEls.length) {
        const combined = [
          ...userEls.map(el => ({ el, role: 'human' })),
          ...aiEls.map(el => ({ el, role: 'assistant' })),
        ].sort((a, b) =>
          a.el.compareDocumentPosition(b.el) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1
        );
        combined.forEach(({ el, role }) => {
          const text = el.innerText?.trim();
          if (text && text.length > 5) msgs.push({ role, text });
        });
        if (msgs.length) return msgs;
      }

      // Fallback: alternating paragraphs in the main chat container
      const container =
        document.querySelector('main, [role="main"], [class*="chat-container"], [class*="chatContainer"]') ||
        document.body;
      const blocks = [...container.querySelectorAll('p, div')]
        .filter(el => {
          const t = el.innerText?.trim();
          return t && t.length > 20 && el.children.length < 5;
        })
        .slice(0, 40);
      blocks.forEach((el, i) => {
        msgs.push({ role: i % 2 === 0 ? 'human' : 'assistant', text: el.innerText.trim() });
      });
      return msgs;
    },
  };

  // ── Helpers ───────────────────────────────────────────────────────────────

  const PLATFORM_NAMES = {
    'chatgpt.com':       'ChatGPT',
    'chat.openai.com':   'ChatGPT',
    'gemini.google.com': 'Gemini',
    'grok.com':          'Grok',
  };

  function getPlatformName() {
    const host = window.location.hostname;
    for (const [domain, name] of Object.entries(PLATFORM_NAMES)) {
      if (host.includes(domain)) return name;
    }
    return 'Unknown';
  }

  function getScraper() {
    const host = window.location.hostname;
    for (const [domain, fn] of Object.entries(SCRAPERS)) {
      if (host.includes(domain)) return fn;
    }
    return null;
  }

  function buildText(msgs) {
    return msgs
      .map(m => (m.role === 'human' ? 'Human' : 'Assistant') + ': ' + m.text)
      .join('\n\n---\n\n');
  }

  // ── Message listener (popup asks for state) ───────────────────────────────

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg.type === 'GET_PLATFORM_STATE') {
      const scraper = getScraper();
      let messages = [];
      if (scraper) {
        try { messages = scraper(); } catch (e) {
          console.warn('[TokenMeter] scrape error:', e);
        }
      }
      sendResponse({
        ok:               !!scraper,
        platform:         getPlatformName(),
        conversationText: buildText(messages),
        messageCount:     messages.length,
      });
    }
    return true;
  });
})();
