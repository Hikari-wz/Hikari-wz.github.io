import { inputsOf, type DeskData, type Term } from '../academic/model.ts';
import { scheduleOf, weeklyRecords } from '../academic/allocation.ts';
import { targetAt } from '../academic/review.ts';
import {
  prepDisposition, prepOriginBasis, prepOriginalWeek, prepTaskIsActionable,
  type PrepDisposition, type PrepOriginBasis, type PrepTask,
} from '../prep/model.ts';
import { targetsOf } from '../study/statistics.ts';
import { localClock, monday, shiftDay, startOfDay, validDay } from '../study/time.ts';
import { DOT_REDACTION, snapshotText } from './snapshot.ts';

export const DOT_PROPOSAL_MAX_BYTES = 256 * 1024;
export const DOT_PROPOSAL_MAX_OPERATIONS = 100;

export interface DotValidationIssue {
  path: string;
  message: string;
  line?: number;
  column?: number;
}

export type DotOperation =
  | { action: 'reschedule'; reason: string; taskId: string; targetWeek: string }
  | {
      action: 'create'; reason: string; taskId: string; courseId: string; week: string;
      title: string; notes?: string; estimateMinutes?: number;
    }
  | {
      action: 'edit'; reason: string; taskId: string;
      fields: { title?: string; notes?: string; estimateMinutes?: number | null };
    }
  | { action: 'merge'; reason: string; taskId: string; targetTaskId: string }
  | { action: 'archive'; reason: string; taskId: string }
  | { action: 'reorder'; reason: string; courseId: string; week: string; taskIds: string[] };

export interface CanonicalProposal {
  schemaVersion: 1;
  proposalId: string;
  termId: string;
  targetWeek: string;
  summary: string;
  snapshotId: string;
  operations: DotOperation[];
}

export interface CanonicalPrepTask {
  id: string;
  courseId: string;
  termId: string;
  week: string;
  originalWeek: string;
  originBasis: PrepOriginBasis;
  title: string;
  notes: string;
  done: boolean;
  position: number;
  disposition: PrepDisposition;
  sourceKey?: string;
  reason?: string;
  mergedInto?: string;
  estimateMinutes?: number;
}

export interface ProposalTaskEffect {
  id: string;
  action: DotOperation['action'];
  reason: string;
  before: CanonicalPrepTask | null;
  after: CanonicalPrepTask;
}

export interface ProposalEffects {
  tasks: ProposalTaskEffect[];
}

export interface ProposalItemPreview {
  index: number;
  action: DotOperation['action'];
  reason: string;
  courseId: string;
  week: string;
  fromWeek: string | null;
  toWeek: string | null;
  classification: 'carryover' | 'defer' | null;
  effectiveWeek: string | null;
  taskIds: string[];
  targetTaskId: string | null;
  before: CanonicalPrepTask[];
  after: CanonicalPrepTask[];
}

export interface ProposalGroupOrderDiff {
  courseId: string;
  week: string;
  beforeIds: string[];
  afterIds: string[];
}

export type FeasibilityStatus = 'within_budget' | 'over_budget' | 'unverified' | 'historical';

export interface LoadMetric {
  estimatedMinutes: number;
  unestimatedCount: number;
  taskCount: number;
}

export interface CourseWeekLoad {
  week: string;
  courseId: string;
  before: LoadMetric;
  after: LoadMetric;
  targetWeight: number | null;
  courseBudget: number | null;
  recordedMinutes: number;
  courseRemaining: number | null;
  status: FeasibilityStatus;
  excessMinutes: number | null;
  tradeoffTaskIds: string[];
  reasons: string[];
}

export interface WeekLoadSummary {
  week: string;
  before: LoadMetric;
  after: LoadMetric;
  schoolBudget: number | null;
  recordedSchoolMinutes: number;
  schoolRemaining: number | null;
  status: FeasibilityStatus;
  excessMinutes: number | null;
  reasons: string[];
  courses: CourseWeekLoad[];
}

export interface ProposalPreview {
  proposalId: string;
  snapshotId: string;
  termId: string;
  currentWeek: string;
  targetWeek: string;
  summary: string;
  unchangedTaskCount: number;
  affectedTaskCount: number;
  affectedCourseIds: string[];
  affectedWeeks: string[];
  items: ProposalItemPreview[];
  groupOrders: ProposalGroupOrderDiff[];
  load: WeekLoadSummary[];
  risks: string[];
  unknowns: string[];
}

export interface ProposalSimulationContext {
  snapshotId: string;
  termId: string;
  targetWeek: string;
  currentWeek: string;
  asOfMs: number;
  timezone: string;
  tombstones?: Iterable<string>;
}

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const idPattern = /^[A-Za-z0-9_-]{1,100}$/;
const numberTokenPattern = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/;

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

const isValidMonday = (value: unknown): value is string =>
  typeof value === 'string' && value.length === 10 && validDay(value) && monday(value) === value;

const isNonEmptyText = (value: unknown, max: number): value is string =>
  typeof value === 'string' && value.length <= max && value.trim().length > 0;

function defineKey(target: Record<string, unknown>, key: string, value: unknown) {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    configurable: true,
    writable: true,
  });
}

