from fastapi import FastAPI, WebSocket, WebSocketDisconnect, UploadFile, File, Request, Response, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
import asyncio
import hashlib
import hmac
import json
import os
import re
import shutil
import time
from contextlib import asynccontextmanager
from dotenv import load_dotenv
from datetime import datetime, timedelta

from services.socket_manager  import socket_manager
from services.nse_service     import run_nse_worker
from services.bse_service     import run_bse_worker
from services.settings_store  import get_settings, update_settings, is_telegram_enabled
from services.Extra.angel_one import angel_service
import aiohttp
from pydantic import BaseModel
from typing import List
import pytz
import yfinance as yf

load_dotenv()

BASE_DIR      = os.path.dirname(os.path.abspath(__file__))


@asynccontextmanager
async def lifespan(app: FastAPI):
    # Load Angel One Token Map and Session
    try:
        print("[AngelOne] Loading tokens on boot...")
        await angel_service.load_tokens()
        # Fire session connect in background so boot doesn't hang if credentials are wrong
        asyncio.create_task(asyncio.to_thread(angel_service.connect_websocket))
    except Exception as ae:
        print(f"[AngelOne Boot Warning] {ae}")

    # Start all background services on boot
    tasks = [
        asyncio.create_task(socket_manager.watch_and_broadcast()),
        asyncio.create_task(run_nse_worker()),
        asyncio.create_task(run_bse_worker()),
        asyncio.create_task(keep_alive_task()),
    ]
    print("[UPDATEX] All services started (including Keep-Alive).")
    yield
    # Shutdown — cancel all background tasks
    for t in tasks:
        t.cancel()
    print("[UPDATEX] All services stopped.")

