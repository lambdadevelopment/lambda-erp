import { useState, useCallback, useEffect, useMemo } from "react";
import { NavLink, useLocation, useNavigate } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { api } from "@/api/client";

// --- Persist sidebar group open/collapsed overrides in localStorage ---
const LEGACY_STORAGE_KEY = "sidebar-collapsed";
const STATE_STORAGE_KEY = "sidebar-group-state";

function getGroupState(): Record<string, boolean> {
  try {
    const raw = localStorage.getItem(STATE_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
    }
    // Migrate legacy collapsed-only array seamlessly.
    const legacy = localStorage.getItem(LEGACY_STORAGE_KEY);
    if (legacy) {
      const arr = JSON.parse(legacy);
      if (Array.isArray(arr)) {
        const state: Record<string, boolean> = {};
        for (const k of arr) if (typeof k === "string") state[k] = false;
        return state;
      }
    }
  } catch {
    // ignore storage errors
  }
  return {};
}

function setGroupOpen(key: string, open: boolean) {
  try {
    const state = getGroupState();
    state[key] = open;
    localStorage.setItem(STATE_STORAGE_KEY, JSON.stringify(state));
  } catch {
    // ignore storage errors
  }
}

function useSidebarToggle(key: string, defaultCollapsed = false, hasActiveRoute = false) {
  const [open, setOpen] = useState(() => {
    const saved = getGroupState()[key];
    if (typeof saved === "boolean") return saved;
    return hasActiveRoute || !defaultCollapsed;
  });
  const toggle = useCallback(() => {
    setOpen((prev) => {
      const next = !prev;
      setGroupOpen(key, next);
      return next;
    });
  }, [key]);
  const expand = useCallback(() => {
    setOpen((prev) => {
      if (prev) return prev;
      setGroupOpen(key, true);
      return true;
    });
  }, [key]);
  // If the user navigates into a group that was only collapsed by default,
  // open it so the active indicator stays visible.
  useEffect(() => {
    if (hasActiveRoute && getGroupState()[key] === undefined) {
      setOpen(true);
    }
  }, [hasActiveRoute, key]);
  return [open, toggle, expand] as const;
}
import {
  MessageCircle,
  ChevronDown,
  ChevronRight,
  Plus,
  Trash2,
  LineChart,
} from "lucide-react";
import { useMutation } from "@tanstack/react-query";
import { useConfirm } from "@/components/ui/dialog";
import { type ChatSession, useChat } from "@/components/chat/chat-provider";
import { getNavGroups, isNavGroupDefaultCollapsed, type NavGroup } from "@/lib/nav";
import { MENU_SETTINGS_PATH, buildCatalog, ordered, parseLayout } from "@/lib/nav-layout";
import { useMySettings } from "@/hooks/use-my-settings";
import { useAuth } from "@/contexts/auth-context";
import { restrictedPath } from "@/lib/access";
import { getBranding } from "@/lib/branding";
import { cn } from "@/lib/utils";

export const FLASH_STYLES: Record<string, string> = {
  "Introduction": "bg-fuchsia-300 text-fuchsia-950 ring-2 ring-inset ring-fuchsia-100",
  "Selling": "bg-emerald-300 text-emerald-950 ring-2 ring-inset ring-emerald-100",
  "Buying": "bg-rose-300 text-rose-950 ring-2 ring-inset ring-rose-100",
  "Accounting": "bg-amber-300 text-amber-950 ring-2 ring-inset ring-amber-100",
  "Stock": "bg-blue-300 text-blue-950 ring-2 ring-inset ring-blue-100",
  "Reports": "bg-indigo-300 text-indigo-950 ring-2 ring-inset ring-indigo-100",
  "Masters": "bg-lime-300 text-lime-950 ring-2 ring-inset ring-lime-100",
  "Settings": "bg-purple-300 text-purple-950 ring-2 ring-inset ring-purple-100",
  "Custom Analytics": "bg-indigo-300 text-indigo-950 ring-2 ring-inset ring-indigo-100",
};