// Strict RFC 8259 parser with UTF-8 size pre-check, exact line/column tracking,
// JSON path propagation, and duplicate-key rejection at every object nesting level.
export function parseStrictProposalJson(raw: string):
  | { ok: true; value: unknown; byteLength: number }
  | { ok: false; issue: DotValidationIssue; byteLength: number } {
  if (typeof raw !== 'string') {
    return { ok: false, byteLength: 0, issue: { path: '$', message: '提案输入必须是 UTF-8 JSON 文本。' } };
  }
  const byteLength = new TextEncoder().encode(raw).length;
  if (byteLength > DOT_PROPOSAL_MAX_BYTES) {
    return {
      ok: false,
      byteLength,
      issue: {
        path: '$',
        message: `提案 JSON 大小（${byteLength} 字节）超过 256 KiB（${DOT_PROPOSAL_MAX_BYTES} 字节）上限。`,
      },
    };
  }
  let index = 0;
  let line = 1;
  let column = 1;
  const length = raw.length;

  const fail = (path: string, message: string): never => {
    throw { path, message: `${message}（第 ${line} 行，第 ${column} 列）`, line, column } satisfies DotValidationIssue;
  };

  const advance = () => {
    const ch = raw[index++];
    if (ch === '\n') {
      line++;
      column = 1;
    } else {
      column++;
    }
    return ch;
  };

  const skipWhitespace = () => {
    while (index < length) {
      const code = raw.charCodeAt(index);
      if (code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d) advance();
      else break;
    }
  };

  const parseString = (path: string): string => {
    if (raw[index] !== '"') fail(path, '需要双引号字符串');
    advance();
    let out = '';
    while (index < length) {
      const ch = raw[index];
      if (ch === '"') {
        advance();
        if (!out.isWellFormed()) fail(path, '字符串包含无效的未配对 Unicode 代理项');
        return out;
      }
      if (ch === '\\') {
        advance();
        if (index >= length) fail(path, '字符串转义未结束');
        const esc = advance();
        switch (esc) {
          case '"': out += '"'; break;
          case '\\': out += '\\'; break;
          case '/': out += '/'; break;
          case 'b': out += '\b'; break;
          case 'f': out += '\f'; break;
          case 'n': out += '\n'; break;
          case 'r': out += '\r'; break;
          case 't': out += '\t'; break;
          case 'u': {
            const hex = raw.slice(index, index + 4);
            if (!/^[0-9a-fA-F]{4}$/.test(hex)) fail(path, '无效的 Unicode 转义序列');
            for (let k = 0; k < 4; k++) advance();
            out += String.fromCharCode(Number.parseInt(hex, 16));
            break;
          }
          default:
            fail(path, `不支持的转义字符 "\\${esc}"`);
        }
        continue;
      }
      if (raw.charCodeAt(index) < 0x20) fail(path, '字符串中不能包含未转义控制字符');
      out += advance();
    }
    return fail(path, '字符串缺少闭合双引号');
  };

  const parseNumber = (path: string): number => {
    const start = index;
    const startLine = line;
    const startCol = column;
    while (index < length && /[-+0-9.eE]/.test(raw[index])) advance();
    const token = raw.slice(start, index);
    if (!numberTokenPattern.test(token)) {
      line = startLine;
      column = startCol;
      fail(path, `无效的 JSON 数值 "${token}"`);
    }
    const parsed = Number(token);
    if (!Number.isFinite(parsed)) {
      line = startLine;
      column = startCol;
      fail(path, `数值超出可表示范围 "${token}"`);
    }
    return parsed;
  };

  const parseLiteral = (literal: string, value: boolean | null, path: string) => {
    if (raw.slice(index, index + literal.length) !== literal) fail(path, `无效的 JSON 字面量，预期 ${literal}`);
    for (let k = 0; k < literal.length; k++) advance();
    return value;
  };

  const parseArray = (path: string): unknown[] => {
    advance(); // '['
    skipWhitespace();
    const items: unknown[] = [];
    if (index < length && raw[index] === ']') {
      advance();
      return items;
    }
    while (index < length) {
      const itemPath = `${path}[${items.length}]`;
      items.push(parseValue(itemPath));
      skipWhitespace();
      if (index >= length) fail(path, '数组未闭合');
      if (raw[index] === ',') {
        advance();
        skipWhitespace();
        if (index >= length || raw[index] === ']') fail(path, '数组末尾不能有多余逗号');
        continue;
      }
      if (raw[index] === ']') {
        advance();
        return items;
      }
      fail(itemPath, '数组元素后缺少逗号或右中括号');
    }
    return fail(path, '数组未闭合');
  };

  const parseObject = (path: string): Record<string, unknown> => {
    advance(); // '{'
    skipWhitespace();
    const obj: Record<string, unknown> = {};
    const seen = new Set<string>();
    if (index < length && raw[index] === '}') {
      advance();
      return obj;
    }
    while (index < length) {
      if (raw[index] !== '"') fail(path, '对象键名必须使用双引号字符串');
      const keyLine = line;
      const keyCol = column;
      const key = parseString(path);
      const keyPath = /^[A-Za-z_][A-Za-z0-9_]*$/.test(key) ? `${path}.${key}` : `${path}[${JSON.stringify(key)}]`;
      if (seen.has(key)) {
        line = keyLine;
        column = keyCol;
        fail(keyPath, `对象包含重复键 "${key}"`);
      }
      seen.add(key);
      skipWhitespace();
      if (index >= length || raw[index] !== ':') fail(keyPath, `键 "${key}" 后缺少冒号`);
      advance();
      skipWhitespace();
      const val = parseValue(keyPath);
      defineKey(obj, key, val);
      skipWhitespace();
      if (index >= length) fail(path, '对象未闭合');
      if (raw[index] === ',') {
        advance();
        skipWhitespace();
        if (index >= length || raw[index] === '}') fail(path, '对象末尾不能有多余逗号');
        continue;
      }
      if (raw[index] === '}') {
        advance();
        return obj;
      }
      fail(keyPath, '对象属性后缺少逗号或右花括号');
    }
    return fail(path, '对象未闭合');
  };

  function parseValue(path: string): unknown {
    skipWhitespace();
    if (index >= length) fail(path, 'JSON 输入为空或意外结束');
    const ch = raw[index];
    if (ch === '{') return parseObject(path);
    if (ch === '[') return parseArray(path);
    if (ch === '"') return parseString(path);
    if (ch === 't') return parseLiteral('true', true, path);
    if (ch === 'f') return parseLiteral('false', false, path);
    if (ch === 'n') return parseLiteral('null', null, path);
    if (ch === '-' || (ch >= '0' && ch <= '9')) return parseNumber(path);
    return fail(path, `无法识别的 JSON 字符 "${ch}"`);
  }

  try {
    skipWhitespace();
    if (index >= length) fail('$', '请输入提案 JSON');
    const value = parseValue('$');
    skipWhitespace();
    if (index < length) fail('$', `JSON 根值之后存在多余内容 "${raw[index]}"`);
    return { ok: true, value, byteLength };
  } catch (issue) {
    return { ok: false, byteLength, issue: issue as DotValidationIssue };
  }
}

const envelopeFields = ['schemaVersion', 'proposalId', 'termId', 'targetWeek', 'summary', 'snapshotId', 'operations'] as const;
const normalizeTaskId = (id: string) => (uuidPattern.test(id) ? id.toLowerCase() : id);

