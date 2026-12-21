Reduced stand-ins for the parts of `next` (and the React server it bundles) where eight Next.js security
fixes land, at the file paths and with the function names of the published packages, so a probe rule's
`file` and `function` read as they would for the real package. Each function keeps only the behaviour its
fix changes. Three apps, because no one version is affected by all eight: `next-15.5.6`, `next-15.2.2`
and `next-14.2.14`. Each app's `cases/index.mjs` lists its cases; they run with the advisory driver
(`../advisories/driver.mjs`) and are instrumented with the Next.js profile (`profile:nextjs`), so
`dist/build` is left alone.
