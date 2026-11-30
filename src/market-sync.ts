import { join } from "node:path";
import { resolvePaths, type Paths } from "./config";
import { MarketCache, marketSources, type MarketPrice } from "./market";
import { eachLimited, readProviderModels } from "./datasources";
import { runMagpie } from "./magpie";
import { atomicWriteJson, nowIso, readJson } from "./util";

// The marketplace's price is what a call actually costs there, but magpie
// prices a provider by its vendor's (or models.dev's) list: for a marketplace
// channel the gateway's figure is the go-direct reference, several times what
// a request really pays. Every routing decision that weighs price — a group's
// routing=cheap, the Usage page's cost — reads magpie's own model prices, so
// the trusted-seller price is written into them: `magpie model price
// <provider>/<model> in,out,cache read,cache write`, one model at a time.
//
// Only a price that changed is written again (1% or $0.0001), so the steady
// state is a handful of writes a cycle. Models the market has no trusted
// offer for keep whatever price they had: the writer never invents one, and
// never resets a price it did not set.

export interface MarketSyncStatus {
  at: string;
  /** how many prices this run wrote */
  wrote: number;
  /** how many the channel has, in the market and exposed by the provider */
  total: number;
  providers: string[];
  error?: string;
}

interface SyncState {
  at: string;
  prices: Record<string, [number, number, number, number]>;
}

const STATE_FILE = "market-sync.json";
const EPS_REL = 0.01;
const EPS_ABS = 0.0001;
const WRITE_CONCURRENCY = 2;

function close(a: number, b: number): boolean {
  return Math.abs(a - b) <= Math.max(EPS_ABS, Math.abs(a) * EPS_REL);
}

function samePrice(written: [number, number, number, number] | undefined, price: MarketPrice): boolean {
  if (!written) return false;
  return close(written[0], price.input)
    && close(written[1], price.output)
    && close(written[2], price.cache_read)
    && close(written[3], price.cache_write);
}

function fmt(value: number): string {
  return String(Number(value.toFixed(8)));
}

export interface MarketSync {
  runNow: () => Promise<MarketSyncStatus>;
  status: () => MarketSyncStatus | null;
  stop: () => void;
}

/** Start the price writer: soon after the plugin host is up, then every
 * PARETO_SYNC_EVERY_MS (20 minutes default). PARETO_SYNC=off turns it off. */
export function startMarketSync(
  paths: Paths = resolvePaths(),
  bin: string,
  env: Record<string, string | undefined> = process.env,
  market: MarketCache = new MarketCache(env),
): MarketSync {
  let status: MarketSyncStatus | null = null;
  let running: Promise<MarketSyncStatus> | null = null;
  const stateFile = join(paths.stateDir, STATE_FILE);

  async function syncOnce(): Promise<MarketSyncStatus> {
    const sources = marketSources(env);
    const providers = sources.map(source => source.provider);
    if (!sources.length) {
      status = { at: nowIso(), wrote: 0, total: 0, providers: [] };
      return status;
    }
    const { byProvider } = await market.prices(paths);
    const state = (await readJson<SyncState>(stateFile)) ?? { at: "", prices: {} };
    const writes: Array<[string, MarketPrice]> = [];
    let total = 0;
    for (const source of sources) {
      const prices = byProvider.get(source.provider);
      if (!prices) continue;
      const models = readProviderModels(paths, source.provider);
      for (const model of models) {
        const price = prices.get(model.toLowerCase());
        if (!price) continue;
        total += 1;
        const key = `${source.provider}/${model}`;
        if (samePrice(state.prices[key], price)) continue;
        writes.push([key, price]);
      }
    }
    let wrote = 0;
    if (writes.length) {
      await eachLimited(writes, WRITE_CONCURRENCY, async ([key, price]) => {
        const values = `${fmt(price.input)},${fmt(price.output)},${fmt(price.cache_read)},${fmt(price.cache_write)}`;
        const result = await runMagpie(bin, ["model", "price", key, values], { timeoutMs: 30_000 });
        if (result.code !== 0) return;
        state.prices[key] = [price.input, price.output, price.cache_read, price.cache_write];
        wrote += 1;
      });
    }
    state.at = nowIso();
    await atomicWriteJson(stateFile, state).catch(() => {});
    status = { at: state.at, wrote, total, providers };
    return status;
  }

  function runNow(): Promise<MarketSyncStatus> {
    if (!running) {
      running = (async () => {
        try { return await syncOnce(); }
        catch (error: any) {
          status = { at: nowIso(), wrote: 0, total: 0, providers: marketSources(env).map(s => s.provider), error: error?.message ?? String(error) };
          return status;
        } finally {
          running = null;
        }
      })();
    }
    return running;
  }

  let timer: ReturnType<typeof setInterval> | null = null;
  let first: ReturnType<typeof setTimeout> | null = null;
  if ((env.PARETO_SYNC || "").toLowerCase() !== "off") {
    const every = Number(env.PARETO_SYNC_EVERY_MS ?? "") || 20 * 60_000;
    const firstDelay = Number(env.PARETO_SYNC_FIRST_MS ?? "") || 5_000;
    first = setTimeout(() => { void runNow(); }, firstDelay);
    timer = setInterval(() => { void runNow(); }, every);
  }

  return {
    runNow,
    status: () => status,
    stop: () => {
      if (first) clearTimeout(first);
      if (timer) clearInterval(timer);
    },
  };
}
