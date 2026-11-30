import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import type { FastifyInstance } from 'fastify';

const dir = mkdtempSync(join(tmpdir(), 'acct-booking-post-'));
process.env.NODE_ENV = 'test';
process.env.DATABASE_PATH = join(dir, 'test.db');
process.env.ATTACHMENTS_PATH = join(dir, 'attachments');
process.env.BACKUP_ENABLED = 'false';

const { buildServer } = await import('../src/server/index.ts');

let app: FastifyInstance;
let adminCookie = '';
let clerkCookie = '';
let bankId = 0;
let clearingId = 0;
let rentalId = 0;
let cleaningId = 0;
let taxId = 0;
let feeId = 0;

function cookieFrom(response: { headers: Record<string, string | string[] | undefined> }): string {
	const raw = response.headers['set-cookie'];
	const value = Array.isArray(raw) ? raw[0] : raw;
	assert.ok(value, 'expected a session cookie');
	return value.split(';')[0];
}

async function journalCount(): Promise<number> {
	const res = await app.inject({
		method: 'GET',
		url: '/api/journal-entries/count',
		headers: { cookie: adminCookie }
	});
	assert.equal(res.statusCode, 200, res.body);
	return res.json().count;
}

let stayCursor = Date.UTC(2026, 2, 1);

function nextStay(): { checkInDate: string; checkOutDate: string } {
	const start = new Date(stayCursor);
	stayCursor += 10 * 86_400_000;
	const end = new Date(start.getTime() + 3 * 86_400_000);
	const iso = (date: Date) => date.toISOString().slice(0, 10);
	return { checkInDate: iso(start), checkOutDate: iso(end) };
}

async function createBooking(overrides: Record<string, unknown> = {}) {
	const auth = { cookie: adminCookie };
	const stay = nextStay();
	const customer = await app.inject({
		method: 'POST',
		url: '/api/customers',
		headers: auth,
		payload: { firstName: 'Ada', lastName: `Guest${Date.now()}${Math.floor(Math.random() * 1000)}` }
	});
	assert.equal(customer.statusCode, 201, customer.body);
	const platform = await app.inject({
		method: 'POST',
		url: '/api/bookings/platforms',
		headers: auth,
		payload: { name: `Harbor${Date.now()}${Math.floor(Math.random() * 1000)}`, platformFeeRate: 10 }
	});
	assert.equal(platform.statusCode, 201, platform.body);
	const booking = await app.inject({
		method: 'POST',
		url: '/api/bookings',
		headers: auth,
		payload: {
			customerId: customer.json().id,
			platformId: platform.json().id,
			checkInDate: stay.checkInDate,
			checkOutDate: stay.checkOutDate,
			totalPaid: 1000,
			netAmount: 900,
			cleaningFee: 100,
			salesTax: 80,
			touristTax: 20,
			platformFee: 100,
			rentalFee: 700,
			...overrides
		}
	});
	assert.equal(booking.statusCode, 201, booking.body);
	return {
		booking: booking.json(),
		customer: customer.json(),
		platform: platform.json()
	};
}

function line(
	key: string,
	amount: number,
	debitAccountId: number,
	creditAccountId: number,
	description = key
) {
	return { key, amount, description, debitAccountId, creditAccountId };
}

