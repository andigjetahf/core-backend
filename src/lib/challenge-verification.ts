import { randomBytes, timingSafeEqual } from 'node:crypto';

export type VerificationType = 'FLAG' | 'AUTO_CHECK' | 'MANUAL';
export type AutoCheckType = 'HTTP_API' | 'WEBHOOK' | 'EXEC_COMMAND';

export interface AutoCheckConfig {
  path?: string;
  method?: 'GET' | 'POST';
  expectedStatus?: number;
  jsonPath?: string;
  expectedValue?: string;
  bodyContains?: string;
  juiceShopMode?: boolean;
  juiceShopMinSolved?: number;
  juiceShopChallengeKey?: string;
  command?: string;
  expectedOutput?: string;
}

export const VALID_VERIFICATION_TYPES = new Set<VerificationType>(['FLAG', 'AUTO_CHECK', 'MANUAL']);
export const VALID_AUTO_CHECK_TYPES = new Set<AutoCheckType>(['HTTP_API', 'WEBHOOK', 'EXEC_COMMAND']);

export function normalizeVerificationType(raw: unknown): VerificationType | null {
  if (raw === undefined || raw === null || String(raw).trim() === '') return null;
  const upper = String(raw).trim().toUpperCase();
  return VALID_VERIFICATION_TYPES.has(upper as VerificationType) ? (upper as VerificationType) : null;
}

export function normalizeAutoCheckType(raw: unknown): AutoCheckType | null {
  if (raw === undefined || raw === null || String(raw).trim() === '') return null;
  const upper = String(raw).trim().toUpperCase();
  return VALID_AUTO_CHECK_TYPES.has(upper as AutoCheckType) ? (upper as AutoCheckType) : null;
}

