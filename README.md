# TrialPulse Global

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

## Verified Live SubQ Max-Capabilities Benchmarks (Measured on Live Run)

Measured end-to-end against `https://api.subq.ai` in **`ContextMax`** mode (`scale: "contextmax"`) with live `ClinicalTrials.gov` (`540` recruiting trials: `201` Saudi + global specialties) and `openFDA` (`49` full Boxed-Warning labels) + the bundled 64-record / 3-PNG-chart sample case + live `Files API` and `reasoning_effort: "max"` verification:

| Metric | Measured Result |
| :--- | :--- |
| **SubQ Files API (`POST /v1/files` + `file_id` read + cleanup)** | **Verified (`status: processed` -> read exact token via Savant)** |
| **Savant 1.4 `reasoning_effort: "max"` + Structured JSON** | **Verified live (`max_tokens` omitted)** |
| **Snap 1.3 Parallel Multimodal Triage (`256` decisions + `3` PNGs)** | **`1,699 ms`** (`$0` output tokens) |
| **Snap 1.3 Final Safety Audit Gate (`4` decisions)** | **`668 ms`** (`260` total Snap decisions in **`2,367 ms`**, `$0` output tokens) |
| **Savant 1.4 ContextMax Corpus Size** | **`957,330` input tokens** / **`20,664` completion tokens** (`$0.106065`) |
| **Deterministic Numeric & Anti-Hallucination Verifier** | **`verifierPassed: true`** |
| **Warm-Cache 966K Follow-Up Chat (Turn 1)** | **`957,312` / `966,090` tokens (`99%` cache hit) • `$0.010633` vs `$2.9037` (`273.1x` cheaper than Sonnet!)** |
| **Total ContextMax Workflow Cost** | **`$0.110317` (`28.8x` cheaper than Sonnet baseline)** |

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

To run the full test suite (offline unit & HTTP checks, or live SubQ Max Capabilities tests when `.env` has `SUBQ_API_KEY`):

```bash
npm test
```

## Security & Privacy Highlights

- Loopback-only binding (`127.0.0.1`), `Origin` CSRF guard on mutating routes, strict `Content-Security-Policy` headers, symlink/path-traversal boundary checks on local folder scans, automatic secret redaction, `<bdi>` RTL isolation, and XSS HTML escaping in the UI.
- `.env` and `reports/` are strictly gitignored and never included in repository builds.
