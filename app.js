const LANGUAGES = [
  { code: 'en', name: 'English', domain: 'en.wikipedia.org', title: 'India' },
  { code: 'hi', name: 'Hindi', domain: 'hi.wikipedia.org', title: 'भारत' },
  { code: 'te', name: 'Telugu', domain: 'te.wikipedia.org', title: 'భారతదేశం' },
  { code: 'kn', name: 'Kannada', domain: 'kn.wikipedia.org', title: 'ಭಾರತ' },
];

// Oversampling weights, matching the reference solution's choice (their
// en:3, hi:4, te:4, mai:2 with Maithili's slot given to Kannada instead, to
// match this project's original assignment brief).
const WEIGHTS = { en: 3, hi: 4, te: 4, kn: 2 };
const VOCAB_SIZE = 10000;

// Every file this project is built from, for the "download full project"
// button. Fetched relative to wherever this page is being served (locally or
// on Netlify), so the zip always reflects whatever is actually live — never
// a separately-maintained export that can drift out of sync.
const PROJECT_FILES = [
  'index.html',
  'app.js',
  'bpe.js',
  'tokenizer_viewer.html',
  'README.md',
  'Tokenizer.json',
  'metrics.json',
  'corpus/en.faithful.md',
  'corpus/en.meta.json',
  'corpus/hi.faithful.md',
  'corpus/hi.meta.json',
  'corpus/te.faithful.md',
  'corpus/te.meta.json',
  'corpus/kn.faithful.md',
  'corpus/kn.meta.json',
];

const state = {
  texts: {}, // code -> faithful markdown text
  urls: {}, // code -> source URL actually fetched
  charToId: null,
  idToChar: null,
  mergeMap: null,
  mergeList: null,
  trainedVocabSize: null,
};

const $ = (sel) => document.querySelector(sel);
const log = (msg) => {
  const el = $('#log');
  el.textContent += msg + '\n';
  el.scrollTop = el.scrollHeight;
};

async function downloadProjectSourceZip() {
  const btn = $('#downloadProjectBtn');
  const el = $('#downloadProjectLog');
  el.textContent = '';
  const plog = (msg) => { el.textContent += msg + '\n'; };

  btn.disabled = true;
  try {
    const files = [];
    const missing = [];
    for (const path of PROJECT_FILES) {
      const res = await fetch(path);
      if (!res.ok) {
        missing.push(path);
        continue;
      }
      const bytes = new Uint8Array(await res.arrayBuffer());
      files.push({ name: path, content: bytes });
    }

    if (missing.length) {
      plog(`Note: ${missing.length} file(s) not found at their expected path, skipped: ${missing.join(', ')}`);
    }
    if (!files.length) {
      plog('Nothing to download — none of the expected project files were reachable from this page.');
      return;
    }

    const blob = buildZip(files);
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'tokenizer-project-source.zip';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);

    plog(`Downloaded tokenizer-project-source.zip with ${files.length} file(s).`);
  } catch (err) {
    plog('ERROR: ' + err.message);
  } finally {
    btn.disabled = false;
  }
}

function defaultUrlFor(lang) {
  return `https://${lang.domain}/wiki/${encodeURIComponent(lang.title)}`;
}

function parseWikiUrl(urlStr) {
  const u = new URL(urlStr.trim());
  const m = u.pathname.match(/\/wiki\/(.+)$/);
  if (!m) throw new Error(`URL must look like https://<lang>.wikipedia.org/wiki/<Title> (got "${urlStr}")`);
  return { domain: u.hostname, title: decodeURIComponent(m[1]) };
}

function renderArticleLinks() {
  const rows = LANGUAGES.map((lang) => `
    <tr>
      <td>${lang.name}</td>
      <td><input type="text" class="link-input" data-code="${lang.code}" value="${defaultUrlFor(lang)}"></td>
    </tr>`).join('');
  $('#articleLinks').innerHTML = `
    <div class="table-wrap"><table>
      <thead><tr><th>Language</th><th>Wikipedia URL (editable)</th></tr></thead>
      <tbody>${rows}</tbody>
    </table></div>`;
}

function resetArticleLinks() {
  renderArticleLinks();
}

