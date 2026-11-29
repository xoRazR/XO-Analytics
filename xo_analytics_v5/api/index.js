// XO NFL DEFENSE BUILD 4 - league rankings
const { createClient } = require('@supabase/supabase-js');
const fs = require('node:fs');
const path = require('node:path');

const ESPN_SITE =
  'https://site.api.espn.com/apis/site/v2/sports/basketball/nba';

const ESPN_WEB =
  'https://site.web.api.espn.com/apis/common/v3/sports/basketball/nba';

let rosterCache;
let rosterTime = 0;
let rosterPromise;

const historyCache = new Map();
const defenseCache = new Map();
const defensePending = new Map();

const TEAM_ALIASES = {
  SA: 'SAS',
  GS: 'GSW',
  NY: 'NYK',
  NO: 'NOP',
  UTAH: 'UTA',
  WSH: 'WAS',
  PHO: 'PHX',
  BRK: 'BKN',
  NJ: 'BKN'
};

function normalizeTeam(value) {
  const team = String(value || '').trim().toUpperCase();
  return TEAM_ALIASES[team] || team;
}

// G / F / C POSITION CLASSIFICATION

function normalizePositions(value) {
  const raw = String(value || '')
    .trim()
    .toUpperCase()
    .replace(/POINT GUARD/g, 'G')
    .replace(/SHOOTING GUARD/g, 'G')
    .replace(/SMALL FORWARD/g, 'F')
    .replace(/POWER FORWARD/g, 'F')
    .replace(/\bGUARDS?\b/g, 'G')
    .replace(/\bFORWARDS?\b/g, 'F')
    .replace(/\bCENTERS?\b/g, 'C');

  const mapping = {
    G: 'G',
    PG: 'G',
    SG: 'G',
    F: 'F',
    SF: 'F',
    PF: 'F',
    C: 'C'
  };

  return [...new Set(
    raw.split(/[^A-Z]+/)
      .map(p => mapping[p])
      .filter(Boolean)
  )];
}

function normalizePosition(value) {
  return normalizePositions(value)[0] || '';
}

async function espnFetch(url) {
  const r = await fetch(url, {
    headers: {
      Accept: 'application/json'
    },
    signal: AbortSignal.timeout(8000)
  });

  if (!r.ok) {
    throw new Error('ESPN returned ' + r.status);
  }

  return r.json();
}

