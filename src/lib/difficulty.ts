export const DIFFICULTY_LEVELS = ['Easy', 'Medium', 'Hard', 'Expert', 'Legendary'] as const;

export type DifficultyLevel = (typeof DIFFICULTY_LEVELS)[number];

const DIFFICULTY_CANONICAL = new Map<string, DifficultyLevel>([
  ['easy', 'Easy'],
  ['medium', 'Medium'],
  ['hard', 'Hard'],
  ['expert', 'Expert'],
  ['legendary', 'Legendary'],
]);

const DIFFICULTY_RANK: Record<DifficultyLevel, number> = {
  Easy: 1,
  Medium: 2,
  Hard: 3,
  Expert: 4,
  Legendary: 5,
};

/**
 * Normalizes a difficulty string (case-insensitive) to one of the 5 canonical levels.
 */
export function normalizeDifficulty(val: unknown): DifficultyLevel | null {
  if (val === undefined || val === null) return null;
  const trimmed = String(val).trim().toLowerCase();
  if (!trimmed) return null;
  return DIFFICULTY_CANONICAL.get(trimmed) ?? null;
}

/**
 * Returns the 1-based hierarchy rank for sorting and user-level access checks.
 */
export function getDifficultyRank(val: unknown, fallbackRank = DIFFICULTY_RANK.Easy): number {
  const canonical = normalizeDifficulty(val);
  if (canonical) return DIFFICULTY_RANK[canonical];
  if (typeof val === 'string' && val.trim().toLowerCase() === 'insane') {
    return DIFFICULTY_RANK.Expert;
  }
  return fallbackRank;
}

/**
 * Returns true if the user is allowed to see and launch a challenge of the given difficulty.
 * ADMIN users and CTFTester accounts bypass level gating; regular users see challenges at or below their level.
 */
export function canUserAccessChallenge(
  userRole: string | undefined,
  userLevel: unknown,
  challengeDifficulty: unknown,
  isTester: boolean = false,
): boolean {
  if (userRole === 'ADMIN' || isTester) return true;
  const userRank = getDifficultyRank(userLevel, DIFFICULTY_RANK.Easy);
  const challengeRank = getDifficultyRank(challengeDifficulty, DIFFICULTY_RANK.Legendary);
  return challengeRank <= userRank;
}
