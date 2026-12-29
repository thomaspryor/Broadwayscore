# Start the board workers early, hourly check

Read by the hourly scheduled task "Post new board asks to the project chat", as
its first step. It is one small check, then that task carries on with the rest
of its own instructions whatever happens here.

Why it exists (BRO-10179): when the owner answers a card, or an alert files an
urgent one, a worker should start before the next 2-hourly firing. GitHub used
to do that with a stored key. The key died when the owner's sign-ins were reset
on Dec 25 2026 and only the owner can make a new one, so GitHub now only records
the request (a run of `board-worker-wake.yml`) and this check, which needs no
key, starts the worker.

## 1. Is a request waiting?

In /home/user/Broadwayscore, on origin/main: `node scripts/wake-board-worker.js`

- `NONE`: go to step 3.
- `WAKE-REQUESTED <time>`: go to step 2.
- Anything else, or a non-zero exit: note the line and go to step 3. The
  2-hourly schedule still takes the card.

## 2. Start one worker, at most

Call `get_trigger` for the board workers task, `trig_01HgxmKyG26q8tLsTzWkz5Av`.
Call `fire_trigger` on it once, with no text, only when both are true:

- its `last_fired_at` is earlier than the request time (a later one means a
  worker has already started since the request, and takes every waiting card), and
- its `next_run_at` is more than 15 minutes away.

A start moves `last_fired_at` past the request, so one request never starts two
workers. Never change the task itself.

## 3. Reply

No message about this check. Carry on with the rest of the hourly task's
instructions, including when they say to end quietly because there is nothing to ask.
