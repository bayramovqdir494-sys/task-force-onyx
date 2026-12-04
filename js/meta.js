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

/*
 * Achievements (all offline). value(save data) -> progress number; goal: what unlocks it; coins on unlock.
 * meta.checkAchievements() runs after every operation and whenever stats change in bulk.
 */
const st = (k) => (d) => d.stats[k] || 0;
const cleared = (d) => Object.values(d.levels).filter((l) => l.wins > 0).length;
const stars = (d) => Object.values(d.levels).reduce((a, l) => a + (l.stars || 0), 0);
const masteryTop = (d) => Object.values(d.mastery || {}).reduce((a, m) => Math.max(a, m.k || 0), 0);
export const ACHIEVEMENTS = [
  { id: 'first_blood', name: 'First Contact', desc: 'Eliminate your first hostile', value: st('kills'), goal: 1, coins: 50 },
  { id: 'kills_100', name: 'Centurion', desc: 'Eliminate 100 hostiles', value: st('kills'), goal: 100, coins: 200 },
  { id: 'kills_500', name: 'Task Force Veteran', desc: 'Eliminate 500 hostiles', value: st('kills'), goal: 500, coins: 600 },
  { id: 'heads_50', name: 'Marksman', desc: 'Land 50 headshot kills', value: st('headshots'), goal: 50, coins: 250 },
  { id: 'heads_250', name: 'Surgeon', desc: 'Land 250 headshot kills', value: st('headshots'), goal: 250, coins: 700 },
  { id: 'nades_10', name: 'Fire in the Hole', desc: 'Get 10 grenade kills', value: st('grenadeKills'), goal: 10, coins: 200 },
  { id: 'blinds_10', name: 'Lights Out', desc: 'Blind 10 hostiles with flashbangs', value: st('blinds'), goal: 10, coins: 200 },
  { id: 'gl_10', name: 'Heavy Ordnance', desc: 'Get 10 launcher kills', value: st('launcherKills'), goal: 10, coins: 250 },
  { id: 'intel_5', name: 'Intelligence Officer', desc: 'Recover 5 intel cases', value: st('intel'), goal: 5, coins: 250 },
  { id: 'flawless_5', name: 'Untouchable', desc: 'Win 5 operations without going down', value: st('flawless'), goal: 5, coins: 300 },
  { id: 'camp_6', name: 'Halfway There', desc: 'Clear 6 campaign operations', value: cleared, goal: 6, coins: 300 },
  { id: 'camp_12', name: 'Last Light', desc: 'Clear the whole campaign', value: cleared, goal: 12, coins: 800 },
  { id: 'stars_18', name: 'Decorated', desc: 'Earn 18 campaign stars', value: stars, goal: 18, coins: 400 },
  { id: 'stars_36', name: 'Perfect Record', desc: 'Earn all 36 campaign stars', value: stars, goal: 36, coins: 1500 },
  { id: 'hold_5', name: 'Dug In', desc: 'Survive 5 Hold Out waves', value: st('holdoutWave'), goal: 5, coins: 200 },
  { id: 'hold_10', name: 'Iron Wall', desc: 'Survive 10 Hold Out waves', value: st('holdoutWave'), goal: 10, coins: 500 },
  { id: 'hold_15', name: 'The Last Stand', desc: 'Survive 15 Hold Out waves', value: st('holdoutWave'), goal: 15, coins: 1000 },
  { id: 'daily_1', name: 'Daily Grind', desc: 'Win a daily challenge', value: st('challenges'), goal: 1, coins: 150 },
  { id: 'daily_7', name: 'On Call', desc: 'Win 7 daily challenges', value: st('challenges'), goal: 7, coins: 600 },
  { id: 'boss_1', name: 'Giant Killer', desc: 'Defeat an act boss', value: st('bossKills'), goal: 1, coins: 250 },
  { id: 'boss_4', name: 'Cell Broken', desc: 'Defeat all four act bosses', value: (d) => Object.keys(d.bosses || {}).length, goal: 4, coins: 1000 },
  { id: 'exfil_3', name: 'Wheels Up', desc: 'Make 3 timed extractions', value: st('extractions'), goal: 3, coins: 300 },
  { id: 'mastery', name: 'Weapon Master', desc: 'Get 150 kills with one weapon', value: masteryTop, goal: 150, coins: 400 },
];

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

  // ------------------------------------------------------------------ achievements
  /** [{id, name, desc, goal, value, done, coins}] */
  achievements() {
    const d = save.data;
    return ACHIEVEMENTS.map((a) => ({ id: a.id, name: a.name, desc: a.desc, goal: a.goal, coins: a.coins,
      value: Math.min(a.goal, a.value(d)), done: !!d.ach[a.id] }));
  },
  /** Unlock what is earned (coins paid at once). Returns the newly unlocked list. */
  checkAchievements(now = new Date()) {
    const d = save.data, out = [];
    for (const a of ACHIEVEMENTS) {
      if (d.ach[a.id] || a.value(d) < a.goal) continue;
      d.ach[a.id] = dayKey(now);
      save.addCoins(a.coins);
      out.push(a);
      events.emit('achievement', { id: a.id, name: a.name, coins: a.coins });
    }
    if (out.length) save.commit();
    return out;
  },

  // ------------------------------------------------------------------ daily challenge
  /** {day, done, msToReset} for today's challenge op. */
  challengeStatus(now = new Date()) {
    const c = save.data.challenge, day = dayKey(now);
    return { day, done: c.day === day && !!c.done, msToReset: msUntilMidnight(now) };
  },
  /** Record a challenge win (once per day). Returns coins paid. */
  completeChallenge(day, reward) {
    const c = save.data.challenge;
    if (c.day === day && c.done) return 0;
    c.day = day; c.done = true;
    save.stat('challenges', 1);
    save.addCoins(reward);
    return reward;
  },

  // ------------------------------------------------------------------ rank
  rank() { return rankFor(save.data.xp); },
};
