'use strict';
// odds-api credit pacing: only leagues kicking off soon are fetched, soonest first, and the cap message is logged once a day.
const { test } = require('node:test');
const assert = require('node:assert');

process.env.ODDS_API_KEY = 'test-key';
process.env.ODDS_API_MAX_CALLS_PER_DAY = '2';
process.env.ODDS_API_LOOKAHEAD_H = '6';
const odds = require('../oddsapi');

const at = minsFromNow => { const d = new Date(Date.now() + minsFromNow * 60000).toISOString(); return { date: d.slice(0, 10), kickoff: d.slice(11, 16) }; };
const fx = (league, mins) => Object.assign({ league, status: 'notstarted' }, at(mins));

test('refresh: leagues far away are skipped, the soonest are fetched first, and the cap is logged once', async () => {
  const called = [], logs = [];
  const realFetch = global.fetch, realLog = console.log;
  global.fetch = async url => { called.push(String(url).match(/sports\/([^/]+)\/odds/)[1]); return new Response('[]', { status: 200, headers: { 'x-requests-remaining': '400' } }); };
  console.log = m => logs.push(String(m));
  try {
    const fixtures = [
      fx('Serie A', 300),            // in 5 h
      fx('Premier League', 30),      // in 30 min -> first
      fx('Bundesliga', 12 * 60),     // in 12 h -> outside the 6 h window, no credit spent
      fx('Ligue 1', 120),            // in 2 h
    ];
    assert.strictEqual(await odds.refresh(fixtures), 2);
    assert.deepStrictEqual(called, ['soccer_epl', 'soccer_france_ligue_one']);
    await odds.refresh(fixtures); await odds.refresh(fixtures);
    assert.strictEqual(called.length, 2, 'cap of 2 calls per day');
    assert.strictEqual(logs.filter(l => /daily call cap/.test(l)).length, 1, 'cap message logged once, not every tick');
  } finally { global.fetch = realFetch; console.log = realLog; }
});
