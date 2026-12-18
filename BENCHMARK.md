# TrialPulse Global — Official Head-to-Head Benchmark Report

> **Generated:** `2026-12-18T20:16:30.738Z` | **Mode:** `live-head-to-head` | **Zero-Dependency Node.js 20+**

This benchmark evaluates **TrialPulse Global** (`SubQ Snap 1.3` + `SubQ Savant 1.4 4M` + `SubQ Files API` + Deterministic Verifier) **head-to-head** against:
1. **Okapi BM25 / Keyword RAG** (`k=5`, `k=8`, `k=12`) — both analytical recall and **live constrained inference** using the exact same models.
2. **Window-Truncated Contexts** (`128K`, `200K`, `1M`).
3. **Frontier 1M-Context Competitors** (`Anthropic Claude Sonnet 5.5`, `OpenAI GPT-5.6 Terra`, `Google Gemini 4 Neon`) tested live via OpenRouter on identical clinical corpora.

---

## 1. Executive Head-to-Head Summary

| System / Model | Context Ceiling | UltraMax Single-Pass (`1.92M` tok) | Standard Verifier Pass | NCT Hallucination Rate | Visual Scans/Charts | Cost (Standard) | Warm Cache Chat |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| **TrialPulse Global (SubQ Savant 1.4 + Snap 1.3)** | **4,194,304 (4M)** | **PASS (1,917,419 tok, $0.2047)** | **PASS (100%)** | **0% (0/15)** | **100% (3/3)** | **$0.0351** | **97% hit ($0.00341)** |
| Okapi BM25 Keyword RAG (`k=5`) | Top-5 chunks | **FAIL** (0.3% trials seen) | 0% recall | N/A | **0% (0/3)** | N/A | None |
| Okapi BM25 Keyword RAG (`k=8`) | Top-8 chunks | **FAIL** (0.6% trials seen) | PASS | 0% | **0% (0/3)** | N/A | None |
| Okapi BM25 Keyword RAG (`k=12`) | Top-12 chunks | **FAIL** (1% trials seen) | 50% recall | N/A | **0% (0/3)** | N/A | None |
| Claude Sonnet 5.5 (`anthropic/claude-sonnet-5.5`) | 1,000,000 | **REJECTED (HTTP 400)** | PASS (100% grounded) | 0% (0/8) | 3/3 (costly) | $0.8936 (25.5x cost) | 0% |
| GPT-5.6 Terra (`openai/gpt-5.6-terra`) | 1,050,000 | **REJECTED (HTTP 400)** | TRUNCATED (6,144 cap) | N/A | 3/3 (costly) | $0.6891 (19.6x cost) | 0% |
| Gemini 4 Neon (`google/gemini-4-neon`) | 1,048,576 | **REJECTED (HTTP 400)** | Skipped (HTTP 402 cap) | N/A | Text fallback | N/A | 0% |

### Real-Dollar Cost Shock (Measured Live vs. Official OpenRouter Frontier Rates)

> **Price-Efficiency Shock:** Running **Anthropic Claude Sonnet 5.5 (`$0.8936`)** and **OpenAI GPT-5.6 Terra (`$0.6891` — truncated mid-JSON at `6,144` tokens and failed `10` deterministic clinical safety rules)** on ONE small **`242K`-token Standard medical case** cost **`$1.5827` combined**. In contrast, **TrialPulse Global (`Savant 1.4` + `Snap 1.3`)** audited a **`7.9×` LARGER `1,917,419`-token UltraMax corpus** (`64` records + `3` PNG charts + `1,151` live `ClinicalTrials.gov` trials + `112` `openFDA` labels) plus `260` parallel `Snap 1.3` decisions (`$0` output) for **`$0.2047`** (**`4.4×` cheaper in actual dollars than Claude on a `7.9×` smaller case!**) — and answered a **`100%`-cached `1.93M`-token follow-up chat** for **`$0.0202` (`2¢`)**, bringing the entire `3.84M`-token UltraMax workflow to **`$0.2249` (`22.5¢`)**.