app = FastAPI(
    title="UPDATEX API",
    description="Unified Market Intelligence Backend",
    version="6.0.0",
    lifespan=lifespan
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

async def keep_alive_task():
    """Pings the app itself every 10 mins to prevent Render sleep"""
    url = os.getenv("RENDER_EXTERNAL_URL")
    if not url:
        print("[Keep-Alive] No RENDER_EXTERNAL_URL found in .env. Skipping self-ping.")
        return
    
    print(f"[Keep-Alive] Started. Pinging {url} every 10 mins.")
    async with aiohttp.ClientSession() as session:
        while True:
            await asyncio.sleep(600) # 10 minutes
            try:
                async with session.get(f"{url}/api/ping", timeout=10) as resp:
                    print(f"[Keep-Alive] Ping sent to {url}. Status: {resp.status}")
            except Exception as e:
                print(f"[Keep-Alive Error] {e}")

@app.get("/api/ping")
async def ping():
    return {"status": "pong"}

@app.websocket("/ws")
async def websocket_endpoint(websocket: WebSocket):
    await socket_manager.connect(websocket)
    try:
        while True:
            # Keep connection alive
            await websocket.receive_text()
    except WebSocketDisconnect:
        socket_manager.disconnect(websocket)

@app.get("/api/status")
async def get_status():
    services_dir = os.path.join(os.path.dirname(__file__), "services")
    services = {}
    for name, fname in [("NSE", "nse_service.json"), ("BSE", "bse_service.json")]:
        fpath = os.path.join(services_dir, fname)
        count = 0
        if os.path.exists(fpath):
            try:
                with open(fpath, "r", encoding="utf-8") as f: data = json.load(f)
                count = len(data)
            except: pass
        services[name] = {"count": count}
    return {
        "status": "online",
        "websockets": len(socket_manager.active_connections),
        "telegram_enabled": is_telegram_enabled(),
        "services": services,
    }

@app.get("/api/feed")
async def get_feed():
    services_dir = os.path.join(os.path.dirname(__file__), "services")
    result = []
    
    # Mapping of filename to source tag
    sources = {
        "nse_service.json": "NSE",
        "bse_service.json": "BSE"
    }
    
    for fname, source in sources.items():
        fpath = os.path.join(services_dir, fname)
        if os.path.exists(fpath):
            try:
                with open(fpath, "r", encoding="utf-8") as f:
                    data = json.load(f)
                    if isinstance(data, list):
                        for item in data:
                            item["source"] = source
                        result.extend(data)
                    elif isinstance(data, dict):
                        # Handle cases where data is a single dict or has tables
                        if "Table" in data:
                            for item in data["Table"]:
                                item["source"] = source
                                result.append(item)
                        else:
                            data["source"] = source
                            result.append(data)
            except: pass
    return result

@app.get("/api/scripts")
async def get_scripts():
    if not angel_service.token_map:
        return {"status": "loading", "message": "Scripts are still loading...", "scripts": []}
    
    # Extract unique symbols from the token map
    # Some keys are numeric tokens or lowercase, we want uppercase alphabetic symbols mostly.
    scripts = sorted([k for k in angel_service.token_map.keys() if isinstance(k, str) and not k.isdigit()])
    return {"status": "success", "scripts": scripts}

@app.get("/api/analyze/{symbol}")
async def analyze_script(symbol: str):
    try:
        def fetch_yf():
            # Append .NS to search on NSE via Yahoo Finance
            ticker = yf.Ticker(f"{symbol.upper()}.NS")
            hist_df = ticker.history(period="3y")
            intra_df = ticker.history(period="1d", interval="1m")
            return hist_df, intra_df

        # Run the synchronous yfinance call in a thread
        hist_df, intra_df = await asyncio.to_thread(fetch_yf)
        
        historical_data = []
        ltp = None
        analysis = {}
        
        if not hist_df.empty:
            import pandas as pd
            # Current/last close price is our LTP
            ltp = float(hist_df.iloc[-1]['Close'])
            
            # --- 3-Year Data Analysis ---
            # 52 Week High/Low (approx 252 trading days)
            last_year_df = hist_df.tail(252)
            high_52w = float(last_year_df['High'].max())
            low_52w = float(last_year_df['Low'].min())
            
            # Moving Averages
            sma_50 = float(hist_df['Close'].rolling(window=50).mean().iloc[-1]) if len(hist_df) >= 50 else ltp
            sma_200 = float(hist_df['Close'].rolling(window=200).mean().iloc[-1]) if len(hist_df) >= 200 else ltp
            
            # Trend Analysis
            trend = "Neutral"
            if ltp > sma_200 and sma_50 > sma_200:
                trend = "Bullish 🟢"
            elif ltp < sma_200 and sma_50 < sma_200:
                trend = "Bearish 🔴"
            elif ltp > sma_50:
                trend = "Short-term Bullish ↗️"
            else:
                trend = "Short-term Bearish ↘️"
                
            # Basic Support/Resistance (Fibonacci approximate)
            diff = high_52w - low_52w
            resistance = high_52w - (diff * 0.236)
            support = low_52w + (diff * 0.236)
            
            analysis = {
                "trend": trend,
                "sma_50": round(sma_50, 2),
                "sma_200": round(sma_200, 2),
                "high_52w": round(high_52w, 2),
                "low_52w": round(low_52w, 2),
                "support": round(support, 2),
                "resistance": round(resistance, 2)
            }
            
            # --- Instant Momentum Factors ---
            try:
                # RSI (3-period for hyper-momentum)
                delta = hist_df['Close'].diff()
                gain = (delta.where(delta > 0, 0)).rolling(window=3).mean()
                loss = (-delta.where(delta < 0, 0)).rolling(window=3).mean()
                rs = gain / loss
                rsi = 100 - (100 / (1 + rs))
                analysis["rsi"] = round(float(rsi.iloc[-1]), 2) if not rsi.isna().all() else 50.0
                
                # Volume Spike
                vol_10d_avg = float(hist_df['Volume'].tail(11).head(10).mean())
                current_vol = float(hist_df['Volume'].iloc[-1])
                analysis["vol_spike"] = round(current_vol / vol_10d_avg, 2) if vol_10d_avg > 0 else 1.0
                
                # VWAP Calculation (using 1m intraday data)
                vwap_val = ltp
                if not intra_df.empty:
                    intra_df['Typical_Price'] = (intra_df['High'] + intra_df['Low'] + intra_df['Close']) / 3
                    cum_vol_price = (intra_df['Typical_Price'] * intra_df['Volume']).cumsum()
                    cum_vol = intra_df['Volume'].cumsum()
                    vwap = cum_vol_price / cum_vol
                    vwap_val = float(vwap.iloc[-1])
                analysis["vwap"] = round(vwap_val, 2)
                
                # MACD
                ema_12 = hist_df['Close'].ewm(span=12, adjust=False).mean()
                ema_26 = hist_df['Close'].ewm(span=26, adjust=False).mean()
                macd_line = ema_12 - ema_26
                signal_line = macd_line.ewm(span=9, adjust=False).mean()
                macd_hist = float(macd_line.iloc[-1] - signal_line.iloc[-1])
                if macd_hist > 0 and macd_hist > float(macd_line.iloc[-2] - signal_line.iloc[-2]):
                    analysis["macd_status"] = "Bullish Crossover 🚀"
                elif macd_hist < 0:
                    analysis["macd_status"] = "Bearish 🔻"
                else:
                    analysis["macd_status"] = "Neutral"
                    
                # % Change Today
                prev_close = float(hist_df['Close'].iloc[-2]) if len(hist_df) > 1 else ltp
                analysis["pct_change"] = round(((ltp - prev_close) / prev_close) * 100, 2)
                
                # Distance from High
                today_high = float(hist_df['High'].iloc[-1])
                analysis["dist_from_high"] = round(((today_high - ltp) / ltp) * 100, 2)
            except Exception as e:
                print(f"Momentum calculation error: {e}")
                pass
            # ----------------------------
            
            # For the table, we only want to send the last 30 days
            table_df = hist_df.tail(30).copy()
            
            # Move Date from index to column
            table_df = table_df.reset_index()
            
            # Format date as YYYY-MM-DD
            table_df['Date'] = table_df['Date'].dt.strftime('%Y-%m-%d')
            
            # Extract only the needed columns to avoid JSON errors
            table_df = table_df[['Date', 'Open', 'High', 'Low', 'Close', 'Volume']]
            historical_data = table_df.to_dict(orient='records')
            
        return {
            "status": "success",
            "symbol": symbol.upper(),
            "ltp": ltp,
            "analysis": analysis,
            "historical": historical_data
        }
    except Exception as e:
        return {"status": "error", "message": str(e)}




ADMIN_COOKIE_NAME = "updatex_admin_session"
ADMIN_SESSION_TTL = 60 * 60 * 24 * 7  # 7 days


def _admin_credentials():
    username = os.getenv("ADMIN_USERNAME", "Hiren")
    password = os.getenv("ADMIN_PASSWORD", "1111")
    secret = os.getenv("ADMIN_SESSION_SECRET", f"updatex-admin::{username}::{password}")
    return username, password, secret


def _create_admin_token(username: str, secret: str) -> str:
    exp = int(time.time()) + ADMIN_SESSION_TTL
    payload = f"{username}:{exp}"
    sig = hmac.new(secret.encode("utf-8"), payload.encode("utf-8"), hashlib.sha256).hexdigest()
    return f"{payload}:{sig}"


def _verify_admin_token(token: str) -> bool:
    if not token:
        return False
    expected_user, _, secret = _admin_credentials()
    parts = token.rsplit(":", 2)
    if len(parts) != 3:
        return False
    username, exp_str, sig = parts
    try:
        exp = int(exp_str)
    except ValueError:
        return False
    if time.time() > exp:
        return False
    if not hmac.compare_digest(username, expected_user):
        return False
    payload = f"{username}:{exp_str}"
    expected_sig = hmac.new(secret.encode("utf-8"), payload.encode("utf-8"), hashlib.sha256).hexdigest()
    return hmac.compare_digest(sig, expected_sig)


def _require_admin(request: Request):
    token = request.cookies.get(ADMIN_COOKIE_NAME, "")
    if not _verify_admin_token(token):
        raise HTTPException(status_code=401, detail="Unauthorized")


class AdminLoginRequest(BaseModel):
    username: str
    password: str


class AdminSettingsUpdate(BaseModel):
    telegram_enabled: bool


@app.post("/api/admin/login")
async def admin_login(payload: AdminLoginRequest, request: Request, response: Response):
    expected_user, expected_pass, secret = _admin_credentials()
    user_ok = hmac.compare_digest(payload.username.strip(), expected_user)
    pass_ok = hmac.compare_digest(payload.password, expected_pass)
    if not (user_ok and pass_ok):
        raise HTTPException(status_code=401, detail="Invalid ID or password")

    token = _create_admin_token(expected_user, secret)
    is_https = request.url.scheme == "https" or request.headers.get("x-forwarded-proto") == "https"
    response.set_cookie(
        key=ADMIN_COOKIE_NAME,
        value=token,
        max_age=ADMIN_SESSION_TTL,
        httponly=True,
        samesite="lax",
        secure=is_https,
        path="/",
    )
    return {"status": "success", "username": expected_user}


@app.post("/api/admin/logout")
async def admin_logout(response: Response):
    response.delete_cookie(key=ADMIN_COOKIE_NAME, path="/")
    return {"status": "success"}


@app.get("/api/admin/me")
async def admin_me(request: Request):
    _require_admin(request)
    expected_user, _, _ = _admin_credentials()
    return {"authenticated": True, "username": expected_user}


@app.get("/api/admin/settings")
async def get_admin_settings(request: Request):
    _require_admin(request)
    settings = get_settings()
    bot_configured = bool(os.getenv("TELEGRAM_BOT_TOKEN") and os.getenv("TELEGRAM_CHAT_ID"))
    return {
        **settings,
        "telegram_configured": bot_configured,
    }


@app.post("/api/admin/settings")
async def update_admin_settings(payload: AdminSettingsUpdate, request: Request):
    _require_admin(request)
    updated = update_settings({"telegram_enabled": payload.telegram_enabled})
    bot_configured = bool(os.getenv("TELEGRAM_BOT_TOKEN") and os.getenv("TELEGRAM_CHAT_ID"))
    status_label = "ENABLED" if updated["telegram_enabled"] else "PAUSED"
    print(f"[Admin] Telegram alerts {status_label}.")
    return {
        "status": "success",
        **updated,
        "telegram_configured": bot_configured,
    }


@app.get("/api/indexview/options")
async def get_indexview_options(index: str = "NIFTY"):
    return await angel_service.get_index_options_chain(index_name=index, count_each=5)


@app.get("/api/indexview/candles")
async def get_indexview_candles(
    token: str,
    interval: str = "5m",
    exchange: str = "NFO",
):
    return await angel_service.get_option_candles(
        token=token,
        exchange=exchange,
        interval=interval,
    )


@app.websocket("/ws/indexview/{exchange}/{token}")
async def indexview_websocket(websocket: WebSocket, exchange: str, token: str):
    await websocket.accept()
    exch = exchange.upper()

    if not angel_service.is_configured():
        await websocket.send_json({
            "type": "status",
            "live": False,
            "reason": "angel_not_configured",
        })
        try:
            while True:
                await websocket.receive_text()
        except WebSocketDisconnect:
            return

    q = await angel_service.subscribe_queue(token, exch)
    IST_OFFSET = 19800

    try:
        while True:
            try:
                tick = await asyncio.wait_for(q.get(), timeout=3.0)
                ltp_raw = tick.get("last_traded_price")
                if ltp_raw is None:
                    continue
                ltp = round(float(ltp_raw) / 100.0, 2)
                prev_close_raw = tick.get("closed_price")
                atp_raw = tick.get("average_traded_price")
                exch_ts_ms = tick.get("exchange_timestamp")
                ts_sec = int(exch_ts_ms / 1000) if exch_ts_ms else int(time.time())

                await websocket.send_json({
                    "type": "tick",
                    "token": str(token),
                    "ltp": ltp,
                    "prev_close": round(float(prev_close_raw) / 100.0, 2) if prev_close_raw else None,
                    "atp": round(float(atp_raw) / 100.0, 2) if atp_raw else None,
                    "volume": int(tick.get("volume_trade_for_the_day", 0) or 0),
                    "oi": int(tick.get("open_interest", 0) or 0),
                    "time": ts_sec + IST_OFFSET,
                })
            except asyncio.TimeoutError:
                # Fallback REST LTP poll if socket tick hasn't arrived yet
                if not angel_service.is_connected:
                    ltp_map = await angel_service.get_batch_ltp(exch, [token])
                    ltp = ltp_map.get(str(token))
                    if ltp is not None:
                        await websocket.send_json({
                            "type": "tick",
                            "token": str(token),
                            "ltp": round(float(ltp), 2),
                            "time": int(time.time()) + IST_OFFSET,
                            "source": "poll",
                        })
                else:
                    # Keep WebSocket alive with a lightweight heartbeat
                    await websocket.send_json({"type": "heartbeat"})
    except WebSocketDisconnect:
        pass
    except Exception as e:
        print(f"[IndexView WS Error] {exch}:{token} -> {e}")
    finally:
        await angel_service.unsubscribe_queue(token, q, exch)


@app.get("/admin")
@app.get("/admin/")
async def admin_page():
    return FileResponse(os.path.join(BASE_DIR, "frontend", "admin.html"))


app.mount("/", StaticFiles(directory="frontend", html=True), name="frontend")


if __name__ == "__main__":
    import uvicorn
    # Disable reload because workers write JSON files to the disk
    uvicorn.run("main:app", host="0.0.0.0", port=8000, reload=False)
