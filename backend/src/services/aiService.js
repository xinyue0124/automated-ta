import OpenAI from 'openai';
import dotenv from 'dotenv';
import pool from '../config/database.js';
import { searchRelevantChunks } from './documentProcessor.js';
import { recordChatStats } from './telemetry.js';

dotenv.config();

// Any OpenAI-compatible API: set OPENAI_BASE_URL (read by the SDK) and AI_MODEL, e.g. DeepSeek.
export const AI_MODEL = process.env.AI_MODEL || 'gpt-4';

// How many retrieved notes the model sees with each question. 5 answered more held-out
// questions than 3 at the same latency (eval README).
export const CONTEXT_NOTES = Number(process.env.CONTEXT_NOTES || 5);

// A model call that takes longer than this is cut off: the SDK's default is 10 minutes plus
// 2 retries, and a load test caught one stalled stream that held a student's request for 15.
const MODEL_TIMEOUT_MS = Number(process.env.MODEL_TIMEOUT_MS || 30000);

const openai = process.env.OPENAI_API_KEY
  ? new OpenAI({ apiKey: process.env.OPENAI_API_KEY, timeout: MODEL_TIMEOUT_MS, maxRetries: 1 })
  : null;

// A follow-up ("what if it's two days late?") means little on its own, so search can use the
// conversation. SEARCH_HISTORY: off (the question alone), last (the previous question and this
// one, no model call), condense (the model rewrites the follow-up as a standalone question;
// without a key, or if that call fails, it falls back to last).
const SEARCH_HISTORY = process.env.SEARCH_HISTORY || 'off';
const CONDENSE_PROMPT = `Rewrite the student's last message as one standalone question that makes sense without the conversation, keeping the student's own words where possible. If it already stands alone, return it unchanged. Reply with the question only.`;

export async function searchTextFor(question, history = [], how = SEARCH_HISTORY) {
  const previous = history.filter((m) => m.role === 'user').at(-1)?.content;
  if (!previous || how === 'off') return question;
  if (how === 'condense' && openai) {
    try {
      const res = await openai.chat.completions.create({
        model: AI_MODEL,
        temperature: 0,
        max_tokens: 100,
        messages: [
          { role: 'system', content: CONDENSE_PROMPT },
          { role: 'user', content: [...history.slice(-4), { role: 'user', content: question }].map((m) => `${m.role}: ${m.content}`).join('\n\n') }
        ]
      }, { timeout: 5000 });
      const text = res.choices[0].message.content.trim();
      if (text) return text;
    } catch (error) {
      console.error('Condensing the follow-up failed, searching with the previous question:', error.message);
    }
  }
  return `${previous}\n${question}`;
}

function formatContext(relevantChunks) {
  if (relevantChunks.length === 0) return '';
  return 'Based on your notes:\n\n' +
    relevantChunks.map((chunk, idx) => `[Note ${idx + 1}]:\n${chunk.content}\n\n`).join('');
}

// The prompt the model sees: system instructions, the retrieved notes, the recent conversation,
// then the question. Exported so the eval scores exactly what the app sends.
export function buildMessages(userMessage, relevantChunks, history = []) {
  const context = formatContext(relevantChunks);
  const messages = [
    {
      role: 'system',
      content: `You are a helpful teaching assistant. ${
        context
          ? 'Answer only from the student\'s uploaded notes below, and say which note you used. If a note answers the question, even in different words or as part of a longer passage, give that answer directly. For a yes-or-no question, make sure your yes or no matches what the note says. Do not add facts, rules or advice that are not in the notes. Only if no note answers the question, say that your notes do not cover it and stop: do not answer from general knowledge.'
          : 'The student hasn\'t uploaded any notes yet. Encourage them to upload their class notes for personalized assistance.'
      }`
    }
  ];
  if (context) messages.push({ role: 'system', content: context });
  for (const msg of history) {
    if (msg.role !== 'system') messages.push({ role: msg.role, content: msg.content });
  }
  messages.push({ role: 'user', content: userMessage });
  return messages;
}

