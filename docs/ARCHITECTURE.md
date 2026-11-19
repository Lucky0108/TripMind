# TripMind architecture and delivery plan

## System architecture

React/Vite presents trip creation, itinerary, map abstraction and live execution timeline. The Express API validates inputs, owns SQLite persistence, and hosts Socket.IO. `agent/orchestrator.js` is travel-agnostic: it receives a model client, registry, iteration limits, and event callback. A registry maps OpenAI function declarations to Zod schemas and implementations. Tool outputs are sent back to the model on every iteration; the model chooses the next action. A deterministic finalization path evaluates any itinerary created by the model before returning it.

## Data model

SQLite tables: `trips` (request, normalized preferences, latest itinerary, budget and status), `messages` (conversation history), `runs` (execution state and timestamps), `agent_events` (ordered stage/tool/evaluation events with inputs and outputs), and `itinerary_versions` (immutable version snapshots and budget calculations). JSON columns are serialized text; IDs are UUIDs. Foreign keys cascade with trip deletion.

## Agent states and transitions

`queued -> extracting -> researching <-> planning -> evaluating -> researching` (revision loop) `-> completed`. Any state may enter `failed`; `running -> cancelled` is reserved for future cancellation support. Each model round is bounded and counts every validated tool call. Tool schema errors, provider errors, iteration exhaustion, and evaluator exceptions become explicit failures. No activity is emitted unless execution actually happened.

## Tool schemas

All tool arguments are Zod validated at the registry boundary. Search tools accept location, query, interests and bounded result counts. Cost tools accept explicit distance/mode/traveler inputs and label assumptions. Itinerary tools require typed day/activity structures and references. Evaluation deterministically checks objective constraints (budget, duration, pace) and returns interests as guidance for the model; revision takes existing itinerary and concrete feedback. Unknown fields are stripped and invalid calls are recorded as errors.

## Milestones

1. Trip creation, bounded function-calling loop, destination/attraction/travel research, structured itinerary.
2. Deterministic costs, budget accounting, constraint evaluation and model-directed revision.
3. SQLite history and versions, live Socket.IO activity, modular map provider, responsive interface, deployment docs.

Current implementation includes all three milestones. A configured OpenAI key is needed for real model planning; Tavily enables live search. Without either, the server reports clear configuration/provider errors rather than inventing research. Deterministic estimate tools still operate with stated assumptions.
