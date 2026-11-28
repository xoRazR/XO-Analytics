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

    if (route === 'config') {
      return res.json({
        url: SUPABASE_URL,
        key: SUPABASE_PUBLISHABLE_KEY
      });
    }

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
      user.email?.toLowerCase() ===
      OWNER_EMAIL.trim().toLowerCase();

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
        path.join(process.cwd(), 'xo_analytics_v5', 'dashboard.html')
      ];

      const dashboardPath = locations.find(
        location => fs.existsSync(location)
      );

      if (!dashboardPath) {
        console.error('Dashboard file missing:', locations);

        return res.status(500).json({
          error: 'Dashboard file not found in deployment.'
        });
      }

      const html = fs.readFileSync(dashboardPath, 'utf8');

      return res.json({ html, owner });
    }

    // OWNER MEMBERSHIP CONTROLS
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
            .filter(u => u.app_metadata?.xo_member === true)
            .map(u => ({
              id: u.id,
              email: u.email
            }))
        });
      }

      // INVITE MEMBER
      if (req.method === 'POST') {
        const email = String(req.body?.email || '')
          .trim()
          .toLowerCase();

        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
          return res.status(400).json({
            error: 'Invalid email'
          });
        }

        const { data, error } =
          await admin.auth.admin.inviteUserByEmail(email);

        if (error) {
          return res.status(400).json({
            error: error.message
          });
        }

        const result =
          await admin.auth.admin.updateUserById(
            data.user.id,
            {
              app_metadata: { xo_member: true }
            }
          );

        if (result.error) {
          return res.status(502).json({
            error: 'Invitation sent but membership grant failed; check Supabase.'
          });
        }

        return res.json({ ok: true });
      }

      // REMOVE MEMBER ACCESS
      if (req.method === 'DELETE') {
        const id = String(req.body?.id || '');

        const { data, error } =
          await admin.auth.admin.getUserById(id);

        if (
          error ||
          !data.user ||
          data.user.email?.toLowerCase() ===
            OWNER_EMAIL.trim().toLowerCase()
        ) {
          return res.status(400).json({
            error: 'Cannot remove account'
          });
        }

        const result =
          await admin.auth.admin.updateUserById(id, {
            app_metadata: { xo_member: false }
          });

        if (result.error) {
          return res.status(502).json({
            error: result.error.message
          });
        }

        return res.json({ ok: true });
      }

      return res.status(405).json({
        error: 'Method not allowed'
      });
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
        'https://api.balldontlie.io/v1/' + route + '?' + p,
        {
          headers: {
            Authorization: NBA_API_KEY
          }
        }
      );

      if (!r.ok) {
        return res.status(r.status).json({
          error: 'NBA API returned ' + r.status +
            '; retry later if rate limited.'
        });
      }

      return res.status(r.status).json(await r.json());

    } catch {
      return res.status(502).json({
        error: 'NBA data unavailable'
      });
    }

  } catch (error) {
    console.error('XO Analytics server error:', error.message);

    return res.status(500).json({
      error: 'XO Analytics server error. Check Vercel logs.'
    });
  }
};
