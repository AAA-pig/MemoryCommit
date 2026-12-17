import type { MemorySource } from './types/source-item.js';
import { tokenizeMemoryText } from './search.js';

/**
 * Deterministic auto-sink summary (pure). Only an index of what was recently
 * discussed — never a conclusion; it is never injected and never weighted by
 * Dreaming. Content shape ports the old auto_sink_summary wording.
 */
export function buildAutoSinkSummary(
  sources: readonly MemorySource[],
  sessionId = '',
): string {
  if (sources.length === 0) return '';
  const userTexts = sources.filter((s) => s.speaker !== 'assistant').map((s) => s.rawText);
  const saidParts = userTexts.length > 0 ? userTexts : sources.map((s) => s.rawText);
  const said = saidParts.join(' ').replace(/\s+/g, ' ').trim();
  if (!said) return '';

  const counts = new Map<string, number>();
  for (const token of tokenizeMemoryText(said)) {
    if (token.length < 2) continue;
    counts.set(token, (counts.get(token) ?? 0) + 1);
  }
  const sorted = [...counts.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
  const keywords: string[] = [];
  for (const [token] of sorted) {
    if (keywords.some((k) => k.includes(token))) continue;
    keywords.push(token);
    if (keywords.length >= 5) break;
  }
  const head = said.length <= 60 ? said : `${said.slice(0, 60)}…`;
  let text = `最近 ${sources.length} 条原文（用户 ${userTexts.length} 条）。开头是「${head}」`;
  if (keywords.length > 0) text += `；关键词：${keywords.join('、')}`;
  text = text.slice(0, 4000);
  if (sessionId) {
    const sess = sessionId.length > 40 ? `${sessionId.slice(0, 40)}…` : sessionId;
    const first = (sources[0]?.recordedAtUtc ?? '').slice(0, 16).replace('T', ' ');
    const last = (sources[sources.length - 1]?.recordedAtUtc ?? '').slice(0, 16).replace('T', ' ');
    text += `（会话 ${sess} · 时间 ${first || '?'}→${last || '?'}）`;
  }
  return text.slice(0, 4000);
}
