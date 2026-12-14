import 'dotenv/config';
import express, { Request, Response } from 'express';
import path from 'path';
import { fileURLToPath } from 'url';
import { GoogleGenAI, ThinkingLevel, Type } from '@google/genai';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT) || 3000;
const PRIMARY_MODEL = 'gemini-4-hydrogen';
const FALLBACK_MODEL = 'gemini-3.5-flash-lite';

// Short cooldown if Gemini built-in Google Search grounding returns 429 so we skip waiting
// and jump straight to live Google News RSS + Wikipedia web grounding.
let geminiSearchCooldownUntil = 0;

async function generateWithFallback(
  ai: GoogleGenAI,
  params: {
    contents: string;
    config?: Record<string, unknown>;
  }
) {
  try {
    return await ai.models.generateContent({
      model: PRIMARY_MODEL,
      contents: params.contents,
      config: params.config,
    });
  } catch (primaryErr: unknown) {
    const status = (primaryErr as { status?: number })?.status;
    const msg = primaryErr instanceof Error ? primaryErr.message : String(primaryErr);
    if (status === 503 || status === 429 || /503|UNAVAILABLE|high demand/i.test(msg)) {
      console.warn(
        `[/api/fact-check] ${PRIMARY_MODEL} busy (${status ?? '503'}), falling back to ${FALLBACK_MODEL}.`
      );
      return await ai.models.generateContent({
        model: FALLBACK_MODEL,
        contents: params.contents,
        config: params.config,
      });
    }
    throw primaryErr;
  }
}

// Fast pre-filter for obvious casual chatter (emojis, single-word compliments)
// to save latency and API cost before calling the classifier.
const TRIVIAL_CHATTER_SET = new Set([
  'nice',
  'nice pic',
  'nice photo',
  'nice post',
  'love this',
  'love it',
  'so cute',
  'cute',
  'adorable',
  'kawaii',
  'lol',
  'lmao',
  'rofl',
  'omg',
  'wow',
  'fire',
  'goated',
  'goat',
  'peak',
  'first',
  'cool',
  'amazing',
  'awesome',
  'beautiful',
  'pretty',
  'great',
  'good',
  'thanks',
  'thank you',
  'thx',
  'ty',
  'yes',
  'no',
  'yep',
  'nope',
  'same',
  'mood',
  'valid',
  'real',
  'based',
  'fr',
  'gg',
  'w',
  'l',
  'slay',
  'epic',
  'lit',
  'hype',
  'facts',
  'true',
  'agree',
  'agreed',
  'haha',
  'hahaha',
  'hehe',
  'aww',
  'awww',
  '10/10',
  '100%',
]);

