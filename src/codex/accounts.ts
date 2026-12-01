import { randomInt } from "node:crypto";
import { AccountStore } from "./store.ts";
import { Transport, UpstreamError } from "./transport.ts";
import { accountFromTokens, catalogSchema, usageSchema, type Account, type Catalog, type Tokens, type Usage } from "./schema.ts";
import { dirname, join } from "node:path";
import { SessionBindings } from "../session-bindings.ts";
import { resetCreditsSchema, consumeResetResultSchema, type ConsumeReset } from "./resets.ts";
import { tokenUsageSchema, type TokenUsage } from "./token-usage.ts";
import { catalogPrograms, hasCyberGrant, modelAccess, verifiedCyberAccess, type CyberAccess, type CyberProgram } from "./cyber.ts";

export class SelectionError extends Error {}
type AccessSelection = { cyber?: CyberProgram; keepAccount?: boolean };
const permanentRefreshCodes = new Set(["invalid_grant", "refresh_token_expired", "refresh_token_reused", "refresh_token_invalidated"]);

function permanentRefreshFailure(error: unknown) {
  if (!(error instanceof UpstreamError) || ![400, 401].includes(error.status)) return false;
  try {
    const body = JSON.parse(new TextDecoder().decode(error.body));
    return permanentRefreshCodes.has(typeof body.error === "string" ? body.error : body.error?.code);
  } catch { return false; }
}

export function usageAllowed(usage: Usage, model?: string) {
  // Percent is rounded presentation data; allowed is the backend's admission decision.
  if (usage.rate_limit?.allowed !== true) return false;
  return !model || !(usage.additional_rate_limits ?? []).some(limit =>
    limit.normal_model_slug === model && limit.rate_limit?.allowed === false);
}

export class Accounts {
  private readonly usageCache = new Map<string, { at: number; value: Usage }>();
  private readonly modelCache = new Map<string, { at: number; value: Catalog }>();
  private readonly tokenUsageCache = new Map<string, { at: number; value: TokenUsage | null }>();
  private readonly cyberCache = new Map<string, { expiresAt: number; value: Promise<CyberAccess> }>();
  private readonly limitedUntil = new Map<string, number>();
  readonly bindings: SessionBindings;
  constructor(readonly store: AccountStore, readonly transport: Transport) {
    this.bindings = new SessionBindings(join(dirname(store.path), ".session-bindings"), "codex");
  }

  async add(tokens: Tokens, name?: string) {
    const account = accountFromTokens(tokens, name);
    await this.store.update(data => {
      const existing = data.accounts.find(a => a.accountId === account.accountId);
      if (existing) {
        account.id = existing.id;
        account.name = name ?? existing.name;
        Object.assign(existing, account);
      } else data.accounts.push(account);
    });
    this.usageCache.delete(account.id);
    this.modelCache.delete(account.id);
    this.tokenUsageCache.delete(account.id);
    this.cyberCache.delete(account.id);
    this.limitedUntil.delete(account.id);
    return { id: account.id, name: account.name, accountId: account.accountId };
  }

  async remove(id: string) {
    const removed = await this.store.update(data => {
      const index = data.accounts.findIndex(account => account.id === id);
      if (index < 0) return false;
      data.accounts.splice(index, 1);
      return true;
    });
    if (removed) {
      this.usageCache.delete(id);
      this.modelCache.delete(id);
      this.tokenUsageCache.delete(id);
      this.cyberCache.delete(id);
      this.limitedUntil.delete(id);
    }
    return removed;
  }

  async token(id: string, rejectedToken?: string): Promise<Account> {
    const current = (await this.store.read()).accounts.find(a => a.id === id);
    if (!current || current.disabled) throw new Error("Account missing or disabled; sign in again");
    if (current.expiresAt > Date.now() + 60_000 && current.accessToken !== rejectedToken) return current;
    const result = await this.store.update(async data => {
      const account = data.accounts.find(a => a.id === id);
      if (!account || account.disabled) return { error: new Error("Account missing or disabled") };
      // Recheck after acquiring the cross-process lock: another process may have rotated it.
      if (account.expiresAt > Date.now() + 60_000 && account.accessToken !== rejectedToken) return { account };
      try {
        const updated = accountFromTokens(await this.transport.refresh(account.refreshToken), undefined, account);
        Object.assign(account, updated);
        return { account };
      } catch (error) {
        if (permanentRefreshFailure(error)) account.disabled = true;
        return { error };
      }
    });
    if ("error" in result) throw result.error;
    return result.account;
  }

