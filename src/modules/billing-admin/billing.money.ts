/**
 * Money helpers for provider amounts.
 *
 * Providers report money in different shapes: Stripe in the currency's smallest unit (4900 = $49.00), RevenueCat as a
 * decimal in the purchase currency. Everything is stored as a decimal string in the currency the provider used. Nothing
 * here converts between currencies or estimates a missing amount: a figure the provider did not report is null, and the
 * console shows it as "Unavailable".
 */

/** Currencies with no minor unit: Stripe's amount is already the whole amount. */
const ZERO_DECIMAL = new Set(["BIF", "CLP", "DJF", "GNF", "JPY", "KMF", "KRW", "MGA", "PYG", "RWF", "UGX", "VND", "VUV", "XAF", "XOF", "XPF"]);
/** Currencies whose minor unit is a thousandth. */
const THREE_DECIMAL = new Set(["BHD", "IQD", "JOD", "KWD", "LYD", "OMR", "TND"]);

export function normalizeCurrency(value: unknown): string | null {
    if (typeof value !== "string") return null;
    const code = value.trim().toUpperCase();
    return /^[A-Z]{3}$/.test(code) ? code : null;
}

/** A finite number as a fixed 4-decimal string (the precision of the amount columns), or null. */
export function decimalString(value: unknown): string | null {
    if (typeof value !== "number" || !Number.isFinite(value)) return null;
    return value.toFixed(4);
}

/** Stripe minor units -> a decimal string in major units. 4900 USD -> "49.0000"; 500 JPY -> "500.0000". */
export function minorToMajor(minor: unknown, currency: unknown): string | null {
    if (typeof minor !== "number" || !Number.isFinite(minor)) return null;
    const code = normalizeCurrency(currency);
    const decimals = code && ZERO_DECIMAL.has(code) ? 0 : code && THREE_DECIMAL.has(code) ? 3 : 2;
    return (minor / 10 ** decimals).toFixed(4);
}

/** "49.0000" -> "49"; "49.5000" -> "49.5"; "0.0000" -> "0". Display only. */
export function trimDecimal(value: string | null | undefined): string | null {
    if (value === null || value === undefined) return null;
    if (!/^-?\d+(\.\d+)?$/.test(value)) return null;
    return value.includes(".") ? value.replace(/0+$/, "").replace(/\.$/, "") : value;
}