function isObviousCasualChatter(text: string): boolean {
  const normalized = text
    .toLowerCase()
    .replace(/[\p{Emoji_Presentation}\p{Extended_Pictographic}\uFE0F]/gu, ' ')
    .replace(/[!?.~,;:'"()[\]{}*#@%^&+=_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (!normalized) return true;
  if (TRIVIAL_CHATTER_SET.has(normalized)) return true;
  return false;
}

function isSafeHttpUrl(url: unknown): url is string {
  if (typeof url !== 'string') return false;
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

function decodeXmlEntities(str: string): string {
  return str
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

interface LiveEvidenceItem {
  title: string;
  snippet: string;
  uri: string;
  sourceName: string;
  publishedAt?: string;
}

/**
 * Fetches live news articles from Google News RSS and reference facts from Wikipedia API
 * so fact-checking always stays grounded in real-time web/news sources.
 */
async function fetchLiveNewsAndWebEvidence(searchQuery: string): Promise<LiveEvidenceItem[]> {
  const cleanQuery = searchQuery.trim().slice(0, 140);
  if (!cleanQuery) return [];

  const results: LiveEvidenceItem[] = [];

  const newsPromise = (async () => {
    try {
      const rssUrl = `https://news.google.com/rss/search?q=${encodeURIComponent(
        cleanQuery
      )}&hl=en-US&gl=US&ceid=US:en`;
      const resp = await fetch(rssUrl, {
        headers: { 'User-Agent': 'VelgreFactChecker/1.0' },
        signal: AbortSignal.timeout(5000),
      });
      if (!resp.ok) return [];
      const xml = await resp.text();
      const items: LiveEvidenceItem[] = [];
      const itemRegex = /<item>([\s\S]*?)<\/item>/gi;
      let match: RegExpExecArray | null;
      while ((match = itemRegex.exec(xml)) !== null && items.length < 5) {
        const block = match[1];
        const titleMatch = block.match(/<title>([\s\S]*?)<\/title>/i);
        const linkMatch = block.match(/<link>([\s\S]*?)<\/link>/i);
        const pubDateMatch = block.match(/<pubDate>([\s\S]*?)<\/pubDate>/i);
        const sourceMatch = block.match(/<source[^>]*>([\s\S]*?)<\/source>/i);

        const rawTitle = titleMatch ? decodeXmlEntities(titleMatch[1]) : '';
        const rawLink = linkMatch ? decodeXmlEntities(linkMatch[1]) : '';
        const sourceName = sourceMatch ? decodeXmlEntities(sourceMatch[1]) : 'Google News';
        const publishedAt = pubDateMatch ? decodeXmlEntities(pubDateMatch[1]) : undefined;

        if (rawTitle && isSafeHttpUrl(rawLink)) {
          items.push({
            title: rawTitle.slice(0, 140),
            snippet: `${rawTitle}${publishedAt ? ` (${publishedAt})` : ''}`,
            uri: rawLink,
            sourceName: sourceName.slice(0, 60),
            publishedAt,
          });
        }
      }
      return items;
    } catch {
      return [];
    }
  })();

  const wikiPromise = (async () => {
    try {
      const wikiUrl = `https://en.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(
        cleanQuery
      )}&format=json&srlimit=3&utf8=1`;
      const resp = await fetch(wikiUrl, {
        headers: { 'User-Agent': 'VelgreFactChecker/1.0' },
        signal: AbortSignal.timeout(4500),
      });
      if (!resp.ok) return [];
      const json = (await resp.json()) as {
        query?: { search?: { title?: string; snippet?: string }[] };
      };
      const hits = json?.query?.search || [];
      return hits
        .filter((h) => typeof h.title === 'string' && h.title.trim().length > 0)
        .slice(0, 2)
        .map((h) => {
          const pageTitle = h.title!.trim();
          const uri = `https://en.wikipedia.org/wiki/${encodeURIComponent(
            pageTitle.replace(/\s+/g, '_')
          )}`;
          return {
            title: `${pageTitle} — Wikipedia`,
            snippet: decodeXmlEntities(h.snippet || pageTitle),
            uri,
            sourceName: 'Wikipedia',
          };
        });
    } catch {
      return [];
    }
  })();

  const [newsItems, wikiItems] = await Promise.all([newsPromise, wikiPromise]);
  results.push(...newsItems, ...wikiItems);
  return results;
}

function extractJsonObject(rawText: string): Record<string, unknown> | null {
  const trimmed = rawText.trim();
  const fencedMatch = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fencedMatch ? fencedMatch[1].trim() : trimmed;
  const firstBrace = candidate.indexOf('{');
  const lastBrace = candidate.lastIndexOf('}');
  if (firstBrace === -1 || lastBrace === -1 || lastBrace <= firstBrace) {
    return null;
  }
  try {
    const parsed = JSON.parse(candidate.slice(firstBrace, lastBrace + 1));
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

type FactCheckVerdict = 'VERIFIED' | 'FALSE_MISLEADING' | 'LACKS_EVIDENCE';

function normalizeVerdict(raw: unknown): FactCheckVerdict {
  const val = String(raw || '').toUpperCase().replace(/[^A-Z_]/g, '');
  if (val === 'VERIFIED' || val === 'TRUE' || val === 'ACCURATE') return 'VERIFIED';
  if (val.includes('FALSE') || val.includes('MISLEAD') || val === 'INCORRECT') {
    return 'FALSE_MISLEADING';
  }
  return 'LACKS_EVIDENCE';
}

function getGenAIClient(): GoogleGenAI | null {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey || apiKey === 'MY_GEMINI_API_KEY') {
    return null;
  }
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

async function startServer() {
  const app = express();
  app.use(express.json({ limit: '100kb' }));

  // Health check
  app.get('/api/health', (_req: Request, res: Response) => {
    res.json({ ok: true, service: 'velgre-trust-safety' });
  });

  // Feature 1: AI Comment Fact-Checker Endpoint
  app.post('/api/fact-check', async (req: Request, res: Response) => {
    try {
      const body = req.body as { commentText?: unknown; postCaption?: unknown };
      if (typeof body?.commentText !== 'string') {
        res.status(400).json({ error: 'commentText must be a non-empty string.' });
        return;
      }

      const commentText = body.commentText.trim();
      const postCaption =
        typeof body.postCaption === 'string' ? body.postCaption.trim().slice(0, 1000) : '';

      if (commentText.length === 0 || commentText.length > 1500) {
        res.status(400).json({ error: 'commentText must be between 1 and 1500 characters.' });
        return;
      }

      // Fast pre-check for trivial emojis / compliments to save latency and API cost
      if (isObviousCasualChatter(commentText)) {
        res.json({
          status: 'SKIPPED',
          skipped: true,
          checkedAt: new Date().toISOString(),
        });
        return;
      }

      const ai = getGenAIClient();
      if (!ai) {
        res.status(503).json({
          error: 'Fact-checker AI service is not configured on the server.',
        });
        return;
      }

      // Step 1: Fast classification (no search grounding) to determine whether
      // the comment contains a verifiable factual claim about current events, news, or public affairs.
      const classifierPrompt = [
        'You are a strict trust-and-safety triage classifier for a social media app.',
        'Determine if the USER COMMENT makes an explicit or implicit verifiable factual claim about real-world current events, news, public affairs, geography, history, science, statistics, laws, policies, elections, health, sports records, or real-world people/organizations.',
        'Return containsFactualClaim: false for casual chatter, compliments ("Nice pic", "Love this"), emojis, jokes, pure personal opinions, subjective pop-culture/anime debates ("Gojo beats Goku", "best episode ever"), greetings, or simple questions without an embedded factual assertion.',
        '',
        `POST CAPTION CONTEXT: ${postCaption || '(none provided)'}`,
        `USER COMMENT: ${commentText}`,
      ].join('\n');

      const classifierResp = await generateWithFallback(ai, {
        contents: classifierPrompt,
        config: {
          thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              containsFactualClaim: {
                type: Type.BOOLEAN,
                description:
                  'True ONLY if the comment asserts a checkable real-world fact about current events, news, public affairs, or verifiable real-world events/data.',
              },
              claimSummary: {
                type: Type.STRING,
                description: 'Short summary of the factual claim if present, otherwise empty string.',
              },
              searchQuery: {
                type: Type.STRING,
                description:
                  'Concise 3-7 word web/news search query to verify the factual claim, otherwise empty string.',
              },
            },
            required: ['containsFactualClaim'],
          },
        },
      });

      let containsFactualClaim = false;
      let claimSummary = commentText;
      let searchQuery = commentText.slice(0, 90);
      try {
        const parsedClass = JSON.parse(classifierResp.text || '{}') as {
          containsFactualClaim?: boolean;
          claimSummary?: string;
          searchQuery?: string;
        };
        containsFactualClaim = parsedClass.containsFactualClaim === true;
        if (typeof parsedClass.claimSummary === 'string' && parsedClass.claimSummary.trim()) {
          claimSummary = parsedClass.claimSummary.trim();
        }
        if (typeof parsedClass.searchQuery === 'string' && parsedClass.searchQuery.trim()) {
          searchQuery = parsedClass.searchQuery.trim();
        }
      } catch {
        containsFactualClaim = false;
      }

      if (!containsFactualClaim) {
        res.json({
          status: 'SKIPPED',
          skipped: true,
          checkedAt: new Date().toISOString(),
        });
        return;
      }

      // Step 2: Live Web / News Search Grounding Verification
      // Primary: Gemini native Google Search grounding.
      // Automatic fallback (if native search quota returns 429/503): Live Google News RSS + Wikipedia web grounding.
      let verdict: FactCheckVerdict = 'LACKS_EVIDENCE';
      let explanation = 'Live web search returned limited corroborating information for this claim.';
      let sources: { title: string; uri: string }[] = [];
      let usedNativeSearch = false;

      if (Date.now() > geminiSearchCooldownUntil) {
        try {
          const nativePrompt = [
            'You are an impartial fact-checker using live Google Search and news sources.',
            'Verify the factual claim made in the user comment below (considering the post caption for context).',
            'Classify the claim into EXACTLY ONE verdict:',
            '- "VERIFIED": Credible news or authoritative sources confirm the core factual claim is accurate.',
            '- "FALSE_MISLEADING": Credible sources clearly contradict the claim, or it significantly distorts/fabricates the facts.',
            '- "LACKS_EVIDENCE": Credible sources cannot confirm or refute the claim, it is unverified rumor, or evidence is insufficient.',
            '',
            'Respond ONLY with a valid JSON object matching this exact format (no extra commentary):',
            '{"verdict":"VERIFIED"|"FALSE_MISLEADING"|"LACKS_EVIDENCE","explanation":"A single clear, neutral sentence (max 30 words) explaining why."}',
            '',
            `POST CAPTION CONTEXT: ${postCaption || '(none provided)'}`,
            `USER COMMENT: ${commentText}`,
            `EXTRACTED CLAIM: ${claimSummary}`,
          ].join('\n');

          const groundedResp = await generateWithFallback(ai, {
            contents: nativePrompt,
            config: {
              tools: [{ googleSearch: {} }],
            },
          });

          const parsedVerify = extractJsonObject(groundedResp.text || '');
          verdict = normalizeVerdict(parsedVerify?.verdict);
          if (
            typeof parsedVerify?.explanation === 'string' &&
            parsedVerify.explanation.trim().length > 0
          ) {
            explanation = parsedVerify.explanation.trim().slice(0, 280);
          }

          const groundingChunks =
            groundedResp.candidates?.[0]?.groundingMetadata?.groundingChunks || [];
          const seenUris = new Set<string>();
          for (const chunk of groundingChunks) {
            const uri = chunk?.web?.uri;
            const title = chunk?.web?.title;
            if (isSafeHttpUrl(uri) && !seenUris.has(uri)) {
              seenUris.add(uri);
              let fallbackHost = 'News Source';
              try {
                fallbackHost = new URL(uri).hostname.replace(/^www\./, '');
              } catch {
                // keep default
              }
              sources.push({
                title:
                  typeof title === 'string' && title.trim()
                    ? title.trim().slice(0, 90)
                    : fallbackHost,
                uri,
              });
              if (sources.length >= 4) break;
            }
          }
          usedNativeSearch = true;
        } catch (searchErr: unknown) {
          const status = (searchErr as { status?: number })?.status;
          const msg = searchErr instanceof Error ? searchErr.message : String(searchErr);
          if (status === 429 || /RESOURCE_EXHAUSTED|quota|rate-limit/i.test(msg)) {
            // Back off native Google Search grounding for 2 minutes and use live web/news RSS grounding immediately
            geminiSearchCooldownUntil = Date.now() + 120_000;
          }
          console.warn(
            '[/api/fact-check] Native search grounding unavailable, using live Google News + Wikipedia grounding:',
            status ?? msg.slice(0, 120)
          );
        }
      }

      if (!usedNativeSearch) {
        const liveEvidence = await fetchLiveNewsAndWebEvidence(searchQuery);
        const evidenceBlock =
          liveEvidence.length > 0
            ? liveEvidence
                .map(
                  (item, idx) =>
                    `[${idx}] (${item.sourceName}) ${item.title} — ${item.snippet}`
                )
                .join('\n')
            : '(No matching live news or reference snippets were returned for this query.)';

        const groundedFallbackPrompt = [
          'You are an impartial fact-checker verifying a social media comment using live web/news search results below and well-established factual knowledge.',
          'Today is ' + new Date().toISOString().split('T')[0] + '.',
          'Classify the factual claim into EXACTLY ONE verdict:',
          '- "VERIFIED": Live search results or established authoritative facts confirm the core factual claim is accurate.',
          '- "FALSE_MISLEADING": Live search results or established authoritative facts clearly contradict the claim, or it is fabricated/misleading.',
          '- "LACKS_EVIDENCE": Live search results cannot confirm or refute the claim (especially for unverified breaking rumors or obscure claims without corroboration).',
          'Provide a concise, neutral 1-sentence explanation (max 30 words), and list the integer indices (usedSourceIndices) of the most relevant live search results used (up to 3).',
          '',
          `POST CAPTION CONTEXT: ${postCaption || '(none provided)'}`,
          `USER COMMENT: ${commentText}`,
          `EXTRACTED CLAIM: ${claimSummary}`,
          '',
          'LIVE WEB & NEWS SEARCH RESULTS:',
          evidenceBlock,
        ].join('\n');

        const fallbackResp = await generateWithFallback(ai, {
          contents: groundedFallbackPrompt,
          config: {
            thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
            responseMimeType: 'application/json',
            responseSchema: {
              type: Type.OBJECT,
              properties: {
                verdict: {
                  type: Type.STRING,
                  description: 'One of VERIFIED, FALSE_MISLEADING, or LACKS_EVIDENCE',
                },
                explanation: {
                  type: Type.STRING,
                  description: 'One concise neutral sentence explaining the fact-check result.',
                },
                usedSourceIndices: {
                  type: Type.ARRAY,
                  items: { type: Type.INTEGER },
                  description: 'Indices of the live search results that support this verification.',
                },
              },
              required: ['verdict', 'explanation'],
            },
          },
        });

        let parsedFallback: {
          verdict?: string;
          explanation?: string;
          usedSourceIndices?: number[];
        } = {};
        try {
          parsedFallback = JSON.parse(fallbackResp.text || '{}');
        } catch {
          const obj = extractJsonObject(fallbackResp.text || '');
          if (obj) parsedFallback = obj as typeof parsedFallback;
        }

        verdict = normalizeVerdict(parsedFallback.verdict);
        if (
          typeof parsedFallback.explanation === 'string' &&
          parsedFallback.explanation.trim().length > 0
        ) {
          explanation = parsedFallback.explanation.trim().slice(0, 280);
        }

        const pickedIndices = Array.isArray(parsedFallback.usedSourceIndices)
          ? parsedFallback.usedSourceIndices.filter(
              (n): n is number =>
                typeof n === 'number' && Number.isInteger(n) && n >= 0 && n < liveEvidence.length
            )
          : [];

        const chosenEvidence =
          pickedIndices.length > 0
            ? pickedIndices.map((idx) => liveEvidence[idx])
            : liveEvidence.slice(0, 3);

        const seenUris = new Set<string>();
        sources = [];
        for (const ev of chosenEvidence) {
          if (isSafeHttpUrl(ev.uri) && !seenUris.has(ev.uri)) {
            seenUris.add(ev.uri);
            sources.push({
              title: ev.title.slice(0, 90),
              uri: ev.uri,
            });
            if (sources.length >= 3) break;
          }
        }
      }

      res.json({
        status: verdict,
        skipped: false,
        explanation,
        sources,
        checkedAt: new Date().toISOString(),
      });
    } catch (err: unknown) {
      const status = (err as { status?: number })?.status;
      const message = err instanceof Error ? err.message : 'Unexpected fact-check error';
      console.error('[/api/fact-check] Verification error:', message);
      if (status === 429 || /RESOURCE_EXHAUSTED|quota|rate-limit/i.test(message)) {
        res.status(429).json({
          error: 'Live fact-check service is temporarily busy. Please retry shortly.',
        });
        return;
      }
      res.status(502).json({
        error: 'Unable to complete live fact-check right now.',
      });
    }
  });

  // Mount Vite middleware in development or serve built dist/ in production
  const isProd = process.env.NODE_ENV === 'production';
  if (!isProd) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.resolve(__dirname, 'dist');
    app.use(express.static(distPath));
    app.get('*', (_req: Request, res: Response) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Velgre server running at http://0.0.0.0:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start Velgre server:', err);
  process.exit(1);
});
