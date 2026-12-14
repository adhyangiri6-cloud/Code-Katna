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
        'Determine if the USER COMMENT makes an explicit or implicit verifiable factual claim about real-world current events, news, public affairs, science, statistics, laws, policies, elections, health, sports records, or real-world people/organizations.',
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
            },
            required: ['containsFactualClaim'],
          },
        },
      });

      let containsFactualClaim = false;
      let claimSummary = commentText;
      try {
        const parsedClass = JSON.parse(classifierResp.text || '{}') as {
          containsFactualClaim?: boolean;
          claimSummary?: string;
        };
        containsFactualClaim = parsedClass.containsFactualClaim === true;
        if (typeof parsedClass.claimSummary === 'string' && parsedClass.claimSummary.trim()) {
          claimSummary = parsedClass.claimSummary.trim();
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
      const verifyPrompt = [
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
        contents: verifyPrompt,
        config: {
          tools: [{ googleSearch: {} }],
        },
      });

      const rawVerifyText = groundedResp.text || '';
      const parsedVerify = extractJsonObject(rawVerifyText);

      const verdict = normalizeVerdict(parsedVerify?.verdict);
      const rawExplanation =
        typeof parsedVerify?.explanation === 'string' && parsedVerify.explanation.trim().length > 0
          ? parsedVerify.explanation.trim()
          : 'Live web search returned limited corroborating information for this claim.';

      // Keep explanation concise (1 sentence, bounded length)
      const explanation = rawExplanation.slice(0, 280);

      // Extract grounded web/news source links from Google Search metadata
      const groundingChunks =
        groundedResp.candidates?.[0]?.groundingMetadata?.groundingChunks || [];
      const seenUris = new Set<string>();
      const sources: { title: string; uri: string }[] = [];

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
          error: 'Live search grounding quota temporarily reached. Please try again shortly.',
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
