import { GoogleGenAI } from '@google/genai';

let cachedClient: GoogleGenAI | null = null;
let cachedKey = '';
let disabledUntil = 0;
let lastError: string | null = null;

export const GEMINI_MODEL = process.env.GEMINI_MODEL?.trim() || 'gemini-2.5-flash';

export function hasGeminiKey(): boolean {
  return Boolean(process.env.GEMINI_API_KEY && process.env.GEMINI_API_KEY.trim());
}

export function isGeminiAvailable(): boolean {
  if (!hasGeminiKey()) return false;
  return Date.now() >= disabledUntil;
}

export function markGeminiUnavailable(reason: string, cooldownMs = 10 * 60 * 1000) {
  const apiKey = process.env.GEMINI_API_KEY?.trim() || '';
  if (cachedKey && cachedKey !== apiKey) {
    // Key rotated; don't disable the new key
    disabledUntil = 0;
    lastError = null;
    return;
  }
  disabledUntil = Date.now() + cooldownMs;
  lastError = reason;
}

export function resetGeminiAvailability() {
  disabledUntil = 0;
  lastError = null;
}

export function getGeminiStatus() {
  const configured = hasGeminiKey();
  const available = configured && Date.now() >= disabledUntil;
  return {
    configured,
    available,
    status: !configured ? 'not_configured' : available ? 'ready' : 'paused',
    lastError: available ? null : lastError
  };
}

export function getGeminiClient(): GoogleGenAI | null {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) return null;

  if (cachedKey !== apiKey) {
    const customUa = process.env.GEMINI_USER_AGENT?.trim();
    cachedClient = new GoogleGenAI({
      apiKey,
      ...(customUa ? { httpOptions: { headers: { 'User-Agent': customUa } } } : {})
    });
    cachedKey = apiKey;
    disabledUntil = 0;
    lastError = null;
  }

  if (Date.now() < disabledUntil) {
    return null;
  }

  return cachedClient;
}
