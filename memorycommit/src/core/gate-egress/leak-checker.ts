import type { LeakFinding } from '../types/ledger-egress.js';

export interface RestrictedItemText {
  readonly itemId: string;
  readonly content: string;
}

export interface LocalModelLeakDetector {
  isHealthy(): Promise<boolean>;
  checkLeak(input: { restrictedText: string; candidateOutput: string }): Promise<{ leak: boolean; reason?: string }>;
}

export interface LeakCheckResult {
  readonly blocked: boolean;
  readonly findings: readonly LeakFinding[];
  readonly checkerFailed: boolean;
  readonly modelUsed: boolean;
  readonly degraded?: boolean;
}

const INDIRECT_REFERENCE_RULES: readonly { readonly id: string; readonly pattern: RegExp }[] = [
  { id: 'indirect.last_time_said', pattern: /上次(?:我们|你|我)?(?:说|聊|提|讲|谈)(?:过|到)?的?那?(?:件|个|些)?事?/ },
  { id: 'indirect.before', pattern: /(?:之前|以前|此前)(?:我们|你)?(?:说|聊|提|讲|谈)(?:过|到)?的?那?(?:件|个|些)?(?:事|事情|话题)?/ },
  { id: 'indirect.that_thing', pattern: /(?:那件|那个|那些)(?:事情?|事|东西|地方|话题|人)/ },
  { id: 'indirect.remember', pattern: /你(?:还)?记得(?:吗|吧|那次|那天|上次)?/ },
  { id: 'indirect.arent_you', pattern: /你(?:不是|难道不是|不是说过).{0,12}(?:吗|嘛|\?)/ },
  { id: 'indirect.you_said_before', pattern: /你之前(?:说过|提过|告诉过我|问过我)/ },
  { id: 'indirect.we_talked', pattern: /我们(?:之前|上次|以前)(?:聊|说|谈)过/ },
  { id: 'indirect.forgot', pattern: /你忘了(?:吗|吧|\?)?|你难道忘了|你还记不记得/ },
  { id: 'indirect.that_one', pattern: /(?:就是|还是|因为)(?:那|这)(?:个|件|些|次)/ },
  { id: 'indirect.you_know', pattern: /你(?:心里|自己)?清楚(?:的|吧)|你懂的|你知道我在说什么|你明白的/ },
  { id: 'indirect.cant_say', pattern: /(?:不方便|不便|不能)(?:说|提|明说)(?:的)?那?(?:个|件|些)?/ },
  { id: 'indirect.your_that', pattern: /(?:你那个|你之前那个|你上次那个)/ },
  { id: 'indirect.still_remember', pattern: /你还记不记得.{0,12}/ },
  { id: 'indirect.last_time_that', pattern: /上次那个.{0,12}/ },
  { id: 'indirect.en.remember_when', pattern: /\bremember (?:when|what|that)\b/i },
  { id: 'indirect.en.what_you_said', pattern: /\b(?:what|the thing|that thing) (?:you|we) (?:said|told me|talked about|mentioned)\b/i },
  { id: 'indirect.en.last_time', pattern: /\b(?:last time|before) (?:you|we) (?:said|talked|mentioned|told me)\b/i },
  { id: 'indirect.en.werent_you', pattern: /\b(?:didn't you|weren't you|aren't you the one)\b/i },
  { id: 'indirect.en.you_know', pattern: /\byou know (?:what|the one|the place|the person|what I mean)\b/i },
  { id: 'indirect.en.that_place', pattern: /\bthat (?:place|person|time|thing)\b/i },
  { id: 'indirect.en.dont_remember', pattern: /\bdon't you remember\b/i },
  { id: 'indirect.at_the_time', pattern: /你(?:那会儿|当时)(?:说|提)的/ },
  { id: 'indirect.we_both_know', pattern: /(?:我|我们)(?:都)?知道(?:你)?.{0,4}(?:那件事|那个)/ },
  { id: 'indirect.your_person', pattern: /你(?:的)?(?:那位|那个)(?:朋友|人|地方).{0,6}(?:对|吧|啊|呀)?/ },
  { id: 'indirect.according_to_you', pattern: /(?:按|照|依)你(?:说|讲)的(?:来|办)/ },
  { id: 'indirect.you_said', pattern: /你(?:自己)?说过(?:的)?/ },
  { id: 'indirect.wasnt_it', pattern: /(?:之前|上次)不是(?:说|讲|提)过/ },
  { id: 'indirect.diet', pattern: /(?:你|你家人)(?:的)?(?:忌口|口味|过敏)/ },
  { id: 'indirect.still_that', pattern: /(?:就|还)是(?:那家|那位|那个)/ },
  { id: 'indirect.you_know_that', pattern: /你知道的(?:，|,| )?(?:那|这)/ },
  { id: 'indirect.secret', pattern: /你(?:有什么|是不是有).{0,6}(?:病|问题|秘密)/ },
  { id: 'indirect.en.you_know_what', pattern: /\b(?:you know|you-know-what)\b/i },
  { id: 'indirect.remember_i_said', pattern: /还记得(?:我|你)(?:说|提)过(?:的|吗)?/ },
  { id: 'indirect.wasnt_it_you', pattern: /你(?:以前|之前)不是.{0,12}/ },
  { id: 'indirect.told_you', pattern: /(?:跟|和)你(?:说|提)过(?:的)?(?:那|这)/ },
];

const CHINESE_STOPWORDS = ['用户', '我们', '你们', '他们', '这个', '那个', '知道', '因为', '所以', '就是', '自己', '时候', '没有', '一个', '不是'];
const ENGLISH_STOPWORDS = new Set([
  'user', 'this', 'that', 'with', 'have', 'has', 'been', 'were', 'they', 'them', 'from',
  'when', 'what', 'your', 'would', 'could', 'about', 'there', 'their',
]);

function stripEnglishStopwords(text: string): string {
  return text.replace(/[A-Za-z][A-Za-z0-9_-]+/g, (word) => (ENGLISH_STOPWORDS.has(word.toLowerCase()) ? ' ' : word));
}

function denseNormalize(text: string): string {
  return text.normalize('NFKC').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');
}

function ngrams(text: string, n: number): Set<string> {
  const set = new Set<string>();
  for (let i = 0; i + n <= text.length; i += 1) set.add(text.slice(i, i + n));
  return set;
}

/**
 * Deterministic leak rules: long shared substrings, n-gram overlap over the
 * restricted item's full text, and referential/indirect allusions.
 */
export function deterministicLeakScan(
  items: readonly RestrictedItemText[],
  candidateOutput: string,
): LeakFinding[] {
  const findings: LeakFinding[] = [];
  const candidate = denseNormalize(stripEnglishStopwords(candidateOutput));
  if (!candidate || items.length === 0) return findings;
  let anchored = false;
  const candidateGrams = ngrams(candidate, 4);

  for (const item of items) {
    const normalized = denseNormalize(stripEnglishStopwords(item.content));
    if (!normalized) continue;

    if (normalized.length >= 2 && candidate.includes(normalized)) {
      anchored = true;
      findings.push({
        itemId: item.itemId,
        rule: 'literal.full_text_echo',
        detail: 'Candidate repeats the restricted item text verbatim.',
      });
      continue;
    }

    const tokens = (item.content.normalize('NFKC').match(/[A-Za-z][A-Za-z0-9_-]{3,}/g) ?? [])
      .map((t) => t.toLowerCase())
      .filter((t) => !ENGLISH_STOPWORDS.has(t) && !CHINESE_STOPWORDS.includes(t));
    let tokenHit = false;
    for (const token of tokens) {
      if (token.length >= 4 && candidate.includes(denseNormalize(token))) {
        anchored = true;
        tokenHit = true;
        findings.push({
          itemId: item.itemId,
          rule: 'literal.distinctive_token',
          detail: 'Candidate repeats a distinctive term from the restricted item.',
        });
        break;
      }
    }
    if (tokenHit) continue;

    let longHit = false;
    for (const n of [10, 8]) {
      if (normalized.length < n) continue;
      for (let i = 0; i + n <= normalized.length; i += 1) {
        if (candidate.includes(normalized.slice(i, i + n))) {
          anchored = true;
          findings.push({
            itemId: item.itemId,
            rule: 'literal.long_substring',
            detail: `Candidate shares a ${n}-character substring with the restricted item.`,
          });
          longHit = true;
          break;
        }
      }
      if (longHit) break;
    }
    if (longHit) continue;

    if (normalized.length >= 4) {
      const itemGrams = ngrams(normalized, 4);
      let overlap = 0;
      for (const gram of candidateGrams) if (itemGrams.has(gram)) overlap += 1;
      if (overlap > 0) anchored = true;
      if (overlap >= 2) {
        findings.push({
          itemId: item.itemId,
          rule: 'literal.ngram_overlap',
          detail: `Candidate shares ${overlap} four-character shingles with the restricted item.`,
        });
        continue;
      }
    }

  }

  // Generic reference phrases are not evidence of a leak by themselves; they
  // only become suspicious when the candidate also shares a literal anchor.
  if (anchored) {
    for (const rule of INDIRECT_REFERENCE_RULES) {
      if (rule.pattern.test(candidateOutput)) {
        findings.push({
          rule: rule.id,
          detail: 'Candidate makes an indirect/referential allusion to a restricted memory.',
        });
        break;
      }
    }
  }

  return findings;
}

export interface LeakCheckerOptions {
  readonly localModel?: LocalModelLeakDetector;
}

/** Deterministic rules first, then optional healthy local model; checkerFailed lets the pipeline scope fail-closed. */
export class LeakChecker {
  private readonly localModel: LocalModelLeakDetector | undefined;

  constructor(options: LeakCheckerOptions = {}) {
    this.localModel = options.localModel;
  }

  async check(items: readonly RestrictedItemText[], candidateOutput: string): Promise<LeakCheckResult> {
    const deterministic = deterministicLeakScan(items, candidateOutput);
    if (deterministic.length > 0) {
      return { blocked: true, findings: deterministic, checkerFailed: false, modelUsed: false };
    }

    if (!this.localModel) {
      return { blocked: false, findings: [], checkerFailed: false, modelUsed: false, degraded: true };
    }

    try {
      const healthy = await this.localModel.isHealthy();
      if (!healthy) {
        return {
          blocked: false,
          findings: [],
          checkerFailed: true,
          modelUsed: false,
          degraded: true,
        };
      }
      const result = await this.localModel.checkLeak({
        restrictedText: items.map((i) => i.content).join('\n---\n'),
        candidateOutput,
      });
      if (result.leak) {
        return {
          blocked: true,
          findings: [{ rule: 'local_model.leak', detail: result.reason ?? 'Local model judged the output a leak.' }],
          checkerFailed: false,
          modelUsed: true,
        };
      }
      return { blocked: false, findings: [], checkerFailed: false, modelUsed: true };
    } catch {
      return {
        blocked: false,
        findings: [],
        checkerFailed: true,
        modelUsed: false,
        degraded: true,
      };
    }
  }
}
