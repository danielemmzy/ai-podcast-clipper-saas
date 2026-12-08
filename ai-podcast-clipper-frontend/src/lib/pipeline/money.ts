/**
 * Exact money for the spending gates.
 *
 * Dollars are not floats. `0.1 + 0.2` is not `0.3`, and a gate that decides
 * whether to spend real money must not disagree with itself about a cent. Every
 * amount is carried as an integer count of **micro-dollars** (1e-6 USD), which
 * is finer than the four decimal places the database stores (`Decimal(10,4)`)
 * and fine enough to represent a GPU second's cost exactly.
 *
 * Parsing is string-first on purpose: the operator supplies balances and caps as
 * environment strings, and `Number("29.98")` is already the wrong place to start
 * trusting binary fractions.
 */

export const MICROS_PER_USD = 1_000_000;

export interface Money {
  readonly micros: number;
}

export class MoneyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MoneyError";
  }
}

/** Parse a decimal amount from a string (preferred) or a safe number. */
export function usd(value: string | number): Money {
  if (typeof value === "number") {
    if (!Number.isFinite(value))
      throw new MoneyError(`not a finite amount: ${String(value)}`);
    return usd(value.toFixed(6));
  }

  const text = value.trim();
  if (text === "") throw new MoneyError("amount is empty");
  if (!/^-?\d+(\.\d+)?$/.test(text)) {
    throw new MoneyError(`not a decimal amount: ${JSON.stringify(text)}`);
  }
  if (text.split(".")[1] !== undefined && text.split(".")[1]!.length > 6) {
    throw new MoneyError(
      `amount has more precision than micro-dollars: ${text}`,
    );
  }

  const negative = text.startsWith("-");
  const [whole, fraction = ""] = text.replace("-", "").split(".");
  const padded = `${fraction}000000`.slice(0, 6);
  const micros = Number(whole) * MICROS_PER_USD + Number(padded);
  if (!Number.isSafeInteger(micros)) {
    throw new MoneyError(`amount is too large to represent exactly: ${text}`);
  }
  return { micros: negative ? -micros : micros };
}

export function addMoney(a: Money, b: Money): Money {
  return { micros: a.micros + b.micros };
}

export function subMoney(a: Money, b: Money): Money {
  return { micros: a.micros - b.micros };
}

export function maxMoney(a: Money, b: Money): Money {
  return a.micros >= b.micros ? a : b;
}

export function minMoney(a: Money, b: Money): Money {
  return a.micros <= b.micros ? a : b;
}

export function compareMoney(a: Money, b: Money): -1 | 0 | 1 {
  if (a.micros === b.micros) return 0;
  return a.micros < b.micros ? -1 : 1;
}

export function isPositive(money: Money): boolean {
  return money.micros > 0;
}

export function isZero(money: Money): boolean {
  return money.micros === 0;
}

/** `$12.34` or `$12.3456` — trailing zeros are trimmed, never invented. */
export function formatMoney(money: Money): string {
  const negative = money.micros < 0;
  const micros = Math.abs(money.micros);
  const whole = Math.floor(micros / MICROS_PER_USD);
  const fraction = String(micros % MICROS_PER_USD)
    .padStart(6, "0")
    .replace(/0+$/, "");
  const body = fraction === "" ? `${whole}` : `${whole}.${fraction}`;
  return `${negative ? "-" : ""}$${body}`;
}

/**
 * `12.34` or `12.345678` — the machine-readable counterpart of `formatMoney`.
 *
 * Two renderings of one amount existed and only one of them could be read back:
 * `formatMoney` emits `$0`, which `usd()` correctly refuses, so a display string
 * that crossed back into the calculation path became a crash instead of a number.
 * This emits a bare decimal in micro-dollars, by integer division on the micro
 * count and never a float, so `usd(formatDecimal(x))` is `x` for every
 * representable amount. Use `formatMoney` for anything a human reads.
 *
 * Always six fraction digits: that is the full precision the type carries, and
 * `usd()` accepts it unchanged, so the round trip cannot round.
 */
export function formatDecimal(money: Money): string {
  const negative = money.micros < 0;
  const micros = Math.abs(money.micros);
  const whole = Math.floor(micros / MICROS_PER_USD);
  const fraction = String(micros % MICROS_PER_USD).padStart(6, "0");
  return `${negative ? "-" : ""}${whole}.${fraction}`;
}

/**
 * Round to the database's four decimal places, half away from zero.
 *
 * Used when a value leaves the exact world (a persisted `Decimal(10,4)`) so the
 * number reported and the number stored cannot drift apart.
 */
export function roundToStorage(money: Money): Money {
  const step = MICROS_PER_USD / 10_000; // 100 micros = 1e-4 USD
  const sign = money.micros < 0 ? -1 : 1;
  const magnitude = Math.abs(money.micros);
  const rounded = Math.floor((magnitude + step / 2) / step) * step;
  return { micros: sign * rounded };
}

/** Parse a value coming out of Prisma Decimal (string | number | Decimal-like). */
export function usdFromDatabase(value: unknown): Money {
  if (value === null || value === undefined) {
    throw new MoneyError("amount is missing");
  }
  if (typeof value === "string") return usd(value);
  if (typeof value === "number") return usd(value);
  const asString = (value as { toString?: () => string }).toString?.();
  if (typeof asString === "string" && /^-?\d+(\.\d+)?$/.test(asString.trim())) {
    return usd(asString.trim());
  }
  throw new MoneyError("unreadable amount from the database");
}
