import { Type } from '@google/genai';
import { HttpsError } from 'firebase-functions/v2/https';
import { generateContentWithRetry } from './gemini';
import { getPrompts } from './prompts';

type Lang = 'uk' | 'en';

// Межі розміру вхідних даних (декодовані байти). Запит до callable не може перевищувати 32 МіБ.
const MB = 1024 * 1024;
export const LIMITS = {
  audioBytes: 10 * MB,
  imageBytes: 15 * MB,
  diagnosticsTotalBytes: 20 * MB,
  diagnosticsMaxFiles: 10,
  shortText: 200,
  longText: 4000,
  historyItems: 10,
};

function fail(message: string): never {
  throw new HttpsError('invalid-argument', message);
}

function asObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail('Payload must be an object');
  return value as Record<string, unknown>;
}

function str(value: unknown, field: string, max: number, required = false): string {
  if (value === undefined || value === null || value === '') {
    if (required) fail(`${field} is required`);
    return '';
  }
  if (typeof value !== 'string') fail(`${field} must be a string`);
  if (value.length > max) fail(`${field} is too long (max ${max} characters)`);
  return value;
}

function lang(value: unknown): Lang {
  return value === 'en' ? 'en' : 'uk';
}

function base64Bytes(b64: string): number {
  const padding = b64.endsWith('==') ? 2 : b64.endsWith('=') ? 1 : 0;
  return Math.floor((b64.length * 3) / 4) - padding;
}

function media(
  data: unknown,
  mimeType: unknown,
  field: string,
  maxBytes: number,
  allowedMime: (mime: string) => boolean
): { data: string; mimeType: string; bytes: number } {
  if (typeof data !== 'string' || data.length === 0) fail(`${field} is required`);
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(data.slice(-64)) ) fail(`${field} must be base64`);
  const bytes = base64Bytes(data);
  if (bytes > maxBytes) fail(`${field} is too large (max ${Math.round(maxBytes / MB)} MB)`);
  const mime = typeof mimeType === 'string' ? mimeType.trim().toLowerCase() : '';
  if (!mime || mime.length > 100 || !allowedMime(mime)) fail(`${field}: unsupported file type ${mime || '(empty)'}`);
  return { data, mimeType: mime, bytes };
}

const isImage = (m: string) => m.startsWith('image/');
const isAudio = (m: string) => m.startsWith('audio/') || m.startsWith('video/webm') || m.startsWith('video/mp4');
const isDiagnostic = (m: string) => isImage(m) || m === 'application/pdf';

function parseJson<T>(text: string | undefined, fallback: T): T {
  try {
    return JSON.parse(text || '') as T;
  } catch {
    return fallback;
  }
}

// --- Окремі задачі -------------------------------------------------------

async function extractFromAudio(p: Record<string, unknown>) {
  const audio = media(p.base64, p.mimeType, 'audio', LIMITS.audioBytes, isAudio);
  const context = p.context;
  if (context !== 'car' && context !== 'history' && context !== 'client' && context !== 'text') fail('Unknown audio context');
  const prompts = getPrompts(lang(p.language));

  let prompt: string;
  let schema: any;
  if (context === 'car') {
    prompt = prompts.audio.carAudioPrompt;
    schema = { type: Type.OBJECT, properties: { make: { type: Type.STRING }, model: { type: Type.STRING } } };
  } else if (context === 'client') {
    prompt = prompts.audio.clientAudioPrompt;
    schema = { type: Type.OBJECT, properties: { clientName: { type: Type.STRING }, clientPhone: { type: Type.STRING } } };
  } else if (context === 'text') {
    prompt = prompts.audio.textAudioPrompt;
    schema = { type: Type.OBJECT, properties: { text: { type: Type.STRING } }, required: ['text'] };
  } else {
    prompt = prompts.audio.historyAudioPrompt({ timeContext: prompts.formatTimeContext(new Date()) });
    schema = {
      type: Type.OBJECT,
      properties: {
        type: { type: Type.STRING, enum: ['problem', 'solution', 'note', 'mileage'] },
        text: { type: Type.STRING },
        runtimeMileage: { type: Type.NUMBER },
        cost: { type: Type.NUMBER },
        spentHours: { type: Type.NUMBER },
      },
      required: ['type', 'text'],
    };
  }

  const response = await generateContentWithRetry({
    contents: [{ inlineData: { data: audio.data, mimeType: audio.mimeType } }, { text: prompt }],
    config: { responseMimeType: 'application/json', responseSchema: schema },
  });
  return parseJson(response.text, {});
}

async function extractFromPhoto(p: Record<string, unknown>) {
  const image = media(p.base64, p.mimeType, 'image', LIMITS.imageBytes, isImage);
  const prompts = getPrompts(lang(p.language));
  const response = await generateContentWithRetry({
    contents: {
      role: 'user',
      parts: [{ inlineData: { data: image.data, mimeType: image.mimeType } }, { text: prompts.carPhoto.photoAnalysisPrompt }],
    },
    config: {
      responseMimeType: 'application/json',
      responseSchema: {
        type: Type.OBJECT,
        properties: {
          plate: { type: Type.STRING },
          country: { type: Type.STRING },
          plateColor: { type: Type.STRING },
          plateForm: { type: Type.STRING },
          make: { type: Type.STRING },
          model: { type: Type.STRING },
          color: { type: Type.STRING },
          bodyType: { type: Type.STRING },
        },
      },
    },
  });
  return parseJson(response.text, {});
}

