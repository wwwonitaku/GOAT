# GOAT Daily Vote API

Node.js API for the GOAT daily football vote, deployed on Render and backed by Google Sheets through a separately deployed Google Apps Script web app.

## Render configuration

Create a Render Web Service from this repository. `render.yaml` sets the Node runtime, build command, start command, and health check. Set these environment variables in Render:

- `GOOGLE_SCRIPT_URL`: deployed Apps Script web app URL.
- `SHEET_API_SECRET`: same secret configured in the separately maintained Apps Script project.
- `AUTH_SECRET`: a long random secret for signing login tokens.
- `ALLOWED_ORIGINS`: allowed frontend origins, comma-separated.
- `TIME_ZONE`: defaults to `UTC` (UTC+0).
- `SYNC_INTERVAL_MS`: defaults to 300000 (5 minutes).

Apps Script source is managed and deployed separately; it is not part of this Render repository. Sheets tabs: `AllName`, `AllDayVote`, `Today`, and `Account`.

## API

- `GET /api/health`
- `GET /api/players`
- `GET /api/results`
- `GET /api/history` — archived top 10 rankings by day.
- `POST /api/auth/signup` — `{ "username", "password", "name" }`; country is detected from the request IP.
- `POST /api/auth/login` — `{ "username", "password" }`
- `GET /api/auth/me` — requires `Authorization: Bearer <token>`
- `POST /api/vote` — `{ "pid" }`, requires the same authorization header

At startup the service loads all four Sheets into RAM. Client requests, account creation/login, voting, and ranking reads are handled from RAM; Sheets are not read during requests. Changed RAM data is sent to Apps Script every five minutes. At UTC day rollover, Render sends the final vote rows and Apps Script calculates and archives that day's top ten.
