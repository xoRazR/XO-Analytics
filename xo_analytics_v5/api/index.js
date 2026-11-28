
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

        const baseUrl =
          ESPN_WEB +
          '/athletes/' +
          player.id +
          '/gamelog';

        const currentData = await espnFetch(baseUrl);

        const { games, diagnostic } =
          parseGameLogs(currentData);

        const wantsHistory =
          req.query.history === '1';

        if (!games.length && !wantsHistory) {
          return res.status(404).json({
            error: 'No usable current-season logs',
            diagnostic
          });
        }

        const response = {
          source: 'ESPN',
          player,
          updatedAt: new Date().toISOString(),
          gameCount: games.length,
          games,
          diagnostic
        };

        // Preserve normal recent-game requests.

        if (!wantsHistory) {
          return res.json(response);
        }

        // Identify the ESPN season.

        function getSeason(data) {
          const filter = (data.filters || []).find(
            f => String(f.name || '')
              .toLowerCase() === 'season'
          );

          const year = Number(filter?.value);

          return Number.isInteger(year) &&
            year >= 2000 &&
            year <= 2100
            ? year
            : null;
        }

        const currentSeason = getSeason(currentData);

        if (!currentSeason) {
          return res.json({
            ...response,
            historyGames: games,
            historyCount: games.length,
            seasonsLoaded: [],
            unavailableSeasons: [],
            historyComplete: false
          });
        }

        const previousSeasons = [
          currentSeason - 1,
          currentSeason - 2
        ];

        const seasonsLoaded = [currentSeason];
        const unavailableSeasons = [];

        const allGames = games.map(g => ({
          ...g,
          season: currentSeason
        }));

        // Load both previous seasons in parallel.

        const results = await Promise.allSettled(
          previousSeasons.map(async year => {
            const data = await espnFetch(
              baseUrl + '?season=' + year
            );

            if (getSeason(data) !== year) {
              throw new Error(
                'ESPN season mismatch: ' + year
              );
            }

            const parsed = parseGameLogs(data);

            if (!parsed.games.length) {
              throw new Error(
                'No usable games for season ' + year
              );
            }

            return {
              year,
              games: parsed.games.map(g => ({
                ...g,
                season: year
              }))
            };
          })
        );

        results.forEach((result, index) => {
          if (result.status === 'fulfilled') {
            seasonsLoaded.push(result.value.year);
            allGames.push(...result.value.games);
          } else {
            unavailableSeasons.push(
              previousSeasons[index]
            );

            console.warn(
              'ESPN history unavailable:',
              previousSeasons[index],
              result.reason?.message
            );
          }
        });

        // Remove duplicate games.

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
            Date.parse(b.date) -
            Date.parse(a.date)
        );

        return res.json({
          ...response,
          historyGames,
          historyCount: historyGames.length,
          seasonsLoaded,
          unavailableSeasons,
          historyComplete:
            unavailableSeasons.length === 0
        });

      } catch (e) {
        return res.status(502).json({
          error:
            e.message ||
            'ESPN statistics unavailable'
        });
      }
    }

