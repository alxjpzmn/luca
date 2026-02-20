#!/bin/bash
set -e

# ── Network isolation via dnsmasq DNS filtering ──
# Runs as root before dropping privileges.
# dnsmasq resolves only whitelisted domains; iptables redirects DNS from UID 1000.

DOMAINS_FILE="/app/domains.txt"

# ── Start dnsmasq DNS filter (only if domains.txt is mounted) ──
if [ -f "$DOMAINS_FILE" ]; then
  # Create nft table + set that dnsmasq will populate with resolved IPs (defense-in-depth vs raw IP access)
  # Uses nftables (not legacy ipset) since Debian bookworm's kernel backend is nf_tables.
  nft add table ip luca 2>/dev/null || true
  nft add set ip luca allowed '{ type ipv4_addr ; flags timeout ; timeout 24h ; }' 2>/dev/null || true

  # Generate dnsmasq config from domains.txt whitelist
  /app/generate-dnsmasq-conf.sh

  # Start dnsmasq in foreground mode (backgrounded here)
  # Runs as root (UID 0) so its upstream DNS queries bypass the iptables UID 1000 redirect
  dnsmasq --conf-file=/tmp/dnsmasq.conf --keep-in-foreground &
  echo "✓ dnsmasq DNS filter started (127.0.0.1:53)"
else
  echo "ℹ No domain whitelist (/app/domains.txt not mounted) — all outbound allowed"
fi

# ── iptables: DNS filtering + defense-in-depth ──
# Redirects all DNS queries from UID 1000 (app) to dnsmasq on localhost.
# dnsmasq only resolves whitelisted domains — blocked domains get REFUSED,
# so no TCP connection is ever attempted and TLS is never involved.
if command -v iptables &>/dev/null; then
  # Allow loopback (dnsmasq, healthcheck, internal DNS at 127.0.0.11)
  iptables -A OUTPUT -o lo -j ACCEPT
  # Allow container's own Docker network for inter-container traffic
  iptables -A OUTPUT -d "${CONTAINER_SUBNET:-172.28.0.0/24}" -j ACCEPT
  # Block all RFC1918 private/local network ranges (defense-in-depth)
  iptables -A OUTPUT -d 10.0.0.0/8 -j DROP
  iptables -A OUTPUT -d 172.16.0.0/12 -j DROP
  iptables -A OUTPUT -d 192.168.0.0/16 -j DROP
  # Block link-local
  iptables -A OUTPUT -d 169.254.0.0/16 -j DROP

  if [ -f "$DOMAINS_FILE" ]; then
    # Allow DNS for dnsmasq's upstream resolution (root UID 0 only)
    iptables -A OUTPUT -p udp --dport 53 -j ACCEPT
    iptables -A OUTPUT -p tcp --dport 53 -j ACCEPT
    # Allow return traffic for established connections
    iptables -A OUTPUT -m state --state ESTABLISHED,RELATED -j ACCEPT

    # NAT: Redirect DNS queries from UID 1000 (app) to dnsmasq on localhost
    # dnsmasq runs as root (UID 0), so its own upstream queries bypass this rule
    iptables -t nat -A OUTPUT -p udp --dport 53 -m owner --uid-owner 1000 -j REDIRECT --to-port 53
    iptables -t nat -A OUTPUT -p tcp --dport 53 -m owner --uid-owner 1000 -j REDIRECT --to-port 53

    # Defense-in-depth: block raw IP access on HTTP/HTTPS from UID 1000
    # dnsmasq populates the nft "allowed" set with resolved IPs — only those are permitted.
    # nft drop is terminal across ALL chains (overrides iptables accept), so we must
    # re-allow loopback and container subnet here to avoid breaking those paths.
    nft add chain ip luca output '{ type filter hook output priority 10 ; policy accept ; }'
    nft add rule ip luca output oif lo accept
    nft add rule ip luca output ip daddr "${CONTAINER_SUBNET:-172.28.0.0/24}" accept
    nft add rule ip luca output tcp dport '{ 80, 443 }' meta skuid 1000 ip daddr @allowed accept
    nft add rule ip luca output tcp dport '{ 80, 443 }' meta skuid 1000 drop

    echo "✓ iptables: DNS filtering via dnsmasq + nftset for UID 1000"
  fi

  echo "✓ Network isolation: RFC1918/link-local blocked"
else
  echo "⚠ iptables not available — network isolation NOT active"
fi

# Configure git + gh to use GITHUB_TOKEN via credential files (not env vars).
# This avoids exposing the token in /proc/<pid>/environ of agent subprocesses.
setup_git_auth() {
  if [ -n "$GITHUB_TOKEN" ]; then
    # Store token in git's built-in credential store (file-based, not env-based)
    # Run as app user — root lacks CAP_DAC_OVERRIDE to write into /home/app
    local cred_file="/home/app/.git-credentials"
    printf '%s\n' "https://x-access-token:${GITHUB_TOKEN}@github.com" \
      | gosu app tee "$cred_file" > /dev/null
    gosu app chmod 600 "$cred_file"
    gosu app git config --global credential.helper "store --file $cred_file"
    echo "✓ Git credential store configured"

    # Write gh auth config directly (avoids network call that may fail before dnsmasq is ready)
    local gh_dir="/home/app/.config/gh"
    gosu app mkdir -p "$gh_dir"
    printf 'github.com:\n    oauth_token: %s\n    git_protocol: https\n' "$GITHUB_TOKEN" \
      | gosu app tee "$gh_dir/hosts.yml" > /dev/null
    gosu app chmod 600 "$gh_dir/hosts.yml"
    echo "✓ GitHub CLI authenticated"
  fi
}

echo ""
echo "════════════════════════════════════════════════════════════"
echo "  LUCA — Autonomous Claude Code Orchestrator"
echo "════════════════════════════════════════════════════════════"
echo ""
echo "Mounted Volumes:"
echo "  /workspace          → Git repository"
echo "  /specs              → Feature specs (read-only)"
echo ""
if command -v claude &>/dev/null; then
  echo "✓ Claude Code CLI installed ($(claude --version 2>/dev/null || echo 'unknown version'))"
fi
if command -v gh &>/dev/null; then
  echo "✓ GitHub CLI installed"
fi
if command -v git &>/dev/null; then
  echo "✓ Git installed"
fi
if command -v bun &>/dev/null; then
  echo "✓ Bun installed ($(bun --version 2>/dev/null || echo 'unknown version'))"
fi
# Detect Chromium: Playwright's headless build on x86, system package on ARM
if [ -d "${PLAYWRIGHT_BROWSERS_PATH:-/opt/playwright}" ] && [ "$(find "${PLAYWRIGHT_BROWSERS_PATH:-/opt/playwright}" -name 'chromium' -o -name 'chrome' 2>/dev/null | head -1)" ]; then
  echo "✓ Playwright headless Chromium installed"
elif command -v chromium &>/dev/null; then
  export CHROME_PATH=/usr/bin/chromium
  echo "✓ System Chromium installed (ARM fallback)"
fi
echo ""
echo "════════════════════════════════════════════════════════════"
echo ""

# Drop privileges to non-root user and exec main process
export HOME=/home/app
setup_git_auth
exec gosu app "$@"
