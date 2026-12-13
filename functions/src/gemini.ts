import { GoogleGenAI, GenerateContentParameters, GenerateContentResponse } from '@google/genai';
import { logger } from 'firebase-functions';

// Gemini через Vertex AI від імені сервісного акаунта функції: жодного API-ключа.
// Модель і локацію можна змінити змінними середовища функції (functions/.env).
export const PRIMARY_MODEL = process.env.AI_PRIMARY_MODEL || 'gemini-flash-latest';
export const FALLBACK_MODEL = process.env.AI_FALLBACK_MODEL || 'gemini-3.7-flash';
const VERTEX_LOCATION = process.env.AI_VERTEX_LOCATION || 'global';

let client: GoogleGenAI | null = null;

function getClient(): GoogleGenAI {
  if (!client) {
    client = new GoogleGenAI({
      vertexai: true,
      project: process.env.GCLOUD_PROJECT || process.env.GOOGLE_CLOUD_PROJECT || 'auto-baza',
      location: VERTEX_LOCATION,
    });
  }
  return client;
}

type GenerateParams = Omit<GenerateContentParameters, 'model'> & { model?: string };

async function executeWithModelFallback(params: GenerateParams): Promise<GenerateContentResponse> {
  const primaryModel = params.model || PRIMARY_MODEL;
  const fallbackModel = primaryModel === FALLBACK_MODEL ? null : FALLBACK_MODEL;

  try {
    return await getClient().models.generateContent({ ...params, model: primaryModel });
  } catch (error: any) {
    if (fallbackModel) {
      logger.warn(`[AI] Model ${primaryModel} failed, falling back to ${fallbackModel}`, { message: error?.message });
      return await getClient().models.generateContent({ ...params, model: fallbackModel });
    }
    throw error;
  }
}

export function isRateLimitError(error: unknown): boolean {
  const message = error instanceof Error ? error.message.toLowerCase() : String(error).toLowerCase();
  return message.includes('429') || message.includes('rate limit') || message.includes('quota') || message.includes('resource_exhausted');
}

async function retryAsync<T>(fn: () => Promise<T>, opts: { maxRetries: number; delay: number; backoff: number }): Promise<T> {
  let delay = opts.delay;
  let lastError: unknown;
  for (let attempt = 1; attempt <= opts.maxRetries; attempt++) {
    try {
      return await fn();
    } catch (error) {
      lastError = error;
      if (attempt < opts.maxRetries) {
        const waitTime = isRateLimitError(error) ? Math.max(delay * opts.backoff, 3000) : delay;
        logger.warn(`[AI] Attempt ${attempt} failed, retrying in ${waitTime}ms`, {
          message: error instanceof Error ? error.message : String(error),
        });
        await new Promise((resolve) => setTimeout(resolve, waitTime));
        delay *= opts.backoff;
      }
    }
  }
  throw lastError;
}

export function generateContentWithRetry(params: GenerateParams): Promise<GenerateContentResponse> {
  return retryAsync(() => executeWithModelFallback(params), { maxRetries: 3, delay: 1000, backoff: 2 });
}
