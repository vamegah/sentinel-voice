// Vercel entry point (decision 0016 E; INT-42). Vercel looks for a server entry named server, index or app in
// the project root and builds one Vercel Function from it. This file only loads the compiled service, which
// reads its settings from the environment: SENTINEL_SERVICE_ROLE (voice or admin) picks which server this
// project runs, SENTINEL_SESSION_STORE=postgres and SENTINEL_JOBS=cron give the shape every instance can share.
// Local runs use `npm run start:local` instead. Build first: `npm run build` (vercel.json buildCommand).
import "./dist/src/server/main.js";
