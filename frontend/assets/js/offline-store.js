/**
 * Hulu Stock Offline Store  v1.0
 * ════════════════════════════════════════════════════════════════════════════════
 *
 * Offline-first infrastructure for the POS:
 *
 *   1. CATALOG CACHE  — the last loaded product list is stored in IndexedDB so
 *      the POS still renders products and barcode lookups still work offline.
 *
 *   2. SALE QUEUE     — sales completed while offline are stored locally and
 *      replayed automatically when the connection returns. Every queued sale
 *      carries its original idempotency key, so a replay can never double-charge.
 *
 *   3. SYNC ENGINE    — FIFO replay with:
 *        • network / 5xx errors  → stop and keep the queue (retry later)
 *        • 401                   → stop (session expired)
 *        • explicit duplicate    → treated as already-synced
 *        • validation errors     → marked "failed" and surfaced to the cashier
 *          (including 409 "insufficient stock" — the sale is never dropped)
 *
 * Storage: IndexedDB (primary) + localStorage fallback for the queue, so a
 * sale is never lost even if IndexedDB is unavailable (private mode, etc.).
 *
 * PUBLIC API
 *   OfflineStore.cacheCatalog(items, branchId)      → Promise<number>
 *   OfflineStore.getCatalog(branchId)               → Promise<Item[]>
 *   OfflineStore.getByBarcode(barcode, branchId)    → Promise<Item|null>
 *   OfflineStore.queueSale(payload, opts)           → Promise<record>
 *   OfflineStore.pendingSales()                     → Promise<record[]>
 *   OfflineStore.status()                           → Promise<snapshot>
 *   OfflineStore.syncPending(opts)                  → Promise<result>
 *   OfflineStore.retryFailed()                      → Promise<number>
 *   OfflineStore.discard(id)                        → Promise<void>
 *   OfflineStore.startAutoSync()                    → void
 *   OfflineStore.onChange(fn)                       → unsubscribe()
 */

