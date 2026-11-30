import { z } from 'zod';
import { eq } from 'drizzle-orm';
import db, { withTransaction } from '../db/connection.js';
import {
	appSettings,
	bookingPlatforms,
	bookings,
	currencies,
	customers,
	journalEntries,
	subledgerAccounts
} from '../db/schema.js';
import { centsToDollars, dollarsToCents, roundMoney } from '../money.js';
import { postJournalEntry } from './journal-post.js';

export class BookingPostError extends Error {
	statusCode: number;
	constructor(message: string, statusCode = 400) {
		super(message);
		this.name = 'BookingPostError';
		this.statusCode = statusCode;
	}
}

/**
 * One journal line per amount the booking already stores.
 * Guest payment is the total the customer paid. Rental fee is that total
 * minus cleaning, sales tax, tourist tax, and the platform fee. There is no
 * separate payout amount on the booking; the platform fee is the commission.
 */
export const BOOKING_LINE_KEYS = [
	'guest_payment',
	'rental_fee',
	'cleaning_fee',
	'sales_tax',
	'tourist_tax',
	'platform_fee'
] as const;

export type BookingLineKey = (typeof BOOKING_LINE_KEYS)[number];

type SettingsAccountKey = 'guestPayment' | 'rentalFee' | 'cleaningFee' | 'salesTax' | 'touristTax';

const LINE_DEFS: Array<{
	key: BookingLineKey;
	label: string;
	amountField: 'totalPaid' | 'rentalFee' | 'cleaningFee' | 'salesTax' | 'touristTax' | 'platformFee';
	settingsKey: SettingsAccountKey | null;
}> = [
	{ key: 'guest_payment', label: 'Guest payment', amountField: 'totalPaid', settingsKey: 'guestPayment' },
	{ key: 'rental_fee', label: 'Rental fee', amountField: 'rentalFee', settingsKey: 'rentalFee' },
	{ key: 'cleaning_fee', label: 'Cleaning fee', amountField: 'cleaningFee', settingsKey: 'cleaningFee' },
	{ key: 'sales_tax', label: 'Sales tax', amountField: 'salesTax', settingsKey: 'salesTax' },
	{ key: 'tourist_tax', label: 'Tourist tax', amountField: 'touristTax', settingsKey: 'touristTax' },
	{ key: 'platform_fee', label: 'Platform fee', amountField: 'platformFee', settingsKey: null }
];

export const ACCOUNT_SETTING_KEYS: Record<SettingsAccountKey, { debit: string; credit: string }> = {
	guestPayment: {
		debit: 'booking_guest_payment_debit_account_id',
		credit: 'booking_guest_payment_credit_account_id'
	},
	rentalFee: {
		debit: 'booking_rental_fee_debit_account_id',
		credit: 'booking_rental_fee_credit_account_id'
	},
	cleaningFee: {
		debit: 'booking_cleaning_fee_debit_account_id',
		credit: 'booking_cleaning_fee_credit_account_id'
	},
	salesTax: {
		debit: 'booking_sales_tax_debit_account_id',
		credit: 'booking_sales_tax_credit_account_id'
	},
	touristTax: {
		debit: 'booking_tourist_tax_debit_account_id',
		credit: 'booking_tourist_tax_credit_account_id'
	}
};

export type BookingAccountPair = { debitAccountId: number | null; creditAccountId: number | null };
export type BookingAccountDefaults = Record<SettingsAccountKey, BookingAccountPair>;

export function emptyBookingAccounts(): BookingAccountDefaults {
	return {
		guestPayment: { debitAccountId: null, creditAccountId: null },
		rentalFee: { debitAccountId: null, creditAccountId: null },
		cleaningFee: { debitAccountId: null, creditAccountId: null },
		salesTax: { debitAccountId: null, creditAccountId: null },
		touristTax: { debitAccountId: null, creditAccountId: null }
	};
}

function readAccountId(map: Record<string, string>, key: string): number | null {
	const raw = map[key];
	if (raw == null || String(raw).trim() === '') return null;
	const id = Number(raw);
	if (!Number.isInteger(id) || id <= 0) return null;
	return id;
}

export function accountsFromSettings(map: Record<string, string>): BookingAccountDefaults {
	const accounts = emptyBookingAccounts();
	for (const name of Object.keys(ACCOUNT_SETTING_KEYS) as SettingsAccountKey[]) {
		const keys = ACCOUNT_SETTING_KEYS[name];
		accounts[name] = {
			debitAccountId: readAccountId(map, keys.debit),
			creditAccountId: readAccountId(map, keys.credit)
		};
	}
	return accounts;
}

