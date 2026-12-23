import { config } from '../config';

export interface LessonUnlockItem {
  lessonId: string;
  title: string;
  category: string;
  extraCategories?: string[];
  challengeSlug: string | null;
  extraChallengeSlugs?: string[];
  progressPercent: number;
  isUnlocked: boolean;
  rewardAwarded: boolean;
}

export interface ChallengeLessonGate {
  isLockedByLesson: boolean;
  requiredLessonId: string | null;
  requiredLessonTitle: string | null;
  lessonProgressPercent: number | null;
  lessonRewardAwarded: boolean;
}

const OPEN_GATE: ChallengeLessonGate = {
  isLockedByLesson: false,
  requiredLessonId: null,
  requiredLessonTitle: null,
  lessonProgressPercent: null,
  lessonRewardAwarded: false,
};

// Merr statusin e mësimeve (>75% -> e hapur) për një përdorues nga CT 106 (Lessons).
// Fail-open: nëse CT 106 nuk është i arritshëm ose nuk është konfiguruar, kthen `null`
// që studentët të mos bllokohen jashtë laboratorëve gjatë rinisjeve/mirëmbajtjes së CT 106.
export async function getUserLessonUnlockStatus(params: {
  userId: string;
  level: string;
  team: string | null;
  isAdmin: boolean;
  isTester: boolean;
  timeoutMs?: number;
}): Promise<LessonUnlockItem[] | null> {
  if (!config.lessonsServiceUrl || !config.lessonsInternalSecret || !params.userId) {
    return null;
  }

  const qs = new URLSearchParams({
    level: params.level || 'Easy',
    isAdmin: params.isAdmin ? 'true' : 'false',
    isTester: params.isTester ? 'true' : 'false',
  });
  if (params.team) {
    qs.set('team', params.team);
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), params.timeoutMs ?? 2000);
  try {
    const res = await fetch(
      `${config.lessonsServiceUrl}/api/internal/lessons/unlocks/${encodeURIComponent(
        params.userId
      )}?${qs.toString()}`,
      {
        method: 'GET',
        headers: { 'x-internal-secret': config.lessonsInternalSecret },
        signal: controller.signal,
      }
    );
    if (!res.ok) {
      return null;
    }
    const data = (await res.json()) as { lessons?: LessonUnlockItem[] };
    return Array.isArray(data?.lessons) ? data.lessons : null;
  } catch {
    // Fail-open: mos i blloko sfidat nëse CT 106 është përkohësisht offline.
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// Vendos nëse një sfidë është e hapur apo e mbyllur sipas rregullit:
// 1) Lidhja direkte (`challengeSlug` ose `extraChallengeSlugs`), nëse ekziston.
// 2) Përndryshe, fallback te mësimi/mësimet e së njëjtës kategori (`category` ose `extraCategories`, pa `challengeSlug` kryesor).
// 3) Sfidat pa asnjë mësim mbeten të hapura.
// 4) `ADMIN` dhe `CTFTester` i anashkalojnë gjithmonë bllokimet.
export function resolveChallengeLessonGate(params: {
  challengeSlug: string;
  challengeCategory: string;
  unlockItems: LessonUnlockItem[] | null;
  bypassLock: boolean;
}): ChallengeLessonGate {
  if (!params.unlockItems || params.unlockItems.length === 0) {
    return OPEN_GATE;
  }

  const slugNorm = (params.challengeSlug || '').trim().toLowerCase();
  const catNorm = (params.challengeCategory || '').trim().toLowerCase();

  const directMatches = params.unlockItems.filter((item) => {
    if (!slugNorm) return false;
    if ((item.challengeSlug || '').trim().toLowerCase() === slugNorm) return true;
    return (
      Array.isArray(item.extraChallengeSlugs) &&
      item.extraChallengeSlugs.some((s) => String(s || '').trim().toLowerCase() === slugNorm)
    );
  });

  const matched =
    directMatches.length > 0
      ? directMatches
      : params.unlockItems.filter((item) => {
          if (item.challengeSlug || !catNorm) return false;
          if ((item.category || '').trim().toLowerCase() === catNorm) return true;
          return (
            Array.isArray(item.extraCategories) &&
            item.extraCategories.some((c) => String(c || '').trim().toLowerCase() === catNorm)
          );
        });

  if (matched.length === 0) {
    return OPEN_GATE;
  }

  // Zgjedhim mësimin me progresin më të lartë për ta shfaqur te karta e sfidës.
  const best = matched.reduce((acc, item) =>
    item.progressPercent > acc.progressPercent ? item : acc
  );
  const anyUnlocked = matched.some((item) => item.isUnlocked);
  const anyRewarded = matched.some((item) => item.rewardAwarded);

  return {
    isLockedByLesson: params.bypassLock ? false : !anyUnlocked,
    requiredLessonId: best.lessonId,
    requiredLessonTitle: best.title,
    lessonProgressPercent: best.progressPercent,
    lessonRewardAwarded: anyRewarded,
  };
}
