import { AIPromptsCatalog } from './types';
import { enPrompts } from './en';
import { ukPrompts } from './uk';

export * from './types';
export { enPrompts } from './en';
export { ukPrompts } from './uk';

export function getPrompts(lang?: 'uk' | 'en'): AIPromptsCatalog {
  return lang === 'en' ? enPrompts : ukPrompts;
}
