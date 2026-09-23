## 1. Pin devDependencies away from latest

- [x] 1.1 Replace `@deepseek-ai/cordis": "latest"` with `"4.0.1"` in `package.json` devDependencies
- [x] 1.2 Replace `@deepseek-ai/schemastery": "latest"` with `"3.18.1"` in `package.json` devDependencies
- [x] 1.3 `npm install` so `package-lock.json` records the pinned specs (installed versions already match)

## 2. Correct stale governance notes

- [x] 2.1 Update the `outcome` bullet in `openspec/project.md`: `outcome` is consumed (`src/dsh/index.ts:760`), not received-but-discarded
- [x] 2.2 Update the endpoint-path bullet in `openspec/project.md`: `defaultFirstEndpointPath()` is a thin wrapper over `defaultEndpointFilePaths()[0]`, not a duplicated implementation

## 3. Gate verification

- [x] 3.1 `npm run build` (`tsc -p tsconfig.json`) / `tsc --noEmit` — zero diagnostics
