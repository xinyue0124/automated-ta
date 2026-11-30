// Cross-encoder reranker: reads the question and a passage together and scores how well the
// passage answers it. Slower than vector search, so it only reorders the hybrid search's top
// candidates. Runs locally (RERANK_MODEL, default ms-marco-MiniLM-L-6-v2), downloaded into
// backend/models/ on first use like the embedding model.
// Inference runs in RERANK_WORKERS worker threads (default 2) so it does not block the event loop.
import { Worker } from 'node:worker_threads';

const MODEL = process.env.RERANK_MODEL || 'Xenova/ms-marco-MiniLM-L-6-v2';
const WORKERS = Number(process.env.RERANK_WORKERS || 2);

let pool;
let nextId = 0;
const pending = new Map();

function startPool() {
  const modelDir = new URL('../../models/', import.meta.url).pathname;
  return Array.from({ length: WORKERS }, () => {
    const worker = new Worker(new URL('./rerankWorker.js', import.meta.url), { workerData: { model: MODEL, modelDir } });
    const slot = { worker, busy: 0 };
    worker.on('message', ({ id, scores, error }) => {
      if (--slot.busy === 0) worker.unref();
      const { resolve, reject } = pending.get(id);
      pending.delete(id);
      if (error) reject(new Error(error));
      else resolve(scores);
    });
    // A crashed worker fails every waiting request; the next call starts a fresh pool.
    worker.on('error', (error) => {
      for (const { reject } of pending.values()) reject(error);
      pending.clear();
      for (const other of pool) other.worker.terminate();
      pool = undefined;
    });
    // A worker keeps the process alive only while it has work: ref() when a job starts,
    // unref() when it goes idle, so scripts and tests can exit when they are done.
    worker.unref();
    return slot;
  });
}

// One relevance score per text, higher is better. Sent to the least busy worker.
export function rerankScores(query, texts) {
  pool ||= startPool();
  const slot = pool.reduce((a, b) => (b.busy < a.busy ? b : a));
  if (slot.busy++ === 0) slot.worker.ref();
  const id = nextId++;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    slot.worker.postMessage({ id, query, texts });
  });
}
