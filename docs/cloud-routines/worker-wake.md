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

In /home/user/Broadwayscore, always from a fresh copy (an old checkout holds an
older script of the same name):
`git fetch -q origin main && git checkout -q --detach origin/main && node scripts/wake-board-worker.js`

- `NONE`: go to step 3.
- `WAKE-REQUESTED <time>`: go to step 2.
- Anything else, or a non-zero exit: the check is broken. Tell the coordinator in
  one `message_coordinator` line what it printed, unless you already did today,
  then go to step 3. The 2-hourly schedule still takes the card.

## 2. Start one worker, at most

Call `get_trigger` for the board workers task, `trig_01HgxmKyG26q8tLsTzWkz5Av`. If
that id is gone, find the enabled task whose name starts with "Board workers"
with `list_triggers`. Call `fire_trigger` on it once, with no text, only when all
are true:

- it is `enabled` (a switched-off task stays off: never start or enable it),
- its `last_fired_at` is empty or earlier than the request time (a later one means a
  worker has already started since the request, and takes every waiting card), and
- its `next_run_at` is more than 15 minutes away.

If a call is refused or fails, tell the coordinator the same way, once a day.

A start moves `last_fired_at` past the request (seen on a real start, 2026-12-29),
so one request never starts two workers. Never change the task itself.

## 3. Reply

No message to the owner about this check. Carry on with the rest of the hourly task's
instructions, including when they say to end quietly because there is nothing to ask.
