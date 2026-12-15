import { useState, useMemo } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { api, ApiError } from "@/api/client";
import { useAuth } from "@/contexts/auth-context";
import { Card } from "@/components/ui/card";
import { Select } from "@/components/ui/select";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { formatDateTime } from "@/lib/utils";
import { AppConnectionSetup } from "@/components/settings/app-connection-setup";
import { MailSettingsCard } from "@/components/settings/mail-settings";
import { LanguageSelect } from "@/components/ui/language-select";

// Map window keys (as returned by /admin/demo-spend) to hours so we can
// normalize spend to $/hour for cross-window comparison.
const DEMO_SPEND_WINDOWS: Array<{ value: string; label: string; hours?: number }> = [
  { value: "1h", label: "Last 1 hour", hours: 1 },
  { value: "2h", label: "Last 2 hours", hours: 2 },
  { value: "4h", label: "Last 4 hours", hours: 4 },
  { value: "12h", label: "Last 12 hours", hours: 12 },
  { value: "24h", label: "Last 24 hours", hours: 24 },
  { value: "7d", label: "Last 7 days", hours: 24 * 7 },
  { value: "30d", label: "Last 30 days", hours: 24 * 30 },
  { value: "this_month", label: "This month" },
  { value: "last_month", label: "Last month" },
  { value: "custom", label: "Custom range" },
];

