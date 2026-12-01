import express from 'express';
import { query, validationResult } from 'express-validator';
import { authenticateToken } from '../middleware/auth.js';
import pool from '../config/database.js';
import { searchRelevantChunks } from '../services/documentProcessor.js';

const router = express.Router();

// Search the signed-in user's notes without asking the model: the same retrieval the chat uses,
// with the file each note came from. The MCP server's search_notes tool calls this.
router.get('/',
  authenticateToken,
  [
    query('q').isString().trim().notEmpty().isLength({ max: 2000 }),
    query('limit').optional().isInt({ min: 1, max: 10 }).toInt()
  ],
  async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ errors: errors.array() });
    }
    try {
      const userId = req.user.userId;
      const chunks = await searchRelevantChunks(req.query.q, userId, req.query.limit ?? 5);
      const ids = [...new Set(chunks.map((c) => c.document_id))];
      const { rows } = await pool.query(
        'SELECT id, original_name FROM documents WHERE id = ANY($1) AND user_id = $2',
        [ids, userId]
      );
      const names = new Map(rows.map((r) => [r.id, r.original_name]));
      res.json({
        results: chunks.map((c) => ({
          documentId: c.document_id,
          filename: names.get(c.document_id) ?? null,
          content: c.content,
          similarity: Number(c.similarity)
        }))
      });
    } catch (error) {
      console.error('Search error:', error);
      res.status(500).json({ error: 'Failed to search notes' });
    }
  }
);

export default router;
