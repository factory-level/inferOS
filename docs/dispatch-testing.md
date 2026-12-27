# Testing the dispatch editor and reader

The dispatch editor and reader are opt-in components for a local host. A standard Workshop
deployment registers no dispatch endpoint, event subscription or additional provider. The host
supplies the signed session, current grants, model, map and source adapters. Keep credentials
and user records out of the fixtures.

After installing dependencies and Chromium, run these checks from the workspace root. The build
generates the bundled Blueprints and browser runtime needed by the focused backend tests.

```sh
pnpm build
pnpm exec vp run -F @gadgets/gatekeeper-inferlabops test
pnpm --filter @gadgets/workshop-backend exec vitest run __tests__/discovery-authority.test.ts
pnpm --filter @gadgets/workshop-backend exec vitest run --config vitest.native.config.ts __tests__/native/workshop-dispatch.test.ts
pnpm --filter @gadgets/workshop-frontend test:run:browser src/features/dispatch/DispatchEditor.browser.test.tsx
```

The native suite uses in-memory SQLite to check draft privacy, preview revisions, separate app
and widget consent, withdrawal and transactional outbox writes. The browser suite intercepts
Workshop requests and injects a test map. It checks the visible controls, keyboard interaction,
and removal of stale routes during a pin change. The gatekeeper tests use synthetic identities,
callbacks and provider responses. These checks do not establish live cross-service delivery.