function toDateInputValue(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function localDateRangeToTimestamps(fromDate: string, toDate: string): { fromTs: number; toTs: number } | null {
  const f = fromDate.split("-").map(Number);
  const t = toDate.split("-").map(Number);
  if (f.length !== 3 || t.length !== 3 || f.some(Number.isNaN) || t.some(Number.isNaN)) {
    return null;
  }
  const start = new Date(f[0], f[1] - 1, f[2], 0, 0, 0, 0).getTime() / 1000;
  const end = new Date(t[0], t[1] - 1, t[2], 23, 59, 59, 999).getTime() / 1000;
  if (end <= start) return null;
  return { fromTs: start, toTs: end };
}

function fmtUsd(v: number): string {
  if (v === 0) return "$0.00";
  if (v < 0.01) return `$${v.toFixed(4)}`;
  return `$${v.toFixed(2)}`;
}

function TokenSpendCard({ demoActive }: { demoActive: boolean }) {
  const { t } = useTranslation();
  const [windowKey, setWindowKey] = useState<string>("1h");
  const [customFrom, setCustomFrom] = useState<string>(() => {
    const d = new Date();
    d.setDate(d.getDate() - 7);
    return toDateInputValue(d);
  });
  const [customTo, setCustomTo] = useState<string>(() => toDateInputValue(new Date()));

  const isCustomMode =
    windowKey === "this_month" || windowKey === "last_month" || windowKey === "custom";

  const customRange = useMemo<{ fromTs: number; toTs: number; label: string } | null>(() => {
    if (!isCustomMode) return null;
    const now = new Date();
    if (windowKey === "this_month") {
      const start = new Date(now.getFullYear(), now.getMonth(), 1, 0, 0, 0, 0).getTime() / 1000;
      // Round to the current minute so queryKey stays stable between renders.
      const end = Math.ceil(now.getTime() / 60_000) * 60;
      return { fromTs: start, toTs: Math.max(end, start + 60), label: "this month" };
    }
    if (windowKey === "last_month") {
      const start = new Date(now.getFullYear(), now.getMonth() - 1, 1, 0, 0, 0, 0).getTime() / 1000;
      const end = new Date(now.getFullYear(), now.getMonth(), 0, 23, 59, 59, 999).getTime() / 1000;
      return { fromTs: start, toTs: end, label: "last month" };
    }
    const parsed = localDateRangeToTimestamps(customFrom, customTo);
    if (!parsed) return null;
    return { ...parsed, label: `${customFrom} – ${customTo}` };
  }, [isCustomMode, windowKey, customFrom, customTo]);

  const invalidCustomRange = windowKey === "custom" && customRange === null;

  const { data, isLoading, isFetching, error, refetch, dataUpdatedAt } = useQuery({
    queryKey: ["demo-spend", customRange?.fromTs ?? null, customRange?.toTs ?? null],
    queryFn: () =>
      api.getDemoSpend(
        customRange ? { from_ts: customRange.fromTs, to_ts: customRange.toTs } : undefined,
      ),
    enabled: !invalidCustomRange,
    placeholderData: (prev) => prev,
    // Refresh once a minute — demo spend changes slowly; no need to poll harder.
    refetchInterval: 60_000,
  });

  const windowSpec = DEMO_SPEND_WINDOWS.find((w) => w.value === windowKey)!;
  const activeWindow = isCustomMode ? data?.custom : data?.windows?.[windowKey];
  const activeHours = isCustomMode
    ? Math.max(data?.custom?.hours ?? (customRange ? (customRange.toTs - customRange.fromTs) / 3600 : 1), 1 / 3600)
    : (windowSpec.hours ?? 1);
  const rangePhrase = customRange
    ? (windowKey === "custom" ? `from ${customFrom} to ${customTo}` : `over ${customRange.label}`)
    : `over ${windowSpec.label.toLowerCase()}`;
  const demoCap = data?.caps?.global_hourly_usd ?? 0;
  // Average hourly demo spend over the selected range. This is the number that
  // matters for the cap (which is defined as $/hr), so normalizing by window
  // length lets the admin compare any range against the same threshold.
  const demoUsdPerHour = activeWindow ? activeWindow.demo_usd / activeHours : 0;
  const totalUsdPerHour = activeWindow ? activeWindow.total_usd / activeHours : 0;
  const capPct = demoCap > 0 ? Math.min(100, (demoUsdPerHour / demoCap) * 100) : 0;
  const capColor =
    capPct >= 90 ? "bg-red-500" : capPct >= 60 ? "bg-amber-500" : "bg-emerald-500";

  return (
    <Card title={t("settings.tokenSpendTitle")}>
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div className="max-w-lg text-sm text-gray-600">
          Cost and token usage from AI / LLM calls in this deployment, across
          all providers.
          {demoActive && (
            <>
              {" "}Only{" "}
              <span className="font-medium text-gray-900">public_manager</span>{" "}
              (demo) traffic counts against the demo cap; admin/manager sessions
              are included in the total.
            </>
          )}
        </div>
        <div className="flex flex-wrap items-end gap-2">
          <div className="w-48">
            <Select
              label="Time range"
              options={DEMO_SPEND_WINDOWS.map((w) => ({ value: w.value, label: w.label }))}
              value={windowKey}
              onChange={(e) => setWindowKey(e.target.value)}
            />
          </div>
          {windowKey === "custom" && (
            <>
              <div className="w-40">
                <Input
                  label="From"
                  type="date"
                  value={customFrom}
                  onChange={(e) => setCustomFrom(e.target.value)}
                />
              </div>
              <div className="w-40">
                <Input
                  label="To"
                  type="date"
                  value={customTo}
                  onChange={(e) => setCustomTo(e.target.value)}
                />
              </div>
            </>
          )}
          <button
            type="button"
            onClick={() => refetch()}
            disabled={isFetching || invalidCustomRange}
            title={
              dataUpdatedAt
                ? `Last updated ${new Date(dataUpdatedAt).toLocaleTimeString()}`
                : "Refresh now"
            }
            className="inline-flex h-[38px] items-center gap-1.5 rounded-md border border-gray-300 bg-white px-3 text-sm font-medium text-gray-700 shadow-sm hover:bg-gray-50 disabled:cursor-not-allowed disabled:opacity-60"
          >
            <svg
              xmlns="http://www.w3.org/2000/svg"
              viewBox="0 0 20 20"
              fill="currentColor"
              className={`h-4 w-4 ${isFetching ? "animate-spin" : ""}`}
            >
              <path
                fillRule="evenodd"
                d="M15.312 11.424a5.5 5.5 0 01-9.201 2.466l-.312-.311h2.433a.75.75 0 000-1.5H3.989a.75.75 0 00-.75.75v4.242a.75.75 0 001.5 0v-2.43l.31.31a7 7 0 0011.712-3.138.75.75 0 00-1.449-.39zm1.23-3.723a.75.75 0 00.219-.53V2.929a.75.75 0 00-1.5 0V5.36l-.31-.31A7 7 0 003.239 8.188a.75.75 0 101.448.389A5.5 5.5 0 0113.89 6.11l.311.31h-2.432a.75.75 0 000 1.5h4.243a.75.75 0 00.53-.219z"
                clipRule="evenodd"
              />
            </svg>
            {isFetching ? t("common.refreshing") : t("common.refresh")}
          </button>
        </div>
      </div>

      {invalidCustomRange && (
        <p className="mt-3 text-sm text-amber-700">
          Select a valid date range where the end date is on or after the start date.
        </p>
      )}
      {isLoading && <p className="mt-4 text-sm text-gray-500">Loading spend data...</p>}
      {error && (
        <p className="mt-4 text-sm text-red-600">
          Failed to load spend data: {(error as Error).message}
        </p>
      )}

      {!invalidCustomRange && activeWindow && (
        <div className="mt-5 space-y-5">
          {demoActive ? (
            /* Demo deployments: spend-against-cap is the number that matters. */
            <div>
              <div className="flex items-baseline justify-between">
                <div>
                  <div className="text-xs font-medium uppercase tracking-wide text-gray-500">
                    Demo spend (avg/hr {rangePhrase})
                  </div>
                  <div className="mt-1 text-2xl font-semibold text-gray-900">
                    {fmtUsd(demoUsdPerHour)}
                    <span className="ml-2 text-sm font-normal text-gray-500">
                      / {fmtUsd(demoCap)} hourly cap
                    </span>
                  </div>
                </div>
                <div className="text-right">
                  <div className="text-xs font-medium uppercase tracking-wide text-gray-500">
                    Total (all roles)
                  </div>
                  <div className="mt-1 text-lg font-semibold text-gray-700">
                    {fmtUsd(activeWindow.total_usd)}
                    <span className="ml-1 text-xs font-normal text-gray-500">
                      ({fmtUsd(totalUsdPerHour)}/hr)
                    </span>
                  </div>
                </div>
              </div>
              <div className="mt-2 h-2 w-full overflow-hidden rounded-full bg-gray-100">
                <div className={`h-full ${capColor} transition-all`} style={{ width: `${capPct}%` }} />
              </div>
              <div className="mt-1 text-xs text-gray-400">
                {capPct.toFixed(0)}% of the hourly cap
                {capPct >= 100 && " — demo visitors are currently blocked"}
              </div>
            </div>
          ) : (
            /* Normal deployments: total LLM spend is the useful headline. */
            <div>
              <div className="text-xs font-medium uppercase tracking-wide text-gray-500">
                Total spend (avg/hr {rangePhrase})
              </div>
              <div className="mt-1 text-2xl font-semibold text-gray-900">
                {fmtUsd(totalUsdPerHour)}
                <span className="ml-2 text-sm font-normal text-gray-500">
                  ({fmtUsd(activeWindow.total_usd)} {rangePhrase})
                </span>
              </div>
            </div>
          )}

          {/* Stats grid */}
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            {demoActive ? (
              <Stat label="Demo spend" value={fmtUsd(activeWindow.demo_usd)} />
            ) : (
              <Stat label="Cost" value={fmtUsd(activeWindow.total_usd)} />
            )}
            <Stat label="Calls" value={activeWindow.call_count.toLocaleString()} />
            <Stat label="Unique IPs" value={activeWindow.unique_ips.toLocaleString()} />
            <Stat
              label="Tokens (in/out)"
              value={`${activeWindow.prompt_tokens.toLocaleString()} / ${activeWindow.completion_tokens.toLocaleString()}`}
            />
          </div>

          {/* Provider breakdown */}
          {Object.keys(activeWindow.by_provider).length > 0 && (
            <div>
              <div className="mb-2 text-xs font-medium uppercase tracking-wide text-gray-500">
                By provider
              </div>
              <div className="overflow-hidden rounded-md border border-gray-200">
                <table className="w-full text-sm">
                  <thead className="bg-gray-50 text-xs uppercase tracking-wide text-gray-500">
                    <tr>
                      <th className="px-3 py-2 text-left font-medium">Provider</th>
                      <th className="px-3 py-2 text-right font-medium">Cost</th>
                      <th className="px-3 py-2 text-right font-medium">Calls</th>
                      <th className="px-3 py-2 text-right font-medium">Prompt tok</th>
                      <th className="px-3 py-2 text-right font-medium">Completion tok</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-gray-100">
                    {Object.entries(activeWindow.by_provider).map(([provider, row]) => (
                      <tr key={provider}>
                        <td className="px-3 py-2 font-medium text-gray-900">{provider}</td>
                        <td className="px-3 py-2 text-right tabular-nums">{fmtUsd(row.cost_usd)}</td>
                        <td className="px-3 py-2 text-right tabular-nums">{row.call_count.toLocaleString()}</td>
                        <td className="px-3 py-2 text-right tabular-nums">{row.prompt_tokens.toLocaleString()}</td>
                        <td className="px-3 py-2 text-right tabular-nums">{row.completion_tokens.toLocaleString()}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {/* Top IPs — fixed at 24h window regardless of selector, since that's
              what the backend returns and it's the most useful abuse-detection lens */}
          {data && data.top_ips_24h.length > 0 && (
            <div>
              <div className="mb-2 text-xs font-medium uppercase tracking-wide text-gray-500">
                Top 10 IPs (last 24 hours)
              </div>
              <div className="overflow-hidden rounded-md border border-gray-200">
                <table className="w-full text-sm">
                  <thead className="bg-gray-50 text-xs uppercase tracking-wide text-gray-500">
                    <tr>
                      <th className="px-3 py-2 text-left font-medium">IP</th>
                      <th className="px-3 py-2 text-left font-medium">Role</th>
                      <th className="px-3 py-2 text-right font-medium">Cost</th>
                      <th className="px-3 py-2 text-right font-medium">Calls</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-gray-100">
                    {data.top_ips_24h.map((row, i) => (
                      <tr key={`${row.ip}-${row.role ?? ""}-${i}`}>
                        <td className="px-3 py-2 font-mono text-xs text-gray-900">{row.ip}</td>
                        <td className="px-3 py-2 text-gray-600">{row.role ?? "—"}</td>
                        <td className="px-3 py-2 text-right tabular-nums">{fmtUsd(row.cost_usd)}</td>
                        <td className="px-3 py-2 text-right tabular-nums">{row.call_count.toLocaleString()}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </div>
      )}
    </Card>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-md bg-gray-50 px-3 py-2">
      <div className="text-xs font-medium uppercase tracking-wide text-gray-500">{label}</div>
      <div className="mt-0.5 text-sm font-semibold tabular-nums text-gray-900">{value}</div>
    </div>
  );
}

function ChangePasswordCard() {
  const { t } = useTranslation();
  const { user } = useAuth();
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [confirm, setConfirm] = useState("");
  const [error, setError] = useState("");
  const [done, setDone] = useState(false);

  const mut = useMutation({
    mutationFn: () => api.authChangePassword(current, next),
    onSuccess: () => {
      setDone(true);
      setError("");
      setCurrent("");
      setNext("");
      setConfirm("");
      setTimeout(() => setDone(false), 4000);
    },
    onError: (e) => setError(e instanceof ApiError ? e.message : t("login.registrationFailed")),
  });

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    setError("");
    setDone(false);
    if (next !== confirm) {
      setError(t("login.passwordsNoMatch"));
      return;
    }
    if (next.length < 6) {
      setError(t("login.passwordTooShort"));
      return;
    }
    mut.mutate();
  };

  return (
    <Card title={t("settings.passwordTitle")}>
      <form onSubmit={submit} className="max-w-sm space-y-3">
        {/* Hidden username anchor: lets password managers (1Password, etc.)
            associate the saved login so they fill/save against the right
            account. 1Password recommends a real text input hidden with
            display:none rather than the `hidden` attribute. */}
        <input
          type="text"
          name="username"
          id="username"
          autoComplete="username"
          value={user?.email || ""}
          readOnly
          tabIndex={-1}
          aria-hidden="true"
          style={{ display: "none" }}
        />
        <Input
          label={t("settings.currentPassword")}
          id="current-password"
          name="current-password"
          type="password"
          autoComplete="current-password"
          value={current}
          onChange={(e) => setCurrent(e.target.value)}
          required
        />
        <Input
          label={t("settings.newPassword")}
          id="new-password"
          name="new-password"
          type="password"
          autoComplete="new-password"
          value={next}
          onChange={(e) => setNext(e.target.value)}
          required
        />
        <Input
          label={t("settings.confirmNewPassword")}
          id="confirm-password"
          name="confirm-password"
          type="password"
          autoComplete="new-password"
          value={confirm}
          onChange={(e) => setConfirm(e.target.value)}
          required
        />
        {error && <p className="text-sm text-red-600">{error}</p>}
        {done && <p className="text-sm text-green-700">{t("settings.passwordChanged")}</p>}
        <Button type="submit" disabled={mut.isPending || !current || !next || !confirm}>
          {mut.isPending ? t("settings.changingPassword") : t("settings.changePassword")}
        </Button>
      </form>
    </Card>
  );
}

function SetPasswordCard() {
  const { t } = useTranslation();
  const { user, refreshUser } = useAuth();
  const [next, setNext] = useState("");
  const [confirm, setConfirm] = useState("");
  const [error, setError] = useState("");
  const [done, setDone] = useState(false);

  const mut = useMutation({
    mutationFn: () => api.authSetPassword(next),
    onSuccess: async () => {
      setDone(true);
      setError("");
      setNext("");
      setConfirm("");
      // Flip the card to "Change Password" now that a password exists.
      await refreshUser();
    },
    onError: (e) => setError(e instanceof ApiError ? e.message : t("login.registrationFailed")),
  });

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    setError("");
    setDone(false);
    if (next !== confirm) {
      setError(t("login.passwordsNoMatch"));
      return;
    }
    if (next.length < 6) {
      setError(t("login.passwordTooShort"));
      return;
    }
    mut.mutate();
  };

  return (
    <Card title={t("settings.setPasswordTitle")}>
      <p className="mb-3 max-w-lg text-sm text-gray-600">{t("settings.setPasswordBody")}</p>
      <form onSubmit={submit} className="max-w-sm space-y-3">
        {/* Hidden username anchor so password managers save against the account. */}
        <input
          type="text"
          name="username"
          autoComplete="username"
          value={user?.email || ""}
          readOnly
          tabIndex={-1}
          aria-hidden="true"
          style={{ display: "none" }}
        />
        <Input
          label={t("settings.newPassword")}
          id="new-password"
          name="new-password"
          type="password"
          autoComplete="new-password"
          value={next}
          onChange={(e) => setNext(e.target.value)}
          required
        />
        <Input
          label={t("settings.confirmNewPassword")}
          id="confirm-password"
          name="confirm-password"
          type="password"
          autoComplete="new-password"
          value={confirm}
          onChange={(e) => setConfirm(e.target.value)}
          required
        />
        {error && <p className="text-sm text-red-600">{error}</p>}
        {done && <p className="text-sm text-green-700">{t("settings.passwordSet")}</p>}
        <Button type="submit" disabled={mut.isPending || !next || !confirm}>
          {mut.isPending ? t("settings.changingPassword") : t("settings.setPassword")}
        </Button>
      </form>
    </Card>
  );
}

function LinkedAccountsCard() {
  const { t } = useTranslation();

  const { data: setup } = useQuery({
    queryKey: ["auth-setup-status"],
    queryFn: () => api.authSetupStatus(),
  });
  const { data: identities } = useQuery({
    queryKey: ["oauth-identities"],
    queryFn: () => api.oauthListIdentities(),
  });

  const providers = setup?.oauth_providers ?? [];
  if (providers.length === 0) return null; // no social login configured on this deployment

  const linked = new Set((identities ?? []).map((i) => i.provider));

  return (
    <Card title={t("settings.linkedAccountsTitle")}>
      <p className="text-sm text-gray-600">{t("settings.linkedAccountsBody")}</p>
      <div className="mt-3 space-y-2">
        {providers.map((p) => {
          const label = p.charAt(0).toUpperCase() + p.slice(1);
          const isLinked = linked.has(p);
          return (
            <div key={p} className="flex items-center justify-between rounded-md border border-gray-200 px-3 py-2">
              <span className="text-sm font-medium text-gray-900">{label}</span>
              {isLinked ? (
                <span className="inline-flex items-center gap-1.5 text-sm text-green-700">
                  <span className="inline-block h-2 w-2 rounded-full bg-green-500" />
                  {t("settings.linked")}
                </span>
              ) : (
                <button
                  type="button"
                  onClick={() => { window.location.href = api.oauthLoginUrl(p, { link: true }); }}
                  className="rounded-md border border-gray-300 bg-white px-3 py-1 text-sm font-medium text-gray-700 hover:bg-gray-50"
                >
                  {t("settings.linkProvider", { provider: label })}
                </button>
              )}
            </div>
          );
        })}
      </div>
    </Card>
  );
}

// Self-service API keys: every key belongs to its creator and can never act
// above the owner's live role (the picked role is only a CAP). Non-admins see
// and manage their own keys; admins see everyone's.
function ApiKeysSection({ ownRole }: { ownRole: string }) {
  const { t } = useTranslation();
  const { user: me } = useAuth();
  const queryClient = useQueryClient();
  const [confirm, setConfirm] = useState<
    null | { id: string; action: "revoke" | "delete"; owner: string; keyName: string }
  >(null);

  const { data: keys } = useQuery({
    queryKey: ["api-keys"],
    queryFn: () => api.getApiKeys(),
  });

  const revokeMut = useMutation({
    mutationFn: (id: string) => api.revokeApiKey(id),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["api-keys"] }),
  });

  const deleteMut = useMutation({
    mutationFn: (id: string) => api.deleteApiKey(id),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["api-keys"] }),
  });

  type Key = NonNullable<typeof keys>[number];
  const isMine = (k: Key) => k.is_mine ?? (k.user === me?.name);
  const ownerLabel = (k: Key) =>
    k.owner_full_name || k.owner_email || k.user || t("settings.chatApiUnknownUser");

  // Group keys by owner: your own first, then each other user alphabetically.
  const groups = useMemo(() => {
    const byOwner = new Map<
      string,
      { label: string; sublabel?: string; isMine: boolean; keys: Key[] }
    >();
    for (const k of keys ?? []) {
      const mine = k.is_mine ?? (k.user === me?.name);
      const gid = mine ? "__me__" : k.user ?? "__unknown__";
      if (!byOwner.has(gid)) {
        byOwner.set(gid, {
          label: mine
            ? t("settings.chatApiYourKeys")
            : k.owner_full_name || k.owner_email || k.user || t("settings.chatApiUnknownUser"),
          sublabel: mine ? undefined : k.owner_email ?? undefined,
          isMine: mine,
          keys: [],
        });
      }
      byOwner.get(gid)!.keys.push(k);
    }
    return Array.from(byOwner.values()).sort((a, b) =>
      a.isMine ? -1 : b.isMine ? 1 : a.label.localeCompare(b.label),
    );
  }, [keys, me, t]);

  const runAction = (id: string, action: "revoke" | "delete") => {
    if (action === "revoke") revokeMut.mutate(id);
    else deleteMut.mutate(id);
  };

  // A destructive action on someone else's key must be confirmed first.
  const act = (k: Key, action: "revoke" | "delete") => {
    if (isMine(k)) {
      runAction(k.id, action);
    } else {
      setConfirm({ id: k.id, action, owner: ownerLabel(k), keyName: k.name });
    }
  };

  return (
    <div className="space-y-5">
      <AppConnectionSetup ownRole={ownRole} />
      <div className="flex items-center justify-between border-t border-line pt-5">
        <h3 className="font-semibold text-fg">{t("connections.existing")}</h3>
        <Button variant="ghost" size="sm" onClick={() => queryClient.invalidateQueries({ queryKey: ["api-keys"] })}>{t("connections.refresh")}</Button>
      </div>
      {ownRole === "admin" && (
        <p className="mb-3 text-xs text-fg-muted">{t("settings.chatApiAdminAllNote")}</p>
      )}

      {groups.length > 0 ? (
        <div className="mb-4 space-y-4">
          {groups.map((g) => (
            <div key={g.label}>
              <div className="mb-1.5 flex items-baseline gap-2">
                <span className="text-xs font-semibold text-fg">{g.label}</span>
                {g.isMine ? (
                  <Badge variant="default">{t("settings.chatApiYouBadge")}</Badge>
                ) : (
                  g.sublabel && <span className="text-xs text-fg-muted">{g.sublabel}</span>
                )}
              </div>
              <ul className="divide-y divide-line rounded-lg ring-1 ring-line">
                {g.keys.map((k) => (
                  <li
                    key={k.id}
                    className="flex items-center justify-between gap-3 px-3 py-2 text-sm"
                  >
                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        <span className="truncate font-medium text-fg">{k.name}</span>
                        <Badge variant="secondary">{k.role}</Badge>
                        {k.revoked && (
                          <Badge variant="danger">{t("settings.chatApiRevoked")}</Badge>
                        )}
                      </div>
                      <span className="text-xs text-fg-muted">{k.app_type === "oauth" ? t("connections.signIn") : k.app_type === "claude_code" ? "Claude Code CLI" : k.app_type === "codex" ? "Codex CLI" : t("connections.apiKey")} · {k.app_type === "oauth" ? "OAuth" : `${k.key_prefix}…`}</span>
                      <p className="mt-1 text-xs text-fg-muted">{t("connections.lastUsed")}: {k.last_used_at ? formatDateTime(k.last_used_at) : t("connections.notUsed")}</p>
                    </div>
                    <button
                      className="shrink-0 text-xs font-medium text-red-600 hover:underline disabled:opacity-50"
                      onClick={() => act(k, k.revoked ? "delete" : "revoke")}
                      disabled={revokeMut.isPending || deleteMut.isPending}
                    >
                      {k.revoked ? t("settings.chatApiDelete") : t("settings.chatApiRevoke")}
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </div>
      ) : (
        <p className="mb-4 text-xs text-fg-muted">{t("settings.chatApiNoKeys")}</p>
      )}

      {confirm && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4"
          onClick={() => setConfirm(null)}
        >
          <div
            className="w-full max-w-sm rounded-xl border border-line bg-surface p-5 shadow-xl"
            role="dialog"
            aria-modal="true"
            onClick={(e) => e.stopPropagation()}
          >
            <h3 className="text-sm font-semibold text-fg">{t("settings.chatApiConfirmTitle")}</h3>
            <p className="mt-2 text-xs text-fg-muted">
              {t(
                confirm.action === "revoke"
                  ? "settings.chatApiConfirmRevokeBody"
                  : "settings.chatApiConfirmDeleteBody",
                { name: confirm.owner, key: confirm.keyName },
              )}
            </p>
            <div className="mt-4 flex justify-end gap-2">
              <Button variant="secondary" size="sm" onClick={() => setConfirm(null)}>
                {t("common.cancel")}
              </Button>
              <Button
                variant="danger"
                size="sm"
                onClick={() => {
                  runAction(confirm.id, confirm.action);
                  setConfirm(null);
                }}
              >
                {confirm.action === "revoke"
                  ? t("settings.chatApiRevoke")
                  : t("settings.chatApiDelete")}
              </Button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

function ApiToggleRow({
  enabled,
  onToggle,
  body,
  statusOn,
  statusOff,
}: {
  enabled: boolean;
  onToggle: () => void;
  body: string;
  statusOn: string;
  statusOff: string;
}) {
  const { t } = useTranslation();
  return (
    <div className="flex items-center justify-between">
      <div>
        <p className="text-sm text-gray-700">{body}</p>
        <p className="mt-1 text-xs text-gray-400">{enabled ? statusOn : statusOff}</p>
      </div>
      <button
        onClick={onToggle}
        className={`ml-4 shrink-0 rounded-full px-4 py-1.5 text-sm font-medium ${
          enabled
            ? "bg-red-50 text-red-700 hover:bg-red-100"
            : "bg-green-50 text-green-700 hover:bg-green-100"
        }`}
      >
        {enabled ? t("common.disable") : t("common.enable")}
      </button>
    </div>
  );
}

// The Chat API (POST /api/v1/chat) and the REST API (/api/documents, /api/masters, …)
// are two surfaces authenticated by the SAME per-user Bearer keys, toggled
// independently. MCP shares the REST switch and also supports OAuth grants.
// Keep setup visible when disabled so it can explain the required switch.
function ApiAccessCard({
  chatEnabled,
  restEnabled,
  onToggleChat,
  onToggleRest,
  ownRole,
}: {
  chatEnabled: boolean;
  restEnabled: boolean;
  onToggleChat: () => void;
  onToggleRest: () => void;
  ownRole: string;
}) {
  const { t } = useTranslation();
  // Which surface a pending "turn off" confirm applies to. Enabling is harmless
  // (go straight through); disabling cuts off live callers, so confirm first —
  // keys are preserved either way, requests just start failing.
  const [confirmOff, setConfirmOff] = useState<null | "chat" | "rest">(null);

  return (
    <Card title={t("settings.apiTitle")}>
      <div className="space-y-4">
        <ApiToggleRow
          enabled={chatEnabled}
          onToggle={() => (chatEnabled ? setConfirmOff("chat") : onToggleChat())}
          body={t("settings.chatApiBody")}
          statusOn={t("settings.chatApiEnabled")}
          statusOff={t("settings.chatApiDisabled")}
        />
        <div className="border-t border-gray-100" />
        <ApiToggleRow
          enabled={restEnabled}
          onToggle={() => (restEnabled ? setConfirmOff("rest") : onToggleRest())}
          body={t("settings.restApiBody")}
          statusOn={t("settings.restApiEnabled")}
          statusOff={t("settings.restApiDisabled")}
        />
      </div>

      <div className="mt-4 border-t border-line pt-4">
        <ApiKeysSection ownRole={ownRole} />
      </div>

      {confirmOff && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4"
          onClick={() => setConfirmOff(null)}
        >
          <div
            className="w-full max-w-md rounded-xl border border-line bg-surface p-6 shadow-xl"
            role="dialog"
            aria-modal="true"
            onClick={(e) => e.stopPropagation()}
          >
            <h3 className="text-base font-semibold text-fg">
              {confirmOff === "chat"
                ? t("settings.chatApiDeactivateTitle")
                : t("settings.restApiDeactivateTitle")}
            </h3>
            <p className="mt-3 text-sm text-fg-muted">
              {confirmOff === "chat"
                ? t("settings.chatApiDeactivateBody")
                : t("settings.restApiDeactivateBody")}
            </p>
            <div className="mt-6 flex justify-end gap-2">
              <Button variant="secondary" size="sm" onClick={() => setConfirmOff(null)}>
                {t("common.cancel")}
              </Button>
              <Button
                variant="danger"
                size="sm"
                onClick={() => {
                  if (confirmOff === "chat") onToggleChat();
                  else onToggleRest();
                  setConfirmOff(null);
                }}
              >
                {t("settings.chatApiDeactivateConfirm")}
              </Button>
            </div>
          </div>
        </div>
      )}
    </Card>
  );
}

export default function SettingsPage() {
  const { user } = useAuth();
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const isAdmin = user?.role === "admin";

  const { data: settings, isLoading } = useQuery({
    queryKey: ["settings"],
    queryFn: () => api.getSettings(),
  });

  const settingsMut = useMutation({
    mutationFn: (data: Record<string, string>) => api.updateSettings(data),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["settings"] });
      queryClient.invalidateQueries({ queryKey: ["connection-status"] });
    },
  });

  const { data: pubStatus } = useQuery({
    queryKey: ["public-manager"],
    queryFn: () => api.getPublicManagerStatus(),
  });

  const { data: health } = useQuery({
    queryKey: ["health"],
    queryFn: () => api.getHealth(),
    staleTime: Infinity, // version only changes on deploy
  });

  const [showConfirm, setShowConfirm] = useState(false);

  const createPubMut = useMutation({
    mutationFn: () => api.createPublicManager(),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["public-manager"] });
      setShowConfirm(false);
    },
  });

  const removePubMut = useMutation({
    mutationFn: () => api.removePublicManager(),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["public-manager"] }),
  });

  if (isLoading) return <p className="text-gray-500">{t("common.loading")}</p>;

  return (
    <div className="space-y-6">
      <Card title={t("language.title")}>
        <div className="flex flex-wrap items-end gap-4">
          <div className="w-64">
            <LanguageSelect />
          </div>
        </div>
        <p className="mt-2 text-xs text-gray-400">{t("language.help")}</p>
      </Card>

      {/* Personal account — every signed-in user can change their own password
          (the shared public_manager demo account has none). */}
      {/* Password-less (social-login-only) users get "Set a password"; everyone
          else keeps "Change Password". has_password === false is the only case
          that hides Change Password, so an unknown value stays safe. */}
      {user?.role !== "public_manager" &&
        (user?.has_password === false ? <SetPasswordCard /> : <ChangePasswordCard />)}
      {user?.role !== "public_manager" && <LinkedAccountsCard />}

      <Card title={t("settings.pdfTitle")}>
        <div className="flex flex-wrap items-end gap-4">
          {isAdmin ? (
            <Select
              label={t("settings.pageSize")}
              options={["A4", "letter"]}
              value={settings?.pdf_page_size || "A4"}
              onChange={(e) => settingsMut.mutate({ pdf_page_size: e.target.value })}
            />
          ) : (
            <div>
              <div className="text-xs font-medium text-gray-500 mb-1">{t("settings.pageSize")}</div>
              <div className="text-sm text-gray-900">{settings?.pdf_page_size || "A4"}</div>
            </div>
          )}
        </div>
        <p className="mt-2 text-xs text-gray-400">
          {t("settings.pdfHelp")}
        </p>
      </Card>

      <Card title={t("settings.openingTitle")}>
        <div className="flex items-center justify-between">
          <div>
            <p className="text-sm text-gray-700">
              {t("settings.openingBody")}
            </p>
            <p className="mt-1 text-xs text-gray-400">
              {settings?.opening_balances_enabled === "1"
                ? t("settings.openingEnabled")
                : t("settings.openingDisabled")}
            </p>
          </div>
          {isAdmin && (
            <button
              onClick={() => settingsMut.mutate({
                opening_balances_enabled: settings?.opening_balances_enabled === "1" ? "0" : "1",
              })}
              className={`ml-4 shrink-0 rounded-full px-4 py-1.5 text-sm font-medium ${
                settings?.opening_balances_enabled === "1"
                  ? "bg-red-50 text-red-700 hover:bg-red-100"
                  : "bg-green-50 text-green-700 hover:bg-green-100"
              }`}
            >
              {settings?.opening_balances_enabled === "1" ? t("common.disable") : t("common.enable")}
            </button>
          )}
        </div>
      </Card>

      <Card title={t("settings.signupTitle")}>
        <div className="flex items-center justify-between">
          <div>
            <p className="text-sm text-gray-700">
              {t("settings.signupBody")}
            </p>
            <p className="mt-1 text-xs text-gray-400">
              {settings?.allow_public_signup === "1"
                ? t("settings.signupEnabled")
                : t("settings.signupDisabled")}
            </p>
          </div>
          {isAdmin && (
            <button
              onClick={() => settingsMut.mutate({
                allow_public_signup: settings?.allow_public_signup === "1" ? "0" : "1",
              })}
              className={`ml-4 shrink-0 rounded-full px-4 py-1.5 text-sm font-medium ${
                settings?.allow_public_signup === "1"
                  ? "bg-red-50 text-red-700 hover:bg-red-100"
                  : "bg-green-50 text-green-700 hover:bg-green-100"
              }`}
            >
              {settings?.allow_public_signup === "1" ? t("common.disable") : t("common.enable")}
            </button>
          )}
        </div>
      </Card>

      {isAdmin && (
        <ApiAccessCard
          chatEnabled={settings?.chat_api_enabled === "1"}
          restEnabled={settings?.rest_api_enabled === "1"}
          ownRole={user?.role ?? "viewer"}
          onToggleChat={() =>
            settingsMut.mutate({
              chat_api_enabled: settings?.chat_api_enabled === "1" ? "0" : "1",
            })
          }
          onToggleRest={() =>
            settingsMut.mutate({
              rest_api_enabled: settings?.rest_api_enabled === "1" ? "0" : "1",
            })
          }
        />
      )}

      {/* Self-service API keys for non-admins: keys are personal (bound to the
          creator, capped at their role), so every real user manages their own
          here. Admins get the same section inside the Chat API card above. */}
      {!isAdmin && user?.role !== "public_manager" && (
        <Card title={t("settings.chatApiKeysTitle")}>
          <p className="mb-3 text-sm text-gray-700">{t("settings.chatApiPersonal")}</p>
          <ApiKeysSection ownRole={user?.role ?? "viewer"} />
        </Card>
      )}

      {isAdmin && <MailSettingsCard />}

      {isAdmin && <TokenSpendCard demoActive={!!pubStatus?.active} />}

      {/* Public Manager / Demo Mode — kept last: it's the most consequential
          toggle (opens the whole app to anonymous demo access). */}
      {isAdmin && (
        <Card title={t("settings.publicTitle")}>
          {pubStatus?.active ? (
            <div>
              <div className="flex items-center gap-2">
                <span className="inline-block h-2 w-2 rounded-full bg-green-500" />
                <span className="text-sm font-medium text-green-800">{t("settings.publicActive")}</span>
              </div>
              <p className="mt-2 text-sm text-gray-600">
                {t("settings.publicActiveBody")}
              </p>
              <button
                onClick={() => removePubMut.mutate()}
                disabled={removePubMut.isPending}
                className="mt-3 rounded-lg bg-gray-100 px-4 py-2 text-sm font-medium text-gray-700 hover:bg-gray-200"
              >
                {removePubMut.isPending ? t("settings.disabling") : t("settings.disablePublic")}
              </button>
            </div>
          ) : (
            <div>
              <p className="text-sm text-gray-600">
                {t("settings.publicInactiveBody")}
              </p>
              {!showConfirm ? (
                <button
                  onClick={() => setShowConfirm(true)}
                  className="mt-3 rounded-lg bg-red-600 px-4 py-2 text-sm font-medium text-white hover:bg-red-700"
                >
                  {t("settings.enablePublic")}
                </button>
              ) : (
                <div className="mt-3 rounded-lg border border-red-200 bg-red-50 p-4">
                  <p className="text-sm font-medium text-red-800">{t("common.areYouSure")}</p>
                  <p className="mt-1 text-xs text-red-600">
                    {t("settings.enableWarning")}
                  </p>
                  <div className="mt-3 flex gap-2">
                    <button
                      onClick={() => createPubMut.mutate()}
                      disabled={createPubMut.isPending}
                      className="rounded-lg bg-red-600 px-4 py-1.5 text-sm font-medium text-white hover:bg-red-700"
                    >
                      {createPubMut.isPending ? t("settings.enabling") : t("settings.yesEnable")}
                    </button>
                    <button
                      onClick={() => setShowConfirm(false)}
                      className="rounded-lg bg-white px-4 py-1.5 text-sm font-medium text-gray-700 hover:bg-gray-50 border border-gray-300"
                    >
                      {t("common.cancel")}
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}
        </Card>
      )}

      {health?.version && (
        <p className="pt-2 text-center text-xs text-gray-400">
          {t("settings.version", { version: health.version })}
        </p>
      )}
    </div>
  );
}
