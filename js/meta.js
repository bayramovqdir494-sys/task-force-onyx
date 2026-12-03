// meta.js - the reasons to come back: a 7-day daily reward, three daily missions and the rank
// ladder (XP). Everything is stored through save.js; days follow the player's own midnight.
//
// meta.track(event, data) is called by game.js:
//   'kill' {headshot, cls, grenade, explosive} · 'barrel' {} · 'objective' {kind} ·
//   'match' {won, mode, quick, newStars, deaths, difficulty}

import { TUNING } from './config.js';
import { events, dayKey, dayDiff, seededRandom, hashString, msUntilMidnight } from './util.js';
import { save } from './save.js';
import { WEAPONS } from './weapons.js';

/** Coins for day 1..7 of a streak (then it repeats from day 1 at the day-7 amount for longer streaks). */
export const DAILY_REWARDS = [50, 75, 100, 150, 200, 300, 500];

export const RANKS = ['Recruit', 'Private', 'Private First Class', 'Specialist', 'Corporal', 'Sergeant', 'Staff Sergeant',
  'Sergeant First Class', 'Master Sergeant', 'Warrant Officer', 'Lieutenant', 'Captain', 'Major', 'Colonel'];

/*
 * Mission templates. event: what game.js reports. test(data): counts this event. amount(data): how much (default 1).
 * needsClass: only offered when the player owns a weapon of that class.
 */
export const MISSIONS = [
  { id: 'kills', text: 'Eliminate {n} hostiles', event: 'kill', targets: [15, 25, 40], rewards: [60, 90, 140] },
  { id: 'headshots', text: 'Land {n} headshot kills', event: 'kill', test: (d) => d.headshot, targets: [5, 10, 15], rewards: [70, 110, 160] },
  { id: 'wins', text: 'Win {n} operations', event: 'match', test: (d) => d.won, targets: [2, 3, 5], rewards: [80, 120, 200] },
  { id: 'stars', text: 'Earn {n} new campaign stars', event: 'match', amount: (d) => d.newStars || 0, targets: [2, 4], rewards: [90, 150], campaignLeft: true },
  { id: 'objectives', text: 'Complete {n} objectives (plant, defuse, capture)', event: 'objective', targets: [2, 4], rewards: [80, 140] },
  { id: 'smg', text: 'Get {n} kills with an SMG', event: 'kill', test: (d) => d.cls === 'smg', targets: [8, 12], rewards: [70, 100], needsClass: 'smg' },
  { id: 'shotgun', text: 'Get {n} kills with a shotgun', event: 'kill', test: (d) => d.cls === 'shotgun', targets: [6, 10], rewards: [70, 100], needsClass: 'shotgun' },
  { id: 'sniper', text: 'Get {n} kills with a sniper rifle', event: 'kill', test: (d) => d.cls === 'sniper', targets: [4, 8], rewards: [80, 120], needsClass: 'sniper' },
  { id: 'pistol', text: 'Get {n} kills with a pistol', event: 'kill', test: (d) => d.cls === 'pistol', targets: [5, 8], rewards: [70, 100] },
  { id: 'grenade', text: 'Get {n} grenade kills', event: 'kill', test: (d) => d.grenade, targets: [2, 4], rewards: [80, 140] },
  { id: 'barrels', text: 'Blow up {n} explosive barrels', event: 'barrel', targets: [2, 4], rewards: [50, 80] },
  { id: 'flawless', text: 'Win an operation without going down', event: 'match', test: (d) => d.won && d.deaths === 0, targets: [1], rewards: [100] },
  { id: 'quick', text: 'Play {n} Quick Play matches', event: 'match', test: (d) => d.quick, targets: [2, 3], rewards: [60, 90], needsQuick: true },
];
const MISSIONS_PER_DAY = 3;

/** Rank from total XP: level 1 needs 0; each next level needs perLevel x growth^(level-1) more. */
export function rankFor(xp) {
  let level = 1, need = TUNING.xp.perLevel, into = Math.max(0, Math.floor(xp || 0));
  while (into >= need && level < 99) { into -= need; level++; need = Math.round(need * TUNING.xp.growth); }
  const name = level <= RANKS.length ? RANKS[level - 1] : `Commander ${level - RANKS.length}`;
  return { level, name, xp: Math.floor(xp || 0), into, need, progress: into / need };
}