export function normalizeAutoCheckConfigFromDb(raw: unknown): AutoCheckConfig {
  if (!raw) return {};
  let obj: any = raw;
  if (typeof raw === 'string') {
    try {
      obj = JSON.parse(raw);
    } catch {
      return {};
    }
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return {};

  const cfg: AutoCheckConfig = {};
  if (typeof obj.path === 'string' && obj.path.trim()) cfg.path = obj.path.trim();
  if (obj.method === 'POST' || obj.method === 'GET') cfg.method = obj.method;
  if (typeof obj.expectedStatus === 'number' && !isNaN(obj.expectedStatus)) {
    cfg.expectedStatus = obj.expectedStatus;
  }
  if (typeof obj.jsonPath === 'string' && obj.jsonPath.trim()) cfg.jsonPath = obj.jsonPath.trim();
  if (obj.expectedValue !== undefined && obj.expectedValue !== null && String(obj.expectedValue) !== '') {
    cfg.expectedValue = String(obj.expectedValue);
  }
  if (typeof obj.bodyContains === 'string' && obj.bodyContains.trim()) {
    cfg.bodyContains = obj.bodyContains.trim();
  }
  if (typeof obj.juiceShopMode === 'boolean') cfg.juiceShopMode = obj.juiceShopMode;
  if (typeof obj.juiceShopMinSolved === 'number' && !isNaN(obj.juiceShopMinSolved)) {
    cfg.juiceShopMinSolved = Math.max(1, Math.floor(obj.juiceShopMinSolved));
  }
  if (typeof obj.juiceShopChallengeKey === 'string' && obj.juiceShopChallengeKey.trim()) {
    cfg.juiceShopChallengeKey = obj.juiceShopChallengeKey.trim();
  }
  if (typeof obj.command === 'string' && obj.command.trim()) cfg.command = obj.command.trim();
  if (typeof obj.expectedOutput === 'string' && obj.expectedOutput.trim()) {
    cfg.expectedOutput = obj.expectedOutput.trim();
  }
  return cfg;
}

export function sanitizeVerificationConfig(
  input: {
    verificationType?: unknown;
    flag?: unknown;
    dynamicFlag?: unknown;
    flagCaseSensitive?: unknown;
    autoCheckType?: unknown;
    autoCheckConfig?: unknown;
    manualInstructions?: unknown;
  },
  options: { requireFlagWhenStatic?: boolean } = {}
): {
  verificationType: VerificationType;
  flag: string | null;
  dynamicFlag: boolean;
  flagCaseSensitive: boolean;
  autoCheckType: AutoCheckType;
  autoCheckConfig: AutoCheckConfig;
  manualInstructions: string | null;
  error?: string;
} {
  const rawType = input.verificationType;
  let verificationType: VerificationType = 'FLAG';
  if (rawType !== undefined && String(rawType).trim() !== '') {
    const parsedType = normalizeVerificationType(rawType);
    if (!parsedType) {
      return {
        verificationType: 'FLAG',
        flag: null,
        dynamicFlag: false,
        flagCaseSensitive: true,
        autoCheckType: 'HTTP_API',
        autoCheckConfig: {},
        manualInstructions: null,
        error: 'verificationType duhet të jetë FLAG, AUTO_CHECK ose MANUAL.',
      };
    }
    verificationType = parsedType;
  }

  const dynamicFlag = Boolean(input.dynamicFlag);
  const flagCaseSensitive =
    input.flagCaseSensitive === undefined ? true : Boolean(input.flagCaseSensitive);
  const rawFlag =
    input.flag !== undefined && input.flag !== null ? String(input.flag).trim() : '';
  const flag = rawFlag ? rawFlag.slice(0, 512) : null;

  const rawAutoType = input.autoCheckType;
  let autoCheckType: AutoCheckType = 'HTTP_API';
  if (rawAutoType !== undefined && String(rawAutoType).trim() !== '') {
    const parsedAuto = normalizeAutoCheckType(rawAutoType);
    if (!parsedAuto) {
      return {
        verificationType,
        flag,
        dynamicFlag,
        flagCaseSensitive,
        autoCheckType: 'HTTP_API',
        autoCheckConfig: {},
        manualInstructions: null,
        error: 'autoCheckType duhet të jetë HTTP_API, WEBHOOK ose EXEC_COMMAND.',
      };
    }
    autoCheckType = parsedAuto;
  }

  const cfg = normalizeAutoCheckConfigFromDb(input.autoCheckConfig);
  const manualInstructions =
    input.manualInstructions !== undefined && input.manualInstructions !== null
      ? String(input.manualInstructions).trim().slice(0, 2000) || null
      : null;

  if (verificationType === 'FLAG' && options.requireFlagWhenStatic && !dynamicFlag && !flag) {
    return {
      verificationType,
      flag,
      dynamicFlag,
      flagCaseSensitive,
      autoCheckType,
      autoCheckConfig: cfg,
      manualInstructions,
      error: 'Ju lutem shkruani Flag-un e saktë ose aktivizoni opsionin "Flag Dinamik".',
    };
  }

  if (verificationType === 'AUTO_CHECK') {
    if (autoCheckType === 'HTTP_API') {
      const pathStr = cfg.path || (cfg.juiceShopMode ? '/api/Challenges' : '');
      if (!pathStr || !pathStr.startsWith('/') || pathStr.startsWith('//')) {
        return {
          verificationType,
          flag,
          dynamicFlag,
          flagCaseSensitive,
          autoCheckType,
          autoCheckConfig: cfg,
          manualInstructions,
          error: 'Për Kontroll HTTP/API, Path-i duhet të fillojë me "/" (p.sh. /api/Challenges ose /verify).',
        };
      }
      cfg.path = pathStr;
      cfg.method = cfg.method === 'POST' ? 'POST' : 'GET';
      cfg.expectedStatus = cfg.expectedStatus || 200;
    } else if (autoCheckType === 'EXEC_COMMAND') {
      if (!cfg.command || !cfg.command.trim()) {
        return {
          verificationType,
          flag,
          dynamicFlag,
          flagCaseSensitive,
          autoCheckType,
          autoCheckConfig: cfg,
          manualInstructions,
          error: 'Për Kontroll me Komandë (EXEC_COMMAND), shkruani komandën e verifikimit.',
        };
      }
    }
  }

  return {
    verificationType,
    flag,
    dynamicFlag,
    flagCaseSensitive,
    autoCheckType,
    autoCheckConfig: cfg,
    manualInstructions,
  };
}

export function generateDynamicFlag(templateOrPrefix?: string | null, username?: string | null): string {
  const userSlug = (username || 'student')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '')
    .slice(0, 12) || 'student';
  const randHex = randomBytes(6).toString('hex');

  const raw = (templateOrPrefix || '').trim();
  if (!raw) {
    return `CTF{hf_${userSlug}_${randHex}}`;
  }

  const innerMatch = raw.match(/^([A-Za-z0-9_-]+)\{([^}]*)\}$/);
  if (innerMatch) {
    const outer = innerMatch[1];
    const inner = innerMatch[2].replace(/[^A-Za-z0-9_-]/g, '_').replace(/_+/g, '_').replace(/^_|_$/g, '');
    const core = inner ? `${inner}_${userSlug}_${randHex}` : `${userSlug}_${randHex}`;
    return `${outer}{${core}}`;
  }

  const cleanPrefix = raw.replace(/[^A-Za-z0-9_-]/g, '_').replace(/_+/g, '_').replace(/^_|_$/g, '');
  return `CTF{${cleanPrefix || 'lab'}_${userSlug}_${randHex}}`;
}

