---
paths:
  - "server/**"
  - "Dockerfile"
---

# The hub's runtime image ships server/, dist/ and node_modules only

The Dockerfile's runtime stage copies `dist/`, `server/` and `node_modules/`,
plus the single `src/` file the server shares with the browser
(`src/schedulePolicy.ts`). A new `server/` import of anything else outside
`server/` passes `tsc`, `vite build` and `bun test`, all of which run against the
whole tree, and then crash-loops the hub on deploy.

It has happened: `server/schedules.ts` imported `../src/schedulePolicy`, and the
hub failed to start until the COPY line was added.

When `server/` imports from outside `server/`, add a `COPY --from=build` line
for that file in the runtime stage, in the same commit.
