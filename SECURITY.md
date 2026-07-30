# Security Policy

## Supported version

Only the latest tagged release is supported.

## Reporting

Please use GitHub Private Vulnerability Reporting when available. Do not open a public issue containing:

- authentication cookies or tokens;
- candidate resumes or personal information;
- screenshots of private recruiter pages;
- local Chrome profile archives.

## Data handling

The project is local-first. Authentication state stays in a dedicated local Chrome profile and must never be committed. The published repository and release archives are scanned for local absolute paths, tokens, private keys and real candidate evidence.
