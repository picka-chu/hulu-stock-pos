/**
 * Hulu Stock OCR-First AI Scan  v1.1
 * ════════════════════════════════════════════════════════════════════════════════
 *
 * OCR-FIRST PRODUCT IDENTIFICATION
 *   Instead of uploading full product photos to Gemini (slow, bandwidth-heavy,
 *   expensive), we extract text locally with Tesseract.js + barcode detection
 *   and send ONLY the extracted text to the backend. The backend asks Gemini
 *   to turn that text into structured product data.
 *
 *   Works on Android, iPhone and desktop — same code path everywhere.
 *
 * PUBLIC API
 *   OCRScan.open({ onResult, onError, target })   open camera + OCR scanner
 *   OCRScan.close()                               close scanner
 *   OCRScan.isOpen()                              true while overlay is open
 *
 * FLOW
 *   1. Camera opens. Barcode detection runs first (fastest, most reliable).
 *   2. If no barcode, a downscaled video frame is OCR'd with Tesseract.js.
 *   3. Extracted text (and barcode, if any) is sent to POST /api/ai/identify-from-text.
 *   4. Gemini returns product_name, brand, description, expiry_date, category.
 *   5. Barcode hit  → result is returned immediately (POS adds to cart).
 *      OCR hit      → result card is shown for confirmation before returning.
 *
 * The caller receives:
 *   { product_name, brand, description, barcode, expiry_date,
 *     category_id, category_name, category_is_new, confidence, source }
 */

'use strict';

