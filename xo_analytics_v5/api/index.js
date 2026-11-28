
const { createClient } = require('@supabase/supabase-js');
const fs = require('node:fs');
const path = require('node:path');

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

      // LIST APPROVED MEMBERS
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

      // CREATE MEMBER WITHOUT EMAIL INVITATION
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
            email: email,
            password: password,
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

    // ESPN GAME LOG CONNECTION TEST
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
        const r = await fetch(
          'https://site.web.api.espn.com/apis/common/v3/sports/basketball/nba/athletes/3945274/gamelog',
          {
            headers: {
              Accept: 'application/json'
            },
            signal: AbortSignal.timeout(8000)
          }
        );

        if (!r.ok) {
          return res.status(502).json({
            error: 'ESPN returned ' + r.status
          });
        }

        const data = await r.json();

        return res.json({
          connected: true,
          source: 'ESPN',
          data
        });

      } catch {
        return res.status(502).json({
          error: 'ESPN connection failed'
        });
      }
    }

    // NBA DATA API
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
          }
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
