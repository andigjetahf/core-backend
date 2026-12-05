export type ChallengeLink = {
  label: string;
  url: string;
};

const MAX_LINKS_PER_CHALLENGE = 20;
const MAX_LABEL_LENGTH = 120;
const MAX_URL_LENGTH = 2000;

function parseSingleLinkItem(
  item: unknown,
  index: number
): { skip?: boolean; link?: ChallengeLink; error?: string } {
  if (typeof item === 'string') {
    const trimmed = item.trim();
    if (!trimmed) return { skip: true };
    return validateUrlAndLabel('', trimmed, index);
  }

  if (item && typeof item === 'object') {
    const obj = item as Record<string, unknown>;
    const rawLabel = obj.label !== undefined && obj.label !== null ? String(obj.label).trim() : '';
    const rawUrl = obj.url !== undefined && obj.url !== null ? String(obj.url).trim() : '';

    if (!rawLabel && !rawUrl) {
      return { skip: true };
    }
    if (!rawUrl) {
      return { error: `Link-u #${index + 1} ("${rawLabel}") duhet të ketë një URL.` };
    }
    return validateUrlAndLabel(rawLabel, rawUrl, index);
  }

  return { error: `Format i pavlefshëm te link-u #${index + 1}.` };
}

function validateUrlAndLabel(
  rawLabel: string,
  rawUrl: string,
  index: number
): { link?: ChallengeLink; error?: string } {
  if (rawUrl.length > MAX_URL_LENGTH) {
    return { error: `URL-ja te link-u #${index + 1} është shumë e gjatë (max ${MAX_URL_LENGTH} karaktere).` };
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return {
      error: `URL e pavlefshme te link-u #${index + 1} ("${rawUrl}"). Përdor http:// ose https://.`,
    };
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return {
      error: `Protokolli i link-ut #${index + 1} duhet të jetë http:// ose https://.`,
    };
  }

  const label = (rawLabel || parsed.hostname || 'Link').slice(0, MAX_LABEL_LENGTH);
  return {
    link: {
      label,
      url: parsed.toString(),
    },
  };
}

/**
 * Parses and validates challenge links from API JSON body or CSV cell strings.
 */
export function sanitizeChallengeLinks(raw: unknown): {
  links: ChallengeLink[];
  error?: string;
} {
  if (raw === undefined || raw === null) {
    return { links: [] };
  }

  let items: unknown[];
  if (Array.isArray(raw)) {
    items = raw;
  } else if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return { links: [] };

    if (trimmed.startsWith('[')) {
      try {
        const decoded = JSON.parse(trimmed);
        if (!Array.isArray(decoded)) {
          return { links: [], error: 'Fusha links duhet të jetë një listë (array) me link-e.' };
        }
        items = decoded;
      } catch {
        return { links: [], error: 'JSON i pavlefshëm te fusha links.' };
      }
    } else {
      items = trimmed
        .split(/\r?\n|\|/)
        .map((part) => part.trim())
        .filter(Boolean);
    }
  } else {
    return { links: [], error: 'Fusha links duhet të jetë një listë me objekte { label, url }.' };
  }

  if (items.length > MAX_LINKS_PER_CHALLENGE) {
    return {
      links: [],
      error: `Maksimumi i lejuar është ${MAX_LINKS_PER_CHALLENGE} link-e për një sfidë.`,
    };
  }

  const normalized: ChallengeLink[] = [];
  for (let i = 0; i < items.length; i++) {
    const res = parseSingleLinkItem(items[i], i);
    if (res.error) {
      return { links: [], error: res.error };
    }
    if (!res.skip && res.link) {
      normalized.push(res.link);
    }
  }

  return { links: normalized };
}

/**
 * Safely coerces a Prisma JsonValue stored in DB into ChallengeLink[].
 */
export function normalizeChallengeLinksFromDb(raw: unknown): ChallengeLink[] {
  if (!Array.isArray(raw)) return [];
  const out: ChallengeLink[] = [];
  for (const item of raw) {
    if (item && typeof item === 'object') {
      const rec = item as Record<string, unknown>;
      const url = typeof rec.url === 'string' ? rec.url.trim() : '';
      const label = typeof rec.label === 'string' ? rec.label.trim() : '';
      if (url && /^https?:\/\//i.test(url)) {
        out.push({ label: label || url, url });
      }
    }
  }
  return out;
}
