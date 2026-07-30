# Contributing

## Development

```bash
npm run setup
npm test
npm run build
npm run verify
```

Pull requests should:

1. keep real sending and job publication outside automatic commands;
2. preserve the distinction between demo, empty real pages and verified real records;
3. avoid committing cookies, profiles, screenshots or candidate information;
4. add or update Chinese comments around session, state and retry logic;
5. include tests for parser or workflow changes.

Changes to `overrides/boss-cli/` must document the upstream version and remain compatible with GPL-3.0.
