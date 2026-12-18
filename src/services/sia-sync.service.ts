import { config } from '../config';

async function postToSiaInternal(path: string, body: unknown): Promise<void> {
  if (!config.siaServiceUrl || !config.siaInternalSecret) {
    return;
  }

  try {
    const res = await fetch(`${config.siaServiceUrl}${path}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Internal-Secret': config.siaInternalSecret,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(3000),
    });

    if (!res.ok) {
      const text = await res.text().catch(() => '');
      console.warn(`[SiaSync] ${path} returned HTTP ${res.status}: ${text.slice(0, 180)}`);
    }
  } catch (err: any) {
    console.warn(`[SiaSync] Non-blocking sync warning for ${path}:`, err?.message || err);
  }
}

export const siaSyncService = {
  notifyChallengeUpdated(oldSlug: string, newSlug: string, newName: string): void {
    if (!oldSlug || !newSlug) return;
    void postToSiaInternal('/api/internal/sia/sync/challenge-updated', {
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
    void postToSiaInternal('/api/internal/sia/sync/challenge-deleted', {
      slugs: cleaned,
      ...(cleaned.length === 1 ? { slug: cleaned[0] } : {}),
    });
  },

  notifyUserDeleted(userId: string): void {
    if (!userId) return;
    void postToSiaInternal('/api/internal/sia/sync/user-deleted', { userId });
  },
};