// Returns the answer, the token usage the API reports, and the model that actually answered
// (an alias such as deepseek-chat can point to a newer model).
export async function completeChat(messages) {
  const completion = await openai.chat.completions.create({
    model: AI_MODEL,
    messages,
    temperature: 0.7,
    max_tokens: 500
  });
  return { content: completion.choices[0].message.content, usage: completion.usage, model: completion.model };
}

// Same, but streams: onDelta gets each piece of text as the model writes it.
export async function streamChat(messages, onDelta, signal) {
  const stream = await openai.chat.completions.create({
    model: AI_MODEL,
    messages,
    temperature: 0.7,
    max_tokens: 500,
    stream: true,
    stream_options: { include_usage: true } // the last chunk carries token usage
  }, {
    // Also cap the whole stream, in case it stalls after it has started.
    signal: AbortSignal.any([AbortSignal.timeout(MODEL_TIMEOUT_MS), ...(signal ? [signal] : [])])
  });
  let content = '';
  let usage;
  let model;
  for await (const chunk of stream) {
    model ||= chunk.model;
    if (chunk.usage) usage = chunk.usage;
    const delta = chunk.choices[0]?.delta?.content;
    if (delta) {
      content += delta;
      onDelta(delta);
    }
  }
  return { content, usage, model };
}

// excludeMessageId: the question itself, already saved by the route; it is sent once as the
// final user message, so it must not also come back in the history.
// onDelta: stream the answer; it receives each piece of text. signal aborts the model call.
export async function generateAIResponse(userMessage, userId, sessionId, { excludeMessageId, onDelta, signal } = {}) {
  try {
    const start = performance.now();
    const stats = {};
    // Recent conversation, oldest first; follow-up questions are searched with it
    const t0 = performance.now();
    const historyResult = await pool.query(
      `SELECT role, content FROM chat_messages
       WHERE session_id = $1 AND id IS DISTINCT FROM $2
       ORDER BY created_at DESC
       LIMIT 10`,
      [sessionId, excludeMessageId ?? null]
    );
    const history = historyResult.rows.reverse();
    stats.historyMs = performance.now() - t0;

    const tq = performance.now();
    const searchText = await searchTextFor(userMessage, history);
    if (searchText !== userMessage) stats.searchTextMs = performance.now() - tq;
    const relevantChunks = await searchRelevantChunks(searchText, userId, CONTEXT_NOTES, { timings: stats });

    if (!openai) {
      // Mock response when OpenAI is not configured
      recordChatStats({ ...stats, totalMs: performance.now() - start, model: 'none (demo reply)' });
      const context = formatContext(relevantChunks);
      const reply = `I understand you're asking about: "${userMessage}"\n\n${
        context
          ? `I found these relevant sections from your notes:\n${context}\n\n`
          : 'To provide personalized help based on your class notes, please upload your notes using the file upload button.\n\n'
      }Note: This is a demo response. Configure your OpenAI API key in the backend .env file to get AI-powered responses.`;
      onDelta?.(reply);
      return reply;
    }

    const messages = buildMessages(userMessage, relevantChunks, history);
    const t1 = performance.now();
    let firstTokenMs;
    const answer = onDelta
      ? await streamChat(messages, (delta) => {
        firstTokenMs ??= performance.now() - t1;
        onDelta(delta);
      }, signal)
      : await completeChat(messages);
    const t2 = performance.now();
    recordChatStats({
      ...stats,
      llmMs: t2 - t1,
      llmFirstTokenMs: firstTokenMs,
      totalMs: t2 - start,
      streamed: Boolean(onDelta),
      model: answer.model,
      promptTokens: answer.usage?.prompt_tokens,
      completionTokens: answer.usage?.completion_tokens,
      cachedPromptTokens: answer.usage?.prompt_cache_hit_tokens ?? answer.usage?.prompt_tokens_details?.cached_tokens
    });
    return answer.content;
  } catch (error) {
    if (signal?.aborted) throw error;
    console.error('Error generating AI response:', error);
    return 'I apologize, but I encountered an error generating a response. Please try again.';
  }
}
