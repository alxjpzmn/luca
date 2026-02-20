# Contributing to LUCA

Thanks for your interest in contributing! Here's how to get started.

## Reporting Bugs

Open a [GitHub Issue](https://github.com/alxjpzmn/luca/issues/new?template=bug_report.md) with:

- Steps to reproduce
- Expected vs actual behavior
- Environment details (OS, Node version, Docker version)

## Suggesting Features

Open a [Feature Request](https://github.com/alxjpzmn/luca/issues/new?template=feature_request.md) describing:

- The problem you're trying to solve
- Your proposed solution
- Any alternatives you've considered

## Development Setup

```bash
git clone https://github.com/alxjpzmn/luca.git && cd luca
npm install
npm run dev    # Start with hot-reload
```

## Code Style

This project uses ESLint and Prettier. Before submitting a PR:

```bash
npm run lint      # Check for lint errors
npm run format    # Auto-format code
npm run build     # Verify TypeScript compiles
```

Key conventions:
- ESM modules with `.js` extensions in imports
- Strict TypeScript (`noUnusedLocals`, `noUnusedParameters`)
- Unused function parameters prefixed with `_`

## Pull Request Process

1. Fork the repository
2. Create a feature branch (`git checkout -b my-feature`)
3. Make your changes
4. Run `npm run lint` and `npm run build`
5. Commit with a clear message describing the change
6. Push to your fork and open a Pull Request

### PR Guidelines

- Keep PRs focused — one feature or fix per PR
- Include a description of what changed and why
- Update documentation if behavior changes
- Ensure CI passes before requesting review

## Questions?

Open a [discussion](https://github.com/alxjpzmn/luca/issues) or reach out in an existing issue thread.