export function validateProposalEnvelope(raw: string):
  | { ok: true; proposal: CanonicalProposal; byteLength: number }
  | { ok: false; issues: DotValidationIssue[]; byteLength: number } {
  const parsed = parseStrictProposalJson(raw);
  if (!parsed.ok) return { ok: false, issues: [parsed.issue], byteLength: parsed.byteLength };
  const issues: DotValidationIssue[] = [];
  const push = (path: string, message: string) => issues.push({ path, message });
  const root = parsed.value;
  if (!isPlainObject(root)) {
    return { ok: false, byteLength: parsed.byteLength, issues: [{ path: '$', message: '提案顶层必须是 JSON 对象。' }] };
  }
  if (root.format === 'hikari-dot-planning') {
    push('$.format','这是规划包，请仅导入填写好的提案 JSON，不要导入整个规划包。');
    return {ok:false, byteLength:parsed.byteLength, issues};
  }
  for (const key of Object.keys(root)) {
    if (!(envelopeFields as readonly string[]).includes(key)) {
      push(`$.${key}`, `不允许的顶层字段 "${key}"。禁止传入 actor、approved、done、patch、预算或任意实体 changes。`);
    }
  }
  for (const required of envelopeFields) {
    if (!Object.hasOwn(root, required)) push(`$.${required}`, `缺少必需顶层字段 "${required}"。`);
  }
  if (Object.hasOwn(root, 'schemaVersion') && root.schemaVersion !== 1) {
    push('$.schemaVersion', 'schemaVersion 必须固定为整数 1。');
  }
  if (Object.hasOwn(root, 'proposalId') && (typeof root.proposalId !== 'string' || !uuidPattern.test(root.proposalId))) {
    push('$.proposalId', 'proposalId 必须是有效的 UUID。');
  }
  if (Object.hasOwn(root, 'snapshotId') && (typeof root.snapshotId !== 'string' || !uuidPattern.test(root.snapshotId))) {
    push('$.snapshotId', 'snapshotId 必须是开始规划时取得的基线 UUID。');
  }
  if (Object.hasOwn(root, 'termId') && (typeof root.termId !== 'string' || !idPattern.test(root.termId))) {
    push('$.termId', 'termId 必须是 1–100 位字母、数字、下划线或连字符。');
  }
  if (Object.hasOwn(root, 'targetWeek') && !isValidMonday(root.targetWeek)) {
    push('$.targetWeek', 'targetWeek 必须是有效的周一日期（YYYY-MM-DD）。');
  }
  if (Object.hasOwn(root, 'summary') && !isNonEmptyText(root.summary, 500)) {
    push('$.summary', 'summary 必须是 1–500 字的非空文本。');
  }
  const operations: DotOperation[] = [];
  if (Object.hasOwn(root, 'operations')) {
    if (!Array.isArray(root.operations)) {
      push('$.operations', 'operations 必须是操作数组。');
    } else if (root.operations.length < 1 || root.operations.length > DOT_PROPOSAL_MAX_OPERATIONS) {
      push('$.operations', `operations 数量必须在 1–${DOT_PROPOSAL_MAX_OPERATIONS} 项之间（当前 ${root.operations.length} 项）。`);
    } else {
      root.operations.forEach((entry, idx) => {
        const base = `$.operations[${idx}]`;
        if (!isPlainObject(entry)) {
          push(base, '每项操作必须是 JSON 对象。');
          return;
        }
        const action = entry.action;
        if (!Object.hasOwn(entry, 'reason') || !isNonEmptyText(entry.reason, 500)) {
          push(`${base}.reason`, 'reason 必填，且须为 1–500 字的非空说明。');
        }
        const checkKeys = (required: string[], optional: string[] = []) => {
          const allowed = new Set(['action', 'reason', ...required, ...optional]);
          let valid = true;
          for (const key of Object.keys(entry)) {
            if (!allowed.has(key)) {
              push(`${base}.${key}`, `操作 "${String(action)}" 不允许字段 "${key}"。`);
              valid = false;
            }
          }
          for (const req of required) {
            if (!Object.hasOwn(entry, req)) {
              push(`${base}.${req}`, `操作 "${String(action)}" 缺少必需字段 "${req}"。`);
              valid = false;
            }
          }
          return valid;
        };

        switch (action) {
          case 'reschedule': {
            const keysOk = checkKeys(['taskId', 'targetWeek']);
            if (Object.hasOwn(entry, 'taskId') && (typeof entry.taskId !== 'string' || !idPattern.test(entry.taskId))) {
              push(`${base}.taskId`, 'taskId 格式无效。');
            }
            if (Object.hasOwn(entry, 'targetWeek') && !isValidMonday(entry.targetWeek)) {
              push(`${base}.targetWeek`, 'targetWeek 必须是有效的周一日期（YYYY-MM-DD）。');
            }
            if (keysOk && isNonEmptyText(entry.reason, 500) && typeof entry.taskId === 'string' &&
                idPattern.test(entry.taskId) && isValidMonday(entry.targetWeek)) {
              operations.push({
                action: 'reschedule',
                reason: entry.reason,
                taskId: normalizeTaskId(entry.taskId),
                targetWeek: entry.targetWeek,
              });
            }
            break;
          }
          case 'create': {
            const keysOk = checkKeys(['taskId', 'courseId', 'week', 'title'], ['notes', 'estimateMinutes']);
            let itemOk = keysOk;
            if (Object.hasOwn(entry, 'taskId') && (typeof entry.taskId !== 'string' || !uuidPattern.test(entry.taskId))) {
              push(`${base}.taskId`, 'create 的 taskId 必须是新的有效 UUID。');
              itemOk = false;
            }
            if (Object.hasOwn(entry, 'courseId') && (typeof entry.courseId !== 'string' || !idPattern.test(entry.courseId))) {
              push(`${base}.courseId`, 'courseId 格式无效。');
              itemOk = false;
            }
            if (Object.hasOwn(entry, 'week') && !isValidMonday(entry.week)) {
              push(`${base}.week`, 'week 必须是有效的周一日期（YYYY-MM-DD）。');
              itemOk = false;
            }
            if (Object.hasOwn(entry, 'title') && !isNonEmptyText(entry.title, 200)) {
              push(`${base}.title`, 'title 必须是 1–200 字的非空标题。');
              itemOk = false;
            }
            if (Object.hasOwn(entry, 'notes') && (typeof entry.notes !== 'string' || entry.notes.length > 10_000)) {
              push(`${base}.notes`, 'notes 必须是 10000 字以内的字符串。');
              itemOk = false;
            }
            if (Object.hasOwn(entry, 'estimateMinutes') &&
                (typeof entry.estimateMinutes !== 'number' || !Number.isSafeInteger(entry.estimateMinutes) ||
                  entry.estimateMinutes < 1 || entry.estimateMinutes > 10_080)) {
              push(`${base}.estimateMinutes`, 'create 的 estimateMinutes 必须是 1–10080 的整数分钟。');
              itemOk = false;
            }
            if (itemOk && isNonEmptyText(entry.reason, 500)) {
              const op: Extract<DotOperation, { action: 'create' }> = {
                action: 'create',
                reason: entry.reason,
                taskId: (entry.taskId as string).toLowerCase(),
                courseId: entry.courseId as string,
                week: entry.week as string,
                title: entry.title as string,
              };
              if (Object.hasOwn(entry, 'notes')) op.notes = entry.notes as string;
              if (Object.hasOwn(entry, 'estimateMinutes')) op.estimateMinutes = entry.estimateMinutes as number;
              operations.push(op);
            }
            break;
          }
          case 'edit': {
            const keysOk = checkKeys(['taskId', 'fields']);
            let itemOk = keysOk;
            if (Object.hasOwn(entry, 'taskId') && (typeof entry.taskId !== 'string' || !idPattern.test(entry.taskId))) {
              push(`${base}.taskId`, 'taskId 格式无效。');
              itemOk = false;
            }
            const cleanFields: Extract<DotOperation, { action: 'edit' }>['fields'] = {};
            if (Object.hasOwn(entry, 'fields')) {
              if (!isPlainObject(entry.fields)) {
                push(`${base}.fields`, 'fields 必须是对象。');
                itemOk = false;
              } else {
                const fieldKeys = Object.keys(entry.fields);
                if (!fieldKeys.length) {
                  push(`${base}.fields`, 'edit.fields 至少需要包含 title、notes、estimateMinutes 中的一项。');
                  itemOk = false;
                }
                for (const fk of fieldKeys) {
                  if (fk !== 'title' && fk !== 'notes' && fk !== 'estimateMinutes') {
                    push(`${base}.fields.${fk}`, `edit.fields 不允许修改字段 "${fk}"（仅允许 title、notes、estimateMinutes）。`);
                    itemOk = false;
                  }
                }
                if (Object.hasOwn(entry.fields, 'title')) {
                  if (!isNonEmptyText(entry.fields.title, 200)) {
                    push(`${base}.fields.title`, 'title 必须是 1–200 字的非空标题（不能为 null）。');
                    itemOk = false;
                  } else cleanFields.title = entry.fields.title;
                }
                if (Object.hasOwn(entry.fields, 'notes')) {
                  if (typeof entry.fields.notes !== 'string' || entry.fields.notes.length > 10_000) {
                    push(`${base}.fields.notes`, 'notes 必须是 10000 字以内的字符串（不能为 null）。');
                    itemOk = false;
                  } else cleanFields.notes = entry.fields.notes;
                }
                if (Object.hasOwn(entry.fields, 'estimateMinutes')) {
                  const est = entry.fields.estimateMinutes;
                  if (est !== null && (typeof est !== 'number' || !Number.isSafeInteger(est) || est < 1 || est > 10_080)) {
                    push(`${base}.fields.estimateMinutes`, 'estimateMinutes 必须是 1–10080 的整数分钟，或使用 null 清空估时。');
                    itemOk = false;
                  } else cleanFields.estimateMinutes = est;
                }
              }
            }
            if (itemOk && isNonEmptyText(entry.reason, 500)) {
              operations.push({
                action: 'edit',
                reason: entry.reason,
                taskId: normalizeTaskId(entry.taskId as string),
                fields: cleanFields,
              });
            }
            break;
          }
          case 'merge': {
            const keysOk = checkKeys(['taskId', 'targetTaskId']);
            let itemOk = keysOk;
            if (Object.hasOwn(entry, 'taskId') && (typeof entry.taskId !== 'string' || !idPattern.test(entry.taskId))) {
              push(`${base}.taskId`, 'taskId 格式无效。');
              itemOk = false;
            }
            if (Object.hasOwn(entry, 'targetTaskId') &&
                (typeof entry.targetTaskId !== 'string' || !idPattern.test(entry.targetTaskId))) {
              push(`${base}.targetTaskId`, 'targetTaskId 格式无效。');
              itemOk = false;
            }
            const normalizedTaskId = typeof entry.taskId === 'string' ? normalizeTaskId(entry.taskId) : null;
            const normalizedTargetId = typeof entry.targetTaskId === 'string' ? normalizeTaskId(entry.targetTaskId) : null;
            if (normalizedTaskId !== null && normalizedTaskId === normalizedTargetId) {
              push(`${base}.targetTaskId`, 'merge 的来源任务与目标任务不能相同。');
              itemOk = false;
            }
            if (itemOk && isNonEmptyText(entry.reason, 500)) {
              operations.push({
                action: 'merge',
                reason: entry.reason,
                taskId: normalizedTaskId as string,
                targetTaskId: normalizedTargetId as string,
              });
            }
            break;
          }
          case 'archive': {
            const keysOk = checkKeys(['taskId']);
            let itemOk = keysOk;
            if (Object.hasOwn(entry, 'taskId') && (typeof entry.taskId !== 'string' || !idPattern.test(entry.taskId))) {
              push(`${base}.taskId`, 'taskId 格式无效。');
              itemOk = false;
            }
            if (itemOk && isNonEmptyText(entry.reason, 500)) {
              operations.push({
                action: 'archive',
                reason: entry.reason,
                taskId: normalizeTaskId(entry.taskId as string),
              });
            }
            break;
          }
          case 'reorder': {
            const keysOk = checkKeys(['courseId', 'week', 'taskIds']);
            let itemOk = keysOk;
            if (Object.hasOwn(entry, 'courseId') && (typeof entry.courseId !== 'string' || !idPattern.test(entry.courseId))) {
              push(`${base}.courseId`, 'courseId 格式无效。');
              itemOk = false;
            }
            if (Object.hasOwn(entry, 'week') && !isValidMonday(entry.week)) {
              push(`${base}.week`, 'week 必须是有效的周一日期（YYYY-MM-DD）。');
              itemOk = false;
            }
            const cleanIds: string[] = [];
            if (Object.hasOwn(entry, 'taskIds')) {
              if (!Array.isArray(entry.taskIds) || entry.taskIds.length < 1 || entry.taskIds.length > 500) {
                push(`${base}.taskIds`, 'taskIds 必须是 1–500 项的任务标识数组。');
                itemOk = false;
              } else {
                const seenIds = new Set<string>();
                entry.taskIds.forEach((rawId, idIdx) => {
                  const normalizedId = typeof rawId === 'string' ? normalizeTaskId(rawId) : rawId;
                  if (typeof normalizedId !== 'string' || !idPattern.test(normalizedId)) {
                    push(`${base}.taskIds[${idIdx}]`, 'taskIds 包含无效的任务标识。');
                    itemOk = false;
                  } else if (seenIds.has(normalizedId)) {
                    push(`${base}.taskIds[${idIdx}]`, `taskIds 包含重复的任务标识 "${normalizedId}"。`);
                    itemOk = false;
                  } else {
                    seenIds.add(normalizedId);
                    cleanIds.push(normalizedId);
                  }
                });
              }
            }
            if (itemOk && isNonEmptyText(entry.reason, 500)) {
              operations.push({
                action: 'reorder',
                reason: entry.reason,
                courseId: entry.courseId as string,
                week: entry.week as string,
                taskIds: cleanIds,
              });
            }
            break;
          }
          default:
            push(`${base}.action`, `不支持的操作类型 "${String(action)}"。仅允许 reschedule、create、edit、merge、archive、reorder。`);
        }
      });
    }
  }

  if (issues.length) return { ok: false, issues, byteLength: parsed.byteLength };
  return {
    ok: true,
    byteLength: parsed.byteLength,
    proposal: {
      schemaVersion: 1,
      proposalId: (root.proposalId as string).toLowerCase(),
      termId: root.termId as string,
      targetWeek: root.targetWeek as string,
      summary: root.summary as string,
      snapshotId: (root.snapshotId as string).toLowerCase(),
      operations,
    },
  };
}

