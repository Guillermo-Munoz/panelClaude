# panelClaude

Read-only phone dashboard for your PC and your Claude Code usage. No dependencies, no build step.

- **PC:** CPU (total and per core), memory, GPU (usage and VRAM), network speed, disks, uptime, process count, Claude processes and their memory. CPU, memory, GPU and network keep a 5-minute history chart.
- **Claude Code:** tokens today, last 5 hours and last 7 days; the current 5-hour window with burn rate, projection at the current pace and reset time; per-day bars; usage by model; recent sessions with branch and duration. Read from `~/.claude/projects/**/*.jsonl`. Each message is counted once (the logs repeat it per content block).

The 5-hour window is an estimate: it opens at the hour of the first message after the previous window and lasts five hours. Anthropic's real limit window may differ. Most tokens are cache reads, so the burn rate looks large next to the output rate.

GPU data comes from Windows performance counters (`typeperf`) and network data from `netstat -e`; if either is unavailable, its section stays hidden.

It only reads. It never stops processes or writes to Claude's logs.

## Run

```sh
npm start        # or: node server.js
```

The first start asks you to choose a password (at least 6 characters); it is stored as a scrypt hash in `config.json`, never in plain text. The console then prints addresses like `http://192.168.x.x:8787/`: open one on your phone (same Wi-Fi), type the password once, and use **Add to home screen**.

The phone stays signed in for 90 days, renewed while you use it. **Sign out on this device** at the bottom of the panel ends that session.

Change the password with:

```sh
npm run password
```

Every device is signed out; restart the server afterwards.

Windows Firewall may ask to allow Node.js on private networks the first time: allow it, or the phone cannot connect.

| Variable | Default | Purpose |
|---|---|---|
| `PORT` | `8787` | Listening port |
| `HOST` | `0.0.0.0` | Listening address (`127.0.0.1` to keep it local) |

## Security

- `/api/stats` needs a session from `POST /api/login`, sent as the `x-panel-token` header.
- Sessions are stored hashed in `sessions.json` and tied to the current password.
- After 5 failed sign-ins from one address, that address is locked out for 5 minutes.
- Static files are served from a fixed allow-list.
- Traffic is plain HTTP: keep the panel on your home network and do not forward the port to the internet.

## Test

```sh
npm test
```

## License

MIT. See [LICENSE](LICENSE).
