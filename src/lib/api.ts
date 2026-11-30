import type { CheckReferenceReport } from './check-reference-report';

export type {
	CheckReferenceReport,
	CheckReferenceBalance,
	CheckReferenceEntry,
	CheckReferenceStatus
} from './check-reference-report';

// API base URL - configurable via environment variable or auto-detect
// Priority: 1) PUBLIC_API_URL env var, 2) Auto-detect based on frontend port
// In production, the frontend and backend can run on different ports
/** Always same-origin. The SvelteKit server proxies /api to the loopback backend. */
const getApiBaseUrl = () => '';

// Generic fetch wrapper with error handling
async function apiFetch<T>(
	endpoint: string,
	options: RequestInit = {}
): Promise<T> {
	// Call getApiBaseUrl() at request time, not module load time
	const url = `${getApiBaseUrl()}${endpoint}`;

	try {
		// Only set Content-Type header if there's a body
		const headers: Record<string, string> = { ...(options.headers as Record<string, string>) };
		if (options.body) {
			headers['Content-Type'] = 'application/json';
		}

		const response = await fetch(url, {
			...options,
			credentials: 'same-origin',
			headers
		});

		if (response.status === 401 && typeof window !== 'undefined' && !endpoint.startsWith('/api/auth/')) {
			if (!window.location.pathname.startsWith('/login')) {
				window.location.assign('/login');
			}
		}

		if (!response.ok) {
			const error = await response.json().catch(() => ({
				error: 'Unknown Error',
				message: response.statusText
			}));
			throw new Error(error.message || `HTTP ${response.status}`);
		}

		// Handle 204 No Content
		if (response.status === 204) {
			return undefined as T;
		}

		return await response.json();
	} catch (error) {
		if (error instanceof Error) {
			throw error;
		}
		throw new Error('Network error');
	}
}

// ========================================
// Currencies API
// ========================================
export interface Currency {
	code: string;
	name: string;
	symbol: string;
	exchangeRate: number;
	isDefault: boolean;
}

export const currenciesAPI = {
	async list(): Promise<Currency[]> {
		return apiFetch('/api/currencies');
	},

	async get(code: string): Promise<Currency> {
		return apiFetch(`/api/currencies/${code}`);
	},

	async create(data: Omit<Currency, 'code'> & { code: string }): Promise<Currency> {
		return apiFetch('/api/currencies', {
			method: 'POST',
			body: JSON.stringify(data)
		});
	},

	async update(code: string, data: Partial<Currency>): Promise<Currency> {
		return apiFetch(`/api/currencies/${code}`, {
			method: 'PUT',
			body: JSON.stringify(data)
		});
	},

	async delete(code: string): Promise<void> {
		return apiFetch(`/api/currencies/${code}`, {
			method: 'DELETE'
		});
	}
};

// ========================================
// GL Accounts API
// ========================================
export type AccountType = 'Asset' | 'Cash' | 'Accounts Receivable' | 'Equity' | 'Accounts Payable' | 'Profit' | 'Loss' | 'Opening Balance';

export interface GLAccount {
	id: number;
	accountNumber: string;
	name: string;
	type: AccountType;
	description?: string | null;
	isActive: boolean;
	createdAt: Date;
	updatedAt: Date;
}

export const glAccountsAPI = {
	async list(params?: { active?: boolean; type?: AccountType }): Promise<GLAccount[]> {
		const query = new URLSearchParams();
		if (params?.active !== undefined) query.set('active', String(params.active));
		if (params?.type) query.set('type', params.type);

		const queryString = query.toString();
		return apiFetch(`/api/gl-accounts${queryString ? `?${queryString}` : ''}`);
	},

	async get(id: number): Promise<GLAccount> {
		return apiFetch(`/api/gl-accounts/${id}`);
	},

	async create(data: Omit<GLAccount, 'id' | 'createdAt' | 'updatedAt'>): Promise<GLAccount> {
		return apiFetch('/api/gl-accounts', {
			method: 'POST',
			body: JSON.stringify(data)
		});
	},

	async update(id: number, data: Partial<Omit<GLAccount, 'id' | 'createdAt' | 'updatedAt'>>): Promise<GLAccount> {
		return apiFetch(`/api/gl-accounts/${id}`, {
			method: 'PUT',
			body: JSON.stringify(data)
		});
	},

	async delete(id: number): Promise<void> {
		return apiFetch(`/api/gl-accounts/${id}`, {
			method: 'DELETE'
		});
	}
};

// ========================================
// Subledger Accounts API
// ========================================
export interface SubledgerAccount {
	id: number;
	glAccountId: number;
	accountNumber: string;
	name: string;
	currencyCode: string;
	description?: string | null;
	isActive: boolean;
	createdAt: Date;
	updatedAt: Date;
}

export const subledgerAccountsAPI = {
	async list(params?: { active?: boolean; glAccountId?: number; currencyCode?: string }): Promise<SubledgerAccount[]> {
		const query = new URLSearchParams();
		if (params?.active !== undefined) query.set('active', String(params.active));
		if (params?.glAccountId) query.set('glAccountId', String(params.glAccountId));
		if (params?.currencyCode) query.set('currencyCode', params.currencyCode);

		const queryString = query.toString();
		return apiFetch(`/api/subledger-accounts${queryString ? `?${queryString}` : ''}`);
	},

	async get(id: number): Promise<SubledgerAccount> {
		return apiFetch(`/api/subledger-accounts/${id}`);
	},

	async create(data: Omit<SubledgerAccount, 'id' | 'createdAt' | 'updatedAt'>): Promise<SubledgerAccount> {
		return apiFetch('/api/subledger-accounts', {
			method: 'POST',
			body: JSON.stringify(data)
		});
	},

	async update(id: number, data: Partial<Omit<SubledgerAccount, 'id' | 'createdAt' | 'updatedAt'>>): Promise<SubledgerAccount> {
		return apiFetch(`/api/subledger-accounts/${id}`, {
			method: 'PUT',
			body: JSON.stringify(data)
		});
	},

	async delete(id: number): Promise<void> {
		return apiFetch(`/api/subledger-accounts/${id}`, {
			method: 'DELETE'
		});
	}
};

// ========================================
// Vendors API
// ========================================
export interface Vendor {
	id: number;
	name: string;
	address?: string | null;
	phone?: string | null;
	email?: string | null;
	website?: string | null;
	comments?: string | null;
	createdAt: Date;
	updatedAt: Date;
}

export const vendorsAPI = {
	async list(params?: { search?: string }): Promise<Vendor[]> {
		const query = new URLSearchParams();
		if (params?.search) query.set('search', params.search);

		const queryString = query.toString();
		return apiFetch(`/api/vendors${queryString ? `?${queryString}` : ''}`);
	},

	async get(id: number): Promise<Vendor> {
		return apiFetch(`/api/vendors/${id}`);
	},

	async create(data: Omit<Vendor, 'id' | 'createdAt' | 'updatedAt'>): Promise<Vendor> {
		return apiFetch('/api/vendors', {
			method: 'POST',
			body: JSON.stringify(data)
		});
	},

	async update(id: number, data: Partial<Omit<Vendor, 'id' | 'createdAt' | 'updatedAt'>>): Promise<Vendor> {
		return apiFetch(`/api/vendors/${id}`, {
			method: 'PUT',
			body: JSON.stringify(data)
		});
	},

	async delete(id: number): Promise<void> {
		return apiFetch(`/api/vendors/${id}`, {
			method: 'DELETE'
		});
	},

	async getJournalEntries(id: number): Promise<JournalEntry[]> {
		return apiFetch(`/api/vendors/${id}/journal-entries`);
	},

	async downloadCSV(): Promise<void> {
		const url = `${getApiBaseUrl()}/api/vendors/export/csv`;
		const response = await fetch(url);
		if (!response.ok) throw new Error('Failed to download CSV');

		const blob = await response.blob();
		const downloadUrl = window.URL.createObjectURL(blob);
		const a = document.createElement('a');
		a.href = downloadUrl;
		a.download = 'vendors.csv';
		document.body.appendChild(a);
		a.click();
		document.body.removeChild(a);
		window.URL.revokeObjectURL(downloadUrl);
	},

	async uploadCSV(file: File): Promise<{
		success: number;
		failed: number;
		errors: string[];
		message?: string;
	}> {
		const formData = new FormData();
		formData.append('file', file);

		const response = await fetch(
			`${getApiBaseUrl()}/api/vendors/import/csv`,
			{ method: 'POST', body: formData }
		);

		if (response.status === 400) return response.json();
		if (!response.ok) {
			const error = await response.json().catch(() => ({ message: response.statusText }));
			throw new Error(error.message || `HTTP ${response.status}`);
		}
		return response.json();
	}
};

