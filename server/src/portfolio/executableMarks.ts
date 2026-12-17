import { market } from '../market/store.js';
import { bookFreshForExecution, walkBook } from '../market/quality.js';
import { openQuantities, type ExecutableMark, type ValuedPosition } from './marksContract.js';

type TimedExecutableMark = ExecutableMark & { bookAt: number };

/** Walk the combined open quantity for each instrument against its current sell depth. */
export function executablePortfolioMarks(positions: readonly ValuedPosition[], nowTs: number): Map<string, TimedExecutableMark> {
  const executable = new Map<string, TimedExecutableMark>();
  for (const [instrument, quantity] of openQuantities(positions)) {
    const mark = executableMarkFor(instrument, quantity, nowTs);
    if (mark) executable.set(instrument, mark);
  }
  return executable;
}

/** One instrument's full-size sell walked on its fresh book, or null when it cannot be marked. Shared with PostgreSQL readers. */
export function executableMarkFor(instrument: string, quantity: number, nowTs: number): TimedExecutableMark | null {
  const deep = market.deep.get(instrument);
  const book = deep?.book;
  if (deep?.instrument.id !== instrument || !book || !bookFreshForExecution(book, nowTs)) return null;
  const mark = walkBook(book, 'sell', quantity);
  return mark?.filledFully ? { avgPrice: mark.avgPrice, best: mark.best, bookAt: book.ts } : null;
}
