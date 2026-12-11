import { TeamType } from '@prisma/client';
import { getDifficultyRank, normalizeDifficulty } from './difficulty';
import { normalizeTeamType } from './teams';
import {
  ChallengeLink,
  normalizeChallengeLinksFromDb,
  sanitizeChallengeLinks,
} from './challenge-links';
import {
  AutoCheckConfig,
  AutoCheckType,
  VerificationType,
  normalizeAutoCheckConfigFromDb,
  sanitizeVerificationConfig,
} from './challenge-verification';

export const CHALLENGE_CSV_HEADERS = [
  'slug',
  'name',
  'description',
  'category',
  'difficulty',
  'points',
  'isEnabled',
  'targetTeam',
  'runtimeType',
  'proxmoxNode',
  'templateNode',
  'templateId',
  'cpuCores',
  'ramMB',
  'diskGB',
  'storagePool',
  'connectionType',
  'dockerImage',
  'internalPort',
  'links',
  'verificationType',
  'flag',
  'dynamicFlag',
  'flagCaseSensitive',
  'autoCheckType',
  'autoCheckConfig',
  'manualInstructions',
  'id',
  'createdAt',
] as const;

export interface ChallengeBackupRecord {
  id?: string;
  slug: string;
  name: string;
  description: string;
  category: string;
  difficulty: string;
  points: number;
  isEnabled: boolean;
  targetTeam?: TeamType | string | null;
  runtimeType: string;
  proxmoxNode: string;
  templateNode: string | null;
  templateId: number;
  cpuCores: number;
  ramMB: number;
  diskGB: number;
  storagePool: string;
  connectionType: string;
  dockerImage: string;
  internalPort: number;
  links?: unknown;
  verificationType?: string;
  flag?: string | null;
  dynamicFlag?: boolean;
  flagCaseSensitive?: boolean;
  autoCheckType?: string;
  autoCheckConfig?: unknown;
  manualInstructions?: string | null;
  createdAt?: Date | string | null;
}

export interface ParsedChallengeRow {
  rowNumber: number;
  id?: string;
  slug: string;
  name: string;
  description: string;
  category: string;
  difficulty: string;
  points: number;
  isEnabled: boolean;
  targetTeam: TeamType | null;
  runtimeType: 'PROXMOX_CT' | 'PROXMOX_VM' | 'DOCKER';
  proxmoxNode: string;
  templateNode: string | null;
  templateId: number;
  cpuCores: number;
  ramMB: number;
  diskGB: number;
  storagePool: string;
  connectionType: 'HTTP' | 'SSH' | 'TCP';
  dockerImage: string;
  internalPort: number;
  links: ChallengeLink[];
  verificationType: VerificationType;
  flag: string | null;
  dynamicFlag: boolean;
  flagCaseSensitive: boolean;
  autoCheckType: AutoCheckType;
  autoCheckConfig: AutoCheckConfig;
  manualInstructions: string | null;
}

export interface CsvParseResult {
  rows: ParsedChallengeRow[];
  errors: string[];
}