// ========================================
// Customers API
// ========================================
export interface Customer {
	id: number;
	firstName: string;
	lastName: string;
	email?: string | null;
	phone?: string | null;
	country?: string | null;
	state?: string | null;
	zipCode?: string | null;
	city?: string | null;
	street?: string | null;
	streetNumber?: string | null;
	contactMethod?: string | null;
	comment?: string | null;
	createdAt: Date;
	updatedAt: Date;
}

export const customersAPI = {
	async list(params?: { search?: string }): Promise<Customer[]> {
		const query = new URLSearchParams();
		if (params?.search) query.set('search', params.search);

		const queryString = query.toString();
		return apiFetch(`/api/customers${queryString ? `?${queryString}` : ''}`);
	},

	async get(id: number): Promise<Customer> {
		return apiFetch(`/api/customers/${id}`);
	},

	async create(data: Omit<Customer, 'id' | 'createdAt' | 'updatedAt'>): Promise<Customer> {
		return apiFetch('/api/customers', {
			method: 'POST',
			body: JSON.stringify(data)
		});
	},

	async update(id: number, data: Partial<Omit<Customer, 'id' | 'createdAt' | 'updatedAt'>>): Promise<Customer> {
		return apiFetch(`/api/customers/${id}`, {
			method: 'PUT',
			body: JSON.stringify(data)
		});
	},

	async delete(id: number): Promise<void> {
		return apiFetch(`/api/customers/${id}`, {
			method: 'DELETE'
		});
	},

	async getPurchases(id: number): Promise<CustomerPurchase[]> {
		return apiFetch(`/api/customers/${id}/purchases`);
	},

	async getBookings(id: number): Promise<CustomerBooking[]> {
		return apiFetch(`/api/customers/${id}/bookings`);
	},

	async downloadCSV(): Promise<void> {
		const url = `${getApiBaseUrl()}/api/customers/export/csv`;
		const response = await fetch(url);
		if (!response.ok) throw new Error('Failed to download CSV');

		const blob = await response.blob();
		const downloadUrl = window.URL.createObjectURL(blob);
		const a = document.createElement('a');
		a.href = downloadUrl;
		a.download = 'customers.csv';
		document.body.appendChild(a);
		a.click();
		document.body.removeChild(a);
		window.URL.revokeObjectURL(downloadUrl);
	},

	async uploadCSV(file: File): Promise<{
		success: number;
		failed: number;
		errors: string[];
		message?: string;
	}> {
		const formData = new FormData();
		formData.append('file', file);

		const response = await fetch(
			`${getApiBaseUrl()}/api/customers/import/csv`,
			{ method: 'POST', body: formData }
		);

		if (response.status === 400) return response.json();
		if (!response.ok) {
			const error = await response.json().catch(() => ({ message: response.statusText }));
			throw new Error(error.message || `HTTP ${response.status}`);
		}
		return response.json();
	}
};

// ========================================
// Journal Entries API
// ========================================
export interface JournalEntry {
	id: number;
	entryDate: Date;
	amount: number;
	currencyCode: string;
	amountInUSD: number;
	debitAccountId: number;
	creditAccountId: number;
	/** GL type of the debit subledger (e.g. Asset, Cash, Loss). */
	debitAccountType?: AccountType | null;
	/** GL type of the credit subledger (e.g. Asset, Cash, Loss). */
	creditAccountType?: AccountType | null;
	description: string;
	category?: string | null;
	comment?: string | null;
	/** Check number or external reference for matching related entries */
	checkReference?: string | null;
	vendorId?: number | null;
	customerId?: number | null;
	/** Booking this entry was posted from, when it came from Post entries for booking. */
	bookingId?: number | null;
	customerName?: string | null;
	customerLastName?: string | null;
	inventoryItemId?: number | null;
	inventoryLinkType?: 'sale' | 'own_use' | 'gift' | null;
	inventoryItemName?: string | null;
	fixedAssetId?: number | null;
	isDepreciation?: boolean;
	investmentId?: number | null;
	/** Signed quantity when linked to an investment (buy = +, sell = −). */
	investmentQuantity?: number | null;
	createdAt: Date;
	updatedAt: Date;
}

export const journalEntriesAPI = {
	async list(params?: {
		startDate?: Date;
		endDate?: Date;
		debitAccountId?: number;
		creditAccountId?: number;
		category?: string;
		/** Only entries with no category */
		uncategorized?: boolean;
		currencyCode?: string;
		customerId?: number;
		inventoryItemId?: number;
		fixedAssetId?: number;
		investmentId?: number;
		/** Exact check / reference number */
		checkReference?: string;
	}): Promise<JournalEntry[]> {
		const query = new URLSearchParams();
		if (params?.startDate) query.set('startDate', params.startDate.toISOString());
		if (params?.endDate) query.set('endDate', params.endDate.toISOString());
		if (params?.debitAccountId) query.set('debitAccountId', String(params.debitAccountId));
		if (params?.creditAccountId) query.set('creditAccountId', String(params.creditAccountId));
		if (params?.uncategorized) query.set('uncategorized', 'true');
		else if (params?.category) query.set('category', params.category);
		if (params?.currencyCode) query.set('currencyCode', params.currencyCode);
		if (params?.customerId) query.set('customerId', String(params.customerId));
		if (params?.inventoryItemId) query.set('inventoryItemId', String(params.inventoryItemId));
		if (params?.fixedAssetId) query.set('fixedAssetId', String(params.fixedAssetId));
		if (params?.investmentId) query.set('investmentId', String(params.investmentId));
		if (params?.checkReference) query.set('checkReference', params.checkReference);

		const queryString = query.toString();
		return apiFetch(`/api/journal-entries${queryString ? `?${queryString}` : ''}`);
	},

	async get(id: number): Promise<JournalEntry> {
		return apiFetch(`/api/journal-entries/${id}`);
	},

	async create(data: Omit<JournalEntry, 'id' | 'amountInUSD' | 'createdAt' | 'updatedAt'>): Promise<JournalEntry> {
		return apiFetch('/api/journal-entries', {
			method: 'POST',
			body: JSON.stringify(data)
		});
	},

	async update(id: number, data: Partial<Omit<JournalEntry, 'id' | 'amountInUSD' | 'createdAt' | 'updatedAt'>>): Promise<JournalEntry> {
		return apiFetch(`/api/journal-entries/${id}`, {
			method: 'PUT',
			body: JSON.stringify(data)
		});
	},

	async delete(id: number): Promise<void> {
		return apiFetch(`/api/journal-entries/${id}`, {
			method: 'DELETE'
		});
	},

	/** Count of all journal entries (Settings / danger zone). */
	async count(): Promise<{ count: number }> {
		return apiFetch('/api/journal-entries/count');
	},

	/**
	 * Delete every journal entry. Requires confirmation phrase
	 * `DELETE ALL JOURNAL ENTRIES`. Also removes journal-linked attachment files.
	 */
	async deleteAll(confirmation: string): Promise<{
		deleted: number;
		attachmentsDeleted: number;
		message: string;
	}> {
		return apiFetch('/api/journal-entries/delete-all', {
			method: 'POST',
			body: JSON.stringify({ confirmation })
		});
	},

	async metaValues(): Promise<{ categories: string[]; descriptions: string[] }> {
		return apiFetch('/api/journal-entries/meta/values');
	},

	async bulkUpdate(data: {
		field: 'category' | 'description' | 'copy_description_to_category';
		matchValue?: string;
		newValue?: string;
		startDate?: Date;
		endDate?: Date;
		preview?: boolean;
	}): Promise<{
		preview: boolean;
		count: number;
		updated?: number;
		field: string;
		matchValue?: string;
		newValue?: string;
		sample?: Array<{
			id: number;
			entryDate: Date;
			description: string;
			category?: string | null;
			categoryAfter?: string;
			descriptionAfter?: string;
			amount: number;
			currencyCode: string;
		}>;
	}> {
		return apiFetch('/api/journal-entries/bulk-update', {
			method: 'POST',
			body: JSON.stringify(data)
		});
	},

	/** Apply fields to specific journal entries selected by ID. */
	async bulkSet(data: {
		ids: number[];
		set: {
			description?: string;
			category?: string | null;
			comment?: string | null;
			debitAccountId?: number;
			creditAccountId?: number;
			vendorId?: number | null;
			customerId?: number | null;
			currencyCode?: string;
			entryDate?: Date;
		};
	}): Promise<{ updated: number; ids: number[]; set: Record<string, unknown> }> {
		return apiFetch('/api/journal-entries/bulk-set', {
			method: 'POST',
			body: JSON.stringify(data)
		});
	},

	async downloadCSV(params?: {
		startDate?: Date;
		endDate?: Date;
		debitAccountId?: number;
		creditAccountId?: number;
		category?: string;
		uncategorized?: boolean;
		currencyCode?: string;
	}): Promise<void> {
		const query = new URLSearchParams();
		if (params?.startDate) query.set('startDate', params.startDate.toISOString());
		if (params?.endDate) query.set('endDate', params.endDate.toISOString());
		if (params?.debitAccountId) query.set('debitAccountId', String(params.debitAccountId));
		if (params?.creditAccountId) query.set('creditAccountId', String(params.creditAccountId));
		if (params?.uncategorized) query.set('uncategorized', 'true');
		else if (params?.category) query.set('category', params.category);
		if (params?.currencyCode) query.set('currencyCode', params.currencyCode);

		const queryString = query.toString();
		const url = `${getApiBaseUrl()}/api/journal-entries/export/csv${queryString ? `?${queryString}` : ''}`;

		// Download the CSV file
		const response = await fetch(url);
		if (!response.ok) {
			throw new Error('Failed to download CSV');
		}

		const blob = await response.blob();
		const downloadUrl = window.URL.createObjectURL(blob);
		const a = document.createElement('a');
		a.href = downloadUrl;
		a.download = 'journal-entries.csv';
		document.body.appendChild(a);
		a.click();
		document.body.removeChild(a);
		window.URL.revokeObjectURL(downloadUrl);
	},

	async uploadCSV(file: File): Promise<{
		success: number;
		failed: number;
		errors: string[];
		message?: string;
	}> {
		const formData = new FormData();
		formData.append('file', file);

		const response = await fetch(
			`${getApiBaseUrl()}/api/journal-entries/import/csv`,
			{
				method: 'POST',
				body: formData
			}
		);

		// For validation errors (400), return the error details instead of throwing
		if (response.status === 400) {
			return response.json();
		}

		// For other errors, throw
		if (!response.ok) {
			const error = await response.json().catch(() => ({
				error: 'Unknown Error',
				message: response.statusText
			}));
			throw new Error(error.message || `HTTP ${response.status}`);
		}

		return response.json();
	}
};

