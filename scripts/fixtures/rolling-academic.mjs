import { shiftDay } from '../../src/features/study/time.ts';
import { propose, recordDecision } from '../../src/features/academic/review.ts';
import { sundayFixture, sunday, record, inputWeek } from './academic.mjs';

export function rollingAcademicFixture() {
  const dayMs = 86_400_000;
  const offset = Math.ceil((Date.now() - sunday + dayMs) / (7 * dayMs)) * 7;
  // Translate the fixed Sunday fixture into a week after the test host's clock.
  // The private coverage clock advances the synthetic account to that Sunday.
  function translate(value) {
    if (Array.isArray(value)) return value.map(translate);
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, translate(item)]));
    if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)) return shiftDay(value, offset);
    if (typeof value === 'number' && value > 1e12) return value + offset * dayMs;
    return value;
  }
  const data = translate(sundayFixture().data);
  const term = data.academic.terms[0];
  const confirmedAt = sunday + offset * dayMs + 60 * 60_000;
  const acceptedAt = confirmedAt + 30 * 60_000;
  recordDecision(data, propose(data, term, confirmedAt, true), confirmedAt);
  const day = shiftDay(inputWeek, offset + 6);
  const session = record('t12-v2-timer', 'school-0', 18, day);
  data.timer = { id: session.id, subjectId: session.subjectId, day,
    startedAt: acceptedAt - 18 * 60_000, elapsedMs: 18 * 60_000, runningSince: null };
  return { data, term, acceptedAt, session };
}
