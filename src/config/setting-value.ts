/**
 * A STRIPE_* or PRICING_* value as people write it in a .env file, without a trailing comment:
 *
 *   price_123        # live, 49.00        ->  price_123
 *   "price_123"      # live, 49.00        ->  price_123
 *                    # filled in later    ->  (empty)
 *
 * Some tools strip such a comment before the program starts and some do not, so it is removed here too. None of these
 * settings (keys, ids, modes, switches, amounts, addresses) can contain a "#" that starts the value or follows white space,
 * so such a "#" can only start a comment. A "#" inside a value (the fragment of an address) is kept, and so is everything
 * inside quotes. Not meant for other settings: a password may legitimately contain " #".
 *
 * Deliberately free of imports: it is used before the environment is validated.
 */
export function settingValue(raw: string): string {
    const text = raw.trim();
    const quoted = /^(["'])(.*?)\1(?:\s+#.*)?$/.exec(text);
    if (quoted) return quoted[2]!.trim();
    return text.replace(/(?:^|\s+)#.*$/, "").trim();
}
