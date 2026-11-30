import express from 'express';
import { authenticateToken } from '../middleware/auth.js';
import pool from '../config/database.js';
import { generateAIResponse } from '../services/aiService.js';

const router = express.Router();

// Create new chat session
router.post('/sessions', authenticateToken, async (req, res) => {
  try {
    const userId = req.user.userId;
    const { title } = req.body;

    const result = await pool.query(
      'INSERT INTO chat_sessions (user_id, title) VALUES ($1, $2) RETURNING *',
      [userId, title || 'New Chat']
    );

    res.status(201).json({
      session: {
        id: result.rows[0].id,
        title: result.rows[0].title,
        createdAt: result.rows[0].created_at
      }
    });
  } catch (error) {
    console.error('Create session error:', error);
    res.status(500).json({ error: 'Failed to create chat session' });
  }
});

// Get user's chat sessions
router.get('/sessions', authenticateToken, async (req, res) => {
  try {
    const userId = req.user.userId;
    const result = await pool.query(
      'SELECT id, title, created_at, updated_at FROM chat_sessions WHERE user_id = $1 ORDER BY updated_at DESC',
      [userId]
    );

    res.json({
      sessions: result.rows.map(s => ({
        id: s.id,
        title: s.title,
        createdAt: s.created_at,
        updatedAt: s.updated_at
      }))
    });
  } catch (error) {
    console.error('Get sessions error:', error);
    res.status(500).json({ error: 'Failed to fetch sessions' });
  }
});

// Get messages for a session
router.get('/sessions/:sessionId/messages', authenticateToken, async (req, res) => {
  try {
    const { sessionId } = req.params;
    const userId = req.user.userId;

    // Verify session belongs to user
    const sessionCheck = await pool.query(
      'SELECT id FROM chat_sessions WHERE id = $1 AND user_id = $2',
      [sessionId, userId]
    );

    if (sessionCheck.rows.length === 0) {
      return res.status(404).json({ error: 'Session not found' });
    }

    const result = await pool.query(
      'SELECT id, role, content, created_at FROM chat_messages WHERE session_id = $1 ORDER BY created_at ASC',
      [sessionId]
    );

    res.json({
      messages: result.rows.map(m => ({
        id: m.id,
        role: m.role,
        content: m.content,
        createdAt: m.created_at
      }))
    });
  } catch (error) {
    console.error('Get messages error:', error);
    res.status(500).json({ error: 'Failed to fetch messages' });
  }
});

// Shared by both send routes: validate, check the session belongs to the user, save the question.
// Sends the error response and returns null when the request cannot go on.
async function saveQuestion(req, res) {
  const { sessionId } = req.params;
  const { content } = req.body;
  const userId = req.user.userId;

  if (!content || !content.trim()) {
    res.status(400).json({ error: 'Message content required' });
    return null;
  }

  const sessionCheck = await pool.query(
    'SELECT id FROM chat_sessions WHERE id = $1 AND user_id = $2',
    [sessionId, userId]
  );
  if (sessionCheck.rows.length === 0) {
    res.status(404).json({ error: 'Session not found' });
    return null;
  }

  const { rows: [userMessage] } = await pool.query(
    'INSERT INTO chat_messages (session_id, user_id, role, content) VALUES ($1, $2, $3, $4) RETURNING *',
    [sessionId, userId, 'user', content]
  );
  return { sessionId, userId, content, userMessage };
}

async function saveAnswer({ sessionId, userId }, aiResponse) {
  const { rows: [aiMessage] } = await pool.query(
    'INSERT INTO chat_messages (session_id, user_id, role, content) VALUES ($1, $2, $3, $4) RETURNING *',
    [sessionId, userId, 'assistant', aiResponse]
  );
  await pool.query('UPDATE chat_sessions SET updated_at = CURRENT_TIMESTAMP WHERE id = $1', [sessionId]);
  return aiMessage;
}

const toJson = (row) => ({ id: row.id, role: row.role, content: row.content, createdAt: row.created_at });

// Send message in a chat session; responds once the whole answer is ready
router.post('/sessions/:sessionId/messages', authenticateToken, async (req, res) => {
  try {
    const q = await saveQuestion(req, res);
    if (!q) return;

    // Generate AI response with context from user's notes
    const aiResponse = await generateAIResponse(q.content, q.userId, q.sessionId, {
      excludeMessageId: q.userMessage.id
    });
    const aiMessage = await saveAnswer(q, aiResponse);

    res.json({ userMessage: toJson(q.userMessage), aiMessage: toJson(aiMessage) });
  } catch (error) {
    console.error('Send message error:', error);
    res.status(500).json({ error: 'Failed to send message' });
  }
});

// Send message and stream the answer as Server-Sent Events:
//   event: user   {userMessage}   the saved question
//   event: delta  {text}          a piece of the answer, as the model writes it
//   event: done   {aiMessage}     the saved answer (replaces the streamed text)
//   event: error  {error}
// If the student closes the page, the model call is aborted and nothing more is saved.
router.post('/sessions/:sessionId/messages/stream', authenticateToken, async (req, res) => {
  const abort = new AbortController();
  res.on('close', () => abort.abort());
  let q;
  try {
    q = await saveQuestion(req, res);
    if (!q) return;
  } catch (error) {
    console.error('Send message error:', error);
    return res.status(500).json({ error: 'Failed to send message' });
  }

  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive'
  });
  const send = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  send('user', { userMessage: toJson(q.userMessage) });

  try {
    const aiResponse = await generateAIResponse(q.content, q.userId, q.sessionId, {
      excludeMessageId: q.userMessage.id,
      onDelta: (text) => send('delta', { text }),
      signal: abort.signal
    });
    const aiMessage = await saveAnswer(q, aiResponse);
    send('done', { aiMessage: toJson(aiMessage) });
  } catch (error) {
    if (!abort.signal.aborted) {
      console.error('Stream message error:', error);
      send('error', { error: 'Failed to send message' });
    }
  }
  res.end();
});

// Delete chat session
router.delete('/sessions/:sessionId', authenticateToken, async (req, res) => {
  try {
    const { sessionId } = req.params;
    const userId = req.user.userId;

    await pool.query(
      'DELETE FROM chat_sessions WHERE id = $1 AND user_id = $2',
      [sessionId, userId]
    );

    res.json({ message: 'Session deleted successfully' });
  } catch (error) {
    console.error('Delete session error:', error);
    res.status(500).json({ error: 'Failed to delete session' });
  }
});

export default router;

