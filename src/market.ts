import { resolvePaths, type Paths } from "./config";
import { fetchText } from "./util";

// Surplus Intelligence sells model calls on an open marketplace: each model has
// a reference (go-direct) price and a book of seller offers at a discount to
// it. magpie knows only the reference price — a provider's model price is its
// vendor's or models.dev's list — so the gateway's answer for a marketplace
// channel is the list, not what a request actually costs there.
//
// The marketplace publishes the truth as public JSON, no key needed:
//   GET /api/markets          every model: direct price, best live ask, live
//                             discounts (best, median, trusted), fills, latency
//   GET /api/markets/<model>  one model's order book: every offer cheapest
//                             first, and what recent fills actually paid
//   GET /api/markets/feed     settlements as they happen
// Prices there are micro-USD per 1M tokens (4_000_000 = $4/MTok).
//
// The chart draws the trusted-seller price: the deepest discount among
// trusted providers, against the direct reference — what magpie's default
// trusted-only routing would pay. Untrusted offers go deeper still; they are
// shown in the tooltip but are not what the chart plots.

export interface MarketPrice {
  input: number;
  output: number;
  cache_read: number;
  cache_write: number;
  /** the trusted offer's discount against the direct price, in percent */
  discount: number;
  /** the deepest live discount, trusted or not */
  liveDiscount: number | null;
  sellers: number;
  ttftMs: number | null;
}

export interface MarketFeed {
  /** fetched at, for the page's cache line */
  fetchedAt: string;
  /** provider id -> model id (as magpie names it) -> price */
  byProvider: Map<string, Map<string, MarketPrice>>;
}

const DEFAULT_URL = "https://api.surplusintelligence.ai/api/markets";
const MICRO = 1e6;

/** Which providers are marketplace channels, and where their public market
 * is. Surplus is the one known; PARETO_MARKET_URL (and -PROVIDERS, a comma
 * list) point the E2E at a fixture, or add a channel. */
export function marketSources(env: Record<string, string | undefined> = process.env): Array<{ provider: string; url: string }> {
  const url = (env.PARETO_MARKET_URL || DEFAULT_URL).trim();
  const providers = (env.PARETO_MARKET_PROVIDERS || "surplus-intelligence")
    .split(",")
    .map(item => item.trim())
    .filter(Boolean);
  if (!url) return [];
  return providers.map(provider => ({ provider, url }));
}

export function parseMarketFeed(raw: any, fetchedAt: string): MarketFeed {
  const rows = Array.isArray(raw?.markets) ? raw.markets : Array.isArray(raw?.data) ? raw.data : [];
  const byProvider = new Map<string, Map<string, MarketPrice>>();
  const models = new Map<string, MarketPrice>();
  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    const model = String(row.model ?? "").trim();
    if (!model) continue;
    const directIn = Number(row.direct_input_per_1m);
    const directOut = Number(row.direct_output_per_1m);
    const discountRaw = row.best_trusted_offer_discount_pct;
    const discount = discountRaw == null ? null : Number(discountRaw);
    const liveRaw = row.best_live_discount_pct;
    const liveDiscount = liveRaw == null ? null : Number(liveRaw);
    if (!Number.isFinite(directIn) || !Number.isFinite(directOut)) continue;
    if (directIn <= 0 || directOut <= 0) continue;
    // No trusted offer with a reference to compare against: nothing to plot.
    if (discount == null || !Number.isFinite(discount) || discount <= 0 || discount >= 100) continue;
    const factor = 1 - discount / 100;
    const input = (directIn / MICRO) * factor;
    const output = (directOut / MICRO) * factor;
    const bestRead = Number(row.best_cache_read_per_1m);
    const bestIn = Number(row.best_input_per_1m);
    const readRatio = Number.isFinite(bestRead) && Number.isFinite(bestIn) && bestIn > 0 && bestRead > 0 ? bestRead / bestIn : 1;
    const sellers = Number(row.num_sellers);
    const ttft = Number(row.ttft_p50_ms);
    const price: MarketPrice = {
      input,
      output,
      cache_read: input * Math.min(1, readRatio),
      // the market publishes no cache write: a token written costs what a
      // token read for the first time does, so the input price.
      cache_write: input,
      discount,
      liveDiscount: Number.isFinite(liveDiscount) ? liveDiscount : null,
      sellers: Number.isFinite(sellers) ? sellers : 0,
      ttftMs: Number.isFinite(ttft) ? ttft : null,
    };
    models.set(model.toLowerCase(), price);
  }
  byProvider.set("", models); // the caller names the provider
  return { fetchedAt, byProvider };
}

/** The feed for one marketplace channel, keyed by that channel's model ids. */
export async function fetchMarketFeed(paths: Paths, provider: string, url: string): Promise<MarketFeed> {
  void paths;
  const raw = JSON.parse(await fetchText(url));
  const feed = parseMarketFeed(raw, new Date().toISOString());
  const models = feed.byProvider.get("") ?? new Map<string, MarketPrice>();
  return { fetchedAt: feed.fetchedAt, byProvider: new Map([[provider, models]]) };
}

/** One fetch of every configured channel's feed, kept for a minute: the
 * marketplace caches its own answer for 30s. */
export class MarketCache {
  private feeds: MarketFeed[] = [];
  private at = 0;
  private loading: Promise<MarketFeed[]> | null = null;

  constructor(private env: Record<string, string | undefined> = process.env) {}

  async load(paths: Paths = resolvePaths(), maxAgeMs = 60_000): Promise<MarketFeed[]> {
    if (Date.now() - this.at < maxAgeMs && this.feeds.length) return this.feeds;
    if (this.loading) return await this.loading;
    this.loading = (async () => {
      const out: MarketFeed[] = [];
      for (const source of marketSources(this.env)) {
        try {
          out.push(await fetchMarketFeed(paths, source.provider, source.url));
        } catch {
          // A marketplace that is down costs the chart its prices, not itself.
        }
      }
      this.feeds = out;
      this.at = Date.now();
      return out;
    })();
    try { return await this.loading; } finally { this.loading = null; }
  }

  /** provider -> model (lower case) -> price, and when it was fetched */
  async prices(paths: Paths = resolvePaths()): Promise<{ byProvider: Map<string, Map<string, MarketPrice>>; fetchedAt: string }> {
    const feeds = await this.load(paths);
    const byProvider = new Map<string, Map<string, MarketPrice>>();
    let fetchedAt = "";
    for (const feed of feeds) {
      fetchedAt = fetchedAt || feed.fetchedAt;
      for (const [provider, models] of feed.byProvider) byProvider.set(provider, models);
    }
    return { byProvider, fetchedAt };
  }
}
