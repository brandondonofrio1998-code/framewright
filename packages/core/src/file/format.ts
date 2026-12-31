import { checkInvariants, repairInvariants, UnrepairableError } from '../model/invariants';
import { CURRENT_SCHEMA_VERSION, DocumentSchema, PLAN_FORMAT_ID, SAFE_DOC_ID, type PlanDocument } from '../model/schema';

/** Upgrades a raw document from version `n` to `n + 1`. Must be pure and handle any valid version-n file. */
export type Migration = (doc: Record<string, unknown>) => Record<string, unknown>;

/**
 * Keyed by the version a migration upgrades *from*. Add one entry per schema bump, with a frozen fixture test.
 * v1 → v2 adds `catalogDefs` (embedded catalog items; empty in plans that predate the catalog).
 */
export const MIGRATIONS: ReadonlyMap<number, Migration> = new Map([[1, (doc) => ({ ...doc, catalogDefs: doc.catalogDefs ?? {} })]]);

export type LoadErrorCode = 'not-json' | 'not-framewright' | 'too-new' | 'unsupported-version' | 'invalid';

export type LoadResult =
  | { ok: true; doc: PlanDocument; repairs: string[]; migratedFrom: number | null }
  | { ok: false; code: LoadErrorCode; error: string };

const ROUND = 1e6;

/**
 * Rounds to six decimals for stable files, but never turns a nonzero value into zero
 * (that would break a positive minimum) and never turns a finite value into `null`.
 */
export function roundForFile(value: number): number {
  if (!Number.isFinite(value)) throw new Error(`Refusing to save a non-finite number (${value}).`);
  const scaled = value * ROUND;
  if (!Number.isFinite(scaled)) return value;
  const rounded = Math.round(scaled) / ROUND;
  if (rounded === 0) return value === 0 ? 0 : value;
  return rounded;
}

export function serializeDocument(doc: PlanDocument): string {
  const problems = checkInvariants(doc);
  if (problems.length > 0) throw new Error(`Refusing to save an invalid document: ${problems.join('; ')}`);
  const json = JSON.stringify(doc, (_key, value: unknown) => (typeof value === 'number' ? roundForFile(value) : value), 2);
  const text = `${json}\n`;
  // The written text must reopen: check what will actually be on disk, not the in-memory document.
  const reread = DocumentSchema.safeParse(JSON.parse(text));
  if (!reread.success) {
    const issue = reread.error.issues[0];
    throw new Error(`Refusing to save a plan that would not reopen: ${issue ? `${issue.path.join('.')}: ${issue.message}` : 'invalid'}`);
  }
  const after = checkInvariants(reread.data);
  if (after.length > 0) throw new Error(`Refusing to save a plan that would not reopen: ${after.join('; ')}`);
  return text;
}

export function migrate(
  raw: Record<string, unknown>,
  from: number,
  migrations: ReadonlyMap<number, Migration>,
  target: number,
): Record<string, unknown> {
  let doc = raw;
  for (let v = from; v < target; v++) {
    const step = migrations.get(v);
    if (!step) throw new Error(`No migration from schema version ${v}`);
    doc = { ...step(doc), schemaVersion: v + 1 };
  }
  return doc;
}

/** Core has no DOM or Node types; both runtimes provide Web Crypto. */
function randomDocId(): string {
  const webCrypto = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  if (!webCrypto?.randomUUID) throw new Error('No secure random source is available.');
  return webCrypto.randomUUID();
}

export interface LoadOptions {
  migrations?: ReadonlyMap<number, Migration>;
  /** Makes a new document id when the file's id is unsafe. */
  newDocId?: () => string;
}

export function loadDocument(text: string, options: LoadOptions | ReadonlyMap<number, Migration> = {}): LoadResult {
  const { migrations = MIGRATIONS, newDocId = randomDocId } = options instanceof Map ? { migrations: options } : (options as LoadOptions);
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { ok: false, code: 'not-json', error: 'This is not a Framewright plan file (it is not readable as JSON).' };
  }
  if (typeof raw !== 'object' || raw === null || (raw as { format?: unknown }).format !== PLAN_FORMAT_ID) {
    return { ok: false, code: 'not-framewright', error: 'This is not a Framewright plan file.' };
  }
  const record = raw as Record<string, unknown>;
  const version = record.schemaVersion;
  if (typeof version !== 'number' || !Number.isInteger(version) || version < 1) {
    return { ok: false, code: 'invalid', error: 'The file has no valid schema version.' };
  }
  if (version > CURRENT_SCHEMA_VERSION) {
    return {
      ok: false,
      code: 'too-new',
      error: `This plan was saved by a newer version of Framewright (file format ${version}; this app supports up to ${CURRENT_SCHEMA_VERSION}). Update Framewright to open it.`,
    };
  }

  let migrated: Record<string, unknown>;
  try {
    migrated = migrate(record, version, migrations, CURRENT_SCHEMA_VERSION);
  } catch (error) {
    return { ok: false, code: 'unsupported-version', error: (error as Error).message };
  }

  const idRepairs: string[] = [];
  const meta = migrated.meta as Record<string, unknown> | undefined;
  if (meta && typeof meta === 'object' && typeof meta.id === 'string' && !SAFE_DOC_ID.test(meta.id)) {
    migrated = { ...migrated, meta: { ...meta, id: newDocId() } };
    idRepairs.push('Gave the plan a new document id (the old one had characters Framewright cannot use for recovery)');
  }

  const parsed = DocumentSchema.safeParse(migrated);
  if (!parsed.success) {
    const details = parsed.error.issues
      .slice(0, 5)
      .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
      .join('\n');
    return { ok: false, code: 'invalid', error: `The plan file is damaged or incomplete:\n${details}` };
  }

  let repaired: ReturnType<typeof repairInvariants>;
  try {
    repaired = repairInvariants(parsed.data);
  } catch (error) {
    const reason = error instanceof UnrepairableError ? error.message : 'It could not be checked.';
    return { ok: false, code: 'invalid', error: `The plan file is damaged:\n${reason}` };
  }
  const { doc } = repaired;
  const problems = checkInvariants(doc);
  if (problems.length > 0) {
    return { ok: false, code: 'invalid', error: `The plan file is damaged and could not be repaired:\n${problems.slice(0, 5).join('\n')}` };
  }
  const repairs = [...idRepairs, ...repaired.repairs];
  return { ok: true, doc, repairs, migratedFrom: version === CURRENT_SCHEMA_VERSION ? null : version };
}
