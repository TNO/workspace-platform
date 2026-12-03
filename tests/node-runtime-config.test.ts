import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parsePrivacyOperators, parseUiConfig } from '../apps/api/src/runtime-config.js';

test('privacy operators default to none and require complete explicit identities', () => {
  assert.deepEqual(parsePrivacyOperators(), []);
  const identity = { issuer: 'https://identity.example.test/', subject: 'privacy-operator' };
  assert.deepEqual(parsePrivacyOperators(JSON.stringify([identity])), [identity]);
  for (const value of ['invalid', '{}', '["privacy-operator"]', '[{"issuer":"issuer"}]',
    '[{"issuer":"issuer","subject":" "}]', '[{"issuer":"issuer","subject":"x","extra":true}]']) {
    assert.throws(() => parsePrivacyOperators(value), /PRIVACY_OPERATORS_JSON/);
  }
});

test('UI configuration validates locale and public message dictionary bounds', () => {
  assert.deepEqual(parseUiConfig(), { locale: 'en', messages: {} });
  assert.deepEqual(parseUiConfig('nl-NL', '{"greeting":"Hallo"}'),
    { locale: 'nl-NL', messages: { greeting: 'Hallo' } });
  for (const locale of ['', 'not a locale', 'x'.repeat(65)]) {
    assert.throws(() => parseUiConfig(locale), /UI_LOCALE/);
  }
  for (const messages of ['bad', 'null', '[]', '{"message":1}', JSON.stringify({ message: 'é'.repeat(32768) })]) {
    assert.throws(() => parseUiConfig('en', messages), /UI_MESSAGES_JSON/);
  }
});