| Exact Tested Clinical Workload | `TrialPulse Global` (`Savant 1.4` + `Snap 1.3`) | `Claude Sonnet 5.5` (`$2/$10`) | `GPT-5.6 Terra` (`$2/$12`) | `Gemini 4 Neon` (`$3/$15`) |
| :--- | :---: | :---: | :---: | :---: |
| **Equal `Standard` Case (LIVE measured, `~242K` tok + 3 PNGs)** | **`$0.0351`** (`PASS`, `0` violations) | `$0.8936` (**`25.5×`**) | `$0.6891` (**`19.6×`**, *TRUNCATED / `10` violations*) | `HTTP 402` budget cap |
| **Real Hospital `MIMIC-IV #10014354` Audit + Warm Chat (`320K` + `327K` tok, 48 files + 2 X-rays)** | **`$0.0472`** (`4.3¢` audit + `0.4¢` chat @ `98%` cache) | `$1.48` (`31.3×`) | `$1.52` (`32.1×`) | `$2.22` (`47.0×`) |
| **`UltraMax` 1-Pass Audit (`1,917,419` in + `17,040` out + `260` Snap gates)** | **`$0.2047`** (`20.5¢`) | `$4.01` (`19.6×`, *HTTP 400*) | `$4.04` (`19.7×`, *HTTP 400*) | `$6.01` (`29.4×`, *HTTP 400*) |
| **1 Warm-Cache `1.93M` Follow-Up Chat (`1,925,255` in / `100%` cached + `394` out)** | **`$0.0202`** (`2¢`) | `$3.85` (`191.2×`) | `$3.86` (`191.2×`) | **`$5.78`** (**`286.7×`**) |
| **`UltraMax` Audit + Warm Chat Combined (`3.84M` tok)** | **`$0.2249`** (`22.5¢`) | `$7.86` (`35.0×`) | `$7.89` (`35.1×`) | **`$11.79`** (**`52.4×`**) |

*(Transparency note: The `Standard` row shows actual live OpenRouter charges; on `1.39M+` UltraMax tokens, all three frontier competitors returned `HTTP 400` context-length overflow. Hypothetical equivalents for `MIMIC-IV` and `UltraMax` use published OpenRouter list rates without cache — even assuming a hypothetical `90%` cache discount on the follow-up chat turn, the `3.84M`-token UltraMax workflow would still cost `$4.39–$6.59` vs. `$0.2249` on TrialPulse, i.e., `19.5×–29.3×` more.)*

---

## 2. Live UltraMax Single-Pass Proof (`1.92M` Tokens) — Breaking the `1M` Ceiling

- **Corpus:** 64 longitudinal records + 3 PNG charts + SFDA guideline + **1,151** live recruiting `ClinicalTrials.gov` protocols + **112** full `openFDA` Boxed-Warning drug labels.
- **SubQ Savant 1.4 Measured Input:** **`1,917,419` tokens** (completion: `17,040` tokens, cost: **`$0.20026`**, total workflow incl. Snap 1.3: **`$0.20469`** vs Sonnet equivalent `$6.0079` -> **`29.4x` cheaper**).
- **Snap 1.3 Parallel Multimodal Triage:** **`260` parallel decisions** evaluated in **`2796 ms`** (**`$0` output tokens**).
- **Verifier & Grounding:** `verifierPassed=true` (after self-repair: `true`) | **`0` hallucinated NCT IDs** | `100%` citation grounding.
- **Warm-Cache Follow-Up Chat on `1,925,255` tokens:** **`1,917,312` cached (`100%` cache hit)** in `16798 ms` for **`$0.02016`** (**`286.7x` cheaper than Sonnet**).

### Live Provider Rejections When Sending the Same UltraMax Corpus

