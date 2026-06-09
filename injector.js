// injector.js — auto-injects Claude conversation context into ChatGPT / Gemini / Grok
(function () {
  'use strict';

  const EXPIRY_MS = 90 * 1000; // ignore handoffs older than 90s

  // Ordered selectors per platform — first visible match wins
  const PLATFORM_SELECTORS = {
    'chatgpt.com': [
      '#prompt-textarea',
      'div[contenteditable="true"][data-lexical-editor]',
      'div[contenteditable="true"]',
      'textarea',
    ],
    'chat.openai.com': [
      '#prompt-textarea',
      'div[contenteditable="true"][data-lexical-editor]',
      'div[contenteditable="true"]',
      'textarea',
    ],
    'gemini.google.com': [
      '.ql-editor[contenteditable="true"]',
      'rich-textarea .ql-editor',
      'div[contenteditable="true"]',
      'textarea',
    ],
    'grok.com': [
      'textarea',
      'div[contenteditable="true"]',
    ],
    'claude.ai': [
      'div.ProseMirror[contenteditable="true"]',
      '[data-testid="chat-input"] div[contenteditable="true"]',
      'div[contenteditable="true"]',
      'textarea',
    ],
  };

  function getSelectors() {
    const host = window.location.hostname;
    for (const [domain, sels] of Object.entries(PLATFORM_SELECTORS)) {
      if (host.includes(domain)) return sels;
    }
    return ['textarea', 'div[contenteditable="true"]'];
  }

  function isVisible(el) {
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && !el.disabled;
  }

  function findInput() {
    for (const sel of getSelectors()) {
      try {
        const el = document.querySelector(sel);
        if (el && isVisible(el)) return el;
      } catch (_) {}
    }
    return null;
  }

  function injectText(el, text) {
    el.focus();

    if (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') {
      // Bypass React's synthetic event system via the native setter
      const proto = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value');
      if (proto && proto.set) {
        proto.set.call(el, text);
      } else {
        el.value = text;
      }
      el.dispatchEvent(new Event('input',  { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    } else {
      // contenteditable (ChatGPT Lexical editor, Gemini Quill, Grok Draft.js)
      // Clear existing content first
      el.innerHTML = '';
      el.focus();

      // Try execCommand (works in most extension contexts)
      const inserted = document.execCommand('insertText', false, text);

      // Fallback: set textContent and fire InputEvent
      if (!inserted || !el.textContent.trim()) {
        el.textContent = text;
        el.dispatchEvent(new InputEvent('input', {
          bubbles: true,
          cancelable: true,
          inputType: 'insertText',
          data: text,
        }));
      }
    }
  }

  function showBanner() {
    // Avoid double banners
    if (document.getElementById('tm-inject-banner')) return;

    const banner = document.createElement('div');
    banner.id = 'tm-inject-banner';
    banner.style.cssText = [
      'position:fixed', 'top:16px', 'right:16px', 'z-index:2147483647',
      'background:#151820', 'border:1px solid rgba(124,106,247,0.55)',
      'border-radius:12px', 'padding:12px 18px',
      'font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif',
      'font-size:13px', 'font-weight:600', 'color:#e2e8f0',
      'box-shadow:0 8px 32px rgba(0,0,0,0.5)',
      'display:flex', 'align-items:center', 'gap:10px',
      'max-width:340px', 'line-height:1.4',
      'transition:opacity 0.5s ease',
    ].join(';');

    banner.innerHTML =
      '<span style="font-size:18px;flex-shrink:0">⚡</span>' +
      '<span>Conversation context loaded — review the prompt below and hit Send</span>';

    document.body.appendChild(banner);
    setTimeout(() => { banner.style.opacity = '0'; }, 5000);
    setTimeout(() => { try { banner.remove(); } catch (_) {} }, 5600);
  }

  function tryInject(text, attemptsLeft) {
    const input = findInput();
    if (input) {
      injectText(input, text);
      showBanner();
      return;
    }
    if (attemptsLeft > 0) {
      setTimeout(() => tryInject(text, attemptsLeft - 1), 400);
    }
  }

  // ── Entry point ──────────────────────────────────────────────────────────────
  chrome.storage.local.get(['pendingHandoff'], (result) => {
    const handoff = result.pendingHandoff;
    if (!handoff || !handoff.text) return;

    // Discard stale entries
    if (Date.now() - (handoff.timestamp || 0) > EXPIRY_MS) {
      chrome.storage.local.remove('pendingHandoff');
      return;
    }

    // Confirm we're on the intended platform
    const host = window.location.hostname;
    const targetHosts = {
      chatgpt: host.includes('chatgpt.com') ? 'chatgpt.com' : 'chat.openai.com',
      gemini:  'gemini.google.com',
      grok:    'grok.com',
      claude:  'claude.ai',
    };
    if (handoff.target && !host.includes(targetHosts[handoff.target] || '')) return;

    // Clear immediately so a manual refresh doesn't re-inject
    chrome.storage.local.remove('pendingHandoff');

    // Wait for SPA to render the input, then inject (up to ~8 seconds of retries)
    setTimeout(() => tryInject(handoff.text, 20), 800);
  });
})();
