# Turf Host — Organizer Panel

One `index.html` (landing page, host signup/login, dashboard) plus one
Cloudflare Pages Function, `functions/api/chat.js`, that powers the
"Ask Turf Host" assistant in the dashboard.

## Deploy to Cloudflare Pages

The assistant needs the Function, and drag-and-drop uploads don't run
Functions. Deploy with Git or the command line.

**Option A: from a Git repo (recommended)**
1. Push this folder to a GitHub/GitLab repo.
2. Workers & Pages → Create → Pages → Connect to Git → pick the repo.
3. Framework preset: None. Build command: `npm install`. Build output directory: `/`.
4. Add the API key (see below), then redeploy.

**Option B: command line**
```
npm install
npx wrangler pages deploy . --project-name turfhost
```

**Option C: drag and drop.** Everything works except the assistant.

## Assistant setup (Claude API key)
1. Get an API key at https://platform.claude.com (API keys).
2. Pages project → Settings → Variables and Secrets → Add →
   Type: Secret, Name: `ANTHROPIC_API_KEY`, Value: your key.
   Set it for Production (and Preview if you use preview deploys).
3. Redeploy so the Function picks it up.

The key stays on Cloudflare; the browser never sees it.

Local test with the assistant:
```
npm install
echo "ANTHROPIC_API_KEY=sk-ant-..." > .dev.vars
npx wrangler pages dev .
```
(`.dev.vars` is git-ignored. Don't commit it.)

## How the assistant works
- Model: Claude Opus 5.5, low effort for fast replies, with prompt caching
  and server-side fallbacks enabled (if the model declines a request, the
  API retries it on a fallback model in the same call).
- The dashboard's data lives in the browser, so the tools run in the
  page: the Function sends the conversation to Claude, Claude asks for
  a tool (read data, create tournament, add team, approve/reject, mark
  paid, draw fixtures, next round, record score, add venue/sponsor,
  attach sponsor, open a page), the page runs it on the local data and
  sends the result back. Every tool input is validated before it
  touches data. The assistant cannot delete anything.

## Cost and abuse
`/api/chat` is a public endpoint that spends your API credits. The
Function limits request size and conversation length, but anyone who
finds the URL can call it. For anything beyond a hackathon demo, add
Cloudflare rate limiting (Security → WAF → Rate limiting rules on
`/api/chat`) or put the site behind Cloudflare Access, and set a monthly
spend limit in the Claude Console.

## Files
- `index.html` — the whole site.
- `functions/api/chat.js` — assistant backend (Cloudflare Pages Function).
- `package.json` — the Function's dependency (`@anthropic-ai/sdk`).
- `favicon.svg` — tab icon.
- `_headers` — security and caching headers.

## Note
Hackathon build: accounts and tournament data are saved in each
visitor's browser (localStorage). There is no shared database yet, so
data does not sync between devices or users.

## Deploy to Render

`server.js` is a small Node server that serves the site and runs the same
`functions/api/chat.js` handler, for hosts without Cloudflare Functions.
`render.yaml` is a Render Blueprint for it.

1. Render → New → Blueprint → pick this repo. Render reads `render.yaml`.
2. Enter `ANTHROPIC_API_KEY` when Render asks for it.
3. Health check: `/healthz`. Only `index.html` and `favicon.svg` are served as files.

Run the same server locally: `npm install`, then `npm start` (reads `PORT` and
`ANTHROPIC_API_KEY` from the environment).
