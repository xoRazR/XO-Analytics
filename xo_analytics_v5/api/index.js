
const { createClient } = require('@supabase/supabase-js');
const fs = require('node:fs');
const path = require('node:path');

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

function numberOrNull(value) {
  if (value === null || value === undefined ||
      String(value).trim() === '') {
    return null;
  }

  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function normalizeName(value) {
  return String(value || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
}

function parseGameLogs(data) {
  const labels = (data.labels || []).map(
    v => String(v).trim().toUpperCase()
  );

  const required = ['MIN', 'PTS', 'REB', 'AST'];

  if (!required.every(k => labels.includes(k))) {
    throw new Error('ESPN statistics format not recognized');
  }

  const rows = [];
  const seen = new Set();

  for (const season of data.seasonTypes || []) {
    if (!/regular season/i.test(season.name || '')) {
      continue;
    }

    for (const category of season.categories || []) {
      for (const event of category.events || []) {
        const id = String(event.eventId || '');

        if (!id || seen.has(id)) continue;
        if (!Array.isArray(event.stats)) continue;

        const info = data.events?.[id];

        if (!info) continue;

        const date = info.gameDate || info.date;

        if (!date || !Number.isFinite(Date.parse(date))) {
          continue;
        }

        if (Date.parse(date) > Date.now()) continue;

        const stat = key =>
          event.stats[labels.indexOf(key)];

        const pts = numberOrNull(stat('PTS'));
        const reb = numberOrNull(stat('REB'));
        const ast = numberOrNull(stat('AST'));
        const min = numberOrNull(stat('MIN'));

        if ([pts, reb, ast, min].some(v => v === null)) {
          continue;
        }

        if (min <= 0) continue;

        const three = String(stat('3PT') || '');
        const made = three.match(/^(\d+)-(\d+)$/);

        seen.add(id);

        rows.push({
          id,
          date,
          opponent:
            info.opponent?.abbreviation ||
            info.opponent?.displayName ||
            info.opponent?.name ||
            'Unknown',
          opponentId: info.opponent?.id || null,
          result: info.gameResult || null,
          pts,
          reb,
          ast,
          min,
          threes: made ? Number(made[1]) : null,
          stl: numberOrNull(stat('STL')),
          blk: numberOrNull(stat('BLK')),
          pra: pts + reb + ast,
          pr: pts + reb,
          pa: pts + ast,
          ra: reb + ast
        });
      }
    }
  }

  return rows.sort(
    (a, b) => Date.parse(b.date) - Date.parse(a.date)
  );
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
          'https://site.web.api.espn.com/apis/common/v3/sports/basketball/nba/athletes/3945274/gamelog'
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
        // Find the matching ESPN player.
        const search = await espnFetch(
          'https://site.web.api.espn.com/apis/common/v3/search?' +
          new URLSearchParams({
            query: name,
            limit: '20',
            type: 'player',
            sport: 'basketball',
            league: 'nba'
          })
        );

        const candidates = [];

        for (const group of search.results || []) {
          for (const item of group.contents || []) {
            const displayName =
              item.displayName || item.name || '';

            const id = String(item.id || '');

            if (
              /^\d+$/.test(id) &&
              normalizeName(displayName) ===
              normalizeName(name)
            ) {
              candidates.push({
                id,
                name: displayName
              });
            }
          }
        }

        const unique = [
          ...new Map(
            candidates.map(p => [p.id, p])
          ).values()
        ];

        if (unique.length !== 1) {
          return res.status(404).json({
            error: 'Unique ESPN player match unavailable'
          });
        }

        const player = unique[0];

        // Verify the ESPN athlete identity.
        const profile = await espnFetch(
          'https://site.web.api.espn.com/apis/common/v3/sports/basketball/nba/athletes/' +
          player.id
        );

        const athlete = profile.athlete;

        if (
          !athlete ||
          normalizeName(
            athlete.displayName || athlete.fullName
          ) !== normalizeName(name)
        ) {
          return res.status(404).json({
            error: 'ESPN player identity could not be verified'
          });
        }

        const data = await espnFetch(
          'https://site.web.api.espn.com/apis/common/v3/sports/basketball/nba/athletes/' +
          player.id + '/gamelog'
        );

        const games = parseGameLogs(data);

        if (!games.length) {
          return res.status(404).json({
            error: 'No usable regular season game logs found'
          });
        }

        return res.json({
          source: 'ESPN',
          player: {
            id: player.id,
            name: player.name
          },
          updatedAt: new Date().toISOString(),
          gameCount: games.length,
          games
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
