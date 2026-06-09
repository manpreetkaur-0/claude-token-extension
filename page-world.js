// page-world.js — runs in MAIN world; intercepts Claude.ai network calls
(function () {
  'use strict';

  function emit(detail) {
    window.dispatchEvent(new CustomEvent('__tm', { detail }));
  }

  // Saved before any interceptor overwrites it
  const origFetch = window.fetch;

  // ── Org ID discovery ──────────────────────────────────────────────────────
  let orgId = null;

  function extractOrgId(url) {
    const m = url.match(/\/organizations\/([a-f0-9-]{36})\//);
    if (m) orgId = m[1];
  }

  async function discoverOrgId() {
    if (orgId) return orgId;
    try {
      const r = await origFetch('/api/auth/current_user', { credentials: 'include' });
      const d = await r.json();
      const memberships = d?.memberships || d?.organizations || [];
      if (memberships.length > 0) {
        orgId = memberships[0]?.organization?.uuid || memberships[0]?.uuid || null;
      }
    } catch (_) {}
    return orgId;
  }

  // ── Fetch all conversations from Claude.ai API ────────────────────────────
  async function fetchAllHistory() {
    const id = await discoverOrgId();
    if (!id) {
      emit({ type: 'fetchHistoryError', error: 'Could not detect org ID. Send at least one message first, then try again.' });
      return;
    }

    try {
      // Page through conversation list
      const allConvs = [];
      let cursor = null;
      do {
        const listUrl = `/api/organizations/${id}/chat_conversations?limit=50` + (cursor ? `&cursor=${cursor}` : '');
        const resp = await origFetch(listUrl, { credentials: 'include' });
        const data = await resp.json();
        const convs = Array.isArray(data) ? data : (data.conversations || data.chat_conversations || []);
        allConvs.push(...convs);
        cursor = data.next_cursor || data.cursor || null;
        emit({ type: 'fetchHistoryProgress', stage: 'list', done: allConvs.length, total: allConvs.length });
      } while (cursor);

      if (allConvs.length === 0) {
        emit({ type: 'fetchHistoryDone', total: 0 });
        return;
      }

      emit({ type: 'fetchHistoryProgress', stage: 'messages', done: 0, total: allConvs.length });

      // Fetch messages for each conversation
      for (let i = 0; i < allConvs.length; i++) {
        const conv = allConvs[i];
        const convId = conv.uuid || conv.id;
        try {
          const r = await origFetch(
            `/api/organizations/${id}/chat_conversations/${convId}`,
            { credentials: 'include' }
          );
          const d = await r.json();
          const rawMsgs = d.chat_messages || d.messages || [];
          const messages = rawMsgs.map(m => {
            const role = m.sender === 'human' ? 'human' : 'assistant';
            let text = '';
            if (typeof m.text === 'string') {
              text = m.text;
            } else if (Array.isArray(m.content)) {
              text = m.content.filter(b => b.type === 'text').map(b => b.text).join('\n');
            } else if (typeof m.content === 'string') {
              text = m.content;
            }
            return { role, text: text.trim(), timestamp: m.created_at || null };
          }).filter(m => m.text.length > 0);

          emit({
            type: 'fetchHistoryConversation',
            conversationId: convId,
            conversationName: conv.name || conv.title || 'Untitled',
            createdAt: conv.created_at || null,
            messages,
          });
        } catch (_) {}

        emit({ type: 'fetchHistoryProgress', stage: 'messages', done: i + 1, total: allConvs.length });
        // Small delay to avoid hammering the API
        await new Promise(r => setTimeout(r, 80));
      }

      emit({ type: 'fetchHistoryDone', total: allConvs.length });
    } catch (e) {
      emit({ type: 'fetchHistoryError', error: e.message || 'Unknown error' });
    }
  }

  // ── Listen for commands from content.js (isolated world) ─────────────────
  window.addEventListener('__tm_cmd', (e) => {
    if (e.detail?.cmd === 'fetchAllHistory') fetchAllHistory();
  });

  // ── Fetch interceptor ─────────────────────────────────────────────────────
  window.fetch = async function (...args) {
    const req = args[0];
    const url = typeof req === 'string' ? req : (req?.url || '');
    extractOrgId(url);
    const response = await origFetch.apply(this, args);

    const isConvUrl = url.includes('/completion') || url.includes('/append_message') ||
                      url.includes('/chat_message') || url.includes('/chat_conversations') ||
                      url.includes('/messages');

    // Capture outgoing user message from request body
    if (isConvUrl) {
      try {
        const body = typeof args[1]?.body === 'string' ? JSON.parse(args[1].body) : null;
        if (body) {
          const lastUserMsg = Array.isArray(body.messages)
            ? body.messages.findLast(m => m.role === 'user') : null;
          const rawContent = body.prompt || body.text ||
            (lastUserMsg
              ? (typeof lastUserMsg.content === 'string'
                  ? lastUserMsg.content
                  : Array.isArray(lastUserMsg.content)
                    ? lastUserMsg.content.filter(b => b.type === 'text').map(b => b.text).join('\n')
                    : null)
              : null);
          if (rawContent && rawContent.trim().length > 0) {
            emit({ type: 'message', role: 'human', text: rawContent.trim() });
          }
        }
      } catch (_) {}
    }

    // Capture streaming response
    const contentType = response.headers?.get?.('content-type') || '';
    const isSSE = contentType.includes('text/event-stream') || contentType.includes('application/x-ndjson');

    if (isConvUrl || isSSE) {
      try {
        const clone = response.clone();
        const text = await clone.text();

        const mMatch = text.match(/"model"\s*:\s*"([^"]+)"/);
        if (mMatch) emit({ type: 'model', model: mMatch[1].toLowerCase() });

        let assistantText = '';
        for (const line of text.split('\n')) {
          if (!line.startsWith('data:')) continue;
          try {
            const obj = JSON.parse(line.slice(5).trim());
            if (obj?.delta?.text) assistantText += obj.delta.text;
            if (obj?.completion) assistantText += obj.completion;
            if (obj?.message_limit) {
              const { remaining, total } = obj.message_limit;
              if (remaining != null && total != null) {
                emit({ type: 'usage', sessionUsedPct: Math.round(((total - remaining) / total) * 100), messagesLeft: remaining });
              }
            }
          } catch (_) {}
        }
        if (assistantText.trim()) {
          emit({ type: 'message', role: 'assistant', text: assistantText.trim() });
        }
        emit({ type: 'sessionStart' });
        emit({ type: 'streamEnd' });
      } catch (_) {}
    }

    if (url.includes('/usage') || url.includes('/rate_limit')) {
      try {
        const clone = response.clone();
        const data = await clone.json();
        if (data?.session_usage !== undefined)
          emit({ type: 'usage', sessionUsedPct: Math.round(data.session_usage * 100) });
        if (data?.usage_fraction !== undefined)
          emit({ type: 'usage', sessionUsedPct: Math.round(data.usage_fraction * 100) });
        if (data?.session_reset_at)
          emit({ type: 'sessionResetAt', resetAt: data.session_reset_at });
      } catch (_) {}
    }

    return response;
  };

  // ── EventSource interceptor ───────────────────────────────────────────────
  const OrigES = window.EventSource;
  window.EventSource = function (url, cfg) {
    const es = new OrigES(url, cfg);
    let buffer = '';
    es.addEventListener('message', (e) => {
      try {
        const obj = JSON.parse(e.data);
        if (obj?.delta?.text) buffer += obj.delta.text;
        if (obj?.completion) buffer += obj.completion;
        if (obj?.message_limit) {
          const { remaining, total } = obj.message_limit;
          if (remaining != null && total != null) {
            emit({ type: 'usage', sessionUsedPct: Math.round(((total - remaining) / total) * 100), messagesLeft: remaining });
          }
        }
        if (obj?.type === 'message_stop' || obj?.stop_reason) {
          if (buffer.trim()) {
            emit({ type: 'message', role: 'assistant', text: buffer.trim() });
            buffer = '';
          }
          emit({ type: 'sessionStart' });
          emit({ type: 'streamEnd' });
        }
      } catch (_) {}
    });
    return es;
  };

  // ── XHR interceptor ──────────────────────────────────────────────────────
  const OrigXHR = window.XMLHttpRequest;
  window.XMLHttpRequest = function () {
    const xhr = new OrigXHR();
    const origOpen = xhr.open.bind(xhr);
    let _url = '';
    xhr.open = function (method, url, ...rest) {
      _url = url;
      return origOpen(method, url, ...rest);
    };
    xhr.addEventListener('load', function () {
      if (!_url.includes('/completion') && !_url.includes('/stream')) return;
      try {
        let assistantText = '';
        for (const line of (xhr.responseText || '').split('\n')) {
          if (!line.startsWith('data:')) continue;
          try {
            const obj = JSON.parse(line.slice(5).trim());
            if (obj?.delta?.text) assistantText += obj.delta.text;
            if (obj?.completion) assistantText += obj.completion;
          } catch (_) {}
        }
        if (assistantText.trim()) {
          emit({ type: 'message', role: 'assistant', text: assistantText.trim() });
          emit({ type: 'streamEnd' });
        }
      } catch (_) {}
    });
    return xhr;
  };
})();
