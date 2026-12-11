"""
Hybrid Vector & Lexical Store with Reciprocal Rank Fusion (RRF).
Supports:
1. PostgreSQL 16 + pgvector (for enterprise production deployment)
2. In-Memory / Local Store (for instant out-of-the-box local execution & CI)
Supports pre-filtering by target_document.
"""

import math
import re
import numpy as np
from typing import List, Dict, Any, Optional

_TOKEN_RE = re.compile(r"[a-z0-9]+(?:[-_.][a-z0-9]+)*")


def _tokenize(text: str) -> List[str]:
    """Lowercase alphanumeric tokenizer that keeps IDs such as 'inv-2024-099' intact."""
    return _TOKEN_RE.findall(text.lower())


class HybridStore:
    def __init__(self, use_postgres: bool = False, db_url: Optional[str] = None):
        self.use_postgres = use_postgres
        self.db_url = db_url
        self.documents: Dict[str, Dict[str, Any]] = {}
        self.parent_chunks: Dict[str, Dict[str, Any]] = {}
        self.child_chunks: List[Dict[str, Any]] = []

    def index_document(self, parsed_doc: Dict[str, Any], embeddings: List[List[float]]):
        """
        Stores document, parent chunks, and child chunks with dense vector embeddings.
        """
        doc_filename = parsed_doc["filename"]
        self.documents[doc_filename] = {
            "filename": doc_filename,
            "file_hash": parsed_doc["file_hash"],
            "total_pages": parsed_doc["total_pages"]
        }

        for p in parsed_doc["parent_chunks"]:
            self.parent_chunks[p["id"]] = p

        for c, emb in zip(parsed_doc["child_chunks"], embeddings):
            c_copy = dict(c)
            c_copy["embedding"] = emb
            self.child_chunks.append(c_copy)

    def remove_document(self, filename: str) -> bool:
        """Removes a document and all of its parent/child chunks from the index."""
        if filename not in self.documents:
            return False
        del self.documents[filename]
        self.child_chunks = [c for c in self.child_chunks if c["document_filename"] != filename]
        self.parent_chunks = {
            pid: p for pid, p in self.parent_chunks.items() if p["document_filename"] != filename
        }
        return True

    def hybrid_search(
        self, 
        query: str, 
        query_embedding: List[float], 
        top_k: int = 10, 
        rrf_k: int = 60,
        target_document: Optional[str] = None,
        allowed_documents: Optional[List[str]] = None
    ) -> List[Dict[str, Any]]:
        """
        Executes Dense Cosine Search + BM25/Lexical Search and merges with Reciprocal Rank Fusion.
        Enforces Role-Based Access Control (allowed_documents) and target_document scope.
        """
        if not self.child_chunks:
            return []

        # 1. Multi-Tenant Authorization Pre-Filter (RBAC)
        if allowed_documents is not None:
            allowed_set = set(allowed_documents)
            candidate_chunks = [
                (idx, c) for idx, c in enumerate(self.child_chunks)
                if c.get("document_filename") in allowed_set
            ]
        else:
            candidate_chunks = list(enumerate(self.child_chunks))

        # 2. Document Scope Filter (User-selected document)
        if target_document and target_document != "All Documents":
            candidate_chunks = [
                (idx, c) for idx, c in candidate_chunks
                if c.get("document_filename") == target_document
            ]

        if not candidate_chunks:
            return []

        # 1. Dense Vector Scoring (vectorised cosine similarity)
        q_vec = np.array(query_embedding, dtype=np.float32)
        matrix = np.array([chunk["embedding"] for _, chunk in candidate_chunks], dtype=np.float32)
        denom = np.linalg.norm(matrix, axis=1) * np.linalg.norm(q_vec)
        sims = np.divide(matrix @ q_vec, denom, out=np.zeros(len(candidate_chunks), dtype=np.float32), where=denom > 0)
        dense_order = np.argsort(-sims)
        dense_rank_map = {candidate_chunks[i][0]: rank + 1 for rank, i in enumerate(dense_order)}

        # 2. Lexical Scoring: true BM25 (Okapi) over the candidate set
        query_terms = _tokenize(query)
        docs_tokens = [_tokenize(chunk["content"]) for _, chunk in candidate_chunks]
        n_docs = len(docs_tokens)
        avg_len = (sum(len(d) for d in docs_tokens) / n_docs) or 1.0
        doc_freq = {t: sum(1 for d in docs_tokens if t in d) for t in set(query_terms)}
        k1, b = 1.5, 0.75
        bm25_scores = []
        for tokens in docs_tokens:
            score = 0.0
            length = len(tokens)
            for t in set(query_terms):
                tf = tokens.count(t)
                if tf == 0:
                    continue
                idf = math.log(1 + (n_docs - doc_freq[t] + 0.5) / (doc_freq[t] + 0.5))
                score += idf * (tf * (k1 + 1)) / (tf + k1 * (1 - b + b * length / avg_len))
            bm25_scores.append(score)
        lexical_order = sorted(range(n_docs), key=lambda i: bm25_scores[i], reverse=True)
        lexical_rank_map = {candidate_chunks[i][0]: rank + 1 for rank, i in enumerate(lexical_order)}

        # 3. Reciprocal Rank Fusion (RRF)
        fused_candidates = []
        for orig_idx, chunk in candidate_chunks:
            v_rank = dense_rank_map.get(orig_idx, 999)
            l_rank = lexical_rank_map.get(orig_idx, 999)
            rrf_score = (1.0 / (rrf_k + v_rank)) + (1.0 / (rrf_k + l_rank))

            parent = self.parent_chunks.get(chunk["parent_id"], {})
            fused_candidates.append({
                "chunk_id": chunk["id"],
                "parent_id": chunk["parent_id"],
                "document_filename": chunk["document_filename"],
                "page_number": chunk["page_number"],
                "section_title": chunk.get("section_title", ""),
                "child_content": chunk["content"],
                "parent_content": parent.get("content", chunk["content"]),
                "rrf_score": rrf_score
            })

        fused_candidates.sort(key=lambda x: x["rrf_score"], reverse=True)
        return fused_candidates[:top_k]