/** The day's missions (pure: same day + same profile -> same list). */
export function rollMissions(day, seed, ownedClasses = new Set(), quickOpen = true, campaignLeft = true) {
  const rnd = seededRandom(hashString(`${day}|${seed}`));
  const pool = MISSIONS.filter((m) => (!m.needsClass || ownedClasses.has(m.needsClass)) && (!m.needsQuick || quickOpen) &&
    (!m.campaignLeft || campaignLeft));
  const list = [];
  while (list.length < MISSIONS_PER_DAY && pool.length) {
    const m = pool.splice(Math.floor(rnd() * pool.length), 1)[0];
    const k = Math.floor(rnd() * m.targets.length);
    list.push({ id: m.id, target: m.targets[k], reward: m.rewards[k], progress: 0, claimed: false });
  }
  return list;
}

export const meta = {
  // ------------------------------------------------------------------ daily reward
  /** {canClaim, streak (current), nextDay (1..7), reward, rewards, msToReset, claimedToday} */
  dailyStatus(now = new Date()) {
    const d = save.data.daily, today = dayKey(now);
    const claimedToday = d.last === today;
    const gap = d.last ? dayDiff(d.last, today) : Infinity;
    const alive = claimedToday || gap === 1;                  // missing a day resets the streak
    const streak = alive ? d.streak : 0;
    const nextStreak = claimedToday ? streak : streak + 1;
    const idx = (Math.max(1, nextStreak) - 1) % DAILY_REWARDS.length;
    return { canClaim: !claimedToday, claimedToday, streak, nextDay: idx + 1, reward: DAILY_REWARDS[idx], rewards: DAILY_REWARDS,
      msToReset: msUntilMidnight(now) };
  },
  /** Claim today's coins. Returns {ok, coins, streak}. */
  claimDaily(now = new Date()) {
    const st = this.dailyStatus(now);
    if (!st.canClaim) return { ok: false, coins: 0, streak: st.streak };
    const d = save.data.daily;
    d.streak = st.streak + 1;
    d.last = dayKey(now);
    save.addCoins(st.reward);
    save.commit();
    events.emit('daily:claimed', { coins: st.reward, streak: d.streak });
    return { ok: true, coins: st.reward, streak: d.streak };
  },

  // ------------------------------------------------------------------ missions
  /** Today's missions (rolled on the first call each day): [{id, text, target, progress, reward, claimed, done}] */
  missions(now = new Date()) {
    const M = save.data.missions, today = dayKey(now);
    if (M.day !== today || !Array.isArray(M.list) || !M.list.length) {
      const owned = new Set(save.data.owned.weapons.map((w) => WEAPONS[w] && WEAPONS[w].cls).filter(Boolean));
      const cleared = Object.values(save.data.levels).filter((l) => l.wins > 0).length;
      M.day = today;
      M.list = rollMissions(today, save.data.created || 0, owned, cleared >= 1, cleared < 12);
      save.commit();
    }
    return M.list.map((m, i) => {
      const t = MISSIONS.find((x) => x.id === m.id) || { text: m.id };
      return { ...m, index: i, text: t.text.replace('{n}', m.target), done: m.progress >= m.target };
    });
  },
  /** Report something that happened (see the header). */
  track(event, data = {}, now = new Date()) {
    const list = this.missions(now);
    let changed = false;
    list.forEach((m, i) => {
      const t = MISSIONS.find((x) => x.id === m.id);
      if (!t || t.event !== event || m.claimed || m.done) return;
      if (t.test && !t.test(data)) return;
      const add = t.amount ? t.amount(data) : 1;
      if (!(add > 0)) return;
      const rec = save.data.missions.list[i];
      rec.progress = Math.min(rec.target, rec.progress + add);
      changed = true;
      events.emit('mission:progress', { id: rec.id, progress: rec.progress, target: rec.target, done: rec.progress >= rec.target });
    });
    if (changed) save.commit();
    return changed;
  },
  /** Collect a finished mission's coins. Returns {ok, coins}. */
  claimMission(i, now = new Date()) {
    this.missions(now);
    const m = save.data.missions.list[i];
    if (!m || m.claimed || m.progress < m.target) return { ok: false, coins: 0 };
    m.claimed = true;
    save.addCoins(m.reward);
    save.commit();
    events.emit('mission:claimed', { id: m.id, coins: m.reward });
    return { ok: true, coins: m.reward };
  },
  /** Something to collect (menu dots). */
  pending(now = new Date()) {
    return { daily: this.dailyStatus(now).canClaim, missions: this.missions(now).some((m) => m.done && !m.claimed) };
  },

  // ------------------------------------------------------------------ rank
  rank() { return rankFor(save.data.xp); },
};
