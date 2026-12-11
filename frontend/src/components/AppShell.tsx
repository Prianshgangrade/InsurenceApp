import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Link, NavLink, Outlet, useLocation } from "react-router-dom";
import { api } from "../api/endpoints.ts";
import type { Role } from "../api/types.ts";
import { AskProvider } from "../ask/AskContext.tsx";
import { homeFor, useAuth, useUser } from "../auth/AuthContext.tsx";
import { BRAND } from "../content/copy.ts";
import { HeaderAsk } from "./AskBar.tsx";
import { ChatWidget } from "./ChatWidget.tsx";
import { ToastProvider } from "./Toast.tsx";
import { Badge, Button } from "./ui.tsx";

interface NavItem {
  to: string;
  label: string;
  end?: boolean;
}
const NAV: Record<Role, NavItem[]> = {
  CLIENT: [
    { to: "/client", label: "Dashboard", end: true },
    { to: "/client/quotes/new", label: "Get a quote" },
    { to: "/client/policies", label: "Policies" },
    { to: "/client/claims", label: "Claims" },
    { to: "/client/billing", label: "Billing" },
    { to: "/client/plans", label: "Plans" },
    { to: "/client/assistant", label: "Assistant" },
    { to: "/client/profile", label: "My details" },
  ],
  ADMIN: [
    { to: "/admin", label: "Dashboard", end: true },
    { to: "/admin/policies", label: "Policies" },
    { to: "/admin/claims", label: "Claims" },
    { to: "/admin/billing", label: "Billing" },
    { to: "/admin/underwriting", label: "Underwriting" },
    { to: "/admin/audit", label: "Audit trail" },
    { to: "/admin/security", label: "Security" },
    { to: "/admin/assistant", label: "Assistant" },
    { to: "/admin/plans", label: "Plans" },
    { to: "/admin/customers", label: "Customers" },
    { to: "/admin/knowledge", label: "Knowledge" },
    { to: "/admin/fraud", label: "Fraud watch" },
    { to: "/admin/copilot", label: "Copilot" },
    { to: "/admin/outbox", label: "Outbox" },
  ],
};

const linkClass = ({ isActive }: { isActive: boolean }) =>
  `whitespace-nowrap rounded-md px-3 py-1.5 text-sm font-medium transition ${
    isActive ? "bg-teal-50 text-teal-800" : "text-slate-600 hover:bg-slate-100 hover:text-slate-900"
  }`;

/** Unread-notification badge in the header (CLIENT). Polls so new events show up without a reload. */
function NotificationBell({ onNavigate }: { onNavigate: () => void }) {
  const unread = useQuery({
    queryKey: ["notifications", "unread-count"],
    queryFn: () => api.notifications.list({ unread: true, page_size: 1 }),
    refetchInterval: 30_000,
  });
  const count = unread.data?.unread_count ?? 0;
  return (
    <NavLink
      to="/client/notifications"
      className={linkClass}
      onClick={onNavigate}
      aria-label={count > 0 ? `Notifications, ${count} unread` : "Notifications"}
    >
      Notifications
      {count > 0 && (
        <span data-testid="unread-badge" className="animate-pop ml-1.5 inline-flex min-w-5 justify-center rounded-full bg-red-600 px-1.5 text-xs font-semibold text-white">
          {count}
        </span>
      )}
    </NavLink>
  );
}

/** Unread agent updates (02 section 11), next to the notifications link (CLIENT). */
function UpdatesLink({ onNavigate }: { onNavigate: () => void }) {
  const unread = useQuery({
    queryKey: ["agents", "updates", "unread-count"],
    queryFn: () => api.agents.updates({ unread: true, page_size: 1 }),
    refetchInterval: 30_000,
  });
  const count = unread.data?.unread_count ?? 0;
  return (
    <NavLink to="/client/updates" className={linkClass} onClick={onNavigate} aria-label={count > 0 ? `Updates, ${count} unread` : "Updates"}>
      Updates
      {count > 0 && (
        <span data-testid="updates-badge" className="animate-pop ml-1.5 inline-flex min-w-5 justify-center rounded-full bg-teal-700 px-1.5 text-xs font-semibold text-white">
          {count}
        </span>
      )}
    </NavLink>
  );
}

export function AppShell({ role }: { role: Role }) {
  const user = useUser();
  const { logout } = useAuth();
  const { pathname } = useLocation();
  const [menuOpen, setMenuOpen] = useState(false);
  const close = () => setMenuOpen(false);

  return (
    <AskProvider>
      <ToastProvider>
        <div className="flex min-h-screen flex-col bg-slate-50 text-slate-900">
          <header className="sticky top-0 z-20 border-b border-slate-200 bg-white/90 backdrop-blur">
            <div className="mx-auto flex max-w-7xl flex-wrap items-center gap-x-4 gap-y-2 px-4 py-2.5 sm:px-6">
              <Link to={homeFor(role)} className="flex items-center gap-2 rounded-lg" aria-label={`${BRAND.name} home`}>
                <span aria-hidden="true" className="flex h-9 w-9 items-center justify-center rounded-xl bg-gradient-to-br from-teal-600 to-teal-800 text-sm font-bold text-white shadow-sm">
                  I
                </span>
                <span className="text-lg font-semibold tracking-tight">{BRAND.name}</span>
                <Badge tone={role === "ADMIN" ? "orange" : "blue"}>{role === "ADMIN" ? "Admin" : "Client"}</Badge>
              </Link>
              {role === "CLIENT" && (
                <div className="order-3 w-full md:order-none md:max-w-md md:flex-1">
                  <HeaderAsk />
                </div>
              )}
              <div className="ml-auto flex items-center gap-3 text-sm">
                <span className="hidden text-right leading-tight lg:block">
                  <span className="block font-medium">{user.full_name}</span>
                  <span className="block text-xs text-slate-500">{user.email}</span>
                </span>
                <Button variant="secondary" size="sm" className="md:hidden" aria-expanded={menuOpen} aria-controls="main-nav" onClick={() => setMenuOpen((o) => !o)}>
                  Menu
                </Button>
                <Button variant="secondary" size="sm" onClick={logout}>
                  Sign out
                </Button>
              </div>
              <nav
                id="main-nav"
                aria-label="Main"
                className={`${menuOpen ? "flex" : "hidden"} order-last w-full flex-col gap-1 md:flex md:flex-row md:overflow-x-auto`}
              >
                {NAV[role].map((item) => (
                  <NavLink key={item.to} to={item.to} end={item.end} className={linkClass} onClick={close}>
                    {item.label}
                  </NavLink>
                ))}
                {role === "CLIENT" && <UpdatesLink onNavigate={close} />}
                {role === "CLIENT" && <NotificationBell onNavigate={close} />}
              </nav>
            </div>
          </header>
          <main key={pathname} className="animate-fade-in mx-auto w-full max-w-7xl flex-1 px-4 py-6 sm:px-6">
            <Outlet />
          </main>
          <footer className="border-t border-slate-200 bg-white">
            <div className="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-2 px-4 py-4 text-xs text-slate-500 sm:px-6">
              <p>
                <span className="font-semibold text-slate-700">{BRAND.name}</span> · {BRAND.footer}
              </p>
              <p>{BRAND.demoNote}</p>
            </div>
          </footer>
          <ChatWidget />
        </div>
      </ToastProvider>
    </AskProvider>
  );
}