function getNestedValue(obj: any, dotPath: string): unknown {
  const parts = dotPath.split('.').map((p) => p.trim()).filter(Boolean);
  let cur: any = obj;
  for (const part of parts) {
    if (cur === null || cur === undefined) return undefined;
    if (Array.isArray(cur) && /^\d+$/.test(part)) {
      cur = cur[Number(part)];
    } else if (typeof cur === 'object') {
      cur = cur[part];
    } else {
      return undefined;
    }
  }
  return cur;
}

const JUICE_SHOP_KEY_ALIASES: Record<string, string[]> = {
  scoreboardchallenge: ['scoreboardchallenge', 'score board'],
  localxsschallenge: ['localxsschallenge', 'dom xss'],
  xssbonuschallenge: ['xssbonuschallenge', 'bonus payload'],
  privacypolicychallenge: ['privacypolicychallenge', 'privacy policy'],
  errorhandlingchallenge: ['errorhandlingchallenge', 'error handling'],
  confidentialdocumentchallenge: ['confidentialdocumentchallenge', 'confidential document'],
  zerostarschallenge: ['zerostarschallenge', 'zero stars'],
  repetitiveregistrationchallenge: ['repetitiveregistrationchallenge', 'repetitive registration'],
  redirectcryptocurrencychallenge: [
    'redirectcryptocurrencychallenge',
    'redirectallowlistchallenge',
    'outdated allowlist',
  ],
  redirectallowlistchallenge: [
    'redirectallowlistchallenge',
    'redirectcryptocurrencychallenge',
    'outdated allowlist',
  ],
  bullychatbotchallenge: ['bullychatbotchallenge', 'bully chatbot'],
  // Faza 23: Alias i sigurt për verifikimin automatik të Sfidës #21 (21. Login Jim)
  loginjimchallenge: ['loginjimchallenge', 'login jim'],
  // Faza 24: Alias i sigurt për verifikimin automatik të Sfidës #22 (22. Login Bender)
  loginbenderchallenge: ['loginbenderchallenge', 'login bender'],
  // Faza 25: Alias i sigurt për verifikimin automatik të Sfidës #23 (23. Password Strength)
  weakpasswordchallenge: ['weakpasswordchallenge', 'password strength'],
  // Faza 26: Alias i sigurt për verifikimin automatik të Sfidës #24 (24. Five-Star Feedback)
  fivestarfeedbackchallenge: ['fivestarfeedbackchallenge', 'five-star feedback', 'five star feedback'],
  // Faza 27: Alias i sigurt për verifikimin automatik të Sfidës #25 (25. Weird Crypto)
  weirdcryptochallenge: ['weirdcryptochallenge', 'weird crypto'],
  // Faza 28: Alias i sigurt për verifikimin automatik të Sfidës #26 (26. Deprecated Interface)
  deprecatedinterfacechallenge: ['deprecatedinterfacechallenge', 'deprecated interface'],
  // Faza 29: Alias i sigurt për verifikimin automatik të Sfidës #27 (27. Reflected XSS)
  reflectedxsschallenge: ['reflectedxsschallenge', 'reflected xss'],
  // Faza 30: Alias i sigurt për verifikimin automatik të Sfidës #28 (28. CSRF)
  csrfchallenge: ['csrfchallenge', 'csrf', 'cross-site request forgery'],
  // Faza 31: Alias i sigurt për verifikimin automatik të Sfidës #29 (29. Manipulate Basket)
  basketmanipulatechallenge: ['basketmanipulatechallenge', 'manipulate basket', 'view staff basket'],
  // Faza 32: Alias i sigurt për verifikimin automatik të Sfidës #30 (30. Admin Registration)
  adminregistrationchallenge: ['adminregistrationchallenge', 'admin registration'],
};

