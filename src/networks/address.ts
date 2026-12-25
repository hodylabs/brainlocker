/** Internet addresses and ranges, IPv4 and IPv6. Imports nothing. An IPv4 address written as IPv6 (::ffff:192.0.2.1) is that IPv4 address. */

export interface Address { bits: 32 | 128; value: bigint }
export interface Range extends Address { prefix: number }

function ipv4(text: string): bigint | null {
  const parts = text.split(".");
  // No leading zeros: some programs read 010 as 8.
  if (parts.length !== 4 || !parts.every((p) => /^(0|[1-9]\d{0,2})$/.test(p) && Number(p) <= 255)) return null;
  return parts.reduce((n, p) => (n << 8n) | BigInt(p), 0n);
}

function ipv6(text: string): bigint | null {
  let groups = text;
  const tail = /^(.*:)([\d.]+\.[\d.]+)$/.exec(text);
  if (tail) {
    const v4 = ipv4(tail[2]!);
    if (v4 === null) return null;
    groups = `${tail[1]}${(v4 >> 16n).toString(16)}:${(v4 & 0xffffn).toString(16)}`;
  }
  const halves = groups.split("::");
  if (halves.length > 2) return null;
  const [left, right] = halves.map((half) => (half ? half.split(":") : []));
  const missing = 8 - left!.length - (right?.length ?? 0);
  if (right ? missing < 1 : missing !== 0) return null;
  const all = [...left!, ...Array<string>(missing).fill("0"), ...(right ?? [])];
  return all.every((g) => /^[0-9a-f]{1,4}$/i.test(g)) ? all.reduce((n, g) => (n << 16n) | BigInt(`0x${g}`), 0n) : null;
}

const MAPPED = 0xffffn;

export function parseAddress(text: string): Address | null {
  if (text.length > 45) return null;
  if (!text.includes(":")) {
    const value = ipv4(text);
    return value === null ? null : { bits: 32, value };
  }
  const value = ipv6(text);
  if (value === null) return null;
  return value >> 32n === MAPPED ? { bits: 32, value: value & 0xffffffffn } : { bits: 128, value };
}

/** One address, or a range like 192.0.2.0/24. The part after the prefix does not count, so 192.0.2.7/24 is the same range. */
export function parseRange(text: string): Range | null {
  const [address, length, ...more] = text.split("/");
  const at = parseAddress(address!);
  if (!at || more.length || (length !== undefined && !/^(0|[1-9]\d{0,2})$/.test(length))) return null;
  // Written as IPv6, the length counts from the start of the IPv6 address.
  const written = address!.includes(":") ? 128 : 32;
  const prefix = Number(length ?? written) - (written - at.bits);
  if (prefix < 0 || prefix > at.bits) return null;
  const rest = BigInt(at.bits - prefix);
  return { bits: at.bits, value: (at.value >> rest) << rest, prefix };
}

export const covers = (range: Range, at: Address): boolean =>
  range.bits === at.bits && range.value >> BigInt(range.bits - range.prefix) === at.value >> BigInt(range.bits - range.prefix);

/** What one home or company has: a single IPv4 address, or the /64 of an IPv6 one, inside which anybody can take a new address at will. */
export const showSubscriber = (at: Address): string =>
  show(at.bits === 32 ? at : { bits: 128, value: (at.value >> 64n) << 64n, prefix: 64 });

export function show({ bits, value, prefix = bits }: Address & { prefix?: number }): string {
  const text = bits === 32
    ? [24n, 16n, 8n, 0n].map((n) => (value >> n) & 255n).join(".")
    // The platform writes the short form (RFC 5952).
    : new URL(`http://[${Array.from({ length: 8 }, (_, i) => ((value >> BigInt(112 - i * 16)) & 0xffffn).toString(16)).join(":")}]`).hostname.slice(1, -1);
  return prefix === bits ? text : `${text}/${prefix}`;
}
