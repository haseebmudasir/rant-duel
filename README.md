# 🥊 Rant Duel

Two strangers. One topic. Who suffered more?

Players get matched live, rant about the same topic, score each other, fire one comeback, vote, and get an official scorecard to share. If both want to, they can chat for 5 minutes afterwards.

## Run it on your computer

You need [Node.js](https://nodejs.org) 18 or newer.

```bash
npm install
npm start
```

Open http://localhost:3000 in **two different browsers** (or one normal and one incognito window) and start a duel in both. They will be matched with each other.

To test faster, run `npm run dev`. Every round is 4x shorter. (On Windows PowerShell: `$env:TIME_SCALE=0.25; node server.js`)

## Files

| File | What it does |
|---|---|
| `server.js` | Matchmaking, round timers, scoring, chat, reports and bans |
| `blocked-words.js` | Words that get masked. Add your own |
| `public/index.html` | All the screens |
| `public/style.css` | The look |
| `public/app.js` | What happens in the browser |

## Things you can change easily

In `server.js`:
- `SECONDS`: how long each round lasts
- `TOPICS`: the topic list (also update the same list at the top of `public/app.js`)
- `TITLES`: the titles winners get
- `REPORTS_TO_BAN`: how many different people must report someone before they're blocked
- `bonusesFor()`: the bonus point rules

## Put it online (Render, free)

1. Create a GitHub repo and push this folder to it (`node_modules` is ignored).
2. Go to [render.com](https://render.com), sign in with GitHub, and choose **New → Web Service**.
3. Pick your repo, then set:
   - Build command: `npm install`
   - Start command: `npm start`
   - Instance type: Free
4. Deploy. You'll get a link like `rant-duel.onrender.com`.

The free plan sleeps after about 15 minutes with no visitors, so the first visit after that takes ~30–50 seconds to load. Upgrade or use your Azure student credits when it gets busy.

## Connect your .rocks domain

In Render: **Settings → Custom Domains → Add** `yourdomain.rocks` and `www.yourdomain.rocks`. Render shows you the DNS records to add. Put those in Name.com under **My Domains → your domain → Manage DNS Records**. HTTPS is set up automatically.

## Safety built in

- 18+ notice and rules before entering
- Links, phone numbers and @handles are removed automatically
- Slurs from `blocked-words.js` are masked
- Report button on every screen. A report ends the duel instantly and is logged in the server logs (`[REPORT]` lines in Render's Logs tab)
- After reports from 3 different people, that person's IP is blocked
- Nothing is saved: rants disappear when the duel ends

Note: everything is kept in memory, so restarting the server clears bans and the daily duel counter. Adding a database (like Supabase) later would keep them, and would also allow a global leaderboard.