before(async () => {
	app = await buildServer();
	const boot = await app.inject({
		method: 'POST',
		url: '/api/auth/bootstrap',
		payload: { username: 'florian', password: 'correct-horse' }
	});
	assert.equal(boot.statusCode, 201, boot.body);
	adminCookie = cookieFrom(boot);
	const auth = { cookie: adminCookie };

	await app.inject({
		method: 'POST',
		url: '/api/currencies',
		headers: auth,
		payload: { code: 'USD', name: 'US Dollar', symbol: '$', exchangeRate: 1, isDefault: true }
	});

	async function sub(glNumber: string, glName: string, type: string, subNumber: string, subName: string) {
		const gl = await app.inject({
			method: 'POST',
			url: '/api/gl-accounts',
			headers: auth,
			payload: { accountNumber: glNumber, name: glName, type, isActive: true }
		});
		assert.equal(gl.statusCode, 201, gl.body);
		const account = await app.inject({
			method: 'POST',
			url: '/api/subledger-accounts',
			headers: auth,
			payload: {
				glAccountId: gl.json().id,
				accountNumber: subNumber,
				name: subName,
				currencyCode: 'USD'
			}
		});
		assert.equal(account.statusCode, 201, account.body);
		return account.json().id as number;
	}

	bankId = await sub('1000', 'Cash', 'Cash', '1001', 'Bank');
	clearingId = await sub('1400', 'Clearing', 'Asset', '1401', 'Booking clearing');
	rentalId = await sub('4000', 'Rental income', 'Profit', '4001', 'Rental income');
	cleaningId = await sub('4100', 'Cleaning income', 'Profit', '4101', 'Cleaning income');
	taxId = await sub('2100', 'Taxes', 'Accounts Payable', '2101', 'Sales tax payable');
	feeId = await sub('5000', 'Platform fees', 'Loss', '5001', 'Platform fee expense');

	const clerk = await app.inject({
		method: 'POST',
		url: '/api/users',
		headers: auth,
		payload: { username: 'clerk', password: 'correct-horse', isAdmin: false, rights: 'add' }
	});
	assert.equal(clerk.statusCode, 201, clerk.body);
	const login = await app.inject({
		method: 'POST',
		url: '/api/auth/login',
		payload: { username: 'clerk', password: 'correct-horse' }
	});
	assert.equal(login.statusCode, 200, login.body);
	clerkCookie = cookieFrom(login);
});

after(async () => {
	await app.close();
});

