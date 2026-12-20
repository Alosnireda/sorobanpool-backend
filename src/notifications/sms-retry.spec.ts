import { describe, it, expect } from 'vitest';
import { classifySmsError } from './dispatcher.js';

describe('SMS error classification', () => {
  it.each([
    ['Invalid phone number', 'permanent'],
    ['Recipient unsubscribed (21610)', 'permanent'],
    ['Twilio 21211', 'permanent'],
    ['ETIMEDOUT', 'transient'],
    ['503 Service Unavailable', 'transient'],
  ])('classifies %s as %s', (message, expected) => {
    expect(classifySmsError(new Error(message))).toBe(expected);
  });
});
