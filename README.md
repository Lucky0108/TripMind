# TripMind

An agentic travel planner with a React/Vite interface, Express API, OpenAI function calling, validated tools, SQLite persistence, and Socket.IO activity updates.

## Quick start

1. Install Node.js 20 or newer.
2. Run `npm install`.
3. Copy `.env.example` to `.env` and set `OPENAI_API_KEY`. Add `TAVILY_API_KEY` for web research.
4. Run `npm run dev` and open the Vite URL printed in the terminal.
5. Run `npm test` for tool, budget, agent bounds, evaluation and sample-trip coverage; run `npm run build` for the production frontend.

Trip records are stored in `data/tripmind.db` by default. The app does not ship mock AI output: without an OpenAI key the planning endpoint returns an explicit setup error. If Tavily is unconfigured, search tools report that search is unavailable and do not fabricate results. Cost functions are deterministic planning estimates and label assumptions.

## Authentication and guest trips

Trip lists are private to each account; the former public global trip list has been removed. This is a breaking change for clients that relied on anonymous `GET /api/trips` returning every trip.

Guests can still plan without an account. Their trip records and access tokens are kept in browser localStorage, while the server removes unclaimed guest trips after seven days. Logging in or signing up offers to claim the browser's guest trips, which moves ownership to that account and removes successfully claimed entries from guest storage.

## Architecture

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for the system overview, schema, agent states and delivery milestones. The model chooses registered tools through OpenAI function calling; the reusable orchestration loop does not hard-code a travel-specific call sequence. Registry schemas are validated with Zod immediately before execution. Iterations, tool calls, timeouts and request sizes are bounded.

## Configuration

| Variable | Purpose |
| --- | --- |
| `OPENAI_API_KEY` | Server-only OpenAI-compatible credential |
| `OPENAI_MODEL` | Chat completions model, defaults to `gpt-4o-mini` |
| `OPENAI_BASE_URL` | Optional OpenAI-compatible API base URL (for example OpenRouter) |
| `OPENAI_MAX_TOKENS` | Max completion tokens per model call (default 2500) |
| `TAVILY_API_KEY` | Optional server-only search provider key |
| `AGENT_TIMEOUT_MS` | Hard timeout for a planning run in milliseconds (default 180000) |
| `DATABASE_PATH` | SQLite file path |
| `AGENT_MAX_ITERATIONS` | Maximum model rounds (default 10) |
| `AGENT_MAX_TOOL_CALLS` | Maximum validated tool executions (default 18) |
| `PORT` | API port (default 3001) |
| `CLIENT_ORIGIN` | Allowed frontend origin |

Maps are isolated in `src/ui/MapPanel.jsx`, currently using a route link to Google Maps. Replace that presentation adapter with Google Maps or Mapbox when a map key/provider is configured. No map credential is needed for the current route handoff.

## API

- `GET /api/health` — service and provider readiness
- `GET /api/trips` — recent trips
- `POST /api/trips` — create trip and persist initial request/preferences
- `GET /api/trips/:id` — trip, conversation and persisted activity
- `POST /api/trips/:id/plan` — start a new plan or conversational replan (returns `202` and `runId`)
- `GET /api/trips/:id/events` — persisted activity timeline
- `POST /api/trips/claim` — claim guest trips for the logged-in account
- `POST /api/auth/register` — create an account and session
- `POST /api/auth/login` — start an account session
- `POST /api/auth/logout` — end the current session
- `GET /api/auth/me` — return the current account, if any

Socket.IO clients join `trip:<id>` and receive `agent:event` events only when those events are emitted by real execution. A run that fails is persisted as failed and broadcasts the error.

## Deployment notes

Set secrets in the hosting provider, persist the SQLite directory on a durable volume, set `CLIENT_ORIGIN` to the deployed app origin, and run `npm run build` before starting the API. For multiple server replicas, move from local SQLite to a shared database and use a shared Socket.IO adapter. Rate limits are currently IP-based.
