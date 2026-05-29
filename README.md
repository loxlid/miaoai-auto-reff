# miaoai-auto-reff

MIAOAI Rush (`game.basedcat.fun`) multi-wallet referral fanout.

- N parents × M children per parent registrations
- Cloakbrowser per wallet (fresh fingerprint, CF-friendly)
- Webshare proxy rotation with **multi-pool quota auto-failover**
- Sequential per worker, parallel browsers via `CONCURRENCY`
- HARD_TIMEOUT per wallet kills hung browser → requeue
- Telegram notify per success (optional)
- Resume-safe state file

## Install

```bash
git clone https://github.com/loxlid/miaoai-auto-reff.git
cd miaoai-auto-reff
npm install
cp .env.example .env
```

`npm install` auto-runs `cloakbrowser install` via postinstall — downloads
the patched Chromium binary (~700MB) to `~/.cloakbrowser/`.

If postinstall fails (no network during install, etc.), run manually:

```bash
npx cloakbrowser install
npx cloakbrowser info  # verify binary path + version
```

## Inputs

Drop these files under `./data/`:

### 1. `data/parents.json` — parent referral codes

```json
{
  "processed": {
    "0xPARENT_ADDR_1": { "myRef": "MIAO-XXXXXX-XXXX" },
    "0xPARENT_ADDR_2": { "myRef": "MIAO-YYYYYY-YYYY" }
  }
}
```

### 2. `data/children.json` — wallet pool to register

```json
[
  { "label": "evm_0000", "address": "0xCHILD_ADDR_1" },
  { "label": "evm_0001", "address": "0xCHILD_ADDR_2" }
]
```

Need at least `parents.length × PER_PARENT` children.

### 3. `data/proxies/` — Webshare proxy pools

One `.txt` file per Webshare account. Sorted alphabetically — runner uses
the first as active and falls back to subsequent files when quota dies
(HTTP 402 / CONNECT tunnel fail).

`data/proxies/01-active.txt`:

```
38.154.203.95:5863:USER:PASS
198.105.121.200:6462:USER:PASS
```

`data/proxies/02-fallback.txt`:

```
38.154.203.95:5863:OTHER_USER:OTHER_PASS
```

Webshare format: `host:port:user:pass` per line.

## Run

```bash
node --env-file=.env runner.mjs
```

Or with inline env:

```bash
HOME_DIR=./data CONCURRENCY=1 node runner.mjs
```

## Behavior

- Reads state, skips already-OK wallets — safe to restart anytime
- Per wallet: fresh cloakbrowser → goto share page → POST `/api/game/session` → fake play → POST `/api/scores`
- 5 consecutive fails → sample 2 proxies of active pool via CONNECT health check; both dead → rotate to next pool
- HARD_TIMEOUT 180s SIGKILLs hung chromium child
- Failed wallets requeued + state cleared so they retry with new proxy

## Tuning

| env | default | note |
|---|---|---|
| `CONCURRENCY` | `1` | >1 = parallel browsers; CF risk rises |
| `PER_PARENT` | `100` | children registered per parent ref |
| `INTER_MIN_MS` / `INTER_MAX_MS` | `10000-25000` | jitter between wallets |
| `HARD_TIMEOUT_MS` | `180000` | per-wallet kill switch |

Sequential `CONCURRENCY=1` proven most stable. Parallel = cascade fail
when one browser hangs — only enable if you know your proxy budget can
absorb it.

## License

MIT.