export function canonicalizeTask(task: PrepTask): CanonicalPrepTask {
  const disposition = prepDisposition(task);
  const canonical: CanonicalPrepTask = {
    id: task.id,
    courseId: task.courseId,
    termId: task.termId,
    week: task.week,
    originalWeek: prepOriginalWeek(task),
    originBasis: prepOriginBasis(task),
    title: task.title,
    notes: task.notes,
    done: task.done,
    position: task.position,
    disposition,
  };
  if (task.sourceKey !== undefined) canonical.sourceKey = task.sourceKey;
  if (disposition !== 'active' && task.reason !== undefined) canonical.reason = task.reason;
  if (disposition === 'merged' && task.mergedInto !== undefined) canonical.mergedInto = task.mergedInto;
  if (task.estimateMinutes !== undefined) canonical.estimateMinutes = task.estimateMinutes;
  return canonical;
}

const sameCanonicalTask = (left: CanonicalPrepTask, right: CanonicalPrepTask) =>
  JSON.stringify(left) === JSON.stringify(right);

function loadMetricOf(tasks: readonly CanonicalPrepTask[]): LoadMetric {
  let estimatedMinutes = 0;
  let unestimatedCount = 0;
  for (const task of tasks) {
    if (task.estimateMinutes !== undefined) estimatedMinutes += task.estimateMinutes;
    else unestimatedCount++;
  }
  return { estimatedMinutes, unestimatedCount, taskCount: tasks.length };
}