// ========================================
// Attachments API
// ========================================
export interface Attachment {
	id: number;
	journalEntryId: number | null;
	bookingId: number | null;
	inventoryItemId: number | null;
	filename: string;
	storedFilename: string;
	mimeType: string;
	fileSize: number;
	uploadedAt: Date;
}

async function uploadErrorMessage(response: Response): Promise<string> {
	const fallback = response.statusText || `Upload failed (HTTP ${response.status})`;
	const raw = await response.text();
	if (!raw.trim()) return fallback;
	try {
		const parsed = JSON.parse(raw) as { message?: string };
		if (parsed.message) return parsed.message;
	} catch {
		// SvelteKit's CSRF and body-limit responses are plain text.
	}
	return raw.trim().slice(0, 300);
}

export const attachmentsAPI = {
	async list(params?: { journalEntryId?: number; bookingId?: number; inventoryItemId?: number }): Promise<Attachment[]> {
		const query = new URLSearchParams();
		if (params?.journalEntryId) query.set('journalEntryId', String(params.journalEntryId));
		if (params?.bookingId) query.set('bookingId', String(params.bookingId));
		if (params?.inventoryItemId) query.set('inventoryItemId', String(params.inventoryItemId));

		const queryString = query.toString();
		return apiFetch(`/api/attachments${queryString ? `?${queryString}` : ''}`);
	},

	async get(id: number): Promise<Attachment> {
		return apiFetch(`/api/attachments/${id}`);
	},

	async upload(journalEntryId: number, file: File): Promise<Attachment> {
		const formData = new FormData();
		formData.append('file', file);

		const response = await fetch(
			`${getApiBaseUrl()}/api/attachments?journalEntryId=${journalEntryId}`,
			{
				method: 'POST',
				body: formData
			}
		);

		if (!response.ok) {
			throw new Error(await uploadErrorMessage(response));
		}

		return response.json();
	},

	async uploadToBooking(bookingId: number, file: File): Promise<Attachment> {
		const formData = new FormData();
		formData.append('file', file);

		const response = await fetch(
			`${getApiBaseUrl()}/api/attachments?bookingId=${bookingId}`,
			{
				method: 'POST',
				body: formData
			}
		);

		if (!response.ok) {
			throw new Error(await uploadErrorMessage(response));
		}

		return response.json();
	},

	async uploadToInventoryItem(inventoryItemId: number, file: File): Promise<Attachment> {
		const formData = new FormData();
		formData.append('file', file);

		const response = await fetch(
			`${getApiBaseUrl()}/api/attachments?inventoryItemId=${inventoryItemId}`,
			{
				method: 'POST',
				body: formData
			}
		);

		if (!response.ok) {
			throw new Error(await uploadErrorMessage(response));
		}

		return response.json();
	},

	getDownloadUrl(id: number): string {
		return `${getApiBaseUrl()}/api/attachments/${id}/download`;
	},

	async delete(id: number): Promise<void> {
		return apiFetch(`/api/attachments/${id}`, {
			method: 'DELETE'
		});
	}
};

// ========================================
// Budgets API
// ========================================
export interface Budget {
	id: number;
	subledgerAccountId: number;
	year: number;
	amount: number;
	createdAt: Date;
	updatedAt: Date;
}

export const budgetsAPI = {
	async list(params?: { year?: number; subledgerAccountId?: number }): Promise<Budget[]> {
		const query = new URLSearchParams();
		if (params?.year) query.set('year', String(params.year));
		if (params?.subledgerAccountId) query.set('subledgerAccountId', String(params.subledgerAccountId));

		const queryString = query.toString();
		return apiFetch(`/api/budgets${queryString ? `?${queryString}` : ''}`);
	},

	async create(data: { subledgerAccountId: number; year: number; amount: number }): Promise<Budget> {
		return apiFetch('/api/budgets', {
			method: 'POST',
			body: JSON.stringify(data)
		});
	},

	async update(id: number, data: { amount: number }): Promise<Budget> {
		return apiFetch(`/api/budgets/${id}`, {
			method: 'PUT',
			body: JSON.stringify(data)
		});
	},

	async delete(id: number): Promise<void> {
		return apiFetch(`/api/budgets/${id}`, {
			method: 'DELETE'
		});
	}
};

// ========================================
// Reports API
// ========================================
export interface AccountBalance {
	accountId: number;
	accountNumber: string;
	accountName: string;
	glAccountId: number;
	glAccountNumber: string;
	glAccountName: string;
	glAccountType: string;
	balance: number;
	budget?: number;
}

export interface GLAccountGroup {
	glAccountId: number;
	glAccountNumber: string;
	glAccountName: string;
	glAccountType: string;
	totalBalance: number;
	subledgerAccounts: AccountBalance[];
}

export interface CategoryBreakdown {
	category: string;
	balance: number;
}

export interface BalanceSheetReport {
	asOfDate: Date;
	currencyCode: string;
	assets: {
		accounts: GLAccountGroup[];
		total: number;
	};
	liabilities: {
		accounts: GLAccountGroup[];
		total: number;
	};
	equity: {
		accounts: GLAccountGroup[];
		/** Net income still in P&L (not yet closed to a year-specific RE account). */
		retainedEarnings: number;
		/** Display label for the unclosed earnings line (e.g. "Net Income (unclosed)"). */
		retainedEarningsLabel?: string;
		total: number;
	};
	totalLiabilitiesAndEquity: number;
	balanced: boolean;
}