const accountPairSchema = z
	.object({
		debitAccountId: z.number().int().positive().nullable(),
		creditAccountId: z.number().int().positive().nullable()
	})
	.refine((pair) => pair.debitAccountId == null || pair.debitAccountId !== pair.creditAccountId, {
		message: 'Debit and credit accounts must be different',
		path: ['creditAccountId']
	});

export const bookingAccountsSchema = z.object({
	guestPayment: accountPairSchema.optional(),
	rentalFee: accountPairSchema.optional(),
	cleaningFee: accountPairSchema.optional(),
	salesTax: accountPairSchema.optional(),
	touristTax: accountPairSchema.optional()
});

export async function validateOptionalAccountId(id: number | null): Promise<string | null> {
	if (id == null) return null;
	const rows = await db
		.select({ id: subledgerAccounts.id })
		.from(subledgerAccounts)
		.where(eq(subledgerAccounts.id, id))
		.limit(1);
	if (rows.length === 0) return `Account ${id} not found`;
	return null;
}

/** Noon UTC on a real calendar day. Rejects missing, shifted, or impossible dates. */
export function parsePostingDate(value: string): Date | null {
	const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim());
	if (!match) return null;
	const year = Number(match[1]);
	const month = Number(match[2]);
	const day = Number(match[3]);
	const date = new Date(Date.UTC(year, month - 1, day, 12, 0, 0));
	if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) {
		return null;
	}
	return date;
}

function customerDisplayName(first: string | null | undefined, last: string | null | undefined): string {
	const name = [first, last].filter((part) => part && part.trim()).join(' ');
	return name || 'Guest';
}

function lineDescription(
	label: string,
	guest: string,
	platform: string,
	checkIn: string,
	checkOut: string
): string {
	const stay = checkIn && checkOut ? `, ${checkIn} to ${checkOut}` : '';
	return `${label} — ${guest} (${platform}${stay})`.slice(0, 500);
}

async function settingsMap(): Promise<Record<string, string>> {
	const rows = await db.select().from(appSettings);
	const map: Record<string, string> = {};
	for (const row of rows) map[row.key] = row.value;
	return map;
}

async function loadBookingContext(bookingId: number) {
	const rows = await db
		.select({
			booking: bookings,
			firstName: customers.firstName,
			lastName: customers.lastName,
			platformName: bookingPlatforms.name,
			platformDebit: bookingPlatforms.postingDebitAccountId,
			platformCredit: bookingPlatforms.postingCreditAccountId
		})
		.from(bookings)
		.leftJoin(customers, eq(bookings.customerId, customers.id))
		.leftJoin(bookingPlatforms, eq(bookings.platformId, bookingPlatforms.id))
		.where(eq(bookings.id, bookingId))
		.limit(1);
	return rows[0] ?? null;
}

async function postedEntriesFor(bookingId: number) {
	return db
		.select({
			id: journalEntries.id,
			entryDate: journalEntries.entryDate,
			amount: journalEntries.amount,
			description: journalEntries.description,
			debitAccountId: journalEntries.debitAccountId,
			creditAccountId: journalEntries.creditAccountId,
			category: journalEntries.category
		})
		.from(journalEntries)
		.where(eq(journalEntries.bookingId, bookingId));
}

