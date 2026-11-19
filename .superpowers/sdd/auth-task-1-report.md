# Auth Task 1 Report

## Status

Implemented schema migrations and store APIs for users, sessions, owned trips, guest trip tokens, claiming, and expiry purging. Updated every existing `createTrip` call site to consume `{ trip, guestAccessToken? }`.

## RED

Command:

`node --test tests/auth.test.js`

Initial result: **0 passed, 7 failed**. Failures showed the intended missing behavior:

- `store.createUser is not a function`
- `store.hashGuestToken is not a function`
- guest `createTrip` did not return `guestAccessToken`

A follow-up RED run verified auth lookup requirements for Task 2: **6 passed, 1 failed** because `findUserByEmail`/`findUserById` did not expose `passwordHash` to server-side auth code. `createUser` still returns only `{ id, email, createdAt }`.

## GREEN

Implemented in `server/db.js`:

- `users` and `sessions` tables
- additive trip migrations for `user_id`, `guest_expires_at`, and `guest_token_hash`
- user and session CRUD APIs from the brief
- SHA-256 guest token hashing
- owned/guest `createTrip` behavior and new return shape
- user-scoped listing, transactional guest claiming, and expired guest purging
- trip parsing with camelCase ownership fields and no guest token hash leakage

Updated `server/index.js`, `tests/delete.test.js`, and `tests/gaps.test.js` for the new return shape. HTTP auth routes were intentionally not implemented.

## Verification

Required command:

`node --test tests/auth.test.js tests/gaps.test.js tests/delete.test.js tests/agent.test.js`

Result: **28 passed, 0 failed**.

Additional checks:

- IDE lint diagnostics: no errors in changed files
- `git diff --check`: passed (Git only reported Windows LF-to-CRLF conversion warnings)

## Commit

`f00563b feat: add users, sessions, and guest ownership columns`

## Concerns

None blocking. The `claimTrips().skipped` entries use the documented opaque array contract with `{ id }` entries; no reason schema was invented because the brief does not specify one.

## Review Fixes

Implemented all Important findings from `auth-task-1-review.md`:

- Legacy guest expiry backfill now binds a JavaScript ISO timestamp and updates only unowned rows with no expiry.
- `claimTrips` skips missing, empty, and non-string guest access tokens without aborting the transaction.
- Added regression coverage for a legacy nine-column migration, migration idempotency, malformed claim tokens, and already-owned trips.
- `findUserById` now returns only `{ id, email, createdAt }`; `findUserByEmail` retains `passwordHash` for login verification.

RED command:

`node --test tests/auth.test.js`

Output:

```text
1..9
# tests 9
# pass 6
# fail 3
```

The expected failures were the public `findUserById` shape, malformed token `ERR_INVALID_ARG_TYPE`, and non-ISO legacy migration timestamp.

GREEN command:

`node --test tests/auth.test.js`

Output:

```text
1..9
# tests 9
# pass 9
# fail 0
```

Required verification command:

`node --test tests/auth.test.js tests/gaps.test.js tests/delete.test.js`

Output:

```text
1..21
# tests 21
# pass 21
# fail 0
# duration_ms 843.3075
```

Additional verification:

```text
git diff --check
Exit code: 0 (only Windows LF-to-CRLF conversion warnings)

IDE lint diagnostics for server/db.js and tests/auth.test.js
No linter errors found.
```