export interface ProfitLossReport {
	startDate: Date;
	endDate: Date;
	currencyCode: string;
	revenue: {
		accounts: GLAccountGroup[];
		total: number;
	};
	expenses: {
		accounts: GLAccountGroup[];
		total: number;
	};
	netIncome: number;
}

export interface QuarterlyLineItem {
	accountId: number;
	accountNumber: string;
	name: string;
	amount: number;
	/** Full financial-year budget. Null when this subaccount has no budget. */
	budget: number | null;
	/** This quarter's amount as a percent of the annual budget. */
	budgetPercent: number | null;
	/** This quarter's amount is above the full-year budget. */
	overBudget: boolean;
}

/** A general-ledger account with its non-zero subaccounts. */
export interface QuarterlyAccountGroup {
	glAccountId: number;
	accountNumber: string;
	name: string;
	amount: number;
	/** Sum of annual budgets for subaccounts in this group that have one. */
	budget: number | null;
	budgetPercent: number | null;
	overBudget: boolean;
	subaccounts: QuarterlyLineItem[];
}

export interface QuarterlyMonth {
	year: number;
	month: number;
	label: string;
	income: number;
	expenses: number;
	netIncome: number;
}

export interface QuarterlyReport {
	fyYear: number;
	quarter: number;
	label: string;
	startDate: Date;
	endDate: Date;
	currencyCode: string;
	income: number;
	expenses: number;
	netIncome: number;
	/** Months in the quarter that had income or expenses. Zero months are omitted. */
	months: QuarterlyMonth[];
	/** Income rolled up by general-ledger account, then subaccount. Zero balances are omitted. */
	incomeGroups: QuarterlyAccountGroup[];
	/** Expenses rolled up by general-ledger account, then subaccount. Zero balances are omitted. */
	expenseGroups: QuarterlyAccountGroup[];
	/** Cash on hand as of the end of the quarter. */
	cashTotal: number;
	/** Cash accounts as of the end of the quarter, by general-ledger account, then subaccount. */
	cashGroups: QuarterlyAccountGroup[];
	/** True when the Budgets module is turned on. */
	budgetsEnabled: boolean;
}

export interface MonthlyOverviewPoint {
	year: number;
	month: number;
	label: string;
	startDate: Date;
	endDate: Date;
	netIncome: number;
	totalEquity: number;
}

export interface MonthlyOverviewReport {
	currencyCode: string;
	months: MonthlyOverviewPoint[];
}

export interface TrialBalanceReport {
	asOfDate: Date;
	currencyCode: string;
	accounts: (AccountBalance & { debit: number; credit: number })[];
	totalDebits: number;
	totalCredits: number;
	balanced: boolean;
}

export interface LedgerEntry extends JournalEntry {
	debit: number;
	credit: number;
	balance: number;
}

export interface AccountLedger {
	account: {
		id: number;
		accountNumber: string;
		accountName: string;
		glAccountNumber: string;
		glAccountName: string;
		glAccountType: string;
	};
	entries: LedgerEntry[];
	finalBalance: number;
}

export const reportsAPI = {
	async balanceSheet(params?: { endDate?: Date; currencyCode?: string }): Promise<BalanceSheetReport> {
		const query = new URLSearchParams();
		if (params?.endDate) query.set('endDate', params.endDate.toISOString());
		if (params?.currencyCode) query.set('currencyCode', params.currencyCode);

		const queryString = query.toString();
		return apiFetch(`/api/reports/balance-sheet${queryString ? `?${queryString}` : ''}`);
	},

	async profitLoss(params?: { startDate?: Date; endDate?: Date; currencyCode?: string }): Promise<ProfitLossReport> {
		const query = new URLSearchParams();
		if (params?.startDate) query.set('startDate', params.startDate.toISOString());
		if (params?.endDate) query.set('endDate', params.endDate.toISOString());
		if (params?.currencyCode) query.set('currencyCode', params.currencyCode);

		const queryString = query.toString();
		return apiFetch(`/api/reports/profit-loss${queryString ? `?${queryString}` : ''}`);
	},

	async quarterly(params: {
		fyYear: number;
		quarter: number;
		currencyCode?: string;
	}): Promise<QuarterlyReport> {
		const query = new URLSearchParams();
		query.set('fyYear', String(params.fyYear));
		query.set('quarter', String(params.quarter));
		if (params.currencyCode) query.set('currencyCode', params.currencyCode);
		return apiFetch(`/api/reports/quarterly?${query.toString()}`);
	},

	async monthlyOverview(params?: {
		months?: number;
		currencyCode?: string;
	}): Promise<MonthlyOverviewReport> {
		const query = new URLSearchParams();
		if (params?.months != null) query.set('months', String(params.months));
		if (params?.currencyCode) query.set('currencyCode', params.currencyCode);

		const queryString = query.toString();
		return apiFetch(`/api/reports/monthly-overview${queryString ? `?${queryString}` : ''}`);
	},

	async trialBalance(params?: { endDate?: Date; currencyCode?: string }): Promise<TrialBalanceReport> {
		const query = new URLSearchParams();
		if (params?.endDate) query.set('endDate', params.endDate.toISOString());
		if (params?.currencyCode) query.set('currencyCode', params.currencyCode);

		const queryString = query.toString();
		return apiFetch(`/api/reports/trial-balance${queryString ? `?${queryString}` : ''}`);
	},

	async checkReferences(params?: {
		startDate?: Date;
		endDate?: Date;
		currencyCode?: string;
	}): Promise<CheckReferenceReport> {
		const query = new URLSearchParams();
		if (params?.startDate) query.set('startDate', params.startDate.toISOString());
		if (params?.endDate) query.set('endDate', params.endDate.toISOString());
		if (params?.currencyCode) query.set('currencyCode', params.currencyCode);

		const queryString = query.toString();
		return apiFetch(`/api/reports/check-references${queryString ? `?${queryString}` : ''}`);
	},

	async accountLedger(
		accountId: number,
		params?: { startDate?: Date; endDate?: Date }
	): Promise<AccountLedger> {
		const query = new URLSearchParams();
		if (params?.startDate) query.set('startDate', params.startDate.toISOString());
		if (params?.endDate) query.set('endDate', params.endDate.toISOString());

		const queryString = query.toString();
		return apiFetch(`/api/reports/account-ledger/${accountId}${queryString ? `?${queryString}` : ''}`);
	},

	async subledgerCategories(
		accountId: number,
		params?: { startDate?: Date; endDate?: Date; currencyCode?: string }
	): Promise<{ categories: CategoryBreakdown[] }> {
		const query = new URLSearchParams();
		if (params?.startDate) query.set('startDate', params.startDate.toISOString());
		if (params?.endDate) query.set('endDate', params.endDate.toISOString());
		if (params?.currencyCode) query.set('currencyCode', params.currencyCode);

		const queryString = query.toString();
		return apiFetch(`/api/reports/subledger-categories/${accountId}${queryString ? `?${queryString}` : ''}`);
	},

	async categoryEntries(
		accountId: number,
		params?: { startDate?: Date; endDate?: Date; category?: string; currencyCode?: string }
	): Promise<{ entries: JournalEntry[] }> {
		const query = new URLSearchParams();
		if (params?.startDate) query.set('startDate', params.startDate.toISOString());
		if (params?.endDate) query.set('endDate', params.endDate.toISOString());
		if (params?.category) query.set('category', params.category);
		if (params?.currencyCode) query.set('currencyCode', params.currencyCode);

		const queryString = query.toString();
		return apiFetch(`/api/reports/category-entries/${accountId}${queryString ? `?${queryString}` : ''}`);
	}
};

// ========================================
// Time Entries API
// ========================================
export interface TimeEntry {
	id: number;
	entryDate: Date;
	hours: number;
	minutes: number;
	activity: string;
	description?: string | null;
	who: string;
	createdAt: Date;
	updatedAt: Date;
}

