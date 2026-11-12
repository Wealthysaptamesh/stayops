// Staff screens refresh themselves every few seconds, and every refresh reaches the database. The database sleeps only
// after five quiet minutes, and the free plan counts every minute it is awake. So the screens stop refreshing while
// nobody is using them, and catch up the moment someone is.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { watchActivity } from '../src/lib/activity';

const IDLE = 3 * 60_000;

class FakeDocument extends EventTarget {
  visibilityState: 'visible' | 'hidden' = 'visible';
  show(state: 'visible' | 'hidden') {
    this.visibilityState = state;
    this.dispatchEvent(new Event('visibilitychange'));
  }
}

let page: EventTarget;
let doc: FakeDocument;
let changes: boolean[];
let stop: () => void;

const touch = (type = 'pointermove') => page.dispatchEvent(new Event(type));

beforeEach(() => {
  vi.useFakeTimers();
  page = new EventTarget();
  doc = new FakeDocument();
  changes = [];
  stop = watchActivity({ idleAfterMs: IDLE, target: page, document: doc, onChange: (active) => changes.push(active) });
});

afterEach(() => {
  stop();
  vi.useRealTimers();
});

describe('whether staff are using the screen', () => {
  it('starts active on a visible screen', () => {
    expect(changes).toEqual([true]);
  });

  it('starts quiet when the screen opens hidden', () => {
    stop();
    doc.show('hidden');
    changes = [];
    stop = watchActivity({ idleAfterMs: IDLE, target: page, document: doc, onChange: (active) => changes.push(active) });
    expect(changes).toEqual([false]);
  });

  it('stays active while someone keeps using it', () => {
    for (let minute = 0; minute < 10; minute++) {
      vi.advanceTimersByTime(60_000);
      touch(minute % 2 ? 'keydown' : 'pointerdown');
    }
    expect(changes).toEqual([true]);
  });

  it('goes quiet once the idle period passes with no input, and not before', () => {
    vi.advanceTimersByTime(IDLE - 1);
    expect(changes).toEqual([true]);
    vi.advanceTimersByTime(1);
    expect(changes).toEqual([true, false]);
  });

  it('counts the idle period from the last input, not the first', () => {
    vi.advanceTimersByTime(IDLE - 10_000);
    touch();
    vi.advanceTimersByTime(IDLE - 1);
    expect(changes).toEqual([true]);
    vi.advanceTimersByTime(1);
    expect(changes).toEqual([true, false]);
  });

  it('wakes on the first input after going quiet, and reports it once', () => {
    vi.advanceTimersByTime(IDLE);
    touch('keydown');
    touch('pointermove');
    touch('wheel');
    expect(changes).toEqual([true, false, true]);
  });

  it('goes quiet as soon as the tab is hidden, and wakes when it is shown again', () => {
    doc.show('hidden');
    expect(changes).toEqual([true, false]);
    touch();
    expect(changes).toEqual([true, false]);
    doc.show('visible');
    expect(changes).toEqual([true, false, true]);
  });

  it('stops listening once stopped', () => {
    stop();
    vi.advanceTimersByTime(IDLE * 2);
    touch();
    doc.show('hidden');
    expect(changes).toEqual([true]);
    expect(vi.getTimerCount()).toBe(0);
  });
});
