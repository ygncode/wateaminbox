import { describe, expect, mock, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";

/**
 * The guard's job here is a refusal: when the session could not be verified
 * because the API was unreachable, it must not send the user to the login
 * screen. A refresh cookie survives a deployment, so redirecting discards a
 * session that is still perfectly good - which is what a rolling restart used
 * to do to every connected user.
 */

interface AuthStub {
  isAuthenticated: boolean;
  isLoading: boolean;
  authUnavailable: boolean;
  logout: () => Promise<void>;
  refreshSession: () => Promise<void>;
}

let auth: AuthStub = {
  isAuthenticated: false,
  isLoading: false,
  authUnavailable: false,
  logout: async () => {},
  refreshSession: async () => {},
};

// The guard reads a "was signed in" hint from storage; bun has none.
const storage = new Map<string, string>();
const localStorage = {
  getItem: (key: string) => storage.get(key) ?? null,
  setItem: (key: string, value: string) => void storage.set(key, value),
  removeItem: (key: string) => void storage.delete(key),
};
Object.assign(globalThis, { localStorage });

const navigateTargets: string[] = [];
let pathname = "/inbox";

// `mock.module` replaces a module for every test file that runs after this one
// in the same process, so each stub keeps the real exports and overrides only
// what this test needs. A partial stub here made later files fail on missing
// exports such as `initReactI18next` and `useHasRole`.
const realAuthContext = await import("../../contexts/auth-context");
const realWorkspaceContext = await import("../../contexts/workspace-context");
const realI18next = await import("react-i18next");
const realRouter = await import("react-router");

mock.module("../../contexts/auth-context", () => ({
  ...realAuthContext,
  useAuth: () => auth,
}));

mock.module("../../contexts/workspace-context", () => ({
  ...realWorkspaceContext,
  useWorkspace: () => ({
    memberships: [{ companyId: "company-1" }],
    activeWorkspaceId: "company-1",
    isLoading: false,
    error: null,
    refreshWorkspaces: async () => {},
    can: () => true,
    canAny: () => true,
  }),
}));

mock.module("react-i18next", () => ({
  ...realI18next,
  useTranslation: () => ({
    // A module mock outlives this file: other suites in the same process
    // get this `t` too. The second argument is a fallback only when it is a
    // string; called as `t(key, { name })` it is interpolation options, and
    // returning those would hand a component an object to render.
    t: (key: string, fallback?: string | Record<string, unknown>) =>
      typeof fallback === "string" ? fallback : key,
  }),
}));

mock.module("react-router", () => ({
  ...realRouter,
  Navigate: ({ to }: { to: string }) => {
    navigateTargets.push(to);
    return null;
  },
  useLocation: () => ({ pathname }),
}));

const { ProtectedRoute } = await import("./ProtectedRoute");

function render(
  workspaceMode: "required" | "chooser" | "setup" = "required",
): string {
  navigateTargets.length = 0;
  return renderToStaticMarkup(
    <ProtectedRoute workspaceMode={workspaceMode}>
      <p>protected content</p>
    </ProtectedRoute>,
  );
}

describe("ProtectedRoute session handling", () => {
  test("offers a retry instead of the login screen when the API is unreachable", () => {
    auth = { ...auth, authUnavailable: true };
    const markup = render();

    expect(navigateTargets).toEqual([]);
    expect(markup).not.toContain("protected content");
    expect(markup).toContain("We couldn’t reach the server");
    expect(markup).toContain("You are still signed in");
  });

  test("still redirects when the session was actually refused", () => {
    auth = { ...auth, authUnavailable: false };
    render();

    expect(navigateTargets).toEqual(["/login"]);
  });

  test("renders the route once the session is confirmed", () => {
    auth = { ...auth, isAuthenticated: true };
    const markup = render();

    expect(navigateTargets).toEqual([]);
    expect(markup).toContain("protected content");
  });

  test("does not paint the signed-in shell for a browser without a session", () => {
    localStorage.removeItem("wateaminbox-session");
    pathname = "/chat";
    auth = { ...auth, isAuthenticated: false, isLoading: true };
    const markup = render();

    expect(navigateTargets).toEqual([]);
    expect(markup).toContain('aria-label="Loading…"');
    expect(markup).not.toContain("<nav");
    expect(markup).not.toContain("<aside");
  });

  test("keeps the workspace chooser visible while the session restores", () => {
    localStorage.setItem("wateaminbox-session", "1");
    pathname = "/workspaces";
    auth = { ...auth, isLoading: true };
    const markup = render("chooser");

    expect(navigateTargets).toEqual([]);
    expect(markup).toContain('aria-label="Loading your workspaces…"');
    expect(markup).toContain("WATeamInbox");
    expect(markup).not.toContain("We’re restoring your session");
  });
});
