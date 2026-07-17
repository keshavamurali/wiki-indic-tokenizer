# Multilingual BPE Tokenizer — India Wikipedia Articles

A single shared 10,000-token BPE tokenizer trained on the "India" Wikipedia article in four languages — **English, Hindi, Telugu, Kannada** — built as a self-contained, client-side web app (no build step, no backend). Everything runs live in the browser: fetching, training, evaluating, verifying, and inspecting the tokenizer.

This project's methodology follows the  reference solution for the same assignment (which used Maithili instead of Kannada); see [Relationship to the reference solution](#relationship-to-the-reference-solution) below for the full comparison and the two real bugs that were found and fixed while validating against it.

## Files

| File | Purpose |
|---|---|
| `index.html` | The app UI — fetch, train, results, download, verify panels |
| `bpe.js` | The tokenizer engine: HTML→Markdown converter, NFKC/Metaspace pretokenizer, character-level BPE trainer, encode/decode, vocab export |
| `app.js` | Orchestration: wires the UI to the engine, computes ratios/score, renders results |
| `tokenizer_viewer.html` | Standalone page that loads `Tokenizer.json` and displays it as a searchable, paginated table (vocabulary + merges) |
| `Tokenizer.json` | The exact trained tokenizer produced by the run reported below (vocab + merges, in the custom JSON schema documented in [Custom JSON format](#custom-json-format-and-encoder-code)) |
| `metrics.json` | Token counts, faithful-unit counts, ratios, spread, raw score, and Hindi-adjusted score for the exact run below — a static, always-available record independent of re-running the app |
| `corpus/*.faithful.md` | The exact Markdown text (per language) that `Tokenizer.json` was trained on and `metrics.json` was computed from — not a live re-fetch, a frozen snapshot |
| `corpus/*.meta.json` | Per-language metadata: source URL, character count, faithful-unit count, training weight |

Together, `Tokenizer.json` + `corpus/*.faithful.md` + `bpe.js` let anyone reproduce every number in `metrics.json` **offline, with no network access and no re-training** — see [Reproducing the reported numbers](#reproducing-the-reported-numbers).

## How to run

Fetching requires the page to be served over `http(s)://`, **not** opened directly as a local file (`file://`) — browsers block `fetch()` from `file://` origins for security, which shows up as a generic "Failed to fetch" error with no indication of the real cause. Serve the folder locally, e.g.:

```bash
npx serve .
# or
python3 -m http.server
```

Then open `http://localhost:<port>/index.html` and, in order:

1. **Fetch source articles** — click "Fetch Articles" (or edit a language's URL first to point at a different article). Once fetched, "Download Corpus (corpus.zip)" becomes available — a single ZIP containing every language's `.faithful.md` and `.meta.json`, ready to save locally.
2. **Train tokenizer & compute ratios** — click "Train & Evaluate". Takes roughly 30–60 seconds in-browser (fetches ~1.6MB of combined Markdown across four languages, then runs ~9,600 BPE merges).
3. **Results** — view the per-language table, sorted ratios, score, and Hindi-adjusted score. Download the vocabulary as `.txt` or `Tokenizer.json`, or open the live viewer.
4. **Verify round-trip reconstruction** — click "Verify Round-Trip" to confirm each language's corpus reconstructs exactly, and to see a live demonstration of the `[UNK]` limitation on out-of-training-corpus text (Arabic, emoji).

## Methodology

### Corpus: "faithful" Markdown, not clipped prose

Each article is fetched as **full rendered HTML** (Parsoid, via Wikipedia's REST `page/html` endpoint — the same endpoint MediaWiki's own tools use) and converted to Markdown by a hand-written DOMParser-based converter (`htmlToFaithfulMarkdown` in `bpe.js`). Unlike a plain-text extraction, this preserves:

- Links (`[text](url)`), converted to absolute URLs
- Images (`![alt](src)`)
- Tables (pipe-delimited Markdown tables)
- Category tags (MediaWiki's `mw:PageProp/Category` `<link>` elements, rendered as visible `Category: ...` lines)
- Citations, superscript references, blockquotes, code blocks, headings, lists

Only `<script>`, `<style>`, and `<meta>` are stripped. This is a deliberate choice: a tokenizer's compression ratio measured against clipped, clean prose doesn't reflect how it performs on the kind of markup-heavy text a real ingestion pipeline actually encounters.

### Tokenizer: character-level BPE (not byte-level)

- **Normalizer**: NFKC (Unicode canonical/compatibility normalization) — `text.normalize('NFKC')`.
- **Pretokenizer**: Metaspace. Each literal space becomes a visible `▁` marker prefixed onto the following piece; every other character — including newlines and tabs — stays literal, so paragraph breaks and repeated spaces round-trip exactly (verified against naive whitespace-collapsing alternatives).
- **Base vocabulary**: not a fixed byte range. It's whatever distinct Unicode characters actually appear in the (weighted) training corpus, plus one reserved `[UNK]` token. In a representative run this was 365 (364 real characters + `[UNK]`).
- **Merges**: a from-scratch, incremental pair-count BPE trainer (`BPETrainer` in `bpe.js`) — avoids the O(vocab_size × corpus_length) cost of a naive full-rescan-per-merge approach, since the training corpus here is over 1.6M characters combined.
- **Vocab size**: 10,000 total (base characters + merges).

**This is a deliberate departure from a byte-level design** (which the assignment's earlier iterations used). Byte-level BPE is *unconditionally* lossless — its base vocabulary is all 256 possible byte values, so any input, in any script, is always representable. Character-level BPE is only *conditionally* lossless: a character never seen during training has no representation and decodes back as `�` (U+FFFD) via `[UNK]`, permanently. The "Verify Round-Trip" panel demonstrates this directly — exact reconstruction against each language's own training corpus, but data loss on Arabic or emoji text the tokenizer was never trained on. This tradeoff exists because Devanagari/Telugu/Kannada characters cost 3 bytes each in UTF-8, so byte-level BPE "taxes" a shared vocab budget just reassembling whole characters before it can build any real subword structure — character-level avoids that tax at the cost of universal coverage.

### Training: weighted oversampling

Each language's frequency counts are scaled by a fixed weight before training, rather than reserving guaranteed vocabulary capacity for one language first:

```
English: ×3   Hindi: ×4   Telugu: ×4   Kannada: ×2
```

This is  equivalent to duplicating a language's training file that many times (verified concretely: a word occurring twice in a weight-3 text gets frequency 6, matching what duplication would produce), but implemented as a frequency multiplier instead of actually copying megabytes of text in memory.

### Metrics

**Faithful unit** — the denominator for the compression ratio: one contiguous run of Unicode letters/marks/numbers, *or* one individual non-space punctuation/symbol character counted separately:

```
[\p{L}\p{M}\p{N}]+ | [^\s\p{L}\p{M}\p{N}]
```

This is stricter than a plain word count — Markdown syntax (`[`, `]`, `(`, `)`, table pipes) contributes many single-character units, which is why ratios land well below 1.0 rather than above it.

**Fertility ratio** = `Total Tokens / Total Faithful Units`, per language.

**Score**:
```
Score = 1000 / (Highest ratio − Lowest ratio)
```

**Hindi-adjusted score** (an additional check specific to this assignment):
```
hindi_penalty = exp(max(0, Hindi_ratio / 1.2 − 1))
hindi_adjusted_score = raw_score / hindi_penalty
```
The penalty is 1.0 (no adjustment) whenever Hindi's ratio is at or below 1.2.

## Results

These are the exact numbers for the run captured in `Tokenizer.json`, `metrics.json`, and `corpus/*.faithful.md` — not a live re-fetch, and not a clipped or private corpus (full faithful-Markdown conversion of the public, live Wikipedia REST API response for each article; source URLs are recorded in each `corpus/*.meta.json`).

| Language | Tokens | Faithful Units | Ratio | ≤ 1.2? |
|---|---:|---:|---:|:---:|
| English | 111,975 | 193,938 | 0.5774 | ✓ |
| Hindi | 51,181 | 90,398 | 0.5662 | ✓ |
| Telugu | 24,422 | 37,583 | 0.6498 | ✓ |
| Kannada | 11,959 | 13,349 | 0.8959 | ✓ |

Sorted: Hindi < English < Telugu < Kannada.

```
Score = 1000 / (0.8959 − 0.5662) = 1000 / 0.3297 = 3033.08
hindi_penalty = exp(max(0, 0.5662/1.2 − 1)) = 1.000000
hindi_adjusted_score = 3033.08
```

Vocabulary breakdown in this run: 10,000 total = 365 base (364 characters + `[UNK]`) + 9,635 merges.

A **fresh** "Fetch Articles" → "Train & Evaluate" run in the browser will likely produce slightly different numbers, since Wikipedia articles are live and get edited between fetches — this is inherent to using a real, public, live corpus rather than a private/frozen one, and is disclosed here rather than hidden. The numbers *reported above* are not subject to that drift: they're reproducible exactly, offline, from the files in this repository (see next section).

## Reproducing the reported numbers

`Tokenizer.json`, `corpus/*.faithful.md`, and `bpe.js`'s encoder together are sufficient to reproduce every number in `metrics.json` exactly no dependency on Wikipedia's current live content. This was verified directly (not just claimed): loading `Tokenizer.json` and each `corpus/*.faithful.md` file fresh, re-running `countTokens()` and `faithfulUnitCount()` from `bpe.js` against them, and diffing against `metrics.json`:

```
en: recomputed tokens=111975 units=193938  — matches metrics.json exactly
hi: recomputed tokens=51181  units=90398   — matches metrics.json exactly
te: recomputed tokens=24422  units=37583   — matches metrics.json exactly
kn: recomputed tokens=11959  units=13349   — matches metrics.json exactly
```

To do this yourself: serve this folder over `http(s)` (see [How to run](#how-to-run)), open the browser console, and run:

```js
const tok = await (await fetch('Tokenizer.json')).json();
const mergeMap = new Map();
for (const m of tok.merges) mergeMap.set(m.a + ',' + m.b, { rank: m.rank, newId: m.id });
const charToId = new Map();
for (let id = 1; id < tok.base_vocab_size; id++) charToId.set(tok.tokens[id].text, id);

const text = await (await fetch('corpus/hi.faithful.md')).text();
console.log(countTokens(text, mergeMap, charToId), faithfulUnitCount(text));
// -> 51181 90398, matching metrics.json's "hi" entry
```

(`countTokens` and `faithfulUnitCount` are defined in `bpe.js`, already loaded by `index.html`/`tokenizer_viewer.html`.)

## Faithfulness: what's guaranteed and what isn't

The design goal is: `decode(encode(text))` reproduces `text` for any text drawn from the training corpus. This was verified two ways:

1. **Exact match against NFKC-normalized text**: confirmed for all four languages — encoding and decoding a language's own full corpus reproduces it exactly, character for character, after NFKC normalization.
2. **A stricter check** — do the *non-whitespace* characters match the **raw, non-normalized** original — was also tested directly, and **it does not fully hold**. Root cause, precisely isolated: NFKC normalization itself decomposes the DOUBLE PRIME character `″` (U+2033, used in geographic coordinates like `28°36′50″N`, present in every language's India infobox) into two separate PRIME characters `′′` (U+2032 ×2) — confirmed identical in both JavaScript's `.normalize('NFKC')` and Python's `unicodedata.normalize('NFKC', ...)`. This is universal Unicode behavior, not a bug in this codebase, and it isn't specific to this implementation — the reference solution's own corpus contains the identical two occurrences of `″` in its English, Hindi, and Telugu source files, and its tokenizer (which also normalizes with NFKC) would decompose them the same way.

So: round-trip fidelity is exact modulo NFKC normalization, and NFKC normalization has a small, fully-understood, unavoidable cost to strict non-whitespace faithfulness — inherited from the choice to normalize with NFKC in the first place, not introduced by this port.

## Relationship to the reference solution

This project's methodology (corpus philosophy, tokenizer architecture, weighting, metric, and score formulas) was  aligned with the reference solution, which used Python + HuggingFace's `tokenizers` library, `BeautifulSoup`/`markdownify` for HTML→Markdown conversion, and Maithili as its fourth language (substituted here with Kannada, per this assignment's original brief).


1. **URL over-encoding**: JavaScript's native `URL` API always percent-encodes non-ASCII path segments when resolving a relative link, while Python's `urljoin` (used by the reference) preserves literal Unicode text. Every internal wiki-link to a Devanagari/Telugu/Kannada-titled page was getting inflated roughly 9× (`%E0%B2%A8%E0%B2%B5...` instead of `ನವದೆಹಲಿ`) — confirmed via a direct count: 6,255 `%` characters in one language's converted output versus 62 in the reference's real corpus for the same article. **Fix**: replaced `new URL(...).href` resolution with plain string concatenation for relative links.
2. **Nested-table double-counting**: `table.querySelectorAll('tr')` matches every *descendant* `<tr>`, including rows belonging to a nested `<table>` sitting inside a cell — common in Wikipedia infoboxes (flag+emblem side by side, multi-script names, etc.). Those nested rows were being rendered once as part of the containing cell's own recursive conversion, and a second time as top-level rows of the outer table. **Fix**: added `directRows()`, which only collects a table's own direct `<tr>` children (via direct `<tbody>`/`<thead>`/`<tfoot>` children), not descendant rows from nested tables.

After both fixes, re-running against the real reference numbers (Kannada substituted for Maithili in both):

| Language | This port (tokens / units / ratio) | Reference (tokens / units / ratio) |
|---|---|---|
| English | 111,975 / 193,938 / 0.5774 | 112,434 / 186,426 / 0.6031 |
| Hindi | 51,181 / 90,398 / 0.5662 | 51,795 / 88,359 / 0.5862 |
| Telugu | 24,422 / 37,583 / 0.6498 | 24,418 / 36,292 / 0.6728 |
| Kannada | 11,959 / 13,349 / 0.8959 | 11,789 / 12,293 / 0.9590 |

Token counts now agree within 0.02–1.4%, faithful-unit counts within 2–9%, and the **ranking of all four languages is identical** in both (Hindi lowest, then English, then Telugu, then Kannada highest). The remaining small gaps are expected and not further "bugs" to chase — they come from a different (not byte-identical) HTML→Markdown converter than Python's `markdownify`, a different BPE trainer implementation than HuggingFace's Rust-based one (which may break ties between equal-frequency merge candidates differently), and ordinary Wikipedia content drift between the two fetches.

## Custom JSON format and encoder code

`Tokenizer.json` is a custom schema, not HuggingFace's `tokenizer.json` format — it doesn't carry a vocab list alone, since that would be insufficient to reproduce anything:

```json
{
  "vocab_size": 10000,
  "base_vocab_size": 365,
  "merge_count": 9635,
  "metaspace_marker": "▁",
  "tokens": [
    { "id": 0, "text": null, "isUnk": true },
    { "id": 1, "text": "\t" },
    { "id": 365, "text": "...merged multi-character string..." }
  ],
  "merges": [ { "rank": 0, "a": 18, "b": 7, "id": 365 } ]
}
```

The actual encoder — `nfkcNormalize`, `metaspacePretokenize`, `encodeCharToken`/`encodeText`, `decodeTokens`, `countTokens`, `faithfulUnitCount` — lives in `bpe.js` and is loaded by both `index.html` and `tokenizer_viewer.html`. Given `Tokenizer.json` and this code, encoding and decoding are fully specified: reconstruct `mergeMap` from `merges`, reconstruct `charToId` from `tokens[1..base_vocab_size]`, then call `encodeText(text, mergeMap, charToId)` / `decodeTokens(ids, vocabChars)` exactly as `app.js` does. This is exactly what the [reproduction check](#reproducing-the-reported-numbers) above does, using nothing but this file and this code.

## Regenerating everything (Tokenizer.json, corpus, metrics.json)

`Tokenizer.json` and the corpus snapshot must be regenerated **together** from the same run — `Tokenizer.json` trained on text that doesn't match `corpus/*.faithful.md` would make the reproduction check in the previous section fail, exactly as it should. To refresh both after a new training run in the browser:

1. Click "Fetch Articles" (step 1) — this enables a **"Download Corpus (corpus.zip)"** button right away, since the corpus doesn't depend on training. Click it to download a `corpus.zip` containing `corpus/<code>.faithful.md` and `corpus/<code>.meta.json` for all four languages, built with a small dependency-free ZIP writer in `bpe.js` (`buildZip`) — verified to produce a standard, valid archive (every entry's CRC32 checksum checks out under Python's `zipfile`, readable by any ordinary unzip tool). Extract it into this folder, replacing the existing `corpus/` directory.
2. Click "Train & Evaluate" (step 2), then "Download Tokenizer (Tokenizer.json)" — this always reflects whatever was just fetched and trained in that session, independent of the file on disk (verified: pointing the English link at a different article and retraining produces a visibly different `Tokenizer.json` than what's saved here). Replace `Tokenizer.json` with the downloaded file.
3. Update `metrics.json` with the new token counts, faithful units, ratios, spread, score, and Hindi-adjusted score shown in the Results panel (or recompute them from the new `corpus.zip` + `Tokenizer.json` using the snippet in [Reproducing the reported numbers](#reproducing-the-reported-numbers)) — there's no dedicated download button for this one file, since it's a handful of numbers already visible in the Results panel to copy over.

## Deploying (e.g. to Netlify)

This is a fully static site — upload `index.html`, `app.js`, `bpe.js`, `tokenizer_viewer.html`, `Tokenizer.json`, `metrics.json`, and `corpus/` as-is. No build step, no environment variables, no server-side code. Once deployed over `https://`, the main app's live Wikipedia fetching, the tokenizer viewer's `fetch('Tokenizer.json')`, and the offline reproduction check (fetching `corpus/*.faithful.md` and `metrics.json`) all work exactly as they do locally over `http://`.

## Submission checklist

| Requirement | Where it's satisfied |
|---|---|
| No clipped page, no hidden/private corpus | Full faithful-Markdown conversion (not clipped prose) of the live, public Wikipedia REST API response; source URLs recorded in `corpus/*.meta.json` |
| Reproducibility | `Tokenizer.json` + `corpus/*.faithful.md` + `bpe.js` reproduce every number in `metrics.json` exactly offline — verified directly, see [Reproducing the reported numbers](#reproducing-the-reported-numbers) |
| The exact tokenizer file | `Tokenizer.json` |
| Code / clear method used to build it | `bpe.js` + `app.js`, documented under [Methodology](#methodology) |
| The exact Wikipedia corpus extraction process | Process documented under [Methodology](#methodology); actual extracted snapshots in `corpus/*.faithful.md` with per-language `meta.json` |
| Token counts for all four languages | `metrics.json` (`token_counts`) and the live Results table |
| Fertility ratios | `metrics.json` (`ratios`) and the live Results table |
| Raw score calculation | `metrics.json` (`spread`, `score`) and the live Results panel, formula shown in full |
| A live widget/notebook to inspect or download the tokenizer | `index.html` (live fetch/train/verify) + `tokenizer_viewer.html` (searchable vocab/merge browser) + download buttons |
| Encoder code for a custom JSON format | `bpe.js`, see [Custom JSON format and encoder code](#custom-json-format-and-encoder-code) |