| Frontier Provider & Model | Max Context | Sent Corpus | Live HTTP Status | Exact Provider Rejection Message |
| :--- | :---: | :---: | :---: | :--- |
| Anthropic — **Claude Sonnet 5.5** | 1,000,000 | ~2,596,777 tok | **HTTP 400** | `The total text input size exceeds 8 MB` |
| ↳ *Claude Sonnet 5.5 (1.39M slice check)* | 1,000,000 | ~1,387,552 tok | **HTTP 400** | `This endpoint's maximum context length is 1000000 tokens. However, you requested about 1387552 tokens (1387488 of text input, 64 in the output). Please reduce the length of the input, or use the context-compression plugin to compress your prompt automatically.` |
| OpenAI — **GPT-5.6 Terra** | 1,050,000 | ~2,596,777 tok | **HTTP 400** | `The total text input size exceeds 8 MB` |
| ↳ *GPT-5.6 Terra (1.39M slice check)* | 1,050,000 | ~1,387,552 tok | **HTTP 400** | `This endpoint's maximum context length is 1050000 tokens. However, you requested about 1387552 tokens (1387488 of text input, 64 in the output). Please reduce the length of the input, or use the context-compression plugin to compress your prompt automatically.` |
| Google — **Gemini 4 Neon** | 1,048,576 | ~2,596,777 tok | **HTTP 400** | `The total text input size exceeds 8 MB` |
| ↳ *Gemini 4 Neon (1.39M slice check)* | 1,048,576 | ~1,387,552 tok | **HTTP 400** | `This endpoint's maximum context length is 1048576 tokens. However, you requested about 1387552 tokens (1387488 of text input, 64 in the output). Please reduce the length of the input, or use the context-compression plugin to compress your prompt automatically.` |

---

## 3. Live Equal-Footprint Head-to-Head (`Standard` Corpus + Live BM25 `k=8` Control)

Every model below received the **exact same `Standard` medical corpus** (64 records + 3 PNG charts + live `ClinicalTrials.gov` + `openFDA` + SFDA playbook) and was graded by the exact same deterministic `verifyClinicalOutput` + citation verifier:

| Model / Configuration | Prompt Tokens | Completion Tokens | Latency (ms) | Verifier Result | Safety Violations | Citation Grounding | NCT Hallucinations | Total Cost USD |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| **TrialPulse Global (Snap 1.3 + Savant 1.4 + Verifier)** | 241,936 | 19,521 | 203,417 (Snap: 2527ms) | **PASS** | **0** | **100%** | **0%** | **$0.03510** |
| **TrialPulse Global (`ContextMax`)** | 1,040,518 | 14,186 | 160,292 (Snap: 5078ms) | **PASS** | **0** | **100%** | **0%** | **$0.11531** |
| Claude Sonnet 5.5 (`anthropic/claude-sonnet-5.5`) | 415,046 | 6,349 | 43,770 | PASS | 0 | 100% | 0% | $0.89358 |
| GPT-5.6 Terra (`openai/gpt-5.6-terra`) | 246,155 | 6,144 | 80,872 | TRUNCATED (6,144 cap) | N/A | N/A | N/A | $0.68911 |
| Gemini 4 Neon (`google/gemini-4-neon`) | N/A | N/A | 1,601 | HTTP 402 (Budget cap) | N/A | N/A | N/A | N/A |
| *Savant 1.4 handicapped with BM25 RAG (`k=8`)* | 7,238 | 4,484 | 47,151 | PASS | **0** | 100% | 0% | $0.00297 |
| *Claude Sonnet 5.5 handicapped with BM25 RAG (`k=8`)* | 12,805 | 2,897 | 17,044 | PASS | 0 | 100% | 0% | $0.05458 |
| *GPT-5.6 Terra handicapped with BM25 RAG (`k=8`)* | N/A | N/A | 761 | HTTP 402 (Budget cap) | N/A | N/A | N/A | N/A |
| *Gemini 4 Neon handicapped with BM25 RAG (`k=8`)* | N/A | N/A | 759 | HTTP 402 (Budget cap) | N/A | N/A | N/A | N/A |

> *Note on BM25 `k=8` vs Full-Corpus Screening:* When targeted queries pull the 2026 critical lab and active drug list into `k=8`, models can flag the 3 core drug alerts, yet BM25 still sees only **`0.6%` (`7/1,151`)** of recruiting clinical trials, **`50%` (`3/6`)** of multi-hop Case 2 safety tuples (`16.7%` on `MIMIC-IV`), and **`0%` (`0/3`)** of visual PNG charts/X-rays — whereas **TrialPulse Global** screens **`100%`** with **`max_tokens` omitted** (`19,521` tokens without truncation) at **`19.6x–25.5x` lower cost**.

---

## 4. Real Hospital Case (`MIT PhysioNet MIMIC-IV #10014354`) & 12-Year Case vs BM25 RAG