const VALID_RUNTIMES = new Set(['PROXMOX_CT', 'PROXMOX_VM', 'DOCKER']);
const VALID_CONNECTIONS = new Set(['HTTP', 'SSH', 'TCP']);
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function escapeCsvCell(value: unknown): string {
  if (value === null || value === undefined) return '';
  const str = value instanceof Date ? value.toISOString() : String(value);
  if (/[",\r\n]/.test(str) || str.startsWith(' ') || str.endsWith(' ')) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

/**
 * Serializes challenges into a UTF-8 BOM RFC-4180 CSV string for backup/Excel compatibility.
 */
export function serializeChallengesToCsv(challenges: ChallengeBackupRecord[]): string {
  const sorted = [...challenges].sort((a, b) => {
    const catCmp = (a.category || '').localeCompare(b.category || '');
    if (catCmp !== 0) return catCmp;
    const rankDiff = getDifficultyRank(a.difficulty) - getDifficultyRank(b.difficulty);
    if (rankDiff !== 0) return rankDiff;
    return (a.name || '').localeCompare(b.name || '');
  });

  const lines: string[] = [CHALLENGE_CSV_HEADERS.join(',')];

  for (const ch of sorted) {
    const normalizedLinks = normalizeChallengeLinksFromDb(ch.links);
    const normalizedCfg = normalizeAutoCheckConfigFromDb(ch.autoCheckConfig);
    const row = [
      ch.slug,
      ch.name,
      ch.description,
      ch.category,
      ch.difficulty,
      ch.points,
      ch.isEnabled,
      ch.targetTeam ?? '',
      ch.runtimeType,
      ch.proxmoxNode,
      ch.templateNode ?? '',
      ch.templateId,
      ch.cpuCores,
      ch.ramMB,
      ch.diskGB,
      ch.storagePool,
      ch.connectionType,
      ch.dockerImage,
      ch.internalPort,
      normalizedLinks.length > 0 ? JSON.stringify(normalizedLinks) : '',
      ch.verificationType || 'FLAG',
      ch.flag ?? '',
      ch.dynamicFlag ?? false,
      ch.flagCaseSensitive ?? true,
      ch.autoCheckType || 'HTTP_API',
      Object.keys(normalizedCfg).length > 0 ? JSON.stringify(normalizedCfg) : '',
      ch.manualInstructions ?? '',
      ch.id ?? '',
      ch.createdAt instanceof Date ? ch.createdAt.toISOString() : ch.createdAt ?? '',
    ].map(escapeCsvCell);

    lines.push(row.join(','));
  }

  return `\uFEFF${lines.join('\r\n')}\r\n`;
}

function detectDelimiter(text: string): ',' | ';' {
  let inQuotes = false;
  let commas = 0;
  let semis = 0;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '"') {
      if (inQuotes && text[i + 1] === '"') {
        i++;
      } else {
        inQuotes = !inQuotes;
      }
      continue;
    }
    if (!inQuotes && (ch === '\n' || ch === '\r')) {
      break;
    }
    if (!inQuotes) {
      if (ch === ',') commas++;
      if (ch === ';') semis++;
    }
  }

  return semis > 0 && commas === 0 ? ';' : ',';
}

function parseCsvMatrix(rawText: string): string[][] {
  const cleanText = rawText.replace(/^\uFEFF/, '');
  const delimiter = detectDelimiter(cleanText);

  const rows: string[][] = [];
  let currentRow: string[] = [];
  let currentCell = '';
  let inQuotes = false;

  for (let i = 0; i < cleanText.length; i++) {
    const ch = cleanText[i];

    if (inQuotes) {
      if (ch === '"') {
        if (cleanText[i + 1] === '"') {
          currentCell += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        currentCell += ch;
      }
      continue;
    }

    if (ch === '"') {
      inQuotes = true;
      continue;
    }

    if (ch === delimiter) {
      currentRow.push(currentCell);
      currentCell = '';
      continue;
    }

    if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && cleanText[i + 1] === '\n') {
        i++;
      }
      currentRow.push(currentCell);
      if (currentRow.some((cell) => cell.trim() !== '')) {
        rows.push(currentRow);
      }
      currentRow = [];
      currentCell = '';
      continue;
    }

    currentCell += ch;
  }

  if (currentCell.length > 0 || currentRow.length > 0) {
    currentRow.push(currentCell);
    if (currentRow.some((cell) => cell.trim() !== '')) {
      rows.push(currentRow);
    }
  }

  return rows;
}

function slugify(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/\s+/g, '-')
    .replace(/[^a-z0-9-]/g, '')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function parseBooleanCell(raw: string | undefined, defaultVal: boolean): boolean | null {
  if (raw === undefined || raw.trim() === '') return defaultVal;
  const lower = raw.trim().toLowerCase();
  if (['true', '1', 'yes', 'po', 'enable', 'enabled'].includes(lower)) return true;
  if (['false', '0', 'no', 'jo', 'disable', 'disabled'].includes(lower)) return false;
  return null;
}

function parseIntCell(
  raw: string | undefined,
  defaultVal: number,
  min: number,
  max: number
): number | null {
  if (raw === undefined || raw.trim() === '') return defaultVal;
  const parsed = Number(raw.trim());
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) return null;
  return parsed;
}

/**
 * Parses and strictly validates all challenge rows from a backup CSV string.
 */