function ChatGroup() {
  const location = useLocation();
  const [open, toggle] = useSidebarToggle(
    "chats",
    isNavGroupDefaultCollapsed("Chats"),
    location.pathname.startsWith("/chat"),
  );
  const navigate = useNavigate();
  const { t } = useTranslation();
  const { sessions, createSession, deleteEmptySession, deleteSession } = useChat();
  const confirm = useConfirm();
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState("");

  const handleNewChat = async () => {
    try {
      const session = await createSession();
      navigate(`/chat/${session.id}`);
    } catch {
      // ignore
    }
  };

  const handleDelete = async (e: React.MouseEvent, session: ChatSession) => {
    e.preventDefault();
    e.stopPropagation();
    if (deleting) return;
    setDeleting(true);
    setDeleteError("");
    try {
      if (!(await deleteEmptySession(session.id))) {
        const accepted = await confirm({
          title: t("chat.confirmDeleteTitle", { title: session.title }),
          body: t("chat.confirmDeleteBody"),
          confirmLabel: t("nav.deleteChat"),
          danger: true,
        });
        if (!accepted) return;
        await deleteSession(session.id);
      }
      if (window.location.pathname === `/chat/${session.id}`) navigate("/");
    } catch (error) {
      setDeleteError(error instanceof Error ? error.message : t("chat.deleteFailed"));
    } finally {
      setDeleting(false);
    }
  };

  return (
    <div>
      <button
        type="button"
        onClick={toggle}
        className="flex w-full items-center gap-2 px-4 py-2 text-xs font-semibold uppercase tracking-wider text-fg-muted transition-colors hover:text-fg"
      >
        <MessageCircle className="h-4 w-4" />
        <span className="flex-1 text-left">{t("nav.chats")}</span>
        {open ? (
          <ChevronDown className="h-3.5 w-3.5" />
        ) : (
          <ChevronRight className="h-3.5 w-3.5" />
        )}
      </button>
      {deleteError && <p role="alert" className="px-4 py-1 text-sm text-red-700">{deleteError}</p>}
      {open && (
        <div className="mb-1">
          {/* New Chat button — pinned above the scrollable session list */}
          <ul>
            <li>
              <button
                onClick={handleNewChat}
                className="flex w-full items-center gap-2 px-4 py-1.5 pl-10 text-sm text-brand transition-colors hover:bg-brand/5"
              >
                <Plus className="h-3.5 w-3.5" />
                {t("nav.newChat")}
              </button>
            </li>
          </ul>
          {/* Existing sessions — once the list grows past ~15 chats it scrolls
              inside this capped area instead of pushing the nav groups below it
              further down the sidebar. No `overscroll-contain`: when the list is
              short (no scrollbar of its own) a wheel over it must chain to the
              parent <nav> so the WHOLE sidebar scrolls, not nothing. */}
          <ul className="max-h-[30rem] overflow-y-auto">
            {sessions.map((session) => {
            const active = location.pathname === `/chat/${session.id}`;
            return (
              <li key={session.id} className="group relative">
                <NavLink
                  to={`/chat/${session.id}`}
                  className={cn(
                    "relative block truncate px-4 py-1.5 pl-10 pr-8 text-sm transition-colors",
                    active
                      ? "bg-surface-subtle font-medium text-fg"
                      : "text-fg-muted hover:bg-surface-subtle hover:text-fg",
                  )}
                >
                  {session.title}
                </NavLink>
                {active && <ActiveAccent />}
                <button
                  onClick={(e) => handleDelete(e, session)}
                  disabled={deleting}
                  className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-0.5 text-fg-muted opacity-0 transition-opacity hover:text-red-500 group-hover:opacity-100 focus-visible:opacity-100"
                  title={t("nav.deleteChat")}
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </button>
              </li>
            );
          })}
          </ul>
        </div>
      )}
    </div>
  );
}

/** 2px brand-colored accent strip on the left edge — Linear-style
 *  active indicator. Pulled out so all three nav patterns (chats,
 *  custom analytics, generic groups) reuse one definition. */
function ActiveAccent() {
  return (
    <span
      aria-hidden="true"
      className="pointer-events-none absolute left-0 top-1/2 h-5 w-[2px] -translate-y-1/2 rounded-r bg-brand"
    />
  );
}

