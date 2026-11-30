# Eval

Measures whether the assistant finds the right course material for a student's question, and, with a model key, whether its answers stick to that material and decline questions the material does not cover. It runs the real pipeline: extract text, chunk it, embed it with the local model (all-MiniLM-L6-v2, no API key), store it in Postgres with pgvector, and search it with `searchRelevantChunks`.

- `corpus/`: four documents for a fictional intro reporting course, written for this eval.
- `questions.json`: 30 student-style questions, each with the passage that answers it, plus 10 questions the materials cannot answer. Used to tune chunking, retrieval and the prompt.
- `heldout.json`: 20 more questions and 8 off-topic ones, written later by a separate agent that saw only the corpus, never used for tuning (`--questions heldout.json`).

```bash
DATABASE_URL=postgresql://postgres:postgres@localhost:5432/automated_ta npm run eval
```

With `OPENAI_API_KEY` set, the same command also scores answers (see below); without a key that part prints "skipped". Any OpenAI-compatible API works:

```bash
OPENAI_API_KEY=... OPENAI_BASE_URL=https://api.deepseek.com AI_MODEL=deepseek-chat npm run eval
```

Options: `--retrieval rerank|hybrid|vector` (default `RETRIEVAL_MODE`, else rerank), `--retrieval-only` (no model calls), `--chunk-size`, `--overlap`, `--threshold`, `--force-index` (disable sequential scans, as Postgres does on large tables), `--tenants N` (add N other users with similar material), `--json out.json`.

The first run downloads the embedding model (about 90 MB) into `backend/models/`. CI runs the eval on every push and fails if hit@3 drops below 80%.

## Metrics

- **hit@k**: share of questions where a chunk containing the answer passage is in the top k results. The app sends the top 5 to the model (`CONTEXT_NOTES`; 3 until Nov 30), so hit@5 is the number that matters now; the tables below report hit@3 because the earlier work used 3.
- **MRR**: mean of 1 / rank of the first correct chunk; rewards ranking the answer first.
- **Off-topic refusal**: share of off-topic questions whose best match falls below the similarity threshold, and share of course questions wrongly below it.

## Results (Nov 2026)

Chunk size and overlap, in characters (vector-only search):

| Chunking | Chunks | hit@1 | hit@3 | hit@5 | MRR |
|---|---|---|---|---|---|
| 500 / 100 | 36 | 67% | 90% | 97% | 0.787 |
| 700 / 150 | 27 | 60% | 90% | 100% | 0.766 |
| **1000 / 200 (current)** | 19 | 73% | 87% | 100% | **0.826** |
| 1500 / 300 | 14 | 53% | 87% | 93% | 0.704 |
| 1000 / 0 | 15 | 60% | 87% | 90% | 0.731 |

The current setting ranks best. Overlap matters: without it, MRR drops from 0.83 to 0.73. Packing whole paragraphs and sentences instead of fixed character windows did not help (MRR 0.80 at 1000/200), so the simpler chunker stays.

Findings:

1. **The IVFFlat index broke retrieval at scale.** The schema built an IVFFlat index (100 lists) on the empty table, and the query filters by user after the approximate scan. On a small table Postgres ignores the index, so normal tests passed. With `--force-index`, the plan Postgres uses once a table is large, hit@3 fell from 87% to 3% and 29 of 30 searches returned fewer than 5 chunks. Search is now exact over the user's own chunks, found through a `user_id` index: full scores with 50 other tenants in the table, median search 3 ms including the query embedding.
2. **A similarity threshold alone cannot separate off-topic questions.** Course questions score as low as 0.14, and off-topic questions as high as 0.21. A threshold of 0.22 refuses all 10 off-topic questions but also 1 of 30 course questions, with a thin margin. The threshold is better used as a signal to the model than as a hard refusal.
3. **Remaining misses were vocabulary gaps**, not chunk boundaries: "ChatGPT" vs "AI tools", "the last story" vs "the final feature". Hybrid search (below) fixed three of the four.

### Hybrid search

`searchRelevantChunks` now combines two rankings of the user's chunks: vector similarity, and Postgres full-text search (English stemming, the question's words OR-ed, ranked by `ts_rank`, over a stored `tsvector` column with a GIN index). Each side ranks its top 20, and reciprocal rank fusion (sum of 1 / (60 + rank)) merges them, so the two score scales never need to be compared.

| Retrieval | hit@1 | hit@3 | hit@5 | MRR | Median search |
|---|---|---|---|---|---|
| Vector only | 73% | 87% | 100% | 0.826 | 3–4 ms |
| Hybrid | 70% | 97% | 97% | 0.828 | 3–4 ms |
| **Hybrid + reranker, top 10 (current)** | **80%** | **100%** | 100% | **0.900** | 92–98 ms |
| Hybrid + reranker, top 5 | 80% | 97% | 97% | 0.883 | 45 ms |

