import OpenAI from 'openai';

export function createModelClient() {
  if (!process.env.OPENAI_API_KEY) {
    return {
      ready: false,
      async complete() {
        throw new Error('AI planning is unavailable. Add OPENAI_API_KEY to the server environment.');
      },
    };
  }

  const options = {
    apiKey: process.env.OPENAI_API_KEY,
    timeout: 45000,
    maxRetries: 1,
  };

  if (process.env.OPENAI_BASE_URL) options.baseURL = process.env.OPENAI_BASE_URL;

  if (String(process.env.OPENAI_BASE_URL || '').includes('openrouter.ai')) {
    options.defaultHeaders = {
      'HTTP-Referer': process.env.OPENROUTER_SITE_URL || process.env.CLIENT_ORIGIN || 'http://localhost:5173',
      'X-Title': process.env.OPENROUTER_APP_NAME || 'TripMind',
    };
  }

  const client = new OpenAI(options);
  return {
    ready: true,
    async complete({ messages, tools }) {
      const maxTokens = Number(process.env.OPENAI_MAX_TOKENS) || 2500;
      return client.chat.completions.create({
        model: process.env.OPENAI_MODEL || 'gpt-4o-mini',
        messages,
        tools,
        tool_choice: 'auto',
        temperature: 0.35,
        max_tokens: maxTokens,
      });
    },
  };
}
