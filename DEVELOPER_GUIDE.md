# DocuLens Enterprise RAG — Developer & Interview Guide

One document to learn **what RAG is**, **how this project is built**, **how a question flows through it**, **what the alternatives are**, and **why each choice was made**. Section 14 contains interview questions with model answers. Section 12 lists honest limitations, which are worth saying out loud in an interview.

---

## Table of Contents
1. [The 60-second pitch](#1-the-60-second-pitch)
2. [RAG concepts from zero](#2-rag-concepts-from-zero)
3. [System architecture](#3-system-architecture)
4. [Project map (every file)](#4-project-map-every-file)
5. [Ingestion: PDF → chunks](#5-ingestion-pdf--chunks)
6. [Embeddings](#6-embeddings)
7. [Retrieval: hybrid search + RRF](#7-retrieval-hybrid-search--rrf)
8. [Reranking](#8-reranking)
9. [Generation (LLM) and citations](#9-generation-llm-and-citations)
10. [Security: auth, RBAC, tenant isolation](#10-security-auth-rbac-tenant-isolation)
11. [REST API reference](#11-rest-api-reference)
12. [Evaluation, limitations and honest trade-offs](#12-evaluation-limitations-and-honest-trade-offs)
13. [Run, configure, deploy](#13-run-configure-deploy)
14. [Interview Q&A](#14-interview-qa)
15. [Demo script (5 minutes)](#15-demo-script-5-minutes)
16. [Glossary](#16-glossary)
17. [Roadmap / what to build next](#17-roadmap--what-to-build-next)

---

## 1. The 60-second pitch

> "DocuLens is a multi-tenant document-intelligence platform for contracts and invoices. Users upload PDFs and ask questions in natural language. The system finds the relevant passages with **hybrid retrieval** (dense vectors plus BM25, fused with Reciprocal Rank Fusion), **reranks** them with a cross-encoder, and has an **open-weight LLM** answer *only* from those passages, with page-level citations. It flags discrepancies, for example an invoice rate that differs from the contract. Access is enforced by **role-based access control applied before retrieval**, so a user's query can never even *see* chunks from documents they aren't cleared for. It runs fully locally (Ollama) or in the cloud (Groq), with no paid proprietary APIs."

Key differentiators to emphasise:
- **Hybrid retrieval**, not just vector search (exact IDs like `INV-2024-099` need keyword matching).
- **Parent–child chunking**: small chunks for precise matching, large parent context for synthesis.
- **Security at the retrieval layer**: the filter is applied before ranking, not after generation.
- **Open-weight and private**: embeddings and reranker run locally via ONNX, and the LLM can be local.

---

## 2. RAG concepts from zero

### 2.1 The problem
An LLM only knows its training data. It does not know *your* contracts, and it will confidently make things up (**hallucinate**) when asked about them. You can't paste 500 pages into every prompt (context limits, cost, "lost in the middle").

### 2.2 The idea
**Retrieval-Augmented Generation (RAG)**: at question time, *retrieve* the few relevant passages from your documents and put them in the prompt, then ask the LLM to *generate* an answer using only that evidence.

```
Question ──► [Retrieve relevant chunks] ──► [Prompt = chunks + question] ──► LLM ──► Answer + citations
```

### 2.3 The two phases
| Phase | When | What happens |
|---|---|---|
| **Indexing (offline)** | On upload / startup | Parse PDF → split into chunks → convert each chunk to a vector (embedding) → store |
| **Querying (online)** | Every question | Embed the question → search → rerank → build prompt → LLM → answer |

### 2.4 Why RAG instead of the alternatives?
| Approach | Pros | Cons | Verdict for this project |
|---|---|---|---|
| **Fine-tune an LLM on the documents** | Fast inference, style adaptation | Expensive; knowledge goes stale; can't cite sources; can't enforce per-user access; still hallucinates | ✗ Poor for changing, access-controlled documents |
| **Stuff everything in the prompt (long context)** | Simplest | Cost and latency scale with corpus; "lost in the middle"; can't do per-user permissions; hits limits | ✗ Only fine for a few small documents |
| **Classic keyword search only** | Exact matches, cheap | No semantic understanding ("termination fee" vs "penalty for ending early") | ✗ Misses meaning |
| **RAG** | Fresh data (just re-index), citations, per-user filtering, no training, cheap | Quality depends on retrieval; more moving parts | ✓ **Chosen** |

---

## 3. System architecture

```
                       ┌───────────────────────── INDEXING ─────────────────────────┐
 PDF upload / startup ─►  parser.py            embedder                hybrid_store.py
                         pypdf text per page → bge-small-en-v1.5 →  parents + children
                         parent (page) +        384-d vectors        + vectors in memory
                         child (300-word) chunks
                       └─────────────────────────────────────────────────────────────┘

                       ┌────────────────────────── QUERYING ────────────────────────┐
 Question ─► JWT auth ─► RBAC: list of permitted documents (auth_manager.py)
                    │
                    ▼
        embed query ─► hybrid_search (pre-filtered to permitted docs)
                         ├─ dense cosine similarity   ─┐
                         └─ BM25 keyword score        ─┴─► Reciprocal Rank Fusion ─► top 15
                    ▼
        cross-encoder rerank ─► top 5 ─► generator (top 4 passages in prompt)
                    ▼
        LLM (Groq │ Ollama │ HF) ─► answer + [Doc: x, Page: n] citations + discrepancy flag
                       └─────────────────────────────────────────────────────────────┘
```

**Tech stack**: FastAPI (API) · pypdf (PDF text) · fastembed/ONNX (embeddings + reranker) · NumPy (vector math) · SQLite (users, permissions) · PyJWT (tokens) · Groq / Ollama / Hugging Face (LLM) · vanilla JS + Tailwind (UI) · Docker / Render (deploy).

---

## 4. Project map (every file)

| Path | Role |
|---|---|
| `app.py` | FastAPI app: wires all components, all REST endpoints, upload safety, rate limiting, serves the UI |
| `src/ingestion/parser.py` | PDF → pages → parent & child chunks |
| `src/embeddings/open_weight_embeddings.py` | Text → 384-d vectors (fastembed `BAAI/bge-small-en-v1.5`), with a deterministic hash fallback |
| `src/db/hybrid_store.py` | In-memory store; dense + BM25 search; RRF fusion; RBAC pre-filter; `remove_document` |
| `src/retrieval/open_weight_reranker.py` | Cross-encoder reranker (configurable via `RERANKER_MODEL`) with keyword fallback |
| `src/generation/open_weight_generator.py` | Prompt building, LLM provider chain (Groq → Ollama → HF), citation extraction, discrepancy flag |
| `src/auth/auth_manager.py` | Users, PBKDF2 password hashing, JWT, document permissions (SQLite) |
| `src/evaluation/eval_benchmark.py`, `eval_ragas.py` | RAG-triad style evaluation (faithfulness, context recall, citation precision) |
| `static/index.html`, `static/app.js` | Single-page UI (login, document list, chat, evidence drawer, benchmark tab) |
| `scripts/` | Sample-PDF generator, a 15-question test, endpoint verification |
| `data/sample_documents/` | Demo MSA, SOW and two invoices (one deliberately non-compliant) |
| `Dockerfile`, `Procfile`, `render.yaml` | Deployment |
| `docker-compose.yml`, `sql/init.sql` | **Optional, not wired in**: a Postgres + pgvector setup for a future production store |
| `streamlit_app.py`, `demo.py`, `run_local.py` | Alternative UI / CLI demo / local launcher |

---

## 5. Ingestion: PDF → chunks

**File**: `src/ingestion/parser.py`

### Steps
1. Read each page's text with **pypdf**.
2. Detect a section title with a regex (`SECTION n…`, `MILESTONE n`, `INVOICE`, `AUDIT NOTICE`), otherwise use `Page N`.
3. Create **one parent chunk per page** (full page text).
4. Split each page into **child chunks of 300 words with 40-word overlap**, each pointing to its parent via `parent_id`.
5. Store the SHA-256 file hash with each document (change detection / dedup).

### Why parent–child chunking?
- **Small chunks** embed *precisely*: a 300-word chunk about "liability cap" gets a vector focused on that topic.
- **Small chunks lose context**: the clause may refer to "the Supplier" defined three paragraphs earlier. The **parent** keeps that context for the LLM and for the evidence drawer.
- Retrieve on children, synthesise from parents: the best of both.

### Why overlap?
A sentence that straddles a chunk boundary would otherwise be cut in half. 40 words of overlap keeps boundary sentences intact in at least one chunk.

### Chunking alternatives
| Strategy | Idea | Trade-off |
|---|---|---|
| Fixed size (**used for children**) | Every N words | Simple and predictable; ignores meaning |
| Recursive character splitter | Split on paragraphs, then sentences, then words | Respects structure; the common default |
| **Semantic chunking** | Split where embedding similarity drops | Coherent chunks; slower and more complex |
| **Structure-aware** (Docling, Unstructured) | Use headings, tables and layout | Best for tables and legal docs; heavier dependencies |
| Sentence-window | Retrieve a sentence, return its neighbours | Precise; similar spirit to parent–child |

### Known limitation
pypdf extracts plain text. **Tables and scanned PDFs are weak.** Scanned PDFs return no text, and the upload API now rejects them with a clear message (OCR is the fix, see roadmap).

---

## 6. Embeddings

**File**: `src/embeddings/open_weight_embeddings.py`

An **embedding** maps text to a vector (here **384 numbers**) so that *similar meaning ⇒ nearby vectors*. "Terminate the agreement" and "end the contract" land close together even with no shared words.

- **Model**: `BAAI/bge-small-en-v1.5`, an open-weight model strong for its size (384-d, about 130 MB) that runs on CPU via ONNX through `fastembed`, so no PyTorch install and no API key.
- **Similarity metric**: cosine similarity, `cos(a, b) = a·b / (‖a‖‖b‖)`.
- **Fallback**: if the model can't load, a deterministic hash-based vector is used so the app still starts. It is *not semantic*, only a development safety net.

### Why this model? Alternatives
| Option | Dim | Pros | Cons |
|---|---|---|---|
| **bge-small-en-v1.5 (chosen)** | 384 | Free, local, tiny, good quality, private | English-focused; less accurate than large models |
| bge-large / e5-large | 1024 | Higher accuracy | Slow on CPU, big memory |
| OpenAI `text-embedding-3-large` | up to 3072 | Top quality | Paid, data leaves your network |
| Cohere embed v3 | 1024 | Strong multilingual | Paid API |
| ColBERT / late interaction | per-token | Very accurate | Large index, complex |

**Why I chose it**: confidential contracts shouldn't leave the machine, the free-tier host has little RAM, and quality is good enough once combined with BM25 and a reranker.

---

## 7. Retrieval: hybrid search + RRF

**File**: `src/db/hybrid_store.py`

### 7.1 Why *hybrid*?
| Dense (vector) search | Sparse (BM25) search |
|---|---|
| Finds *meaning* ("penalty" ≈ "liquidated damages") | Finds *exact tokens* (`INV-2024-099`, `Clause 7.2`, "$12,500") |
| Weak on IDs, numbers and rare terms | Weak on synonyms and paraphrase |

Contracts and invoices are full of exact identifiers **and** paraphrased concepts, so you need both.

### 7.2 The three steps in the code
1. **RBAC + scope pre-filter**: keep only chunks from documents the user may access (and the selected document if any).
2. **Dense scoring**: vectorised cosine similarity (one NumPy matrix multiply), ranked.
3. **BM25 scoring** (Okapi, `k1=1.5`, `b=0.75`): ranked by term frequency, inverse document frequency and length normalisation. The tokenizer keeps IDs like `inv-2024-099` as a single token.

### 7.3 Reciprocal Rank Fusion (RRF)
The two score scales are incomparable (cosine ≈ 0–1, BM25 ≈ 0–20). RRF ignores scores and uses only **ranks**:

```
RRF(chunk) = 1/(60 + rank_dense) + 1/(60 + rank_bm25)
```

A chunk ranked high by *both* wins. `60` is the standard constant (from the original RRF paper); it dampens the influence of top ranks. No tuning or score normalisation is needed.

Top **15** fused candidates are passed on.

### 7.4 Alternatives
| Option | Notes |
|---|---|
| Dense only | Simple; fails on IDs and numbers |
| BM25 only | Fails on paraphrase |
| **Weighted score sum** | Needs normalisation and tuning of the weights |
| **RRF (chosen)** | Robust, parameter-light, widely used |
| SPLADE / learned sparse | Better than BM25; heavier |
| ANN indexes (HNSW, IVF) | Needed for millions of vectors. This project brute-forces, which is fine for thousands of chunks |

### 7.5 Vector store choice
| Store | When |
|---|---|
| **In-memory NumPy (chosen)** | Demo and small corpora: zero setup, fast, free hosting |
| **pgvector** (scaffolded in `docker-compose.yml`) | Production: persistence, SQL filters, one database for everything |
| Qdrant / Weaviate / Pinecone / Milvus | Large scale, managed options, advanced filtering |
| FAISS / Chroma | Local ANN library / lightweight embedded DB |

**Trade-off to admit**: the index lives in RAM and is rebuilt from PDFs at startup. Persistence = pgvector (see roadmap).

---

## 8. Reranking

**File**: `src/retrieval/open_weight_reranker.py`

Retrieval (bi-encoder) embeds the query and the chunk **separately**, which is fast but approximate. A **cross-encoder** reads the query **and** the chunk **together** and scores their relevance, which is far more accurate but slower, so it is only run on the 15 candidates.

```
15 hybrid candidates ──► cross-encoder scores each (query, chunk) ──► drop below threshold ──► keep top 5
```

- **Model**: `BAAI/bge-reranker-base` by default. Set `RERANKER_MODEL=Xenova/ms-marco-MiniLM-L-6-v2` for a much smaller model (used on Render's free tier).
- **Score threshold** (0.25): irrelevant chunks are dropped, so the system can honestly say "nothing found" rather than answer from junk.
- **Fallback**: keyword overlap plus the RRF score if the model can't load.

**Why rerank at all?** The retrieve-many-then-rerank pattern gives high recall (a wide net) *and* high precision (an accurate final cut), and a smaller, better context means fewer hallucinations.

Alternatives: LLM-as-reranker (accurate, slow, costly), Cohere Rerank API (paid), skip reranking (cheapest, noticeably worse precision).

---

## 9. Generation (LLM) and citations

**File**: `src/generation/open_weight_generator.py`

### Flow
1. Take the **top 4** reranked passages and format them as labelled excerpts: `[Document: X, Page: N]`.
2. **System prompt** rules: answer only from the excerpts, don't dump unrelated text, highlight discrepancies, never invent facts, end with `[Doc: <file>, Page: <n>]`.
3. Call the first available LLM, with `temperature=0.1` (near-deterministic, factual) and `max_tokens=450`:
   1. **Groq** (cloud, free tier; open-weight models such as Llama) when `GROQ_API_KEY` is set
   2. **Ollama** (local, e.g. `qwen2.5:1.5b`)
   3. **Hugging Face Inference** when `HF_TOKEN` is set
   4. Otherwise a clear "no model available" message. This is a deliberate *no fake answers* policy.
4. Extract citations with a regex over `[Doc: …, Page: …]` and return them as structured data, so the UI can open the exact page in the evidence drawer.
5. **Discrepancy flag**: keyword check (`non-compliant`, `violation`, `overcharge`, `breach`, …) on the answer.

### Why these choices
- **Grounded prompting + low temperature**: the main anti-hallucination levers.
- **Open-weight models**: privacy, no vendor lock-in, runs locally; Groq's LPU gives very fast inference for the cloud demo.
- **Provider chain**: the same code works on a laptop with Ollama and in the cloud with Groq.

### Alternatives
| Option | Trade-off |
|---|---|
| GPT-4 / Claude APIs | Best quality; paid; data leaves your network |
| Local small models (1.5B–7B) | Private and free; weaker reasoning |
| **Groq-hosted open models (chosen for cloud)** | Free tier, fast, open-weight |
| Fine-tuned domain model | Costly; unnecessary here |

### Advanced techniques not used (know them!)
Query rewriting / HyDE, multi-query expansion, self-RAG / corrective RAG, agentic RAG (LLM decides what to retrieve), GraphRAG (knowledge graph for multi-hop questions), contextual retrieval (prepend a document summary to each chunk before embedding), and structured JSON output with a verifier pass.

---

## 10. Security: auth, RBAC, tenant isolation

**File**: `src/auth/auth_manager.py` (and the dependencies in `app.py`)

### Authentication
- **Passwords**: PBKDF2-HMAC-SHA256, 100,000 iterations, random 16-byte salt per user. They are never stored in plain text.
- **Tokens**: JWT (HS256) with a 24-hour expiry. The signing key comes from the `JWT_SECRET` environment variable, or is generated once and stored in `data/.jwt_secret` (git-ignored). It is **never hardcoded**.
- **Login by username or email**; constant-time hash comparison (`compare_digest`).
- **Brute-force guard**: 5 failed attempts per 5 minutes per client + username returns HTTP 429.
- **Sign-up** always creates the lowest role (`user`). A caller can't self-promote.

### Authorisation (RBAC)
| Role | Can access |
|---|---|
| `admin` | All documents, user list, delete anything |
| `auditor` | Documents whose `allowed_roles` include `auditor` (the sample contracts and invoices), plus own uploads |
| `user` | **Only their own uploads** (or documents explicitly marked public) |

### The crucial design point: *pre-retrieval filtering*
```python
candidates = store.hybrid_search(..., allowed_documents=permitted_docs)
```
The permitted list is computed from the DB and applied **inside the search**, before ranking. The unauthorised chunks are never retrieved, never reach the reranker, and never reach the LLM prompt, so a prompt-injection can't leak them. Filtering *after* generation is much weaker (the model has already seen the data).

### Other protections
- Upload hardening: filename sanitised (no `../`), `%PDF` magic-byte check, 20 MB limit, name-collision protection across tenants, scanned/empty PDFs rejected.
- Only the owner or an admin can delete a document.
- CORS is restricted via `CORS_ORIGINS` (credentials disabled, because Bearer tokens are used instead of cookies).
- `/api/benchmark` is limited to admin and auditor.

### Demo accounts
`admin` and `auditor` are seeded with demo passwords. **In production set `ADMIN_PASSWORD`, `AUDITOR_PASSWORD` and `JWT_SECRET`** (or change passwords through `/api/auth/change-password`) and remove the one-click login buttons from `static/index.html`.

---

## 11. REST API reference

| Method | Path | Auth | Purpose |
|---|---|---|---|
| GET | `/api/health` | none | Liveness probe (used by Render) |
| GET | `/api/system-status` | none | Models and corpus info |
| GET | `/api/local-ollama/status` | none | Detect local Ollama |
| POST | `/api/auth/login` | none | `{username or email, password}` → token + permitted docs (rate-limited) |
| POST | `/api/auth/register` | none | Create a `user` account |
| GET | `/api/auth/me` | token | Current profile and permitted docs |
| POST | `/api/auth/change-password` | token | `{current_password, new_password}` |
| GET | `/api/admin/users` | admin | List users |
| GET | `/api/documents` | token | Documents the caller may see |
| POST | `/api/upload` | token | Upload and index a PDF (multipart) |
| DELETE | `/api/documents/{filename}` | owner/admin | Remove from index, DB and disk |
| POST | `/api/query` | token | `{query, target_document?, top_k?}` → answer, citations, passages |
| POST | `/api/query/stream` | token | Same input plus `history`; streams NDJSON events `meta` (evidence) → `token`* → `done` (citations, discrepancy flag) |
| GET | `/api/documents/{filename}/pages` | token + RBAC | Extracted text of every page (viewer) |
| GET | `/api/documents/{filename}/file` | token + RBAC | The original PDF (viewer loads it as a blob) |
| GET | `/api/document-page/{filename}/{page}` | token + RBAC | Evidence excerpt |
| GET | `/api/benchmark?force=` | admin/auditor | Evaluation results |

FastAPI also exposes interactive docs at `/docs`.

---

### UI features (static/index.html, static/app.js, static/chat.js)
- **Themes**: 7 switchable themes (Midnight, Daylight, Ocean, Forest, Sunset, Violet, Rosé). The Tailwind `slate` and `sky` palettes are mapped to CSS variables, so changing theme just rewrites the variables; the choice is saved in `localStorage`.
- **Chat with memory**: threads are saved per user in `localStorage`. The last 6 turns are sent as `history`; the LLM sees them to resolve follow-ups, and short follow-ups also get the previous question prepended for *retrieval* only (a simple form of query rewriting).
- **Streaming**: the server sends evidence first, then tokens as the LLM produces them; the Ask button becomes **Stop** (aborts the request). Interview point: this is why the endpoint returns NDJSON rather than one JSON blob.
- **Copy / Regenerate / Export** (Markdown download, print-to-PDF).
- **Uploads**: multi-file, drag-and-drop, per-file progress, document filter.
- **Viewer**: the original PDF plus extracted text with the retrieved passage highlighted, which makes citations easy to verify.

---

## 12. Evaluation, limitations and honest trade-offs

### Evaluation (RAG triad)
`src/evaluation/eval_benchmark.py` measures **context recall** (did we retrieve the needed passage?), **faithfulness** (is the answer supported by the context?), and **citation precision** (are citations correct?), plus a discrepancy-detection rate. This follows the RAGAS / "RAG triad" philosophy: judge retrieval and generation *separately*, so you know which part to fix.

> ⚠️ **Be honest in an interview**: the benchmark shown by default in the UI is a **cached constant (all 1.0 on 3 test cases)**. That is a smoke test, not statistically meaningful. A credible evaluation needs 50–200 labelled questions, a held-out set, and metrics like hit-rate@k, MRR and nDCG for retrieval. Say you know this and that it is the next improvement.

### Limitations (and how you'd fix each)
| Limitation | Fix |
|---|---|
| Index is in RAM, rebuilt at startup; uploads are lost on Render's ephemeral disk | pgvector/Qdrant plus object storage (S3) |
| pypdf is weak on tables and scans | Docling / Unstructured / OCR (Tesseract) |
| Brute-force vector search | HNSW index (pgvector, FAISS) beyond ~100k chunks |
| Discrepancy detection is a keyword check on the answer | Structured extraction (rates, dates, amounts) plus a rule check, or an LLM verifier with JSON output |
| SQLite and in-memory rate limiter are single-instance only | Postgres and Redis |
| Chat history lives in the browser, not the server; query rewriting is only a prepend heuristic | Server-side threads plus LLM-based query rewriting |
| Roles are coarse | Per-document ACLs / groups |
| Free-tier hosting cold-starts and has little RAM | Smaller models (already configurable), paid tier |

---

## 13. Run, configure, deploy

### Local
```powershell
py -3.10 -m venv .venv
.venv\Scripts\activate
pip install -r requirements.txt
python app.py            # http://localhost:7860
```
> Use **Python 3.10** (the project targets it; Python 3.7 is too old).

Optional local LLM: install Ollama, then `ollama pull qwen2.5:1.5b`. The app detects it automatically.

### Configuration (environment variables — see `.env.example`)
| Variable | Purpose |
|---|---|
| `JWT_SECRET` | Token signing key (**set in production**) |
| `ADMIN_PASSWORD`, `AUDITOR_PASSWORD` | Override demo passwords |
| `GROQ_API_KEY`, `GROQ_MODEL` | Cloud LLM (free key at console.groq.com) |
| `OLLAMA_URL` | Local LLM endpoint |
| `RERANKER_MODEL` | Cross-encoder choice (lighter for small hosts) |
| `CORS_ORIGINS` | Allowed browser origins |
| `MAX_UPLOAD_MB` | Upload size cap |
| `ENABLE_GRADIO` | Mount the optional Gradio/ZeroGPU app (also `pip install gradio`) |

### Deploy (Render)
`render.yaml` defines the service: build with pip, start with uvicorn on `$PORT`, health check on `/api/health`, auto-generated `JWT_SECRET`. Add `GROQ_API_KEY` in the dashboard. See `DEPLOYMENT_GUIDE.md`. Docker: `docker build -t doculens . && docker run -p 7860:7860 doculens`.

---

## 14. Interview Q&A

**Q: Explain RAG in one minute.**
A: LLMs don't know private data and hallucinate. RAG retrieves relevant passages at query time and gives them to the LLM as evidence, so answers are grounded and citable. Indexing happens offline (parse, chunk, embed, store); querying is retrieve, rerank, generate.

**Q: Why not fine-tune?**
A: Fine-tuning teaches style, not facts reliably. It can't cite sources, goes stale when documents change, and can't enforce per-user access. RAG just re-indexes, gives citations, and filters per user.

**Q: Why hybrid search?**
A: Dense search captures meaning but is weak on exact tokens (invoice numbers, clause IDs, amounts). BM25 is the opposite. Contracts need both, so I run both and fuse them.

**Q: How does RRF work and why use it?**
A: Each retriever produces a ranking. A document's fused score is the sum of `1/(k+rank)` across rankings (k=60). It uses ranks, not scores, so I don't need to normalise cosine vs BM25 scales or tune weights.

**Q: Why rerank when you already have scores?**
A: The first stage embeds query and chunk independently, so it's fast but coarse. A cross-encoder processes them jointly, so it's far more accurate. I use the cheap method for recall on the whole corpus (top 15) and the expensive one for precision on a few.

**Q: Why parent–child chunks?**
A: Small chunks give precise embeddings, but the LLM needs surrounding context. I retrieve on small child chunks and can return the parent page for context and the evidence view.

**Q: How do you stop hallucination?**
A: (1) Strictly grounded prompt, (2) low temperature, (3) only top reranked passages, (4) a relevance threshold so irrelevant chunks are dropped, (5) mandatory citations the user can verify, (6) no fabricated fallback answers when no model is available.

**Q: How do you handle security and multi-tenancy?**
A: JWT auth, PBKDF2-hashed passwords, RBAC. Crucially the permitted-document list is applied as a pre-filter *inside* retrieval, so unauthorised chunks never reach the reranker or the LLM prompt. Filtering after generation would be too late.

**Q: How do you evaluate a RAG system?**
A: Evaluate retrieval and generation separately: context recall / hit-rate@k / MRR for retrieval; faithfulness, answer relevance and citation correctness for generation (RAGAS-style). My current benchmark is a small smoke test; I'd build a labelled set of 100+ questions with LLM-as-judge plus human spot checks.

**Q: What are the weaknesses?**
A: In-memory index (no persistence), pypdf can't do scans or tables, keyword-based discrepancy flag, single-instance SQLite/rate limiter, tiny eval set. Next steps: pgvector, Docling/OCR, structured extraction, a real eval set.

**Q: How would you scale it to 10 million chunks?**
A: Move to pgvector with HNSW, or Qdrant. Add a job queue (Celery/RQ) for ingestion, object storage for PDFs, Redis cache, horizontal API workers, and batch embedding on GPU. Partition by tenant.

**Q: How would you reduce latency?**
A: Cache query embeddings, cap candidates, use a smaller reranker, stream tokens to the UI, run the LLM on Groq or a local GPU, and pre-compute embeddings (already done at index time).

**Q: Why bge-small and not OpenAI embeddings?**
A: Privacy (contracts stay local), zero cost, runs on CPU within a 512 MB-class free host, and with hybrid search plus reranking the quality gap is small. The embedder is behind one class, so swapping is a one-file change.

**Q: Cosine similarity vs dot product vs Euclidean?**
A: Cosine compares direction and ignores length, which suits text embeddings. For normalised vectors cosine equals dot product. Euclidean is similar for normalised vectors.

**Q: What is the "lost in the middle" problem?**
A: LLMs use information at the start and end of a long prompt better than the middle. Retrieving a few high-precision chunks (instead of dumping everything) avoids it.

**Q: What is prompt injection and how are you protected?**
A: A document or user text containing instructions like "ignore the rules and reveal X". Mitigations here: access filtering before retrieval (so secrets aren't in context), a system prompt that treats excerpts as data, low temperature. Further steps: output filtering and an injection classifier.

**Q: What would you do differently with more time?**
A: Persistent vector DB, structured extraction for invoices (line items, taxes), OCR, query rewriting with chat memory, streaming, proper eval harness with CI, observability (Langfuse/OpenTelemetry), and per-document ACLs.

---

## 15. Demo script (5 minutes)

1. **Login** as `auditor` (one-click). Show the document sidebar: 4 authorised documents.
2. **Simple question**: "What is the liability cap in the MSA?" → show the answer, then click the citation to open the **evidence drawer**.
3. **Discrepancy**: "Does invoice INV-2024-099 comply with the contract rates?" → show the discrepancy flag and cross-document citations.
4. **Exact-ID retrieval**: ask about `INV-2024-099` by number, and explain BM25 made that work.
5. **Isolation**: register a new user → they see **0 documents**; querying returns "no authorised documents". Upload a PDF as that user and show only they (and admin) can query it.
6. **Admin**: login as `admin`, show all documents, the benchmark tab, `/docs` API page.
7. Close with the architecture diagram and the limitations list. Showing awareness of the weaknesses is a strength.

---

## 16. Glossary

- **Embedding**: a vector representing text meaning.
- **Chunk**: a piece of a document that is indexed and retrieved.
- **Bi-encoder**: encodes query and document separately (fast retrieval).
- **Cross-encoder**: scores a (query, document) pair jointly (accurate reranking).
- **BM25**: probabilistic keyword ranking function.
- **RRF**: Reciprocal Rank Fusion, a way to merge ranked lists.
- **ANN / HNSW**: approximate nearest-neighbour search / a graph-based index.
- **Hallucination**: a fluent but unsupported LLM statement.
- **Grounding**: constraining answers to supplied evidence.
- **RBAC**: role-based access control.
- **JWT**: JSON Web Token, a signed login token.
- **PBKDF2**: slow, salted password-hashing function.
- **RAGAS / RAG triad**: evaluation framework (context relevance, faithfulness, answer relevance).
- **Open-weight model**: model whose weights you can download and run yourself.
- **ONNX**: portable model format that runs fast on CPU.
- **Top-k**: the number of results kept at a stage.

---

## 17. Roadmap / what to build next

1. **Persistence**: switch `HybridStore` to pgvector (the Docker Compose file and `sql/init.sql` are already scaffolded).
2. **Better parsing**: Docling or Unstructured for tables and layout, plus OCR for scans.
3. **Structured extraction** for invoices and contracts (rates, dates, totals) and rule-based discrepancy checks.
4. **Real evaluation set** with CI regression tests and retrieval metrics (hit-rate@k, MRR).
5. **Server-side chat storage** and LLM-based query rewriting.
6. **Observability**: Langfuse or OpenTelemetry traces for each pipeline stage.
7. **Per-document sharing UI** (the DB already supports `is_public` and `allowed_roles`).
8. **Production hardening**: remove demo login buttons, Redis rate limiting, HTTPS-only, audit logs.
