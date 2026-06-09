// backend/server.js — local PostgreSQL history store for Claude Token Meter
'use strict';

require('dotenv').config();
const express = require('express');
const cors    = require('cors');
const { Pool } = require('pg');

const app  = express();
const PORT = parseInt(process.env.PORT) || 3001;

// Allow requests from any Chrome extension origin
app.use(cors({ origin: '*' }));
app.use(express.json({ limit: '10mb' }));

// ── DB pool ───────────────────────────────────────────────────────────────────

const pool = new Pool({
  host:     process.env.DB_HOST     || 'localhost',
  port:     parseInt(process.env.DB_PORT) || 5432,
  database: process.env.DB_NAME     || 'token_meter',
  user:     process.env.DB_USER     || 'postgres',
  password: process.env.DB_PASSWORD || '',
});

pool.on('error', (err) => {
  console.error('[TokenMeter] Unexpected DB error:', err.message);
});

// ── Auto-create tables on startup ─────────────────────────────────────────────

async function initDB() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS sessions (
      id           VARCHAR(120) PRIMARY KEY,
      tab_id       INTEGER      DEFAULT 0,
      platform     VARCHAR(50)  DEFAULT 'claude',
      start_time   BIGINT,
      last_updated BIGINT
    )
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS messages (
      id         SERIAL       PRIMARY KEY,
      session_id VARCHAR(120) REFERENCES sessions(id) ON DELETE CASCADE,
      role       VARCHAR(20),
      text       TEXT,
      timestamp  BIGINT
    )
  `);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_messages_session  ON messages(session_id)`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_sessions_platform ON sessions(platform)`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_sessions_updated  ON sessions(last_updated DESC)`);
  console.log('[TokenMeter] DB tables ready.');
}

// ── Routes ────────────────────────────────────────────────────────────────────

// Health check — the extension polls this to detect if the server is running
app.get('/api/health', async (_req, res) => {
  try {
    await pool.query('SELECT 1');
    res.json({ ok: true, version: '1.0.0' });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// Save a single message (called on every new message from any platform)
app.post('/api/messages', async (req, res) => {
  const { sessionId, platform, role, text, timestamp } = req.body;
  if (!sessionId || !role || !text) {
    return res.status(400).json({ ok: false, error: 'sessionId, role, text are required' });
  }
  const ts = timestamp || Date.now();
  try {
    // Upsert session so the message FK always resolves
    await pool.query(`
      INSERT INTO sessions (id, tab_id, platform, start_time, last_updated)
      VALUES ($1, 0, $2, $3, $3)
      ON CONFLICT (id) DO UPDATE SET last_updated = EXCLUDED.last_updated
    `, [sessionId, platform || 'claude', ts]);

    await pool.query(
      'INSERT INTO messages (session_id, role, text, timestamp) VALUES ($1, $2, $3, $4)',
      [sessionId, role, text, ts]
    );
    res.json({ ok: true });
  } catch (e) {
    console.error('[TokenMeter] /api/messages error:', e.message);
    res.status(500).json({ ok: false, error: e.message });
  }
});

// Get all sessions (with message count, no full text — for listing)
app.get('/api/sessions', async (_req, res) => {
  try {
    const result = await pool.query(`
      SELECT s.*, COUNT(m.id)::int AS message_count
      FROM sessions s
      LEFT JOIN messages m ON m.session_id = s.id
      GROUP BY s.id
      ORDER BY s.last_updated DESC
      LIMIT 200
    `);
    res.json({ ok: true, sessions: result.rows });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// Get a single session with all its messages
app.get('/api/sessions/:id', async (req, res) => {
  try {
    const session = await pool.query('SELECT * FROM sessions WHERE id = $1', [req.params.id]);
    if (!session.rows.length) return res.status(404).json({ ok: false, error: 'Not found' });

    const msgs = await pool.query(
      'SELECT role, text, timestamp FROM messages WHERE session_id = $1 ORDER BY timestamp ASC',
      [req.params.id]
    );
    res.json({ ok: true, session: { ...session.rows[0], messages: msgs.rows } });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// Get all sessions with full messages (for handoff history export)
app.get('/api/history', async (_req, res) => {
  try {
    const sessions = await pool.query(
      'SELECT * FROM sessions ORDER BY last_updated DESC LIMIT 100'
    );
    const full = await Promise.all(sessions.rows.map(async (s) => {
      const msgs = await pool.query(
        'SELECT role, text, timestamp FROM messages WHERE session_id = $1 ORDER BY timestamp ASC',
        [s.id]
      );
      return { ...s, messages: msgs.rows };
    }));
    res.json({ ok: true, sessions: full });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// Bulk-save a full historical conversation (used by "Fetch All History")
app.post('/api/conversations', async (req, res) => {
  const { conversationId, platform, createdAt, messages } = req.body;
  if (!conversationId || !Array.isArray(messages)) {
    return res.status(400).json({ ok: false, error: 'conversationId and messages[] are required' });
  }
  const ts = createdAt ? new Date(createdAt).getTime() : Date.now();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`
      INSERT INTO sessions (id, tab_id, platform, start_time, last_updated)
      VALUES ($1, 0, $2, $3, $3)
      ON CONFLICT (id) DO UPDATE SET last_updated = EXCLUDED.last_updated
    `, [conversationId, platform || 'claude', ts]);
    // Clear existing messages to avoid duplicates when re-fetching
    await client.query('DELETE FROM messages WHERE session_id = $1', [conversationId]);
    for (const msg of messages) {
      const msgTs = msg.timestamp ? new Date(msg.timestamp).getTime() : ts;
      await client.query(
        'INSERT INTO messages (session_id, role, text, timestamp) VALUES ($1, $2, $3, $4)',
        [conversationId, msg.role, msg.text || '', msgTs]
      );
    }
    await client.query('COMMIT');
    res.json({ ok: true, saved: messages.length });
  } catch (e) {
    await client.query('ROLLBACK');
    console.error('[TokenMeter] /api/conversations error:', e.message);
    res.status(500).json({ ok: false, error: e.message });
  } finally {
    client.release();
  }
});

// Delete a session and its messages
app.delete('/api/sessions/:id', async (req, res) => {
  try {
    await pool.query('DELETE FROM sessions WHERE id = $1', [req.params.id]);
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// Stats — how many sessions/messages per platform
app.get('/api/stats', async (_req, res) => {
  try {
    const result = await pool.query(`
      SELECT
        s.platform,
        COUNT(DISTINCT s.id)::int  AS sessions,
        COUNT(m.id)::int           AS messages
      FROM sessions s
      LEFT JOIN messages m ON m.session_id = s.id
      GROUP BY s.platform
      ORDER BY sessions DESC
    `);
    res.json({ ok: true, stats: result.rows });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// ── Start ─────────────────────────────────────────────────────────────────────

initDB()
  .then(() => {
    app.listen(PORT, () => {
      console.log(`[TokenMeter] Backend running → http://localhost:${PORT}`);
      console.log(`[TokenMeter] DB: ${process.env.DB_USER}@${process.env.DB_HOST}:${process.env.DB_PORT}/${process.env.DB_NAME}`);
    });
  })
  .catch((err) => {
    console.error('[TokenMeter] Failed to init DB:', err.message);
    console.error('Check your .env credentials and make sure PostgreSQL is running.');
    process.exit(1);
  });