window.OfflineStore = (() => {
    'use strict';

    const DB_NAME    = 'hulustock_offline';
    const DB_VERSION = 1;

    const S_CATALOG = 'catalog';
    const S_QUEUE   = 'queue';
    const S_META    = 'meta';

    const LS_QUEUE_KEY = 'xpos_offline_queue_v1';

    let _dbPromise = null;
    let _syncing   = false;
    let _autoTimer = null;
    let _listeners = new Set();
    let _lastSyncAt = null;
    let _lastSyncResult = null;

    // ── IndexedDB plumbing ────────────────────────────────────────────────────

    function _openDB() {
        if (_dbPromise) return _dbPromise;

        _dbPromise = new Promise((resolve, reject) => {
            if (!('indexedDB' in window)) {
                reject(new Error('IndexedDB is not available'));
                return;
            }
            let req;
            try {
                req = indexedDB.open(DB_NAME, DB_VERSION);
            } catch (err) {
                reject(err);
                return;
            }

            req.onupgradeneeded = event => {
                const db = event.target.result;

                if (!db.objectStoreNames.contains(S_CATALOG)) {
                    const catalog = db.createObjectStore(S_CATALOG, { keyPath: 'id' });
                    catalog.createIndex('by_branch', '_branch_id', { unique: false });
                    catalog.createIndex('by_barcode', 'barcode', { unique: false });
                }
                if (!db.objectStoreNames.contains(S_QUEUE)) {
                    const queue = db.createObjectStore(S_QUEUE, { keyPath: 'id' });
                    queue.createIndex('by_status', 'status', { unique: false });
                    queue.createIndex('by_created', 'created_at', { unique: false });
                }
                if (!db.objectStoreNames.contains(S_META)) {
                    db.createObjectStore(S_META, { keyPath: 'key' });
                }
            };

            req.onsuccess = () => resolve(req.result);
            req.onerror   = () => reject(req.error || new Error('IndexedDB open failed'));
            req.onblocked = () => reject(new Error('IndexedDB is blocked by another tab'));
        });

        return _dbPromise;
    }

    function _request(req) {
        return new Promise((resolve, reject) => {
            req.onsuccess = () => resolve(req.result);
            req.onerror   = () => reject(req.error || new Error('IndexedDB request failed'));
        });
    }

    async function _getAll(storeName) {
        try {
            const db = await _openDB();
            const tx = db.transaction(storeName, 'readonly');
            const rows = await _request(tx.objectStore(storeName).getAll());
            return Array.isArray(rows) ? rows : [];
        } catch (err) {
            console.warn(`[OfflineStore] read ${storeName} failed:`, err.message);
            return [];
        }
    }

    async function _getOne(storeName, key) {
        try {
            const db = await _openDB();
            const tx = db.transaction(storeName, 'readonly');
            return await _request(tx.objectStore(storeName).get(key));
        } catch (_) {
            return undefined;
        }
    }

    async function _put(storeName, value) {
        const db = await _openDB();
        await new Promise((resolve, reject) => {
            const tx = db.transaction(storeName, 'readwrite');
            tx.objectStore(storeName).put(value);
            tx.oncomplete = () => resolve();
            tx.onerror    = () => reject(tx.error || new Error('IndexedDB write failed'));
            tx.onabort    = () => reject(tx.error || new Error('IndexedDB write aborted'));
        });
    }

    async function _delete(storeName, key) {
        const db = await _openDB();
        await new Promise((resolve, reject) => {
            const tx = db.transaction(storeName, 'readwrite');
            tx.objectStore(storeName).delete(key);
            tx.oncomplete = () => resolve();
            tx.onerror    = () => reject(tx.error || new Error('IndexedDB delete failed'));
            tx.onabort    = () => reject(tx.error || new Error('IndexedDB delete aborted'));
        });
    }

    async function _setMeta(key, value) {
        try { await _put(S_META, { key, value, updated_at: new Date().toISOString() }); } catch (_) {}
    }

    // ── localStorage fallback (queue only) ────────────────────────────────────

    function _lsRead() {
        try {
            const raw = localStorage.getItem(LS_QUEUE_KEY);
            const rows = raw ? JSON.parse(raw) : [];
            return Array.isArray(rows) ? rows : [];
        } catch (_) {
            return [];
        }
    }

    function _lsWrite(rows) {
        try { localStorage.setItem(LS_QUEUE_KEY, JSON.stringify(rows)); } catch (_) {}
    }

    async function _queueAll() {
        const idbRows = await _getAll(S_QUEUE);
        const lsRows  = _lsRead();
        if (!lsRows.length) return idbRows;
        const seen = new Set(idbRows.map(r => r.id));
        return idbRows.concat(lsRows.filter(r => !seen.has(r.id)));
    }

    async function _queuePut(record) {
        try {
            await _put(S_QUEUE, record);
        } catch (err) {
            console.warn('[OfflineStore] IndexedDB queue write failed, using localStorage:', err.message);
            const rows = _lsRead();
            const idx = rows.findIndex(r => r.id === record.id);
            if (idx >= 0) rows[idx] = record; else rows.push(record);
            _lsWrite(rows);
        }
    }

    async function _queueSave(record) {
        await _queuePut(record);
    }

    async function _queueDelete(id) {
        try { await _delete(S_QUEUE, id); } catch (_) {}
        const rows = _lsRead();
        const next = rows.filter(r => r.id !== id);
        if (next.length !== rows.length) _lsWrite(next);
    }

    // ── Catalog cache ─────────────────────────────────────────────────────────

    function _projectItem(raw, branchId, cachedAt) {
        if (!raw || raw.id == null) return null;
        return {
            id: String(raw.id),
            name: raw.name || '',
            barcode: raw.barcode ? String(raw.barcode).trim() : '',
            sell_price: Number(raw.sell_price) || 0,
            buy_price: Number(raw.buy_price) || 0,
            stock_quantity: Number(raw.stock_quantity) || 0,
            min_stock_level: Number(raw.min_stock_level) || 0,
            base_unit_id: raw.base_unit_id || '',
            sale_unit_id: raw.sale_unit_id || '',
            purchase_unit_id: raw.purchase_unit_id || '',
            category_id: raw.category_id || '',
            image_url: raw.image_url || '',
            expiry_date: raw.expiry_date || null,
            is_active: raw.is_active !== false,
            packaging_tiers: Array.isArray(raw.packaging_tiers) ? raw.packaging_tiers : [],
            _branch_id: String(branchId || ''),
            _cached_at: cachedAt,
        };
    }

    /**
     * Replace the cached catalog for one branch. The whole write happens in a
     * single IndexedDB transaction, so a failed cache never leaves duplicates.
     */
    async function cacheCatalog(items, branchId, options = {}) {
        if (!Array.isArray(items)) return 0;

        const replace = options.replace !== false;
        const bid = String(branchId || '');
        const now = Date.now();
        const records = items.map(item => _projectItem(item, bid, now)).filter(Boolean);

        try {
            const db = await _openDB();
            await new Promise((resolve, reject) => {
                const tx = db.transaction(S_CATALOG, 'readwrite');
                const store = tx.objectStore(S_CATALOG);
                const index = store.index('by_branch');
                const staleKeys = [];

                const cursorReq = index.openCursor(IDBKeyRange.only(bid));
                cursorReq.onsuccess = event => {
                    const cursor = event.target.result;
                    if (cursor) {
                        if (replace) staleKeys.push(cursor.primaryKey);
                        cursor.continue();
                        return;
                    }
                    // Cursor exhausted — replace (or merge into) this branch's records.
                    if (replace) staleKeys.forEach(key => store.delete(key));
                    records.forEach(record => store.put(record));
                };
                cursorReq.onerror = () => {
                    try { tx.abort(); } catch (_) {}
                };

                tx.oncomplete = () => resolve();
                tx.onerror    = () => reject(tx.error || new Error('catalog cache failed'));
                tx.onabort    = () => reject(tx.error || new Error('catalog cache aborted'));
            });

            await _setMeta('catalog_cached_at_' + bid, now);
            return records.length;
        } catch (err) {
            console.warn('[OfflineStore] cacheCatalog failed:', err.message);
            return 0;
        }
    }

    async function getCatalog(branchId) {
        const bid = String(branchId || '');
        const rows = await _getAll(S_CATALOG);
        return rows
            .filter(row => row._branch_id === bid && row.is_active !== false)
            .sort((a, b) => String(a.name).localeCompare(String(b.name)));
    }

    async function getByBarcode(barcode, branchId) {
        const code = String(barcode || '').trim();
        if (!code) return null;

        const bid = String(branchId || '');
        const rows = await _getAll(S_CATALOG);

        const matches = rows.filter(row => {
            if (row.barcode && String(row.barcode).trim() === code) return true;
            return Array.isArray(row.packaging_tiers) &&
                row.packaging_tiers.some(tier => String(tier?.barcode || '').trim() === code);
        });
        if (!matches.length) return null;

        // Only sell from the active branch's cached catalog — never leak
        // another branch's stock into this till.
        const item = matches.find(row => row._branch_id === bid);
        if (!item) return null;

        const tier = (item.packaging_tiers || [])
            .find(t => String(t?.barcode || '').trim() === code) || null;

        return { ...item, matched_tier: tier };
    }

    async function catalogCachedAt(branchId) {
        const row = await _getOne(S_META, 'catalog_cached_at_' + String(branchId || ''));
        return row?.value || null;
    }

    // ── Sale queue ────────────────────────────────────────────────────────────

    function _newQueueId() {
        return 'q_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 9);
    }

    async function _decrementLocalStock(items, baseQuantities, branchId) {
        if (!Array.isArray(items) || !items.length) return;
        const bid = String(branchId || '');
        const ids = items.map(line => String(line.item_id));

        let rows;
        try {
            const db = await _openDB();
            const tx = db.transaction(S_CATALOG, 'readonly');
            const store = tx.objectStore(S_CATALOG);
            rows = await Promise.all(ids.map(id => _request(store.get(id))));
        } catch (_) {
            return;
        }

        try {
            const db = await _openDB();
            await new Promise((resolve, reject) => {
                const tx = db.transaction(S_CATALOG, 'readwrite');
                const store = tx.objectStore(S_CATALOG);

                rows.forEach((row, i) => {
                    if (!row) return;
                    if (bid && row._branch_id && row._branch_id !== bid) return;

                    const used = Number(baseQuantities?.[i]);
                    if (!Number.isFinite(used) || used <= 0) return;

                    row.stock_quantity = Math.max(0, (Number(row.stock_quantity) || 0) - used);
                    store.put(row);
                });

                tx.oncomplete = () => resolve();
                tx.onerror    = () => reject(tx.error);
                tx.onabort    = () => reject(tx.error);
            });
        } catch (_) { /* stock hint only — never block a queued sale */ }
    }

    /**
     * Persist a completed sale for later replay.
     * @param {object} payload  Exact body sent to POST /api/sales
     * @param {object} opts     { baseQuantities?: number[] }
     */
    async function queueSale(payload, opts = {}) {
        if (!payload || typeof payload !== 'object') {
            throw new Error('queueSale: sale payload is required');
        }

        const record = {
            id: _newQueueId(),
            created_at: new Date().toISOString(),
            status: 'pending',
            attempts: 0,
            last_error: null,
            last_attempt_at: null,
            branch_id: String(payload.branch_id || ''),
            payload,
            summary: {
                total: Number(payload.total_amount) || 0,
                item_count: Array.isArray(payload.items) ? payload.items.length : 0,
                cash_paid: Number(payload.cash_paid) || 0,
            },
        };

        await _queuePut(record);

        if (Array.isArray(opts.baseQuantities) && opts.baseQuantities.length) {
            await _decrementLocalStock(payload.items || [], opts.baseQuantities, record.branch_id);
        }

        await _notify();
        return record;
    }

    async function pendingSales() {
        const rows = await _queueAll();
        return rows
            .filter(row => row.status !== 'done')
            .sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)));
    }

    async function status() {
        const rows = await _queueAll();
        let pending = 0;
        let failed = 0;
        let queuedTotal = 0;

        rows.forEach(row => {
            if (row.status === 'failed') failed++;
            else if (row.status !== 'done') pending++;
            queuedTotal += Number(row.summary?.total) || 0;
        });

        return {
            pending,
            failed,
            total: queuedTotal,
            count: pending + failed,
            syncing: _syncing,
            online: navigator.onLine !== false,
            lastSyncAt: _lastSyncAt,
            lastResult: _lastSyncResult,
        };
    }

    async function _markFailed(id, message) {
        const row = await _getOne(S_QUEUE, id) || _lsRead().find(r => r.id === id);
        if (!row) return;
        row.status = 'failed';
        row.attempts = (Number(row.attempts) || 0) + 1;
        row.last_error = String(message || 'Sync failed').slice(0, 300);
        row.last_attempt_at = new Date().toISOString();
        await _queueSave(row);
    }

    async function retryFailed() {
        const rows = (await _queueAll()).filter(row => row.status === 'failed');
        for (const row of rows) {
            row.status = 'pending';
            row.last_error = null;
            await _queueSave(row);
        }
        await _notify();
        return rows.length;
    }

    async function discard(id) {
        await _queueDelete(id);
        await _notify();
    }

    // ── Sync engine ───────────────────────────────────────────────────────────

    function _isTransientError(err) {
        if (!err) return true;
        const httpStatus = err?.response?.status || err?.status;
        if (httpStatus) {
            return httpStatus >= 500 || httpStatus === 408 || httpStatus === 429;
        }
        // No HTTP response attached → network failure, timeout, or server crash.
        return true;
    }

    function _isDuplicateError(err, message) {
        // NOTE: the sales API uses 409 for "insufficient stock" (a real
        // business failure that must stay visible), so 409 is NOT treated as
        // a duplicate. Real duplicates come back as 200 via the idempotency
        // key, or carry an explicit duplicate message.
        return /duplicate|already (been )?(created|processed|recorded)|idempoten/i.test(message || '');
    }

    async function syncPending(opts = {}) {
        if (_syncing) {
            const snapshot = await status();
            return { skipped: true, reason: 'already-syncing', ...snapshot };
        }
        if (navigator.onLine === false) {
            return { skipped: true, reason: 'offline', synced: 0, failed: 0, stopped: true };
        }
        if (!window.SalesAPI?.create) {
            return { skipped: true, reason: 'api-unavailable', synced: 0, failed: 0, stopped: true };
        }

        const queued = (await _queueAll())
            .filter(row => row.status === 'pending')
            .sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)));

        if (!queued.length) {
            _lastSyncAt = new Date().toISOString();
            _lastSyncResult = { synced: 0, failed: 0, stopped: false, reason: 'empty' };
            await _notify();
            return { ..._lastSyncResult, skipped: false };
        }

        _syncing = true;
        await _notify();

        let synced = 0;
        let failed = 0;
        let stopped = false;
        let lastError = null;

        for (const record of queued) {
            if (navigator.onLine === false) {
                stopped = true;
                lastError = 'Connection lost';
                break;
            }

            try {
                await window.SalesAPI.create(record.payload);
                await _queueDelete(record.id);
                synced++;
                if (typeof opts.onProgress === 'function') {
                    try { opts.onProgress({ phase: 'synced', id: record.id, synced, failed }); } catch (_) {}
                }
            } catch (err) {
                const message = String(err?.message || err || 'Sync failed');
                const httpStatus = err?.response?.status || err?.status;

                if (_isDuplicateError(err, message)) {
                    // The server already recorded this sale — drop the local copy.
                    await _queueDelete(record.id);
                    synced++;
                    continue;
                }

                if (httpStatus === 401) {
                    stopped = true;
                    lastError = 'Session expired — log in again to sync';
                    break;
                }

                if (_isTransientError(err)) {
                    // Keep this and every later sale queued; retry on reconnect.
                    stopped = true;
                    lastError = message;
                    break;
                }

                // Business/validation failure — surface it, don't block the queue.
                await _markFailed(record.id, message);
                failed++;
                if (typeof opts.onProgress === 'function') {
                    try { opts.onProgress({ phase: 'failed', id: record.id, error: message, synced, failed }); } catch (_) {}
                }
            }
        }

        _syncing = false;
        _lastSyncAt = new Date().toISOString();
        _lastSyncResult = { synced, failed, stopped, lastError };
        await _notify();

        return { ..._lastSyncResult, skipped: false };
    }

    // ── Change notifications ──────────────────────────────────────────────────

    async function _notify() {
        let snapshot;
        try { snapshot = await status(); } catch (_) { return; }

        _listeners.forEach(fn => {
            try { fn(snapshot); } catch (_) {}
        });

        try {
            window.dispatchEvent(new CustomEvent('offline-store-change', { detail: snapshot }));
        } catch (_) {}
    }

    function onChange(fn) {
        if (typeof fn !== 'function') return () => {};
        _listeners.add(fn);
        status().then(fn).catch(() => {});
        return () => _listeners.delete(fn);
    }

    // ── Automatic sync ────────────────────────────────────────────────────────

    function startAutoSync() {
        if (_autoTimer) return;

        const tick = () => {
            if (navigator.onLine === false) return;
            syncPending().catch(() => {});
        };

        window.addEventListener('online', tick);
        document.addEventListener('visibilitychange', () => {
            if (document.visibilityState === 'visible') tick();
        });
        window.addEventListener('focus', tick);

        _autoTimer = setInterval(tick, 60000);
        setTimeout(tick, 3500); // first attempt shortly after app start
    }

    function stopAutoSync() {
        if (_autoTimer) { clearInterval(_autoTimer); _autoTimer = null; }
    }

    return {
        cacheCatalog,
        getCatalog,
        getByBarcode,
        catalogCachedAt,
        queueSale,
        pendingSales,
        status,
        syncPending,
        retryFailed,
        discard,
        startAutoSync,
        stopAutoSync,
        onChange,
    };
})();
