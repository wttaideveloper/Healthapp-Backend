/**
 * The HealthAge Pro confirmation email for a paid Stripe subscription invoice (first purchase or renewal), built on the
 * shared HealthAge email design system, which renders the HTML and the plain-text version from the same data.
 *
 * Pure on purpose (no environment, database, SMTP or Stripe client): the outbox supplies the facts and the
 * per-environment values (store links, support address).
 *
 * The wording names real controls: the signed-in tab is "Profile" and it has a "Refresh Access" button.
 */
import {
    bold,
    buildStoreLinks,
    formatEmailDate,
    isMailbox,
    renderEmailDocument,
    type DetailRow,
    type EmailDocument,
    type RenderedEmail,
    type Segment,
} from "../../core/email/email-document";
import { HEALTHAGE_STORE_URLS, HEALTHAGE_SUPPORT_EMAIL } from "../workspace/workspace.links";

export const STRIPE_PURCHASE_EMAIL_SUBJECT = "Your HealthAge Pro Access Is Ready!";

export type StripeEmailType = "purchase_confirmation" | "renewal_confirmation";

export type StripePurchaseEmailContent = {
    readonly emailType: StripeEmailType;
    readonly recipientEmail: string;
    readonly customerName: string;
    readonly planName: string;
    /** In major units, already formatted for the currency, e.g. "49.00". */
    readonly amount: string;
    /** ISO 4217, upper case. */
    readonly currency: string;
    /** ISO date or date-time. */
    readonly purchaseDate: string;
    /** The end of the period paid for; null when Stripe did not report one. */
    readonly expiryDate: string | null;
};

export type StripePurchaseEmailInput = StripePurchaseEmailContent & {
    readonly storeUrls?: Partial<Record<"android" | "ios" | "windows" | "macos", string | null | undefined>>;
    readonly supportEmail?: string;
};

const oneLine = (value: string): string => value.replace(/[\r\n]+/g, " ").trim();

const dateLabel = (value: string): string => formatEmailDate(value.slice(0, 10));

function buildDocument(input: StripePurchaseEmailInput): EmailDocument {
    if (!isMailbox(input.recipientEmail)) {
        throw new Error("Refusing to build the subscription email: the recipient is not a valid email address.");
    }

    const renewal = input.emailType === "renewal_confirmation";
    const supportAddress = input.supportEmail?.trim() || HEALTHAGE_SUPPORT_EMAIL;
    const support: Segment = isMailbox(supportAddress) ? { mail: supportAddress } : supportAddress;
    const urls = input.storeUrls ?? {};
    const downloads = buildStoreLinks({
        android: urls.android?.trim() || HEALTHAGE_STORE_URLS.android,
        ios: urls.ios?.trim() || HEALTHAGE_STORE_URLS.ios,
        windows: urls.windows?.trim() || HEALTHAGE_STORE_URLS.windows,
        macos: urls.macos?.trim() || HEALTHAGE_STORE_URLS.macos,
    });

    const rows: DetailRow[] = [
        { label: "Plan", lines: [oneLine(input.planName)] },
        { label: "Amount Paid", lines: [`${input.amount} ${input.currency}`] },
        { label: "Purchase Date", lines: [dateLabel(input.purchaseDate)] },
    ];
    if (input.expiryDate) rows.push({ label: "Subscription Expires", lines: [dateLabel(input.expiryDate)] });
    rows.push({ label: "Payment Status", lines: ["Successful"] });

    return {
        subject: STRIPE_PURCHASE_EMAIL_SUBJECT,
        preheader: "Your payment was successful and your HealthAge Pro subscription is now active.",
        title: STRIPE_PURCHASE_EMAIL_SUBJECT,
        greeting: `Hi ${oneLine(input.customerName) || "there"},`,
        blocks: [
            {
                type: "paragraphs",
                paragraphs: [
                    ["Great news!"],
                    ["Your payment was successful, and your HealthAge Pro subscription is now active."],
                    [
                        renewal
                            ? "Thank you for renewing HealthAge Pro. You can keep enjoying your Pro features and get more out of your health journey."
                            : "Thank you for upgrading to HealthAge Pro. You can now enjoy your Pro features and get more out of your health journey.",
                    ],
                ],
            },
            { type: "heading", text: "Your Purchase Details" },
            { type: "details", rows },
            { type: "heading", text: "How to Access Your Pro Features" },
            {
                type: "steps",
                steps: [
                    { title: "Open the HealthAge app.", body: [], downloads },
                    { title: "Sign in using your registered email address.", body: [["Your registered email is ", bold(input.recipientEmail), "."]] },
                    { title: "Start enjoying your Pro features.", body: [] },
                ],
            },
            { type: "heading", text: "Having Trouble Accessing Pro?" },
            {
                type: "paragraphs",
                paragraphs: [["Sometimes it may take a little time for your purchase to sync with the app."], ["If your Pro features are not showing after payment:"]],
            },
            {
                type: "steps",
                steps: [
                    { title: "Completely close the HealthAge app.", body: [] },
                    { title: "Open the app again and check your Pro access.", body: [] },
                    { title: "If Pro is still not showing, go to Profile → Refresh Access.", body: [] },
                    { title: "If the issue continues, contact our support team.", body: [["Email ", support, "."]] },
                ],
            },
        ],
        help: ["Your successful payment has been recorded. Our support team will be happy to help you at ", support, "."],
        closing: ["Thank you for choosing HealthAge!"],
        signOff: ["Best regards,", "The HealthAge Team"],
        recipientNote: `This message was sent to ${input.recipientEmail} because of your HealthAge Pro subscription payment.`,
    };
}

export function buildStripePurchaseEmail(input: StripePurchaseEmailInput): RenderedEmail {
    return renderEmailDocument(buildDocument(input));
}