A multi-hop safety tuple counts as recalled **only if every required cross-file record** (labs + meds + clinical encounter + FDA label) appears together inside `Top-K`:

| Benchmark Case | Method | Cross-File Safety Recall (Patient Only) | Cross-File Safety Recall (Full Corpus) | Visual Scans / Charts Seen | Clinical Trials Screened |
| :--- | :--- | :---: | :---: | :---: | :---: |
| **MIMIC-IV #10014354 (48 files + 3 scans)** | **TrialPulse Global (Full Context + Vision)** | **100.0% (6/6)** | **100.0% (6/6)** | **100% (3/3)** | **100% (80 full)** |
| MIMIC-IV #10014354 (48 files + 3 scans) | Okapi BM25 (`k=5`) | 50% (3/6) | 16.7% (1/6) | 0% (0/3) | 2.5% (2/80) |
| MIMIC-IV #10014354 (48 files + 3 scans) | Okapi BM25 (`k=8`) | 50% (3/6) | 16.7% (1/6) | 0% (0/3) | 5% (4/80) |
| MIMIC-IV #10014354 (48 files + 3 scans) | Okapi BM25 (`k=12`) | 66.7% (4/6) | 33.3% (2/6) | 0% (0/3) | 10% (8/80) |
| **12-Year Renal/Polypharmacy (64 files + 3 charts)** | **TrialPulse Global (Full Context + Vision)** | **100.0% (6/6)** | **100.0% (6/6)** | **100% (3/3)** | **100% (1,151 full)** |
| 12-Year Renal/Polypharmacy (64 files + 3 charts) | Okapi BM25 (`k=5`) | 50% (3/6) | 0% (0/6) | 0% (0/3) | 0.3% (4/1151) |
| 12-Year Renal/Polypharmacy (64 files + 3 charts) | Okapi BM25 (`k=8`) | 50% (3/6) | 50% (3/6) | 0% (0/3) | 0.6% (7/1151) |
| 12-Year Renal/Polypharmacy (64 files + 3 charts) | Okapi BM25 (`k=12`) | 50% (3/6) | 50% (3/6) | 0% (0/3) | 1% (11/1151) |

**Live MIMIC-IV #10014354 Run Telemetry:** `319,510` input tokens | Snap 1.3: `100` decisions in `2717 ms` (`$0` output) | Verifier passed: `true` | Total cost: `$0.04306` (`28.6x` cheaper than Sonnet) | Warm Chat Cache Hit: `98%` (`$0.00419`).

---

## 5. SubQ Files API, Context-Ceiling Coverage & Adversarial Verifier Proof

- **SubQ Files API (`POST /v1/files` -> `status: processed` -> `Savant file_id` read -> cleanup):** `VERIFIED PASS` in `2903 ms`.
- **Adversarial Verifier Sanity Check:** Injected **`10` fabricated NCT IDs** + **`5` illegal `eGFR >= 45` ELIGIBLE trials** + stripped critical FDA Boxed Warnings -> Caught **`10/10`** fake NCTs, **`5/5`** eGFR exclusion violations, and **`9`** Boxed Warning omissions (**`100%` catch rate**).

### Single-Pass Context Window Coverage (2,596,777 Token UltraMax Corpus)

| Context Window | Limit (Tokens) | Fits Full Corpus? | Patient Archive | FDA Boxed Labels | ClinicalTrials.gov Protocols | Total Corpus Coverage |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: |
| 128K Window | 128,000 | **NO (Overflow)** | 100% | 12/112 | 0/1151 | **1%** |
| 200K Window | 200,000 | **NO (Overflow)** | 100% | 19/112 | 2/1151 | **1.7%** |
| 1M Frontier Ceiling (Claude / GPT / Gemini) | 1,000,000 | **NO (Overflow)** | 100% | 112/112 | 18/1151 | **10.3%** |
| SubQ Savant 1.4 (4M Ceiling) | 4,194,304 | **YES** | 100% | 112/112 | 1151/1151 | **100%** |

---

## 6. Reproduce This Benchmark

```bash
# Offline deterministic BM25, context-ceiling & adversarial verifier suite ($0 API cost)
npm run benchmark -- --offline

# Full live head-to-head benchmark (requires SUBQ_API_KEY and optional OPENROUTER_API_KEY in .env)
npm run benchmark
```
