import { market } from '../market/store.js';
import { bookFreshForExecution, walkBook } from '../market/quality.js';
import { openQuantities, type ExecutableMark, type ValuedPosition } from './marksContract.js';

type TimedExecutableMark = ExecutableMark & { bookAt: number };

/** Walk the combined open quantity for each instrument against its current sell depth. */
export function executablePortfolioMarks(positions: readonly ValuedPosition[], nowTs: number): Map<string, TimedExecutableMark> {
  const executable = new Map<string, TimedExecutableMark>();
  for (const [instrument, quantity] of openQuantities(positions)) {
    const deep = market.deep.get(instrument);
    const book = deep?.book;
    if (deep?.instrument.id !== instrument || !book || !bookFreshForExecution(book, nowTs)) continue;
    const mark = walkBook(book, 'sell', quantity);
    if (mark?.filledFully) executable.set(instrument, { avgPrice: mark.avgPrice, best: mark.best, bookAt: book.ts });
  }
  return executable;
}
