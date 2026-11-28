
const { createClient } = require('@supabase/supabase-js');
const fs = require('node:fs');
const path = require('node:path');

const ESPN_SITE =
  'https://site.api.espn.com/apis/site/v2/sports/basketball/nba';

const ESPN_WEB =
  'https://site.web.api.espn.com/apis/common/v3/sports/basketball/nba';

let rosterCache = null;
let rosterCacheTime = 0;
let rosterPromise = null;

async function espnFetch(url) {
  const r = await fetch(url, {
    headers: { Accept: 'application/json' },
    signal: AbortSignal.timeout(8000)
  });

  if (!r.ok) {
    throw new Error('ESPN returned ' + r.status);
  }

  return r.json();
}

function normalizeName(value) {
  return String(value || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
}

function numberOrNull(value) {
  if (
    value === null ||
    value === undefined ||
    String(value).trim() === ''
  ) {
    return null;
  }

  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function parseMinutes(value) {
  const text = String(value ?? '').trim();
  const match = text.match(/^(\d+):([0-5]\d)$/);

  if (match) {
    return Number(match[1]) +
      Number(match[2]) / 60;
  }

  return numberOrNull(value);
}

// ESPN ROSTER LOOKUP
async function loadRosters() {
  if (
    rosterCache &&
    Date.now() - rosterCacheTime < 3600000
  ) {
    return rosterCache;
  }

  if (rosterPromise) return rosterPromise;

  rosterPromise = (async () => {
    const data = await espnFetch(
      ESPN_SITE + '/teams?limit=100'
    );

    const teams = (
      data.sports?.[0]?.leagues?.[0]?.teams || []
    ).map(item => item.team).filter(Boolean);

    if (teams.length < 30) {
      throw new Error('ESPN team list incomplete');
    }

    const players = [];

    function collect(items, team) {
      for (const item of items || []) {
        if (Array.isArray(item.items)) {
          collect(item.items, team);
          continue;
        }

        const athlete = item.athlete || item;
        const id = String(athlete.id || '');

        const name =
          athlete.fullName ||
          athlete.displayName ||
          '';

        if (/^\d+$/.test(id) && name) {
          players.push({
            id,
            name,
            team: team.abbreviation || ''
          });
        }
      }
    }

    const results = await Promise.allSettled(
      teams.map(async team => {
        const roster = await espnFetch(
          ESPN_SITE +
          '/teams/' +
          encodeURIComponent(team.id) +
          '/roster'
        );

        if (!Array.isArray(roster.athletes)) {
          throw new Error('Roster format unavailable');
        }

        collect(roster.athletes, team);
      })
    );

    if (results.some(r => r.status === 'rejected')) {
      throw new Error(
        'ESPN roster download incomplete. Try again.'
      );
    }

    if (players.length < 300) {
      throw new Error('ESPN player roster incomplete');
    }

    rosterCache = [
      ...new Map(
        players.map(p => [p.id, p])
      ).values()
    ];

    rosterCacheTime = Date.now();

    return rosterCache;
  })();

  try {
    return await rosterPromise;
  } finally {
    rosterPromise = null;
  }
}

async function findPlayer(name) {
  const players = await loadRosters();

  const matches = players.filter(
    p => normalizeName(p.name) === normalizeName(name)
  );

  if (matches.length !== 1) {
    throw new Error(
      'Unique ESPN roster match unavailable for ' + name
    );
  }

  return matches[0];
}

// IMPROVED ESPN GAME LOG PARSER
function parseGameLogs(data) {
  const labels = (data.labels || []).map(
    v => String(v).trim().toUpperCase()
  );

  const required = ['MIN', 'PTS', 'REB', 'AST'];

  if (!required.every(k => labels.includes(k))) {
    throw new Error(
      'ESPN labels not recognized: ' +
      labels.join(', ')
    );
  }

  const rows = [];
  const seen = new Set();
  const eventMap = new Map();
  const records = [];

  const diagnostic = {
    regularSeasons: 0,
    recordsFound: 0,
    missingEvent: 0,
    invalidDate: 0,
    missingStats: 0,
    zeroMinutes: 0,
    futureGames: 0,
    duplicates: 0
  };

  // Support both event dictionaries and event arrays.
  if (Array.isArray(data.events)) {
    for (const event of data.events) {
      const id = String(
        event.id || event.eventId || ''
      );

      if (id) eventMap.set(id, event);
    }
  } else {
    for (const [id, event] of Object.entries(
      data.events || {}
    )) {
      eventMap.set(String(id), event);
    }
  }

  // Locate nested records containing statistics.
  function collectRecords(node) {
    if (!node || typeof node !== 'object') {
      return;
    }

    if (Array.isArray(node)) {
      for (const item of node) {
        collectRecords(item);
      }
      return;
    }

    if (
      (node.eventId || node.id) &&
      Array.isArray(node.stats)
    ) {
      records.push(node);
    }

    for (const [key, value] of Object.entries(node)) {
      if (key === 'stats') continue;

      if (value && typeof value === 'object') {
        collectRecords(value);
      }
    }
  }

  // Regular season only.
  for (const season of data.seasonTypes || []) {
    if (!/regular season/i.test(season.name || '')) {
      continue;
    }

    diagnostic.regularSeasons++;
    collectRecords(season.categories || season);
  }

  diagnostic.recordsFound = records.length;

  for (const record of records) {
    const id = String(
      record.eventId || record.id || ''
    );

    if (!id) continue;

    if (seen.has(id)) {
      diagnostic.duplicates++;
      continue;
    }

    const info = eventMap.get(id);

    if (!info) {
      diagnostic.missingEvent++;
      continue;
    }

    // ESPN may use several date field names.
    const rawDate =
      info.gameDate ||
      info.date ||
      info.startDate ||
      info.eventDate ||
      record.gameDate ||
      record.date;

    const timestamp = Date.parse(rawDate);

    if (!Number.isFinite(timestamp)) {
      diagnostic.invalidDate++;
      continue;
    }

    if (timestamp > Date.now()) {
      diagnostic.futureGames++;
      continue;
    }

    const stat = key => {
      const index = labels.indexOf(key);

      return index >= 0
        ? record.stats[index]
        : null;
    };

    const pts = numberOrNull(stat('PTS'));
    const reb = numberOrNull(stat('REB'));
    const ast = numberOrNull(stat('AST'));
    const min = parseMinutes(stat('MIN'));

    if (
      [pts, reb, ast, min].some(v => v === null)
    ) {
      diagnostic.missingStats++;
      continue;
    }

    if (min <= 0) {
      diagnostic.zeroMinutes++;
      continue;
    }

    const three = String(stat('3PT') || '').trim();
    const made = three.match(/^(\d+)-(\d+)$/);

    const threes = made
      ? Number(made[1])
      : numberOrNull(stat('3PM'));

    const opponent = info.opponent || {};

    seen.add(id);

    rows.push({
      id,
      date: new Date(timestamp).toISOString(),
      opponent:
        opponent.abbreviation ||
        opponent.team?.abbreviation ||
        opponent.displayName ||
        opponent.name ||
        'Unknown',
      opponentId:
        opponent.id ||
        opponent.team?.id ||
        null,
      result: info.gameResult || null,
      pts,
      reb,
      ast,
      min,
      threes,
      stl: numberOrNull(stat('STL')),
      blk: numberOrNull(stat('BLK')),
      pra: pts + reb + ast,
      pr: pts + reb,
      pa: pts + ast,
      ra: reb + ast
    });
  }

  rows.sort(
    (a, b) => Date.parse(b.date) - Date.parse(a.date)
  );

  diagnostic.eventCount = eventMap.size;
  diagnostic.usableGames = rows.length;

  return {
    games: rows,
    diagnostic
  };
}

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');

  try {
    const {
      SUPABASE_URL,
      SUPABASE_PUBLISHABLE_KEY,
      SUPABASE_SECRET_KEY,
      NBA_API_KEY,
      OWNER_EMAIL
    } = process.env;

    if (
      !SUPABASE_URL ||
      !SUPABASE_PUBLISHABLE_KEY ||
      !SUPABASE_SECRET_KEY ||
      !OWNER_EMAIL
    ) {
      return res.status(503).json({
        error: 'Configure environment variables in Vercel.'
      });
    }

    const auth = createClient(
      SUPABASE_URL,
      SUPABASE_PUBLISHABLE_KEY,
      { auth: { persistSession: false } }
    );

    const admin = createClient(
      SUPABASE_URL,
      SUPABASE_SECRET_KEY,
      { auth: { persistSession: false } }
    );

    const route = req.query.route;
    const ownerEmail = OWNER_EMAIL.trim().toLowerCase();

    // PUBLIC CONFIGURATION
    if (route === 'config') {
      return res.json({
        url: SUPABASE_URL,
        key: SUPABASE_PUBLISHABLE_KEY
      });
    }

    // AUTHENTICATION
    const token = (req.headers.authorization || '')
      .replace(/^Bearer /i, '');

    if (!token) {
      return res.status(401).json({
        error: 'Sign in required'
      });
    }

    const { data: { user }, error } =
      await auth.auth.getUser(token);

    if (
      error ||
      !user ||
      (user.banned_until &&
        new Date(user.banned_until) > new Date())
    ) {
      return res.status(401).json({
        error: 'Access denied'
      });
    }

    const owner =
      user.email?.toLowerCase() === ownerEmail &&
      Boolean(user.email_confirmed_at);

    if (!owner && user.app_metadata?.xo_member !== true) {
      return res.status(403).json({
        error: 'Membership required'
      });
    }

    // PRIVATE DASHBOARD
    if (route === 'dashboard') {
      const locations = [
        path.join(__dirname, '..', 'dashboard.html'),
        path.join(process.cwd(), 'dashboard.html'),
        path.join(
          process.cwd(),
          'xo_analytics_v5',
          'dashboard.html'
        )
      ];

      const dashboardPath = locations.find(
        location => fs.existsSync(location)
      );

      if (!dashboardPath) {
        return res.status(500).json({
          error: 'Dashboard file not found.'
        });
      }

      const html = fs.readFileSync(
        dashboardPath,
        'utf8'
      );

      return res.json({ html, owner });
    }

    // OWNER MEMBER MANAGEMENT
    if (route === 'members') {
      if (!owner) {
        return res.status(403).json({
          error: 'Owner only'
        });
      }

      // LIST MEMBERS
      if (req.method === 'GET') {
        const { data, error } =
          await admin.auth.admin.listUsers({
            page: 1,
            perPage: 1000
          });

        if (error) {
          return res.status(502).json({
            error: error.message
          });
        }

        return res.json({
          users: data.users
            .filter(u =>
              u.app_metadata?.xo_member === true
            )
            .map(u => ({
              id: u.id,
              email: u.email
            }))
        });
      }

      // CREATE MEMBER
      if (req.method === 'POST') {
        const email = String(req.body?.email || '')
          .trim()
          .toLowerCase();

        const password = String(
          req.body?.password || ''
        );

        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
          return res.status(400).json({
            error: 'Enter a valid email address.'
          });
        }

        if (email === ownerEmail) {
          return res.status(400).json({
            error: 'This is your owner account.'
          });
        }

        if (password.length < 12) {
          return res.status(400).json({
            error: 'Password must contain at least 12 characters.'
          });
        }

        const { data, error } =
          await admin.auth.admin.createUser({
            email,
            password,
            email_confirm: true,
            app_metadata: {
              xo_member: true
            }
          });

        if (error) {
          return res.status(400).json({
            error: error.message
          });
        }

        return res.json({
          ok: true,
          message: 'Member created successfully.',
          user: {
            id: data.user.id,
            email: data.user.email
          }
        });
      }

      // REMOVE MEMBER ACCESS
      if (req.method === 'DELETE') {
        const id = String(req.body?.id || '');

        const { data, error } =
          await admin.auth.admin.getUserById(id);

        if (
          error ||
          !data?.user ||
          data.user.email?.toLowerCase() === ownerEmail
        ) {
          return res.status(400).json({
            error: 'Cannot remove account.'
          });
        }

        const result =
          await admin.auth.admin.updateUserById(id, {
            app_metadata: {
              xo_member: false
            }
          });

        if (result.error) {
          return res.status(502).json({
            error: result.error.message
          });
        }

        return res.json({
          ok: true,
          message: 'Member access removed.'
        });
      }

      return res.status(405).json({
        error: 'Method not allowed'
      });
    }

    // ESPN CONNECTION TEST
    if (
      route === 'games' &&
      req.query.espn_test === '1'
    ) {
      if (!owner) {
        return res.status(403).json({
          error: 'Owner only'
        });
      }

      if (req.method !== 'GET') {
        return res.status(405).json({
          error: 'Method not allowed'
        });
      }

      try {
        const data = await espnFetch(
          ESPN_WEB + '/athletes/3945274/gamelog'
        );

        return res.json({
          connected: true,
          source: 'ESPN',
          data
        });

      } catch (e) {
        return res.status(502).json({
          error: e.message
        });
      }
    }

    // ESPN PLAYER GAME LOGS
    if (
      route === 'games' &&
      req.query.mode === 'player_logs'
    ) {
      if (req.method !== 'GET') {
        return res.status(405).json({
          error: 'Method not allowed'
        });
      }

      const name = String(req.query.player || '')
        .trim()
        .slice(0, 100);

      if (name.length < 3) {
        return res.status(400).json({
          error: 'Player name required'
        });
      }

      try {
        const player = await findPlayer(name);

        const data = await espnFetch(
          ESPN_WEB +
          '/athletes/' +
          player.id +
          '/gamelog'
        );

        const { games, diagnostic } =
          parseGameLogs(data);

        if (!games.length) {
          console.error(
            'ESPN parsing diagnostic:',
            JSON.stringify(diagnostic)
          );

          return res.status(404).json({
            error:
              'Player matched: ' + player.name +
              '. Records: ' + diagnostic.recordsFound +
              ', events: ' + diagnostic.eventCount +
              ', missing events: ' + diagnostic.missingEvent +
              ', invalid dates: ' + diagnostic.invalidDate +
              ', missing stats: ' + diagnostic.missingStats +
              ', zero minutes: ' + diagnostic.zeroMinutes +
              ', future games: ' + diagnostic.futureGames +
              ', regular seasons: ' + diagnostic.regularSeasons,
            diagnostic
          });
        }

        return res.json({
          source: 'ESPN',
          player: {
            id: player.id,
            name: player.name,
            team: player.team
          },
          updatedAt: new Date().toISOString(),
          gameCount: games.length,
          games,
          diagnostic
        });

      } catch (e) {
        return res.status(502).json({
          error: e.message || 'ESPN statistics unavailable'
        });
      }
    }

    // BALLDONTLIE NBA DATA
    if (
      req.method !== 'GET' ||
      !['players', 'games'].includes(route)
    ) {
      return res.status(404).json({
        error: 'Route not found'
      });
    }

    if (!NBA_API_KEY) {
      return res.status(503).json({
        error: 'NBA API key missing'
      });
    }

    const p = new URLSearchParams({
      per_page: route === 'players' ? '25' : '100'
    });

    const allowedParams =
      route === 'players'
        ? ['search']
        : ['start_date', 'end_date'];

    for (const k of allowedParams) {
      if (req.query[k]) {
        p.set(k, String(req.query[k]).slice(0, 100));
      }
    }

    try {
      const r = await fetch(
        'https://api.balldontlie.io/v1/' +
        route + '?' + p,
        {
          headers: {
            Authorization: NBA_API_KEY
          },
          signal: AbortSignal.timeout(8000)
        }
      );

      if (!r.ok) {
        return res.status(r.status).json({
          error: 'NBA API returned ' + r.status
        });
      }

      return res.status(r.status).json(
        await r.json()
      );

    } catch {
      return res.status(502).json({
        error: 'NBA data unavailable'
      });
    }

  } catch (error) {
    console.error(
      'XO Analytics server error:',
      error.message
    );

    return res.status(500).json({
      error: 'XO Analytics server error. Check Vercel logs.'
    });
  }
};
