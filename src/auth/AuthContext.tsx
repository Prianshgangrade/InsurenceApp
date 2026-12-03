import { useQueryClient } from "@tanstack/react-query";
import { createContext, type ReactNode, useCallback, useContext, useEffect, useMemo, useState } from "react";
import { api } from "../api/endpoints.ts";
import { clearToken, getToken, setToken, setUnauthorizedHandler } from "../api/client.ts";
import type { Role, User } from "../api/types.ts";

export type AuthState =
  | { status: "loading"; user: null }
  | { status: "anonymous"; user: null }
  | { status: "authenticated"; user: User };

interface AuthContextValue {
  state: AuthState;
  /** Resolves with the signed-in user; rejects with an ApiClientError (e.g. INVALID_CREDENTIALS). */
  login: (email: string, password: string) => Promise<User>;
  logout: () => void;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export const homeFor = (role: Role): string => (role === "ADMIN" ? "/admin" : "/client");

export function AuthProvider({ children }: { children: ReactNode }) {
  const queryClient = useQueryClient();
  const [state, setState] = useState<AuthState>(() =>
    getToken() ? { status: "loading", user: null } : { status: "anonymous", user: null },
  );

  // Any 401 on an authenticated call (the API client already cleared the token) ends the session; the route
  // guards then send the user to /login.
  useEffect(() => {
    setUnauthorizedHandler(() => {
      queryClient.clear();
      setState({ status: "anonymous", user: null });
    });
    return () => setUnauthorizedHandler(null);
  }, [queryClient]);

  // Restore the session from a stored token.
  useEffect(() => {
    if (!getToken()) return;
    let cancelled = false;
    api.auth
      .me()
      .then((user) => {
        if (!cancelled) setState({ status: "authenticated", user });
      })
      .catch(() => {
        if (!cancelled) setState({ status: "anonymous", user: null });
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const login = useCallback(
    async (email: string, password: string) => {
      const result = await api.auth.login(email, password);
      queryClient.clear();
      setToken(result.access_token);
      setState({ status: "authenticated", user: result.user });
      return result.user;
    },
    [queryClient],
  );

  const logout = useCallback(() => {
    clearToken();
    queryClient.clear();
    setState({ status: "anonymous", user: null });
  }, [queryClient]);

  const value = useMemo(() => ({ state, login, logout }), [state, login, logout]);
  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error("useAuth must be used inside <AuthProvider>");
  return ctx;
}

/** The signed-in user. Only call below a route guard. */
export function useUser(): User {
  const { state } = useAuth();
  if (state.status !== "authenticated") throw new Error("useUser called while signed out");
  return state.user;
}