window.OCRScan = (() => {
    // ── Config ────────────────────────────────────────────────────────────────
    const TESSERACT_CDN = 'https://cdn.jsdelivr.net/npm/tesseract.js@5/dist/tesseract.min.js';
    const OCR_LANG          = 'eng';
    const OCR_INTERVAL_MS   = 1200;   // min gap between OCR passes
    const OCR_MAX_DIMENSION = 800;    // downscale frames before OCR (speed)
    const OCR_MIN_CHARS     = 4;      // ignore tiny/noisy text results

    // ── State ─────────────────────────────────────────────────────────────────
    let _worker        = null;
    let _workerReady   = false;
    let _workerLoading = false;
    let _workerFailed  = false;

    let _stream    = null;
    let _videoEl   = null;
    let _canvasEl  = null;
    let _ctx       = null;
    let _overlayEl = null;
    let _statusEl  = null;
    let _detector  = null;

    let _active    = false;
    let _paused    = false;
    let _busy      = false;
    let _scanToken = 0;
    let _lastOcrAt = 0;
    let _lastOcrText = '';
    let _lastBarcode = '';
    let _lastIdentified = null;

    let _onResult = null;
    let _onError  = null;
    let _target   = 'pos';

    // ── Public API ────────────────────────────────────────────────────────────

    const api = {
        async open(opts = {}) {
            if (_active) return;
            _onResult = typeof opts.onResult === 'function' ? opts.onResult : () => {};
            _onError  = typeof opts.onError  === 'function' ? opts.onError  : () => {};
            _target   = opts.target || 'pos';
            _active   = true;
            _paused   = false;
            _busy     = false;
            _scanToken++;
            _lastOcrAt = 0;
            _lastOcrText = '';
            _lastBarcode = '';
            _lastIdentified = null;
            if (!_workerReady) _workerFailed = false; // allow a retry after a transient CDN failure

            _buildOverlay();
            _setStatus('Requesting camera…', '');

            // Load OCR engine and camera in parallel — barcode detection works
            // even if the OCR engine fails to load.
            const ocrPromise = _ensureTesseract();
            await _startCamera();
            ocrPromise.catch(() => {});
        },

        close() {
            _active = false;
            _paused = false;
            _busy = false;
            _scanToken++;
            _stopCamera();
            _removeOverlay();
        },

        isOpen() { return _active; },
    };

    // ── Tesseract.js (loaded lazily from CDN) ─────────────────────────────────

    function _loadTesseractScript() {
        if (window.Tesseract) return Promise.resolve();
        return new Promise((resolve, reject) => {
            const existing = document.querySelector('script[data-ocr-engine]');
            if (existing) {
                existing.addEventListener('load', resolve, { once: true });
                existing.addEventListener('error', () => reject(new Error('OCR engine failed to load')), { once: true });
                return;
            }
            const script = document.createElement('script');
            script.src = TESSERACT_CDN;
            script.async = true;
            script.dataset.ocrEngine = '1';
            script.onload = () => resolve();
            script.onerror = () => reject(new Error('OCR engine failed to load'));
            document.head.appendChild(script);
        });
    }

    async function _ensureTesseract() {
        if (_workerReady || _workerLoading || _workerFailed) return;
        _workerLoading = true;
        _setStatus('Loading OCR engine…', '');

        try {
            await _loadTesseractScript();
            if (!window.Tesseract?.createWorker) throw new Error('OCR engine unavailable');

            // v5: createWorker(lang) loads + initializes the language for us.
            _worker = await window.Tesseract.createWorker(OCR_LANG);
            _workerReady = true;
            _setStatus('Ready — point at a barcode or product label', '');
            console.log('[OCRScan] Tesseract worker ready');
        } catch (err) {
            _worker = null;
            _workerFailed = true;
            console.warn('[OCRScan] OCR engine unavailable:', err.message);
            // Barcode detection still works — keep the scanner usable.
            if (_active) _setStatus('Barcode mode — OCR engine unavailable', 'error');
        } finally {
            _workerLoading = false;
        }
    }

    async function _ocrFrame(videoEl) {
        if (!_workerReady || !_worker) return null;
        if (_busy) return null;

        const now = Date.now();
        if (now - _lastOcrAt < OCR_INTERVAL_MS) return null;
        _lastOcrAt = now;
        _busy = true;

        try {
            const vw = videoEl.videoWidth  || 640;
            const vh = videoEl.videoHeight || 480;

            // Crop to the centre 70% — labels are usually centred in frame.
            const sx = Math.round(vw * 0.15);
            const sy = Math.round(vh * 0.15);
            const sw = Math.max(1, Math.round(vw * 0.70));
            const sh = Math.max(1, Math.round(vh * 0.70));

            // Downscale the cropped region to <= 800px before OCR (speed).
            const scale = Math.min(1, OCR_MAX_DIMENSION / Math.max(sw, sh));
            const cw = Math.max(1, Math.round(sw * scale));
            const ch = Math.max(1, Math.round(sh * scale));

            _canvasEl.width  = cw;
            _canvasEl.height = ch;
            _ctx.drawImage(videoEl, sx, sy, sw, sh, 0, 0, cw, ch);

            // Tesseract accepts a canvas element on every platform.
            const res = await _worker.recognize(_canvasEl);
            const text = String(res?.data?.text || '').replace(/\s+/g, ' ').trim();
            return text;
        } catch (err) {
            // OCR failures are expected on blank/moving frames — ignore.
            return null;
        } finally {
            _busy = false;
        }
    }

    // ── Camera ────────────────────────────────────────────────────────────────

    async function _startCamera() {
        if (!navigator.mediaDevices?.getUserMedia) {
            _handleCameraError(new Error('Camera is not supported on this device'));
            return;
        }

        let stream = null;
        try {
            stream = await navigator.mediaDevices.getUserMedia({
                audio: false,
                video: {
                    facingMode: { ideal: 'environment' },
                    width:  { ideal: 1280, min: 640 },
                    height: { ideal: 720,  min: 480 },
                },
            });
        } catch (_) {
            try {
                stream = await navigator.mediaDevices.getUserMedia({ video: true });
            } catch (err) {
                _handleCameraError(err);
                return;
            }
        }

        if (!_active) { // closed while permission prompt was open
            stream.getTracks().forEach(t => t.stop());
            return;
        }

        _stream = stream;
        _videoEl.srcObject = stream;
        _videoEl.setAttribute('playsinline', '');
        _videoEl.setAttribute('muted', '');
        _videoEl.setAttribute('autoplay', '');

        await new Promise(resolve => {
            let done = false;
            const finish = () => { if (!done) { done = true; resolve(); } };
            _videoEl.addEventListener('loadedmetadata', () => {
                const check = () => {
                    if (_videoEl.videoWidth > 0 && _videoEl.videoHeight > 0) finish();
                    else setTimeout(check, 60);
                };
                check();
            }, { once: true });
            setTimeout(finish, 4000);
        });

        try { await _videoEl.play(); } catch (_) {}

        _setStatus('Scanning…', '');
        _scanLoop();
    }

    function _stopCamera() {
        if (_stream) {
            _stream.getTracks().forEach(t => { try { t.stop(); } catch (_) {} });
            _stream = null;
        }
        if (_videoEl) {
            try { _videoEl.pause(); } catch (_) {}
            _videoEl.srcObject = null;
            try { _videoEl.load(); } catch (_) {}
        }
    }

    // ── Scan loop ─────────────────────────────────────────────────────────────

    async function _scanLoop() {
        if (!_active || _paused) return;
        const token = _scanToken;
        if (!_videoEl || _videoEl.readyState < 2 || !_videoEl.videoWidth) {
            setTimeout(() => { if (_active && !_paused && token === _scanToken) _scanLoop(); }, 180);
            return;
        }

        // 1) Native barcode detection — fastest path.
        const barcode = await _detectBarcode();
        if (token !== _scanToken || !_active || _paused) return;

        if (barcode && barcode !== _lastBarcode) {
            _lastBarcode = barcode;
            _flashGreen();
            _setStatus(`Barcode found: ${barcode}`, 'success');
            await _resolveBarcode(barcode);
            return;
        }

        // 2) OCR the frame.
        const text = await _ocrFrame(_videoEl);
        if (token !== _scanToken || !_active || _paused) return;

        if (text && text.length >= OCR_MIN_CHARS && text !== _lastOcrText) {
            _lastOcrText = text;
            _paused = true; // stop scanning while Gemini identifies
            _setStatus('Text found — identifying…', '');

            const m = text.match(/\b(\d{8,14})\b/);
            const barcodeFromText = m ? m[1] : '';

            const identified = await _identifyFromText(text, barcodeFromText || null);
            if (!_active || token !== _scanToken) return;

            if (identified) {
                _lastIdentified = identified;
                _showResult(identified);
                _setStatus('Review the result, then tap Use Product', 'success');
            } else {
                _paused = false;
                _setStatus('Could not identify — move closer and try again', 'error');
                setTimeout(() => { if (_active && !_paused) _scanLoop(); }, 900);
            }
            return;
        }

        setTimeout(() => { if (_active && !_paused) _scanLoop(); }, 140);
    }

    async function _detectBarcode() {
        if (!('BarcodeDetector' in window)) return '';
        try {
            if (!_detector) {
                try {
                    _detector = new window.BarcodeDetector({
                        formats: ['ean_13', 'ean_8', 'upc_a', 'upc_e',
                                  'code_128', 'code_39', 'code_93',
                                  'itf', 'codabar', 'qr_code'],
                    });
                } catch (_) {
                    _detector = new window.BarcodeDetector(); // all supported formats
                }
            }
            const results = await _detector.detect(_videoEl);
            if (results?.length) {
                const raw = results[0].rawValue;
                return raw ? String(raw).trim() : '';
            }
        } catch (_) { /* detection is best-effort */ }
        return '';
    }

    async function _resolveBarcode(barcode) {
        const identified = await _identifyFromText('', barcode);
        if (!_active) return;

        if (identified) {
            _finish(identified);
            return;
        }

        // Gemini unavailable — return the barcode so the caller can still look
        // the product up locally (offline catalog) or open the item form.
        _finish({
            product_name: '',
            brand: '',
            description: '',
            barcode,
            expiry_date: null,
            category_id: null,
            category_name: '',
            category_is_new: false,
            confidence: 0,
            source: 'barcode_only',
        });
    }

    // ── Gemini text identification ────────────────────────────────────────────

    async function _identifyFromText(ocrText, barcode) {
        _setStatus('Identifying product…', '');

        try {
            const token = localStorage.getItem(
                window.AppConfig?.STORAGE_KEYS?.AUTH_TOKEN || 'rf_auth_token'
            );
            const base = window.AppConfig?.API_BASE_URL || 'https://hulustocks.onrender.com/api';

            const resp = await fetch(`${base}/ai/identify-from-text`, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    ...(token ? { Authorization: `Bearer ${token}` } : {}),
                },
                body: JSON.stringify({
                    ocr_text: ocrText || '',
                    barcode: barcode || null,
                    branch_id: window.AppState?.branch?.id || null,
                    categories: [],
                }),
            });

            if (!resp.ok) {
                let detail = resp.statusText;
                try {
                    const body = await resp.json();
                    detail = body?.detail || detail;
                } catch (_) {}
                throw new Error(`Server error ${resp.status}: ${detail}`);
            }

            const data = await resp.json();

            // Normalise expiry to a plain YYYY-MM-DD date input value.
            if (data.expiry_date) {
                const d = new Date(String(data.expiry_date).slice(0, 10) + 'T00:00:00');
                if (!isNaN(d.getTime())) data.expiry_date = d.toISOString().slice(0, 10);
                else data.expiry_date = null;
            }

            if (barcode && !data.barcode) data.barcode = barcode;
            _setStatus(`Identified: ${data.product_name || 'product'}`, 'success');
            return data;
        } catch (err) {
            console.warn('[OCRScan] identification failed:', err.message);
            _setStatus(err.message || 'Identification failed', 'error');
            return null;
        }
    }

    function _finish(identified) {
        _lastIdentified = identified;
        _paused = true;
        const cb = _onResult;
        api.close();
        try {
            const ret = cb(identified);
            if (ret && typeof ret.catch === 'function') {
                ret.catch(err => console.error('[OCRScan] onResult error:', err));
            }
        } catch (err) {
            console.error('[OCRScan] onResult error:', err);
        }
    }

    // ── UI ────────────────────────────────────────────────────────────────────

    function _buildOverlay() {
        _removeOverlay();

        _overlayEl = document.createElement('div');
        _overlayEl.id = 'xpos-ocr-overlay';
        _overlayEl.innerHTML = `
            <style>
            #xpos-ocr-overlay {
                position: fixed; inset: 0; z-index: 100000;
                background: rgba(8, 12, 24, .82);
                display: flex; align-items: center; justify-content: center;
                padding: 16px;
                font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
                -webkit-user-select: none; user-select: none;
            }
            #xpos-ocr-card {
                width: min(480px, 96vw);
                max-height: 94vh;
                overflow-y: auto;
                background: #0f172a;
                border: 1px solid rgba(255,255,255,.12);
                border-radius: 18px;
                box-shadow: 0 24px 80px rgba(0,0,0,.55);
            }
            #xpos-ocr-head {
                display: flex; align-items: center; justify-content: space-between;
                padding: 14px 16px;
                border-bottom: 1px solid rgba(255,255,255,.08);
            }
            #xpos-ocr-head h2 {
                margin: 0; color: #fff; font-size: 16px; font-weight: 700;
                display: flex; align-items: center; gap: 8px;
            }
            #xpos-ocr-head h2 .dot {
                width: 8px; height: 8px; border-radius: 50%;
                background: #22c55e; box-shadow: 0 0 10px #22c55e;
            }
            .xpos-ocr-iconbtn {
                width: 34px; height: 34px; border-radius: 10px;
                background: rgba(255,255,255,.1); border: none; color: #fff;
                font-size: 14px; cursor: pointer;
                display: flex; align-items: center; justify-content: center;
            }
            .xpos-ocr-iconbtn:hover { background: rgba(255,255,255,.2); }
            #xpos-ocr-video-box {
                position: relative; background: #000;
                margin: 14px 16px 0; border-radius: 12px; overflow: hidden;
                aspect-ratio: 4 / 3;
            }
            #xpos-ocr-video {
                width: 100%; height: 100%; object-fit: cover; display: block;
            }
            #xpos-ocr-reticle {
                position: absolute; inset: 16% 12%;
                border: 2px solid rgba(255,255,255,.5);
                border-radius: 12px;
                box-shadow: 0 0 0 9999px rgba(0,0,0,.28);
                pointer-events: none;
                transition: border-color .15s, box-shadow .15s;
            }
            #xpos-ocr-reticle.ok {
                border-color: #22c55e;
                box-shadow: 0 0 0 9999px rgba(0,0,0,.28), 0 0 18px rgba(34,197,94,.65);
            }
            #xpos-ocr-canvas { display: none; }
            #xpos-ocr-status {
                min-height: 18px;
                margin: 12px 18px 4px;
                text-align: center;
                color: rgba(255,255,255,.72);
                font-size: 13px; font-weight: 500;
            }
            #xpos-ocr-status.success { color: #4ade80; }
            #xpos-ocr-status.error   { color: #f87171; }
            #xpos-ocr-hint {
                margin: 0 18px 14px;
                text-align: center;
                color: rgba(255,255,255,.42);
                font-size: 11.5px;
            }
            #xpos-ocr-result {
                display: none;
                margin: 0 16px 12px;
                padding: 14px;
                border-radius: 12px;
                background: rgba(59,130,246,.12);
                border: 1px solid rgba(59,130,246,.35);
            }
            #xpos-ocr-result.show { display: block; }
            #xpos-ocr-result h3 {
                margin: 0 0 8px; color: #fff; font-size: 15px; font-weight: 700;
            }
            #xpos-ocr-result p {
                margin: 3px 0; color: rgba(255,255,255,.72); font-size: 12.5px;
                line-height: 1.4;
            }
            #xpos-ocr-result .tag {
                display: inline-block; padding: 2px 8px; margin-right: 6px;
                border-radius: 999px; font-size: 10px; font-weight: 700;
            }
            .xpos-tag-ai      { background: #3b82f6; color: #fff; }
            .xpos-tag-barcode { background: #f59e0b; color: #fff; }
            #xpos-ocr-actions {
                display: flex; gap: 10px; padding: 0 16px 16px;
            }
            .xpos-ocr-action {
                flex: 1; padding: 12px; border: none; border-radius: 11px;
                font-size: 14px; font-weight: 700; cursor: pointer;
            }
            .xpos-ocr-action.secondary {
                background: rgba(255,255,255,.1); color: #e2e8f0;
            }
            .xpos-ocr-action.secondary:hover { background: rgba(255,255,255,.18); }
            .xpos-ocr-action.primary {
                background: linear-gradient(135deg, #6366f1, #8b5cf6);
                color: #fff;
            }
            .xpos-ocr-action.primary:disabled { opacity: .45; cursor: default; }
            </style>

            <div id="xpos-ocr-card">
                <div id="xpos-ocr-head">
                    <h2><span class="dot"></span> AI Scan — OCR</h2>
                    <button class="xpos-ocr-iconbtn" id="xpos-ocr-close" title="Close">
                        <i class="fas fa-times"></i>
                    </button>
                </div>

                <div id="xpos-ocr-video-box">
                    <video id="xpos-ocr-video" playsinline muted autoplay></video>
                    <div id="xpos-ocr-reticle"></div>
                    <canvas id="xpos-ocr-canvas"></canvas>
                </div>

                <div id="xpos-ocr-status">Starting camera…</div>
                <div id="xpos-ocr-hint">Point at the barcode or product label — text is read on this device.</div>

                <div id="xpos-ocr-result">
                    <h3 id="xpos-ocr-result-name">Product name</h3>
                    <p>
                        <span class="tag xpos-tag-barcode">Barcode: <span id="xpos-ocr-result-barcode">—</span></span>
                        <span class="tag xpos-tag-ai">AI: <span id="xpos-ocr-result-conf">—</span></span>
                    </p>
                    <p id="xpos-ocr-result-brand"></p>
                    <p id="xpos-ocr-result-expiry"></p>
                    <p id="xpos-ocr-result-desc"></p>
                </div>

                <div id="xpos-ocr-actions">
                    <button class="xpos-ocr-action secondary" id="xpos-ocr-rescan">Rescan</button>
                    <button class="xpos-ocr-action primary" id="xpos-ocr-use" disabled>Use Product</button>
                </div>
            </div>
        `;

        document.body.appendChild(_overlayEl);

        _videoEl  = document.getElementById('xpos-ocr-video');
        _canvasEl = document.getElementById('xpos-ocr-canvas');
        _ctx      = _canvasEl.getContext('2d', { willReadFrequently: true });
        _statusEl = document.getElementById('xpos-ocr-status');

        document.getElementById('xpos-ocr-close')?.addEventListener('click', () => api.close());
        document.getElementById('xpos-ocr-rescan')?.addEventListener('click', () => {
            _paused = false;
            _busy = false;
            _scanToken++;
            _lastOcrText = '';
            _lastBarcode = '';
            _lastIdentified = null;
            const card = document.getElementById('xpos-ocr-result');
            if (card) card.classList.remove('show');
            const useBtn = document.getElementById('xpos-ocr-use');
            if (useBtn) useBtn.disabled = true;
            _setStatus('Scanning…', '');
            _scanLoop();
        });
        document.getElementById('xpos-ocr-use')?.addEventListener('click', () => {
            if (_lastIdentified) _finish(_lastIdentified);
        });
        _overlayEl.addEventListener('click', e => {
            if (e.target === _overlayEl) api.close();
        });
    }

    function _removeOverlay() {
        if (_overlayEl) {
            _overlayEl.remove();
            _overlayEl = null;
        }
        _videoEl = null;
        _canvasEl = null;
        _ctx = null;
        _statusEl = null;
    }

    function _setStatus(message, cls = '') {
        if (_statusEl) {
            _statusEl.textContent = message;
            _statusEl.className = cls;
        }
    }

    function _flashGreen() {
        const reticle = document.getElementById('xpos-ocr-reticle');
        if (!reticle) return;
        reticle.classList.add('ok');
        setTimeout(() => reticle.classList.remove('ok'), 260);
    }

    function _showResult(data) {
        const card = document.getElementById('xpos-ocr-result');
        if (!card) return;

        document.getElementById('xpos-ocr-result-name').textContent =
            data.product_name || 'Unidentified product';
        document.getElementById('xpos-ocr-result-barcode').textContent =
            data.barcode || '—';
        document.getElementById('xpos-ocr-result-conf').textContent =
            data.confidence ? Math.round(data.confidence * 100) + '%' : '—';
        document.getElementById('xpos-ocr-result-brand').textContent =
            data.brand ? `Brand: ${data.brand}` : '';
        document.getElementById('xpos-ocr-result-expiry').textContent =
            data.expiry_date ? `Expiry: ${data.expiry_date}` : '';
        document.getElementById('xpos-ocr-result-desc').textContent =
            data.description ? data.description : '';

        const useBtn = document.getElementById('xpos-ocr-use');
        if (useBtn) useBtn.disabled = !(data.product_name || data.barcode);

        card.classList.add('show');
        _lastIdentified = data;
    }

    function _handleCameraError(err) {
        let message = `Camera error: ${err?.message || err?.name || 'unknown'}`;
        if (err?.name === 'NotAllowedError' || err?.name === 'SecurityError') {
            message = 'Camera permission denied. Allow camera access and try again.';
        } else if (err?.name === 'NotFoundError' || err?.name === 'OverconstrainedError') {
            message = 'No camera found on this device. Use a USB/Bluetooth scanner instead.';
        }
        _setStatus(message, 'error');
        _onError(message);
    }

    return api;
})();
