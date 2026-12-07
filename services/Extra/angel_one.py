import os
import pyotp
import asyncio
import aiohttp
import re
import time
from datetime import datetime, timedelta
from SmartApi import SmartConnect
from SmartApi.smartWebSocketV2 import SmartWebSocketV2
from dotenv import load_dotenv
import pytz

load_dotenv()

IST = pytz.timezone("Asia/Kolkata")

EXCHANGE_TYPE_MAP = {
    "NSE": 1,
    "NFO": 2,
    "BSE": 3,
    "BFO": 4,
    "MCX": 5,
}

INDEX_CONFIG = {
    "NIFTY": {
        "name": "NIFTY",
        "label": "NIFTY 50",
        "token": "26000",
        "exch": "NSE",
        "tradingsymbol": "Nifty 50",
        "step": 50,
        "yf_symbol": "^NSEI",
    },
    "BANKNIFTY": {
        "name": "BANKNIFTY",
        "label": "BANK NIFTY",
        "token": "26009",
        "exch": "NSE",
        "tradingsymbol": "Nifty Bank",
        "step": 100,
        "yf_symbol": "^NSEBANK",
    },
    "FINNIFTY": {
        "name": "FINNIFTY",
        "label": "FIN NIFTY",
        "token": "26037",
        "exch": "NSE",
        "tradingsymbol": "Nifty Fin Service",
        "step": 50,
        "yf_symbol": "NIFTY_FIN_SERVICE.NS",
    },
}

INTERVAL_MAP = {
    "1m": ("ONE_MINUTE", 60, 5),
    "3m": ("THREE_MINUTE", 180, 10),
    "5m": ("FIVE_MINUTE", 300, 15),
    "15m": ("FIFTEEN_MINUTE", 900, 30),
    "1d": ("ONE_DAY", 86400, 365),
}


def _parse_expiry_date(expiry_str: str):
    if not expiry_str:
        return None
    for fmt in ("%d%b%Y", "%d-%b-%Y", "%Y-%m-%d"):
        try:
            return datetime.strptime(expiry_str.strip().upper(), fmt).date()
        except ValueError:
            continue
    return None