  async authorized<T>(id: string, call: (account: Account) => Promise<T>): Promise<T> {
    const account = await this.token(id);
    try { return await call(account); }
    catch (error) {
      if (!(error instanceof UpstreamError) || error.status !== 401) throw error;
      return call(await this.token(id, account.accessToken));
    }
  }

  async usage(id: string, force = false) {
    const cached = this.usageCache.get(id);
    if (!force && cached && Date.now() - cached.at < 30_000) return cached.value;
    const value = usageSchema.parse(await this.authorized(id, account => this.transport.get(this.transport.endpoints.usage, account)));
    this.usageCache.set(id, { at: Date.now(), value });
    return value;
  }

  async models(id: string, force = false) {
    const cached = this.modelCache.get(id);
    if (!force && cached && Date.now() - cached.at < 300_000) return cached.value;
    const url = new URL(this.transport.endpoints.models);
    url.searchParams.set("client_version", this.transport.version);
    const value = catalogSchema.parse(await this.authorized(id, account => this.transport.get(url.toString(), account)));
    this.modelCache.set(id, { at: Date.now(), value });
    return value;
  }

  async tokenUsage(id: string) {
    const cached = this.tokenUsageCache.get(id);
    if (cached && Date.now() - cached.at < (cached.value ? 300_000 : 30_000)) return cached.value;
    try {
      const value = tokenUsageSchema.parse(await this.authorized(id, account =>
        this.transport.get(this.transport.endpoints.tokenUsage, account)));
      this.tokenUsageCache.set(id, { at: Date.now(), value });
      return value;
    } catch {
      // Profile availability is independent of inference quota and must not disable an account.
      this.tokenUsageCache.set(id, { at: Date.now(), value: null });
      return null;
    }
  }

  cyberAccess(id: string): Promise<CyberAccess> {
    const cached = this.cyberCache.get(id);
    if (cached && Date.now() < cached.expiresAt) return cached.value;
    const value = this.authorized(id, account => this.transport.get(this.transport.endpoints.verifiedAccess, account))
      .then(verifiedCyberAccess, (): CyberAccess => "unavailable")
      .then(access => {
        const entry = this.cyberCache.get(id);
        if (entry?.value === value) entry.expiresAt = Date.now() + (access === "unavailable" ? 30_000 : 300_000);
        return access;
      });
    this.cyberCache.set(id, { expiresAt: Infinity, value });
    return value;
  }

  async supportsCyber(id: string, model: string, cyber: CyberProgram) {
    if (!hasCyberGrant(await this.cyberAccess(id), cyber)) return false;
    const entry = (await this.models(id)).models.find(entry => entry.slug === model);
    return modelAccess(entry?.available_access_programs)?.cyber.includes(cyber) === true;
  }

  async resetCredits(id: string) {
    return resetCreditsSchema.parse(await this.authorized(id, account =>
      this.transport.get(this.transport.endpoints.resetCredits, account)));
  }

  async consumeReset(id: string, input: ConsumeReset) {
    const result = consumeResetResultSchema.parse(await this.authorized(id, account => this.transport.consumeReset(account, input)));
    this.invalidateUsage(id);
    // A confirmed reset removes the local exhaustion cooldown; selection still verifies fresh usage.
    if (result.code === "reset") this.limitedUntil.delete(id);
    return result;
  }

  async choose(model?: string, sessionId?: string, excluded: ReadonlySet<string> = new Set(),
    access: AccessSelection = {}) {
    if (sessionId && model) return this.bindings.select(sessionId, model, preferredId => {
      if (access.keepAccount && !preferredId)
        throw new SelectionError("Cannot identify the Codex account for this continuation; start a new chat");
      return this.pick(model, preferredId, excluded, access);
    });
    return this.pick(model, undefined, excluded, access);
  }