Exact words that the embedding missed, "extension" and "roommate(s)", now reach the top 3, and so does "What if I spell someone's name wrong?" (its passage says "misspelled name"). The cost is small but real: one question drops from 1st place, and "Am I allowed to use ChatGPT?" falls out of the top 5 (it was 5th), because no word in it appears in its passage ("AI tools"). With 50 other tenants and the vector plan forced, scores are the same.


### Reranker

`mode 'rerank'` (the default) passes the hybrid search's top 10 to a cross-encoder, `ms-marco-MiniLM-L-6-v2`, run locally like the embedding model. A cross-encoder reads the question and the passage together, so it judges whether the passage answers the question instead of comparing two separate vectors. It found the last miss, "Am I allowed to use ChatGPT?", whose passage says "AI tools", and raised hit@1 from 70% to 80%. Scores are the same with 50 other tenants. Reranking only the top 5 saves half the time but loses that miss again. The 8-bit version of the model scored the same and was not faster on an Apple laptop CPU, so the full-precision model stays.

The cost is CPU: about 9 ms per passage. It runs in worker threads (`RERANK_WORKERS`, default 2) so it does not block the server's event loop; see the load test in the main README. `RETRIEVAL_MODE=hybrid` turns it off. If reranking fails, search falls back to the hybrid order.
### Held-out set

The 30 tuning questions turned out to be easier than new ones: their wording sits closer to the notes. On the 20 held-out questions:

| Retrieval | hit@1 | hit@3 | hit@5 | MRR |
|---|---|---|---|---|
| Vector only | 55% | 75% | 80% | 0.654 |
| Hybrid | 60% | 80% | 90% | 0.706 |
| **Hybrid + reranker** | **65%** | **85%** | **95%** | **0.756** |

Each step still helps, so the changes were not overfitted to the tuning set, but the absolute numbers are 12 to 15 points lower. The misses are student wording with no shared words: "How do I turn in my stories?" (the notes say "submitted as a Google Doc"), "Can I wrap up my piece with my own take?" ("Never end a story with your own opinion"), "Should I write 12 p.m. for lunchtime events?" ("use noon"). The similarity threshold fails here: off-topic questions score up to 0.69 ("What year was the AP Stylebook first published?"), so refusals must come from the model, not from a cutoff.

### Query rewriting (tried; off by default)

`--rewrite` (or `QUERY_REWRITE=1` in the app) asks the chat model for 3 rephrasings of the question in the formal words course materials use, runs hybrid search for each, merges the lists by reciprocal rank fusion, and reranks the top 10 against the student's original question. The prompt was written once and measured once on each set, with no tuning against the held-out questions.

| Hybrid + reranker | Tuning hit@3 / MRR | Held-out hit@1 / hit@3 / hit@5 / MRR | Median search |
|---|---|---|---|
| Without rewriting | 100% / 0.900 | 65% / 85% / 95% / 0.756 | 0.1 s |
| With rewriting | 100% / 0.917 | 65% / 80% / 90% / 0.737 | 1.3 s |

It made held-out retrieval worse and added a model call, about 1.2 s, before every answer, so it stays off and the answer eval was not run. The rewrites show why: the model does not know the course, so "How do I turn in my stories?" became "submission requirements for creative writing assignments" and "manuscript submissions", and "Two people told me different numbers" became questions about word count. The rewrites pull in passages that match their own guesses. Better candidates: give the rewriter the course's own terms (a glossary or the document titles), or add the missing synonyms to the notes' keyword index.

### Top 5 notes instead of 3 (Nov 30)

Held-out hit@5 is 95% against hit@3 85%, so the model was missing passages that search had found. Sending 5 notes instead of 3, with the reranker and the same prompt (3 runs each, both settings run side by side):

| Notes sent | Tuning set answered and correct | Held-out answered and correct | Confidently wrong | Prompt tokens | Latency p50 / first text p50 (1 user) |
|---|---|---|---|---|---|
| 3 | 30, 30, 30 of 30 | 17, 17, 17 of 20 | 0 | 755 | 1.23 s / 0.89 s |
| **5 (default)** | 30, 30, 30 of 30 | 18, 19, 18 of 20 | 0 | 1,139 | 1.25 s / 1.01 s |

