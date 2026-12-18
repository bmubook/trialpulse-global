# TrialPulse Global

> **Live Cloud Run Demo (No API Key Required):** **[https://trialpulse-global-5whhqccsoa-uc.a.run.app](https://trialpulse-global-5whhqccsoa-uc.a.run.app)**
>
> Open the live app to inspect **two pre-loaded, verified bilingual (`EN` / `AR RTL`) SubQ Savant 1.4 + Snap 1.3 reports** immediately (`MIT MIMIC-IV #10014354` real hospital case & `12-Year Renal & Polypharmacy` archive) with `$0` API cost — or click **API Key** to supply your own SubQ key (**BYOK**, stored in browser `sessionStorage` only, never saved on the server) and run new audits live.

**Two Clear Jobs for Any Patient Case — Zero Dependencies:**
1. **Audit Medical History & FDA Medication Safety:** Reads full multi-year patient archives (labs, hospital notes, prescriptions, X-rays/charts) together to catch hidden longitudinal organ trends (e.g. kidney decline) and official `openFDA` Boxed-Warning drug interactions.
2. **Match Eligibility Against Worldwide Clinical Trials (Optional):** Compares the patient's labs and active medications against recruiting treatment trials globally on `ClinicalTrials.gov` — or switch with one click to **Audit-Only mode** (records & drug safety without trials). Features a **Clean-Start Multi-Case Manager** for managing 20–200+ isolated patient cases cleanly.

Powered by **SubQ Snap 1.3** (up to `256` parallel decisions + `16` images, `$0` output) and **SubQ Savant 1.4** (`4M` Multimodal Context, `low | high | max` reasoning, Files API, Structured Outputs & Warm Prompt Cache).

> **Research & Clinician-Discussion Aid Only:** TrialPulse Global is NOT a medical diagnostic tool and never issues treatment orders. It helps patients, caregivers, pharmacists, and clinical researchers organize lifetime multi-year records across any timespan, surface official FDA Boxed Warnings and local guidelines, screen recruiting ClinicalTrials.gov eligibility criteria, and prepare a cited **Doctor-Ready Discussion Brief**.

---

## Why 4M Context + 256 Parallel Snap Decisions Matter Here (No RAG / Small Context Can Compete)

1. **Lifetime Longitudinal Records + Radiology Scans + Labs (up to `2,000` files across any timespan in sequential batches):** Governed dynamically by SubQ Savant 1.4's `4,194,304`-token (`4M`) context budget meter while enforcing SubQ's official `50 MiB` per PDF/Word, `10 MiB` per image, and `16` visual scans limits. Critical contraindications happen *between* files separated by years — e.g., eGFR slowly declining from `82` (`2014`) to `27` (`2026`) while a chronic `Metformin` refill continues unchanged, triggering FDA's **Lactic Acidosis Boxed Warning (`eGFR < 30`)**.
2. **ContextMax Full-Protocol Screening (`ClinicalTrials.gov` API v2 + `openFDA` `CC0 1.0`):** Standard keyword/RAG search misses nested exclusion clauses (`eGFR >= 45`, QTc/anticoagulant washouts). TrialPulse supports **Standard (`~259K–350K` tokens)** and **ContextMax (`957K–966K+` real tokens: `540` live recruiting trials + `49+` full openFDA labels + up to `256` parallel Snap decisions in one run)**.
3. **SubQ Files API (`50 MiB` PDF / Word) + Structured JSON + `max` Reasoning:** Low-text scanned PDFs and `.docx`/`.doc` files automatically upload via `POST /v1/files` (`purpose: 'assistants'`), wait until `status === 'processed'`, and attach cleanly via flat `{ type: 'file', file_id }`. Savant 1.4 omits `max_tokens` (preventing reasoning truncation) and enforces `response_format: { type: 'json_object' }` across `low`, `high`, and `max` depths.
4. **Bilingual EN / Arabic RTL + Clean-Start Multi-Case Manager:** Instant per-case bilingual report translation (`POST /api/translate-report`), worldwide `ClinicalTrials.gov` matching or **Audit-Only mode**, isolated per-case storage (`reports/cases/` with Search, Rename, Delete & Report-Grounded Chat fallback), and optional clinic / `SFDA` guideline attachment (`POST /api/archive/protocol`).
5. **Auto-Detected Diagnoses + Strict Clinical vs. AI Telemetry Separation + Guided Onboarding:** Automatically extracts primary diagnoses from patient records (`detectedConditions`) to query relevant worldwide `ClinicalTrials.gov` protocols when no manual filter is entered; isolates Clinical Vitals & the 5 medical report tabs completely from the 6th AI Usage & `Snap 1.3` Telemetry tab; includes a 6-step Interactive First-Run Tour and `21` contextual `!` tooltips in EN & Arabic RTL.

---

## Dual-Brain Agent Architecture (4 Stages)

```text
[Lifetime Patient Archive (Files, PDF/DOCX via Files API, PNG Scans)] + [ClinicalTrials.gov v2 (up to 540)] + [openFDA Labels] + [Local Guideline]
        │
        ▼
  Stage 1: SubQ Snap 1.3 Parallel Multimodal Triage (/v1/systemone, output_tokens: 0, $0 output)
        │  Evaluates up to 256 structured decisions + up to 16 images in ~1.7s
        ▼
  Stage 2: SubQ Savant 1.4 Deep Audit (4,194,304-token window, low/high/max effort, prompt_cache_key)
        │  Cross-examines 957,330 real tokens of records, scans, FDA labels & 540 trial protocols
        ▼
  Stage 3: Deterministic Numeric & NCT Verifier + Second Snap 1.3 Final Safety Gate
        │  Catches missed eGFR<30, Boxed Warnings (warfarin/amiodarone/metformin), or hallucinated NCT IDs
        ▼
  Stage 4: Warm-Cache Self-Repair Loop (reuses immutable prefix via prompt_cache_key)
        └─► Verified Report + Interactive Warm-Cache Chat (99% cached_tokens, 273.1x cheaper!) + Instant EN/AR Translation
```

---

## Official Head-to-Head Benchmark (`SubQ 4M + Snap 1.3` vs `BM25 RAG`, `Claude 5.5`, `GPT-5.6` & `Gemini 4`)

Full reproducible report, verbatim API overflow rejections, and methodology: **[BENCHMARK.md](./BENCHMARK.md)** (`scripts/benchmark.mjs`).

| System / Model | Context Ceiling | UltraMax Single-Pass (`1.92M` tok) | Cross-File Safety Recall (`MIMIC-IV` / `12-Yr`) | Visual Scans/Charts | NCT Hallucinations | Cost (Standard) | Warm Cache Chat |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| **TrialPulse Global (`Savant 1.4` + `Snap 1.3`)** | **4,194,304 (`4M`)** | **PASS (`1,917,419` tok, `$0.2047`)** | **100% (`6/6`)** | **100% (`3/3`)** | **0% (`0/15`)** | **`$0.0351`** | **97–100% (`$0.0034` / `$0.0202` on 1.92M — `286.7x` cheaper)** |
| Okapi BM25 RAG (`k=5` / `k=8` / `k=12`) | Top-K chunks | **FAIL** (`0.3%–1%` trials) | `16.7%–33.3%` (`MIMIC`) / `0%–50%` (`12-Yr`) | **0% (`0/3`)** | N/A | N/A | None |
| Anthropic `Claude Sonnet 5.5` | `1,000,000` | **REJECTED (`HTTP 400`)** | Truncated above `1M` | `3/3` (costly) | `0%` (`0/8`) | `$0.8936` (**`25.5x` cost**) | `0%` |
| OpenAI `GPT-5.6 Terra` | `1,050,000` | **REJECTED (`HTTP 400`)** | Truncated above `1.05M` | `3/3` (costly) | `TRUNCATED` (`6,144` cap) | `$0.6891` (**`19.6x` cost**) | `0%` |
| Google `Gemini 4 Neon` | `1,048,576` | **REJECTED (`HTTP 400`)** | Truncated above `1.048M` | Text fallback | `HTTP 402` budget cap | `N/A` | `0%` |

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

### Key Verified Live Telemetry Highlights (`api.subq.ai` + `ClinicalTrials.gov` + `openFDA`)
- **UltraMax Single-Pass (`1,917,419` input tokens):** Processed 64 records + 3 PNG charts + **1,151** live recruiting `ClinicalTrials.gov` protocols + **112** full `openFDA` Boxed-Warning labels in one pass (`$0.20469`, **`29.4x` cheaper** than Sonnet); **Turn 1 Warm-Cache Chat** hit **`1,917,312 / 1,925,255` cached tokens (`100%` cache hit)** for **`$0.02016`** (**`286.7x` cheaper than Sonnet**).
- **Live Real Hospital Case (`MIT PhysioNet MIMIC-IV #10014354`, 48 files + 2 Chest X-rays + eGFR chart):** `319,510` input tokens, `100` parallel `Snap 1.3` decisions in `2,717 ms` (`$0` output), `verifierPassed: true`, total cost **`$0.04306`** (**`28.6x` cheaper**), `98%` chat cache hit (`$0.00419`).
- **ContextMax (`1,040,518` input tokens):** `verifierPassed: true` for `$0.11531`, `99%` chat cache hit, **`260` parallel `Snap 1.3` decisions** in `2,796 ms` (`$0` output).
- **SubQ Files API & Adversarial Verifier:** `POST /v1/files` -> `processed` -> Savant `file_id` read verified in `2,903 ms`; Adversarial sanity check caught **`10/10`** fabricated NCT IDs + **`5/5`** illegal `eGFR >= 45` trial claims + **`9`** Boxed-Warning omissions (**`100%` catch rate**).

---

## Zero-Dependency Quick Start

- **Requirements:** Node.js `>= 20.0.0` (zero `npm install` packages).
- **License of Public Data:** `ClinicalTrials.gov` (NIH/NLM Public Domain) & `openFDA` (`CC0 1.0 Universal`).

```bash
git clone https://github.com/bmubook/trialpulse-global.git
cd trialpulse-global
cp .env.example .env
# Add your SubQ API key to .env (or configure inside the Settings modal in the UI)
node server.js
# Open http://localhost:4174
```

To run the full test suite and reproduce the head-to-head benchmark:

```bash
# Offline & HTTP test suite (plus live SubQ tests when SUBQ_API_KEY is set and SKIP_LIVE_SUBQ!=1)
npm test

# Offline deterministic BM25, context-ceiling & adversarial verifier benchmark ($0 API cost)
npm run benchmark -- --offline

# Full live head-to-head benchmark (requires SUBQ_API_KEY and optional OPENROUTER_API_KEY in .env)
npm run benchmark
```

## Security & Privacy Highlights

- Loopback-only binding (`127.0.0.1`), `Origin` CSRF guard on mutating routes, strict `Content-Security-Policy` headers, symlink/path-traversal boundary checks on local folder scans, automatic secret redaction, `<bdi>` RTL isolation, and XSS HTML escaping in the UI.
- `.env` and `reports/` are strictly gitignored and never included in repository builds.