  private async pick(model?: string, preferredId?: string, excluded: ReadonlySet<string> = new Set(),
    { cyber, keepAccount }: AccessSelection = {}) {
    const accounts = (await this.store.read()).accounts.filter(account =>
      !account.disabled && !excluded.has(account.id) && (!keepAccount || preferredId === account.id));
    let preferredFailed = false;
    const candidates = await Promise.all(accounts.map(async account => {
      if ((this.limitedUntil.get(account.id) ?? 0) > Date.now()) return undefined;
      try {
        const usage = await this.usage(account.id);
        if (account.id === preferredId && typeof usage.rate_limit?.allowed !== "boolean")
          throw new SelectionError("Bound account quota is unknown");
        if (!usageAllowed(usage, model)) return undefined;
        if (model && cyber) {
          if (!await this.supportsCyber(account.id, model, cyber)) return undefined;
        } else if (model && !(await this.models(account.id)).models.some(m => m.slug === model)) return undefined;
        return account.id;
      } catch {
        preferredFailed ||= account.id === preferredId;
        console.warn(`[accounts] Cannot verify quota/model for ${account.id}; skipping`);
        return undefined;
      }
    }));
    if (preferredFailed) throw new SelectionError("Cannot verify the bound account quota/model");
    const eligible = candidates.filter((id): id is string => id !== undefined);
    if (!eligible.length) {
      if (keepAccount) throw new SelectionError("This chat’s account cannot serve the requested mode; start a new chat");
      if (cyber) throw new SelectionError(`No Codex account with verified ${cyber} access and available quota for this model`);
      throw new SelectionError("No account with verified available quota/model; check accounts usage");
    }
    if (preferredId && eligible.includes(preferredId)) return preferredId;
    return eligible[randomInt(eligible.length)]!;
  }

  invalidateUsage(id: string) { this.usageCache.delete(id); }

  limit(id: string, error: Record<string, unknown>, retryAfter?: string | null) {
    const reset = typeof error.resets_at === "number" ? error.resets_at * 1000 : NaN;
    const retry = retryAfter ? Number(retryAfter) * 1000 + Date.now() : NaN;
    // Only confirmed usage_limit_reached enters this short admission cooldown;
    // after it expires we still verify backend usage, never assume refill.
    this.limitedUntil.set(id, reset > Date.now() ? reset : retry > Date.now() ? retry : Date.now() + 60_000);
    this.invalidateUsage(id);
  }

  async status() {
    return (await this.store.read()).accounts.map(({ id, name, accountId, expiresAt, disabled }) =>
      ({ id, name, accountId, expiresAt, disabled }));
  }

  startRefresh() {
    let running = false;
    const timer = setInterval(async () => {
      if (running) return;
      running = true;
      try {
        for (const account of (await this.store.read()).accounts.filter(a => !a.disabled)) {
          try { await this.token(account.id); }
          catch { console.warn(`[codex] Token refresh failed for ${account.id}; login may be required`); }
        }
      } catch { console.warn("[codex] Cannot read accounts store"); }
      finally { running = false; }
    }, 30_000);
    timer.unref();
    return () => clearInterval(timer);
  }

  async catalog() {
    const accounts = (await this.store.read()).accounts.filter(a => !a.disabled);
    const models = new Map<string, Catalog["models"][number]>();
    const errors: { accountId: string; error: string }[] = [];
    const catalogs = await Promise.all(accounts.map(async account => {
      try {
        const catalog = await this.models(account.id);
        const advertisesDaybreak = catalog.models.some(model =>
          modelAccess(model.available_access_programs)?.cyber.some(program => program.startsWith("daybreak_")));
        const access = advertisesDaybreak ? await this.cyberAccess(account.id) : "none";
        return { catalog, access };
      } catch {
        errors.push({ accountId: account.id, error: "Catalog unavailable" });
        return undefined;
      }
    }));
    for (const result of catalogs) {
      if (!result) continue;
      for (const model of result.catalog.models) {
        const current = modelAccess(model.available_access_programs);
        const previous = modelAccess(models.get(model.slug)?.available_access_programs);
        models.set(model.slug, current || previous ? {
          ...model, available_access_programs: {
            ...previous, ...current,
            cyber: [...new Set([...(previous?.cyber ?? []), ...catalogPrograms(current?.cyber ?? [], result.access)])],
          },
        } : model);
      }
    }
    return { models: [...models.values()].sort((a, b) => a.slug.localeCompare(b.slug)), errors };
  }
}
