// Query rewriting: students and course notes use different words ("turn in" vs "submit",
// "lunchtime" vs "noon"). Before searching, the chat model writes a few phrasings of the
// question in the notes' vocabulary; each is searched and the results are merged.
// Needs OPENAI_API_KEY (any OpenAI-compatible API, same AI_MODEL as chat); without one, or if
// the call fails or is slow, search uses the original question alone.
import OpenAI from 'openai';

const REWRITE_TIMEOUT_MS = 5000;
const client = process.env.OPENAI_API_KEY
  ? new OpenAI({ apiKey: process.env.OPENAI_API_KEY, timeout: REWRITE_TIMEOUT_MS, maxRetries: 0 })
  : null;

const PROMPT = `A student asked a question about their course materials (syllabus, lecture notes, style guide).
Write 3 short search queries for the same question, using the formal words such materials would likely use.
Do not answer the question. Write one query per line, with no numbering.`;

export async function rewriteQuery(question) {
  if (!client) return [];
  try {
    const res = await client.chat.completions.create({
      model: process.env.AI_MODEL || 'gpt-4',
      temperature: 0,
      max_tokens: 120,
      messages: [{ role: 'system', content: PROMPT }, { role: 'user', content: question }]
    });
    return res.choices[0].message.content
      .split('\n')
      .map((line) => line.replace(/^[-*\d.)\s]+/, '').trim())
      .filter(Boolean)
      .slice(0, 3);
  } catch (error) {
    console.error('Query rewrite failed, searching the original question:', error.message);
    return [];
  }
}
