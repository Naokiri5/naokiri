import { describe, expect, it } from 'vitest';
import { JOE_MESSAGE_LIMIT, readJoeHistory, readJoeReply, readPaperReview } from './chatHistory';

const message = { id: 1, ts: 1_800_000_000_000, role: 'user', content: 'portfolio' };
const report = (history: unknown) => ({ history, llm: false, model: 'example' });

describe('Trader Joe history', () => {
  it('recognizes empty recorded history and preserves validated original rows', () => {
    expect(readJoeHistory(report([]))).toEqual({ history: [], llm: false });
    const answer = { ...message, id: 2, role: 'assistant', content: 'Paper portfolio' };
    expect(readJoeHistory(report([message, answer]))).toEqual({ history: [message, answer], llm: false });
  });

  it('rejects malformed history without misreporting it as an empty transcript', () => {
    for (const raw of [null, [], report({}), report([null]), report([{ ...message, id: '1' }]),
      report([{ ...message, ts: 9e15 }]), report([{ ...message, content: {} }]), report([{ ...message, role: 'system' }]),
      { ...report([]), llm: 'false' }, report([message, message])]) {
      expect(readJoeHistory(raw)).toBeNull();
    }
  });

  it('bounds both record count and content', () => {
    const history = Array.from({ length: 100 }, (_, index) => ({ ...message, id: index + 1 }));
    expect(readJoeHistory(report(history))?.history).toHaveLength(100);
    expect(readJoeHistory(report([...history, { ...message, id: 101 }]))).toBeNull();
    expect(readJoeHistory(report([{ ...message, content: 'x'.repeat(JOE_MESSAGE_LIMIT + 1) }]))).toBeNull();
    expect(readJoeHistory(report([{ ...message, role: 'assistant', content: 'x'.repeat(128_001) }]))).toBeNull();
  });
});

describe('Trader Joe direct reply', () => {
  it('retains a readable acknowledgement while ignoring malformed tool metadata', () => {
    expect(readJoeReply({ reply: 'Paper portfolio', toolsUsed: ['get_portfolio', {}, 'get_portfolio'] }))
      .toEqual({ reply: 'Paper portfolio', toolsUsed: ['get_portfolio'] });
    expect(readJoeReply({ reply: 'Paper portfolio', toolsUsed: null })).toEqual({ reply: 'Paper portfolio', toolsUsed: [] });
    expect(readJoeReply({ reply: ['Paper portfolio'], toolsUsed: [] })).toBeNull();
  });
});

describe('Trader Joe PAPER review', () => {
  it('requires explicit availability and keeps existing chat usable with unknown flags', () => {
    expect(readJoeHistory({ ...report([]), paperReview: true })?.paperReview).toBe(true);
    for (const paperReview of [false, 'true', 1, undefined]) {
      expect(readJoeHistory({ ...report([]), paperReview })).toEqual({ history: [], llm: false });
    }
  });

  it('isolates advisory provenance and rejects missing, malformed or oversized responses', () => {
    const result = { source: 'OPENAI', asOf: message.ts, reply: 'Historical review' };
    for (const source of ['OPENAI', 'CACHE', 'LOCAL']) {
      expect(readPaperReview({ ...result, source, toolsUsed: ['other'] })).toEqual({ ...result, source });
    }
    expect(readPaperReview({ ...result, source: 'LOCAL', asOf: null })?.asOf).toBeNull();
    for (const invalid of [{ source: 'UNKNOWN' }, { asOf: null }, { asOf: -1 }, { asOf: 9e15 },
      { asOf: String(message.ts) }, { reply: ' ' }, { reply: 'x'.repeat(4001) }, { reply: {} }]) {
      expect(readPaperReview({ ...result, ...invalid })).toBeNull();
    }
    expect(readPaperReview(null)).toBeNull();
  });
});