async function analyzeDiagnosticFiles(p: Record<string, unknown>) {
  const files = p.files;
  if (!Array.isArray(files) || files.length === 0) fail('files are required');
  if (files.length > LIMITS.diagnosticsMaxFiles) fail(`Too many files (max ${LIMITS.diagnosticsMaxFiles})`);
  let total = 0;
  const parts: any[] = files.map((f, i) => {
    const file = asObject(f);
    const m = media(file.base64, file.mimeType, `files[${i}]`, LIMITS.diagnosticsTotalBytes, isDiagnostic);
    total += m.bytes;
    return { inlineData: { data: m.data, mimeType: m.mimeType } };
  });
  if (total > LIMITS.diagnosticsTotalBytes) fail(`Files are too large in total (max ${LIMITS.diagnosticsTotalBytes / MB} MB)`);

  const prompts = getPrompts(lang(p.language));
  parts.push({ text: prompts.diagnostics.analysisPrompt });
  const response = await generateContentWithRetry({ contents: { role: 'user', parts } });
  return response.text || prompts.diagnostics.fallbackText;
}

async function getRepairSuggestions(p: Record<string, unknown>) {
  const problem = str(p.problem, 'problem', LIMITS.longText, true);
  const make = str(p.make, 'make', LIMITS.shortText);
  const model = str(p.model, 'model', LIMITS.shortText);
  const year = typeof p.year === 'number' && Number.isFinite(p.year) ? Math.round(p.year) : undefined;
  const prompts = getPrompts(lang(p.language));

  const response = await generateContentWithRetry({
    contents: prompts.repairSuggestions.prompt({ problem, make, model, year }),
    config: {
      responseMimeType: 'application/json',
      responseSchema: { type: Type.ARRAY, items: { type: Type.STRING } },
    },
  });
  return parseJson<string[]>(response.text, []);
}

async function suggestCost(p: Record<string, unknown>) {
  const language = lang(p.language);
  const prompts = getPrompts(language);
  const workDescription = str(p.workDescription, 'workDescription', LIMITS.longText, true);
  const make = str(p.make, 'make', LIMITS.shortText);
  const currency = p.currency === 'USD' || p.currency === 'EUR' ? p.currency : 'UAH';

  const history = Array.isArray(p.history) ? p.history.slice(0, LIMITS.historyItems) : [];
  const historyContext = history
    .map((h) => {
      const item = asObject(h);
      const text = str(item.text, 'history.text', 500);
      const cost = typeof item.cost === 'number' && Number.isFinite(item.cost) ? item.cost : null;
      return text && cost !== null ? `- ${text}: ${cost} ${currency}` : null;
    })
    .filter(Boolean)
    .join('\n');

  const currName =
    language === 'en'
      ? currency === 'USD' ? 'USD ($)' : currency === 'EUR' ? 'EUR (€)' : 'Ukrainian Hryvnia (UAH, ₴)'
      : currency === 'USD' ? 'доларах США (USD, $)' : currency === 'EUR' ? 'євро (EUR, €)' : 'гривнях (UAH, ₴)';

  const response = await generateContentWithRetry({
    contents: prompts.costEstimation.prompt({ workDescription, make, currName, historyContext: historyContext || undefined }),
    config: {
      responseMimeType: 'application/json',
      responseSchema: {
        type: Type.OBJECT,
        properties: { suggestedCost: { type: Type.NUMBER }, reasoning: { type: Type.STRING } },
        required: ['suggestedCost', 'reasoning'],
      },
    },
  });

  const result = parseJson<{ suggestedCost?: number; reasoning?: string } | null>(response.text, null);
  if (!result) return { suggestedCost: 0, reasoning: prompts.costEstimation.errorReasoning };
  return {
    suggestedCost: Math.round(result.suggestedCost || 0),
    reasoning: result.reasoning || prompts.costEstimation.defaultReasoning,
  };
}

async function analyzeDamagePhoto(p: Record<string, unknown>) {
  const image = media(p.base64, p.mimeType, 'image', LIMITS.imageBytes, isImage);
  const prompts = getPrompts(lang(p.language));
  const make = str(p.make, 'make', LIMITS.shortText) || undefined;
  const model = str(p.model, 'model', LIMITS.shortText) || undefined;

  const response = await generateContentWithRetry({
    contents: [{ inlineData: { data: image.data, mimeType: image.mimeType } }, { text: prompts.damagePhoto.prompt({ make, model }) }],
    config: {
      responseMimeType: 'application/json',
      responseSchema: {
        type: Type.OBJECT,
        properties: {
          description: { type: Type.STRING },
          severity: { type: Type.STRING, enum: ['minor', 'moderate', 'severe'] },
          estimatedParts: { type: Type.ARRAY, items: { type: Type.STRING } },
        },
        required: ['description', 'severity', 'estimatedParts'],
      },
    },
  });
  return parseJson(response.text, {
    description: prompts.damagePhoto.errorDescription,
    severity: 'minor',
    estimatedParts: [],
  });
}

const TASKS = {
  extractFromAudio,
  extractFromPhoto,
  analyzeDiagnosticFiles,
  getRepairSuggestions,
  suggestCost,
  analyzeDamagePhoto,
} as const;

export type AiTaskName = keyof typeof TASKS;

export function runAiTask(data: unknown): Promise<unknown> {
  const payload = asObject(data);
  const task = payload.task;
  if (typeof task !== 'string' || !Object.prototype.hasOwnProperty.call(TASKS, task)) fail('Unknown AI task');
  return TASKS[task as AiTaskName](asObject(payload.params));
}