export const timeEntriesAPI = {
	async list(params?: {
		startDate?: Date;
		endDate?: Date;
		who?: string;
		activity?: string;
	}): Promise<TimeEntry[]> {
		const query = new URLSearchParams();
		if (params?.startDate) query.set('startDate', params.startDate.toISOString());
		if (params?.endDate) query.set('endDate', params.endDate.toISOString());
		if (params?.who) query.set('who', params.who);
		if (params?.activity) query.set('activity', params.activity);

		const queryString = query.toString();
		return apiFetch(`/api/time-entries${queryString ? `?${queryString}` : ''}`);
	},

	async get(id: number): Promise<TimeEntry> {
		return apiFetch(`/api/time-entries/${id}`);
	},

	async create(data: Omit<TimeEntry, 'id' | 'createdAt' | 'updatedAt'>): Promise<TimeEntry> {
		return apiFetch('/api/time-entries', {
			method: 'POST',
			body: JSON.stringify(data)
		});
	},

	async update(id: number, data: Partial<Omit<TimeEntry, 'id' | 'createdAt' | 'updatedAt'>>): Promise<TimeEntry> {
		return apiFetch(`/api/time-entries/${id}`, {
			method: 'PUT',
			body: JSON.stringify(data)
		});
	},

	async delete(id: number): Promise<void> {
		return apiFetch(`/api/time-entries/${id}`, {
			method: 'DELETE'
		});
	},

	async downloadCSV(params?: {
		startDate?: Date;
		endDate?: Date;
		who?: string;
	}): Promise<void> {
		const query = new URLSearchParams();
		if (params?.startDate) query.set('startDate', params.startDate.toISOString());
		if (params?.endDate) query.set('endDate', params.endDate.toISOString());
		if (params?.who) query.set('who', params.who);

		const queryString = query.toString();
		const url = `${getApiBaseUrl()}/api/time-entries/export/csv${queryString ? `?${queryString}` : ''}`;

		const response = await fetch(url);
		if (!response.ok) throw new Error('Failed to download CSV');

		const blob = await response.blob();
		const downloadUrl = window.URL.createObjectURL(blob);
		const a = document.createElement('a');
		a.href = downloadUrl;
		a.download = 'time-entries.csv';
		document.body.appendChild(a);
		a.click();
		document.body.removeChild(a);
		window.URL.revokeObjectURL(downloadUrl);
	},

	async uploadCSV(file: File): Promise<{
		success: number;
		failed: number;
		errors: string[];
		message?: string;
	}> {
		const formData = new FormData();
		formData.append('file', file);

		const response = await fetch(
			`${getApiBaseUrl()}/api/time-entries/import/csv`,
			{ method: 'POST', body: formData }
		);

		if (response.status === 400) return response.json();
		if (!response.ok) {
			const error = await response.json().catch(() => ({ message: response.statusText }));
			throw new Error(error.message || `HTTP ${response.status}`);
		}
		return response.json();
	}
};

// ========================================
// Audit Logs API
// ========================================
export interface AuditLog {
	id: number;
	operation: 'CREATE' | 'UPDATE' | 'DELETE';
	resourceType: 'currency' | 'gl_account' | 'subledger_account' | 'journal_entry' | 'attachment' | 'vendor' | 'time_entry';
	resourceId: string;
	source: 'Web UI' | 'CSV Import' | 'API';
	batchId: string | null;
	batchSummary: string | null;
	oldData: any | null;
	newData: any | null;
	timestamp: Date;
	description: string | null;
	actorUserId: number | null;
	actorUsername: string | null;
}

export interface AuditLogFilters {
	startDate?: Date;
	endDate?: Date;
	resourceType?: string;
	operation?: string;
	source?: string;
	resourceId?: string;
	batchId?: string;
}

export const auditLogsAPI = {
	async list(filters?: AuditLogFilters): Promise<AuditLog[]> {
		const query = new URLSearchParams();
		if (filters?.startDate) query.set('startDate', filters.startDate.toISOString());
		if (filters?.endDate) query.set('endDate', filters.endDate.toISOString());
		if (filters?.resourceType) query.set('resourceType', filters.resourceType);
		if (filters?.operation) query.set('operation', filters.operation);
		if (filters?.source) query.set('source', filters.source);
		if (filters?.resourceId) query.set('resourceId', filters.resourceId);
		if (filters?.batchId) query.set('batchId', filters.batchId);

		const queryString = query.toString();
		return apiFetch(`/api/audit-logs${queryString ? `?${queryString}` : ''}`);
	},

	async get(id: number): Promise<AuditLog> {
		return apiFetch(`/api/audit-logs/${id}`);
	},

	async downloadCSV(filters?: AuditLogFilters): Promise<void> {
		const query = new URLSearchParams();
		if (filters?.startDate) query.set('startDate', filters.startDate.toISOString());
		if (filters?.endDate) query.set('endDate', filters.endDate.toISOString());
		if (filters?.resourceType) query.set('resourceType', filters.resourceType);
		if (filters?.operation) query.set('operation', filters.operation);
		if (filters?.source) query.set('source', filters.source);
		if (filters?.resourceId) query.set('resourceId', filters.resourceId);
		if (filters?.batchId) query.set('batchId', filters.batchId);

		const queryString = query.toString();
		const url = `${getApiBaseUrl()}/api/audit-logs/export/csv${queryString ? `?${queryString}` : ''}`;

		// Trigger download
		window.open(url, '_blank');
	},

	async downloadJSON(filters?: AuditLogFilters): Promise<void> {
		const query = new URLSearchParams();
		if (filters?.startDate) query.set('startDate', filters.startDate.toISOString());
		if (filters?.endDate) query.set('endDate', filters.endDate.toISOString());
		if (filters?.resourceType) query.set('resourceType', filters.resourceType);
		if (filters?.operation) query.set('operation', filters.operation);
		if (filters?.source) query.set('source', filters.source);
		if (filters?.resourceId) query.set('resourceId', filters.resourceId);
		if (filters?.batchId) query.set('batchId', filters.batchId);

		const queryString = query.toString();
		const url = `${getApiBaseUrl()}/api/audit-logs/export/json${queryString ? `?${queryString}` : ''}`;

		// Trigger download
		window.open(url, '_blank');
	}
};

// Backup API
export interface BackupStatus {
	enabled: boolean;
	schedule: string;
	nasConfigured: boolean;
	lastBackup?: Date;
	config: {
		nasHost: string;
		nasShare: string;
		nasFolder: string;
		nasMountPoint: string;
		retentionDays: number;
		localDir: string;
	};
}

export interface BackupResult {
	success: boolean;
	message: string;
	timestamp: Date;
	localPath?: string;
	nasPath?: string;
	size?: number;
}

export const backupAPI = {
	async getStatus(): Promise<BackupStatus> {
		return apiFetch('/api/backup/status');
	},

	async triggerManual(): Promise<BackupResult> {
		return apiFetch('/api/backup/manual', {
			method: 'POST'
		});
	}
};

// ========================================
// Settings API
// ========================================

export interface AppSettings {
	vendors: boolean;
	customers: boolean;
	inventory: boolean;
	timeTracking: boolean;
	bookings: boolean;
	fixedAssets: boolean;
	investments: boolean;
	budgets: boolean;
	checkReferences: boolean;
	/** Subledger account used to decide whether a check reference is open or paid. */
	checkClearingAccountId: number | null;
	/** Month the financial year starts (1 = January … 12 = December). End month is start − 1. */
	financialYearStartMonth: number;
	/** Organization / entity name shown on financial reports (e.g. "P&L Statement Acme Co"). */
	organizationName: string;
	hasLogo?: boolean;
}

export const settingsAPI = {
	async get(): Promise<AppSettings> {
		return apiFetch('/api/settings');
	},
	async update(data: Partial<AppSettings>): Promise<AppSettings> {
		return apiFetch('/api/settings', { method: 'PUT', body: JSON.stringify(data) });
	},
	/** Cache-busted URL for the app logo image (empty string if unused). */
	getLogoUrl(cacheBust?: string | number): string {
		const base = `${getApiBaseUrl()}/api/settings/logo`;
		return cacheBust != null ? `${base}?v=${cacheBust}` : base;
	},
	async uploadLogo(file: File): Promise<{ success: boolean; hasLogo: boolean }> {
		const formData = new FormData();
		formData.append('file', file);
		const response = await fetch(`${getApiBaseUrl()}/api/settings/logo`, {
			method: 'POST',
			body: formData
		});
		if (!response.ok) {
			const error = await response.json().catch(() => ({ message: response.statusText }));
			throw new Error(error.message || 'Failed to upload logo');
		}
		return response.json();
	},
	async deleteLogo(): Promise<{ success: boolean; hasLogo: boolean }> {
		return apiFetch('/api/settings/logo', { method: 'DELETE' });
	}
};