export async function buildBookingPostingDraft(bookingId: number) {
	const ctx = await loadBookingContext(bookingId);
	if (!ctx) return null;
	const accounts = accountsFromSettings(await settingsMap());
	const guest = customerDisplayName(ctx.firstName, ctx.lastName);
	const platform = ctx.platformName?.trim() || 'platform';
	const checkIn = ctx.booking.checkInDate;
	const checkOut = ctx.booking.checkOutDate;
	const lines = [];
	const omitted = [];
	let componentCents = 0;
	for (const def of LINE_DEFS) {
		const amount = roundMoney(Number(ctx.booking[def.amountField] ?? 0));
		if (def.key !== 'guest_payment') componentCents += dollarsToCents(amount);
		if (amount === 0) {
			omitted.push({
				key: def.key,
				label: def.label,
				amount,
				reason: 'Amount is 0, so this line is not posted'
			});
			continue;
		}
		if (amount < 0) {
			omitted.push({
				key: def.key,
				label: def.label,
				amount,
				reason: 'Amount is negative. Correct the booking before this line can be posted'
			});
			continue;
		}
		const pair = def.settingsKey
			? accounts[def.settingsKey]
			: {
					debitAccountId: ctx.platformDebit ?? null,
					creditAccountId: ctx.platformCredit ?? null
				};
		lines.push({
			key: def.key,
			label: def.label,
			amount,
			description: lineDescription(def.label, guest, platform, checkIn, checkOut),
			debitAccountId: pair.debitAccountId,
			creditAccountId: pair.creditAccountId
		});
	}
	const posted = await postedEntriesFor(bookingId);
	const totalPaid = roundMoney(Number(ctx.booking.totalPaid ?? 0));
	return {
		bookingId,
		customerName: guest,
		platformName: platform,
		checkInDate: checkIn,
		checkOutDate: checkOut,
		defaultEntryDate: parsePostingDate(checkIn) ? checkIn : null,
		totalPaid,
		componentTotal: centsToDollars(componentCents),
		amountsMatch: dollarsToCents(totalPaid) === componentCents,
		alreadyPosted: posted.length > 0,
		postedEntries: posted,
		lines,
		omitted
	};
}

const lineSchema = z
	.object({
		key: z.enum(BOOKING_LINE_KEYS),
		amount: z.number().positive(),
		description: z.string().trim().min(1).max(500),
		debitAccountId: z.number().int().positive(),
		creditAccountId: z.number().int().positive()
	})
	.refine((line) => line.debitAccountId !== line.creditAccountId, {
		message: 'Debit and credit accounts must be different',
		path: ['creditAccountId']
	})
	.refine((line) => dollarsToCents(line.amount) > 0, {
		message: 'Amount must be at least $0.01',
		path: ['amount']
	});

const postSchema = z
	.object({
		entryDate: z
			.string({ required_error: 'Enter a posting date', invalid_type_error: 'Enter a posting date' })
			.trim()
			.min(1, 'Enter a posting date'),
		lines: z.array(lineSchema).min(1, 'Choose at least one line to post').max(BOOKING_LINE_KEYS.length)
	})
	.superRefine((data, ctx) => {
		const seen = new Set<string>();
		for (const line of data.lines) {
			if (seen.has(line.key)) {
				ctx.addIssue({
					code: z.ZodIssueCode.custom,
					message: `Duplicate line ${line.key}`,
					path: ['lines']
				});
			}
			seen.add(line.key);
		}
	});

async function defaultCurrencyCode(): Promise<string> {
	const preferred = await db.select().from(currencies).where(eq(currencies.isDefault, true)).limit(1);
	if (preferred.length > 0) return preferred[0].code;
	const any = await db.select().from(currencies).limit(1);
	if (any.length === 0) {
		throw new BookingPostError('Add a currency before posting booking entries', 400);
	}
	return any[0].code;
}

export async function postBookingEntries(bookingId: number, input: unknown) {
	const data = postSchema.parse(input);
	const entryDate = parsePostingDate(data.entryDate);
	if (!entryDate) {
		throw new BookingPostError('Enter a valid posting date (YYYY-MM-DD). The date is not filled in automatically.', 400);
	}
	const ctx = await loadBookingContext(bookingId);
	if (!ctx) throw new BookingPostError('Booking not found', 404);
	const currencyCode = await defaultCurrencyCode();

	return withTransaction(async () => {
		const existing = await db
			.select({ id: journalEntries.id })
			.from(journalEntries)
			.where(eq(journalEntries.bookingId, bookingId))
			.limit(1);
		if (existing.length > 0) {
			throw new BookingPostError(
				'Journal entries were already posted for this booking. Delete those entries before posting it again.',
				409
			);
		}
		const created = [];
		for (const line of data.lines) {
			const label = LINE_DEFS.find((def) => def.key === line.key)?.label ?? line.key;
			created.push(
				await postJournalEntry(
					{
						entryDate,
						amount: line.amount,
						currencyCode,
						debitAccountId: line.debitAccountId,
						creditAccountId: line.creditAccountId,
						description: line.description,
						category: 'Booking',
						comment: `Booking #${bookingId}`,
						customerId: ctx.booking.customerId
					},
					{
						bookingId,
						auditDescription: `Posted ${label} for booking #${bookingId}`
					}
				)
			);
		}
		return created;
	});
}
