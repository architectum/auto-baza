import { httpsCallable } from 'firebase/functions';
import { functions } from './firebase';
import { withErrorHandling, ServiceResult } from '../shared/lib/serviceResult';

// Усі звернення до Gemini виконує callable-функція `ai` (functions/src/index.ts) через Vertex AI.
// У браузері немає жодного ключа AI: функція перевіряє вхід користувача, розмір файлів і
// сама робить повтори та перемикання на резервну модель.

const aiCallable = httpsCallable<{ task: string; params: Record<string, unknown> }, unknown>(functions, 'ai', {
  timeout: 150_000,
});

async function callAi<T>(task: string, params: Record<string, unknown>): Promise<T> {
  const result = await aiCallable({ task, params });
  return result.data as T;
}

// Ліміти збігаються з серверними (functions/src/aiTasks.ts) - щоб показати зрозумілу помилку до завантаження.
const MB = 1024 * 1024;
const MAX_AUDIO_BYTES = 10 * MB;
const MAX_IMAGE_BYTES = 15 * MB;
const MAX_DIAGNOSTICS_BYTES = 20 * MB;
const MAX_DIAGNOSTICS_FILES = 10;

function base64Bytes(b64: string): number {
  return Math.floor((b64.length * 3) / 4);
}

function ensureSize(bytes: number, maxBytes: number, lang: 'uk' | 'en') {
  if (bytes > maxBytes) {
    const max = Math.round(maxBytes / MB);
    throw new Error(lang === 'en' ? `File is too large for AI analysis (max ${max} MB)` : `Файл завеликий для AI-аналізу (максимум ${max} МБ)`);
  }
}

export function getCurrentLanguage(): 'uk' | 'en' {
  try {
    return (localStorage.getItem('app_language') as 'uk' | 'en') || 'uk';
  } catch {
    return 'uk';
  }
}

// Audio/Speech Processing
export async function extractFromAudio(
  base64Audio: string,
  mimeType: string,
  context: 'car' | 'history' | 'client' | 'text',
  language?: 'uk' | 'en'
): Promise<ServiceResult<any>> {
  return withErrorHandling(async () => {
    const lang = language || getCurrentLanguage();
    ensureSize(base64Bytes(base64Audio), MAX_AUDIO_BYTES, lang);
    return callAi<any>('extractFromAudio', { base64: base64Audio, mimeType, context, language: lang });
  }, `extractFromAudio (${context})`);
}

// Photo Processing
export async function extractFromPhoto(
  base64Image: string,
  mimeType: string,
  language?: 'uk' | 'en'
): Promise<ServiceResult<{
  plate?: string;
  country?: string;
  plateColor?: string;
  plateForm?: string;
  make?: string;
  model?: string;
  color?: string;
  bodyType?: string;
}>> {
  return withErrorHandling(async () => {
    const lang = language || getCurrentLanguage();
    ensureSize(base64Bytes(base64Image), MAX_IMAGE_BYTES, lang);
    return callAi('extractFromPhoto', { base64: base64Image, mimeType, language: lang });
  }, 'extractFromPhoto');
}

// Diagnostic Files Processing
export async function analyzeDiagnosticFiles(
  files: { base64: string; mimeType: string }[],
  language?: 'uk' | 'en'
): Promise<ServiceResult<string>> {
  return withErrorHandling(async () => {
    const lang = language || getCurrentLanguage();
    if (files.length > MAX_DIAGNOSTICS_FILES) {
      throw new Error(lang === 'en'
        ? `Too many files for AI analysis (max ${MAX_DIAGNOSTICS_FILES})`
        : `Забагато файлів для AI-аналізу (максимум ${MAX_DIAGNOSTICS_FILES})`);
    }
    ensureSize(files.reduce((sum, f) => sum + base64Bytes(f.base64), 0), MAX_DIAGNOSTICS_BYTES, lang);
    return callAi<string>('analyzeDiagnosticFiles', {
      files: files.map(f => ({ base64: f.base64, mimeType: f.mimeType })),
      language: lang,
    });
  }, 'analyzeDiagnosticFiles');
}

// 💡 getRepairSuggestions (Step 15 - 3.7.1)
export async function getRepairSuggestions(
  problem: string,
  make: string,
  model: string,
  year?: number,
  language?: 'uk' | 'en'
): Promise<ServiceResult<string[]>> {
  return withErrorHandling(async () => {
    const lang = language || getCurrentLanguage();
    const result = await callAi<string[]>('getRepairSuggestions', { problem, make, model, year, language: lang });
    return Array.isArray(result) ? result : [];
  }, 'getRepairSuggestions');
}

function localHistoryReasoning(count: number, lang: 'uk' | 'en'): string {
  return lang === 'en'
    ? `Calculated based on your previous records: found ${count} similar service entries in your history.`
    : `Розраховано на основі ваших попередніх записів: знайдено ${count} схожих робіт у вашій історії.`;
}

// 💡 suggestCost (Step 16 - 3.7.2)
export async function suggestCost(
  workDescription: string,
  make: string,
  historicalSolutions: { text: string; cost?: number }[],
  language?: 'uk' | 'en'
): Promise<ServiceResult<{ suggestedCost: number; reasoning: string }>> {
  return withErrorHandling(async () => {
    const lang = language || getCurrentLanguage();
    const validSolutions = historicalSolutions.filter(s => s.cost !== undefined && s.cost > 0);

    // Fuzzy match past solutions locally
    const words = workDescription.toLowerCase().split(/\s+/).filter(w => w.length > 3);
    const similarSolutions = validSolutions.filter(s => {
      const sText = s.text.toLowerCase();
      const matchCount = words.filter(w => sText.includes(w)).length;
      return matchCount >= Math.min(2, Math.ceil(words.length * 0.5));
    });

    if (similarSolutions.length >= 3) {
      const costs = similarSolutions.map(s => s.cost!).sort((a, b) => a - b);
      let suggestedCost = 0;
      const mid = Math.floor(costs.length / 2);
      if (costs.length % 2 !== 0) {
        suggestedCost = costs[mid];
      } else {
        suggestedCost = Math.round((costs[mid - 1] + costs[mid]) / 2);
      }

      return {
        suggestedCost,
        reasoning: localHistoryReasoning(similarSolutions.length, lang),
      };
    }

    // Call Gemini (on the server) if not enough local history
    const currency = (typeof localStorage !== 'undefined' ? localStorage.getItem('app_currency') : null) || 'UAH';
    return callAi<{ suggestedCost: number; reasoning: string }>('suggestCost', {
      workDescription,
      make,
      currency,
      history: validSolutions.slice(0, 10).map(s => ({ text: s.text.slice(0, 500), cost: s.cost })),
      language: lang,
    });
  }, 'suggestCost');
}

// 💡 analyzeDamagePhoto (Step 17 - 3.7.3)
export async function analyzeDamagePhoto(
  photoBase64: string,
  mimeType: string,
  make?: string,
  model?: string,
  language?: 'uk' | 'en'
): Promise<ServiceResult<{ description: string; severity: 'minor' | 'moderate' | 'severe'; estimatedParts: string[] }>> {
  return withErrorHandling(async () => {
    const lang = language || getCurrentLanguage();
    ensureSize(base64Bytes(photoBase64), MAX_IMAGE_BYTES, lang);
    return callAi('analyzeDamagePhoto', { base64: photoBase64, mimeType, make, model, language: lang });
  }, 'analyzeDamagePhoto');
}