// ========================================
// Financial Years / Year-end close API
// ========================================

export interface ClosedFinancialYear {
	id: number;
	fyYear: number;
	startMonth: number;
	netIncome: number;
	retainedEarningsAccountId: number;
	label: string;
	closedAt: Date | string | null;
	periodStart: string;
	periodEnd: string;
}

export interface YearClosePreview {
	fyYear: number;
	startMonth: number;
	label: string;
	periodStart: string;
	periodEnd: string;
	totalRevenue: number;
	totalExpenses: number;
	netIncome: number;
	profitAccountCount: number;
	lossAccountCount: number;
	alreadyClosed: boolean;
	lines: Array<{
		accountId: number;
		accountNumber: string;
		accountName: string;
		glAccountType: string;
		balance: number;
	}>;
}

export interface YearCloseEntryDetail {
	id: number;
	entryDate: Date | string;
	amountInUSD: number;
	description: string;
	debitAccountId: number;
	creditAccountId: number;
	reEffect: number;
}

/** Preview of reversing a year-end close + reconcile figures. */
export interface OpenYearPreview {
	fyYear: number;
	startMonth: number;
	label: string;
	periodStart: string;
	periodEnd: string;
	storedNetIncome: number;
	postedToRetainedEarnings: number;
	recalculatedNetIncome: number;
	storedVsRecalcDiff: number;
	postedVsRecalcDiff: number;
	closingEntryCount: number;
	closingEntries: YearCloseEntryDetail[];
	blockedByLaterYears: number[];
	canOpen: boolean;
	retainedEarningsAccountId: number;
	retainedEarningsAccountNumber: string | null;
	retainedEarningsAccountName: string | null;
}

export interface OpenYearResult {
	fyYear: number;
	label: string;
	deletedJournalEntries: number;
	deletedEntryIds: number[];
	deletedRetainedEarningsAccount: boolean;
	retainedEarningsAccountId: number;
	periodStart: string;
	periodEnd: string;
	storedNetIncome: number;
	postedToRetainedEarnings: number;
	recalculatedNetIncome: number;
}

export interface FinancialYearStatus {
	startMonth: number;
	currentFyYear: number;
	currentLabel: string;
	closedYears: ClosedFinancialYear[];
	repairedEntryDates?: number;
}

export const financialYearsAPI = {
	async status(): Promise<FinancialYearStatus> {
		return apiFetch('/api/financial-years/status');
	},
	async listClosed(): Promise<{ years: ClosedFinancialYear[] }> {
		return apiFetch('/api/financial-years/closed');
	},
	async preview(fyYear: number): Promise<YearClosePreview> {
		return apiFetch(`/api/financial-years/preview?fyYear=${fyYear}`);
	},
	async close(fyYear: number): Promise<ClosedFinancialYear> {
		return apiFetch('/api/financial-years/close', {
			method: 'POST',
			body: JSON.stringify({ fyYear })
		});
	},
	/** Reconcile + list closing postings that would be removed. */
	async openPreview(fyYear: number): Promise<OpenYearPreview> {
		return apiFetch(`/api/financial-years/open-preview?fyYear=${fyYear}`);
	},
	/** Fully reverse year-end close (delete closing posts, unlock year). */
	async open(fyYear: number): Promise<OpenYearResult> {
		return apiFetch('/api/financial-years/open', {
			method: 'POST',
			body: JSON.stringify({ fyYear })
		});
	}
};

// ========================================
// Inventory API
// ========================================

export interface FieldDefinition {
	key: string;
	label: string;
	type: 'text' | 'number' | 'computed';
	unit?: string;
	formula?: string;
}

export interface InventoryCategory {
	id: number;
	name: string;
	description?: string | null;
	categoryType: 'raw_material' | 'finished_good' | 'other';
	quantityField?: string | null;
	fieldDefinitions: FieldDefinition[];
	valueFormula: string;
	itemCount?: number;
	totalValue?: number;
	createdAt: Date;
	updatedAt: Date;
}

export interface InventoryItem {
	id: number;
	categoryId: number;
	name: string;
	fieldValues: Record<string, string | number>;
	totalValue: number;
	quantity: number;
	dispositionType?: 'sale' | 'own_use' | 'gift' | null;
	remainingQuantity?: number | null;
	remainingValue?: number | null;
	saleEntryId?: number | null;
	customerId?: number | null;
	customerName?: string | null;
	createdAt: Date;
	updatedAt: Date;
}

export interface CustomerPurchase {
	journalEntryId: number;
	entryDate: Date;
	amount: number;
	currencyCode: string;
	description: string;
	inventoryLinkType?: 'sale' | 'own_use' | 'gift' | null;
	inventoryItemId?: number | null;
	inventoryItemName?: string | null;
	inventoryItemValue?: number | null;
	debitAccountType?: string | null;
	creditAccountType?: string | null;
}

export interface CustomerBooking {
	id: number;
	platformId: number;
	platformName?: string | null;
	checkInDate: string;
	checkOutDate: string;
	nights: number;
	totalPaid: number;
	netAmount: number;
	cleaningFee: number;
	salesTax: number;
	touristTax: number;
	platformFee: number;
	rentalFee: number;
	comment?: string | null;
	addedDate?: string | null;
}

export interface MaterialAllocation {
	id: number;
	rawMaterialItemId: number;
	finishedGoodItemId: number;
	quantityUsed: number;
	notes?: string | null;
	allocationDate?: string | null;
	createdAt: Date;
	// Joined fields
	finishedGoodName?: string;
	rawMaterialName?: string;
}

export interface RawMaterialItem extends InventoryItem {
	categoryName: string;
	quantityField: string | null;
}

export interface InventorySummary {
	finishedGoods: {
		availableCount: number;
		availableValue: number;
		soldCount: number;
		soldValue: number;
		ownUseCount: number;
		ownUseValue: number;
		giftCount: number;
		giftValue: number;
		totalCount: number;
	};
	rawMaterials: {
		categoryId: number;
		categoryName: string;
		quantityField: string | null;
		fieldDefinitions: FieldDefinition[];
		totalRemainingQuantity: number;
		totalRemainingValue: number;
		itemCount: number;
	}[];
}

export interface FinishedGoodSummaryItem {
	id: number;
	name: string;
	categoryId: number;
	categoryName: string;
	totalValue: number;
	quantity: number;
	dispositionType: string | null;
	createdAt: Date;
}

