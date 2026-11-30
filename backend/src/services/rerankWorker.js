// Runs the cross-encoder off the main thread (see rerankService.js). Model inference is CPU-heavy
// and would otherwise block the event loop, stalling every other request while it runs.
import { parentPort, workerData } from 'node:worker_threads';
import { AutoTokenizer, AutoModelForSequenceClassification, env } from '@huggingface/transformers';

env.localModelPath = workerData.modelDir;
env.cacheDir = workerData.modelDir;
const ready = Promise.all([
  AutoTokenizer.from_pretrained(workerData.model),
  AutoModelForSequenceClassification.from_pretrained(workerData.model, { dtype: 'fp32' })
]);

parentPort.on('message', async ({ id, query, texts }) => {
  try {
    const [tokenizer, model] = await ready;
    const inputs = tokenizer(Array(texts.length).fill(query), { text_pair: texts, padding: true, truncation: true });
    const { logits } = await model(inputs);
    parentPort.postMessage({ id, scores: Array.from(logits.data) });
  } catch (error) {
    parentPort.postMessage({ id, error: error.message });
  }
});
