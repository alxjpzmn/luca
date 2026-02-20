# Security Policy

## Reporting a Vulnerability

If you discover a security vulnerability in LUCA, please report it responsibly through [GitHub Security Advisories](https://github.com/alxjpzmn/luca/security/advisories/new).

**Please do not open a public issue for security vulnerabilities.**

### What to include

- Description of the vulnerability
- Steps to reproduce
- Potential impact
- Suggested fix (if any)

### Response timeline

- **Acknowledgment**: Within 48 hours
- **Assessment**: Within 7 days
- **Fix**: Dependent on severity, but we aim for patches within 30 days for critical issues

## Scope

This policy covers:

- The LUCA orchestrator application (`src/`)
- Docker container configuration (`Dockerfile`, `entrypoint.sh`, `docker-compose.yml`)
- Network isolation mechanisms (`domains.txt`, `generate-dnsmasq-conf.sh`)
- API authentication and authorization

## Security Architecture

LUCA's security model is documented in the [ReadMe](ReadMe.md#security). Key layers include:

- Bearer token API authentication
- Container hardening (read-only filesystem, dropped capabilities, resource limits)
- DNS-layer network filtering with nftables defense-in-depth
- Sanitized agent subprocess environment