export function evaluateHttpCheckResult(params: {
  statusCode: number;
  bodyText: string;
  cfg: AutoCheckConfig;
}): { passed: boolean; reason: string; proofLabel: string } {
  const { statusCode, bodyText, cfg } = params;
  const expectedStatus = cfg.expectedStatus ?? 200;
  if (statusCode !== expectedStatus) {
    return {
      passed: false,
      reason: `Shërbimi ktheu HTTP ${statusCode} (pritej HTTP ${expectedStatus}).`,
      proofLabel: `HTTP ${statusCode}`,
    };
  }

  // Preset mode: OWASP Juice Shop /api/Challenges JSON
  if (cfg.juiceShopMode || (cfg.path === '/api/Challenges' && bodyText.includes('"solved"'))) {
    try {
      const json = JSON.parse(bodyText);
      const list = Array.isArray(json?.data) ? json.data : Array.isArray(json) ? json : [];
      const solvedItems = list.filter((c: any) => c && c.solved === true);
      if (cfg.juiceShopChallengeKey) {
        const keyLower = cfg.juiceShopChallengeKey.trim().toLowerCase();
        const acceptedSet = new Set(JUICE_SHOP_KEY_ALIASES[keyLower] || [keyLower]);
        const hit = solvedItems.find(
          (c: any) =>
            acceptedSet.has(String(c.key || '').trim().toLowerCase()) ||
            acceptedSet.has(String(c.name || '').trim().toLowerCase())
        );
        if (hit) {
          return {
            passed: true,
            reason: `U konfirmua zgjidhja e "${hit.name || hit.key}" në OWASP Juice Shop.`,
            proofLabel: `AUTO:JUICE:${hit.key || hit.name}`,
          };
        }
        return {
          passed: false,
          reason: `Sfida "${cfg.juiceShopChallengeKey}" nuk është zgjidhur ende brenda Juice Shop.`,
          proofLabel: 'AUTO:UNSOLVED',
        };
      }

      const minSolved = cfg.juiceShopMinSolved ?? 1;
      if (solvedItems.length >= minSolved) {
        const names = solvedItems
          .slice(0, 3)
          .map((c: any) => c.name || c.key)
          .join(', ');
        return {
          passed: true,
          reason: `U verifikuan ${solvedItems.length} sfidë(a) të zgjidhura (${names}).`,
          proofLabel: `AUTO:JUICE:${solvedItems.length}_SOLVED`,
        };
      }
      return {
        passed: false,
        reason: `Deri tani janë zgjidhur ${solvedItems.length}/${minSolved} sfida brenda Juice Shop.`,
        proofLabel: 'AUTO:UNSOLVED',
      };
    } catch {
      return {
        passed: false,
        reason: 'Përgjigjja JSON nga /api/Challenges nuk u lexua dot.',
        proofLabel: 'AUTO:PARSE_ERROR',
      };
    }
  }

  if (cfg.jsonPath) {
    try {
      const parsed = JSON.parse(bodyText);
      const actual = getNestedValue(parsed, cfg.jsonPath);
      if (actual === undefined || actual === null) {
        // Anti-Spoiler: mos ekspozoni emrin e fushës JSON të verifikuesit te studenti.
        return {
          passed: false,
          reason: 'Kushti i verifikimit nuk u plotësua ende.',
          proofLabel: 'AUTO:JSON_MISSING',
        };
      }
      const expected = cfg.expectedValue !== undefined ? String(cfg.expectedValue).trim() : 'true';
      if (String(actual).trim().toLowerCase() === expected.toLowerCase()) {
        return {
          passed: true,
          // Anti-Spoiler: mesazh gjenerik edhe në sukses që të mos zbulohet struktura e brendshme e verifikuesit.
          reason: 'Kushti i verifikimit u plotësua me sukses.',
          proofLabel: `AUTO:HTTP:${cfg.jsonPath}=${String(actual)}`,
        };
      }
      return {
        passed: false,
        reason: 'Kushti i verifikimit nuk u plotësua ende.',
        proofLabel: 'AUTO:MISMATCH',
      };
    } catch {
      return {
        passed: false,
        reason: 'Përgjigjja nga lab-i nuk është e vlefshme për verifikim.',
        proofLabel: 'AUTO:NOT_JSON',
      };
    }
  }

  if (cfg.bodyContains) {
    if (bodyText.includes(cfg.bodyContains)) {
      return {
        passed: true,
        // Anti-Spoiler: mos e shfaqni vlerën e cfg.bodyContains as në mesazhin e suksesit.
        reason: 'Kushti i verifikimit u plotësua me sukses.',
        proofLabel: `AUTO:HTTP_MATCH`,
      };
    }
    return {
      passed: false,
      reason: 'Kushti i verifikimit nuk u plotësua ende.',
      proofLabel: 'AUTO:BODY_MISMATCH',
    };
  }

  return {
    passed: true,
    reason: `Kontrolli HTTP ${cfg.path || '/'} ktheu HTTP ${statusCode}.`,
    proofLabel: `AUTO:HTTP_${statusCode}`,
  };
}

