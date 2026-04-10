#!/usr/bin/env node
/**
 * Retrieve recent & highly-cited quantum error correction papers.
 *
 * Strategy:
 *   1. Semantic Scholar Academic Graph API  — primary source (has citation counts,
 *      works well, free tier: 100 req/5 min unauthenticated).
 *   2. arXiv Atom API (fallback / supplement) — for papers not on S2 or if S2
 *      is unavailable.
 *
 * Outputs a formatted table and saves JSON to
 * /workspace/quantum_error_correction_papers.json
 */

'use strict';

const https = require('https');

// ---------------------------------------------------------------------------
// HTTP helper — simple GET with retries on 429 / transient errors
// ---------------------------------------------------------------------------
function httpGet(url, extraHeaders = {}) {
  return new Promise((resolve, reject) => {
    const headers = {
      'User-Agent': 'arxiv-research-query/1.0 (educational use)',
      ...extraHeaders,
    };

    const attempt = (retriesLeft, delayMs) => {
      https.get(url, { headers }, (res) => {
        let body = '';
        res.on('data', (c) => (body += c));
        res.on('end', () => {
          if (res.statusCode === 200) {
            resolve(body);
          } else if ((res.statusCode === 429 || res.statusCode >= 500) && retriesLeft > 0) {
            console.error(`  HTTP ${res.statusCode} — retry in ${delayMs / 1000}s (${retriesLeft} left)…`);
            setTimeout(() => attempt(retriesLeft - 1, delayMs * 2), delayMs);
          } else {
            reject(new Error(`HTTP ${res.statusCode} from ${url}`));
          }
        });
      }).on('error', (err) => {
        if (retriesLeft > 0) {
          console.error(`  Network error — retry in ${delayMs / 1000}s: ${err.message}`);
          setTimeout(() => attempt(retriesLeft - 1, delayMs * 2), delayMs);
        } else {
          reject(err);
        }
      });
    };

    attempt(5, 5_000);
  });
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

// ---------------------------------------------------------------------------
// Semantic Scholar API
// ---------------------------------------------------------------------------
const S2_BASE = 'https://api.semanticscholar.org/graph/v1';

const S2_PAPER_FIELDS =
  'paperId,externalIds,title,abstract,authors,year,publicationDate,' +
  'citationCount,influentialCitationCount,referenceCount,' +
  'publicationTypes,venue,openAccessPdf,fieldsOfStudy';

async function searchSemanticScholar(query, limit = 20) {
  const encoded = encodeURIComponent(query);
  const url = `${S2_BASE}/paper/search?query=${encoded}&limit=${limit}&fields=${S2_PAPER_FIELDS}`;
  console.log(`Semantic Scholar search: ${url}\n`);
  const body = await httpGet(url);
  return JSON.parse(body);
}

async function searchSemanticScholarRecent(query, limit = 20) {
  // S2 doesn't expose date-sort on the free search endpoint,
  // so we fetch a larger pool and sort client-side.
  const encoded = encodeURIComponent(query);
  const url = `${S2_BASE}/paper/search?query=${encoded}&limit=100&fields=${S2_PAPER_FIELDS}`;
  console.log(`S2 large pool fetch (for recency sort): ${url}\n`);
  const body = await httpGet(url);
  const result = JSON.parse(body);
  const papers = (result.data || []).filter((p) => p.publicationDate);
  papers.sort((a, b) => (b.publicationDate > a.publicationDate ? 1 : -1));
  return { ...result, data: papers.slice(0, limit) };
}

// ---------------------------------------------------------------------------
// arXiv Atom API (fallback only — used if S2 fails)
// ---------------------------------------------------------------------------
const { parseStringPromise } = require('xml2js');

async function queryArxiv(query, maxResults = 20) {
  const encoded = encodeURIComponent(query);
  const url =
    `https://export.arxiv.org/api/query?search_query=ti:${encoded}` +
    `&sortBy=submittedDate&sortOrder=descending&max_results=${maxResults}`;
  console.log(`arXiv API: ${url}\n`);
  const xml = await httpGet(url);
  const root = await parseStringPromise(xml, { explicitArray: false });
  const feed = root.feed;
  const entries = Array.isArray(feed.entry) ? feed.entry : [feed.entry].filter(Boolean);
  return entries.map((e) => {
    const rawId = (e.id || '').replace(/https?:\/\/arxiv\.org\/abs\//, '');
    const authors = e.author
      ? (Array.isArray(e.author) ? e.author : [e.author]).map((a) => a.name)
      : [];
    return {
      source: 'arXiv',
      arxiv_id: rawId,
      title: (e.title || '').replace(/\s+/g, ' ').trim(),
      authors,
      abstract: (e.summary || '').replace(/\s+/g, ' ').trim(),
      published: e.published ? e.published.substring(0, 10) : null,
      primary_category: e['arxiv:primary_category']
        ? e['arxiv:primary_category'].$.term
        : null,
      abs_url: `https://arxiv.org/abs/${rawId}`,
      citation_count: null,
      influential_citations: null,
    };
  });
}

// ---------------------------------------------------------------------------
// Normalise S2 paper → common schema
// ---------------------------------------------------------------------------
function normaliseS2(p) {
  const arxivId = p.externalIds?.ArXiv || null;
  return {
    source: 'Semantic Scholar',
    arxiv_id: arxivId,
    semantic_scholar_id: p.paperId,
    title: p.title || '',
    authors: (p.authors || []).map((a) => a.name),
    abstract: p.abstract || '',
    published: p.publicationDate ? p.publicationDate.substring(0, 10) : String(p.year || ''),
    venue: p.venue || null,
    primary_category: (p.fieldsOfStudy || []).join(', ') || null,
    abs_url: arxivId ? `https://arxiv.org/abs/${arxivId}` : `https://www.semanticscholar.org/paper/${p.paperId}`,
    pdf_url: p.openAccessPdf?.url || (arxivId ? `https://arxiv.org/pdf/${arxivId}` : null),
    citation_count: p.citationCount ?? null,
    influential_citations: p.influentialCitationCount ?? null,
    reference_count: p.referenceCount ?? null,
  };
}

// ---------------------------------------------------------------------------
// Print results
// ---------------------------------------------------------------------------
function printResults(papers, label) {
  const bar = '='.repeat(92);
  console.log('\n' + bar);
  console.log(` QUANTUM ERROR CORRECTION PAPERS — ${label}`);
  console.log(bar);

  papers.forEach((p, i) => {
    const citStr =
      p.citation_count !== null
        ? `${p.citation_count} (influential: ${p.influential_citations ?? '?'})`
        : 'N/A';
    console.log(`\n[${String(i + 1).padStart(2)}] ${p.title}`);
    console.log(`      arXiv ID    : ${p.arxiv_id || '(no arXiv ID)'}`);
    console.log(`      Authors     : ${(p.authors || []).slice(0, 5).join(', ')}${(p.authors || []).length > 5 ? ` +${p.authors.length - 5} more` : ''}`);
    console.log(`      Published   : ${p.published || 'unknown'}`);
    console.log(`      Venue       : ${p.venue || p.primary_category || '—'}`);
    console.log(`      Citations   : ${citStr}`);
    console.log(`      URL         : ${p.abs_url}`);
    const abs = (p.abstract || '').length > 320
      ? p.abstract.substring(0, 317) + '…'
      : p.abstract;
    console.log(`      Abstract    : ${abs}`);
  });

  console.log('\n' + bar + '\n');
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------
async function main() {
  const fs = require('fs');
  const QUERY = 'quantum error correction';

  let recentPapers = [];
  let highCitedPapers = [];
  let source = 'Semantic Scholar';

  // --- Semantic Scholar: recent ---
  try {
    console.log('── Fetching RECENT papers via Semantic Scholar ──');
    const recent = await searchSemanticScholarRecent(QUERY, 15);
    recentPapers = (recent.data || []).map(normaliseS2);
    console.log(`  Got ${recentPapers.length} recent papers.`);
  } catch (err) {
    console.error('  S2 recent failed:', err.message);
  }

  await sleep(1500); // respect S2 rate limit

  // --- Semantic Scholar: highly cited ---
  try {
    console.log('\n── Fetching HIGHLY-CITED papers via Semantic Scholar ──');
    const cited = await searchSemanticScholar(QUERY, 20);
    const sorted = [...(cited.data || [])]
      .sort((a, b) => (b.citationCount ?? 0) - (a.citationCount ?? 0))
      .slice(0, 15);
    highCitedPapers = sorted.map(normaliseS2);
    console.log(`  Got ${highCitedPapers.length} highly-cited papers.`);
  } catch (err) {
    console.error('  S2 cited failed:', err.message);
  }

  // --- arXiv fallback if both S2 calls failed ---
  if (recentPapers.length === 0 && highCitedPapers.length === 0) {
    console.warn('\nSemantic Scholar unavailable — falling back to arXiv API…');
    try {
      recentPapers = await queryArxiv('quantum error correction', 20);
      source = 'arXiv (fallback)';
    } catch (err) {
      console.error('arXiv fallback also failed:', err.message);
      process.exit(1);
    }
  }

  // --- Display ---
  if (recentPapers.length > 0) printResults(recentPapers, 'Most Recent (sorted by publication date)');
  if (highCitedPapers.length > 0) printResults(highCitedPapers, 'Most Cited (sorted by citation count)');

  // --- Save JSON ---
  const output = {
    query: QUERY,
    retrieved_at: new Date().toISOString(),
    source,
    note: 'Citation counts from Semantic Scholar Academic Graph API. Recent papers sorted by publicationDate desc; cited papers sorted by citationCount desc.',
    recent_papers: recentPapers,
    highly_cited_papers: highCitedPapers,
  };

  const outPath = '/workspace/quantum_error_correction_papers.json';
  fs.writeFileSync(outPath, JSON.stringify(output, null, 2));
  console.log(`Results saved to ${outPath}`);
}

main().catch((err) => {
  console.error('Fatal:', err.message);
  process.exit(1);
});
