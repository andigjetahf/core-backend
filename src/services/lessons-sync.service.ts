import { config } from '../config';

// Dërgon njoftime jo-bllokuese (fire-and-forget) te CT 106 (Lessons) kur ndryshohen/fshihen sfidat ose përdoruesit.
async function postToLessonsInternal(path: string, body: unknown): Promise<void> {
  if (!config.lessonsServiceUrl || !config.lessonsInternalSecret) {
    return;
  }

  try {
    const res = await fetch(`${config.lessonsServiceUrl}${path}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Internal-Secret': config.lessonsInternalSecret,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(3000),
    });

    if (!res.ok) {
      const text = await res.text().catch(() => '');
      console.warn(`[LessonsSync] ${path} returned HTTP ${res.status}: ${text.slice(0, 180)}`);
    }
  } catch (err: any) {
    console.warn(`[LessonsSync] Non-blocking sync warning for ${path}:`, err?.message || err);
  }
}

export const lessonsSyncService = {
  notifyChallengeUpdated(oldSlug: string, newSlug: string, newName: string): void {
    if (!oldSlug || !newSlug) return;
    void postToLessonsInternal('/api/internal/lessons/sync/challenge-updated', {
      oldSlug,
      newSlug,
      newName,
    });
  },

  notifyChallengeDeleted(slug: string): void {
    if (!slug) return;
    this.notifyChallengesDeleted([slug]);
  },

  notifyChallengesDeleted(slugs: string[]): void {
    const cleaned = Array.from(
      new Set(slugs.map((s) => String(s || '').trim().toLowerCase()).filter(Boolean))
    );
    if (cleaned.length === 0) return;
    void postToLessonsInternal('/api/internal/lessons/sync/challenge-deleted', {
      slugs: cleaned,
      ...(cleaned.length === 1 ? { slug: cleaned[0] } : {}),
    });
  },

  notifyUserDeleted(userId: string): void {
    if (!userId) return;
    void postToLessonsInternal('/api/internal/lessons/sync/user-deleted', { userId });
  },
};
