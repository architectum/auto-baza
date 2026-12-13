import * as admin from 'firebase-admin';
import { logger } from 'firebase-functions';
import { HttpsError, onCall } from 'firebase-functions/v2/https';
import { runAiTask } from './aiTasks';
import { isRateLimitError } from './gemini';

admin.initializeApp();

// Cloud functions checkUnresolvedProblems and processReminders have been undeployed and deleted.

// App Check вмикається змінною AI_ENFORCE_APP_CHECK=true у functions/.env
// (спершу клієнт має отримувати токени - див. VITE_RECAPTCHA_ENTERPRISE_SITE_KEY).
const enforceAppCheck = process.env.AI_ENFORCE_APP_CHECK === 'true';

/**
 * Усі AI-функції застосунку (Gemini через Vertex AI) - лише для автентифікованих
 * користувачів з підтвердженою поштою. Ключів API немає: доступ до Vertex AI дає
 * сервісний акаунт функції (роль roles/aiplatform.user).
 */
export const ai = onCall(
  {
    region: 'europe-west3',
    serviceAccount: process.env.AI_SERVICE_ACCOUNT || undefined,
    timeoutSeconds: 120,
    memory: '512MiB',
    maxInstances: 5,
    concurrency: 20,
    enforceAppCheck,
  },
  async (request) => {
    if (!request.auth) {
      throw new HttpsError('unauthenticated', 'Sign in to use AI features');
    }
    if (request.auth.token.email_verified !== true) {
      throw new HttpsError('permission-denied', 'Email is not verified');
    }

    const task = (request.data as { task?: unknown } | null)?.task;
    try {
      return await runAiTask(request.data);
    } catch (error) {
      if (error instanceof HttpsError) throw error;
      const message = error instanceof Error ? error.message : String(error);
      logger.error(`[AI] task ${String(task)} failed: ${message}`, { task, uid: request.auth.uid });
      if (isRateLimitError(error)) {
        throw new HttpsError('resource-exhausted', 'AI quota exceeded, try again later');
      }
      throw new HttpsError('internal', 'AI request failed');
    }
  }
);
