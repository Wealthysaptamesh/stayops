// A scheduled call that finds no running server waits for one to start. The start-up line says where that wait goes:
// loading the code, connecting to the database (which may be waking from sleep), building the app, and listening.
import { describe, expect, it } from 'vitest';
import { startupTimings } from '../src/startup-timing';

describe('the start-up timing line', () => {
  it('names each stage and the total, in whole milliseconds', () => {
    expect(startupTimings({ codeMs: 3012.4, databaseMs: 712.6, appMs: 401, listenMs: 3.2 })).toBe('Started in 4129 ms: code 3012 ms, database 713 ms, app 401 ms, listen 3 ms');
  });
});
