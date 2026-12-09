import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useState } from "react";
import { BrowserRouter, Link, Navigate, Route, Routes } from "react-router-dom";
import { isApiError } from "./api/client.ts";
import { AuthProvider, homeFor, useAuth } from "./auth/AuthContext.tsx";
import { RedirectIfSignedIn, RequireRole } from "./auth/guards.tsx";
import { AppShell } from "./components/AppShell.tsx";
import { Button } from "./components/ui.tsx";
import { AdminBillingPage } from "./pages/admin/AdminBilling.tsx";
import { AdminAuditPage } from "./pages/admin/AdminAudit.tsx";
import { AdminClaimDetailPage, AdminClaimsPage } from "./pages/admin/AdminClaims.tsx";
import { AdminCustomersPage } from "./pages/admin/AdminCustomers.tsx";
import { AdminDashboard } from "./pages/admin/AdminDashboard.tsx";
import { AdminOutboxPage } from "./pages/admin/AdminOutbox.tsx";
import { AdminCopilotPage, AdminFraudPage } from "./pages/admin/AdminAgents.tsx";
import { AdminKnowledgePage } from "./pages/admin/AdminKnowledge.tsx";
import { AdminPlansPage } from "./pages/admin/AdminPlans.tsx";
import { AdminPoliciesPage } from "./pages/admin/AdminPolicies.tsx";
import { AdminSecurityPage } from "./pages/admin/AdminSecurity.tsx";
import { AdminSecurityUserPage } from "./pages/admin/AdminSecurityUser.tsx";
import { AdminUnderwritingPage } from "./pages/admin/AdminUnderwriting.tsx";
import { ClientBillingPage } from "./pages/client/Billing.tsx";
import { ClaimDetailPage, ClaimListPage, ClaimNewPage } from "./pages/client/Claims.tsx";
import { ClientDashboard } from "./pages/client/ClientDashboard.tsx";
import { NotificationsPage } from "./pages/client/Notifications.tsx";
import { ClientPlansPage } from "./pages/client/Plans.tsx";
import { PolicyDetailPage, PolicyListPage } from "./pages/client/Policies.tsx";
import { ProfilePage } from "./pages/client/Profile.tsx";
import { QuoteDetailPage } from "./pages/client/QuoteDetail.tsx";
import { QuoteNewPage } from "./pages/client/QuoteNew.tsx";
import { UpdatesPage } from "./pages/client/Updates.tsx";
import { AssistantPage } from "./pages/Assistant.tsx";
import { LandingPage } from "./pages/Landing.tsx";
import { LoginPage } from "./pages/Login.tsx";

export function createQueryClient(overrides: { retry?: boolean } = {}): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: {
        staleTime: 5_000,
        // Retry once on network/5xx blips; never retry a definite 4xx answer from the API.
        retry: overrides.retry === false ? false : (count, err) => count < 1 && !(isApiError(err) && err.status > 0 && err.status < 500),
      },
    },
  });
}

function NotFound() {
  const { state } = useAuth();
  return (
    <div className="flex min-h-screen flex-col items-center justify-center gap-3 bg-slate-50 px-4 text-center">
      <p className="text-5xl font-semibold text-slate-300">404</p>
      <h1 className="text-xl font-semibold text-slate-900">Page not found</h1>
      <Link to={state.user ? homeFor(state.user.role) : "/login"}>
        <Button variant="secondary">{state.user ? "Go to your dashboard" : "Go to sign in"}</Button>
      </Link>
    </div>
  );
}

/** All routes (context/01 section 8). Rendered inside a Router + QueryClientProvider (see AppProviders). */
export function AppRoutes() {
  return (
    <AuthProvider>
      <Routes>
        <Route
          path="/"
          element={
            <RedirectIfSignedIn>
              <LandingPage />
            </RedirectIfSignedIn>
          }
        />
        <Route
          path="/login"
          element={
            <RedirectIfSignedIn>
              <LoginPage />
            </RedirectIfSignedIn>
          }
        />

        <Route element={<RequireRole role="CLIENT" />}>
          <Route path="/client" element={<AppShell role="CLIENT" />}>
            <Route index element={<ClientDashboard />} />
            <Route path="quotes/new" element={<QuoteNewPage />} />
            <Route path="quotes/:id" element={<QuoteDetailPage />} />
            <Route path="policies" element={<PolicyListPage />} />
            <Route path="policies/:id" element={<PolicyDetailPage />} />
            <Route path="claims" element={<ClaimListPage />} />
            <Route path="claims/new" element={<ClaimNewPage />} />
            <Route path="claims/:id" element={<ClaimDetailPage />} />
            <Route path="billing" element={<ClientBillingPage />} />
            <Route path="notifications" element={<NotificationsPage />} />
            <Route path="updates" element={<UpdatesPage />} />
            <Route path="assistant" element={<AssistantPage />} />
            <Route path="plans" element={<ClientPlansPage />} />
            <Route path="profile" element={<ProfilePage />} />
            <Route path="*" element={<Navigate to="/client" replace />} />
          </Route>
        </Route>

        <Route element={<RequireRole role="ADMIN" />}>
          <Route path="/admin" element={<AppShell role="ADMIN" />}>
            <Route index element={<AdminDashboard />} />
            <Route path="policies" element={<AdminPoliciesPage />} />
            <Route path="claims" element={<AdminClaimsPage />} />
            <Route path="claims/:id" element={<AdminClaimDetailPage />} />
            <Route path="billing" element={<AdminBillingPage />} />
            <Route path="underwriting" element={<AdminUnderwritingPage />} />
            <Route path="audit" element={<AdminAuditPage />} />
            <Route path="security" element={<AdminSecurityPage />} />
            <Route path="security/users/:userId" element={<AdminSecurityUserPage />} />
            <Route path="assistant" element={<AssistantPage />} />
            <Route path="knowledge" element={<AdminKnowledgePage />} />
            <Route path="plans" element={<AdminPlansPage />} />
            <Route path="customers" element={<AdminCustomersPage />} />
            <Route path="outbox" element={<AdminOutboxPage />} />
            <Route path="fraud" element={<AdminFraudPage />} />
            <Route path="copilot" element={<AdminCopilotPage />} />
            <Route path="*" element={<Navigate to="/admin" replace />} />
          </Route>
        </Route>

        <Route path="*" element={<NotFound />} />
      </Routes>
    </AuthProvider>
  );
}

export function App() {
  const [client] = useState(() => createQueryClient());
  return (
    <QueryClientProvider client={client}>
      <BrowserRouter>
        <AppRoutes />
      </BrowserRouter>
    </QueryClientProvider>
  );
}
