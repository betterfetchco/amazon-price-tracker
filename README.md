# Amazon Price Tracker

Track Amazon product prices and stock across `amazon.com`, `amazon.co.uk`, `amazon.com.au`, and more — with **zero servers**, **zero npm dependencies**, and **GitHub Actions** scheduling powered by [BetterFetch](https://betterfetch.co).

- **Structured Amazon JSON for 1 credit:** `asin`, `title`, `price`, `priceValue`, `currency`, `availability`, and `inStock` — no fragile CSS selectors to maintain.
- **0 credits on failures:** Blocked or timed-out fetches never deduct from your balance.
- **Git-backed price history:** Every run updates [`data/latest.json`](data/latest.json) and appends to [`data/history.csv`](data/history.csv).
- **Optional alerts:** Drop a Slack or Discord webhook URL in Secrets to get pinged on target price hits or restocks.

---

## 60-Second Setup (GitHub Actions — No Terminal Required)

1. **Create your copy:** Click **Use this template** (or **Fork**) at the top of this repo.
2. **Add your API key:** Get a free key at [betterfetch.co](https://betterfetch.co) (**1,500 free credits/month**), then add it under **Settings → Secrets and variables → Actions → New repository secret**:
   - `BETTERFETCH_API_KEY` = `bf_live_...`
   - *(Optional)* `ALERT_WEBHOOK_URL` = your Slack or Discord webhook URL
3. **Edit [`targets.json`](targets.json) and run:** Add your Amazon URLs, then open **Actions → Fetch Amazon Prices → Run workflow**.

By default, GitHub Actions checks your products every 6 hours and commits updates to `data/`.

---

## Local Quickstart

Requires **Node 20+** (no `npm install` needed).

```bash
# Option A: 1-click browser login (reuses ~/.betterfetch/credentials.json)
npx -y github:betterfetchco/betterfetch-mcp login
node fetch.mjs

# Option B: environment variable or .env file
cp .env.example .env
# add BETTERFETCH_API_KEY=bf_live_... to .env
node fetch.mjs
```

---

## Configuring `targets.json`

Edit [`targets.json`](targets.json) directly on GitHub or locally:

```json
[
  {
    "name": "Atomic Habits (Paperback)",
    "url": "https://www.amazon.com.au/dp/1847941834",
    "geo": "au",
    "targetPrice": 22.0,
    "alertOnRestock": true
  }
]
```

| Field | Required | Description |
|---|---|---|
| `name` | Yes | Friendly label shown in CSV, Job Summary, and alerts. |
| `url` | Yes | Any Amazon product URL (`/dp/...`, `/gp/product/...`, or `amzn.*` short link). |
| `geo` | No | Preferred egress country (`us`, `gb`, `au`). Defaults to the API's default geo. |
| `targetPrice` | No | Trigger an alert when `priceValue <= targetPrice`. |
| `alertOnRestock` | No | Set `true` to alert when an item moves from out-of-stock to in-stock. |

---

## Credit Math

On BetterFetch's **Free plan (1,500 credits/month, concurrency 3)**:

- **10 products** checked **4× per day** = ~1,200 credits/month → **$0/mo**
- Failed or blocked requests cost **0 credits**

Need more volume? See plans at [betterfetch.co/dashboard?tab=billing](https://betterfetch.co/dashboard?tab=billing).

## License

MIT
