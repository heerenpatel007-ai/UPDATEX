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
                    self.token_map["NIFTY"] = {"token": "26000", "exch": "NSE", "tradingsymbol": "Nifty 50"}
                    self.token_map["BANKNIFTY"] = {"token": "26009", "exch": "NSE", "tradingsymbol": "Nifty Bank"}
                    self.token_map["FINNIFTY"] = {"token": "26037", "exch": "NSE", "tradingsymbol": "Nifty Fin Service"}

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