function computeWeekLoads(
  data: DeskData,
  term: Term,
  beforeTasks: readonly CanonicalPrepTask[],
  afterTasks: readonly CanonicalPrepTask[],
  affectedWeeks: readonly string[],
  affectedCourseIds: readonly string[],
  context: ProposalSimulationContext,
): WeekLoadSummary[] {
  const clock = localClock(context.asOfMs, context.timezone);
  const courseSet = new Set(affectedCourseIds);
  return affectedWeeks.map(week => {
    const historical = week < context.currentWeek;
    const end = shiftDay(week, 6);
    const day = week > context.currentWeek ? week : end < clock.day ? end : clock.day;
    const plan = data.plans.find(item => item.week === week);
    const schoolBudget = plan ? targetsOf(plan)[0] : null;
    const records = weeklyRecords(data, week, clock.day);
    const recordedSchoolMinutes = records.reduce((sum, rec) => sum + rec.minutes, 0);
    const schoolRemaining = schoolBudget === null ? null : Math.max(0, schoolBudget - recordedSchoolMinutes);
    const targetWeights = targetAt(
      data,
      term,
      week === context.currentWeek ? context.asOfMs : startOfDay(day, context.timezone),
      week < context.currentWeek,
    );

    const beforeActionable = beforeTasks.filter(t => t.week === week && t.disposition === 'active' && !t.done);
    const afterActionable = afterTasks.filter(t => t.week === week && t.disposition === 'active' && !t.done);
    const weekBefore = loadMetricOf(beforeActionable);
    const weekAfter = loadMetricOf(afterActionable);

    const weekReasons: string[] = [];
    let weekStatus: FeasibilityStatus = 'within_budget';
    let weekExcess: number | null = 0;
    if (historical) {
      weekStatus = 'historical';
      weekExcess = null;
    } else {
      if (schoolBudget === null) weekReasons.push('noSavedPlan');
      if (weekAfter.unestimatedCount > 0) weekReasons.push('missingEstimate');
      if (weekReasons.length > 0) {
        weekStatus = 'unverified';
        weekExcess = null;
      } else if (weekAfter.estimatedMinutes > schoolRemaining!) {
        weekStatus = 'over_budget';
        weekExcess = weekAfter.estimatedMinutes - schoolRemaining!;
      }
    }

    const coursesInWeek = [...new Set([
      ...beforeActionable.map(t => t.courseId),
      ...afterActionable.map(t => t.courseId),
      ...affectedCourseIds,
    ])].filter(courseId => courseSet.has(courseId) ||
      beforeActionable.some(t => t.courseId === courseId) ||
      afterActionable.some(t => t.courseId === courseId)).sort();

    const courses: CourseWeekLoad[] = coursesInWeek.map(courseId => {
      const cBefore = loadMetricOf(beforeActionable.filter(t => t.courseId === courseId));
      const cAfterList = afterActionable
        .filter(t => t.courseId === courseId)
        .sort((a, b) => a.position - b.position || a.id.localeCompare(b.id));
      const cAfter = loadMetricOf(cAfterList);
      const rawWeight = Object.hasOwn(targetWeights, courseId) ? targetWeights[courseId] : null;
      const courseBudget = schoolBudget !== null && rawWeight !== null
        ? Math.floor(rawWeight * schoolBudget + 0.5)
        : null;
      const recordedMinutes = records.filter(rec => rec.subjectId === courseId)
        .reduce((sum, rec) => sum + rec.minutes, 0);
      const courseRemaining = courseBudget === null ? null : Math.max(0, courseBudget - recordedMinutes);

      const reasons: string[] = [];
      let status: FeasibilityStatus = 'within_budget';
      let excessMinutes: number | null = 0;
      if (historical) {
        status = 'historical';
        excessMinutes = null;
      } else {
        if (schoolBudget === null) reasons.push('noSavedPlan');
        else if (rawWeight === null) reasons.push('noCourseAllocation');
        if (cAfter.unestimatedCount > 0) reasons.push('missingEstimate');
        if (reasons.length > 0) {
          status = 'unverified';
          excessMinutes = null;
        } else if (cAfter.estimatedMinutes > courseRemaining!) {
          status = 'over_budget';
          excessMinutes = cAfter.estimatedMinutes - courseRemaining!;
        }
      }
      return {
        week,
        courseId,
        before: cBefore,
        after: cAfter,
        targetWeight: rawWeight,
        courseBudget,
        recordedMinutes,
        courseRemaining,
        status,
        excessMinutes,
        tradeoffTaskIds: status === 'over_budget' ? cAfterList.map(t => t.id) : [],
        reasons,
      };
    });

    return {
      week,
      before: weekBefore,
      after: weekAfter,
      schoolBudget,
      recordedSchoolMinutes,
      schoolRemaining,
      status: weekStatus,
      excessMinutes: weekExcess,
      reasons: weekReasons,
      courses,
    };
  });
}