async function fetchArticle(lang) {
  const url = `https://${lang.domain}/api/rest_v1/page/html/${encodeURIComponent(lang.title)}`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status} fetching ${lang.name} (REST HTML endpoint)`);
  const html = await res.text();
  if (!html || html.length < 200) throw new Error(`Suspiciously short/empty response for ${lang.name} (${lang.title})`);
  return htmlToFaithfulMarkdown(html, lang.domain);
}

async function fetchAll() {
  $('#fetchBtn').disabled = true;
  $('#trainBtn').disabled = true;
  log('Fetching full rendered Wikipedia HTML (Parsoid) and converting to faithful Markdown...');
  try {
    const targets = LANGUAGES.map((lang) => {
      const input = document.querySelector(`.link-input[data-code="${lang.code}"]`);
      const urlStr = (input && input.value.trim()) || defaultUrlFor(lang);
      const { domain, title } = parseWikiUrl(urlStr);
      return { ...lang, domain, title, url: urlStr };
    });
    const results = await Promise.all(targets.map(async (lang) => {
      const markdown = await fetchArticle(lang);
      const units = faithfulUnitCount(markdown);
      log(`  ${lang.name}: ${markdown.length.toLocaleString()} markdown chars, ${units.toLocaleString()} faithful units, from ${lang.url}`);
      return [lang.code, markdown, lang.url];
    }));
    for (const [code, text, url] of results) {
      state.texts[code] = text;
      state.urls[code] = url;
    }
    log('Fetch complete.\n');
    $('#trainBtn').disabled = false;
    $('#downloadCorpusBtn').disabled = false;
    renderCorpusStats();
  } catch (err) {
    log('ERROR: ' + err.message);
    log('Tip: this page must be served over http(s) (not opened as a local file) for the Wikipedia API CORS fetch to work.');
  } finally {
    $('#fetchBtn').disabled = false;
  }
}

function downloadCorpusZip() {
  const files = [];
  for (const lang of LANGUAGES) {
    const text = state.texts[lang.code];
    if (!text) continue; // not fetched yet
    const url = state.urls[lang.code] || defaultUrlFor(lang);
    const units = faithfulUnitCount(text);
    files.push({ name: `corpus/${lang.code}.faithful.md`, content: text });
    const meta = {
      lang: lang.code,
      name: lang.name,
      source_url: url,
      variant: 'wiki_faithful_markdown',
      chars: text.length,
      faithful_units: units,
      weight: WEIGHTS[lang.code],
      unit_policy: 'Counts each contiguous Unicode letter/mark/number run as one unit and each visible non-space punctuation/symbol character as one unit.',
    };
    files.push({ name: `corpus/${lang.code}.meta.json`, content: JSON.stringify(meta, null, 2) });
  }

  const blob = buildZip(files);
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = 'corpus.zip';
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

function renderCorpusStats() {
  const rows = LANGUAGES.map((lang) => {
    const text = state.texts[lang.code] || '';
    const url = state.urls[lang.code] || defaultUrlFor(lang);
    const units = text ? faithfulUnitCount(text) : 0;
    return `<tr><td>${lang.name}</td><td><a href="${url}" target="_blank" rel="noopener">${url}</a></td><td>${text.length.toLocaleString()}</td><td>${units.toLocaleString()}</td><td>${WEIGHTS[lang.code]}&times;</td></tr>`;
  }).join('');
  $('#corpusStats').innerHTML = `
    <div class="table-wrap"><table>
      <thead><tr><th>Language</th><th>Source URL</th><th>Markdown chars</th><th>Faithful units</th><th>Training weight</th></tr></thead>
      <tbody>${rows}</tbody>
    </table></div>`;
}

async function trainAndEvaluate() {
  $('#trainBtn').disabled = true;
  $('#fetchBtn').disabled = true;
  log(`Training character-level BPE (NFKC normalize + Metaspace pretokenizer), target vocab = ${VOCAB_SIZE}, weights=${JSON.stringify(WEIGHTS)}...`);

  await new Promise((r) => setTimeout(r, 0)); // let UI update before heavy work

  const t0 = performance.now();
  const languageTexts = LANGUAGES.map((lang) => ({ text: state.texts[lang.code], weight: WEIGHTS[lang.code] }));
  const { charToId, idToChar, baseVocabSize, words } = buildCharCorpus(languageTexts);
  log(`  Discovered alphabet: ${(baseVocabSize - 1).toLocaleString()} distinct characters + [UNK] = ${baseVocabSize.toLocaleString()} base vocab`);
  log(`  Unique weighted pretoken pieces: ${words.length.toLocaleString()}`);

  const trainer = new BPETrainer(baseVocabSize);
  trainer.addWords(words);
  trainer.trainUntil(VOCAB_SIZE, (done, total) => {
    if (done % 1000 === 0 || done === total) log(`  merges learned: ${done}/${total}`);
  });
  const t1 = performance.now();

  const mergeMap = trainer.mergeMap;
  const mergeList = trainer.mergeList;
  const vocabSize = trainer.vocabSize();
  log(`Training done in ${((t1 - t0) / 1000).toFixed(1)}s. Final vocab size = ${vocabSize.toLocaleString()} (${baseVocabSize.toLocaleString()} base + ${mergeList.length.toLocaleString()} merges).\n`);

  state.charToId = charToId;
  state.idToChar = idToChar;
  state.mergeMap = mergeMap;
  state.mergeList = mergeList;
  state.trainedVocabSize = vocabSize;

  log('Encoding each language and computing faithful-unit ratios...');
  const results = LANGUAGES.map((lang) => {
    const text = state.texts[lang.code];
    const totalTokens = countTokens(text, mergeMap, charToId);
    const totalUnits = faithfulUnitCount(text);
    const ratio = totalTokens / totalUnits;
    log(`  ${lang.name}: tokens=${totalTokens.toLocaleString()} faithfulUnits=${totalUnits.toLocaleString()} ratio=${ratio.toFixed(6)}`);
    return { ...lang, totalTokens, totalUnits, ratio };
  });

  renderResults(results, vocabSize, baseVocabSize);
  $('#fetchBtn').disabled = false;
  $('#trainBtn').disabled = false;
  $('#downloadBtn').disabled = false;
  $('#downloadJsonBtn').disabled = false;
  $('#verifyBtn').disabled = false;
}

function findFirstDiff(a, b) {
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i++) {
    if (a[i] !== b[i]) return i;
  }
  return a.length === b.length ? -1 : len;
}

function verifyRoundTrip() {
  const el = $('#verifyLog');
  el.textContent = '';
  const vlog = (msg) => { el.textContent += msg + '\n'; el.scrollTop = el.scrollHeight; };

  vlog('Encoding then decoding each language\'s full corpus, diffed against its NFKC-normalized form.');
  vlog('(Character-level BPE is only conditionally lossless: it matches for characters seen during\n training, but unlike byte-level BPE it has no universal guarantee. See the OOV test below.)\n');

  const vocabChars = buildVocabChars(state.mergeList, state.idToChar);
  let allOk = true;

  for (const lang of LANGUAGES) {
    const text = state.texts[lang.code];
    const normalized = text.normalize('NFKC');
    const ids = encodeText(text, state.mergeMap, state.charToId);
    const decoded = decodeTokens(ids, vocabChars);
    const diffIdx = findFirstDiff(normalized, decoded);
    if (diffIdx === -1) {
      vlog(`${lang.name}: EXACT MATCH vs NFKC-normalized original  (${ids.length.toLocaleString()} tokens -> ${decoded.length.toLocaleString()} chars)`);
    } else {
      allOk = false;
      vlog(`${lang.name}: MISMATCH at character ${diffIdx}`);
      vlog(`  normalized original: ...${JSON.stringify(normalized.slice(Math.max(0, diffIdx - 20), diffIdx + 20))}...`);
      vlog(`  decoded            : ...${JSON.stringify(decoded.slice(Math.max(0, diffIdx - 20), diffIdx + 20))}...`);
    }
  }

  vlog('');
  vlog(allOk
    ? 'Result: all 4 languages reconstruct exactly against their own (NFKC-normalized) training corpus.'
    : 'Result: at least one language did NOT reconstruct exactly against its own training corpus (see above).');

  vlog('\n--- Out-of-training-corpus test (this is the real limitation of this architecture) ---');
  const oovSamples = {
    'Arabic (no Arabic anywhere in this training corpus)': 'مرحبا بالعالم',
    'Emoji': '🌍🚀',
  };
  for (const [label, sample] of Object.entries(oovSamples)) {
    const ids = encodeText(sample, state.mergeMap, state.charToId);
    const decoded = decodeTokens(ids, vocabChars);
    const unkCount = ids.filter((id) => id === 0).length;
    vlog(`${label}: "${sample}"  ->  decoded "${decoded}"  (${unkCount}/${ids.length} tokens are [UNK] — permanently unrecoverable)`);
  }
}

function downloadVocabulary() {
  const content = vocabToText(state.mergeList, state.trainedVocabSize, state.idToChar);
  const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = 'bpe_vocabulary.txt';
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

function downloadTokenizerJSON() {
  const content = JSON.stringify(vocabToJSON(state.mergeList, state.trainedVocabSize, state.idToChar));
  const blob = new Blob([content], { type: 'application/json;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = 'Tokenizer.json';
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

function renderResults(results, vocabSize, baseVocabSize) {
  const sorted = [...results].sort((a, b) => a.ratio - b.ratio);
  const labelFor = { en: 'X1 (English)', hi: 'X2 (Hindi)', te: 'X3 (Telugu)', kn: 'X4 (Kannada)' };

  const tableRows = results.map((r) => `
    <tr>
      <td>${r.name}</td>
      <td>${labelFor[r.code]}</td>
      <td>${r.totalTokens.toLocaleString()}</td>
      <td>${r.totalUnits.toLocaleString()}</td>
      <td><strong>${r.ratio.toFixed(6)}</strong></td>
      <td>${r.ratio <= 1.2 ? '&#10003; &le; 1.2' : '&#10007; &gt; 1.2'}</td>
    </tr>`).join('');

  const sortedLine = sorted
    .map((r) => `${labelFor[r.code]} = ${r.ratio.toFixed(6)}`)
    .join('  <  ');

  const lowestR = sorted[0];
  const highestR = sorted[sorted.length - 1];
  const spread = highestR.ratio - lowestR.ratio;
  const score = spread === 0 ? Infinity : 1000 / spread;
  const scoreDisplay = Number.isFinite(score) ? score.toFixed(2) : '&infin;';

  const hindi = results.find((r) => r.code === 'hi');
  const hindiPenalty = Math.exp(Math.max(0, hindi.ratio / 1.2 - 1));
  const adjustedScore = Number.isFinite(score) ? score / hindiPenalty : score;
  const adjustedScoreDisplay = Number.isFinite(adjustedScore) ? adjustedScore.toFixed(2) : '&infin;';

  $('#results').innerHTML = `
    <h3>Shared vocabulary actually trained: ${vocabSize.toLocaleString()} tokens (${baseVocabSize.toLocaleString()} base incl. [UNK] + ${(vocabSize - baseVocabSize).toLocaleString()} merges)</h3>
    <div class="table-wrap"><table>
      <thead><tr><th>Language</th><th>Ratio label</th><th>Total Tokens</th><th>Faithful Units</th><th>Ratio (fertility)</th><th>&le; 1.2?</th></tr></thead>
      <tbody>${tableRows}</tbody>
    </table></div>
    <h3>Sorted ratios (ascending)</h3>
    <p class="sorted-line">${sortedLine}</p>
    <h3>Score</h3>
    <p class="sorted-line">Score = 1000 / (Highest X &minus; Lowest X)<br>
    Score = 1000 / (${highestR.ratio.toFixed(6)} [${labelFor[highestR.code]}] &minus; ${lowestR.ratio.toFixed(6)} [${labelFor[lowestR.code]}])<br>
    Score = 1000 / ${spread.toFixed(6)} = <strong>${scoreDisplay}</strong></p>
    <h3>Hindi-adjusted score</h3>
    <p class="sorted-line">hindi_penalty = exp(max(0, Hindi_ratio/1.2 &minus; 1)) = exp(max(0, ${hindi.ratio.toFixed(6)}/1.2 &minus; 1)) = <strong>${hindiPenalty.toFixed(6)}</strong><br>
    hindi_adjusted_score = raw_score / hindi_penalty = ${scoreDisplay} / ${hindiPenalty.toFixed(6)} = <strong>${adjustedScoreDisplay}</strong></p>
  `;
}

renderArticleLinks();

$('#downloadProjectBtn').addEventListener('click', downloadProjectSourceZip);
$('#fetchBtn').addEventListener('click', fetchAll);
$('#resetLinksBtn').addEventListener('click', resetArticleLinks);
$('#downloadCorpusBtn').addEventListener('click', downloadCorpusZip);
$('#trainBtn').addEventListener('click', trainAndEvaluate);
$('#downloadBtn').addEventListener('click', downloadVocabulary);
$('#downloadJsonBtn').addEventListener('click', downloadTokenizerJSON);
$('#verifyBtn').addEventListener('click', verifyRoundTrip);
