A Next.js app for `tests/probes/next-deploy.test.ts`: a server component, an App Router route handler, a
Pages API route and a server action, each calling `lib`, a dependency outside Next.js. The test wires it
with `protect --probes`, builds it with `next build` (the build script then runs `probes instrument`
first) and starts it without NODE_OPTIONS or a preload.
