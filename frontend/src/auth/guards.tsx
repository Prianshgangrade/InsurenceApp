import type { ReactNode } from "react";
import { Navigate, Outlet, useLocation } from "react-router-dom";
import { LoadingBlock } from "../components/ui.tsx";
import type { Role } from "../api/types.ts";
import { homeFor, useAuth } from "./AuthContext.tsx";

/**
 * Route guards are UX only (CLAUDE.md): the gateway and services enforce RBAC. Unauthenticated -> /login,
 * authenticated with the wrong role -> that user's own home.
 */
export function RequireRole({ role }: { role: Role }) {
  const { state } = useAuth();
  const location = useLocation();
  if (state.status === "loading") return <LoadingBlock label="Checking your session…" />;
  if (state.status === "anonymous") return <Navigate to="/login" replace state={{ from: location.pathname }} />;
  if (state.user.role !== role) return <Navigate to={homeFor(state.user.role)} replace />;
  return <Outlet />;
}

/** `/` and `/login`: send signed-in users home, show children to everyone else. */
export function RedirectIfSignedIn({ children }: { children: ReactNode }) {
  const { state } = useAuth();
  if (state.status === "loading") return <LoadingBlock label="Checking your session…" />;
  if (state.status === "authenticated") return <Navigate to={homeFor(state.user.role)} replace />;
  return <>{children}</>;
}
