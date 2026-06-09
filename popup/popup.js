// popup.js

(function () {
  'use strict';

  let conversationText = '';
  let currentTokens = 0;
  let currentTabId  = null;

  // ── Helpers ────────────────────────────────────────────────────────────────
  function fmtNumber(n) {
    if (n == null) return '—';
    if (n >= 1000) return (n / 1000).toFixed(1) + 'k';
    return String(n);
  }

  function fmtMinutes(mins) {
    if (mins == null) return '—';
    if (mins === 0) return 'Now';
    if (mins < 60) return mins + 'm';
    const h = Math.floor(mins / 60);
    const m = mins % 60;
    return m > 0 ? `${h}h ${m}m` : `${h}h`;
  }

  function pctClass(pct) {
    if (pct >= 80) return ['fill-red', 'num-red'];
    if (pct >= 60) return ['fill-amber', 'num-amber'];
    return ['fill-green', 'num-green'];
  }

  // ── Render ─────────────────────────────────────────────────────────────────
  function render(state) {
    if (!state) return;

    conversationText = state.conversationText || '';
    currentTokens    = state.tokenCount || 0;

    const pct = Math.min(state.sessionUsedPct || 0, 100);
    const [barClass, numClass] = pctClass(pct);

    // Model pill
    document.getElementById('modelPill').textContent = state.model || 'sonnet';

    // Session usage bar
    document.getElementById('usagePct').textContent = pct + '%';
    const bar = document.getElementById('usageBar');
    bar.style.width = pct + '%';
    bar.className = 'progress-fill ' + barClass;

    // Stats
    document.getElementById('tokenCount').textContent = fmtNumber(state.tokenCount);
    document.getElementById('msgsLeft').textContent   = fmtNumber(state.messagesLeft);
    document.getElementById('resetTime').textContent  = fmtMinutes(state.resetMinutes);

    // Messages left colour
    const msgsEl = document.getElementById('msgsLeft');
    msgsEl.className = 'stat-num ' + numClass;

    // Project name
    const projEl = document.getElementById('projectName');
    if (state.projectName) {
      projEl.innerHTML = 'Project: <span>' + state.projectName + '</span>';
    } else {
      projEl.textContent = 'No project detected';
    }

    // Cap input pre-fill
    if (state.projectCap) {
      document.getElementById('capInput').value = state.projectCap;
    }

    // Cap warning
    renderCapWarning(state.tokenCount, state.projectCap);
  }

  function renderCapWarning(tokens, cap) {
    const el = document.getElementById('capWarning');
    if (!cap || !tokens) { el.classList.remove('show', 'danger'); return; }
    const pct = Math.round((tokens / cap) * 100);
    if (pct >= 100) {
      el.textContent = `🚨 Cap reached! ${fmtNumber(tokens)} / ${fmtNumber(cap)} tokens used (${pct}%)`;
      el.classList.add('show', 'danger');
    } else if (pct >= 80) {
      el.textContent = `⚠️ Approaching cap: ${fmtNumber(tokens)} / ${fmtNumber(cap)} tokens (${pct}%)`;
      el.classList.add('show');
      el.classList.remove('danger');
    } else {
      el.classList.remove('show', 'danger');
    }
  }

  // ── Load state ─────────────────────────────────────────────────────────────
  function loadState() {
    // First try background cache
    chrome.runtime.sendMessage({ type: 'GET_LATEST_STATE' }, (state) => {
      if (state && state.tokenCount != null) {
        render(state);
      }
    });

    // Also ask content script directly
    chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
      const tab = tabs[0];
      if (!tab || !tab.url?.includes('claude.ai')) return;
      chrome.tabs.sendMessage(tab.id, { type: 'GET_STATE' }, () => {});
    });
  }

  // Listen for updates pushed from background
  chrome.runtime.onMessage.addListener((msg) => {
    if (msg.type === 'STATE_UPDATE') render(msg.payload);
  });

  // ── Buttons ────────────────────────────────────────────────────────────────
  document.getElementById('setCapBtn').addEventListener('click', () => {
    const val = parseInt(document.getElementById('capInput').value);
    if (!val || val < 100) return;
    chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
      if (!tabs[0]) return;
      chrome.tabs.sendMessage(tabs[0].id, { type: 'SET_PROJECT_CAP', cap: val });
    });
    renderCapWarning(currentTokens, val);
  });

  document.getElementById('clearCapBtn').addEventListener('click', () => {
    document.getElementById('capInput').value = '';
    document.getElementById('capWarning').classList.remove('show', 'danger');
    chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
      if (!tabs[0]) return;
      chrome.tabs.sendMessage(tabs[0].id, { type: 'SET_PROJECT_CAP', cap: null });
    });
    chrome.storage.local.remove('projectCap');
  });

  document.getElementById('resetBtn').addEventListener('click', () => {
    chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
      if (!tabs[0]) return;
      chrome.tabs.sendMessage(tabs[0].id, { type: 'RESET_SESSION' });
    });
  });

  // Handoff buttons
  document.querySelectorAll('.handoff-btn').forEach(btn => {
    btn.addEventListener('click', async () => {
      const target = btn.dataset.target;
      const scope  = document.getElementById('handoffScope').value;

      // For 'last10', trim in-memory text to last 10 messages (no DB needed)
      let baseText = conversationText || '';
      if (scope === 'last10' && baseText.trim().length > 0) {
        const parts = baseText.split('\n\n---\n\n');
        baseText = parts.slice(-10).join('\n\n---\n\n');
      }

      if (!baseText.trim() && scope === 'current') {
        showHandoffMsg('⚠️ No conversation captured yet. Send at least one message first.', 'warn');
        return;
      }

      // Copy in-memory text as clipboard fallback (in case auto-inject fails)
      const clipText = baseText.trim().length > 20
        ? 'Here is my conversation with Claude. Please continue from where it left off:\n\n' + baseText
        : '';
      if (clipText) {
        try { await navigator.clipboard.writeText(clipText); } catch (_) {}
      }

      showHandoffMsg('⚡ Opening ' + target + '… context will be auto-injected.', 'ok');

      setTimeout(() => {
        // background.js will fetch from DB for 'full' and 'all' scopes
        chrome.runtime.sendMessage({
          type: 'HANDOFF',
          target,
          text:  baseText,   // fallback if DB is empty
          scope,
          tabId: currentTabId,
        });
      }, 400);
    });
  });

  function showHandoffMsg(msg, type) {
    let el = document.getElementById('handoffMsg');
    if (!el) {
      el = document.createElement('div');
      el.id = 'handoffMsg';
      el.style.cssText = 'margin:8px 16px 0;padding:8px 12px;border-radius:7px;font-size:11px;font-weight:600;line-height:1.4;';
      const btns = document.querySelector('.handoff-btns');
      btns.parentNode.insertBefore(el, btns.nextSibling);
    }
    el.textContent = msg;
    el.style.background = type === 'ok' ? 'rgba(34,211,165,0.12)' : 'rgba(251,191,36,0.12)';
    el.style.color       = type === 'ok' ? '#22d3a5' : '#fbbf24';
    el.style.border      = '1px solid ' + (type === 'ok' ? 'rgba(34,211,165,0.3)' : 'rgba(251,191,36,0.3)');
    el.style.display = 'block';
    setTimeout(() => { el.style.display = 'none'; }, 4000);
  }

  // ── Fetch All History ──────────────────────────────────────────────────────
  document.getElementById('fetchHistoryBtn').addEventListener('click', () => {
    chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
      const tab = tabs[0];
      if (!tab || !tab.url?.includes('claude.ai')) {
        showFetchProgress('⚠️ Open claude.ai first.', 0);
        return;
      }
      showFetchProgress('Scanning conversation list…', 0);
      document.getElementById('fetchHistoryBtn').disabled = true;
      chrome.tabs.sendMessage(tab.id, { type: 'FETCH_ALL_HISTORY' }, () => {});
    });
  });

  function showFetchProgress(text, pct) {
    const el   = document.getElementById('fetchProgress');
    const fill = document.getElementById('fetchProgressFill');
    const txt  = document.getElementById('fetchProgressText');
    el.classList.add('show');
    txt.textContent = text;
    fill.style.width = Math.min(pct, 100) + '%';
  }

  chrome.runtime.onMessage.addListener((msg) => {
    if (msg.type === 'FETCH_HISTORY_STATUS') {
      const d = msg.detail;
      if (d.type === 'fetchHistoryProgress') {
        if (d.stage === 'list') {
          showFetchProgress(`Found ${d.done} conversations…`, 5);
        } else {
          const pct = d.total > 0 ? Math.round((d.done / d.total) * 100) : 0;
          showFetchProgress(`Fetching messages… ${d.done}/${d.total}`, pct);
        }
      }
      if (d.type === 'fetchHistoryDone') {
        showFetchProgress(`Done! ${d.total} conversations saved.`, 100);
        document.getElementById('fetchHistoryBtn').disabled = false;
        setTimeout(() => document.getElementById('fetchProgress').classList.remove('show'), 4000);
      }
      if (d.type === 'fetchHistoryError') {
        showFetchProgress('Error: ' + d.error, 0);
        document.getElementById('fetchHistoryBtn').disabled = false;
      }
    }
  });

  // ── Init ───────────────────────────────────────────────────────────────────
  // Capture active tab ID once on open (used for DB-backed scopes on handoff)
  chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
    if (tabs[0]) currentTabId = tabs[0].id;
  });

  loadState();
  // Refresh every 3 seconds while popup is open
  setInterval(loadState, 3000);
})();