class AngelOneService:
    def __init__(self):
        self.api_key = os.getenv("ANGEL_API_KEY")
        self.client_id = os.getenv("ANGEL_CLIENT_ID")
        self.password = os.getenv("ANGEL_PASSWORD")
        self.totp_key = os.getenv("ANGEL_TOTP_KEY")

        self.smart_api = SmartConnect(api_key=self.api_key) if self.api_key else None
        self.sws = None
        self.is_connected = False
        self.main_loop = None
        self.data_queue = asyncio.Queue()
        self.active_subscriptions = set()  # Set of (exchange, token)
        self.token_map = {}
        self.nfo_options = []
        self.nfo_by_token = {}
        self.subscribers = {}  # token (str) -> set of asyncio.Queue
        self.session_date = None
        self.tokens_loaded_date = None

    def is_configured(self) -> bool:
        return all([self.api_key, self.client_id, self.password, self.totp_key])

    async def load_tokens(self):
        self.main_loop = asyncio.get_running_loop()
        url = "https://margincalculator.angelbroking.com/OpenAPI_File/files/OpenAPIScripMaster.json"
        try:
            timeout = aiohttp.ClientTimeout(total=60)
            async with aiohttp.ClientSession(timeout=timeout) as session:
                async with session.get(url) as resp:
                    data = await resp.json()
                    nfo_list = []
                    nfo_by_tok = {}

                    for item in data:
                        exch = item.get("exch_seg")
                        symbol_str = item.get("symbol", "")
                        name_str = item.get("name", "")
                        token_val = str(item.get("token", ""))

                        if exch == "NSE" and symbol_str.endswith("-EQ"):
                            clean_name = symbol_str.replace("-EQ", "")
                            self.token_map[clean_name] = {
                                "token": token_val,
                                "exch": "NSE",
                                "tradingsymbol": symbol_str,
                            }

                        elif exch == "BSE":
                            entry = {
                                "token": token_val,
                                "exch": "BSE",
                                "tradingsymbol": symbol_str,
                            }
                            if symbol_str:
                                self.token_map[symbol_str.upper()] = entry
                            if name_str:
                                self.token_map[name_str.upper()] = entry
                            if token_val:
                                self.token_map[token_val] = entry

                        elif exch == "NFO" and item.get("instrumenttype") in ("OPTIDX", "OPTSTK"):
                            try:
                                strike = float(item.get("strike", 0)) / 100.0
                                opt_type = (
                                    "CE"
                                    if symbol_str.endswith("CE")
                                    else ("PE" if symbol_str.endswith("PE") else "")
                                )
                                if not opt_type:
                                    continue
                                opt_entry = {
                                    "name": name_str.upper(),
                                    "symbol": symbol_str,
                                    "token": token_val,
                                    "strike": strike,
                                    "type": opt_type,
                                    "expiry": item.get("expiry", ""),
                                    "lotsize": int(item.get("lotsize", 0) or 0),
                                }
                                nfo_list.append(opt_entry)
                                nfo_by_tok[token_val] = opt_entry
                            except Exception:
                                pass

                    self.nfo_options = nfo_list
                    self.nfo_by_token = nfo_by_tok

                    # Hardcode primary indices since they lack -EQ suffix in master
                    for idx_key, cfg in INDEX_CONFIG.items():
                        self.token_map[idx_key] = {
                            "token": cfg["token"],
                            "exch": cfg["exch"],
                            "tradingsymbol": cfg["tradingsymbol"],
                        }

                    print(
                        f"[AngelOne] Loaded {len(self.token_map)} equity/BSE symbols "
                        f"and {len(self.nfo_options)} NFO options."
                    )
                    self.tokens_loaded_date = datetime.now(IST).date()

        except Exception as e:
            print(f"[AngelOne] Error loading tokens: {e}")

    def _ensure_session(self, force_refresh: bool = False) -> bool:
        if not self.is_configured():
            return False
        if self.smart_api is None:
            self.smart_api = SmartConnect(api_key=self.api_key)
        today_ist = datetime.now(IST).date()
        needs_login = (
            force_refresh
            or not getattr(self, "auth_token", None)
            or self.session_date != today_ist
        )
        if needs_login:
            if self.sws and self.is_connected:
                try:
                    self.sws.close_connection()
                except Exception:
                    pass
                self.is_connected = False
            return self.generate_session()
        return True

    @staticmethod
    def _is_token_expired_response(res) -> bool:
        if not isinstance(res, dict) or res.get("status"):
            return False
        err_code = str(res.get("errorcode", "")).upper()
        msg = str(res.get("message", "")).lower()
        return err_code in ("AG8001", "AG8002", "AB1010") or "invalid token" in msg or "token expired" in msg

    async def get_ltp(self, symbol_or_code):
        """Fetch LTP using Angel One REST API."""
        def _fetch():
            if not self._ensure_session():
                return None

            target = str(symbol_or_code).upper()

            def normalize(s):
                return re.sub(r"[^A-Z0-9]", "", str(s).upper())

            norm_target = normalize(symbol_or_code)
            entry = self.token_map.get(target) or self.token_map.get(norm_target)

            if not entry:
                for k, v in self.token_map.items():
                    if norm_target in normalize(k):
                        entry = v
                        break

            if not entry:
                return None

            try:
                exchange_tokens = {entry["exch"]: [str(entry["token"])]}
                res = self.smart_api.getMarketData("LTP", exchange_tokens)

                if res and res.get("status") and res.get("data"):
                    fetched = res["data"].get("fetched", [])
                    if fetched:
                        return float(fetched[0].get("ltp", 0))
            except Exception as e:
                print(f"[AngelOne] get_ltp error: {e}")
            return None

        return await asyncio.to_thread(_fetch)

    async def get_batch_ltp(self, exchange: str, tokens: list) -> dict:
        """Fetch LTP for multiple tokens in a single Angel One REST call."""
        if not tokens or not self.is_configured():
            return {}

        def _fetch():
            if not self._ensure_session():
                return {}
            try:
                exchange_tokens = {exchange: [str(t) for t in tokens]}
                res = self.smart_api.getMarketData("LTP", exchange_tokens)
                if self._is_token_expired_response(res) and self._ensure_session(force_refresh=True):
                    res = self.smart_api.getMarketData("LTP", exchange_tokens)
                out = {}
                if res and res.get("status") and res.get("data"):
                    for row in res["data"].get("fetched", []):
                        tok = str(row.get("symbolToken", ""))
                        if tok:
                            out[tok] = float(row.get("ltp", 0))
                return out
            except Exception as e:
                print(f"[AngelOne] get_batch_ltp error: {e}")
                return {}

        return await asyncio.to_thread(_fetch)

    async def _get_index_spot_fallback(self, index_name: str):
        """Fallback spot price via yfinance when Angel One credentials are unavailable."""
        cfg = INDEX_CONFIG.get(index_name)
        if not cfg:
            return None

        def _fetch_yf():
            try:
                import yfinance as yf

                hist = yf.Ticker(cfg["yf_symbol"]).history(period="5d")
                if not hist.empty:
                    return round(float(hist["Close"].iloc[-1]), 2)
            except Exception as e:
                print(f"[IndexView] yfinance fallback error for {index_name}: {e}")
            return None

        return await asyncio.to_thread(_fetch_yf)

    async def get_index_options_chain(self, index_name: str = "NIFTY", count_each: int = 5) -> dict:
        """
        Return the nearest-expiry 5 Call (CE) + 5 Put (PE) strikes around ATM
        for NIFTY, BANKNIFTY, or FINNIFTY.
        """
        idx = index_name.upper().strip()
        if idx not in INDEX_CONFIG:
            idx = "NIFTY"
        cfg = INDEX_CONFIG[idx]

        # Refresh ScripMaster once per IST trading day so weekly expiries stay current
        today_ist = datetime.now(IST).date()
        if self.tokens_loaded_date != today_ist:
            await self.load_tokens()

        # 1. Spot price (Angel One primary, yfinance fallback)
        spot = await self.get_ltp(idx)
        spot_source = "angel_one"
        if not spot:
            spot = await self._get_index_spot_fallback(idx)
            spot_source = "yfinance" if spot else "none"

        # 2. Filter NFO options for this index
        idx_opts = [o for o in self.nfo_options if o["name"] == idx]
        if not idx_opts:
            return {
                "status": "loading",
                "message": "Option chain master is still loading. Please try again in a few seconds.",
                "index": idx,
                "label": cfg["label"],
                "spot": spot,
                "spot_source": spot_source,
                "atm": None,
                "expiry": None,
                "angel_configured": self.is_configured(),
                "angel_connected": self.is_connected,
                "calls": [],
                "puts": [],
            }

        # 3. Pick nearest upcoming expiry (>= today in IST)
        today_ist = datetime.now(IST).date()
        expiry_map = {}
        for o in idx_opts:
            exp_dt = _parse_expiry_date(o.get("expiry", ""))
            if exp_dt and exp_dt >= today_ist:
                expiry_map.setdefault(exp_dt, []).append(o)

        if not expiry_map:
            # Fallback to latest available expiry if all are past
            for o in idx_opts:
                exp_dt = _parse_expiry_date(o.get("expiry", ""))
                if exp_dt:
                    expiry_map.setdefault(exp_dt, []).append(o)

        nearest_exp_dt = min(expiry_map.keys())
        nearest_opts = expiry_map[nearest_exp_dt]
        expiry_label = nearest_exp_dt.strftime("%d %b %Y")

        # 4. Collect unique strikes that have CE/PE
        calls_by_strike = {o["strike"]: o for o in nearest_opts if o["type"] == "CE"}
        puts_by_strike = {o["strike"]: o for o in nearest_opts if o["type"] == "PE"}
        common_strikes = sorted(set(calls_by_strike.keys()) & set(puts_by_strike.keys()))
        if not common_strikes:
            common_strikes = sorted(set(calls_by_strike.keys()) | set(puts_by_strike.keys()))

        # 5. Determine ATM strike and 5-strike window centered on ATM
        if spot and common_strikes:
            atm_idx = min(range(len(common_strikes)), key=lambda i: abs(common_strikes[i] - spot))
        else:
            atm_idx = len(common_strikes) // 2

        atm_strike = common_strikes[atm_idx] if common_strikes else None

        half = count_each // 2
        start = max(0, atm_idx - half)
        end = start + count_each
        if end > len(common_strikes):
            end = len(common_strikes)
            start = max(0, end - count_each)

        selected_strikes = common_strikes[start:end]

        selected_calls = [calls_by_strike[s] for s in selected_strikes if s in calls_by_strike]
        selected_puts = [puts_by_strike[s] for s in selected_strikes if s in puts_by_strike]

        # 6. Fetch batch LTPs for all selected CE + PE tokens in one REST call
        tokens = [o["token"] for o in selected_calls] + [o["token"] for o in selected_puts]
        ltp_map = await self.get_batch_ltp("NFO", tokens)

        def _format_opt(o):
            strike_num = int(o["strike"]) if float(o["strike"]).is_integer() else o["strike"]
            return {
                "symbol": o["symbol"],
                "token": str(o["token"]),
                "exchange": "NFO",
                "strike": strike_num,
                "type": o["type"],
                "expiry": expiry_label,
                "lotsize": o["lotsize"],
                "ltp": ltp_map.get(str(o["token"])),
                "is_atm": o["strike"] == atm_strike,
            }

        return {
            "status": "success",
            "index": idx,
            "label": cfg["label"],
            "spot": round(spot, 2) if spot else None,
            "spot_source": spot_source,
            "atm": int(atm_strike) if (atm_strike and float(atm_strike).is_integer()) else atm_strike,
            "expiry": expiry_label,
            "angel_configured": self.is_configured(),
            "angel_connected": self.is_connected,
            "calls": [_format_opt(o) for o in selected_calls],
            "puts": [_format_opt(o) for o in selected_puts],
        }

    async def get_option_candles(
        self,
        token: str,
        exchange: str = "NFO",
        interval: str = "5m",
        days: int = None,
    ) -> dict:
        """Fetch OHLCV candles from Angel One formatted for Lightweight Charts (IST display time)."""
        if not self.is_configured():
            return {
                "status": "error",
                "code": "ANGEL_NOT_CONFIGURED",
                "message": "Angel One API credentials (ANGEL_API_KEY, ANGEL_CLIENT_ID, ANGEL_PASSWORD, ANGEL_TOTP_KEY) are not configured.",
                "candles": [],
            }

        angel_interval, bucket_sec, default_days = INTERVAL_MAP.get(interval, INTERVAL_MAP["5m"])
        lookback_days = days if days is not None else default_days

        def _fetch():
            if not self._ensure_session():
                return {
                    "status": "error",
                    "code": "ANGEL_AUTH_FAILED",
                    "message": "Angel One authentication failed. Check credentials and TOTP key.",
                    "candles": [],
                }

            try:
                now_ist = datetime.now(IST).replace(tzinfo=None)
                past_ist = now_ist - timedelta(days=lookback_days)
                historic_param = {
                    "exchange": exchange.upper(),
                    "symboltoken": str(token),
                    "interval": angel_interval,
                    "fromdate": past_ist.strftime("%Y-%m-%d %H:%M"),
                    "todate": now_ist.strftime("%Y-%m-%d %H:%M"),
                }
                res = self.smart_api.getCandleData(historic_param)
                if self._is_token_expired_response(res) and self._ensure_session(force_refresh=True):
                    res = self.smart_api.getCandleData(historic_param)
                if not res or not res.get("status"):
                    return {
                        "status": "error",
                        "code": "ANGEL_CANDLE_ERROR",
                        "message": (res or {}).get("message", "Could not fetch candle data from Angel One."),
                        "candles": [],
                    }

                raw_rows = res.get("data") or []
                candles = []
                # Shift +19800s (IST offset) so Lightweight Charts UTC axis displays IST market hours (09:15-15:30)
                IST_OFFSET = 19800
                seen_times = set()

                for row in raw_rows:
                    # row = [timestamp_iso, open, high, low, close, volume]
                    ts_str = row[0]
                    dt = datetime.fromisoformat(ts_str)
                    unix_ts = int(dt.timestamp()) + IST_OFFSET
                    if unix_ts in seen_times:
                        continue
                    seen_times.add(unix_ts)
                    candles.append({
                        "time": unix_ts,
                        "open": float(row[1]),
                        "high": float(row[2]),
                        "low": float(row[3]),
                        "close": float(row[4]),
                        "volume": int(row[5] or 0),
                    })

                candles.sort(key=lambda c: c["time"])

                return {
                    "status": "success",
                    "token": str(token),
                    "exchange": exchange.upper(),
                    "interval": interval,
                    "bucket_seconds": bucket_sec,
                    "ist_offset": IST_OFFSET,
                    "candles": candles,
                }
            except Exception as e:
                print(f"[AngelOne] get_option_candles error: {e}")
                return {
                    "status": "error",
                    "code": "EXCEPTION",
                    "message": str(e),
                    "candles": [],
                }

        return await asyncio.to_thread(_fetch)

    async def get_historical_data(self, symbol_or_code, interval="ONE_DAY", days=60, from_date=None, to_date=None):
        """Fetch Historical Candle Data from Angel One as a DataFrame."""
        def _fetch():
            if not self._ensure_session():
                return None

            target = str(symbol_or_code).upper()

            def normalize(s):
                return re.sub(r"[^A-Z0-9]", "", str(s).upper())

            norm_target = normalize(symbol_or_code)
            entry = self.token_map.get(target) or self.token_map.get(norm_target)

            if not entry:
                for k, v in self.token_map.items():
                    if norm_target in normalize(k):
                        entry = v
                        break

            if not entry:
                for opt in self.nfo_options:
                    if normalize(opt["symbol"]) == norm_target or opt["symbol"].upper() == target:
                        entry = {"token": opt["token"], "exch": "NFO"}
                        break

            if not entry:
                return None

            try:
                if from_date and to_date:
                    from_str = from_date
                    to_str = to_date
                else:
                    now = datetime.now(IST).replace(tzinfo=None)
                    past = now - timedelta(days=days)
                    from_str = past.strftime("%Y-%m-%d %H:%M")
                    to_str = now.strftime("%Y-%m-%d %H:%M")

                historic_param = {
                    "exchange": entry["exch"],
                    "symboltoken": str(entry["token"]),
                    "interval": interval,
                    "fromdate": from_str,
                    "todate": to_str,
                }

                res = self.smart_api.getCandleData(historic_param)
                if res and res.get("status") and res.get("data"):
                    import pandas as pd

                    df = pd.DataFrame(res["data"], columns=["Date", "Open", "High", "Low", "Close", "Volume"])
                    df["Date"] = pd.to_datetime(df["Date"])
                    return df
            except Exception as e:
                print(f"[AngelOne] get_historical_data error: {e}")
            return None

        return await asyncio.to_thread(_fetch)

    def generate_session(self):
        """Authenticates and starts a session with Angel One."""
        if not self.is_configured():
            print("[AngelOne] Credentials not set in environment. Skipping session login.")
            return False
        try:
            if self.smart_api is None:
                self.smart_api = SmartConnect(api_key=self.api_key)
            totp = pyotp.TOTP(self.totp_key).now()
            data = self.smart_api.generateSession(self.client_id, self.password, totp)

            if data and data.get("status"):
                print(f"[AngelOne] Session generated for {self.client_id}")
                self.auth_token = data["data"]["jwtToken"]
                self.feed_token = self.smart_api.getfeedToken()
                self.session_date = datetime.now(IST).date()
                return True
            else:
                print(f"[AngelOne] Session failed: {(data or {}).get('message')}")
                return False
        except Exception as e:
            print(f"[AngelOne] Auth Error: {e}")
            return False

    def _dispatch_tick(self, tick: dict):
        """Thread-safe dispatch of a single parsed SmartWebSocketV2 tick dict."""
        if not isinstance(tick, dict):
            return
        loop = self.main_loop
        if not loop or loop.is_closed():
            return

        token = str(tick.get("token", ""))
        if token in self.subscribers:
            for q in list(self.subscribers.get(token, [])):
                try:
                    loop.call_soon_threadsafe(q.put_nowait, tick)
                except Exception:
                    pass

    def on_data(self, wsapp, message):
        """SmartWebSocketV2 callback for incoming parsed binary tick dict."""
        if isinstance(message, list):
            for t in message:
                self._dispatch_tick(t)
        elif isinstance(message, dict):
            self._dispatch_tick(message)

    def on_connect(self, wsapp, *args):
        print("[AngelOne Socket] Connected")
        self.is_connected = True

    def on_error(self, wsapp, error):
        print(f"[AngelOne Socket] Error: {error}")

    def on_close(self, wsapp, *args):
        print(f"[AngelOne Socket] Closed: {args}")
        self.is_connected = False

    async def subscribe_queue(self, symbol_token, exchange="NFO"):
        """Creates an async queue and subscribes it to receive live ticks for a token."""
        self.main_loop = asyncio.get_running_loop()
        token_str = str(symbol_token)
        if token_str not in self.subscribers:
            self.subscribers[token_str] = set()

        q = asyncio.Queue(maxsize=200)
        self.subscribers[token_str].add(q)

        if len(self.subscribers[token_str]) == 1 and self.is_configured():
            def _sub():
                try:
                    self.subscribe(token_str, exchange)
                except Exception as e:
                    print(f"[AngelOne] Subscribe failed: {e}")

            await asyncio.to_thread(_sub)

        return q

    async def unsubscribe_queue(self, symbol_token, q, exchange="NFO"):
        """Removes an async queue and unsubscribes from the exchange if no subscribers left."""
        token_str = str(symbol_token)
        if token_str in self.subscribers and q in self.subscribers[token_str]:
            self.subscribers[token_str].discard(q)
            if not self.subscribers[token_str]:
                del self.subscribers[token_str]
                if self.is_configured():
                    def _unsub():
                        try:
                            self.unsubscribe(token_str, exchange)
                        except Exception as e:
                            print(f"[AngelOne] Unsubscribe failed: {e}")

                    await asyncio.to_thread(_unsub)

    def connect_websocket(self):
        """Starts the SmartWebSocketV2 connection in a background thread."""
        if not self._ensure_session():
            return False

        try:
            self.sws = SmartWebSocketV2(
                self.auth_token, self.api_key, self.client_id, self.feed_token
            )
            self.sws.on_data = self.on_data
            self.sws.on_open = self.on_connect
            self.sws.on_error = self.on_error
            self.sws.on_close = self.on_close

            import threading

            threading.Thread(target=self.sws.connect, daemon=True).start()
            return True
        except Exception as e:
            print(f"[AngelOne] connect_websocket error: {e}")
            return False

    def subscribe(self, symbol_token, exchange="NFO"):
        """Subscribe to a specific symbol for live ticks."""
        if not self.is_configured():
            return
        if not self.sws or not self.is_connected:
            if not self.connect_websocket():
                return
            for _ in range(20):
                if self.is_connected:
                    break
                time.sleep(0.2)

        if not self.is_connected:
            print(f"[AngelOne] Socket not connected yet; skipping subscribe for {symbol_token}")
            return

        exch_upper = exchange.upper()
        exch_type = EXCHANGE_TYPE_MAP.get(exch_upper, 2)
        correlation_id = f"sub_{symbol_token}"[:10]
        mode = 3  # SNAP_QUOTE (LTP + Volume + OI + ATP + Prev Close)

        payload = [{
            "exchangeType": exch_type,
            "tokens": [str(symbol_token)],
        }]

        try:
            self.sws.subscribe(correlation_id, mode, payload)
            self.active_subscriptions.add((exch_upper, str(symbol_token)))
            print(f"[AngelOne] Subscribed to {exch_upper}:{symbol_token} (type={exch_type})")
        except Exception as e:
            print(f"[AngelOne] Subscription error: {e}")

    def unsubscribe(self, symbol_token, exchange="NFO"):
        """Unsubscribe from a symbol."""
        if self.sws and self.is_connected:
            exch_upper = exchange.upper()
            exch_type = EXCHANGE_TYPE_MAP.get(exch_upper, 2)
            correlation_id = f"uns_{symbol_token}"[:10]
            mode = 3
            payload = [{
                "exchangeType": exch_type,
                "tokens": [str(symbol_token)],
            }]
            try:
                self.sws.unsubscribe(correlation_id, mode, payload)
                self.active_subscriptions.discard((exch_upper, str(symbol_token)))
            except Exception as e:
                print(f"[AngelOne] Unsubscribe error: {e}")


# Singleton instance
angel_service = AngelOneService()
