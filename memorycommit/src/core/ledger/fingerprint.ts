import { createHash, randomBytes } from 'node:crypto';

/** Normalize text before hashing so spacing/punctuation variants share a fingerprint. */
export function normalizeForFingerprint(text: string): string {
  return text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, ' ')
    .trim();
}

export function sha256Hex(input: string): string {
  return createHash('sha256').update(input, 'utf8').digest('hex');
}

/** Salted fingerprint of normalized content. The salt lives in the ledger. */
export function computeSaltedContentHash(content: string, salt: string): string {
  return createHash('sha256')
    .update(salt, 'utf8')
    .update('\u0000', 'utf8')
    .update(normalizeForFingerprint(content), 'utf8')
    .digest('hex');
}

export function normalizeSlot(value: string): string {
  return value.normalize('NFKC').trim().toLowerCase().replace(/\s+/gu, ' ');
}

export function subjectTopicKey(subject: string, topicSlot: string): string {
  return `${normalizeSlot(subject)}\u0000${normalizeSlot(topicSlot)}`;
}

export function hashSubjectTopic(subject: string, topicSlot: string): string {
  return sha256Hex(subjectTopicKey(subject, topicSlot));
}

export function generateFingerprintSalt(): string {
  return randomBytes(32).toString('hex');
}

export function digestText(value: string): string {
  return sha256Hex(value);
}
