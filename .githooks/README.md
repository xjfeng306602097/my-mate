# Local quality hook

The repository ships a small staged-diff quality gate. Enable it for a checkout
with:

```sh
git config core.hooksPath .githooks
```

The hook runs `npm run lint:staged` and rejects newly added explicit `any`,
TypeScript suppression comments, and new exported domain functions in
`services/control-plane/src/app.ts`.