export function simulateDotProposal(
  proposal: CanonicalProposal,
  data: DeskData,
  context: ProposalSimulationContext,
):
  | { ok: true; effects: ProposalEffects; preview: ProposalPreview }
  | { ok: false; issues: DotValidationIssue[] } {
  const issues: DotValidationIssue[] = [];
  const push = (path: string, message: string) => issues.push({ path, message });

  if (proposal.snapshotId !== context.snapshotId.toLowerCase()) {
    push('$.snapshotId', `提案 snapshotId（${proposal.snapshotId}）与当前核验基线（${context.snapshotId}）不一致。`);
  }
  if (proposal.termId !== context.termId) {
    push('$.termId', `提案学期（${proposal.termId}）与原规划基线学期（${context.termId}）不一致。`);
  }
  if (proposal.targetWeek !== context.targetWeek) {
    push('$.targetWeek', `提案目标周（${proposal.targetWeek}）与原规划基线目标周（${context.targetWeek}）不一致。`);
  }
  if (proposal.targetWeek < context.currentWeek) {
    push('$.targetWeek', `提案目标周（${proposal.targetWeek}）早于当前周（${context.currentWeek}）。`);
  }
  const term = data.academic.terms.find(item => item.id === proposal.termId);
  if (!term) {
    push('$.termId', `学期 "${proposal.termId}" 不存在。`);
  }
  if (issues.length || !term) return { ok: false, issues };

  const subjects = new Map(data.subjects.map(subject => [subject.id, subject]));
  const termCourseIds = new Set(term.courses.map(course => course.subjectId));
  const tombstoneLower = new Set([...(context.tombstones ?? [])].map(id => id.toLowerCase()));
  const allTasks = new Map<string, CanonicalPrepTask>();
  const existingLower = new Set<string>();
  for (const raw of data.prepTasks ?? []) {
    const canon = canonicalizeTask(raw);
    allTasks.set(canon.id, canon);
    existingLower.add(canon.id.toLowerCase());
  }
  const initialTermTasks = [...allTasks.values()].filter(t => t.termId === proposal.termId).map(t => structuredClone(t));
  const initialById = new Map(initialTermTasks.map(t => [t.id, t]));

  const isSchedulable = (courseId: string, week: string, path: string): boolean => {
    if (term.archived) {
      push(path, `学期 "${term.id}" 已归档，不能新增或改期安排任务。`);
      return false;
    }
    const subject = subjects.get(courseId);
    if (!subject || subject.track !== 'school' || subject.archived || !termCourseIds.has(courseId)) {
      push(path, `课程 "${courseId}" 不是当前学期的可用校内课程。`);
      return false;
    }
    if (week < context.currentWeek) {
      push(path, `目标周 "${week}" 早于当前民用周一 "${context.currentWeek}"。`);
      return false;
    }
    if (week > term.through || shiftDay(week, 6) < term.from) {
      push(path, `目标周 "${week}" 与学期日期范围（${term.from} 至 ${term.through}）无交集。`);
      return false;
    }
    return true;
  };

  const activeInGroup = (courseId: string, week: string) =>
    [...allTasks.values()].filter(t =>
      t.termId === proposal.termId && t.courseId === courseId && t.week === week && t.disposition === 'active');

  const groupTail = (courseId: string, week: string) =>
    activeInGroup(courseId, week).reduce((max, t) => Math.max(max, t.position), -1);

  const incomingMergeSources = (targetId: string) =>
    [...allTasks.values()].filter(t => t.disposition === 'merged' && t.mergedInto === targetId);

  const substantiveMeta = new Map<string, { action: DotOperation['action']; reason: string; index: number }>();
  const reorderReasonByTask = new Map<string, string>();
  const reorderedGroups = new Set<string>();
  const reorderedTaskIds = new Set<string>();
  const affectedCourseSet = new Set<string>();
  const affectedWeekSet = new Set<string>();
  const touchedGroupKeys = new Set<string>();
  const itemPreviews: ProposalItemPreview[] = [];
  const risks: string[] = [];

  const examsByCourse = new Map<string, { title: string; day: string }[]>();
  for (const exam of scheduleOf(inputsOf(data), term)) {
    if (exam.kind === 'exam' && exam.day && exam.status !== 'cancelled') {
      const list = examsByCourse.get(exam.subjectId) ?? [];
      list.push({ title: snapshotText(exam.title), day: exam.day });
      examsByCourse.set(exam.subjectId, list);
    }
  }
  const checkPostExam = (courseId: string, week: string, taskTitle: string) => {
    const exams = examsByCourse.get(courseId) ?? [];
    const pastExam = exams.filter(exam => exam.day < week).at(-1);
    if (pastExam) {
      risks.push(`任务「${snapshotText(taskTitle)}」安排在周次 ${week}，晚于考试「${pastExam.title}」（${pastExam.day}），请核对调整理由。`);
    }
  };

  const resolveTaskId = (id: string) => {
    if (allTasks.has(id) || !uuidPattern.test(id)) return id;
    const lower = id.toLowerCase();
    for (const key of allTasks.keys()) {
      if (key.toLowerCase() === lower) return key;
    }
    return id;
  };

  proposal.operations.forEach((op, idx) => {
    const base = `$.operations[${idx}]`;
    switch (op.action) {
      case 'create': {
        const lower = op.taskId.toLowerCase();
        if (existingLower.has(lower) || tombstoneLower.has(lower)) {
          push(`${base}.taskId`, `新建任务 UUID "${op.taskId}" 已存在或曾被删除（含墓碑），请生成全新 UUID。`);
          return;
        }
        if (substantiveMeta.has(op.taskId)) {
          push(`${base}.taskId`, `同一提案不能对任务 "${op.taskId}" 执行多次实质变更。`);
          return;
        }
        if (!isSchedulable(op.courseId, op.week, `${base}.week`)) return;
        const created: CanonicalPrepTask = {
          id: op.taskId,
          courseId: op.courseId,
          termId: proposal.termId,
          week: op.week,
          originalWeek: op.week,
          originBasis: 'created',
          title: op.title,
          notes: op.notes ?? '',
          done: false,
          position: groupTail(op.courseId, op.week) + 1,
          disposition: 'active',
        };
        if (op.estimateMinutes !== undefined) created.estimateMinutes = op.estimateMinutes;
        allTasks.set(created.id, created);
        existingLower.add(lower);
        substantiveMeta.set(created.id, { action: 'create', reason: op.reason, index: idx });
        affectedCourseSet.add(op.courseId);
        affectedWeekSet.add(op.week);
        touchedGroupKeys.add(`${op.courseId}/${op.week}`);
        checkPostExam(op.courseId, op.week, created.title);
        itemPreviews.push({
          index: idx,
          action: 'create',
          reason: op.reason,
          courseId: op.courseId,
          week: op.week,
          fromWeek: null,
          toWeek: op.week,
          classification: null,
          effectiveWeek: op.week,
          taskIds: [created.id],
          targetTaskId: null,
          before: [],
          after: [structuredClone(created)],
        });
        break;
      }
      case 'reschedule': {
        const taskId = resolveTaskId(op.taskId);
        if (substantiveMeta.has(taskId)) {
          push(`${base}.taskId`, `同一提案不能对任务 "${taskId}" 执行多次实质变更。`);
          return;
        }
        if (reorderedTaskIds.has(taskId)) {
          push(`${base}.taskId`, `任务 "${taskId}" 已在前序 reorder 中重排，不能在其后再改期移出。`);
          return;
        }
        const current = allTasks.get(taskId);
        if (!current || current.termId !== proposal.termId) {
          push(`${base}.taskId`, `当前学期中不存在任务 "${taskId}"。`);
          return;
        }
        if (!prepTaskIsActionable(current)) {
          push(`${base}.taskId`, `任务 "${taskId}" 已完成或处于终态，不能改期。`);
          return;
        }
        if (op.targetWeek === current.week) {
          push(`${base}.targetWeek`, `reschedule 的目标周（${op.targetWeek}）必须与当前执行周不同。`);
          return;
        }
        if (!isSchedulable(current.courseId, op.targetWeek, `${base}.targetWeek`)) return;
        const beforeSnap = structuredClone(current);
        const sourceWeek = current.week;
        current.position = groupTail(current.courseId, op.targetWeek) + 1;
        current.week = op.targetWeek;
        substantiveMeta.set(current.id, { action: 'reschedule', reason: op.reason, index: idx });
        affectedCourseSet.add(current.courseId);
        affectedWeekSet.add(sourceWeek);
        affectedWeekSet.add(op.targetWeek);
        touchedGroupKeys.add(`${current.courseId}/${sourceWeek}`);
        touchedGroupKeys.add(`${current.courseId}/${op.targetWeek}`);
        checkPostExam(current.courseId, op.targetWeek, current.title);
        itemPreviews.push({
          index: idx,
          action: 'reschedule',
          reason: op.reason,
          courseId: current.courseId,
          week: op.targetWeek,
          fromWeek: sourceWeek,
          toWeek: op.targetWeek,
          classification: sourceWeek < context.currentWeek ? 'carryover' : 'defer',
          effectiveWeek: op.targetWeek,
          taskIds: [current.id],
          targetTaskId: null,
          before: [beforeSnap],
          after: [structuredClone(current)],
        });
        break;
      }
      case 'edit': {
        const taskId = resolveTaskId(op.taskId);
        if (substantiveMeta.has(taskId)) {
          push(`${base}.taskId`, `同一提案不能对任务 "${taskId}" 执行多次实质变更。`);
          return;
        }
        const current = allTasks.get(taskId);
        if (!current || current.termId !== proposal.termId) {
          push(`${base}.taskId`, `当前学期中不存在任务 "${taskId}"。`);
          return;
        }
        if (!prepTaskIsActionable(current)) {
          push(`${base}.taskId`, `任务 "${taskId}" 已完成或处于终态，Dot 提案禁止修改已完成或终态任务。`);
          return;
        }
        const beforeSnap = structuredClone(current);
        const candidate = structuredClone(current);
        if (Object.hasOwn(op.fields, 'title') && op.fields.title !== undefined) candidate.title = op.fields.title;
        if (Object.hasOwn(op.fields, 'notes') && op.fields.notes !== undefined) candidate.notes = op.fields.notes;
        if (Object.hasOwn(op.fields, 'estimateMinutes')) {
          if (op.fields.estimateMinutes === null || op.fields.estimateMinutes === undefined) {
            delete candidate.estimateMinutes;
          } else {
            candidate.estimateMinutes = op.fields.estimateMinutes;
          }
        }
        if (sameCanonicalTask(beforeSnap, candidate)) {
          push(`${base}.fields`, `任务 "${op.taskId}" 的编辑内容与现有值相同，未产生实际变更。`);
          return;
        }
        allTasks.set(current.id, candidate);
        substantiveMeta.set(current.id, { action: 'edit', reason: op.reason, index: idx });
        affectedCourseSet.add(candidate.courseId);
        affectedWeekSet.add(candidate.week);
        touchedGroupKeys.add(`${candidate.courseId}/${candidate.week}`);
        itemPreviews.push({
          index: idx,
          action: 'edit',
          reason: op.reason,
          courseId: candidate.courseId,
          week: candidate.week,
          fromWeek: candidate.week,
          toWeek: candidate.week,
          classification: null,
          effectiveWeek: candidate.week,
          taskIds: [candidate.id],
          targetTaskId: null,
          before: [beforeSnap],
          after: [structuredClone(candidate)],
        });
        break;
      }
      case 'merge': {
        const taskId = resolveTaskId(op.taskId);
        const targetTaskId = resolveTaskId(op.targetTaskId);
        if (substantiveMeta.has(taskId)) {
          push(`${base}.taskId`, `同一提案不能对任务 "${taskId}" 执行多次实质变更。`);
          return;
        }
        if (reorderedTaskIds.has(taskId)) {
          push(`${base}.taskId`, `任务 "${taskId}" 已在前序 reorder 中重排，不能在其后再合并终态化。`);
          return;
        }
        const source = allTasks.get(taskId);
        const target = allTasks.get(targetTaskId);
        if (!source || source.termId !== proposal.termId) {
          push(`${base}.taskId`, `当前学期中不存在合并来源任务 "${taskId}"。`);
          return;
        }
        if (!target || target.termId !== proposal.termId) {
          push(`${base}.targetTaskId`, `当前学期中不存在合并目标任务 "${targetTaskId}"。`);
          return;
        }
        if (source.courseId !== target.courseId) {
          push(`${base}.targetTaskId`, `合并仅限同课程任务（来源 ${source.courseId}，目标 ${target.courseId}）。`);
          return;
        }
        if (!prepTaskIsActionable(source)) {
          push(`${base}.taskId`, `合并来源任务 "${source.id}" 必须是活动且未完成状态。`);
          return;
        }
        if (!prepTaskIsActionable(target)) {
          push(`${base}.targetTaskId`, `合并目标任务 "${target.id}" 必须是活动且未完成状态。`);
          return;
        }
        const incoming = incomingMergeSources(source.id);
        if (incoming.length > 0) {
          push(`${base}.taskId`, `任务 "${source.id}" 已有合并来源（${incoming.map(t => t.id).join(', ')}）指向，不能再次合并终态化。`);
          return;
        }
        const beforeSnap = structuredClone(source);
        source.disposition = 'merged';
        source.reason = op.reason;
        source.mergedInto = target.id;
        substantiveMeta.set(source.id, { action: 'merge', reason: op.reason, index: idx });
        affectedCourseSet.add(source.courseId);
        affectedWeekSet.add(source.week);
        affectedWeekSet.add(target.week);
        touchedGroupKeys.add(`${source.courseId}/${source.week}`);
        touchedGroupKeys.add(`${target.courseId}/${target.week}`);
        itemPreviews.push({
          index: idx,
          action: 'merge',
          reason: op.reason,
          courseId: source.courseId,
          week: source.week,
          fromWeek: source.week,
          toWeek: target.week,
          classification: null,
          effectiveWeek: null,
          taskIds: [source.id],
          targetTaskId: target.id,
          before: [beforeSnap],
          after: [structuredClone(source)],
        });
        break;
      }
      case 'archive': {
        const taskId = resolveTaskId(op.taskId);
        if (substantiveMeta.has(taskId)) {
          push(`${base}.taskId`, `同一提案不能对任务 "${taskId}" 执行多次实质变更。`);
          return;
        }
        if (reorderedTaskIds.has(taskId)) {
          push(`${base}.taskId`, `任务 "${taskId}" 已在前序 reorder 中重排，不能在其后再归档终态化。`);
          return;
        }
        const current = allTasks.get(taskId);
        if (!current || current.termId !== proposal.termId) {
          push(`${base}.taskId`, `当前学期中不存在任务 "${taskId}"。`);
          return;
        }
        if (!prepTaskIsActionable(current)) {
          push(`${base}.taskId`, `任务 "${current.id}" 已完成或处于终态，不能归档。`);
          return;
        }
        const incoming = incomingMergeSources(current.id);
        if (incoming.length > 0) {
          push(`${base}.taskId`, `任务 "${current.id}" 已有合并来源（${incoming.map(t => t.id).join(', ')}）指向，不能归档。`);
          return;
        }
        const beforeSnap = structuredClone(current);
        current.disposition = 'archived';
        current.reason = op.reason;
        substantiveMeta.set(current.id, { action: 'archive', reason: op.reason, index: idx });
        affectedCourseSet.add(current.courseId);
        affectedWeekSet.add(current.week);
        touchedGroupKeys.add(`${current.courseId}/${current.week}`);
        itemPreviews.push({
          index: idx,
          action: 'archive',
          reason: op.reason,
          courseId: current.courseId,
          week: current.week,
          fromWeek: current.week,
          toWeek: null,
          classification: null,
          effectiveWeek: null,
          taskIds: [current.id],
          targetTaskId: null,
          before: [beforeSnap],
          after: [structuredClone(current)],
        });
        break;
      }
      case 'reorder': {
        const groupKey = `${op.courseId}/${op.week}`;
        if (reorderedGroups.has(groupKey)) {
          push(base, `同一提案不能对组（${op.courseId} · ${op.week}）重复执行 reorder。`);
          return;
        }
        const subject = subjects.get(op.courseId);
        if (!subject || subject.track !== 'school') {
          push(`${base}.courseId`, `课程 "${op.courseId}" 不是有效的校内课程。`);
          return;
        }
        const active = activeInGroup(op.courseId, op.week);
        const movable = active
          .filter(t => !t.done)
          .sort((a, b) => a.position - b.position || a.id.localeCompare(b.id));
        const resolvedTaskIds = op.taskIds.map(resolveTaskId);
        const movableIds = movable.map(t => t.id);
        const movableSet = new Set(movableIds);
        const reqSet = new Set(resolvedTaskIds);
        const missing = movableIds.filter(id => !reqSet.has(id));
        const extra = resolvedTaskIds.filter(id => !movableSet.has(id));
        if (missing.length || extra.length) {
          const parts: string[] = [];
          if (missing.length) parts.push(`缺少可排任务：${missing.join(', ')}`);
          if (extra.length) parts.push(`包含不可排或非本组任务：${extra.join(', ')}`);
          push(`${base}.taskIds`, `reorder（${op.courseId} · ${op.week}）必须等于模拟后全部活动未完成项（${parts.join('；')}）。`);
          return;
        }
        // Completed tasks sharing a position with each other do not conflict;
        // any movable task sharing a position with another movable or completed task conflicts.
        const colliding = active
          .filter(a => active.some(b => b.id !== a.id && b.position === a.position && (!a.done || !b.done)))
          .map(a => a.id)
          .sort();
        if (colliding.length) {
          push(
            `${base}.taskIds`,
            `排序组（${op.courseId} · ${op.week}）存在重复或与已完成项冲突的 position（冲突任务 ID：${colliding.join(', ')}）。请先在备考中心执行「整理本周排序」，重新读取快照后再提交提案。`,
          );
          return;
        }
        if (resolvedTaskIds.every((id, posIdx) => id === movableIds[posIdx])) {
          push(`${base}.taskIds`, `排序组（${op.courseId} · ${op.week}）顺序未发生变化。`);
          return;
        }
        const beforeList = movable.map(t => structuredClone(t));
        const slots = movable.map(t => t.position).sort((a, b) => a - b);
        const afterList: CanonicalPrepTask[] = [];
        resolvedTaskIds.forEach((id, slotIdx) => {
          const item = allTasks.get(id)!;
          item.position = slots[slotIdx];
          reorderReasonByTask.set(id, op.reason);
          reorderedTaskIds.add(id);
          afterList.push(structuredClone(item));
        });
        reorderedGroups.add(groupKey);
        affectedCourseSet.add(op.courseId);
        affectedWeekSet.add(op.week);
        touchedGroupKeys.add(groupKey);
        itemPreviews.push({
          index: idx,
          action: 'reorder',
          reason: op.reason,
          courseId: op.courseId,
          week: op.week,
          fromWeek: op.week,
          toWeek: op.week,
          classification: null,
          effectiveWeek: op.week,
          taskIds: [...resolvedTaskIds],
          targetTaskId: null,
          before: beforeList,
          after: afterList,
        });
        break;
      }
    }
  });

  if (issues.length) return { ok: false, issues };

  // Final graph invariant checks: every merged task in term must point to an active task in same course/term,
  // and tasks merged in this batch must point to an active incomplete task (preventing cycles & terminalized targets).
  for (const task of allTasks.values()) {
    if (task.termId !== proposal.termId || task.disposition !== 'merged') continue;
    const target = task.mergedInto ? allTasks.get(task.mergedInto) : undefined;
    const mergedHere = substantiveMeta.get(task.id)?.action === 'merge';
    if (!target || target.termId !== task.termId || target.courseId !== task.courseId ||
        target.disposition !== 'active' || (mergedHere && target.done)) {
      push(
        '$.operations',
        `批末关系校验失败：已合并任务 "${task.id}" 的目标 "${String(task.mergedInto)}" 不是同课程有效活动任务。`,
      );
    }
  }
  if (issues.length) return { ok: false, issues };

  const finalTermTasks = [...allTasks.values()].filter(t => t.termId === proposal.termId);
  const taskEffects: ProposalTaskEffect[] = [];
  for (const afterTask of [...finalTermTasks].sort((a, b) => a.id.localeCompare(b.id))) {
    const beforeTask = initialById.get(afterTask.id) ?? null;
    if (beforeTask && sameCanonicalTask(beforeTask, afterTask)) continue;
    const meta = substantiveMeta.get(afterTask.id);
    const action = meta ? meta.action : 'reorder';
    const reason = meta ? meta.reason : (reorderReasonByTask.get(afterTask.id) ?? '');
    taskEffects.push({
      id: afterTask.id,
      action,
      reason,
      before: beforeTask ? structuredClone(beforeTask) : null,
      after: structuredClone(afterTask),
    });
  }
  if (!taskEffects.length) {
    return { ok: false, issues: [{ path: '$.operations', message: '提案未对任何备考任务产生实质变更。' }] };
  }

  const groupOrders: ProposalGroupOrderDiff[] = [...touchedGroupKeys]
    .sort()
    .map(groupKey => {
      const slash = groupKey.indexOf('/');
      const courseId = groupKey.slice(0, slash);
      const week = groupKey.slice(slash + 1);
      const sortGroup = (list: readonly CanonicalPrepTask[]) =>
        list
          .filter(t => t.courseId === courseId && t.week === week && t.disposition === 'active')
          .sort((a, b) => a.position - b.position || a.id.localeCompare(b.id))
          .map(t => t.id);
      return {
        courseId,
        week,
        beforeIds: sortGroup(initialTermTasks),
        afterIds: sortGroup(finalTermTasks),
      };
    });

  const affectedCourseIds = [...affectedCourseSet].sort();
  const affectedWeeks = [...affectedWeekSet].sort();
  const load = computeWeekLoads(
    data,
    term,
    initialTermTasks,
    finalTermTasks,
    affectedWeeks,
    affectedCourseIds,
    context,
  );

  const unknowns: string[] = [
    '知识前置依赖与考点权重未由网站建模，需结合课程资料与成绩证据人工复核。',
  ];
  for (const weekSummary of load) {
    if (weekSummary.status === 'historical') continue;
    if (weekSummary.reasons.includes('noSavedPlan')) {
      unknowns.push(`周次 ${weekSummary.week} 尚未保存 Study 周预算，负荷可行性未验证。`);
    }
    if (weekSummary.reasons.includes('missingEstimate')) {
      unknowns.push(`周次 ${weekSummary.week} 存在 ${weekSummary.after.unestimatedCount} 项未填估时的待执行任务，负荷可行性未验证。`);
    }
    if (weekSummary.status === 'over_budget') {
      risks.push(`周次 ${weekSummary.week} 预计待执行负荷超出校内剩余预算 ${weekSummary.excessMinutes} 分钟。`);
    }
    for (const courseSummary of weekSummary.courses) {
      if (courseSummary.status === 'over_budget' && affectedCourseSet.has(courseSummary.courseId)) {
        risks.push(`周次 ${weekSummary.week} 课程 ${courseSummary.courseId} 预计负荷超出学科剩余分配 ${courseSummary.excessMinutes} 分钟。`);
      }
    }
  }

  const unchangedTaskCount = initialTermTasks.filter(beforeTask => {
    const afterTask = allTasks.get(beforeTask.id);
    return !!afterTask && sameCanonicalTask(beforeTask, afterTask);
  }).length;

  return {
    ok: true,
    effects: { tasks: taskEffects },
    preview: {
      proposalId: proposal.proposalId,
      snapshotId: proposal.snapshotId,
      termId: proposal.termId,
      currentWeek: context.currentWeek,
      targetWeek: proposal.targetWeek,
      summary: proposal.summary,
      unchangedTaskCount,
      affectedTaskCount: taskEffects.length,
      affectedCourseIds,
      affectedWeeks,
      items: itemPreviews,
      groupOrders,
      load,
      risks,
      unknowns,
    },
  };
}

