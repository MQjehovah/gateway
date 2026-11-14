import { test } from 'node:test';
import assert from 'node:assert/strict';
import { effectiveProtocolPath, defaultProviderPath, createsOpenAiChatProtocol } from '../src/protocols.js';

test('effectiveProtocolPath: null path uses protocol default', () => {
  assert.equal(effectiveProtocolPath('OPENAI_CHAT', null), '/chat/completions');
  assert.equal(effectiveProtocolPath('OPENAI_RESPONSES', undefined), '/responses');
  assert.equal(effectiveProtocolPath('ANTHROPIC_MESSAGES', null), '/v1/messages');
});

test('effectiveProtocolPath: custom path overrides default', () => {
  assert.equal(effectiveProtocolPath('OPENAI_RESPONSES', '/v1/custom/responses'), '/v1/custom/responses');
});

test('effectiveProtocolPath: empty string path treated as unset', () => {
  assert.equal(effectiveProtocolPath('OPENAI_CHAT', ''), '/chat/completions');
});

test('MOSS provider 默认走转写路径且不创建 chat protocol', () => {
  assert.equal(defaultProviderPath('MOSS'), '/v1/audio/transcriptions');
  assert.equal(createsOpenAiChatProtocol('MOSS'), false);
  assert.equal(defaultProviderPath('OPENAI'), '/chat/completions');
  assert.equal(createsOpenAiChatProtocol('OPENAI'), true);
});