export const inventoryAPI = {
	async getSummary(): Promise<InventorySummary> {
		return apiFetch('/api/inventory/summary');
	},

	async listFinishedGoods(disposition?: string): Promise<FinishedGoodSummaryItem[]> {
		const q = disposition ? `?disposition=${disposition}` : '';
		return apiFetch(`/api/inventory/finished-goods${q}`);
	},

	async listCategories(): Promise<InventoryCategory[]> {
		return apiFetch('/api/inventory/categories');
	},

	async getCategory(id: number): Promise<InventoryCategory> {
		return apiFetch(`/api/inventory/categories/${id}`);
	},

	async createCategory(data: Omit<InventoryCategory, 'id' | 'itemCount' | 'totalValue' | 'createdAt' | 'updatedAt'>): Promise<InventoryCategory> {
		return apiFetch('/api/inventory/categories', { method: 'POST', body: JSON.stringify(data) });
	},

	async updateCategory(id: number, data: Partial<Omit<InventoryCategory, 'id' | 'itemCount' | 'totalValue' | 'createdAt' | 'updatedAt'>>): Promise<InventoryCategory> {
		return apiFetch(`/api/inventory/categories/${id}`, { method: 'PUT', body: JSON.stringify(data) });
	},

	async deleteCategory(id: number): Promise<void> {
		return apiFetch(`/api/inventory/categories/${id}`, { method: 'DELETE' });
	},

	async listItems(categoryId: number): Promise<InventoryItem[]> {
		return apiFetch(`/api/inventory/categories/${categoryId}/items`);
	},

	async createItem(categoryId: number, data: { name: string; fieldValues: Record<string, string | number> }): Promise<InventoryItem> {
		return apiFetch(`/api/inventory/categories/${categoryId}/items`, { method: 'POST', body: JSON.stringify(data) });
	},

	async updateItem(id: number, data: { name?: string; fieldValues?: Record<string, string | number>; quantity?: number }): Promise<InventoryItem> {
		return apiFetch(`/api/inventory/items/${id}`, { method: 'PUT', body: JSON.stringify(data) });
	},

	async deleteItem(id: number): Promise<void> {
		return apiFetch(`/api/inventory/items/${id}`, { method: 'DELETE' });
	},

	async markOwnUse(id: number): Promise<void> {
		return apiFetch(`/api/inventory/items/${id}/own-use`, { method: 'POST' });
	},

	async getItemAllocations(itemId: number): Promise<{ asRawMaterial: MaterialAllocation[]; asFinishedGood: MaterialAllocation[] }> {
		return apiFetch(`/api/inventory/items/${itemId}/allocations`);
	},

	async listRawMaterialItems(): Promise<RawMaterialItem[]> {
		return apiFetch('/api/inventory/raw-material-items');
	},

	async createAllocation(data: { rawMaterialItemId: number; finishedGoodItemId: number; quantityUsed: number; notes?: string; allocationDate?: string }): Promise<MaterialAllocation> {
		return apiFetch('/api/inventory/allocations', { method: 'POST', body: JSON.stringify(data) });
	},

	async deleteAllocation(id: number): Promise<void> {
		return apiFetch(`/api/inventory/allocations/${id}`, { method: 'DELETE' });
	},

	async downloadCSV(categoryId: number, categoryName: string): Promise<void> {
		const url = `${getApiBaseUrl()}/api/inventory/categories/${categoryId}/export/csv`;
		const response = await fetch(url);
		if (!response.ok) throw new Error('Failed to download CSV');
		const blob = await response.blob();
		const link = document.createElement('a');
		link.href = URL.createObjectURL(blob);
		link.download = `${categoryName.replace(/[^a-z0-9]/gi, '_')}-inventory.csv`;
		link.click();
		URL.revokeObjectURL(link.href);
	},

	async uploadCSV(categoryId: number, file: File): Promise<{ imported: number; skipped: number; errors: string[] }> {
		const formData = new FormData();
		formData.append('file', file);
		const url = `${getApiBaseUrl()}/api/inventory/categories/${categoryId}/import/csv`;
		const response = await fetch(url, { method: 'POST', body: formData });
		if (!response.ok) {
			const err = await response.json().catch(() => ({ message: response.statusText }));
			throw new Error(err.message || 'Upload failed');
		}
		return response.json();
	}
};

// ========================================
// Bookings API
// ========================================

export interface BookingAccountPair {
	debitAccountId: number | null;
	creditAccountId: number | null;
}

export interface BookingPlatform {
	id: number;
	name: string;
	sortOrder: number;
	platformFeeRate: number;
	withholdsTaxes: boolean;
	/** Default debit account for this platform's fee posting. */
	postingDebitAccountId?: number | null;
	/** Default credit account for this platform's fee posting. */
	postingCreditAccountId?: number | null;
	createdAt?: Date;
}

export interface BookingConfig {
	cleaningFee: number;
	salesTaxRate: number;
	touristTaxRate: number;
	websiteAvailabilityPath: string;
	accounts: {
		guestPayment: BookingAccountPair;
		rentalFee: BookingAccountPair;
		cleaningFee: BookingAccountPair;
		salesTax: BookingAccountPair;
		touristTax: BookingAccountPair;
	};
}

export type BookingPostingLineKey =
	| 'guest_payment'
	| 'rental_fee'
	| 'cleaning_fee'
	| 'sales_tax'
	| 'tourist_tax'
	| 'platform_fee';

export interface BookingPostingLine {
	key: BookingPostingLineKey;
	label: string;
	amount: number;
	description: string;
	debitAccountId: number | null;
	creditAccountId: number | null;
}

export interface BookingPostingDraft {
	bookingId: number;
	customerName: string;
	platformName: string;
	checkInDate: string;
	checkOutDate: string;
	/** Check-in date when it is a real calendar day, otherwise null. */
	defaultEntryDate: string | null;
	totalPaid: number;
	componentTotal: number;
	amountsMatch: boolean;
	alreadyPosted: boolean;
	postedEntries: Array<{
		id: number;
		entryDate: string;
		amount: number;
		description: string;
		debitAccountId: number;
		creditAccountId: number;
		category: string | null;
	}>;
	lines: BookingPostingLine[];
	omitted: Array<{ key: string; label: string; amount: number; reason: string }>;
}

export interface Booking {
	id: number;
	customerId: number;
	customerFirstName?: string | null;
	customerLastName?: string | null;
	platformId: number;
	platformName?: string | null;
	checkInDate: string;
	checkOutDate: string;
	nights: number;
	totalPaid: number;
	netAmount: number;
	cleaningFee: number;
	salesTax: number;
	touristTax: number;
	platformFee: number;
	rentalFee: number;
	comment?: string | null;
	/** When the booking was recorded (yyyy-mm-dd) */
	addedDate: string;
	/** Journal entries already posted from this booking. Present on the list. */
	postedEntryCount?: number;
	createdAt?: Date;
	updatedAt?: Date;
}

export type NewBooking = Omit<Booking, 'id' | 'customerFirstName' | 'customerLastName' | 'platformName' | 'createdAt' | 'updatedAt'>;

export const bookingsAPI = {
	async list(): Promise<Booking[]> {
		return apiFetch('/api/bookings');
	},
	async get(id: number): Promise<Booking> {
		return apiFetch(`/api/bookings/${id}`);
	},
	async create(data: NewBooking): Promise<Booking> {
		return apiFetch('/api/bookings', { method: 'POST', body: JSON.stringify(data) });
	},
	async update(id: number, data: Partial<NewBooking>): Promise<Booking> {
		return apiFetch(`/api/bookings/${id}`, { method: 'PUT', body: JSON.stringify(data) });
	},
	async delete(id: number): Promise<void> {
		return apiFetch(`/api/bookings/${id}`, { method: 'DELETE' });
	},

	downloadCSV() {
		window.location.href = `${getApiBaseUrl()}/api/bookings/export/csv`;
	},
	async uploadCSV(file: File) {
		const formData = new FormData();
		formData.append('file', file);

		const response = await fetch(`${getApiBaseUrl()}/api/bookings/import/csv`, {
			method: 'POST',
			body: formData
		});

		if (!response.ok) {
			const errorData = await response.json();
			throw new Error(JSON.stringify(errorData));
		}

		return response.json();
	},

	// Config
	async getConfig(): Promise<BookingConfig> {
		return apiFetch('/api/bookings/config');
	},
	async updateConfig(data: Partial<BookingConfig>): Promise<BookingConfig> {
		return apiFetch('/api/bookings/config', { method: 'PUT', body: JSON.stringify(data) });
	},

	// Platforms
	async listPlatforms(): Promise<BookingPlatform[]> {
		return apiFetch('/api/bookings/platforms');
	},
	async createPlatform(data: {
		name: string;
		sortOrder?: number;
		platformFeeRate?: number;
		withholdsTaxes?: boolean;
		postingDebitAccountId?: number | null;
		postingCreditAccountId?: number | null;
	}): Promise<BookingPlatform> {
		return apiFetch('/api/bookings/platforms', { method: 'POST', body: JSON.stringify(data) });
	},
	async updatePlatform(
		id: number,
		data: {
			name: string;
			sortOrder?: number;
			platformFeeRate?: number;
			withholdsTaxes?: boolean;
			postingDebitAccountId?: number | null;
			postingCreditAccountId?: number | null;
		}
	): Promise<BookingPlatform> {
		return apiFetch(`/api/bookings/platforms/${id}`, { method: 'PUT', body: JSON.stringify(data) });
	},

	async getPostingDraft(id: number): Promise<BookingPostingDraft> {
		return apiFetch(`/api/bookings/${id}/posting-draft`);
	},
	async postEntries(
		id: number,
		data: {
			entryDate: string;
			lines: Array<{
				key: BookingPostingLineKey;
				amount: number;
				description: string;
				debitAccountId: number;
				creditAccountId: number;
			}>;
		}
	): Promise<{ count: number; entries: JournalEntry[] }> {
		return apiFetch(`/api/bookings/${id}/post-entries`, { method: 'POST', body: JSON.stringify(data) });
	},
	async deletePlatform(id: number): Promise<void> {
		return apiFetch(`/api/bookings/platforms/${id}`, { method: 'DELETE' });
	},

	// Sync to website
	async syncAvailability(): Promise<{ count: number; path: string }> {
		return apiFetch('/api/bookings/sync-availability', { method: 'POST' });
	}
};