function normalizeName(v) {
  return String(v || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
}

function numberOrNull(v) {
  if (v == null || String(v).trim() === '') {
    return null;
  }

  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function minutesValue(value) {
  const clock = String(value ?? '')
    .match(/^(\d+):([0-5]\d)$/);

  return clock
    ? Number(clock[1]) + Number(clock[2]) / 60
    : numberOrNull(value);
}

// ESPN TEAM AND ROSTER LOOKUP

async function loadTeams() {
  const data = await espnFetch(
    ESPN_SITE + '/teams?limit=100'
  );

  const teams = (
    data.sports?.[0]?.leagues?.[0]?.teams || []
  ).map(x => x.team).filter(Boolean);

  if (teams.length < 30) {
    throw new Error('ESPN team list incomplete');
  }

  return teams;
}

async function loadRosters() {
  if (
    rosterCache &&
    Date.now() - rosterTime < 3600000
  ) {
    return rosterCache;
  }

  if (rosterPromise) return rosterPromise;

  rosterPromise = (async () => {
    const teams = await loadTeams();
    const players = [];

    function collect(items, team) {
      for (const item of items || []) {
        if (Array.isArray(item.items)) {
          collect(item.items, team);
          continue;
        }

        const a = item.athlete || item;
        const id = String(a.id || '');
        const name = a.fullName || a.displayName;

        if (/^\d+$/.test(id) && name) {
          players.push({
            id,
            name,
            team: normalizeTeam(team.abbreviation),
            position:
              a.position?.abbreviation ||
              a.position?.name ||
              item.position?.abbreviation ||
              item.position?.name ||
              ''
          });
        }
      }
    }

    await Promise.all(
      teams.map(async t => {
        const r = await espnFetch(
          ESPN_SITE +
          '/teams/' +
          encodeURIComponent(t.id) +
          '/roster'
        );

        if (!Array.isArray(r.athletes)) {
          throw new Error('Roster format unavailable');
        }

        collect(r.athletes, t);
      })
    );

    if (players.length < 300) {
      throw new Error('ESPN player roster incomplete');
    }

    rosterCache = [
      ...new Map(
        players.map(p => [p.id, p])
      ).values()
    ];

    rosterTime = Date.now();

    return rosterCache;
  })();

  try {
    return await rosterPromise;
  } finally {
    rosterPromise = null;
  }
}

async function findPlayer(name) {
  const matches = (await loadRosters()).filter(
    p => normalizeName(p.name) === normalizeName(name)
  );

  if (matches.length !== 1) {
    throw new Error(
      'Unique ESPN roster match unavailable for ' + name
    );
  }

  return matches[0];
}

// ESPN GAME LOG PARSER

function parseGameLogs(data) {
  const labels = (data.labels || []).map(
    v => String(v).trim().toUpperCase()
  );

  if (
    !['MIN', 'PTS', 'REB', 'AST'].every(
      k => labels.includes(k)
    )
  ) {
    throw new Error(
      'ESPN statistics labels not recognized'
    );
  }

  const events = new Map(
    Array.isArray(data.events)
      ? data.events.map(
          e => [String(e.id || e.eventId), e]
        )
      : Object.entries(data.events || {})
  );

  const diagnostic = {
    regularSeasons: 0,
    recordsFound: 0,
    eventCount: events.size,
    missingEvent: 0,
    invalidDate: 0,
    missingStats: 0,
    zeroMinutes: 0,
    futureGames: 0,
    duplicates: 0
  };

  const games = [];
  const seen = new Set();

  for (const season of data.seasonTypes || []) {
    if (
      !/regular season/i.test(
        season.displayName || season.name || ''
      )
    ) {
      continue;
    }

    diagnostic.regularSeasons++;

    for (const category of season.categories || []) {
      for (const record of category.events || []) {
        diagnostic.recordsFound++;

        const id = String(
          record.eventId || record.id || ''
        );

        if (seen.has(id)) {
          diagnostic.duplicates++;
          continue;
        }

        const info = events.get(id);

        if (!info) {
          diagnostic.missingEvent++;
          continue;
        }

        const time = Date.parse(
          info.gameDate ||
          info.date ||
          info.startDate ||
          info.eventDate
        );

        if (!Number.isFinite(time)) {
          diagnostic.invalidDate++;
          continue;
        }

        if (time > Date.now()) {
          diagnostic.futureGames++;
          continue;
        }

        const stat = k =>
          record.stats?.[labels.indexOf(k)];

        const pts = numberOrNull(stat('PTS'));
        const reb = numberOrNull(stat('REB'));
        const ast = numberOrNull(stat('AST'));
        const min = minutesValue(stat('MIN'));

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

        const three = String(
          stat('3PT') || ''
        ).match(/^(\d+)-(\d+)$/);

        const opponent = info.opponent || {};

        seen.add(id);

        games.push({
          id,
          date: new Date(time).toISOString(),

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

          threes: three
            ? Number(three[1])
            : numberOrNull(stat('3PM')),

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

  games.sort(
    (a, b) => Date.parse(b.date) - Date.parse(a.date)
  );

  diagnostic.usableGames = games.length;

  return {
    games,
    diagnostic
  };
}

// IDENTIFY ESPN SEASON

function getResponseSeason(data) {
  const filter = (data.filters || []).find(
    f => String(f.name || '').toLowerCase() === 'season'
  );

  const year = Number(filter?.value);

  return Number.isInteger(year) &&
    year >= 2000 &&
    year <= 2100
    ? year
    : null;
}

// HISTORICAL GAME LOGS

async function loadHistoricalSeason(playerId, year) {
  const key = playerId + ':' + year;

  const cached = historyCache.get(key);

  if (
    cached &&
    Date.now() - cached.time < 21600000
  ) {
    return cached.games;
  }

  const data = await espnFetch(
    ESPN_WEB +
    '/athletes/' +
    encodeURIComponent(playerId) +
    '/gamelog?season=' +
    year
  );

  if (getResponseSeason(data) !== year) {
    throw new Error(
      'ESPN returned an incorrect season for ' + year
    );
  }

  const parsed = parseGameLogs(data);

  if (!parsed.games.length) {
    throw new Error(
      'No usable games for season ' + year
    );
  }

  const games = parsed.games.map(g => ({
    ...g,
    season: year
  }));

  if (historyCache.size >= 500) {
    historyCache.delete(
      historyCache.keys().next().value
    );
  }

  historyCache.set(key, {
    time: Date.now(),
    games
  });

  return games;
}

// THREE-SEASON PLAYER HISTORY

async function loadPlayerHistory(
  player,
  currentData,
  currentGames
) {
  const currentSeason = getResponseSeason(currentData);

  if (!currentSeason) {
    return {
      historyGames: currentGames,
      historyCount: currentGames.length,
      seasonsLoaded: [],
      unavailableSeasons: [],
      historyComplete: false
    };
  }

  const previousSeasons = [
    currentSeason - 1,
    currentSeason - 2
  ];

  const seasonsLoaded = currentGames.length
    ? [currentSeason]
    : [];

  const unavailableSeasons = currentGames.length
    ? []
    : [currentSeason];

  const allGames = currentGames.map(g => ({
    ...g,
    season: currentSeason
  }));

  const results = await Promise.allSettled(
    previousSeasons.map(year =>
      loadHistoricalSeason(player.id, year)
    )
  );

  results.forEach((result, index) => {
    const year = previousSeasons[index];

    if (result.status === 'fulfilled') {
      seasonsLoaded.push(year);
      allGames.push(...result.value);
    } else {
      unavailableSeasons.push(year);

      console.warn(
        'ESPN historical season unavailable:',
        year,
        result.reason?.message
      );
    }
  });

  const unique = new Map();

  for (const game of allGames) {
    if (game.id && !unique.has(game.id)) {
      unique.set(game.id, game);
    }
  }

  const historyGames = [
    ...unique.values()
  ].sort(
    (a, b) =>
      Date.parse(b.date) - Date.parse(a.date)
  );

  return {
    historyGames,
    historyCount: historyGames.length,
    seasonsLoaded,
    unavailableSeasons,
    historyComplete:
      unavailableSeasons.length === 0
  };
}

// DEFENSIVE DATA ENGINE

async function getTeamByAbbreviation(abbreviation) {
  const teams = await loadTeams();

  const team = teams.find(
    t => normalizeTeam(t.abbreviation) === abbreviation
  );

  if (!team) {
    throw new Error('Unknown ESPN team: ' + abbreviation);
  }

  return team;
}

async function getRecentCompletedGames(teamId) {
  const now = new Date();

  const season =
    now.getUTCMonth() >= 9
      ? now.getUTCFullYear() + 1
      : now.getUTCFullYear();

  const data = await espnFetch(
    ESPN_SITE +
    '/teams/' +
    encodeURIComponent(teamId) +
    '/schedule?season=' +
    season +
    '&seasontype=2'
  );

  const events = (data.events || []).filter(event => {
    const competition = event.competitions?.[0];

    const status =
      competition?.status?.type ||
      event.status?.type;

    const seasonType =
      event.seasonType?.id ??
      event.seasonType?.type ??
      event.season?.type ??
      data.seasonType?.id ??
      data.seasonType?.type;

    return (
      status?.completed === true &&
      status?.state === 'post' &&
      Number(seasonType) === 2 &&
      Date.parse(event.date) < Date.now() &&
      /^\d+$/.test(String(event.id || ''))
    );
  });

  const unique = [
    ...new Map(
      events.map(e => [String(e.id), e])
    ).values()
  ];

  return unique.sort(
    (a, b) =>
      Date.parse(b.date) - Date.parse(a.date)
  ).slice(0, 10);
}

function parseMadeAttempted(value) {
  const match = String(value ?? '')
    .trim()
    .match(/^(\d+)-(\d+)$/);

  if (!match) return null;

  const made = Number(match[1]);
  const attempts = Number(match[2]);

  if (made > attempts) return null;

  return { made, attempts };
}

// OPPONENT BOX SCORES WITH G / F / C GROUPS

function parseOpponentBoxscore(
  summary,
  defendingTeamId,
  rosterMap
) {
  const groups = summary.boxscore?.players || [];

  const opponents = groups.filter(
    group =>
      group.team?.id != null &&
      String(group.team.id) !== String(defendingTeamId)
  );

  if (
    opponents.length !== 1 ||
    !groups.some(
      g => String(g.team?.id) === String(defendingTeamId)
    )
  ) {
    throw new Error('Opponent box score unavailable');
  }

  const opponent = opponents[0];
  const players = new Map();
  const boxAudit = [];

  for (const group of opponent.statistics || []) {
    const labels = (
      group.labels ||
      group.names ||
      []
    ).map(v => String(v).trim().toUpperCase());

    boxAudit.push({labels, name: group.name, rows: (group.athletes || []).map(row => ({id: row.athlete?.id, name: row.athlete?.displayName, starter: row.starter, active: row.active, didNotPlay: row.didNotPlay, stats: row.stats}))});
    if (
      !['MIN', 'PTS', 'REB', 'AST'].every(
        key => labels.includes(key)
      )
    ) {
      continue;
    }

    for (const row of group.athletes || []) {
      // Include bench players who recorded positive minutes.
      if (row.didNotPlay === true) {
        continue;
      }

      const id = String(row.athlete?.id || '');

      if (!id || players.has(id)) {
        continue;
      }

      const stat = key =>
        row.stats?.[labels.indexOf(key)];

      const minutes = minutesValue(stat('MIN'));

      if (minutes === null || minutes <= 0) {
        continue;
      }

      const pts = numberOrNull(stat('PTS'));
      const reb = numberOrNull(stat('REB'));
      const ast = numberOrNull(stat('AST'));

      const three =
        parseMadeAttempted(stat('3PT'));

      const threes = three
        ? three.made
        : numberOrNull(stat('3PM'));

      if (
        [pts, reb, ast, threes].some(
          v => v === null || v < 0
        )
      ) {
        continue;
      }

      const rosterPlayer = rosterMap.get(id);

      const boxPositions = [...new Set([
        ...normalizePositions(
          row.athlete?.position?.abbreviation
        ),
        ...normalizePositions(
          row.athlete?.position?.name
        )
      ])];

      const rosterPositions = normalizePositions(
        rosterPlayer?.position
      );

      // Prefer the game-specific position.
      // Preserve explicit hybrid positions when compatible.

      let positions = boxPositions.length
        ? boxPositions
        : rosterPositions;

      if (
        boxPositions.length &&
        rosterPositions.length > 1 &&
        boxPositions.every(p => rosterPositions.includes(p))
      ) {
        positions = [...new Set([
          ...boxPositions,
          ...rosterPositions
        ])];
      }

      players.set(id, {
        id,

        name:
          row.athlete?.displayName ||
          rosterPlayer?.name ||
          '',

        position: positions[0] || '',
        positions,

        minutes,
        pts,
        reb,
        ast,
        threes
      });
    }
  }

  if (!players.size) {
    throw new Error('No usable opposing player rows');
  }

  return {
    opponentId: String(opponent.team.id),
    players: [...players.values()], boxAudit
  };
}

// SHOT LOCATION DATA COLLECTION

function inspectShotData(summary, opponentId, players) {
  const playerMap = new Map(
    players.map(p => [p.id, p])
  );

  const shotRows = [];
  const seen = new Set();

  let shootingPlays = 0;
  let missingShooter = 0;
  let missingCoordinates = 0;
  let missingPosition = 0;

  for (const play of summary.plays || []) {
    if (play.shootingPlay !== true) {
      continue;
    }

    if (String(play.team?.id) !== opponentId) {
      continue;
    }

    const pointsAttempted = Number(play.pointsAttempted);

    if (![2, 3].includes(pointsAttempted)) {
      continue;
    }

    if (typeof play.scoringPlay !== 'boolean') {
      continue;
    }

    const playId = String(play.id || '');

    if (!playId || seen.has(playId)) {
      continue;
    }

    seen.add(playId);
    shootingPlays++;

    const shooterId = String(
      play.participants?.[0]?.athlete?.id || ''
    );

    const shooter = playerMap.get(shooterId);

    if (!shooter) {
      missingShooter++;
      continue;
    }

    if (!shooter.positions?.length) {
      missingPosition++;
      continue;
    }

    const x = numberOrNull(play.coordinate?.x);
    const y = numberOrNull(play.coordinate?.y);

    if (x === null || y === null) {
      missingCoordinates++;
      continue;
    }

    shotRows.push({
      position: shooter.position,
      positions: shooter.positions,
      x,
      y,
      made: play.scoringPlay,
      pointsAttempted
    });
  }

  return {
    shotRows,
    shootingPlays,
    missingShooter,
    missingCoordinates,
    missingPosition
  };
}

// COLLECT AND CACHE RECENT DEFENSIVE GAMES

async function collectDefenseGames(team) {
  const teamKey = String(team.id);

  const cached = defenseCache.get(teamKey);

  if (
    cached &&
    Date.now() - cached.time < 3600000
  ) {
    return cached.data;
  }

  if (defensePending.has(teamKey)) {
    return defensePending.get(teamKey);
  }

  const pending = (async () => {
    const [events, rosters] = await Promise.all([
      getRecentCompletedGames(team.id),
      loadRosters().catch(() => [])
    ]);

    if (!events.length) {
      throw new Error(
        'No verified completed regular-season games found'
      );
    }

    const rosterMap = new Map(
      rosters.map(p => [p.id, p])
    );

    const results = await Promise.allSettled(
      events.map(async event => {
        const summary = await espnFetch(
          ESPN_SITE +
          '/summary?event=' +
          encodeURIComponent(event.id)
        );

        const boxscore = parseOpponentBoxscore(
          summary,
          team.id,
          rosterMap
        );

        const shots = inspectShotData(
          summary,
          boxscore.opponentId,
          boxscore.players
        );

        return {
          id: String(event.id),
          date: event.date,
          players: boxscore.players,
          boxAudit: boxscore.boxAudit,
          shots
        };
      })
    );

    const games = [];
    const unavailableGames = [];

    results.forEach((result, index) => {
      if (result.status === 'fulfilled') {
        games.push(result.value);
      } else {
        unavailableGames.push({
          id: String(events[index].id),
          error: result.reason?.message ||
            'Game summary unavailable'
        });
      }
    });

    if (!games.length) {
      throw new Error('No usable ESPN game summaries');
    }

    const data = {
      games,
      requestedGames: events.length,
      unavailableGames,
      updatedAt: new Date().toISOString()
    };

    if (defenseCache.size >= 30) {
      defenseCache.delete(
        defenseCache.keys().next().value
      );
    }

    defenseCache.set(teamKey, {
      time: Date.now(),
      data
    });

    return data;
  })();

  defensePending.set(teamKey, pending);

  try {
    return await pending;
  } finally {
    defensePending.delete(teamKey);
  }
}

// G / F / C DEFENSIVE STATISTICS

async function loadDefenseMetrics(
  abbreviation,
  position
) {
  const team = await getTeamByAbbreviation(
    abbreviation
  );

  const data = await collectDefenseGames(team);

  const positionRows = data.games.flatMap(
    game => game.players.filter(
      p => p.positions?.includes(position)
    )
  );

  const metrics = {};

  function addMetric(key, stat) {
    const values = positionRows
      .map(p => p[stat])
      .filter(
        v => typeof v === 'number' &&
          Number.isFinite(v)
      );

    if (!values.length) return;

    const total = values.reduce(
      (sum, value) => sum + value,
      0
    );

    metrics[key] = {
      value: (total / values.length).toFixed(1),
      label:
        'Per opposing player game · ' +
        values.length +
        ' appearances'
    };
  }

  addMetric('ptsAllowed', 'pts');
  addMetric('astAllowed', 'ast');
  addMetric('rebAllowed', 'reb');
  addMetric('threesAllowed', 'threes');

  const allPlayers = data.games.flatMap(
    game => game.players
  );

  const allShots = data.games.flatMap(
    game => game.shots.shotRows
  );

  const positionShots = allShots.filter(
    shot => shot.positions?.includes(position)
  );

  const shootingPlayCount = data.games.reduce(
    (sum, game) => sum + game.shots.shootingPlays,
    0
  );

  const missingCoordinates = data.games.reduce(
    (sum, game) => sum + game.shots.missingCoordinates,
    0
  );

  const missingShooter = data.games.reduce(
    (sum, game) => sum + game.shots.missingShooter,
    0
  );

  const missingPosition = data.games.reduce(
    (sum, game) => sum + game.shots.missingPosition,
    0
  );

  // Approximate ESPN-coordinate zones, not official NBA tracking zones.
  const zones = Object.fromEntries(['leftcorner','leftwing','leftmidrange','paint','rightmidrange','rightwing','rightcorner','top'].map(zone => [zone,{zone,made:0,attempts:0}]));
  let outsideCourtShots = 0;
  for (const shot of positionShots) {
    const {x,y,pointsAttempted,made} = shot;
    if (x < 0 || x > 50 || y < 0 || y > 47) {
      outsideCourtShots++;
      continue;
    }
    let zone;
    if (pointsAttempted === 3) {
      if (y <= 10 && x <= 3) zone = 'leftcorner';
      else if (y <= 10 && x >= 47) zone = 'rightcorner';
      else if (x < 17) zone = 'leftwing';
      else if (x > 33) zone = 'rightwing';
      else zone = 'top';
    } else {
      if (x >= 17 && x <= 33 && y <= 14) zone = 'paint';
      else zone = x < 25 ? 'leftmidrange' : 'rightmidrange';
    }
    zones[zone].attempts++;
    if (made) zones[zone].made++;
  }
  const heatmap = Object.values(zones).map(z => ({...z,fgPct:z.attempts ? z.made/z.attempts : null}));
  const mappedShots = heatmap.reduce((sum,z)=>sum+z.attempts,0);
  const heatmapReady = mappedShots > 0 && missingShooter === 0 && missingCoordinates === 0 && missingPosition === 0 && data.games.length === data.requestedGames;

  const positionNames = {
    G: 'Guard',
    F: 'Forward',
    C: 'Center'
  };

  const positionCounts = {
    G: allPlayers.filter(
      p => p.positions?.includes('G')
    ).length,

    F: allPlayers.filter(
      p => p.positions?.includes('F')
    ).length,

    C: allPlayers.filter(
      p => p.positions?.includes('C')
    ).length
  };

  return {
    source:
      'ESPN · ' +
      data.games.length +
      '/' +
      data.requestedGames +
      ' recent games · ' +
      positionRows.length +
      ' opposing ' +
      positionNames[position] +
      ' appearances',

    team: abbreviation,
    position,
    positionName: positionNames[position],

    availablePositions: ['G', 'F', 'C'],

    positionCounts,

    positionMethod:
      'Listed player positions. Hybrid players may qualify for multiple groups. Current roster positions are used when game positions are unavailable.',

    updatedAt: data.updatedAt,

    gamesLoaded: data.games.length,
    requestedGames: data.requestedGames,
    unavailableGames: data.unavailableGames,

    metrics,

    heatmap: heatmapReady ? heatmap : [],
    playTypesAvailable: false,
    heatmapAvailable: heatmapReady,
    heatmapReason: heatmapReady
      ? 'Approximate ESPN shot zones; not official NBA tracking zones.'
      : 'Shot coverage incomplete or no mapped shots.',

    diagnostic: {
      totalPlayerAppearances: allPlayers.length,

      recognizedPositionAppearances:
        allPlayers.filter(
          p => p.positions?.length
        ).length,

      unclassifiedPlayerAppearances:
        allPlayers.filter(
          p => !p.positions?.length
        ).length,

      hybridPlayerAppearances:
        allPlayers.filter(
          p => p.positions?.length > 1
        ).length,

      guardAppearances: positionCounts.G,
      forwardAppearances: positionCounts.F,
      centerAppearances: positionCounts.C,

      selectedPositionAppearances:
        positionRows.length,

      shootingPlays: shootingPlayCount,

      shotsWithCoordinates: allShots.length,

      selectedPositionShots:
        positionShots.length,
      mappedShots,
      outsideCourtShots,
      zoneTotals: heatmap,

      missingCoordinates,
      missingShooter,
      missingPosition
    }
  };
}

// NFL data: independent of NBA routes. Public nflverse CSV releases.
const nflCache = new Map();
function nflCsv(text) {
  const rows=[]; let row=[], field='', quoted=false;
  for(let i=0;i<text.length;i++){
    const c=text[i];
    if(c==='"'){if(quoted && text[i+1]==='"'){field+='"';i++;}else quoted=!quoted;}
    else if(!quoted && c===','){row.push(field);field='';}
    else if(!quoted && c==='\n'){row.push(field.replace(/\r$/,''));rows.push(row);row=[];field='';}
    else field+=c;
  }
  if(field||row.length){row.push(field.replace(/\r$/,''));rows.push(row);}
  const headers=rows.shift()||[]; headers[0]=(headers[0]||'').replace(/^\uFEFF/,'');
  return rows.filter(r=>r.length===headers.length).map(r=>Object.fromEntries(headers.map((h,i)=>[h,r[i]])));
}
async function nflData(key,url,required){
  const cached=nflCache.get(key);
  if(cached && Date.now()-cached.time<3600000)return cached.promise;
  const promise=(async()=>{
    const r=await fetch(url,{signal:AbortSignal.timeout(12000)});
    console.info('[NFL diagnostics v2] '+key+' HTTP '+r.status+' '+url);
    if(!r.ok)throw new Error('nflverse '+key+' returned '+r.status);
    const rows=nflCsv(await r.text());
    if(!rows.length||!required.every(k=>Object.hasOwn(rows[0],k)))throw new Error('Unexpected nflverse '+key+' format; missing columns: '+required.filter(k=>!Object.hasOwn(rows[0]||{},k)).join(', ')+'; rows: '+rows.length);
    return rows;
  })();
  nflCache.set(key,{time:Date.now(),promise});
  try{return await promise;}catch(e){if(nflCache.get(key)?.promise===promise)nflCache.delete(key);throw e;}
}
const NFL_RELEASE='https://github.com/nflverse/nflverse-data/releases/download/';
function nflSeason(){const d=new Date();return d.getUTCFullYear()-(d.getUTCMonth()<3?1:0);}
function nflStats(year){return nflData('stats'+year,NFL_RELEASE+(year>=2025?'stats_player/stats_player_week_':'player_stats/player_stats_')+year+'.csv',['player_id','season','week','season_type','passing_yards','rushing_yards','receiving_yards']);}
function nflSchedule(){return nflData('schedule',NFL_RELEASE+'schedules/games.csv',['season','week','game_type','gameday','home_team','away_team']);}
function nflRoster(year){return nflData('roster'+year,NFL_RELEASE+'rosters/roster_'+year+'.csv',['gsis_id','full_name','position','team']);}
function nflPlayer(r){return {id:r.gsis_id,name:r.full_name,position:r.position,team:r.team,headshot:r.headshot_url||null};}
const nflFields={passYds:'passing_yards',passTD:'passing_tds',completions:'completions',passAtt:'attempts',interceptions:'passing_interceptions',rushYds:'rushing_yards',rushAtt:'carries',rushTD:'rushing_tds',recYds:'receiving_yards',receptions:'receptions',targets:'targets',recTD:'receiving_tds'};
function nflGame(r,schedules){
 const team=r.team||r.recent_team; const opp=r.opponent_team;
 const game=schedules.find(g=>g.season===r.season&&g.week===r.week&&g.game_type==='REG'&&((g.home_team===team&&g.away_team===opp)||(g.away_team===team&&g.home_team===opp)));
 const out={id:game?.game_id||[r.season,r.week,team,opp].join(':'),season:Number(r.season),week:Number(r.week),date:game?.gameday||null,team,opponent:opp};
 for(const [k,v] of Object.entries(nflFields))out[k]=numberOrNull(r[v]??(k==='interceptions'?r.interceptions:undefined));
 out.scrimmageYds=out.rushYds!==null&&out.recYds!==null?out.rushYds+out.recYds:null;
 out.touchdowns=out.rushTD!==null&&out.recTD!==null?out.rushTD+out.recTD:null;
 return out;
}
async function nflDefense(req,res,year){
 const team=String(req.query.team||'').toUpperCase();
 const position=String(req.query.position||'WR').toUpperCase();
 const range=String(req.query.range||'10').toLowerCase();
 const limit=range==='season'?Infinity:range==='5'?5:10;
 const teams=['ARI','ATL','BAL','BUF','CAR','CHI','CIN','CLE','DAL','DEN','DET','GB','HOU','IND','JAX','KC','LA','LAC','LV','MIA','MIN','NE','NO','NYG','NYJ','PHI','PIT','SEA','SF','TB','TEN','WAS'];
 if(!['ARI','ATL','BAL','BUF','CAR','CHI','CIN','CLE','DAL','DEN','DET','GB','HOU','IND','JAX','KC','LA','LAC','LV','MIA','MIN','NE','NO','NYG','NYJ','PHI','PIT','SEA','SF','TB','TEN','WAS'].includes(team)||!['QB','RB','WR','TE','SLOT','OUTSIDE'].includes(position))return res.status(400).json({error:'Invalid NFL team or position'});
 if(['SLOT','OUTSIDE'].includes(position))return res.json({team,position,available:false,reason:'Verified receiver alignment data unavailable',metrics:{}});
 const [schedule,stats]=await Promise.all([nflSchedule(),nflStats(year)]);
 if(!stats.length||!['position','opponent_team'].every(k=>Object.hasOwn(stats[0],k)))throw new Error('NFL defensive source missing position or opponent');
 const keys=position==='QB'?['passYds','passTD','completions','rushYds','interceptions']:position==='RB'?['rushYds','rushAtt','rushTD','recYds','receptions','recTD']:['recYds','receptions','targets','recTD'];
 const index=new Map();
 for(const r of stats){if(Number(r.season)!==year||r.season_type!=='REG')continue;const k=[r.week,r.opponent_team,r.team||r.recent_team].join(':');if(!index.has(k))index.set(k,[]);index.get(k).push(r);}
 function summarize(team){
 const games=schedule.filter(g=>Number(g.season)===year&&g.game_type==='REG'&&(g.home_team===team||g.away_team===team)&&numberOrNull(g.home_score)!==null&&numberOrNull(g.away_score)!==null).sort((a,b)=>Number(b.week)-Number(a.week)).slice(0,limit);

 const gameRows=games.map(g=>{
 const opponent=g.home_team===team?g.away_team:g.home_team;
 const all=index.get([g.week,team,opponent].join(':'))||[];
 const rows=all.filter(r=>r.position===position);
 const totals={};for(const k of keys){const v=rows.map(r=>numberOrNull(r[nflFields[k]]??(k==='interceptions'?r.interceptions:undefined)));totals[k]=all.length&&rows.length&&v.every(x=>x!==null)?v.reduce((a,b)=>a+b,0):null;}
 return {id:g.game_id,date:g.gameday,week:Number(g.week),opponent,appearances:rows.length,totals};
 });
 const metrics={};for(const k of keys){const v=gameRows.map(g=>g.totals[k]).filter(x=>x!==null);metrics[k]={value:v.length?v.reduce((a,b)=>a+b,0)/v.length:null,games:v.length};}
 return {team,requestedGames:Math.min(limit,games.length),gamesLoaded:gameRows.length,metrics,gameRows};
 }
 const league=teams.map(summarize);
 const selected=league.find(t=>t.team===team);
 const rankings={};
 for(const k of keys){
   const eligible=league.filter(t=>t.requestedGames>0&&t.metrics[k].games===t.requestedGames&&Number.isFinite(t.metrics[k].value));
   const direction=k==='interceptions'?-1:1;
   eligible.sort((a,b)=>direction*(b.metrics[k].value-a.metrics[k].value));
   rankings[k]=eligible.map(t=>({team:t.team,value:t.metrics[k].value,games:t.metrics[k].games,rank:eligible.length===32?1+eligible.filter(o=>direction*(o.metrics[k].value-t.metrics[k].value)>1e-9).length:null}));
   const metric=selected.metrics[k];
   metric.rank=rankings[k].find(t=>t.team===team)?.rank??null;
   metric.rankedTeams=eligible.length;
   metric.rankColor=metric.rank===null?null:metric.rank<=10?'green':metric.rank<=22?'yellow':'red';
 }
 return res.json({source:'nflverse',...selected,position,season:year,range,available:selected.gamesLoaded>0,rankings,method:'Combined opposing position totals per game; ranks require complete coverage for all 32 teams. Rank 1 most allowed, except interceptions (fewest first).'});
}

async function nflRoute(req,res,route){
 if(req.method!=='GET')return res.status(405).json({error:'Method not allowed'});
 const year=nflSeason();
 try{
 if(route==='nfl_defense'){
   console.info('[XO NFL DEFENSE BUILD 4] route reached');
   return await nflDefense(req,res,year);
 }
 if(route==='nfl_players'){
 const q=normalizeName(String(req.query.search||'').slice(0,100));
 if(q.length<2)return res.json({data:[]});
 const rows=await nflRoster(year);
 const data=[...new Map(rows.filter(r=>r.gsis_id&&r.full_name&&normalizeName(r.full_name).includes(q)).map(r=>[r.gsis_id,nflPlayer(r)])).values()].slice(0,25);
 return res.json({source:'nflverse',data});
 }
 if(route==='nfl_schedule'){
 const rows=await nflSchedule();
 return res.json({source:'nflverse',data:rows.filter(r=>Number(r.season)===year&&r.game_type==='REG')});
 }
 const id=String(req.query.player||'');
 if(!/^\d{2}-\d{7}$/.test(id))return res.status(400).json({error:'Valid NFL player ID required'});
 const years=req.query.history==='1'?[year,year-1,year-2]:[year];
 const [schedule,results]=await Promise.all([nflSchedule(),Promise.allSettled(years.map(nflStats))]);
 const seasonsLoaded=[],unavailableSeasons=[],historyGames=[];
 results.forEach((r,i)=>{if(r.status==='fulfilled'){seasonsLoaded.push(years[i]);historyGames.push(...r.value.filter(x=>x.player_id===id&&x.season_type==='REG').map(x=>nflGame(x,schedule)));}else { unavailableSeasons.push(years[i]); console.warn('[NFL diagnostics v2] season '+years[i]+': '+(r.reason?.message||'Unknown error')); }});
 if(!seasonsLoaded.includes(year))return res.status(502).json({error:'NFL player statistics unavailable',unavailableSeasons});
 historyGames.sort((a,b)=>b.season-a.season||b.week-a.week);
 return res.json({source:'nflverse',games:historyGames.filter(g=>g.season===year),historyGames,seasonsLoaded,unavailableSeasons,historyComplete:!unavailableSeasons.length});
 }catch(e){return res.status(502).json({error:e.message||'NFL data unavailable'});}
}

// MAIN XO ANALYTICS SERVER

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
      {
        auth: {
          persistSession: false
        }
      }
    );

    const admin = createClient(
      SUPABASE_URL,
      SUPABASE_SECRET_KEY,
      {
        auth: {
          persistSession: false
        }
      }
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

    // PRIVATE AUTHENTICATION

    const token = String(
      req.headers.authorization || ''
    ).replace(/^Bearer /i, '');

    if (!token) {
      return res.status(401).json({
        error: 'Sign in required'
      });
    }

    const {
      data: { user },
      error
    } = await auth.auth.getUser(token);

    if (
      error ||
      !user ||
      (
        user.banned_until &&
        new Date(user.banned_until) > new Date()
      )
    ) {
      return res.status(401).json({
        error: 'Access denied'
      });
    }

    const owner =
      user.email?.toLowerCase() === ownerEmail &&
      Boolean(user.email_confirmed_at);

    if (
      !owner &&
      user.app_metadata?.xo_member !== true
    ) {
      return res.status(403).json({
        error: 'Membership required'
      });
    }

    if (['nfl_players','nfl_logs','nfl_schedule','nfl_defense'].includes(route)) {
      return await nflRoute(req,res,route);
    }

    // PRIVATE DASHBOARD

    if (route === 'dashboard') {
      const file = [
        path.join(
          __dirname,
          '..',
          'dashboard.html'
        ),

        path.join(
          process.cwd(),
          'dashboard.html'
        ),

        path.join(
          process.cwd(),
          'xo_analytics_v5',
          'dashboard.html'
        )
      ].find(p => fs.existsSync(p));

      if (!file) {
        return res.status(500).json({
          error: 'Dashboard file not found.'
        });
      }

      return res.json({
        html: fs.readFileSync(file, 'utf8'),
        owner
      });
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
            .filter(
              u => u.app_metadata?.xo_member === true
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
            error:
              'Password must contain at least 12 characters.'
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
        return res.json({
          connected: true,
          source: 'ESPN',
          data: await espnFetch(
            ESPN_WEB +
            '/athletes/3945274/gamelog'
          )
        });

      } catch (e) {
        return res.status(502).json({
          error: e.message
        });
      }
    }

    // LIVE G / F / C DEFENSIVE DATA ROUTE

    if (route === 'defense') {
      if (req.method !== 'GET') {
        return res.status(405).json({
          error: 'Method not allowed'
        });
      }

      const team = normalizeTeam(req.query.team);

      const requestedPositions = normalizePositions(
        req.query.position
      );

      const position = requestedPositions.length === 1
        ? requestedPositions[0]
        : '';

      const validTeams = [
        'ATL', 'BOS', 'BKN', 'CHA', 'CHI',
        'CLE', 'DAL', 'DEN', 'DET', 'GSW',
        'HOU', 'IND', 'LAC', 'LAL', 'MEM',
        'MIA', 'MIL', 'MIN', 'NOP', 'NYK',
        'OKC', 'ORL', 'PHI', 'PHX', 'POR',
        'SAC', 'SAS', 'TOR', 'UTA', 'WAS'
      ];

      if (!validTeams.includes(team)) {
        return res.status(400).json({
          error: 'Valid NBA team required'
        });
      }

      if (!['G', 'F', 'C'].includes(position)) {
        return res.status(400).json({
          error: 'Select G, F or C'
        });
      }

      try {
        const result = await loadDefenseMetrics(
          team,
          position
        );

        // Owner-only development diagnostics.

        if (
          owner &&
          req.query.debug === '1'
        ) {
          const espnTeam =
            await getTeamByAbbreviation(team);

          const collected =
            await collectDefenseGames(espnTeam);

          const sampleShots = collected.games
            .flatMap(game => game.shots.shotRows)
            .slice(0, 100);

          return res.json({
            ...result,
            diagnostic: {...result.diagnostic, revision: "heatmap-zones-1", boxAudit: collected.games.slice(0, 1).map(g => ({id:g.id, includedIds:g.players.map(p=>p.id), groups:g.boxAudit}))},
            sampleShots
          });
        }

        return res.json(result);

      } catch (error) {
        console.error(
          'ESPN defensive API error:',
          error.message
        );

        return res.status(502).json({
          error:
            error.message ||
            'Defensive statistics unavailable'
        });
      }
    }

    // LIVE ESPN PLAYER GAME LOGS AND HISTORY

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

        const currentData = await espnFetch(
          ESPN_WEB +
          '/athletes/' +
          encodeURIComponent(player.id) +
          '/gamelog'
        );

        const { games, diagnostic } =
          parseGameLogs(currentData);

        const wantsHistory =
          req.query.history === '1';

        if (!games.length && !wantsHistory) {
          return res.status(404).json({
            error:
              'Player matched: ' +
              player.name +
              '. No usable current-season logs.',
            diagnostic
          });
        }

        const response = {
          source: 'ESPN',

          player: {
            ...player,
            positionGroup: normalizePosition(
              player.position
            ),
            positionGroups: normalizePositions(
              player.position
            )
          },

          updatedAt: new Date().toISOString(),
          gameCount: games.length,
          games,
          diagnostic
        };

        // STANDARD CURRENT-SEASON RESPONSE

        if (!wantsHistory) {
          return res.json(response);
        }

        // THREE-SEASON HISTORICAL RESPONSE

        const history = await loadPlayerHistory(
          player,
          currentData,
          games
        );

        return res.json({
          ...response,
          ...history
        });

      } catch (e) {
        console.error(
          'ESPN player logs error:',
          e.message
        );

        return res.status(502).json({
          error:
            e.message ||
            'ESPN statistics unavailable'
        });
      }
    }

    // BALLDONTLIE PLAYER SEARCH AND SCHEDULE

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
        p.set(
          k,
          String(req.query[k]).slice(0, 100)
        );
      }
    }

    try {
      const r = await fetch(
        'https://api.balldontlie.io/v1/' +
        route +
        '?' +
        p,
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

    } catch (error) {
      console.error(
        'NBA API error:',
        error.message
      );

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
      error:
        'XO Analytics server error. Check Vercel logs.'
    });
  }
};