export function parseChallengesCsv(rawText: string): CsvParseResult {
  const errors: string[] = [];
  if (!rawText || !rawText.trim()) {
    return { rows: [], errors: ['Skedari CSV është bosh.'] };
  }

  const matrix = parseCsvMatrix(rawText);
  if (matrix.length < 2) {
    return {
      rows: [],
      errors: ['Skedari CSV duhet të përmbajë rreshtin e kokës (header) dhe të paktën 1 sfidë.'],
    };
  }

  const headerRow = matrix[0].map((h) => h.trim().toLowerCase());
  const headerIndex = new Map<string, number>();
  headerRow.forEach((h, idx) => {
    if (h) headerIndex.set(h, idx);
  });

  if (!headerIndex.has('name') || !headerIndex.has('description')) {
    return {
      rows: [],
      errors: ['Header-i i CSV nuk është i vlefshëm: mungojnë kolonat e detyrueshme "name" ose "description".'],
    };
  }

  const getCell = (row: string[], key: string): string | undefined => {
    const idx = headerIndex.get(key.toLowerCase());
    return idx !== undefined ? row[idx] : undefined;
  };

  const parsedRows: ParsedChallengeRow[] = [];
  const seenSlugs = new Set<string>();

  for (let i = 1; i < matrix.length; i++) {
    const rawRow = matrix[i];
    const rowNum = i + 1;
    const rowErrors: string[] = [];

    const name = (getCell(rawRow, 'name') || '').trim();
    const description = (getCell(rawRow, 'description') || '').trim();
    const rawSlug = (getCell(rawRow, 'slug') || '').trim();
    const slug = slugify(rawSlug || name);

    if (!name) rowErrors.push('mungon "name"');
    if (!description) rowErrors.push('mungon "description"');
    if (!slug) rowErrors.push('slug-u nuk mund të gjenerohet bosh');

    if (slug && seenSlugs.has(slug)) {
      rowErrors.push(`slug i dubluar "${slug}" brenda CSV-së`);
    }

    const rawDifficulty = getCell(rawRow, 'difficulty');
    let difficulty = 'Medium';
    if (rawDifficulty !== undefined && rawDifficulty.trim() !== '') {
      const normalized = normalizeDifficulty(rawDifficulty);
      if (!normalized) {
        if (rawDifficulty.trim().toLowerCase() === 'insane') {
          difficulty = 'Expert';
        } else {
          rowErrors.push(`difficulty e pavlefshme "${rawDifficulty}"`);
        }
      } else {
        difficulty = normalized;
      }
    }

    const isEnabled = parseBooleanCell(getCell(rawRow, 'isEnabled'), true);
    if (isEnabled === null) {
      rowErrors.push(`isEnabled e pavlefshme "${getCell(rawRow, 'isEnabled')}"`);
    }

    const rawRuntime = (getCell(rawRow, 'runtimeType') || 'PROXMOX_CT').trim().toUpperCase();
    if (!VALID_RUNTIMES.has(rawRuntime)) {
      rowErrors.push(`runtimeType i pavlefshëm "${rawRuntime}"`);
    }

    const rawConn = (getCell(rawRow, 'connectionType') || 'HTTP').trim().toUpperCase();
    if (!VALID_CONNECTIONS.has(rawConn)) {
      rowErrors.push(`connectionType i pavlefshëm "${rawConn}"`);
    }

    const rawNode = (getCell(rawRow, 'proxmoxNode') || 'AUTO').trim();
    const proxmoxNode = rawNode.toUpperCase() === 'AUTO' ? 'AUTO' : rawNode || 'AUTO';
    if (proxmoxNode !== 'AUTO' && !/^[a-zA-Z0-9._-]+$/.test(proxmoxNode)) {
      rowErrors.push(`proxmoxNode i pavlefshëm "${proxmoxNode}"`);
    }

    const rawTemplateNode = (getCell(rawRow, 'templateNode') || '').trim();
    const templateNode = rawTemplateNode || null;

    const points = parseIntCell(getCell(rawRow, 'points'), 500, 0, 100000);
    if (points === null) rowErrors.push('points duhet të jetë numër i plotë >= 0');

    const templateId = parseIntCell(getCell(rawRow, 'templateId'), 101, 1, 999999);
    if (templateId === null) rowErrors.push('templateId duhet të jetë numër i plotë (1–999999)');

    const cpuCores = parseIntCell(getCell(rawRow, 'cpuCores'), 1, 1, 128);
    if (cpuCores === null) rowErrors.push('cpuCores duhet të jetë numër i plotë (1–128)');

    const ramMB = parseIntCell(getCell(rawRow, 'ramMB'), 1024, 128, 262144);
    if (ramMB === null) rowErrors.push('ramMB duhet të jetë numër i plotë (128–262144)');

    const diskGB = parseIntCell(getCell(rawRow, 'diskGB'), 8, 1, 4096);
    if (diskGB === null) rowErrors.push('diskGB duhet të jetë numër i plotë (1–4096)');

    const internalPort = parseIntCell(getCell(rawRow, 'internalPort'), 3000, 1, 65535);
    if (internalPort === null) rowErrors.push('internalPort duhet të jetë portë e vlefshme (1–65535)');

    const rawId = (getCell(rawRow, 'id') || '').trim();
    const id = rawId && UUID_REGEX.test(rawId) ? rawId : undefined;

    const parsedLinks = sanitizeChallengeLinks(getCell(rawRow, 'links'));
    if (parsedLinks.error) {
      rowErrors.push(parsedLinks.error);
    }

    const parsedDynamicFlag = parseBooleanCell(getCell(rawRow, 'dynamicFlag'), false);
    if (parsedDynamicFlag === null) {
      rowErrors.push(`dynamicFlag e pavlefshme "${getCell(rawRow, 'dynamicFlag')}"`);
    }

    const parsedCaseSensitive = parseBooleanCell(getCell(rawRow, 'flagCaseSensitive'), true);
    if (parsedCaseSensitive === null) {
      rowErrors.push(`flagCaseSensitive e pavlefshme "${getCell(rawRow, 'flagCaseSensitive')}"`);
    }

    const verifCheck = sanitizeVerificationConfig({
      verificationType: getCell(rawRow, 'verificationType'),
      flag: getCell(rawRow, 'flag'),
      dynamicFlag: parsedDynamicFlag ?? false,
      flagCaseSensitive: parsedCaseSensitive ?? true,
      autoCheckType: getCell(rawRow, 'autoCheckType'),
      autoCheckConfig: getCell(rawRow, 'autoCheckConfig'),
      manualInstructions: getCell(rawRow, 'manualInstructions'),
    });
    if (verifCheck.error) {
      rowErrors.push(verifCheck.error);
    }

    if (rowErrors.length > 0) {
      errors.push(`Rreshti ${rowNum}: ${rowErrors.join(', ')}`);
      continue;
    }

    seenSlugs.add(slug);

    parsedRows.push({
      rowNumber: rowNum,
      ...(id ? { id } : {}),
      slug,
      name,
      description,
      category: (getCell(rawRow, 'category') || 'Web Security').trim() || 'Web Security',
      difficulty,
      points: points!,
      isEnabled: isEnabled!,
      targetTeam: normalizeTeamType(getCell(rawRow, 'targetTeam')),
      runtimeType: rawRuntime as 'PROXMOX_CT' | 'PROXMOX_VM' | 'DOCKER',
      proxmoxNode,
      templateNode,
      templateId: templateId!,
      cpuCores: cpuCores!,
      ramMB: ramMB!,
      diskGB: diskGB!,
      storagePool: (getCell(rawRow, 'storagePool') || 'local-lvm').trim() || 'local-lvm',
      connectionType: rawConn as 'HTTP' | 'SSH' | 'TCP',
      dockerImage:
        (getCell(rawRow, 'dockerImage') || 'bkimminich/juice-shop:v16.0.0').trim() ||
        'bkimminich/juice-shop:v16.0.0',
      internalPort: internalPort!,
      links: parsedLinks.links,
      verificationType: verifCheck.verificationType,
      flag: verifCheck.flag,
      dynamicFlag: verifCheck.dynamicFlag,
      flagCaseSensitive: verifCheck.flagCaseSensitive,
      autoCheckType: verifCheck.autoCheckType,
      autoCheckConfig: verifCheck.autoCheckConfig,
      manualInstructions: verifCheck.manualInstructions,
    });
  }

  return { rows: parsedRows, errors };
}