// Only changed task fields need review; untouched private notes must survive moves.
export function needsPrivateReview(request: CanonicalProposal, preview: ProposalPreview) {
  const hidden = (value: string | undefined) => typeof value !== 'string' ||
    value.includes(DOT_REDACTION) || snapshotText(value) !== value;
  if (!Array.isArray(request?.operations) || !Array.isArray(preview?.items) ||
      !request.operations.length || preview.items.length !== request.operations.length ||
      hidden(preview.summary) || request.summary !== preview.summary) return true;
  return preview.items.some((item, index) => {
    const op = request.operations[index];
    if (!op || item?.index !== index || op.action !== item.action ||
        !['create','edit','merge','archive','reschedule','reorder'].includes(op.action) ||
        !Array.isArray(item.before) || !Array.isArray(item.after) || !item.after.length ||
        (op.action !== 'reorder' && item.after.length !== 1) ||
        item.before.length !== (op.action === 'create' ? 0 : op.action === 'reorder' ? item.after.length : 1) ||
        !item.before.every(isPlainObject) || !item.after.every(isPlainObject) ||
        hidden(item.reason) || op.reason !== item.reason) return true;
    if (op.action === 'archive' || op.action === 'merge') return item.after[0].reason !== op.reason;
    if (op.action !== 'edit' && op.action !== 'create') return false;
    const fields = op.action === 'edit' ? op.fields : op;
    if (!isPlainObject(fields) || !Object.keys(fields).length) return true;
    return (['title', 'notes'] as const).some(key => {
      if (!Object.hasOwn(fields,key)) {
        return op.action === 'create' && (key === 'title' || item.after[0].notes !== '');
      }
      return hidden(fields[key]) || fields[key] !== item.after[0][key] ||
        (op.action === 'edit' && hidden(item.before[0][key]));
    });
  });
}