test('booking config and platform account defaults round-trip and stay optional', async () => {
	const auth = { cookie: adminCookie };
	const initial = await app.inject({ method: 'GET', url: '/api/bookings/config', headers: auth });
	assert.equal(initial.statusCode, 200, initial.body);
	assert.equal(initial.json().accounts.cleaningFee.debitAccountId, null);
	assert.equal(initial.json().accounts.guestPayment.creditAccountId, null);

	const clerk = await app.inject({
		method: 'PUT',
		url: '/api/bookings/config',
		headers: { cookie: clerkCookie },
		payload: { cleaningFee: 50 }
	});
	assert.equal(clerk.statusCode, 403, clerk.body);

	const missing = await app.inject({
		method: 'PUT',
		url: '/api/bookings/config',
		headers: auth,
		payload: {
			accounts: { cleaningFee: { debitAccountId: 999999, creditAccountId: rentalId } }
		}
	});
	assert.equal(missing.statusCode, 400, missing.body);
	assert.match(missing.json().message, /not found/i);

	const same = await app.inject({
		method: 'PUT',
		url: '/api/bookings/config',
		headers: auth,
		payload: {
			accounts: { rentalFee: { debitAccountId: clearingId, creditAccountId: clearingId } }
		}
	});
	assert.equal(same.statusCode, 400, same.body);
	assert.match(same.json().message, /different/i);

	const saved = await app.inject({
		method: 'PUT',
		url: '/api/bookings/config',
		headers: auth,
		payload: {
			cleaningFee: 150,
			salesTaxRate: 7,
			touristTaxRate: 5,
			accounts: {
				guestPayment: { debitAccountId: bankId, creditAccountId: clearingId },
				rentalFee: { debitAccountId: clearingId, creditAccountId: rentalId },
				cleaningFee: { debitAccountId: clearingId, creditAccountId: cleaningId },
				salesTax: { debitAccountId: clearingId, creditAccountId: taxId },
				touristTax: { debitAccountId: clearingId, creditAccountId: taxId }
			}
		}
	});
	assert.equal(saved.statusCode, 200, saved.body);
	assert.equal(saved.json().cleaningFee, 150);
	assert.equal(saved.json().accounts.guestPayment.debitAccountId, bankId);
	assert.equal(saved.json().accounts.rentalFee.creditAccountId, rentalId);
	assert.equal(saved.json().accounts.cleaningFee.creditAccountId, cleaningId);
	assert.equal(saved.json().accounts.touristTax.debitAccountId, clearingId);

	const logs = await app.inject({ method: 'GET', url: '/api/audit-logs', headers: auth });
	const configLog = logs.json().find((row: { resourceType: string; resourceId: string; operation: string }) =>
		row.resourceType === 'app_settings' &&
		row.resourceId === 'booking_config' &&
		row.operation === 'UPDATE'
	);
	assert.ok(configLog, 'expected an audit row for booking defaults');
	assert.equal(configLog.actorUsername, 'florian');

	const platform = await app.inject({
		method: 'POST',
		url: '/api/bookings/platforms',
		headers: auth,
		payload: { name: `Defaults${Date.now()}`, platformFeeRate: 12 }
	});
	assert.equal(platform.statusCode, 201, platform.body);
	assert.equal(platform.json().postingDebitAccountId ?? null, null);

	const denied = await app.inject({
		method: 'PUT',
		url: `/api/bookings/platforms/${platform.json().id}`,
		headers: { cookie: clerkCookie },
		payload: { name: platform.json().name, postingDebitAccountId: feeId, postingCreditAccountId: rentalId }
	});
	assert.equal(denied.statusCode, 403, denied.body);

	const bad = await app.inject({
		method: 'PUT',
		url: `/api/bookings/platforms/${platform.json().id}`,
		headers: auth,
		payload: { name: platform.json().name, postingDebitAccountId: feeId, postingCreditAccountId: feeId }
	});
	assert.equal(bad.statusCode, 400, bad.body);

	const updated = await app.inject({
		method: 'PUT',
		url: `/api/bookings/platforms/${platform.json().id}`,
		headers: auth,
		payload: {
			name: platform.json().name,
			platformFeeRate: 12,
			postingDebitAccountId: feeId,
			postingCreditAccountId: rentalId
		}
	});
	assert.equal(updated.statusCode, 200, updated.body);
	assert.equal(updated.json().postingDebitAccountId, feeId);
	assert.equal(updated.json().postingCreditAccountId, rentalId);

	const renamed = await app.inject({
		method: 'PUT',
		url: `/api/bookings/platforms/${platform.json().id}`,
		headers: auth,
		payload: { name: platform.json().name, platformFeeRate: 12 }
	});
	assert.equal(renamed.statusCode, 200, renamed.body);
	assert.equal(renamed.json().postingDebitAccountId, feeId, 'omitted accounts must stay saved');
	assert.equal(renamed.json().postingCreditAccountId, rentalId);
});

test('draft prefills accounts and skips zero amounts', async () => {
	const auth = { cookie: adminCookie };
	const { booking, platform } = await createBooking({
		salesTax: 0,
		touristTax: 0,
		cleaningFee: 100,
		platformFee: 100,
		rentalFee: 800,
		totalPaid: 1000,
		netAmount: 1000
	});
	await app.inject({
		method: 'PUT',
		url: `/api/bookings/platforms/${platform.id}`,
		headers: auth,
		payload: {
			name: platform.name,
			postingDebitAccountId: feeId,
			postingCreditAccountId: rentalId
		}
	});

	const draft = await app.inject({
		method: 'GET',
		url: `/api/bookings/${booking.id}/posting-draft`,
		headers: auth
	});
	assert.equal(draft.statusCode, 200, draft.body);
	const body = draft.json();
	assert.equal(body.defaultEntryDate, booking.checkInDate);
	assert.equal(body.alreadyPosted, false);
	assert.equal(body.amountsMatch, true);
	const keys = body.lines.map((row: { key: string }) => row.key);
	assert.deepEqual(keys, ['guest_payment', 'rental_fee', 'cleaning_fee', 'platform_fee']);
	assert.equal(body.omitted.some((row: { key: string }) => row.key === 'sales_tax'), true);
	assert.equal(body.omitted.some((row: { key: string }) => row.key === 'tourist_tax'), true);
	const guest = body.lines.find((row: { key: string }) => row.key === 'guest_payment');
	const fee = body.lines.find((row: { key: string }) => row.key === 'platform_fee');
	assert.equal(guest.debitAccountId, bankId);
	assert.equal(guest.creditAccountId, clearingId);
	assert.equal(guest.amount, 1000);
	assert.equal(fee.debitAccountId, feeId);
	assert.equal(fee.creditAccountId, rentalId);
	assert.match(guest.description, /Ada/);
	assert.match(guest.description, new RegExp(booking.checkInDate));

	const missing = await app.inject({
		method: 'GET',
		url: '/api/bookings/999999/posting-draft',
		headers: auth
	});
	assert.equal(missing.statusCode, 404, missing.body);
});

