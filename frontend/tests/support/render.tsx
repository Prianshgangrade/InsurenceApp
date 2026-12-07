import { QueryClientProvider } from "@tanstack/react-query";
import { render } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, useLocation } from "react-router-dom";
import { vi } from "vitest";
import { AppRoutes, createQueryClient } from "../../src/App.tsx";
import { TOKEN_KEY } from "../../src/api/client.ts";
import { createFakeGateway, type FakeGateway, type UserKey } from "./fakeGateway.ts";

function LocationProbe() {
  const loc = useLocation();
  return <output data-testid="location">{`${loc.pathname}${loc.search}`}</output>;
}

export interface RenderOptions {
  route?: string;
  /** Pre-sign-in as this seeded user (stores the token like a returning visitor). */
  as?: UserKey;
  gateway?: FakeGateway;
}

/** Renders the whole SPA at `route` against the in-memory fake gateway (global fetch is stubbed to it). */
export function renderApp(options: RenderOptions = {}) {
  const gw = options.gateway ?? createFakeGateway();
  vi.stubGlobal("fetch", gw.fetch);
  if (options.as) window.localStorage.setItem(TOKEN_KEY, gw.tokenFor(options.as));
  const queryClient = createQueryClient({ retry: false });
  const utils = render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={[options.route ?? "/"]}>
        <AppRoutes />
        <LocationProbe />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  const user = userEvent.setup();
  const location = () => utils.getByTestId("location").textContent ?? "";
  return { gw, user, queryClient, location, ...utils };
}