function CustomAnalyticsGroup() {
  const location = useLocation();
  const [open, toggle, expand] = useSidebarToggle(
    "custom-analytics",
    isNavGroupDefaultCollapsed("Custom Analytics"),
    location.pathname === "/reports/analytics",
  );
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { t } = useTranslation();
  const { navigationFlash, sessions, createSession } = useChat();
  const isGroupFlashing = navigationFlash?.group === "Custom Analytics";
  const flashStyle = FLASH_STYLES["Custom Analytics"];

  const { data } = useQuery({
    queryKey: ["runtime-drafts"],
    queryFn: () => api.listRuntimeDrafts(),
    staleTime: 30_000,
  });
  const drafts = data?.drafts ?? [];

  // Any flash targeting this group should expand the group, refetch the
  // draft list, and let the row-level flash animation draw attention to
  // the newly-created / touched entry.
  useEffect(() => {
    if (navigationFlash?.group !== "Custom Analytics") return;
    expand();
    queryClient.invalidateQueries({ queryKey: ["runtime-drafts"] });
  }, [navigationFlash?.key, queryClient, expand]);

  const deleteMutation = useMutation({
    mutationFn: (id: string) => api.deleteRuntimeDraft(id),
    onSuccess: (_result, id) => {
      queryClient.invalidateQueries({ queryKey: ["runtime-drafts"] });
      const match = location.search.includes(`report_id=${id}`);
      if (match) navigate("/reports/analytics");
    },
  });

  const handleDelete = async (e: React.MouseEvent, id: string) => {
    e.preventDefault();
    e.stopPropagation();
    deleteMutation.mutate(id);
  };

  const handleNew = async () => {
    const prefill =
      "Build me a custom analytics report: <describe what you want — e.g. top 10 customers by revenue for the last quarter, or monthly purchases trend by supplier>";
    let targetSessionId = sessions[0]?.id || "";
    if (!targetSessionId) {
      try {
        const created = await createSession();
        targetSessionId = created.id;
      } catch {
        navigate("/reports/analytics");
        return;
      }
    }
    navigate(`/chat/${targetSessionId}`, { state: { prefillMessage: prefill } });
  };

  return (
    <div>
      <button
        type="button"
        onClick={toggle}
        className={cn(
          "flex w-full items-center gap-2 px-4 py-2 text-xs font-semibold uppercase tracking-wider text-fg-muted transition-all duration-300 hover:text-fg",
          isGroupFlashing && flashStyle,
        )}
      >
        <LineChart className="h-4 w-4" />
        <span className="flex-1 text-left">{t("nav.customAnalytics")}</span>
        {open ? (
          <ChevronDown className="h-3.5 w-3.5" />
        ) : (
          <ChevronRight className="h-3.5 w-3.5" />
        )}
      </button>
      {open && (
        <ul className="mb-1">
          <li>
            <button
              onClick={handleNew}
              className="flex w-full items-center gap-2 px-4 py-1.5 pl-10 text-sm text-brand transition-colors hover:bg-brand/5"
            >
              <Plus className="h-3.5 w-3.5" />
              {t("nav.newAnalytics")}
            </button>
          </li>
          {drafts.map((draft) => {
            const path = `/reports/analytics?report_id=${draft.id}`;
            const active = location.pathname === "/reports/analytics" && location.search.includes(`report_id=${draft.id}`);
            const isItemFlashing =
              navigationFlash?.group === "Custom Analytics" &&
              navigationFlash?.item === draft.id;
            return (
              <li key={draft.id} className="group relative">
                <NavLink
                  to={path}
                  className={cn(
                    "relative block truncate px-4 py-1.5 pl-10 pr-8 text-sm transition-all duration-300",
                    !active && "text-fg-muted hover:bg-surface-subtle hover:text-fg",
                    active && "bg-surface-subtle font-medium text-fg",
                    isItemFlashing && flashStyle,
                  )}
                  title={draft.title}
                >
                  {draft.title}
                </NavLink>
                {active && <ActiveAccent />}
                <button
                  onClick={(e) => handleDelete(e, draft.id)}
                  className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-0.5 text-fg-muted opacity-0 transition-opacity hover:text-red-500 group-hover:opacity-100"
                  title={t("nav.deleteReport")}
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

function SidebarGroup({ group }: { group: NavGroup }) {
  const location = useLocation();
  const hasActiveRoute = group.items.some(
    (item) => location.pathname === item.path || location.pathname.startsWith(item.path + "/"),
  );
  const [open, toggle, expand] = useSidebarToggle(
    group.label,
    group.defaultCollapsed ?? isNavGroupDefaultCollapsed(group.label),
    hasActiveRoute,
  );
  const { t } = useTranslation();
  const { navigationFlash } = useChat();
  const isGroupFlashing = navigationFlash?.group === group.label;
  const flashStyle = FLASH_STYLES[group.label] ?? "bg-blue-300 text-blue-950 ring-2 ring-inset ring-blue-100";

  useEffect(() => {
    if (navigationFlash?.group === group.label) expand();
  }, [navigationFlash?.key, navigationFlash?.group, group.label, expand]);

  return (
    <div>
      <button
        type="button"
        onClick={toggle}
        className={cn(
          "flex w-full items-center gap-2 px-4 py-2 text-xs font-semibold uppercase tracking-wider text-fg-muted transition-all duration-300 hover:text-fg",
          isGroupFlashing && flashStyle,
        )}
      >
        {group.icon}
        <span className="flex-1 text-left">{t(`nav.groups.${group.label}`, { defaultValue: group.label })}</span>
        {open ? (
          <ChevronDown className="h-3.5 w-3.5" />
        ) : (
          <ChevronRight className="h-3.5 w-3.5" />
        )}
      </button>
      {open && (
        <ul className="mb-1">
          {group.items.map((item) => {
            // Exact matching when another item's path is nested under this one
            // (e.g. /setup vs /setup/opening-balances). Without `end`, NavLink
            // treats the shorter path as active on the longer one's page, so
            // both rows highlight grey at once.
            const end = group.items.some(
              (other) => other.path !== item.path && other.path.startsWith(item.path + "/"),
            );
            return (
              <li key={item.path} className="relative">
                <NavLink
                  to={item.path}
                  end={end}
                  className={({ isActive }) =>
                    cn(
                      "relative block px-4 py-1.5 pl-10 text-sm transition-all duration-300",
                      !isActive && "text-fg-muted hover:bg-surface-subtle hover:text-fg",
                      isActive && "bg-surface-subtle font-medium text-fg",
                      navigationFlash?.group === group.label && navigationFlash?.item === item.label &&
                        flashStyle,
                    )
                  }
                >
                  {({ isActive }) => (
                    <>
                      {isActive && <ActiveAccent />}
                      {t(`nav.items.${item.label}`, { defaultValue: item.label })}
                    </>
                  )}
                </NavLink>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

const HIDDEN_PATHS: Record<string, string> = {
  "/setup/opening-balances": "opening_balances_enabled",
};

interface SidebarProps {
  isMobileOpen?: boolean;
  desktopCollapsed?: boolean;
  onClose?: () => void;
}

export function Sidebar({ isMobileOpen = false, desktopCollapsed = false, onClose }: SidebarProps) {
  const { data: settings } = useQuery({
    queryKey: ["settings"],
    queryFn: () => api.getSettings(),
    staleTime: 60_000,
  });

  const { data: setupStatus } = useQuery({
    queryKey: ["setup-status"],
    queryFn: () => api.setupStatus(),
    staleTime: 60_000,
  });

  const { user } = useAuth();
  const { t } = useTranslation();
  const { settings: mySettings, setSetting, isLoaded } = useMySettings();
  const personal = !!user && user.role !== "public_manager";
  const firstCompany = setupStatus?.companies?.[0];
  const companyName: string =
    firstCompany?.company_name || firstCompany?.name || getBranding().appName;

  // Everything this user's role may see: the catalog the menu settings and
  // the chat / REST menu tools work from.
  const roleGroups = useMemo(() => getNavGroups().map((group) => ({
    ...group,
    items: group.items.filter((item) => {
      // Admin-only items are hidden from non-admins (the route is gated too).
      if (item.adminOnly && user?.role !== "admin") return false;
      if (item.managerOnly && user?.role !== "manager" && user?.role !== "admin") return false;
      if (item.path === MENU_SETTINGS_PATH && !personal) return false;
      if (restrictedPath(item.path, user?.restrictions)) return false;
      return true;
    }),
  })), [user?.role, user?.restrictions, personal]);

  // Publish the catalog when it changed (new plugin menu, role or language).
  const catalog = useMemo(() => JSON.stringify(buildCatalog(roleGroups, t)), [roleGroups, t]);
  useEffect(() => {
    if (personal && isLoaded && mySettings.nav_catalog !== catalog) setSetting("nav_catalog", catalog);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [personal, isLoaded, catalog, mySettings.nav_catalog]);

  const layout = useMemo(() => parseLayout(mySettings.nav_layout), [mySettings.nav_layout]);

  const groups = useMemo(() => {
    const hidden = new Set(layout.hidden);
    const visible = roleGroups.map((group) => ({
      ...group,
      items: ordered(group.items, (item) => item.path, layout.items[group.label]).filter((item) => {
        if (hidden.has(item.path)) return false;
        // Company Setup is a one-time step — hide it once a company exists.
        if (item.path === "/setup" && setupStatus?.setup_complete) return false;
        // Settings-gated items (default to shown until settings load).
        const settingKey = HIDDEN_PATHS[item.path];
        if (!settingKey) return true;
        if (!settings) return true;
        return settings[settingKey] !== "0";
      }),
    }));
    const entries: (NavGroup | "Chats" | "Custom Analytics")[] = ["Chats", "Custom Analytics", ...visible];
    return ordered(entries, (e) => (typeof e === "string" ? e : e.label), layout.order)
      .filter((e) => !hidden.has(typeof e === "string" ? e : e.label))
      .filter((e) => typeof e === "string" || e.items.length > 0);
  }, [roleGroups, layout, settings, setupStatus]);

  return (
    <aside
      className={cn(
        "fixed left-0 top-0 z-40 flex h-dvh w-64 flex-col border-r border-line bg-surface transition-transform duration-300 ease-out",
        desktopCollapsed ? "md:-translate-x-full" : "md:translate-x-0",
        isMobileOpen ? "translate-x-0 shadow-2xl" : "-translate-x-full",
      )}
    >
      <div className="relative flex h-10 items-center justify-center gap-3 border-b border-line px-4">
        <NavLink
          to="/"
          className="min-w-0 truncate text-base font-semibold text-fg-muted transition-colors hover:text-brand"
          title={`${companyName} — Dashboard`}
        >
          {companyName}
        </NavLink>
        <div className="hidden h-4 w-px shrink-0 bg-line md:block" aria-hidden="true" />
        <a
          href="https://lambda.dev/erp"
          target="_blank"
          rel="noopener noreferrer"
          aria-label="Lambda ERP"
          title="Lambda ERP"
          className="hidden shrink-0 md:block"
        >
          <span className="lambda-logo-icon block" role="img" aria-label="Lambda ERP" />
        </a>
        {/* Close button — mobile only. Absolute so it doesn't offset centering. */}
        <button
          onClick={onClose}
          className="absolute right-3 top-1/2 -translate-y-1/2 rounded p-1 text-fg-muted transition-colors hover:bg-surface-subtle hover:text-fg md:hidden"
          aria-label="Close menu"
        >
          <svg viewBox="0 0 20 20" width="18" height="18" fill="currentColor">
            <path d="M10 8.586l4.293-4.293a1 1 0 111.414 1.414L11.414 10l4.293 4.293a1 1 0 01-1.414 1.414L10 11.414l-4.293 4.293a1 1 0 01-1.414-1.414L8.586 10 4.293 5.707a1 1 0 011.414-1.414L10 8.586z" />
          </svg>
        </button>
      </div>
      <nav className="flex-1 overflow-y-auto py-3">
        {groups.map((group) =>
          group === "Chats" ? <ChatGroup key={group} />
            : group === "Custom Analytics" ? <CustomAnalyticsGroup key={group} />
              : <SidebarGroup key={group.label} group={group} />,
        )}
      </nav>
    </aside>
  );
}