test('posting writes every line in one transaction and does not change saved defaults', async () => {
	const auth = { cookie: adminCookie };
	const before = await journalCount();
	const { booking, platform } = await createBooking();
	const configBefore = await app.inject({ method: 'GET', url: '/api/bookings/config', headers: auth });
	await app.inject({
		method: 'PUT',
		url: `/api/bookings/platforms/${platform.id}`,
		headers: auth,
		payload: {
			name: platform.name,
			postingDebitAccountId: feeId,
			postingCreditAccountId: clearingId
		}
	});

	const failed = await app.inject({
		method: 'POST',
		url: `/api/bookings/${booking.id}/post-entries`,
		headers: auth,
		payload: {
			entryDate: '2026-07-02',
			lines: [
				line('guest_payment', 1000, bankId, clearingId, 'Should roll back'),
				line('platform_fee', 100, 999999, rentalId, 'Missing account')
			]
		}
	});
	assert.equal(failed.statusCode, 404, failed.body);
	assert.equal(await journalCount(), before);

	const posted = await app.inject({
		method: 'POST',
		url: `/api/bookings/${booking.id}/post-entries`,
		headers: auth,
		payload: {
			entryDate: '2026-07-02',
			lines: [
				line('guest_payment', 1000, bankId, clearingId, 'Guest payment edited'),
				line('rental_fee', 701, clearingId, rentalId, 'Rental fee edited'),
				line('cleaning_fee', 100, clearingId, cleaningId, 'Cleaning'),
				line('sales_tax', 80, clearingId, taxId, 'Sales tax'),
				line('tourist_tax', 20, clearingId, taxId, 'Tourist tax'),
				line('platform_fee', 100, feeId, rentalId, 'Platform fee one-off')
			]
		}
	});
	assert.equal(posted.statusCode, 201, posted.body);
	assert.equal(posted.json().count, 6);
	assert.equal(await journalCount(), before + 6);
	const entries = posted.json().entries;
	assert.equal(entries[0].bookingId, booking.id);
	assert.equal(entries[0].customerId, booking.customerId);
	assert.equal(entries[0].category, 'Booking');
	assert.equal(entries[0].comment, `Booking #${booking.id}`);
	assert.equal(entries[0].amount, 1000);
	assert.equal(entries[1].amount, 701);
	assert.equal(entries[1].debitAccountId, clearingId);
	assert.equal(entries[1].creditAccountId, rentalId);
	assert.equal(entries[5].debitAccountId, feeId);
	assert.equal(entries[5].creditAccountId, rentalId);
	assert.match(String(entries[0].entryDate), /2026-07-02/);

	const again = await app.inject({
		method: 'POST',
		url: `/api/bookings/${booking.id}/post-entries`,
		headers: auth,
		payload: {
			entryDate: '2026-07-03',
			lines: [line('guest_payment', 1000, bankId, clearingId, 'Duplicate')]
		}
	});
	assert.equal(again.statusCode, 409, again.body);
	assert.match(again.json().message, /already posted/i);
	assert.equal(await journalCount(), before + 6);

	const bookingAfter = await app.inject({
		method: 'GET',
		url: `/api/bookings/${booking.id}`,
		headers: auth
	});
	assert.equal(bookingAfter.json().rentalFee, 700);
	assert.equal(bookingAfter.json().totalPaid, 1000);

	const configAfter = await app.inject({ method: 'GET', url: '/api/bookings/config', headers: auth });
	assert.deepEqual(configAfter.json().accounts, configBefore.json().accounts);
	const platformAfter = await app.inject({ method: 'GET', url: '/api/bookings/platforms', headers: auth });
	const savedPlatform = platformAfter.json().find((row: { id: number }) => row.id === platform.id);
	assert.equal(savedPlatform.postingDebitAccountId, feeId);
	assert.equal(savedPlatform.postingCreditAccountId, clearingId);

	const list = await app.inject({ method: 'GET', url: '/api/bookings', headers: auth });
	const listed = list.json().find((row: { id: number }) => row.id === booking.id);
	assert.equal(listed.postedEntryCount, 6);

	const removeBooking = await app.inject({
		method: 'DELETE',
		url: `/api/bookings/${booking.id}`,
		headers: auth
	});
	assert.equal(removeBooking.statusCode, 409, removeBooking.body);

	const logs = await app.inject({ method: 'GET', url: '/api/audit-logs', headers: auth });
	for (const entry of entries) {
		const row = logs.json().find((log: { resourceType: string; resourceId: string; operation: string }) =>
			log.resourceType === 'journal_entry' &&
			log.operation === 'CREATE' &&
			String(log.resourceId) === String(entry.id)
		);
		assert.ok(row, `missing audit row for journal ${entry.id}`);
		assert.equal(row.actorUsername, 'florian');
		assert.match(row.description, new RegExp(`booking #${booking.id}`, 'i'));
	}

	for (const entry of entries) {
		const removed = await app.inject({
			method: 'DELETE',
			url: `/api/journal-entries/${entry.id}`,
			headers: auth
		});
		assert.equal(removed.statusCode, 204, removed.body);
	}
	const reposted = await app.inject({
		method: 'POST',
		url: `/api/bookings/${booking.id}/post-entries`,
		headers: auth,
		payload: {
			entryDate: '2026-07-04',
			lines: [line('cleaning_fee', 100, clearingId, cleaningId, 'Cleaning again')]
		}
	});
	assert.equal(reposted.statusCode, 201, reposted.body);
	assert.equal(reposted.json().count, 1);
});