// ========================================
// Fixed Assets API
// ========================================

export interface FixedAsset {
	id: number;
	name: string;
	description: string | null;
	assetAccountId: number;
	assetAccountName: string;
	expenseAccountId: number;
	expenseAccountName: string;
	depreciationMethod: 'SL' | '200DB' | '150DB' | 'Immediate';
	convention: 'half_year' | 'mid_month' | 'mid_quarter';
	usefulLifeMonths: number;
	salvageValue: number;
	activationDate: string | null;
	initialValue: number;
	accumulatedDepreciation: number;
	remainingValue: number;
	isFullyDepreciated: boolean;
	lastDepreciationDate: string | null;
	createdAt: string;
	updatedAt: string;
}

export interface DepreciationScheduleEntry {
	month: string;
	monthlyAmount: number;
	accumulatedAmount: number;
	remainingValue: number;
	posted: boolean;
}

export type CreateFixedAssetPayload = {
	name: string;
	description?: string | null;
	assetAccountId: number;
	expenseAccountId: number;
	depreciationMethod: 'SL' | '200DB' | '150DB' | 'Immediate';
	convention: 'half_year' | 'mid_month' | 'mid_quarter';
	usefulLifeMonths: number;
	salvageValue?: number;
	activationDate?: string | null;
};

export type UpdateFixedAssetPayload = Partial<CreateFixedAssetPayload>;

export const fixedAssetsAPI = {
	async list(): Promise<FixedAsset[]> {
		return apiFetch('/api/fixed-assets');
	},

	async get(id: number): Promise<FixedAsset> {
		return apiFetch(`/api/fixed-assets/${id}`);
	},

	async create(data: CreateFixedAssetPayload): Promise<FixedAsset> {
		return apiFetch('/api/fixed-assets', {
			method: 'POST',
			body: JSON.stringify(data)
		});
	},

	async update(id: number, data: UpdateFixedAssetPayload): Promise<FixedAsset> {
		return apiFetch(`/api/fixed-assets/${id}`, {
			method: 'PUT',
			body: JSON.stringify(data)
		});
	},

	async delete(id: number): Promise<void> {
		return apiFetch(`/api/fixed-assets/${id}`, {
			method: 'DELETE'
		});
	},

	async getSchedule(id: number): Promise<DepreciationScheduleEntry[]> {
		return apiFetch(`/api/fixed-assets/${id}/schedule`);
	},

	async depreciate(id: number, month: string): Promise<JournalEntry> {
		return apiFetch(`/api/fixed-assets/${id}/depreciate`, {
			method: 'POST',
			body: JSON.stringify({ month })
		});
	},

	async depreciateAll(month: string): Promise<{ posted: number; skipped: number; errors: string[] }> {
		return apiFetch('/api/fixed-assets/depreciate-all', {
			method: 'POST',
			body: JSON.stringify({ month })
		});
	},

	async depreciatePast(id: number, throughMonth: string): Promise<{ posted: number; entries: JournalEntry[] }> {
		return apiFetch(`/api/fixed-assets/${id}/depreciate-past`, {
			method: 'POST',
			body: JSON.stringify({ throughMonth })
		});
	}
};

// ========================================
// Investments API (stocks, crypto, bullion, …)
// ========================================

export interface Investment {
	id: number;
	name: string;
	symbol: string | null;
	category: string;
	unit: string | null;
	assetAccountId: number;
	assetAccountName: string;
	assetAccountGlType?: string;
	currentPrice: number;
	description: string | null;
	quantity: number;
	costBasis: number;
	avgCost: number;
	marketValue: number;
	unrealizedPL: number;
	unrealizedPLPercent: number | null;
	createdAt: string;
	updatedAt: string;
}

export interface InvestmentCategorySummary {
	category: string;
	investmentCount: number;
	quantity: number;
	costBasis: number;
	marketValue: number;
	unrealizedPL: number;
	unrealizedPLPercent: number | null;
}

export interface InvestmentSummary {
	overall: {
		investmentCount: number;
		costBasis: number;
		marketValue: number;
		unrealizedPL: number;
		unrealizedPLPercent: number | null;
	};
	byCategory: InvestmentCategorySummary[];
	categories: string[];
}

export type CreateInvestmentPayload = {
	name: string;
	symbol?: string | null;
	category: string;
	unit?: string | null;
	assetAccountId: number;
	currentPrice?: number;
	description?: string | null;
};

export type UpdateInvestmentPayload = Partial<CreateInvestmentPayload>;

export const investmentsAPI = {
	async list(params?: { category?: string }): Promise<Investment[]> {
		const query = new URLSearchParams();
		if (params?.category) query.set('category', params.category);
		const qs = query.toString();
		return apiFetch(`/api/investments${qs ? `?${qs}` : ''}`);
	},

	async summary(): Promise<InvestmentSummary> {
		return apiFetch('/api/investments/summary');
	},

	async categories(): Promise<string[]> {
		return apiFetch('/api/investments/categories');
	},

	async get(id: number): Promise<Investment> {
		return apiFetch(`/api/investments/${id}`);
	},

	async create(data: CreateInvestmentPayload): Promise<Investment> {
		return apiFetch('/api/investments', {
			method: 'POST',
			body: JSON.stringify(data)
		});
	},

	async update(id: number, data: UpdateInvestmentPayload): Promise<Investment> {
		return apiFetch(`/api/investments/${id}`, {
			method: 'PUT',
			body: JSON.stringify(data)
		});
	},

	async delete(id: number): Promise<void> {
		return apiFetch(`/api/investments/${id}`, {
			method: 'DELETE'
		});
	}
};

export interface RepeatingLine {
	id?: number;
	amount: number;
	currencyCode: string;
	debitAccountId: number;
	creditAccountId: number;
	description: string;
	category?: string | null;
	comment?: string | null;
	checkReference?: string | null;
	vendorId?: number | null;
	customerId?: number | null;
	inventoryItemId?: number | null;
	inventoryLinkType?: 'sale' | 'own_use' | 'gift' | '' | null;
	fixedAssetId?: number | null;
	investmentId?: number | null;
	investmentQuantity?: number | null;
}

export interface RepeatingPosting {
	id: number;
	name: string;
	lineCount?: number;
	lines?: RepeatingLine[];
}

export const repeatingPostingsAPI = {
	async list(): Promise<RepeatingPosting[]> {
		return apiFetch('/api/repeating-postings');
	},
	async get(id: number): Promise<RepeatingPosting & { lines: RepeatingLine[] }> {
		return apiFetch(`/api/repeating-postings/${id}`);
	},
	async createFromEntries(name: string, journalEntryIds: number[]): Promise<RepeatingPosting> {
		return apiFetch('/api/repeating-postings', {
			method: 'POST',
			body: JSON.stringify({ name, journalEntryIds })
		});
	},
	async update(id: number, data: { name?: string; lines?: RepeatingLine[] }): Promise<RepeatingPosting> {
		return apiFetch(`/api/repeating-postings/${id}`, {
			method: 'PUT',
			body: JSON.stringify(data)
		});
	},
	async delete(id: number): Promise<void> {
		return apiFetch(`/api/repeating-postings/${id}`, { method: 'DELETE' });
	},
	async post(id: number, entryDate: string, lines: RepeatingLine[]): Promise<{ count: number }> {
		return apiFetch(`/api/repeating-postings/${id}/post`, {
			method: 'POST',
			body: JSON.stringify({ entryDate, lines })
		});
	}
};
