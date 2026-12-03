import type { IdentityKey } from '@workspace-platform/storage-contract';

export function parsePlatformAdminSubjects(value = '[]'): string[] {
  let parsed: unknown;
  try { parsed = JSON.parse(value); }
  catch { throw new Error('PLATFORM_ADMIN_SUBJECTS must be a JSON array of account IDs.'); }
  if (!Array.isArray(parsed) || !parsed.every(subject =>
    typeof subject === 'string' && subject.length > 0 && subject.trim() === subject)) {
    throw new Error('PLATFORM_ADMIN_SUBJECTS must be a JSON array of account IDs.');
  }
  return parsed;
}

export function parsePrivacyOperators(value = '[]'): IdentityKey[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new Error('PRIVACY_OPERATORS_JSON must be a JSON array of issuer and subject identities.');
  }
  if (!Array.isArray(parsed) || !parsed.every(identity =>
    identity !== null && typeof identity === 'object' && !Array.isArray(identity)
    && Object.keys(identity).length === 2
    && typeof identity.issuer === 'string' && identity.issuer.trim() === identity.issuer && identity.issuer.length > 0
    && typeof identity.subject === 'string' && identity.subject.trim() === identity.subject && identity.subject.length > 0)) {
    throw new Error('PRIVACY_OPERATORS_JSON must be a JSON array of issuer and subject identities.');
  }
  return parsed;
}

export function parseUiConfig(locale = 'en', rawMessages = '{}'): { locale: string; messages: Record<string, string> } {
  try {
    if (locale.length > 64 || Intl.getCanonicalLocales(locale).length !== 1) throw new Error();
  } catch {
    throw new Error('UI_LOCALE must be a valid locale identifier of at most 64 characters.');
  }
  if (Buffer.byteLength(rawMessages, 'utf8') > 64 * 1024) {
    throw new Error('UI_MESSAGES_JSON must not exceed 64 KB.');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawMessages);
  } catch {
    throw new Error('UI_MESSAGES_JSON must be a JSON object of string values.');
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)
    || !Object.values(parsed).every(value => typeof value === 'string')) {
    throw new Error('UI_MESSAGES_JSON must be a JSON object of string values.');
  }
  return { locale, messages: parsed as Record<string, string> };
}
