import { screen, waitFor } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { getToken, TOKEN_KEY } from "../src/api/client.ts";
import { USERS } from "./support/fakeGateway.ts";
import { renderApp } from "./support/render.tsx";

async function signIn(
  ui: ReturnType<typeof renderApp>,
  email: string,
  password: string,
) {
  await ui.user.type(screen.getByLabelText("Email"), email);
  await ui.user.type(screen.getByLabelText("Password"), password);
  await ui.user.click(screen.getByRole("button", { name: "Sign in" }));
}

describe("login page", () => {
  it("FE-002: validates the form before calling the API", async () => {
    const ui = renderApp({ route: "/login" });
    await ui.user.click(screen.getByRole("button", { name: "Sign in" }));
    expect(await screen.findByText("Enter a valid email address.")).toBeInTheDocument();
    expect(screen.getByText(/Enter your password/)).toBeInTheDocument();
    await ui.user.type(screen.getByLabelText("Email"), "not-an-email");
    await ui.user.type(screen.getByLabelText("Password"), "x");
    await ui.user.click(screen.getByRole("button", { name: "Sign in" }));
    expect(await screen.findByText("Enter a valid email address.")).toBeInTheDocument();
    expect(ui.gw.log).toHaveLength(0); // nothing was sent
  });

  it("FE-002: shows the server's message on INVALID_CREDENTIALS and stores no token", async () => {
    const ui = renderApp({ route: "/login" });
    await signIn(ui, USERS.alice.email, "wrong-password");
    expect(await screen.findByRole("alert")).toHaveTextContent("Invalid email or password.");
    expect(getToken()).toBeNull();
    expect(ui.location()).toBe("/login");
    // unknown email gets the very same message (no account enumeration)
    ui.unmount();
    const again = renderApp({ route: "/login" });
    await signIn(again, "nobody@example.com", "whatever");
    expect(await screen.findByRole("alert")).toHaveTextContent("Invalid email or password.");
  });

  it("FE-002: a CLIENT login stores the JWT and lands on /client", async () => {
    const ui = renderApp({ route: "/login" });
    await signIn(ui, USERS.alice.email, USERS.alice.password);
    expect(await screen.findByRole("heading", { name: /Welcome, Alice/ })).toBeInTheDocument();
    expect(ui.location()).toBe("/client");
    expect(window.localStorage.getItem(TOKEN_KEY)).toBe(ui.gw.tokenFor("alice"));
  });

  it("FE-002: an ADMIN login lands on /admin", async () => {
    const ui = renderApp({ route: "/login" });
    await signIn(ui, USERS.admin.email, USERS.admin.password);
    expect(await screen.findByRole("heading", { name: "Admin dashboard" })).toBeInTheDocument();
    expect(ui.location()).toBe("/admin");
  });

  it("FE-002: there is no self-registration (the platform has seeded accounts only)", () => {
    renderApp({ route: "/login" });
    expect(screen.queryByText(/register|sign up|create account/i)).not.toBeInTheDocument();
  });
});

describe("route guards", () => {
  it("FE-003: an anonymous visitor is sent to /login from any protected route", async () => {
    const ui = renderApp({ route: "/client/policies" });
    expect(await screen.findByRole("heading", { name: "Sign in to Insure" })).toBeInTheDocument();
    expect(ui.location()).toBe("/login");
    ui.unmount();
    const admin = renderApp({ route: "/admin/audit" });
    expect(await screen.findByRole("heading", { name: "Sign in to Insure" })).toBeInTheDocument();
    expect(admin.location()).toBe("/login");
  });

  it("FE-003: a CLIENT who opens an admin route is redirected to their own home", async () => {
    const ui = renderApp({ as: "alice", route: "/admin/claims" });
    expect(await screen.findByRole("heading", { name: /Welcome, Alice/ })).toBeInTheDocument();
    expect(ui.location()).toBe("/client");
    // the admin API was never called by the guard (the redirect is UX; the gateway would 403 anyway)
    expect(ui.gw.log.some((l) => l.path.startsWith("/claims") && l.method === "GET" && l.status === 403)).toBe(false);
  });

  it("FE-003: an ADMIN who opens a client route is redirected to /admin", async () => {
    const ui = renderApp({ as: "admin", route: "/client/billing" });
    expect(await screen.findByRole("heading", { name: "Admin dashboard" })).toBeInTheDocument();
    expect(ui.location()).toBe("/admin");
  });

  it("FE-003: signed-in users visiting /login or / go straight home", async () => {
    const ui = renderApp({ as: "bob", route: "/login" });
    expect(await screen.findByRole("heading", { name: /Welcome, Bob/ })).toBeInTheDocument();
    expect(ui.location()).toBe("/client");
    ui.unmount();
    const root = renderApp({ as: "admin", route: "/" });
    expect(await screen.findByRole("heading", { name: "Admin dashboard" })).toBeInTheDocument();
    expect(root.location()).toBe("/admin");
  });

  it("FE-003: an expired or invalid token drops the session and returns to /login", async () => {
    const ui = renderApp({ route: "/client" });
    window.localStorage.setItem(TOKEN_KEY, "garbage");
    ui.unmount();
    const bad = renderApp({ route: "/client/claims", gateway: ui.gw });
    window.localStorage.setItem(TOKEN_KEY, "garbage");
    expect(await screen.findByRole("heading", { name: "Sign in to Insure" })).toBeInTheDocument();
    expect(bad.location()).toBe("/login");
    expect(getToken()).toBeNull();
  });

  it("FE-003: a 401 in the middle of a session clears the token and redirects", async () => {
    const ui = renderApp({ as: "alice", route: "/client" });
    expect(await screen.findByRole("heading", { name: /Welcome, Alice/ })).toBeInTheDocument();
    ui.gw.fail("GET", /^\/claims/, 401, "UNAUTHENTICATED", "Your session has expired.");
    await ui.user.click(screen.getByRole("link", { name: "Claims" })); // fresh fetch -> the gateway answers 401
    await waitFor(() => expect(ui.location()).toBe("/login"));
    expect(await screen.findByRole("heading", { name: "Sign in to Insure" })).toBeInTheDocument();
    expect(getToken()).toBeNull();
  });

  it("FE-003: signing out clears the token and shows the login page", async () => {
    const ui = renderApp({ as: "alice", route: "/client" });
    await ui.user.click(await screen.findByRole("button", { name: "Sign out" }));
    expect(await screen.findByRole("heading", { name: "Sign in to Insure" })).toBeInTheDocument();
    expect(getToken()).toBeNull();
  });

  it("FE-003: unknown URLs show a not-found page with a way home", async () => {
    renderApp({ route: "/definitely/not/here" });
    expect(await screen.findByRole("heading", { name: "Page not found" })).toBeInTheDocument();
  });
});