test('posting rejects bad dates, lines, and accounts before writing', async () => {
	const auth = { cookie: adminCookie };
	const { booking } = await createBooking();
	const before = await journalCount();

	const anon = await app.inject({
		method: 'POST',
		url: `/api/bookings/${booking.id}/post-entries`,
		payload: { entryDate: '2026-07-01', lines: [line('guest_payment', 10, bankId, clearingId)] }
	});
	assert.equal(anon.statusCode, 401, anon.body);

	const cases: Array<{ payload: unknown; status: number; pattern: RegExp }> = [
		{ payload: { lines: [line('guest_payment', 10, bankId, clearingId)] }, status: 400, pattern: /date/i },
		{ payload: { entryDate: '', lines: [line('guest_payment', 10, bankId, clearingId)] }, status: 400, pattern: /date/i },
		{ payload: { entryDate: '2026-02-31', lines: [line('guest_payment', 10, bankId, clearingId)] }, status: 400, pattern: /date/i },
		{ payload: { entryDate: 'today', lines: [line('guest_payment', 10, bankId, clearingId)] }, status: 400, pattern: /date/i },
		{ payload: { entryDate: '2026-07-01', lines: [] }, status: 400, pattern: /at least one/i },
		{
			payload: {
				entryDate: '2026-07-01',
				lines: [line('guest_payment', 10, bankId, clearingId), line('guest_payment', 5, bankId, rentalId)]
			},
			status: 400,
			pattern: /duplicate/i
		},
		{
			payload: { entryDate: '2026-07-01', lines: [line('not_a_line', 10, bankId, clearingId)] },
			status: 400,
			pattern: /invalid|enum/i
		},
		{
			payload: { entryDate: '2026-07-01', lines: [line('guest_payment', 0, bankId, clearingId)] },
			status: 400,
			pattern: /greater than 0|at least/i
		},
		{
			payload: { entryDate: '2026-07-01', lines: [line('guest_payment', -5, bankId, clearingId)] },
			status: 400,
			pattern: /greater than 0|at least/i
		},
		{
			payload: { entryDate: '2026-07-01', lines: [line('guest_payment', 10, bankId, bankId)] },
			status: 400,
			pattern: /different/i
		}
	];
	for (const item of cases) {
		const res = await app.inject({
			method: 'POST',
			url: `/api/bookings/${booking.id}/post-entries`,
			headers: auth,
			payload: item.payload
		});
		assert.equal(res.statusCode, item.status, res.body);
		assert.match(res.json().message, item.pattern, res.body);
	}

	const missingBooking = await app.inject({
		method: 'POST',
		url: '/api/bookings/999999/post-entries',
		headers: auth,
		payload: { entryDate: '2026-07-01', lines: [line('guest_payment', 10, bankId, clearingId)] }
	});
	assert.equal(missingBooking.statusCode, 404, missingBooking.body);
	assert.equal(await journalCount(), before);
});

