# Contributing

## Issues

Use the issue forms. A good report fits on one screen: what you did, what happened, what you expected, and `clarook --version`. Check first that the problem remains without your extensions.

Report security problems privately, as described in [SECURITY.md](SECURITY.md).

## Changes

Open an issue before you write a feature. The kernel stays small: a feature that works as an [extension](manual/extensions.md) belongs in one. Small fixes can go straight to a pull request.

```bash
pnpm install
pnpm demo tui     # the interface with a local fake model, no API key needed
pnpm check        # types, lint and tests; must pass
```

- Fix a bug together with a test that fails without the fix. Extend an existing test where one covers the same behavior.
- Every option is registered in `src/settings.ts`; the settings screen and the command palette are built from it.
- Text in the interface and text sent to the model is English. Code comments are Chinese.
- When behavior changes, update both `manual/` and `manual/zh-CN/`, and add a line under **Unreleased** in `CHANGELOG.md`.
- [AGENTS.md](AGENTS.md) has the full rules. It refers to an internal `docs/` folder that is not published; you do not need it.

You may use an AI tool, but you must understand your change and be able to explain it.

Contributions are published under the [license](LICENSE) of this repository.