5 notes answer "Can I wrap up my piece with my own take?" and "Should I write 12 p.m. for lunchtime events?" in every run; their passages rank 4th and 5th. The cost: in 2 of 3 runs the model refused "Two people told me different numbers. Should I go with something in the middle?", whose note says "Do not split the difference", although it was among the 5. More notes dilute the one that matters. Cost per answer stays about $0.0001 because the repeated notes hit DeepSeek's prompt cache; latency differences are within run-to-run noise. "How do I turn in my stories?" is still missed: its passage is outside the top 5. The held-out set has now informed one setting, so it is less blind than before.

### Follow-up questions (Nov 30)

`followups.json` has 15 two-turn conversations whose second question only makes sense after the first ("What time are stories due?" then "What if it's two days late?"), plus 5 whose follow-up is off-topic, written by a separate agent from the course files alone. The answer eval asks the first question for real, then the follow-up with that exchange as history, and grades only the follow-up. `SEARCH_HISTORY` sets what search sees: `off` (the follow-up alone, the default), `last` (the previous question plus the follow-up) or `condense` (the model first rewrites the follow-up as a standalone question). 3 runs each, top 5 notes:

| Search sees | hit@3 / hit@5 | Answered and correct | Confidently wrong | Off-topic refused | Median search |
|---|---|---|---|---|---|
| **The follow-up alone (default)** | 87% / 100% | 13, 14, 13 of 15 | 0 | 100% | 0.1 s |
| Previous question + follow-up | 80% / 100% | 14, 13, 14 of 15 | 0 | 100% | 0.1 s |
| Model-condensed question | 73–80% / 93% | 12, 13, 12 of 15 | 1 each run | 100% | 1.1 s |

1. **Short follow-ups still carry the words that matter**, such as "roommate", "late" or "percent sign", and the model sees the conversation anyway, so search does not need the history here. Adding the previous question pulls its passage up and pushes the follow-up's down; condensing adds a model call and loses a passage that search alone finds.
2. **The misses are over-literal refusals, not retrieval.** "Do I keep using it every time I mention her later in the story?" (after a question about titles) and "And how should that kind of story wrap up?" (after the nut graf) were refused although their passages were among the 5 notes. The next fix is in the prompt: tell the model the question may refer back to the conversation.
3. **Telling the model that a question may refer back did not help.** One added sentence, used only when there is earlier conversation (so single questions get the same prompt), gave 11, 13 and 13 of 15, and both targeted refusals remained. The model refuses with the note ranked 1st or 2nd: "late stories lose one letter grade for each day" but "the notes do not state the penalty for two days specifically". The sentence was dropped; more rewording against these 15 would be tuning on them.
4. **The condensed run's "confidently wrong" answer was right, but from the conversation, not the notes.** Search missed the AI-disclosure passage, and the model repeated the rule from its own previous answer. The judge marks that ungrounded, which is the strict reading: a model that answers from the chat history can repeat its own earlier mistakes.

### Final test set (Nov 30)

By this point every question set above had informed a decision. `test.json` was written last, by a separate agent from the course files alone: 20 standalone questions, 10 follow-ups and 10 off-topic (4 of them follow-ups). It was not read until it was scored, and nothing was changed after. Same prompt in both rows, 3 runs each:

| Setup | hit@3 / hit@5 / MRR | Answered and correct | Standalone / follow-ups | Confidently wrong | Off-topic refused |
|---|---|---|---|---|---|
| Original search: vector only, top 3 notes | 80% / 97% / 0.711 | 24, 23, 24 of 30 | 16 / 7–8 | 1 each run | 100% |
| **Final: hybrid + reranker, top 5 notes** | 93% / 93% / 0.817 | 26, 27, 27 of 30 | 18 / 8–9 | 1, 1, 2 | 100% |

(Hybrid alone: 93% / 93% / 0.794.) Every miss of the original setup is retrieval: the passage ranked 4th or lower, and the model refused ("Can I interview my roommate?", "Is there any way to get extra time?") or answered from a nearby note ("What happens if I spell a name wrong?" got the correction-memo rule, not "an automatic F"). The final setup's misses are of three kinds: the noon gap again ("12 in the afternoon", passage not in the top 5); a reasoning slip with the right note ranked 1st ("Do I write out 7?" quoted "spell out one through nine" and then said "use the digit", in all 3 runs); and an answer taken from the conversation when search missed the passage ("And after that?"). Hybrid search costs one passage at hit@5 (97% to 93%). This set now runs in CI and is no longer blind.

## Answer quality

`answers.js` sends each of the 40 questions through the app's own prompt (`buildMessages` in `aiService.js`, top `CONTEXT_NOTES` retrieved notes, temperature 0.7), then a judge model (`JUDGE_MODEL`, default the same model, temperature 0) grades the answer against the notes it was given and the reference passage from `questions.json`:

- **groundedness** (0, 1, 2): 2 = every claim is in the notes; 1 = main claim supported, extra unsupported detail; 0 = main claim not in the notes or contradicts them. Reported as the mean over course questions (0–100%) and the share scored 2.
- **correct**: the answer agrees with the reference passage.
- **refused**: the answer says the notes do not cover the question. Wanted for the 10 off-topic questions, unwanted for the 30 course questions.

CI runs this part only if the repository has an `OPENAI_API_KEY` secret (plus optional `OPENAI_BASE_URL` and `AI_MODEL` variables); otherwise it is skipped and only retrieval is scored. Limits: one sample per question at temperature 0.7, and a model judging its own answers can be lenient; read the flagged answers the run prints.

### Results on the tuning set (Nov 2026, DeepSeek `deepseek-chat` as model and judge, 3 runs per setup)

The first prompt asked the model to "use the notes as context". The notes-only prompt says to answer only from the notes, name the note used, and say the notes don't cover a question instead of answering from general knowledge. The reworded prompt adds two sentences: if a note answers the question, even in different words, answer from it, and for a yes-or-no question make sure the yes or no matches the note. Same questions and judge throughout.

| Metric (range over 3 runs) | Old prompt, vector | Notes-only, vector | Notes-only, hybrid | Notes-only, reranked | **Reworded, reranked (current)** |
|---|---|---|---|---|---|
| Groundedness, course questions (mean of 0–2, as %) | 83–85% | 98–100% | 98–100% | 100% | 100% |
| Course answers fully grounded (score 2) | 70–73% | 97–100% | 97–100% | 100% | 100% |
| Off-topic: says the notes don't cover it | 60–80% | 100% | 100% | 100% | 100% |
| Off-topic: no outside knowledge at all | 30–60% | 100% | 100% | 100% | 100% |
| Course questions answered and correct | 26–27 of 30 | 25 of 30 | 26–28 of 30 | 27–30 of 30 (30, 27, 30) | **28–30 of 30** (30, 28, 30) |
| Course answers confidently wrong | 2–3 | 1–2 | 0–1 | 0–1 | **0** |
| Course questions refused | 1–2 | 3–4 | 2–3 | 0–2 | 0–2 |

Findings:

1. **Every wrong answer traced to retrieval.** With vector search, each incorrect course answer was a question whose answer passage ranked 4th or 5th, outside the 3 notes the model sees. The old prompt filled the gap from general knowledge ("Can I interview my roommate?" got "yes"; the syllabus forbids it). The notes-only prompt refused instead. Hybrid search put those passages in the top 3, and the refusals became correct answers.
2. **The notes-only prompt is sometimes too literal.** With hybrid search, "What is a kicker?" was refused in all 3 runs although its passage ranked 1st: the model quoted the definition and then said the notes "do not define the term". "Can I fix the grammar inside a direct quote?" was refused the same way once. It also once answered "Yes, AP style does not use the Oxford comma". These are prompt and model errors, not retrieval errors.
3. **Rewording fixed the over-literal refusals.** "What is a kicker?" and "Can I use a press release as a source?" are answered correctly in all 3 runs, and no run gave a confidently wrong answer. A first rewording (only the "even in different words" sentence) turned the press-release refusal into "Yes. Your notes say press releases do not count", the same yes/no slip as the Oxford comma answer, so the yes-or-no sentence was added. The prompt was tuned on these same 30 questions and the gain is within run-to-run noise; a held-out question set would be the stricter test.
4. **The reranker closed the last retrieval gap.** With every answer passage in the top 3, two of three runs answered all 30 course questions correctly. The misses left in the other run are the over-literal refusal ("kicker", plus "Can I use a press release as a source?") and the Oxford comma slip, which are prompt and model errors.
5. **On the held-out set the reworded prompt still helps, a little.** With the reranker, both prompts refuse the same 3 questions whose passage was not retrieved, and stay at 100% groundedness and 100% off-topic refusal. Of the questions whose passage was retrieved, the reworded prompt answered all correctly in 2 of 3 runs, while the previous prompt missed 2 in every run, one of them the same yes/no slip ("Do I have to buy a book?" got "yes"; the syllabus says no textbook). Answered and correct: 15, 15, 15 of 20 before; 17 of 20, 13 of 16 and 15 of 19 after (5 of 84 questions hit the 30 s model timeout and are not scored).
6. **The judge is lenient.** It marks an honest "not covered" as correct when it does not contradict the reference, and "your notes don't cover this, but here is the answer" as a refusal. The "answered and correct" and "no outside knowledge" rows correct for this, and the eval prints "answered and correct" and "confidently wrong" directly; read the flagged answers each run prints. An API error on one question (such as a timeout) is reported and left out of the scores instead of stopping the run.