test('an add-only user can post and is recorded on the audit row', async () => {
	const { booking } = await createBooking();
	const posted = await app.inject({
		method: 'POST',
		url: `/api/bookings/${booking.id}/post-entries`,
		headers: { cookie: clerkCookie },
		payload: {
			entryDate: '2026-08-01',
			lines: [line('rental_fee', 700, clearingId, rentalId, 'Clerk rental')]
		}
	});
	assert.equal(posted.statusCode, 201, posted.body);
	const entry = posted.json().entries[0];
	const logs = await app.inject({
		method: 'GET',
		url: '/api/audit-logs',
		headers: { cookie: adminCookie }
	});
	const row = logs.json().find((log: { resourceType: string; resourceId: string; operation: string }) =>
		log.resourceType === 'journal_entry' &&
		log.operation === 'CREATE' &&
		String(log.resourceId) === String(entry.id)
	);
	assert.ok(row);
	assert.equal(row.actorUsername, 'clerk');
});

test('a closed financial year rejects the posting and leaves no entries', async () => {
	const auth = { cookie: adminCookie };
	const closed = await app.inject({
		method: 'POST',
		url: '/api/financial-years/close',
		headers: auth,
		payload: { fyYear: 2024 }
	});
	assert.equal(closed.statusCode, 201, closed.body);

	const { booking } = await createBooking({
		checkInDate: '2024-06-01',
		checkOutDate: '2024-06-04'
	});
	const before = await journalCount();
	const blocked = await app.inject({
		method: 'POST',
		url: `/api/bookings/${booking.id}/post-entries`,
		headers: auth,
		payload: {
			entryDate: '2024-06-15',
			lines: [
				line('guest_payment', 1000, bankId, clearingId, 'Closed year guest'),
				line('rental_fee', 700, clearingId, rentalId, 'Closed year rental')
			]
		}
	});
	assert.equal(blocked.statusCode, 403, blocked.body);
	assert.match(blocked.json().message, /closed/i);
	assert.equal(await journalCount(), before);

	const draft = await app.inject({
		method: 'GET',
		url: `/api/bookings/${booking.id}/posting-draft`,
		headers: auth
	});
	assert.equal(draft.json().alreadyPosted, false);
	assert.equal(draft.json().defaultEntryDate, '2024-06-01');

	const later = await app.inject({
		method: 'POST',
		url: `/api/bookings/${booking.id}/post-entries`,
		headers: auth,
		payload: {
			entryDate: '2026-09-01',
			lines: [line('guest_payment', 1000, bankId, clearingId, 'Open year guest')]
		}
	});
	assert.equal(later.statusCode, 201, later.body);
	assert.equal(later.json().count, 1);
	assert.equal(await journalCount(), before + 1);
});