export function safeCompareStrings(a: string, b: string, caseSensitive: boolean): boolean {
  const left = caseSensitive ? a : a.toLowerCase();
  const right = caseSensitive ? b : b.toLowerCase();
  const bufA = Buffer.from(left, 'utf8');
  const bufB = Buffer.from(right, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

export type FlagAntiCheatBlockCode =
  | 'STOLEN_DYNAMIC_FLAG'
  | 'UNOPENED_OR_CLOSED_DYNAMIC_FLAG'
  | 'TEMPLATE_FLAG_WITHOUT_LAB'
  | 'STATIC_FLAG_WITHOUT_ACTIVE_LAB';

export type FlagPolicyEvaluationResult =
  | {
      action: 'ALLOW';
      method: 'FLAG' | 'DYNAMIC_FLAG';
      matchedInstanceId: string | null;
    }
  | {
      action: 'BLOCK_CHEAT';
      code: FlagAntiCheatBlockCode;
      matchedOwnerUserId?: string;
      matchedChallengeId?: string;
    }
  | {
      action: 'REQUIRE_ACTIVE_LAB';
      provisioning: boolean;
    }
  | {
      action: 'REJECT_WRONG_FLAG';
      staleClosedSessionMatch?: boolean;
    }
  | {
      action: 'MISSING_CONFIG';
    };

export interface FlagPolicyInput {
  submittedFlag: string;
  dynamicFlagEnabled: boolean;
  caseSensitive: boolean;
  staticFlag: string | null;
  hasActiveRunningInstance: boolean;
  hasProvisioningInstance: boolean;
  activeRunningInstanceId?: string | null;
  activeRunningDynamicFlags: Array<{ id: string; dynamicFlag: string }>;
  closedOrPreUnblockDynamicFlags: Array<{ id: string; dynamicFlag: string }>;
  otherUsersDynamicFlags: Array<{
    id: string;
    userId: string;
    challengeId: string;
    dynamicFlag: string;
  }>;
}

/**
 * Evaluates flag submissions against active-lab and flag-sharing anti-cheat rules.
 * Regular users must have an active RUNNING instance for the target challenge and
 * may never submit another student's dynamic flag or an unstarted/closed session flag.
 */
export function evaluateFlagAntiCheatPolicy(input: FlagPolicyInput): FlagPolicyEvaluationResult {
  const {
    submittedFlag,
    dynamicFlagEnabled,
    caseSensitive,
    staticFlag,
    hasActiveRunningInstance,
    hasProvisioningInstance,
    activeRunningInstanceId,
    activeRunningDynamicFlags,
    closedOrPreUnblockDynamicFlags,
    otherUsersDynamicFlags,
  } = input;

  if (dynamicFlagEnabled) {
    for (const inst of activeRunningDynamicFlags) {
      if (inst.dynamicFlag && safeCompareStrings(submittedFlag, inst.dynamicFlag, caseSensitive)) {
        return {
          action: 'ALLOW',
          method: 'DYNAMIC_FLAG',
          matchedInstanceId: inst.id,
        };
      }
    }

    for (const other of otherUsersDynamicFlags) {
      if (other.dynamicFlag && safeCompareStrings(submittedFlag, other.dynamicFlag, caseSensitive)) {
        return {
          action: 'BLOCK_CHEAT',
          code: 'STOLEN_DYNAMIC_FLAG',
          matchedOwnerUserId: other.userId,
          matchedChallengeId: other.challengeId,
        };
      }
    }

    for (const oldInst of closedOrPreUnblockDynamicFlags) {
      if (oldInst.dynamicFlag && safeCompareStrings(submittedFlag, oldInst.dynamicFlag, caseSensitive)) {
        if (!hasActiveRunningInstance) {
          return {
            action: 'BLOCK_CHEAT',
            code: 'UNOPENED_OR_CLOSED_DYNAMIC_FLAG',
          };
        }
        return {
          action: 'REJECT_WRONG_FLAG',
          staleClosedSessionMatch: true,
        };
      }
    }

    if (staticFlag && !hasActiveRunningInstance && safeCompareStrings(submittedFlag, staticFlag, caseSensitive)) {
      return {
        action: 'BLOCK_CHEAT',
        code: 'TEMPLATE_FLAG_WITHOUT_LAB',
      };
    }

    if (!hasActiveRunningInstance) {
      return {
        action: 'REQUIRE_ACTIVE_LAB',
        provisioning: hasProvisioningInstance,
      };
    }

    return { action: 'REJECT_WRONG_FLAG' };
  }

  if (!staticFlag) {
    return { action: 'MISSING_CONFIG' };
  }

  if (safeCompareStrings(submittedFlag, staticFlag, caseSensitive)) {
    if (!hasActiveRunningInstance) {
      return {
        action: 'BLOCK_CHEAT',
        code: 'STATIC_FLAG_WITHOUT_ACTIVE_LAB',
      };
    }
    return {
      action: 'ALLOW',
      method: 'FLAG',
      matchedInstanceId: activeRunningInstanceId ?? null,
    };
  }

  if (!hasActiveRunningInstance) {
    return {
      action: 'REQUIRE_ACTIVE_LAB',
      provisioning: hasProvisioningInstance,
    };
  }

  return { action: 'REJECT_WRONG_FLAG' };
}
