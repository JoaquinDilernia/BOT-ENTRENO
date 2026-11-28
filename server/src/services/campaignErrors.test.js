import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isRetryableSend, shouldPauseForSpam, syncErrorCode, errorLabel, SPAM_PAUSE_THRESHOLD } from './campaignErrors.js';

test('isRetryableSend: límite anti-spam y no enviados sí; experimento/no entregable no', () => {
  assert.equal(isRetryableSend({ status: 'error', errorCode: '131048' }), true);
  assert.equal(isRetryableSend({ status: 'error', errorCode: '131049' }), true);
  assert.equal(isRetryableSend({ status: 'not_sent' }), true);
  assert.equal(isRetryableSend({ status: 'error', errorCode: '130472' }), false);
  assert.equal(isRetryableSend({ status: 'error', errorCode: '131026' }), false);
  assert.equal(isRetryableSend({ status: 'error', errorCode: '999999' }), false);
  assert.equal(isRetryableSend({ status: 'error' }), true); // error nuestro / red
});

test('isRetryableSend: entregados o ya reintentados no', () => {
  assert.equal(isRetryableSend({ status: 'delivered' }), false);
  assert.equal(isRetryableSend({ status: 'read' }), false);
  assert.equal(isRetryableSend({ status: 'error', errorCode: '131048', retriedIn: 'abc' }), false);
  assert.equal(isRetryableSend(null), false);
});

test('shouldPauseForSpam: frena al llegar al umbral', () => {
  assert.equal(shouldPauseForSpam({ stats: {} }), false);
  assert.equal(shouldPauseForSpam({ stats: { spamLimit: SPAM_PAUSE_THRESHOLD - 1 } }), false);
  assert.equal(shouldPauseForSpam({ stats: { spamLimit: SPAM_PAUSE_THRESHOLD } }), true);
  assert.equal(shouldPauseForSpam(null), false);
});

test('syncErrorCode: del código de Meta o del "(#nnn)" del mensaje', () => {
  assert.equal(syncErrorCode({ response: { data: { error: { code: 131009, message: 'x' } } } }), '131009');
  assert.equal(syncErrorCode({ message: '(#131009) Parameter value is not valid' }), '131009');
  assert.equal(syncErrorCode({ message: 'ECONNRESET' }), null);
});

test('errorLabel', () => {
  assert.match(errorLabel('131048'), /spam/i);
  assert.equal(errorLabel('555'), 'Error 555');
});
