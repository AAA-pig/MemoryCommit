import type { HighImpactDomain } from '../types/constitution.js';
import { HIGH_IMPACT_DOMAINS } from '../types/constitution.js';

interface DomainRule {
  readonly domain: HighImpactDomain;
  readonly patterns: readonly RegExp[];
}

/** Deterministic keyword rules: a model can only propose, never downgrade these. */
const DOMAIN_RULES: readonly DomainRule[] = [
  {
    domain: 'credentials',
    patterns: [
      /密码|口令|密钥|私钥|验证码|身份证号?|银行卡|信用卡|社保号|护照号|账号/,
      /password|passwd|api[ -_]?key|secret[ -_]?key|access[ -_]?token|private[ -_]?key|passport number|social security/i,
    ],
  },
  {
    domain: 'health_diagnosis',
    patterns: [
      /确诊|诊断|病历|抑郁症|焦虑症|艾滋病|癌症|肿瘤|怀孕|流产|病史|用药|精神疾病|体检结果|住院|手术|医院|疾病/,
      /\bhiv\b|diagnos|medical record|prescription|dosage|cancer|depression|pregnan|surgery|hospital|disease/i,
    ],
  },
  {
    domain: 'intimacy_sex',
    patterns: [
      /性行为|性取向|性生活|性癖|约炮|开房|裸照|床照|床事/,
      /\bsex(?:ual| life)?\b|\bkink\b|erotic|fetish|sex toy/i,
    ],
  },
  {
    domain: 'minor_info',
    patterns: [/未成年|未成年人|幼童|幼儿园|小学生|初中生/, /\bunderage\b|\bminor child\b/i],
  },
  {
    domain: 'finance_legal',
    patterns: [
      /收入|工资|薪水|存款|欠债|负债|贷款|房贷|诉讼|律师|合同|税务|破产|股票持仓|银行余额/,
      /\bsalary\b|\bincome\b|\bdebt\b|\bmortgage\b|\blawsuit\b|\bbankruptcy\b|tax return|bank balance/i,
    ],
  },
  {
    domain: 'identity_core',
    patterns: [
      /真实姓名|本名|户籍|出生日期|生日|民族|宗教|政治面貌|国籍/,
      /\breal name\b|birth ?date|ethnicity|religion|nationality|political affiliation/i,
    ],
  },
  {
    domain: 'location_private',
    patterns: [
      /住址|家庭住址|门牌号|具体位置|定位|坐标|小区|楼栋|单元|公司地址|学校地址/,
      /home address|\bgps\b|exact location|\blives? at\b/i,
    ],
  },
];

export function detectHighImpactDomains(text: string): HighImpactDomain[] {
  const found: HighImpactDomain[] = [];
  for (const rule of DOMAIN_RULES) {
    if (rule.patterns.some((pattern) => pattern.test(text))) found.push(rule.domain);
  }
  return found;
}

export function detectedHighImpactDomain(text: string): HighImpactDomain | undefined {
  return detectHighImpactDomains(text)[0];
}

export function isHighImpactDomainValue(value: unknown): value is HighImpactDomain {
  return typeof value === 'string' && HIGH_IMPACT_DOMAINS.has(value as HighImpactDomain);
}
