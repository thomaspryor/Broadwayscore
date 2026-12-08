# Demo pin (BRO-8970)

`demo.broadwayscorecard.com` normally follows main (push to main touching `src/**`, plus the 8-hourly cron). Deploying a feature branch for review used to be overwritten within hours. Now a deliberate deploy of a non-main ref holds the demo.

```bash
# Hold demo on a branch for 48h (default)
gh workflow run "Deploy Demo Site" --ref main -f ref=my-feature-branch
# Hold for 6h instead
gh workflow run "Deploy Demo Site" --ref main -f ref=my-feature-branch -f pin_hours=6
# Release the hold and deploy main
gh workflow run "Deploy Demo Site" --ref main -f release_pin=true     # or -f ref=main
```

How it works: the dispatch deploys with `--meta demoPinRef=<ref> --meta demoPinUntil=<iso>`. The pin IS the deployment the alias points at, so there is no extra state and no ordering race. `scripts/lib/demo-pin.js` reads it back:

| Trigger | While pin is live | Pin expired / none |
|---|---|---|
| schedule, push to main | skipped by the `gate` job (no build, no alias); re-checked right before alias | deploys main |
| dispatch of another branch | replaces the pin | pins that branch |
| dispatch of main or `release_pin=true` | releases the pin, deploys main | deploys main |
| `demo-alias-watchdog.yml` | does nothing | heals the alias to latest main build |

If the pin cannot be read (Vercel API error), automatic runs and the watchdog fail safe: they leave the alias alone. The run summary's "Demo pin" section shows the state. The old `.github/demo-pin.txt` mechanism is retired.

Notes: `pin_hours=0` deploys a branch without pinning. The pin is set by the alias step itself, so a dispatch that fails before aliasing holds nothing. Any other alias move (manual `vercel alias set`, rollback) drops the pin. A pin that cannot be read (Vercel error after 3 tries) skips the run and turns it red, which sends the failure alert.
