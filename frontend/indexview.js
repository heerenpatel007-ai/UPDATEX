// ── IndexView: Live Option Chain (5 CE + 5 PE), Interactive Chart & Pluggable Indicators ──

(function () {
    const API_BASE = window.location.origin;
    const WS_BASE = API_BASE.replace(/^http/, 'ws');

    const TF_SECONDS = {
        '1m': 60,
        '3m': 180,
        '5m': 300,
        '15m': 900,
    };

    // ── Extensible Indicator Registry ───────────────────────────────────────
    // Register custom calculated indicators here via window.IndexViewIndicators.register({...})
    // Each indicator definition:
    // {
    //   id: 'ema9',
    //   name: 'EMA 9',
    //   enabledByDefault: true,
    //   compute(candles) -> {
    //     lines?: [{ key, label, color, lineWidth?, lineStyle?, data: [{ time, value }] }],
    //     markers?: [{ time, position, color, shape, text }]
    //   }
    // }
    const indicatorRegistry = [];
    const indicatorEnabled = new Map();
    const activeLineSeries = new Map(); // `${indId}:${lineKey}` -> { series, label, color, dataMap }

    window.IndexViewIndicators = {
        register(def) {
            if (!def || !def.id || typeof def.compute !== 'function') return;
            const existingIdx = indicatorRegistry.findIndex((i) => i.id === def.id);
            if (existingIdx >= 0) {
                indicatorRegistry[existingIdx] = def;
            } else {
                indicatorRegistry.push(def);
                indicatorEnabled.set(def.id, def.enabledByDefault !== false);
            }
            renderIndicatorBar();
            recomputeAllIndicators();
        },
        list() {
            return indicatorRegistry.slice();
        },
        recompute() {
            recomputeAllIndicators();
        },
    };

    // ── State ───────────────────────────────────────────────────────────────
    let state = {
        initialized: false,
        index: 'NIFTY',
        timeframe: '5m',
        optionsMap: new Map(), // token -> option metadata
        selectedOption: null,
        candles: [],
        ws: null,
        chart: null,
        candleSeries: null,
        volumeSeries: null,
        resizeObserver: null,
        lastPrevClose: null,
        lastHoverTime: null,
    };

    // ── DOM References ──────────────────────────────────────────────────────
    const elIndexSwitcher = document.getElementById('iv-index-switcher');
    const elTfSwitcher = document.getElementById('iv-tf-switcher');
    const elOptionSelect = document.getElementById('iv-option-select');
    const elRefreshBtn = document.getElementById('iv-refresh-btn');
    const elSpotVal = document.getElementById('iv-spot-val');
    const elAtmVal = document.getElementById('iv-atm-val');
    const elExpiryVal = document.getElementById('iv-expiry-val');
    const elSelectedSymbol = document.getElementById('iv-selected-symbol');
    const elSelectedType = document.getElementById('iv-selected-type');
    const elLiveLtp = document.getElementById('iv-live-ltp');
    const elLiveChg = document.getElementById('iv-live-chg');
    const elLiveOi = document.getElementById('iv-live-oi');
    const elLiveAtp = document.getElementById('iv-live-atp');
    const elStreamPill = document.getElementById('iv-stream-pill');
    const elStreamText = document.getElementById('iv-stream-text');
    const elIndicatorBar = document.getElementById('iv-indicator-bar');
    const elChartContainer = document.getElementById('iv-chart-container');
    const elChartOverlay = document.getElementById('iv-chart-overlay');
    const elOverlayTitle = document.getElementById('iv-overlay-title');
    const elOverlayMsg = document.getElementById('iv-overlay-msg');
    const elOhlcLegend = document.getElementById('iv-ohlc-legend');
    const elOhlcRow = document.getElementById('iv-ohlc-row');
    const elIndLegendRow = document.getElementById('iv-ind-legend-row');

    if (!elChartContainer) return;

    // ── Overlay & Stream Status Helpers ─────────────────────────────────────
    function showOverlay(title, msg) {
        elOverlayTitle.textContent = title;
        elOverlayMsg.textContent = msg;
        elChartOverlay.classList.remove('hidden');
    }

    function hideOverlay() {
        elChartOverlay.classList.add('hidden');
    }

    function setStreamStatus(text, isLive = false) {
        elStreamText.textContent = text;
        elStreamPill.classList.toggle('live', isLive);
    }

    // ── Chart Initialization (TradingView Lightweight Charts) ───────────────
    function ensureChart() {
        if (state.chart) return;
        if (typeof LightweightCharts === 'undefined') {
            showOverlay('Chart library failed to load', 'Could not load Lightweight Charts from CDN.');
            return;
        }

        const width = elChartContainer.clientWidth || 800;
        const height = elChartContainer.clientHeight || 420;

        state.chart = LightweightCharts.createChart(elChartContainer, {
            width,
            height,
            layout: {
                background: { type: 'solid', color: '#ffffff' },
                textColor: '#374151',
                fontFamily: "'Outfit', sans-serif",
            },
            grid: {
                vertLines: { color: 'rgba(15, 23, 42, 0.06)' },
                horzLines: { color: 'rgba(15, 23, 42, 0.06)' },
            },
            crosshair: {
                mode: LightweightCharts.CrosshairMode.Normal,
            },
            rightPriceScale: {
                borderColor: 'rgba(15, 23, 42, 0.12)',
            },
            timeScale: {
                borderColor: 'rgba(15, 23, 42, 0.12)',
                timeVisible: true,
                secondsVisible: false,
            },
        });

        state.candleSeries = state.chart.addCandlestickSeries({
            upColor: '#16a34a',
            downColor: '#ef4444',
            borderVisible: false,
            wickUpColor: '#16a34a',
            wickDownColor: '#ef4444',
        });

        state.volumeSeries = state.chart.addHistogramSeries({
            priceFormat: { type: 'volume' },
            priceScaleId: '',
        });
        state.volumeSeries.priceScale().applyOptions({
            scaleMargins: { top: 0.82, bottom: 0 },
        });

        state.chart.subscribeCrosshairMove((param) => {
            if (!param || !param.time) {
                state.lastHoverTime = null;
                updateLegendForLatest();
                return;
            }
            const bar = param.seriesData.get(state.candleSeries);
            const volBar = param.seriesData.get(state.volumeSeries);
            if (bar) {
                state.lastHoverTime = param.time;
                renderLegend(bar, volBar ? volBar.value : null, param.time);
            }
        });

        if (typeof ResizeObserver !== 'undefined') {
            state.resizeObserver = new ResizeObserver((entries) => {
                for (const entry of entries) {
                    const { width: w, height: h } = entry.contentRect;
                    if (w > 0 && h > 0 && state.chart) {
                        state.chart.applyOptions({ width: w, height: h });
                    }
                }
            });
            state.resizeObserver.observe(elChartContainer);
        }
    }

    function renderLegend(bar, vol, timeKey) {
        if (!bar) {
            elOhlcLegend.style.display = 'none';
            return;
        }
        elOhlcLegend.style.display = 'flex';
        const isUp = bar.close >= bar.open;
        const cColor = isUp ? '#16a34a' : '#ef4444';
        elOhlcRow.innerHTML = `
            <span>O<strong>${Number(bar.open).toFixed(2)}</strong></span>
            <span>H<strong>${Number(bar.high).toFixed(2)}</strong></span>
            <span>L<strong>${Number(bar.low).toFixed(2)}</strong></span>
            <span>C<strong style="color:${cColor}">${Number(bar.close).toFixed(2)}</strong></span>
            ${vol !== null && vol !== undefined ? `<span>Vol<strong>${Number(vol).toLocaleString()}</strong></span>` : ''}
        `;

        // Indicator values at hovered/latest timestamp
        const indParts = [];
        for (const [, entry] of activeLineSeries.entries()) {
            const val = entry.dataMap.get(timeKey);
            if (val !== undefined && val !== null) {
                indParts.push(
                    `<span style="color:${entry.color};font-weight:600;">${entry.label}: ${Number(val).toFixed(2)}</span>`
                );
            }
        }
        if (indParts.length > 0) {
            elIndLegendRow.style.display = 'flex';
            elIndLegendRow.innerHTML = indParts.join('');
        } else {
            elIndLegendRow.style.display = 'none';
            elIndLegendRow.innerHTML = '';
        }
    }

    function updateLegendForLatest() {
        if (!state.candles.length) {
            elOhlcLegend.style.display = 'none';
            return;
        }
        const last = state.candles[state.candles.length - 1];
        renderLegend(last, last.volume, last.time);
    }

    // ── Indicator Rendering & Computation ───────────────────────────────────
    function renderIndicatorBar() {
        const chips = [];
        chips.push('<span class="iv-ind-label">Indicators:</span>');
        if (indicatorRegistry.length === 0) {
            chips.push('<span id="iv-ind-empty" style="font-size: 0.78rem; color: var(--text-secondary);">Ready to add</span>');
        } else {
            indicatorRegistry.forEach((ind) => {
                const isOn = indicatorEnabled.get(ind.id) !== false;
                chips.push(
                    `<button class="iv-ind-chip ${isOn ? 'active' : ''}" data-ind-id="${ind.id}">${ind.name}</button>`
                );
            });
        }
        elIndicatorBar.innerHTML = chips.join('');

        elIndicatorBar.querySelectorAll('.iv-ind-chip').forEach((btn) => {
            btn.addEventListener('click', () => {
                const id = btn.getAttribute('data-ind-id');
                const next = !(indicatorEnabled.get(id) !== false);
                indicatorEnabled.set(id, next);
                btn.classList.toggle('active', next);
                recomputeAllIndicators();
            });
        });
    }

    function clearIndicatorSeries() {
        if (state.chart) {
            for (const [, entry] of activeLineSeries.entries()) {
                try {
                    state.chart.removeSeries(entry.series);
                } catch (e) {}
            }
        }
        activeLineSeries.clear();
        if (state.candleSeries) {
            try {
                state.candleSeries.setMarkers([]);
            } catch (e) {}
        }
    }

    function recomputeAllIndicators() {
        if (!state.chart || !state.candleSeries) return;
        if (!state.candles.length) {
            clearIndicatorSeries();
            return;
        }

        const nextKeys = new Set();
        const allMarkers = [];

        for (const ind of indicatorRegistry) {
            if (indicatorEnabled.get(ind.id) === false) continue;
            try {
                const result = ind.compute(state.candles) || {};
                if (Array.isArray(result.lines)) {
                    result.lines.forEach((line) => {
                        const seriesKey = `${ind.id}:${line.key || line.label}`;
                        nextKeys.add(seriesKey);
                        const cleanData = (line.data || []).filter(
                            (p) => p && p.time !== undefined && Number.isFinite(p.value)
                        );
                        const dataMap = new Map();
                        cleanData.forEach((p) => dataMap.set(p.time, p.value));

                        let existing = activeLineSeries.get(seriesKey);
                        if (!existing) {
                            const series = state.chart.addLineSeries({
                                color: line.color || '#2563eb',
                                lineWidth: line.lineWidth || 2,
                                lineStyle: line.lineStyle || 0,
                                priceLineVisible: false,
                                lastValueVisible: true,
                            });
                            existing = {
                                series,
                                label: line.label || ind.name,
                                color: line.color || '#2563eb',
                                dataMap,
                            };
                            activeLineSeries.set(seriesKey, existing);
                        } else {
                            existing.label = line.label || ind.name;
                            existing.color = line.color || '#2563eb';
                            existing.dataMap = dataMap;
                        }
                        existing.series.setData(cleanData);
                    });
                }
                if (Array.isArray(result.markers)) {
                    allMarkers.push(...result.markers);
                }
            } catch (err) {
                console.error(`[IndexView Indicator Error] ${ind.id}:`, err);
            }
        }

        // Remove any line series belonging to disabled/removed indicators
        for (const [key, entry] of Array.from(activeLineSeries.entries())) {
            if (!nextKeys.has(key)) {
                try {
                    state.chart.removeSeries(entry.series);
                } catch (e) {}
                activeLineSeries.delete(key);
            }
        }

        allMarkers.sort((a, b) => a.time - b.time);
        state.candleSeries.setMarkers(allMarkers);

        if (!state.lastHoverTime) {
            updateLegendForLatest();
        }
    }

    // ── Option Chain Loader (5 CE + 5 PE) ───────────────────────────────────
    async function loadOptionsChain(indexName, preserveToken = null) {
        state.index = indexName;
        elOptionSelect.innerHTML = '<option value="">Loading 5 CE &amp; 5 PE strikes...</option>';
        showOverlay(`Loading ${indexName} Options...`, 'Fetching nearest expiry 5 Call & 5 Put strikes around ATM.');

        try {
            const res = await fetch(`${API_BASE}/api/indexview/options?index=${encodeURIComponent(indexName)}`);
            const data = await res.json();

            elSpotVal.textContent = data.spot ? Number(data.spot).toLocaleString('en-IN', { maximumFractionDigits: 2 }) : '--';
            elAtmVal.textContent = data.atm ?? '--';
            elExpiryVal.textContent = data.expiry ?? '--';

            if (data.status !== 'success' || (!data.calls.length && !data.puts.length)) {
                elOptionSelect.innerHTML = '<option value="">No options available yet</option>';
                showOverlay('Option Chain Loading', data.message || 'NFO option chain is still loading. Try Refresh in a few seconds.');
                return;
            }

            state.optionsMap.clear();
            elOptionSelect.innerHTML = '';

            const buildGroup = (label, items) => {
                const og = document.createElement('optgroup');
                og.label = label;
                items.forEach((opt) => {
                    state.optionsMap.set(String(opt.token), opt);
                    const optionEl = document.createElement('option');
                    optionEl.value = String(opt.token);
                    const atmTag = opt.is_atm ? ' ★ ATM' : '';
                    const ltpTag = opt.ltp !== null && opt.ltp !== undefined ? `  —  ₹${Number(opt.ltp).toFixed(2)}` : '';
                    optionEl.textContent = `${opt.strike} ${opt.type}${atmTag}${ltpTag}`;
                    og.appendChild(optionEl);
                });
                return og;
            };

            elOptionSelect.appendChild(buildGroup(`CALLS (CE — ${data.calls.length} Strikes)`, data.calls));
            elOptionSelect.appendChild(buildGroup(`PUTS (PE — ${data.puts.length} Strikes)`, data.puts));

            // Select preserved token if still present, otherwise ATM Call
            let nextToken = preserveToken && state.optionsMap.has(String(preserveToken))
                ? String(preserveToken)
                : null;

            if (!nextToken) {
                const atmCall = data.calls.find((c) => c.is_atm) || data.calls[0] || data.puts[0];
                nextToken = atmCall ? String(atmCall.token) : null;
            }

            if (nextToken) {
                elOptionSelect.value = nextToken;
                await selectOptionByToken(nextToken);
            }
        } catch (err) {
            console.error('[IndexView] Option chain fetch failed:', err);
            showOverlay('Connection Error', 'Failed to fetch option chain from the server.');
        }
    }

    // ── Option Selection, Candle Loading & Live WebSocket ───────────────────
    function closeOptionWS() {
        if (state.ws) {
            state.ws.onopen = state.ws.onmessage = state.ws.onclose = state.ws.onerror = null;
            try {
                state.ws.close();
            } catch (e) {}
            state.ws = null;
        }
    }

    async function selectOptionByToken(token) {
        const opt = state.optionsMap.get(String(token));
        if (!opt) return;

        state.selectedOption = opt;
        state.lastPrevClose = null;
        closeOptionWS();

        // Update subheader metadata
        elSelectedSymbol.textContent = opt.symbol;
        elSelectedType.style.display = 'inline-block';
        elSelectedType.textContent = opt.type;
        elSelectedType.className = `iv-type-tag ${opt.type.toLowerCase()}`;
        elLiveLtp.textContent = opt.ltp !== null && opt.ltp !== undefined ? `₹${Number(opt.ltp).toFixed(2)}` : '--';
        elLiveChg.innerHTML = '';
        elLiveOi.textContent = '--';
        elLiveAtp.textContent = '--';

        await loadCandlesForSelected();
        connectOptionWS(opt);
    }

    async function loadCandlesForSelected() {
        const opt = state.selectedOption;
        if (!opt) return;

        ensureChart();
        showOverlay(`Loading ${opt.symbol} (${state.timeframe})...`, 'Fetching intraday OHLCV candles from Angel One.');

        try {
            const url = `${API_BASE}/api/indexview/candles?token=${encodeURIComponent(opt.token)}&interval=${encodeURIComponent(state.timeframe)}&exchange=${encodeURIComponent(opt.exchange || 'NFO')}`;
            const res = await fetch(url);
            const data = await res.json();

            if (data.status !== 'success') {
                state.candles = [];
                if (state.candleSeries) state.candleSeries.setData([]);
                if (state.volumeSeries) state.volumeSeries.setData([]);
                clearIndicatorSeries();
                elOhlcLegend.style.display = 'none';

                const title = data.code === 'ANGEL_NOT_CONFIGURED'
                    ? 'Angel One Credentials Required'
                    : 'Candle Data Unavailable';
                showOverlay(title, data.message || 'Unable to load candles for this contract.');
                return;
            }

            state.candles = data.candles || [];

            if (!state.candles.length) {
                if (state.candleSeries) state.candleSeries.setData([]);
                if (state.volumeSeries) state.volumeSeries.setData([]);
                clearIndicatorSeries();
                showOverlay('No Candles Yet', `No ${state.timeframe} candles returned for ${opt.symbol} in the recent window.`);
                return;
            }

            hideOverlay();

            state.candleSeries.setData(
                state.candles.map((c) => ({
                    time: c.time,
                    open: c.open,
                    high: c.high,
                    low: c.low,
                    close: c.close,
                }))
            );

            state.volumeSeries.setData(
                state.candles.map((c) => ({
                    time: c.time,
                    value: c.volume,
                    color: c.close >= c.open ? 'rgba(22, 163, 74, 0.25)' : 'rgba(239, 68, 68, 0.25)',
                }))
            );

            const latest = state.candles[state.candles.length - 1];
            elLiveLtp.textContent = `₹${Number(latest.close).toFixed(2)}`;

            recomputeAllIndicators();
            updateLegendForLatest();
            state.chart.timeScale().fitContent();
        } catch (err) {
            console.error('[IndexView] Candle fetch failed:', err);
            showOverlay('Chart Load Error', 'Could not reach the backend candle endpoint.');
        }
    }

    function connectOptionWS(opt) {
        closeOptionWS();
        setStreamStatus('Connecting...', false);

        const wsUrl = `${WS_BASE}/ws/indexview/${encodeURIComponent(opt.exchange || 'NFO')}/${encodeURIComponent(opt.token)}`;
        const ws = new WebSocket(wsUrl);
        state.ws = ws;

        ws.onopen = () => {
            setStreamStatus('Connected', false);
        };

        ws.onmessage = (event) => {
            try {
                const msg = JSON.parse(event.data);
                if (msg.type === 'status' && msg.live === false) {
                    setStreamStatus('Config Needed', false);
                    return;
                }
                if (msg.type === 'heartbeat') {
                    return;
                }
                if (msg.type === 'tick' && typeof msg.ltp === 'number') {
                    setStreamStatus('LIVE', true);
                    handleLiveTick(msg);
                }
            } catch (e) {
                console.error('[IndexView WS Parse Error]', e);
            }
        };

        ws.onclose = () => {
            if (state.ws === ws) {
                setStreamStatus('Disconnected', false);
            }
        };

        ws.onerror = () => {
            setStreamStatus('Stream Error', false);
        };
    }

    function handleLiveTick(tick) {
        const ltp = tick.ltp;
        elLiveLtp.textContent = `₹${ltp.toFixed(2)}`;

        if (tick.prev_close) {
            state.lastPrevClose = tick.prev_close;
        }
        if (state.lastPrevClose && state.lastPrevClose > 0) {
            const diff = ltp - state.lastPrevClose;
            const pct = (diff / state.lastPrevClose) * 100;
            const color = diff >= 0 ? 'var(--success)' : '#ef4444';
            const sign = diff >= 0 ? '+' : '';
            elLiveChg.innerHTML = `<strong style="color:${color}">${sign}${diff.toFixed(2)} (${sign}${pct.toFixed(2)}%)</strong>`;
        }
        if (tick.oi !== undefined && tick.oi !== null && tick.oi > 0) {
            elLiveOi.textContent = Number(tick.oi).toLocaleString('en-IN');
        }
        if (tick.atp !== undefined && tick.atp !== null && tick.atp > 0) {
            elLiveAtp.textContent = `₹${Number(tick.atp).toFixed(2)}`;
        }

        // Update live candle bar on chart
        if (!state.candleSeries || !tick.time) return;
        const bucketSec = TF_SECONDS[state.timeframe] || 300;
        const barTime = Math.floor(tick.time / bucketSec) * bucketSec;

        let last = state.candles.length ? state.candles[state.candles.length - 1] : null;
        let updatedBar;

        if (last && barTime === last.time) {
            last.high = Math.max(last.high, ltp);
            last.low = Math.min(last.low, ltp);
            last.close = ltp;
            updatedBar = last;
        } else if (!last || barTime > last.time) {
            updatedBar = {
                time: barTime,
                open: ltp,
                high: ltp,
                low: ltp,
                close: ltp,
                volume: 0,
            };
            state.candles.push(updatedBar);
        } else {
            return;
        }

        hideOverlay();
        state.candleSeries.update({
            time: updatedBar.time,
            open: updatedBar.open,
            high: updatedBar.high,
            low: updatedBar.low,
            close: updatedBar.close,
        });

        // Recalculate active indicators live on incoming ticks
        if (indicatorRegistry.length > 0) {
            recomputeAllIndicators();
        }
        if (!state.lastHoverTime) {
            updateLegendForLatest();
        }
    }

    // ── Event Wiring ────────────────────────────────────────────────────────
    elIndexSwitcher.addEventListener('click', (e) => {
        const btn = e.target.closest('.iv-pill-btn');
        if (!btn) return;
        const nextIndex = btn.getAttribute('data-index');
        if (!nextIndex || nextIndex === state.index) return;

        elIndexSwitcher.querySelectorAll('.iv-pill-btn').forEach((b) => b.classList.remove('active'));
        btn.classList.add('active');
        loadOptionsChain(nextIndex);
    });

    elTfSwitcher.addEventListener('click', (e) => {
        const btn = e.target.closest('.iv-pill-btn');
        if (!btn) return;
        const nextTf = btn.getAttribute('data-tf');
        if (!nextTf || nextTf === state.timeframe) return;

        elTfSwitcher.querySelectorAll('.iv-pill-btn').forEach((b) => b.classList.remove('active'));
        btn.classList.add('active');
        state.timeframe = nextTf;
        loadCandlesForSelected();
    });

    elOptionSelect.addEventListener('change', () => {
        const token = elOptionSelect.value;
        if (token) {
            selectOptionByToken(token);
        }
    });

    elRefreshBtn.addEventListener('click', () => {
        const currentToken = state.selectedOption ? state.selectedOption.token : null;
        loadOptionsChain(state.index, currentToken);
    });

    // Lazy-init when user clicks the IndexView tab so chart measures real dimensions
    document.querySelectorAll('.main-tab[data-target="indexview"]').forEach((tab) => {
        tab.addEventListener('click', () => {
            requestAnimationFrame(() => {
                ensureChart();
                if (state.chart) {
                    const w = elChartContainer.clientWidth;
                    const h = elChartContainer.clientHeight;
                    if (w > 0 && h > 0) {
                        state.chart.applyOptions({ width: w, height: h });
                    }
                }
                if (!state.initialized) {
                    state.initialized = true;
                    renderIndicatorBar();
                    loadOptionsChain(state.index);
                }
            });
        });
    });
})();
