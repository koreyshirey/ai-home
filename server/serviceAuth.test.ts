import { describe, expect, test } from "bun:test";
import { serviceApp, serviceRouteAllowed } from "./serviceAuth";

const SID = "0b6c2a51-9f7e-4c1d-8a33-5d2e7f9a1b40";

describe("service routes", () => {
  test("a service may only start, message, stop and read sessions", () => {
    expect(serviceRouteAllowed("POST", "/api/sessions/new")).toBe(true);
    expect(serviceRouteAllowed("POST", `/api/sessions/${SID}/send`)).toBe(true);
    expect(serviceRouteAllowed("GET", `/api/sessions/${SID}`)).toBe(true);
    expect(serviceRouteAllowed("GET", `/api/sessions/${SID}/messages`)).toBe(true);
    expect(serviceRouteAllowed("POST", `/api/sessions/${SID}/stop`)).toBe(true);
    expect(serviceRouteAllowed("GET", "/api/sessions")).toBe(false);
    expect(serviceRouteAllowed("DELETE", `/api/sessions/${SID}`)).toBe(false);
    expect(serviceRouteAllowed("POST", `/api/sessions/${SID}/archive`)).toBe(false);
    expect(serviceRouteAllowed("POST", "/api/deploys/run")).toBe(false);
  });

  test("the same routes under /api/apps/<app>", () => {
    expect(serviceRouteAllowed("POST", "/api/apps/trader/sessions/new")).toBe(true);
    expect(serviceRouteAllowed("GET", `/api/apps/trader/sessions/${SID}/messages`)).toBe(true);
    expect(serviceRouteAllowed("GET", "/api/apps/trader/sessions")).toBe(false);
    expect(serviceRouteAllowed("GET", "/api/admin/apps")).toBe(false);
  });

  test("a service acts only as its own app", () => {
    expect(serviceApp("trader", "/api/sessions/new")).toBe("trader");
    expect(serviceApp("trader", "/api/apps/trader/sessions/new")).toBe("trader");
    expect(serviceApp("trader", "/api/apps/other/sessions/new")).toBe(null);
  });
});
