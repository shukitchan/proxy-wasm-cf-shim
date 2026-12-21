/**
 * URL helpers. `url.host = "example.com"` keeps an existing port, so retargeting has to set
 * hostname and port separately or a request to localhost:8799 would reach example.com:8799.
 */
export function applyBase(url: URL, base: URL): void {
  url.protocol = base.protocol;
  url.hostname = base.hostname;
  url.port = base.port;
}

const AUTHORITY = /^(\[[0-9A-Fa-f:.]+\]|[A-Za-z0-9.-]{1,253})(:\d{1,5})?$/;

/** Apply a `:authority` value ("host" or "host:port"); returns false when it is not one. */
export function applyAuthority(url: URL, authority: string): boolean {
  const match = AUTHORITY.exec(authority);
  if (!match) {
    return false;
  }
  url.hostname = match[1]!;
  url.port = match[2] ? match[2].slice(1) : "";
  return true;
}
