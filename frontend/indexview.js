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
        rsiChart: null,
        rsiSeries: null,
        rsiDataMap: new Map(),
        rsiLabel: 'RSI(14)',
        syncingRange: false,
        resizeObserver: null,
        rsiResizeObserver: null,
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
    const elRsiPane = document.getElementById('iv-rsi-pane');
    const elRsiContainer = document.getElementById('iv-rsi-container');
    const elRsiLegend = document.getElementById('iv-rsi-legend');
    const elSignalBar = document.getElementById('iv-signal-bar');
    const elChkSt = document.getElementById('iv-chk-st');
    const elChkVwap = document.getElementById('iv-chk-vwap');
    const elChkEma200 = document.getElementById('iv-chk-ema200');
    const elChkRsi = document.getElementById('iv-chk-rsi');
    const elSignalBadge = document.getElementById('iv-signal-badge');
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

        state.chart.timeScale().subscribeVisibleLogicalRangeChange((range) => {
            if (!range || !state.rsiChart || state.syncingRange) return;
            state.syncingRange = true;
            try {
                state.rsiChart.timeScale().setVisibleLogicalRange(range);
            } catch (e) {}
            state.syncingRange = false;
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

    function ensureRsiChart() {
        if (state.rsiChart || !elRsiContainer || typeof LightweightCharts === 'undefined') return;

        const width = elRsiContainer.clientWidth || elChartContainer.clientWidth || 800;
        const height = elRsiContainer.clientHeight || 135;

        state.rsiChart = LightweightCharts.createChart(elRsiContainer, {
            width,
            height,
            layout: {
                background: { type: 'solid', color: '#ffffff' },
                textColor: '#4b5563',
                fontFamily: "'Outfit', sans-serif",
            },
            grid: {
                vertLines: { color: 'rgba(15, 23, 42, 0.05)' },
                horzLines: { color: 'rgba(15, 23, 42, 0.05)' },
            },
            crosshair: {
                mode: LightweightCharts.CrosshairMode.Normal,
            },
            rightPriceScale: {
                borderColor: 'rgba(15, 23, 42, 0.12)',
                scaleMargins: { top: 0.1, bottom: 0.1 },
            },
            timeScale: {
                borderColor: 'rgba(15, 23, 42, 0.12)',
                timeVisible: true,
                secondsVisible: false,
            },
        });

        state.rsiSeries = state.rsiChart.addLineSeries({
            color: '#7c3aed',
            lineWidth: 2,
            priceLineVisible: false,
            lastValueVisible: true,
            autoscaleInfoProvider: () => ({
                priceRange: { minValue: 0, maxValue: 100 },
            }),
        });

        // 70 (Overbought), 60 (Buy Threshold), 50 (Midline), 30 (Oversold) reference lines
        state.rsiSeries.createPriceLine({
            price: 70,
            color: 'rgba(239, 68, 68, 0.55)',
            lineWidth: 1,
            lineStyle: 2,
            axisLabelVisible: true,
            title: '70',
        });
        state.rsiSeries.createPriceLine({
            price: 60,
            color: 'rgba(37, 99, 235, 0.55)',
            lineWidth: 1,
            lineStyle: 2,
            axisLabelVisible: true,
            title: '60',
        });
        state.rsiSeries.createPriceLine({
            price: 50,
            color: 'rgba(100, 116, 139, 0.35)',
            lineWidth: 1,
            lineStyle: 2,
            axisLabelVisible: false,
            title: '',
        });
        state.rsiSeries.createPriceLine({
            price: 30,
            color: 'rgba(22, 163, 74, 0.55)',
            lineWidth: 1,
            lineStyle: 2,
            axisLabelVisible: true,
            title: '30',
        });

        state.rsiChart.timeScale().subscribeVisibleLogicalRangeChange((range) => {
            if (!range || !state.chart || state.syncingRange) return;
            state.syncingRange = true;
            try {
                state.chart.timeScale().setVisibleLogicalRange(range);
            } catch (e) {}
            state.syncingRange = false;
        });

        state.rsiChart.subscribeCrosshairMove((param) => {
            if (!param || !param.time) {
                updateRsiLegend(null);
                return;
            }
            updateRsiLegend(param.time);
        });

        if (typeof ResizeObserver !== 'undefined') {
            state.rsiResizeObserver = new ResizeObserver((entries) => {
                for (const entry of entries) {
                    const { width: w, height: h } = entry.contentRect;
                    if (w > 0 && h > 0 && state.rsiChart) {
                        state.rsiChart.applyOptions({ width: w, height: h });
                    }
                }
            });
            state.rsiResizeObserver.observe(elRsiContainer);
        }
    }

    function updateRsiLegend(timeKey) {
        if (!elRsiLegend) return;
        let val = null;
        if (timeKey !== null && timeKey !== undefined) {
            val = state.rsiDataMap.get(timeKey);
        } else if (state.candles.length) {
            for (let i = state.candles.length - 1; i >= 0; i--) {
                const candidate = state.rsiDataMap.get(state.candles[i].time);
                if (candidate !== undefined) {
                    val = candidate;
                    break;
                }
            }
        }

        if (val === null || val === undefined) {
            elRsiLegend.textContent = `${state.rsiLabel}: --`;
            elRsiLegend.style.color = '#7c3aed';
            return;
        }
        elRsiLegend.textContent = `${state.rsiLabel}: ${Number(val).toFixed(2)}`;
        if (val >= 70) elRsiLegend.style.color = '#ef4444';
        else if (val <= 30) elRsiLegend.style.color = '#16a34a';
        else elRsiLegend.style.color = '#7c3aed';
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

        updateRsiLegend(timeKey);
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
                if (Array.isArray(ind.params) && ind.params.length > 0) {
                    const paramInputs = ind.params.map((p) => `
                        <label class="iv-ind-param" title="${p.title || p.label}">
                            ${p.label}
                            <input
                                type="number"
                                class="iv-ind-input"
                                data-ind-id="${ind.id}"
                                data-param-key="${p.key}"
                                value="${p.value}"
                                min="${p.min ?? 1}"
                                max="${p.max ?? 200}"
                                step="${p.step ?? 1}"
                            />
                        </label>
                    `).join('');
                    chips.push(`
                        <div class="iv-ind-pill ${isOn ? 'active' : ''}">
                            <button class="iv-ind-chip ${isOn ? 'active' : ''}" data-ind-id="${ind.id}">${ind.name}</button>
                            ${paramInputs}
                        </div>
                    `);
                } else {
                    chips.push(
                        `<button class="iv-ind-chip ${isOn ? 'active' : ''}" data-ind-id="${ind.id}">${ind.name}</button>`
                    );
                }
            });
        }
        elIndicatorBar.innerHTML = chips.join('');

        elIndicatorBar.querySelectorAll('.iv-ind-chip').forEach((btn) => {
            btn.addEventListener('click', () => {
                const id = btn.getAttribute('data-ind-id');
                const next = !(indicatorEnabled.get(id) !== false);
                indicatorEnabled.set(id, next);
                btn.classList.toggle('active', next);
                const pill = btn.closest('.iv-ind-pill');
                if (pill) pill.classList.toggle('active', next);
                recomputeAllIndicators();
            });
        });

        elIndicatorBar.querySelectorAll('.iv-ind-input').forEach((input) => {
            input.addEventListener('change', () => {
                const indId = input.getAttribute('data-ind-id');
                const paramKey = input.getAttribute('data-param-key');
                const ind = indicatorRegistry.find((i) => i.id === indId);
                if (!ind || !Array.isArray(ind.params)) return;
                const param = ind.params.find((p) => p.key === paramKey);
                if (!param) return;

                let val = parseFloat(input.value);
                const min = param.min ?? 1;
                const max = param.max ?? 200;
                if (!Number.isFinite(val)) val = param.value;
                val = Math.min(max, Math.max(min, val));
                if ((param.step ?? 1) === 1) val = Math.round(val);
                param.value = val;
                input.value = val;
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
        state.rsiDataMap.clear();
        if (state.rsiSeries) {
            try {
                state.rsiSeries.setData([]);
            } catch (e) {}
        }
        if (elRsiPane) {
            elRsiPane.classList.add('hidden');
        }
        if (elSignalBar) {
            elSignalBar.classList.add('hidden');
        }
    }

    function renderSignalBar(status) {
        if (!elSignalBar) return;
        if (!status) {
            elSignalBar.classList.add('hidden');
            return;
        }
        elSignalBar.classList.remove('hidden');

        const setChip = (el, label, pass, detail) => {
            if (!el) return;
            el.classList.remove('pass', 'fail');
            if (pass === true) {
                el.classList.add('pass');
                el.textContent = `✓ ${label}${detail ? ` (${detail})` : ''}`;
            } else if (pass === false) {
                el.classList.add('fail');
                el.textContent = `✗ ${label}${detail ? ` (${detail})` : ''}`;
            } else {
                el.textContent = `${label}: ${detail || '--'}`;
            }
        };

        setChip(elChkSt, 'ST(10,3)', status.stPass, status.stText);
        setChip(elChkVwap, 'VWAP(hlc3)', status.vwapPass, status.vwapText);
        setChip(elChkEma200, 'EMA 200', status.ema200Pass, status.ema200Text);
        setChip(elChkRsi, 'RSI > 60', status.rsiPass, status.rsiText);

        if (status.isBuy) {
            elSignalBadge.classList.add('buy');
            elSignalBadge.textContent = '★ BUY SIGNAL';
        } else {
            elSignalBadge.classList.remove('buy');
            elSignalBadge.textContent = `WAIT (${status.passedCount}/4)`;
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
        let rsiPayload = null;
        let signalStatus = null;

        for (const ind of indicatorRegistry) {
            if (indicatorEnabled.get(ind.id) === false) continue;
            try {
                const result = ind.compute(state.candles) || {};
                if (result.rsi) {
                    rsiPayload = result.rsi;
                }
                if (result.signalStatus) {
                    signalStatus = result.signalStatus;
                }
                if (Array.isArray(result.lines)) {
                    result.lines.forEach((line) => {
                        const seriesKey = `${ind.id}:${line.key || line.label}`;
                        nextKeys.add(seriesKey);
                        const cleanData = (line.data || []).filter((p) => {
                            if (!p || p.time === undefined) return false;
                            if (p.value === undefined) return true; // preserve whitespace gap
                            return Number.isFinite(p.value);
                        });
                        const dataMap = new Map();
                        cleanData.forEach((p) => {
                            if (Number.isFinite(p.value)) {
                                dataMap.set(p.time, p.value);
                            }
                        });

                        let existing = activeLineSeries.get(seriesKey);
                        if (!existing) {
                            const series = state.chart.addLineSeries({
                                color: line.color || '#2563eb',
                                lineWidth: line.lineWidth || 2,
                                lineStyle: line.lineStyle || 0,
                                priceLineVisible: false,
                                lastValueVisible: line.lastValueVisible !== false,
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
                            existing.series.applyOptions({
                                lastValueVisible: line.lastValueVisible !== false,
                            });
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

        // Render or hide synchronized RSI sub-pane
        if (rsiPayload && elRsiPane) {
            elRsiPane.classList.remove('hidden');
            ensureRsiChart();
            state.rsiLabel = rsiPayload.label || 'RSI';
            state.rsiDataMap.clear();
            const cleanRsi = (rsiPayload.data || []).filter((p) => {
                if (!p || p.time === undefined) return false;
                if (p.value === undefined) return true;
                return Number.isFinite(p.value);
            });
            cleanRsi.forEach((p) => {
                if (Number.isFinite(p.value)) {
                    state.rsiDataMap.set(p.time, p.value);
                }
            });
            if (state.rsiSeries) {
                state.rsiSeries.setData(cleanRsi);
            }
            if (state.chart && state.rsiChart) {
                const mainRange = state.chart.timeScale().getVisibleLogicalRange();
                if (mainRange) {
                    state.syncingRange = true;
                    try {
                        state.rsiChart.timeScale().setVisibleLogicalRange(mainRange);
                    } catch (e) {}
                    state.syncingRange = false;
                }
            }
            updateRsiLegend(state.lastHoverTime);
        } else if (elRsiPane) {
            state.rsiDataMap.clear();
            if (state.rsiSeries) {
                try {
                    state.rsiSeries.setData([]);
                } catch (e) {}
            }
            elRsiPane.classList.add('hidden');
        }

        renderSignalBar(signalStatus);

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

    // ── Shared Indicator Math Helpers ───────────────────────────────────────
    function calcSupertrend(candles, period, multiplier) {
        const n = candles.length;
        const dirs = new Array(n).fill(null);
        const values = new Array(n).fill(null);
        if (n < period + 1) return { dirs, values };

        const tr = new Array(n);
        for (let i = 0; i < n; i++) {
            const c = candles[i];
            if (i === 0) {
                tr[i] = c.high - c.low;
            } else {
                const prevClose = candles[i - 1].close;
                tr[i] = Math.max(
                    c.high - c.low,
                    Math.abs(c.high - prevClose),
                    Math.abs(c.low - prevClose)
                );
            }
        }

        const atr = new Array(n).fill(null);
        let sumTr = 0;
        for (let i = 0; i < period; i++) sumTr += tr[i];
        atr[period - 1] = sumTr / period;
        for (let i = period; i < n; i++) {
            atr[i] = (atr[i - 1] * (period - 1) + tr[i]) / period;
        }

        let prevFinalUpper = null;
        let prevFinalLower = null;
        let prevDir = null;

        for (let i = period - 1; i < n; i++) {
            const c = candles[i];
            const hl2 = (c.high + c.low) / 2;
            const basicUpper = hl2 + multiplier * atr[i];
            const basicLower = hl2 - multiplier * atr[i];

            let finalUpper;
            let finalLower;
            if (prevFinalUpper === null) {
                finalUpper = basicUpper;
                finalLower = basicLower;
            } else {
                const prevClose = candles[i - 1].close;
                finalUpper =
                    basicUpper < prevFinalUpper || prevClose > prevFinalUpper
                        ? basicUpper
                        : prevFinalUpper;
                finalLower =
                    basicLower > prevFinalLower || prevClose < prevFinalLower
                        ? basicLower
                        : prevFinalLower;
            }

            let dir;
            if (prevDir === null) {
                dir = c.close >= finalUpper ? 1 : -1;
            } else if (prevDir === -1 && c.close > prevFinalUpper) {
                dir = 1;
            } else if (prevDir === 1 && c.close < prevFinalLower) {
                dir = -1;
            } else {
                dir = prevDir;
            }

            dirs[i] = dir;
            values[i] = dir === 1 ? finalLower : finalUpper;

            prevFinalUpper = finalUpper;
            prevFinalLower = finalLower;
            prevDir = dir;
        }

        return { dirs, values };
    }

    function calcVwapArray(candles) {
        const out = new Array(candles.length).fill(null);
        let currentDay = null;
        let cumPV = 0;
        let cumVol = 0;

        for (let i = 0; i < candles.length; i++) {
            const c = candles[i];
            const dayKey = Math.floor(c.time / 86400);
            if (dayKey !== currentDay) {
                currentDay = dayKey;
                cumPV = 0;
                cumVol = 0;
            }
            const hlc3 = (c.high + c.low + c.close) / 3;
            const vol = Math.max(0, Number(c.volume) || 0);
            if (vol > 0) {
                cumPV += hlc3 * vol;
                cumVol += vol;
            }
            out[i] = cumVol > 0 ? cumPV / cumVol : hlc3;
        }
        return out;
    }

    function calcEmaArray(candles, period) {
        const p = Math.max(1, Math.round(period));
        const n = candles.length;
        const out = new Array(n).fill(null);
        if (n < p) return out;
        const k = 2 / (p + 1);
        let sum = 0;
        for (let i = 0; i < p; i++) sum += candles[i].close;
        let ema = sum / p;
        out[p - 1] = ema;
        for (let i = p; i < n; i++) {
            ema = candles[i].close * k + ema * (1 - k);
            out[i] = ema;
        }
        return out;
    }

    function calcRsiArray(candles, length) {
        const len = Math.max(2, Math.round(length));
        const n = candles.length;
        const out = new Array(n).fill(null);
        if (n <= len) return out;

        let gainSum = 0;
        let lossSum = 0;
        for (let i = 1; i <= len; i++) {
            const diff = candles[i].close - candles[i - 1].close;
            if (diff > 0) gainSum += diff;
            else lossSum += -diff;
        }
        let avgGain = gainSum / len;
        let avgLoss = lossSum / len;
        const calcRsi = (g, l) => (l === 0 ? (g === 0 ? 50 : 100) : 100 - 100 / (1 + g / l));
        out[len] = calcRsi(avgGain, avgLoss);

        for (let i = len + 1; i < n; i++) {
            const diff = candles[i].close - candles[i - 1].close;
            const gain = diff > 0 ? diff : 0;
            const loss = diff < 0 ? -diff : 0;
            avgGain = (avgGain * (len - 1) + gain) / len;
            avgLoss = (avgLoss * (len - 1) + loss) / len;
            out[i] = calcRsi(avgGain, avgLoss);
        }
        return out;
    }

    // ── Built-in Indicator: Supertrend (Wilder ATR, TradingView-compatible) ─
    const supertrendParams = [
        { key: 'period', label: 'P', title: 'ATR Period', value: 10, min: 1, max: 100, step: 1 },
        { key: 'multiplier', label: 'M', title: 'ATR Multiplier', value: 3, min: 0.5, max: 10, step: 0.5 },
    ];

    window.IndexViewIndicators.register({
        id: 'supertrend',
        name: 'Supertrend',
        enabledByDefault: true,
        params: supertrendParams,
        compute(candles) {
            const period = Math.max(1, Math.round(supertrendParams[0].value));
            const multiplier = Math.max(0.1, Number(supertrendParams[1].value));
            const { dirs, values } = calcSupertrend(candles, period, multiplier);

            const upData = [];
            const downData = [];
            const markers = [];
            let lastDir = null;

            for (let i = 0; i < candles.length; i++) {
                const dir = dirs[i];
                const val = values[i];
                if (dir === null || val === null) continue;
                const c = candles[i];

                if (dir === 1) {
                    upData.push({ time: c.time, value: Number(val.toFixed(2)) });
                    downData.push({ time: c.time });
                    if (lastDir === -1) {
                        markers.push({
                            time: c.time,
                            position: 'belowBar',
                            color: '#16a34a',
                            shape: 'arrowUp',
                            text: 'ST UP',
                        });
                    }
                } else {
                    downData.push({ time: c.time, value: Number(val.toFixed(2)) });
                    upData.push({ time: c.time });
                    if (lastDir === 1) {
                        markers.push({
                            time: c.time,
                            position: 'aboveBar',
                            color: '#ef4444',
                            shape: 'arrowDown',
                            text: 'ST DN',
                        });
                    }
                }
                lastDir = dir;
            }

            const tag = `ST(${period},${multiplier})`;
            return {
                lines: [
                    {
                        key: 'up',
                        label: `${tag} ▲`,
                        color: '#16a34a',
                        lineWidth: 2,
                        lastValueVisible: lastDir === 1,
                        data: upData,
                    },
                    {
                        key: 'down',
                        label: `${tag} ▼`,
                        color: '#ef4444',
                        lineWidth: 2,
                        lastValueVisible: lastDir === -1,
                        data: downData,
                    },
                ],
                markers,
            };
        },
    });

    // ── Built-in Indicator: Session-Anchored Intraday VWAP (hlc3) ───────────
    window.IndexViewIndicators.register({
        id: 'vwap',
        name: 'VWAP',
        enabledByDefault: true,
        compute(candles) {
            if (!candles.length) return { lines: [] };
            const vwapArr = calcVwapArray(candles);
            const vwapData = candles.map((c, i) => ({
                time: c.time,
                value: Number(vwapArr[i].toFixed(2)),
            }));

            return {
                lines: [
                    {
                        key: 'vwap',
                        label: 'VWAP',
                        color: '#2563eb',
                        lineWidth: 2,
                        lastValueVisible: true,
                        data: vwapData,
                    },
                ],
            };
        },
    });

    // ── Built-in Indicator: Dual EMA (Fast 9 & Slow 200) ────────────────────
    const emaParams = [
        { key: 'fast', label: 'F', title: 'Fast EMA Period', value: 9, min: 1, max: 500, step: 1 },
        { key: 'slow', label: 'S', title: 'Slow EMA Period', value: 200, min: 1, max: 500, step: 1 },
    ];

    window.IndexViewIndicators.register({
        id: 'ema',
        name: 'EMA',
        enabledByDefault: true,
        params: emaParams,
        compute(candles) {
            const fastP = Math.max(1, Math.round(emaParams[0].value));
            const slowP = Math.max(1, Math.round(emaParams[1].value));
            const fastArr = calcEmaArray(candles, fastP);
            const slowArr = calcEmaArray(candles, slowP);

            const toLine = (arr) =>
                candles
                    .map((c, i) => (arr[i] !== null ? { time: c.time, value: Number(arr[i].toFixed(2)) } : null))
                    .filter(Boolean);

            return {
                lines: [
                    {
                        key: 'fast',
                        label: `EMA(${fastP})`,
                        color: '#f59e0b',
                        lineWidth: 2,
                        lastValueVisible: true,
                        data: toLine(fastArr),
                    },
                    {
                        key: 'slow',
                        label: `EMA(${slowP})`,
                        color: '#9333ea',
                        lineWidth: 2,
                        lastValueVisible: true,
                        data: toLine(slowArr),
                    },
                ],
            };
        },
    });

    // ── Built-in Indicator: RSI (Wilder RMA, Synchronized Sub-Pane) ─────────
    const rsiParams = [
        { key: 'length', label: 'L', title: 'RSI Length', value: 14, min: 2, max: 100, step: 1 },
    ];

    window.IndexViewIndicators.register({
        id: 'rsi',
        name: 'RSI',
        enabledByDefault: true,
        params: rsiParams,
        compute(candles) {
            const len = Math.max(2, Math.round(rsiParams[0].value));
            const rsiArr = calcRsiArray(candles, len);
            const data = candles.map((c, i) =>
                rsiArr[i] !== null
                    ? { time: c.time, value: Number(rsiArr[i].toFixed(2)) }
                    : { time: c.time }
            );
            return {
                rsi: {
                    label: `RSI(${len})`,
                    data,
                },
            };
        },
    });

    // ── Custom Strategy Indicator: 4-Condition BUY Signal ───────────────────
    // Rules:
    //   1. Supertrend (10, 3) is Bullish (UP)
    //   2. Close > VWAP (hlc3)
    //   3. Close > EMA 200
    //   4. RSI (14) > 60
    window.IndexViewIndicators.register({
        id: 'custom_buy_signal',
        name: '★ Buy Signal',
        enabledByDefault: true,
        compute(candles) {
            const n = candles.length;
            if (!n) return { markers: [], signalStatus: null };

            const st = calcSupertrend(candles, 10, 3);
            const vwap = calcVwapArray(candles);
            const ema200 = calcEmaArray(candles, 200);
            const rsi14 = calcRsiArray(candles, 14);

            const markers = [];
            let prevAllTrue = false;

            for (let i = 0; i < n; i++) {
                const c = candles[i];
                const stOk = st.dirs[i] === 1;
                const vwapOk = vwap[i] !== null && c.close > vwap[i];
                const ema200Ok = ema200[i] !== null && c.close > ema200[i];
                const rsiOk = rsi14[i] !== null && rsi14[i] > 60;

                const allTrue = stOk && vwapOk && ema200Ok && rsiOk;
                if (allTrue && !prevAllTrue) {
                    markers.push({
                        time: c.time,
                        position: 'belowBar',
                        color: '#059669',
                        shape: 'arrowUp',
                        text: '★ BUY',
                    });
                }
                prevAllTrue = allTrue;
            }

            // Latest candle live status for checklist bar
            const lastIdx = n - 1;
            const lastClose = candles[lastIdx].close;
            const stPass = st.dirs[lastIdx] === null ? null : st.dirs[lastIdx] === 1;
            const vwapPass = vwap[lastIdx] === null ? null : lastClose > vwap[lastIdx];
            const ema200Pass = ema200[lastIdx] === null ? null : lastClose > ema200[lastIdx];
            const rsiPass = rsi14[lastIdx] === null ? null : rsi14[lastIdx] > 60;

            const passedCount = [stPass, vwapPass, ema200Pass, rsiPass].filter((v) => v === true).length;

            return {
                markers,
                signalStatus: {
                    stPass,
                    stText: st.dirs[lastIdx] === 1 ? 'UP' : st.dirs[lastIdx] === -1 ? 'DOWN' : 'N/A',
                    vwapPass,
                    vwapText: vwap[lastIdx] !== null ? vwap[lastIdx].toFixed(2) : 'N/A',
                    ema200Pass,
                    ema200Text: ema200[lastIdx] !== null ? ema200[lastIdx].toFixed(2) : `Need 200 bars (${n})`,
                    rsiPass,
                    rsiText: rsi14[lastIdx] !== null ? rsi14[lastIdx].toFixed(1) : 'N/A',
                    passedCount,
                    isBuy: passedCount === 4,
                },
            };
        },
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
