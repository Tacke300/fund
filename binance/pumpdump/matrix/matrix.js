import express from 'express';
import http from 'http';
import https from 'https';
import crypto from 'crypto';
import axios from 'axios';
import { fileURLToPath } from 'url';
import path from 'path';
import fs from 'fs';
import { API_KEY, SECRET_KEY } from './config.js';
import ccxt from 'ccxt';
import WebSocket from 'ws';

const PORT = 8689;
const MIN_NOTIONAL_FORCE = 5.1;
const MAX_DCA_LEVEL = 999999;

const TREND_INDICATOR_CONFIG = {
    EMA_FAST: 10, EMA_SLOW: 25, EMA_TF: '5m',
    ST_ATR_PERIOD: 10, ST_MULTIPLIER: 3.0, ST_TF_1: '1m', ST_TF_2: '3m',
    BREAKOUT_LOOKBACK: 10, BREAKOUT_TF: '1m', MIN_VOLATILITY_PCT: 2.0
};

const SCAN_CONFIG = { THUONG: ['M1', 'M5'] };
const ANTI_LIQUIDATION_LIMIT = 15;
const MARGIN_PROTECT_LIMIT = 65;
const MARGIN_RECOVER_LIMIT = 75;
const API_MAX_PER_MIN = 2222;
const API_LOW_SOFT_LIMIT = 1850;
const API_NORMAL_SOFT_LIMIT = 2150;

const binanceHttpsAgent = new https.Agent({ keepAlive: true, keepAliveMsecs: 30000, maxSockets: 64, family: 4 });
const globalStartTime = Date.now();

function formatUptime(startTime) {
    const ms = Date.now() - startTime;
    return `${Math.floor(ms / 3600000)}h ${Math.floor((ms % 3600000) / 60000)}m ${Math.floor((ms % 60000) / 1000)}s`;
}

function formatDuration(ms) {
    if (!ms || ms < 0) return '00h 00m 00s';
    const s = Math.floor((ms / 1000) % 60).toString().padStart(2, '0');
    const m = Math.floor((ms / 60000) % 60).toString().padStart(2, '0');
    const h = Math.floor(ms / 3600000).toString().padStart(2, '0');
    return `${h}h ${m}m ${s}s`;
}

function formatUtcPlus7Time(tsMs, includeDate = false) {
    if (!tsMs || isNaN(tsMs) || tsMs <= 0) return '--';
    const d = new Date(Number(tsMs) + 7 * 3600000);
    const t = `${d.getUTCHours().toString().padStart(2, '0')}:${d.getUTCMinutes().toString().padStart(2, '0')}:${d.getUTCSeconds().toString().padStart(2, '0')}`;
    if (!includeDate) return t;
    return `${t} ${d.getUTCDate().toString().padStart(2, '0')}/${(d.getUTCMonth() + 1).toString().padStart(2, '0')}`;
}

function formatCountdown(ms) {
    if (!ms || ms <= 0) return '00:00:00';
    const sec = Math.floor(ms / 1000);
    return `${Math.floor(sec / 3600).toString().padStart(2, '0')}:${Math.floor((sec % 3600) / 60).toString().padStart(2, '0')}:${(sec % 60).toString().padStart(2, '0')}`;
}

function formatPrice(val, defaultPrec = 4) {
    if (val === undefined || val === null || isNaN(val)) return '-';
    const num = parseFloat(val);
    if (num === 0) return '0';
    if (Math.abs(num) >= 1) return num.toFixed(defaultPrec);
    const match = num.toFixed(12).match(/^0\.(0+)/);
    return match ? num.toFixed(match[1].length + 4) : num.toFixed(defaultPrec);
}

function formatCoinName(symbol) {
    return `<span style="color: #f97316; font-weight: bold;">${symbol}</span>`;
}

function formatPnlYellow(val) {
    const num = parseFloat(val || 0);
    return `<span style="color: #facc15; font-weight: bold;">${num >= 0 ? '+' : ''}${num.toFixed(2)}$</span>`;
}

function calcEMA(values, period) {
    if (!values || values.length < period) return [];
    const k = 2 / (period + 1);
    const ema = new Array(values.length).fill(null);
    let sum = 0;
    for (let i = 0; i < period; i++) sum += values[i];
    ema[period - 1] = sum / period;
    for (let i = period; i < values.length; i++) ema[i] = values[i] * k + ema[i - 1] * (1 - k);
    return ema;
}

function calcTR(highs, lows, closes) {
    const tr = [highs[0] - lows[0]];
    for (let i = 1; i < highs.length; i++) {
        tr.push(Math.max(highs[i] - lows[i], Math.abs(highs[i] - closes[i - 1]), Math.abs(lows[i] - closes[i - 1])));
    }
    return tr;
}

function calcATR(highs, lows, closes, period = 14) {
    const tr = calcTR(highs, lows, closes);
    if (tr.length < period) return [];
    const atr = new Array(tr.length).fill(null);
    let sum = 0;
    for (let i = 0; i < period; i++) sum += tr[i];
    atr[period - 1] = sum / period;
    for (let i = period; i < tr.length; i++) atr[i] = ((atr[i - 1] * (period - 1)) + tr[i]) / period;
    return atr;
}

function calcSupertrend(highs, lows, closes, period = 10, multiplier = 3.0) {
    const atr = calcATR(highs, lows, closes, period);
    const len = closes.length;
    const supertrend = new Array(len).fill(null);
    const direction = new Array(len).fill(null);
    const basicUpper = [];
    const basicLower = [];
    for (let i = 0; i < len; i++) {
        if (atr[i] == null || isNaN(atr[i])) {
            basicUpper.push(null);
            basicLower.push(null);
        } else {
            const hl2 = (highs[i] + lows[i]) / 2;
            basicUpper.push(hl2 + multiplier * atr[i]);
            basicLower.push(hl2 - multiplier * atr[i]);
        }
    }
    const finalUpper = new Array(len).fill(0);
    const finalLower = new Array(len).fill(0);
    for (let i = period - 1; i < len; i++) {
        if (i === period - 1) {
            finalUpper[i] = basicUpper[i];
            finalLower[i] = basicLower[i];
            direction[i] = closes[i] > finalUpper[i] ? 1 : -1;
            supertrend[i] = direction[i] === 1 ? finalLower[i] : finalUpper[i];
            continue;
        }
        finalUpper[i] = (basicUpper[i] < finalUpper[i - 1] || closes[i - 1] > finalUpper[i - 1]) ? basicUpper[i] : finalUpper[i - 1];
        finalLower[i] = (basicLower[i] > finalLower[i - 1] || closes[i - 1] < finalLower[i - 1]) ? basicLower[i] : finalLower[i - 1];
        direction[i] = direction[i - 1] === 1 ? (closes[i] < finalLower[i] ? -1 : 1) : (closes[i] > finalUpper[i] ? 1 : -1);
        supertrend[i] = direction[i] === 1 ? finalLower[i] : finalUpper[i];
    }
    return { supertrend, direction };
}

const directPublicApi = axios.create({ baseURL: 'https://fapi.binance.com', timeout: 12000, httpsAgent: binanceHttpsAgent });
const klineCache = new Map();

function getIntervalMs(interval) {
    if (interval === '1m') return 60000;
    if (interval === '3m') return 180000;
    if (interval === '5m') return 300000;
    return 60000;
}

async function fetchClosedKlines(symbol, interval, limit = 50, priority = 'LOW') {
    const cacheKey = `${symbol}_${interval}`;
    const cached = klineCache.get(cacheKey);
    const now = Date.now();
    const bucket = Math.floor(now / getIntervalMs(interval));
    if (cached && cached.bucket === bucket) return cached.data;
    if (cached && (now - cached.time < 25000)) return cached.data;
    if (isRateLimited() || (priority === 'LOW' && (isApiSoftThrottled(API_LOW_SOFT_LIMIT) || isSoftWeightPaused()))) return cached ? cached.data : null;

    for (let attempt = 1; attempt <= 2; attempt++) {
        try {
            const res = await directPublicApi.get(`/fapi/v1/klines?symbol=${symbol}&interval=${interval}&limit=${limit}`, { _apiPriority: priority });
            if (Array.isArray(res.data) && res.data.length > 5) {
                const closedOnly = res.data.slice(0, -1);
                klineCache.set(cacheKey, { data: closedOnly, time: Date.now(), bucket: Math.floor(Date.now() / getIntervalMs(interval)) });
                return closedOnly;
            }
        } catch (e) {
            if (attempt < 2 && !isRateLimited()) {
                await new Promise(r => setTimeout(r, 400));
                continue;
            }
            if (cached) return cached.data;
        }
    }
    return cached ? cached.data : null;
}

const liveKlines1m = new Map();
const activeKlineWsMap = new Map();

function subscribeActivePositionKline1m(symbol) {
    if (activeKlineWsMap.has(symbol)) return;
    try {
        const ws = new WebSocket(`wss://fstream.binance.com/ws/${symbol.toLowerCase()}@kline_1m`);
        ws.on('message', (raw) => {
            try {
                const msg = JSON.parse(raw);
                if (!msg || msg.e !== 'kline' || !msg.k) return;
                const k = msg.k;
                let history = liveKlines1m.get(symbol) || [];
                const candle = { t: k.t, o: parseFloat(k.o), h: parseFloat(k.h), l: parseFloat(k.l), c: parseFloat(k.c), isClosed: k.x };
                const lastCandle = history[history.length - 1];
                if (lastCandle && lastCandle.t === candle.t) history[history.length - 1] = candle;
                else {
                    history.push(candle);
                    if (history.length > 50) history.shift();
                }
                liveKlines1m.set(symbol, history);
                if (history.length >= 20) {
                    const stRes = calcSupertrend(history.map(c => c.h), history.map(c => c.l), history.map(c => c.c), TREND_INDICATOR_CONFIG.ST_ATR_PERIOD, TREND_INDICATOR_CONFIG.ST_MULTIPLIER);
                    const lastIdx = stRes.supertrend.length - 1;
                    const stVal = stRes.supertrend[lastIdx];
                    const stDir = stRes.direction[lastIdx];
                    [bot.botActivePositions.get(`${symbol}_LONG`), bot.botActivePositions.get(`${symbol}_SHORT`)].forEach(p => {
                        if (p && p.modeName === 'trend' && !p.isClosing && stVal > 0) {
                            if (Date.now() - (Number(p.createdAt) || Date.now()) >= 30000) {
                                p.currentSt1mVal = stVal;
                                p.currentSt1mDir = stDir;
                            }
                            p.livePrice = candle.c;
                            const activeSt = p.currentSt1mVal || stVal;
                            p.st1mGapPct = p.side === 'LONG' ? ((candle.c - activeSt) / activeSt) * 100 : ((activeSt - candle.c) / activeSt) * 100;
                        }
                    });
                }
            } catch (err) {}
        });
        ws.on('error', () => {});
        ws.on('close', () => {
            activeKlineWsMap.delete(symbol);
            if (bot.botActivePositions.has(`${symbol}_LONG`) || bot.botActivePositions.has(`${symbol}_SHORT`)) {
                setTimeout(() => subscribeActivePositionKline1m(symbol), 3000);
            }
        });
        activeKlineWsMap.set(symbol, ws);
        directPublicApi.get(`/fapi/v1/klines?symbol=${symbol}&interval=1m&limit=30`, { _apiPriority: 'LOW' })
            .then(res => {
                if (Array.isArray(res.data) && res.data.length >= 15) {
                    liveKlines1m.set(symbol, res.data.map(k => ({ t: k[0], o: parseFloat(k[1]), h: parseFloat(k[2]), l: parseFloat(k[3]), c: parseFloat(k[4]), isClosed: true })));
                }
            }).catch(() => {});
    } catch (e) {}
}

function unsubscribeInactivePositionKline1m(symbol) {
    if (!bot.botActivePositions.has(`${symbol}_LONG`) && !bot.botActivePositions.has(`${symbol}_SHORT`) && activeKlineWsMap.has(symbol)) {
        try { activeKlineWsMap.get(symbol).terminate(); } catch (e) {}
        activeKlineWsMap.delete(symbol);
        liveKlines1m.delete(symbol);
    }
}

let rateLimitBannedUntil = 0;
let softWeightPausedUntil = 0;
let lastRateLimitStatus = 0;
const apiRequestRecords = [];
let totalApiRequestsSinceStart = 0;
let binanceUsedWeight1m = { weight: 0, time: 0 };

function pruneApiRecords(now = Date.now()) {
    const cutoff = now - 60000;
    while (apiRequestRecords.length > 0 && apiRequestRecords[0].time < cutoff) apiRequestRecords.shift();
}

function estimateEndpointWeight(url = '') {
    const u = String(url || '').toLowerCase();
    if (u.includes('/ticker/24hr') && !u.includes('symbol=')) return 40;
    if (u.includes('/premiumindex') && !u.includes('symbol=')) return 10;
    if (u.includes('/positionrisk') || u.includes('/account') || u.includes('/usertrades')) return 5;
    if (u.includes('/openorders') && !u.includes('symbol=')) return 40;
    return 1;
}

function recordApiRequest(endpoint = '', weight = 1, serverUsedWeight = null) {
    const now = Date.now();
    pruneApiRecords(now);
    apiRequestRecords.push({ time: now, weight: weight || 1, endpoint: String(endpoint || '') });
    totalApiRequestsSinceStart++;
    if (serverUsedWeight !== null && !isNaN(serverUsedWeight)) binanceUsedWeight1m = { weight: serverUsedWeight, time: now };
}

function getApiStats1m() {
    const now = Date.now();
    pruneApiRecords(now);
    let localWeight1m = 0;
    for (let i = 0; i < apiRequestRecords.length; i++) localWeight1m += apiRequestRecords[i].weight;
    const serverWeight = (now - binanceUsedWeight1m.time < 65000) ? binanceUsedWeight1m.weight : 0;
    return { reqCount1m: apiRequestRecords.length, localWeight1m, serverWeight, effectiveWeight1m: Math.max(localWeight1m, serverWeight), totalApiRequests: totalApiRequestsSinceStart };
}

function isApiSoftThrottled(limit = API_LOW_SOFT_LIMIT) {
    const st = getApiStats1m();
    return st.reqCount1m >= limit || st.effectiveWeight1m >= limit;
}

function isSoftWeightPaused() {
    return Date.now() < softWeightPausedUntil;
}

async function waitForApiSlot(priority = 'NORMAL', estimatedWeight = 1) {
    const cap = priority === 'HIGH' ? API_MAX_PER_MIN : (priority === 'LOW' ? API_LOW_SOFT_LIMIT : API_NORMAL_SOFT_LIMIT);
    for (let loops = 0; loops < 30; loops++) {
        const now = Date.now();
        pruneApiRecords(now);
        const st = getApiStats1m();
        if (priority === 'LOW' && isSoftWeightPaused()) return false;
        if (st.reqCount1m < cap && (st.effectiveWeight1m + estimatedWeight) <= (priority === 'HIGH' ? 2380 : API_MAX_PER_MIN)) return true;
        if (priority === 'LOW') return false;
        const oldestTime = apiRequestRecords.length > 0 ? apiRequestRecords[0].time : now;
        await new Promise(r => setTimeout(r, Math.min(2000, Math.max(150, (oldestTime + 60050) - now))));
    }
    return priority === 'HIGH';
}

function updatePinnedApiLog() {
    if (!bot || !bot.status || !Array.isArray(bot.status.botLogs)) return;
    const st = getApiStats1m();
    const timeStr = new Date().toLocaleTimeString('vi-VN', { hour12: false });
    let statusBadge = `<span style="color:#10b981;font-weight:bold;">AN TOÀN</span>`;
    if (isRateLimited()) statusBadge = `<span style="color:#f43f5e;font-weight:bold;">RATE LIMIT</span>`;
    else if (isSoftWeightPaused() || st.reqCount1m >= API_LOW_SOFT_LIMIT || st.effectiveWeight1m >= API_LOW_SOFT_LIMIT) statusBadge = `<span style="color:#f59e0b;font-weight:bold;">ĐANG HÃM (&lt;${API_MAX_PER_MIN})</span>`;
    const pinnedItem = { time: timeStr, msg: `📡 [API MONITOR] Request/1p: <b style="color:#38bdf8;">${st.reqCount1m}</b>/${API_MAX_PER_MIN} | Weight: <b style="color:#facc15;">${st.effectiveWeight1m}</b>/${API_MAX_PER_MIN} | Tổng: <b>${st.totalApiRequests}</b> | ${statusBadge}`, type: 'open', botId: bot.id, isPinnedApiLog: true };
    if (bot.status.botLogs[0]?.isPinnedApiLog) bot.status.botLogs[0] = pinnedItem;
    else {
        bot.status.botLogs.unshift(pinnedItem);
        if (bot.status.botLogs.length > 200) bot.status.botLogs.pop();
    }
}

function isRateLimited() { return Date.now() < rateLimitBannedUntil; }

function handleRateLimit(status, headers = {}, data = {}) {
    if (status !== 429 && status !== 418) return;
    lastRateLimitStatus = status;
    let retrySeconds = headers?.['retry-after'] ? parseInt(headers['retry-after'], 10) : 0;
    if (!retrySeconds && data && (data.retryAfter || data.msg)) {
        const match = String(data.msg || '').match(/(\d+)\s*(?:ms|s|second)/i);
        if (match) retrySeconds = parseInt(match[1], 10);
    }
    if (!retrySeconds || isNaN(retrySeconds) || retrySeconds <= 0) retrySeconds = status === 418 ? 120 : 45;
    rateLimitBannedUntil = Date.now() + retrySeconds * 1000;
    addBotLog(bot, `🚨 [BINANCE RATE LIMIT ${status}] Tạm hoãn mọi REST request trong ${retrySeconds}s (hết hạn lúc ${new Date(rateLimitBannedUntil).toLocaleTimeString()})`, "error", "rate_limit_alert");
}

const liveMarkPrices = new Map();
const ticker24hMap = new Map();
let lastTickerWsUpdate = 0;
let lastMarkPriceWsUpdate = 0;
const recentTradePnL = new Map();
const fundingRateVerifyCache = new Map();
const recentlyClosedTargets = new Map();

function markTargetRecentlyClosed(symbol, side, durationMs = 35000) {
    recentlyClosedTargets.set(`${symbol}_${side}`, Date.now() + durationMs);
}

function isTargetRecentlyClosed(symbol, side) {
    const key = `${symbol}_${side}`;
    const exp = recentlyClosedTargets.get(key);
    if (!exp) return false;
    if (Date.now() > exp) { recentlyClosedTargets.delete(key); return false; }
    return true;
}

const openingSymbols = new Map();
const symbolOpenCooldown = new Map();
let walletCache = { data: { totalWalletBalance: "0", totalMarginBalance: "0", availableBalance: "0", totalUnrealizedProfit: "0" }, lastUpdate: 0, baseBotUnpnl: 0 };
let walletLastRestUpdate = 0;
let positionRiskCache = { data: null, lastUpdate: 0 };
let positionRiskInFlight = null;
let accountInFlight = null;
let tickerCache = { data: {}, lastUpdate: 0 };

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const POSITIONS_FILE = path.join(__dirname, 'positions.json');
const SETTINGS_FILE = path.join(__dirname, 'settings.json');
const binanceApi = axios.create({ baseURL: 'https://fapi.binance.com', timeout: 25000, httpsAgent: binanceHttpsAgent, headers: { 'X-MBX-APIKEY': API_KEY } });

function setupAxiosInterceptors(instance, defaultPriority = 'NORMAL') {
    instance.interceptors.request.use(async (config) => {
        const priority = config._apiPriority || defaultPriority;
        if (isRateLimited()) await new Promise(r => setTimeout(r, Math.max(500, rateLimitBannedUntil - Date.now())));
        const w = estimateEndpointWeight(config.url);
        if (!(await waitForApiSlot(priority, w))) return Promise.reject(new Error(`API Soft Throttle (${API_LOW_SOFT_LIMIT}/min) cho ${config.url}`));
        recordApiRequest(config.url, w, null);
        return config;
    });
    instance.interceptors.response.use(
        (res) => {
            const w = parseInt(res.headers?.['x-mbx-used-weight-1m'], 10);
            if (!isNaN(w)) {
                binanceUsedWeight1m = { weight: w, time: Date.now() };
                if (w > 1950) softWeightPausedUntil = Math.max(softWeightPausedUntil, Date.now() + 5000);
            }
            return res;
        },
        (err) => {
            const w = parseInt(err.response?.headers?.['x-mbx-used-weight-1m'], 10);
            if (!isNaN(w)) {
                binanceUsedWeight1m = { weight: w, time: Date.now() };
                if (w > 1950) softWeightPausedUntil = Math.max(softWeightPausedUntil, Date.now() + 5000);
            }
            if (err.response?.status === 429 || err.response?.status === 418) handleRateLimit(err.response.status, err.response?.headers, err.response?.data);
            return Promise.reject(err);
        }
    );
}

setupAxiosInterceptors(binanceApi, 'NORMAL');
setupAxiosInterceptors(directPublicApi, 'LOW');

let sharedState = {
    blackList: {}, permanentBlacklist: {}, candidatesList: [], top24hList: [], topFundingList: [], topTrendList: [],
    exchangeInfo: null, masterLogs: [], errorSpamGuard: {}, pendingOrders: new Set(), lastClosedMargin: {}, lastClosedPnl: {},
    modeStats: {
        vol: { open: 0, closed: 0, winCount: 0, winPnl: 0, lossCount: 0, lossPnl: 0, pnl: 0 },
        '24h': { open: 0, closed: 0, winCount: 0, winPnl: 0, lossCount: 0, lossPnl: 0, pnl: 0 },
        funding: { open: 0, closed: 0, winCount: 0, winPnl: 0, lossCount: 0, lossPnl: 0, pnl: 0 },
        name: { open: 0, closed: 0, winCount: 0, winPnl: 0, lossCount: 0, lossPnl: 0, pnl: 0 },
        trend: { open: 0, closed: 0, closedNoHedge: 0, closedHedge: 0, winCount: 0, winPnl: 0, lossCount: 0, lossPnl: 0, pnl: 0 }
    }
};

function parseNormalizedSettings(reqBody, currentSettings) {
    const normalized = { ...currentSettings };
    const floatKeys = ['minvol', 'possl', 'posslduong', 'posdcaam', 'posdcaduong', 'hesodcaam', 'hesodcaduong', 'tpdcaam', 'tpdcaduong', 'minpnltpdcaduong', 'minfd', 'min24h', 'trendposslduong', 'trendminpnltpdcaduong', 'trendlimitsl', 'trendlimitminutes', 'trendtpdcaduong', 'trendposdcaduong'];
    const intKeys = ['maxpositions', 'minlev'];
    const boolKeys = ['isrunning', 'enablescanvol', 'enablescan24h', 'enablescanfunding', 'enablescanname', 'enablescantrend', 'enabletrenddcaam', 'enabletrenddcaduong', 'enabletrendhedge', 'enableearlysl', 'lockdcaammode', 'closeoppositedcaam', 'enabletrendtimelimit'];
    for (let key in reqBody) {
        const val = reqBody[key], lk = key.toLowerCase();
        if (floatKeys.includes(lk)) normalized[key] = parseFloat(val);
        else if (intKeys.includes(lk)) normalized[key] = parseInt(val);
        else if (boolKeys.includes(lk)) normalized[key] = val === true || val === 'true' || val === 1 || val === '1';
        else normalized[key] = val;
    }
    return normalized;
}

function updatePermanentBlacklist() {
    if (!sharedState.exchangeInfo) return;
    const minLev = bot.botSettings.minLev !== undefined ? bot.botSettings.minLev : 50;
    sharedState.permanentBlacklist = {};
    for (const symbol in sharedState.exchangeInfo) {
        if (sharedState.exchangeInfo[symbol].maxLeverage < minLev) sharedState.permanentBlacklist[symbol] = true;
    }
}

let bot = {
    id: "LUFFY_BOT", startTime: Date.now(),
    botSettings: {
        isRunning: false, enableScanVol: true, enableScan24h: false, enableScanFunding: false, enableScanName: false, enableScanTrend: false,
        enableTrendDcaAm: false, enableTrendDcaDuong: false, enableTrendHedge: false, scanNamesInput: "", minFd: 1.0, min24h: 0.0,
        enableEarlySL: false, lockDcaAmMode: false, closeOppositeDcaAm: false, invValue: "1%", maxPositions: 3, minLev: 50, minVol: 7,
        posSL: 10.0, posSLDuong: 5.0, posDcaAm: 3.0, posDcaDuong: 1.0, heSoDcaAm: 2.0, heSoDcaDuong: 2.0, tpDcaAm: 10.0, tpDcaDuong: 10.0,
        minPnlTpDcaDuong: 10.0, trendInvValue: "1%", trendPosSLDuong: 5.0, trendTpDcaDuong: 10.0, trendPosDcaDuong: 1.0,
        trendMinPnlTpDcaDuong: 10.0, enableTrendTimeLimit: false, trendLimitMinutes: 30, trendLimitSl: -2.0
    },
    status: { botLogs: [], botClosedCount: 0, botPnLClosed: 0, pnlGain: 0, pnlLoss: 0, isReady: false },
    botActivePositions: new Map(), isProcessingDCA: new Set(), logThrottle: new Map(), timestampOffset: 0,
    isMarginProtected: false, isAntiLiquidationTriggered: false, antiLiquidationCooldownUntil: 0, isPnlPaused: false,
    exchange: new ccxt.binance({ apiKey: API_KEY, secret: SECRET_KEY, timeout: 25000, enableRateLimit: true, options: { defaultType: 'future', dualSidePosition: true, recvWindow: 60000, adjustForTimeDifference: true } }),
    binanceApi: axios.create({ baseURL: 'https://fapi.binance.com', timeout: 25000, httpsAgent: binanceHttpsAgent, headers: { 'X-MBX-APIKEY': API_KEY } })
};

setupAxiosInterceptors(bot.binanceApi, 'NORMAL');

function getCcxtSymbol(botInst, rawSymbol) {
    if (!rawSymbol || botInst.exchange.markets?.[rawSymbol]) return rawSymbol;
    if (botInst.exchange.markets) {
        for (const m of Object.values(botInst.exchange.markets)) if (m.id === rawSymbol) return m.symbol;
    }
    return rawSymbol;
}

function getBaseDcaDuongPct(leverage) {
    const lev = parseFloat(leverage) || 50;
    if (lev >= 50) return 2.0;
    if (lev >= 30) return 3.5;
    if (lev >= 25) return 4.0;
    if (lev >= 20) return 5.0;
    return 10.0;
}

function getEffectivePosDcaDuong(botInst, leverage, b = null) {
    let multiplier = botInst.botSettings.posDcaDuong !== undefined ? parseFloat(botInst.botSettings.posDcaDuong) : 1.0;
    if (b && b.modeName === 'trend') {
        const oppPos = botInst.botActivePositions.get(`${b.symbol}_${b.side === 'LONG' ? 'SHORT' : 'LONG'}`);
        const hasHedgeOpened = b.hedgeTriggered || b.isHedge || (oppPos && oppPos.isBotOpened);
        if (!hasHedgeOpened && botInst.botSettings.trendPosDcaDuong !== undefined && !isNaN(parseFloat(botInst.botSettings.trendPosDcaDuong))) {
            multiplier = parseFloat(botInst.botSettings.trendPosDcaDuong);
        }
    }
    return getBaseDcaDuongPct(leverage) * multiplier;
}

function getEffectiveMinPnlTpDcaDuong(botInst, b) {
    const oppPos = botInst.botActivePositions.get(`${b.symbol}_${b.side === 'LONG' ? 'SHORT' : 'LONG'}`);
    const hasHedgeOpened = b.modeName === 'trend' && (b.hedgeTriggered || b.isHedge || (oppPos && oppPos.isBotOpened));
    if (b.modeName === 'trend' && !hasHedgeOpened) {
        return botInst.botSettings.trendMinPnlTpDcaDuong !== undefined ? parseFloat(botInst.botSettings.trendMinPnlTpDcaDuong) : 10.0;
    }
    return botInst.botSettings.minPnlTpDcaDuong !== undefined ? parseFloat(botInst.botSettings.minPnlTpDcaDuong) : 10.0;
}

function verifySettledFundingFromBinance(b, settledTime) {
    setTimeout(async () => {
        if (isRateLimited() || isApiSoftThrottled(API_LOW_SOFT_LIMIT) || isSoftWeightPaused()) return;
        try {
            const cacheKey = `${b.symbol}_${settledTime}`;
            let matchedItem = fundingRateVerifyCache.get(cacheKey);
            if (!matchedItem) {
                const res = await directPublicApi.get('/fapi/v1/fundingRate', { params: { symbol: b.symbol, startTime: settledTime - 60000, endTime: settledTime + 60000, limit: 5 }, _apiPriority: 'LOW' });
                if (Array.isArray(res.data)) {
                    matchedItem = res.data.find(x => Math.abs(Number(x.fundingTime) - settledTime) < 60000);
                    if (matchedItem) fundingRateVerifyCache.set(cacheKey, matchedItem);
                }
            }
            if (matchedItem && Array.isArray(b.fundingHistory)) {
                const entry = b.fundingHistory.find(h => Math.abs(h.time - settledTime) < 60000);
                if (entry) {
                    const exactRate = parseFloat(matchedItem.fundingRate);
                    const exactMark = parseFloat(matchedItem.markPrice || 0) > 0 ? parseFloat(matchedItem.markPrice) : entry.markPrice;
                    const notional = (entry.qty || b.currentQty || 0) * exactMark;
                    entry.rate = exactRate;
                    entry.markPrice = exactMark;
                    entry.notional = notional;
                    entry.amount = (b.side === 'LONG' ? -1 : 1) * notional * exactRate;
                    entry.time = Number(matchedItem.fundingTime);
                    entry.timeStr = formatUtcPlus7Time(entry.time, true);
                    savePositionsToFile();
                }
            }
        } catch (e) {}
    }, 3500);
}

async function backfillFundingHistory(b) {
    if (!b || !b.symbol || !b.createdAt || isRateLimited() || isApiSoftThrottled(API_LOW_SOFT_LIMIT) || isSoftWeightPaused() || b.fundingBackfilled) return;
    b.fundingBackfilled = true;
    try {
        const startTs = Number(b.createdAt), now = Date.now();
        if (now - startTs < 60000) return;
        const res = await directPublicApi.get('/fapi/v1/fundingRate', { params: { symbol: b.symbol, startTime: startTs, endTime: now, limit: 100 }, _apiPriority: 'LOW' });
        if (Array.isArray(res.data) && res.data.length > 0) {
            if (!Array.isArray(b.fundingHistory)) b.fundingHistory = [];
            const dirMult = b.side === 'LONG' ? -1 : 1;
            let added = false;
            for (const item of res.data) {
                const fTime = Number(item.fundingTime);
                if (fTime <= startTs || fTime > now || b.fundingHistory.some(h => Math.abs(h.time - fTime) < 60000)) continue;
                const rate = parseFloat(item.fundingRate || 0);
                const markP = parseFloat(item.markPrice || 0) > 0 ? parseFloat(item.markPrice) : (b.avgEntry || b.firstEntry || 0);
                const qty = b.currentQty || 0;
                const notional = qty * markP;
                b.fundingHistory.push({ time: fTime, timeStr: formatUtcPlus7Time(fTime, true), rate, markPrice: markP, qty, notional, amount: dirMult * notional * rate });
                added = true;
            }
            if (added) { b.fundingHistory.sort((a, x) => a.time - x.time); savePositionsToFile(); }
        }
    } catch (e) {}
}

function updatePositionFundingState(b) {
    if (!b || b.isClosing) return;
    const wsInfo = liveMarkPrices.get(b.symbol);
    const now = Date.now();
    const currentMark = (wsInfo && wsInfo.price > 0) ? wsInfo.price : (b.livePrice || b.avgEntry || 0);
    const liveRate = (wsInfo && wsInfo.fundingRate !== undefined) ? wsInfo.fundingRate : (b.fundingRate || 0);
    const liveNextT = (wsInfo && wsInfo.nextFundingTime > 0) ? wsInfo.nextFundingTime : 0;
    if (!Array.isArray(b.fundingHistory)) b.fundingHistory = [];
    if ((!b.nextFundingTime || b.nextFundingTime <= 0) && liveNextT > 0) b.nextFundingTime = liveNextT;
    if (b.nextFundingTime > 0 && now < b.nextFundingTime) {
        b.fundingRate = liveRate;
        b.preSettleRate = liveRate;
        if (currentMark > 0) b.preSettleMark = currentMark;
    }
    const recordSettle = (settledTime) => {
        if (b.fundingHistory.some(h => Math.abs(h.time - settledTime) < 60000)) return;
        const settleRate = b.preSettleRate != null ? b.preSettleRate : liveRate;
        const settleMark = (b.preSettleMark && b.preSettleMark > 0) ? b.preSettleMark : currentMark;
        const qty = b.currentQty || 0;
        const notional = qty * settleMark;
        b.fundingHistory.push({ time: settledTime, timeStr: formatUtcPlus7Time(settledTime, true), rate: settleRate, markPrice: settleMark, qty, notional, amount: (b.side === 'LONG' ? -1 : 1) * notional * settleRate });
        verifySettledFundingFromBinance(b, settledTime);
    };
    if (b.nextFundingTime > 0 && now >= b.nextFundingTime) {
        const settledTime = b.nextFundingTime;
        if (now - settledTime > 120000 && b.preSettleRate === undefined) {
            b.nextFundingTime = liveNextT > now ? liveNextT : 0;
            b.fundingBackfilled = false;
            backfillFundingHistory(b);
            return;
        }
        recordSettle(settledTime);
        b.nextFundingTime = liveNextT > settledTime + 60000 ? liveNextT : 0;
        b.preSettleRate = undefined;
        b.preSettleMark = undefined;
        savePositionsToFile();
    } else if (liveNextT > 0 && b.nextFundingTime > 0 && liveNextT > b.nextFundingTime + 60000 && (now - b.nextFundingTime) <= 120000) {
        recordSettle(b.nextFundingTime);
        b.nextFundingTime = liveNextT;
        b.preSettleRate = undefined;
        b.preSettleMark = undefined;
        savePositionsToFile();
    } else {
        b.fundingRate = liveRate;
        if (liveNextT > now) b.nextFundingTime = liveNextT;
    }
}

function calculatePositionFeeAndFunding(botInst, b, currentPrice) {
    const qty = b.currentQty || 0;
    const notional = qty * (currentPrice || b.livePrice || b.avgEntry || 0);
    const estimatedFee = notional * 0.001;
    let accumulatedFunding = 0, fundingLossTotal = 0;
    if (Array.isArray(b.fundingHistory)) {
        for (const h of b.fundingHistory) {
            const amt = parseFloat(h.amount || 0);
            accumulatedFunding += amt;
            fundingLossTotal += Math.abs(amt);
        }
    }
    const wsInfo = liveMarkPrices.get(b.symbol);
    const currentFundingRate = wsInfo?.fundingRate !== undefined ? wsInfo.fundingRate : (b.fundingRate || 0);
    const nextFundingTime = wsInfo?.nextFundingTime > 0 ? wsInfo.nextFundingTime : (b.nextFundingTime || 0);
    return { estimatedFee, accumulatedFunding, fundingLossTotal, nextEstimatedFunding: (b.side === 'LONG' ? -1 : 1) * notional * currentFundingRate, currentFundingRate, nextFundingTime };
}

function getPairNetPnLDetails(botInst, b, currentPrice) {
    const oppSide = b.side === 'LONG' ? 'SHORT' : 'LONG';
    const oppKey = `${b.symbol}_${oppSide}`;
    const isSingleTrendMode = b.modeName === 'trend' && !botInst.botActivePositions.has(oppKey);
    const oppPos = botInst.botActivePositions.get(oppKey);
    const dirB = b.side === 'LONG' ? 1 : -1;
    const dirOpp = oppSide === 'LONG' ? 1 : -1;
    let oppPnL = 0, oppQty = 0, oppAvgEntry = 0, oppIsOpen = false, oppFee = 0, oppFdLoss = 0;

    if (!isSingleTrendMode) {
        if (oppPos) {
            oppIsOpen = true;
            oppQty = oppPos.currentQty || 0;
            oppAvgEntry = oppPos.avgEntry || oppPos.firstEntry || 0;
            oppPnL = dirOpp * (currentPrice - oppAvgEntry) * oppQty;
            const oppFeeAndFd = calculatePositionFeeAndFunding(botInst, oppPos, currentPrice);
            oppFee = oppFeeAndFd.estimatedFee;
            oppFdLoss = oppFeeAndFd.fundingLossTotal;
        } else if (botInst.botSettings.closeOppositeDcaAm) {
            oppPnL = sharedState.lastClosedPnl[oppKey] || 0;
        }
    }

    const bQty = b.currentQty || 0;
    const bAvgEntry = b.avgEntry || b.firstEntry || 0;
    const feeAndFd = calculatePositionFeeAndFunding(botInst, b, currentPrice);
    const totalFee = feeAndFd.estimatedFee + oppFee;
    const totalFdLoss = feeAndFd.fundingLossTotal + oppFdLoss;
    const pairNetPnL = dirB * (currentPrice - bAvgEntry) * bQty + oppPnL - totalFee - totalFdLoss;

    return { oppPos, oppPnL, oppQty, oppAvgEntry, oppIsOpen, fee: totalFee, fd: feeAndFd.accumulatedFunding, fdLoss: totalFdLoss, pairNetPnL, bQty, bAvgEntry, dirB, dirOpp };
}

function calculatePriceForTargetNetPnL(botInst, b, targetNetPnL, currentPrice) {
    const { oppIsOpen, oppQty, oppAvgEntry, oppPnL, bQty, bAvgEntry, dirB, dirOpp, fdLoss } = getPairNetPnLDetails(botInst, b, currentPrice);
    const K = oppIsOpen ? ((dirB * bQty) + (dirOpp * oppQty) - (0.001 * (bQty + oppQty))) : ((dirB * bQty) - (0.001 * bQty));
    const C = oppIsOpen ? (-(dirB * bAvgEntry * bQty) - (dirOpp * oppAvgEntry * oppQty)) : (-(dirB * bAvgEntry * bQty) + oppPnL);
    if (Math.abs(K) < 1e-4) return currentPrice;
    const targetPrice = (targetNetPnL - C + (fdLoss || 0)) / K;
    return targetPrice > 0 ? targetPrice : currentPrice;
}

function calculateDcaDuongMargin(botInst, b) {
    const oppPos = botInst.botActivePositions.get(`${b.symbol}_${b.side === 'LONG' ? 'SHORT' : 'LONG'}`);
    const heSo = botInst.botSettings.heSoDcaDuong || 2.0;
    return oppPos ? ((oppPos.currentMargin || oppPos.firstMargin || 0) * heSo) : ((b.firstMargin || 1) * heSo);
}

function calculateDcaAmMargin(botInst, b) {
    return (b.firstMargin || 1) * (botInst.botSettings.heSoDcaAm || 2.0);
}

function calculateTpDcaDuongDetails(botInst, b) {
    const oppPos = botInst.botActivePositions.get(`${b.symbol}_${b.side === 'LONG' ? 'SHORT' : 'LONG'}`);
    const hasHedgeOpened = b.modeName === 'trend' && (b.hedgeTriggered || b.isHedge || (oppPos && oppPos.isBotOpened));
    let tpDcaDuongPct = botInst.botSettings.tpDcaDuong || 10.0;
    if (b.modeName === 'trend' && !hasHedgeOpened && botInst.botSettings.trendTpDcaDuong !== undefined && !isNaN(parseFloat(botInst.botSettings.trendTpDcaDuong))) {
        tpDcaDuongPct = parseFloat(botInst.botSettings.trendTpDcaDuong);
    }
    const minPnlHeSo = getEffectiveMinPnlTpDcaDuong(botInst, b);
    let baseMargin = b.firstMargin || 1;
    if (b.modeName === 'trend' && hasHedgeOpened) {
        if (b.isHedge && oppPos) baseMargin = oppPos.firstMargin || b.firstMargin || 1;
        else if (oppPos && oppPos.isHedge) baseMargin = b.firstMargin || 1;
        else if (oppPos && oppPos.createdAt && b.createdAt) baseMargin = (b.createdAt <= oppPos.createdAt) ? (b.firstMargin || 1) : (oppPos.firstMargin || 1);
    }
    const minPnlTp = baseMargin * minPnlHeSo;
    const dir = b.side === 'LONG' ? 1 : -1;
    const currentPrice = b.livePrice || b.avgEntry || b.firstEntry;
    const baseTpPrice = calculatePriceForTargetNetPnL(botInst, b, minPnlTp, currentPrice);
    const peak = b.peakPrice || b.firstEntry || currentPrice;
    const peakTpPrice = dir === 1 ? (peak * (1 - tpDcaDuongPct / 100)) : (peak * (1 + tpDcaDuongPct / 100));
    const satisfiesPnlAndOffset = dir === 1 ? (peakTpPrice >= baseTpPrice) : (peakTpPrice <= baseTpPrice);

    if (b.lockedTpPrice !== undefined && (getPairNetPnLDetails(botInst, b, b.lockedTpPrice).pairNetPnL < minPnlTp || !satisfiesPnlAndOffset)) {
        b.lockedTpPrice = undefined;
    }
    const targetTpPrice = b.lockedTpPrice !== undefined ? b.lockedTpPrice : (dir === 1 ? Math.max(baseTpPrice, peakTpPrice) : Math.min(baseTpPrice, peakTpPrice));
    const estPnl = getPairNetPnLDetails(botInst, b, targetTpPrice).pairNetPnL;
    let badge = "✅";
    if (!satisfiesPnlAndOffset || estPnl < minPnlTp) badge += ' <span style="color: #a855f7; font-weight: bold;" title="Chưa đủ PnL chốt tối thiểu (đã trừ fee/fd)">❌</span>';
    return { targetTpPrice, estPnl, badge };
}

function calculateTpDcaAmDetails(botInst, b) {
    const targetTpPrice = b.avgEntry + (b.side === 'LONG' ? 1 : -1) * (b.firstEntry * ((botInst.botSettings.tpDcaAm || 10.0) / 100));
    return { targetTpPrice, estPnl: getPairNetPnLDetails(botInst, b, targetTpPrice).pairNetPnL };
}

function calculateSlDetails(botInst, b) {
    if (botInst.botSettings.enableEarlySL && (b.dcaDuongCount || 0) >= 1) {
        const earlySlTarget = b.side === 'LONG' ? (b.avgEntry + b.firstEntry * 0.007) : (b.avgEntry - b.firstEntry * 0.007);
        return { targetSlPrice: earlySlTarget, estPnl: (b.side === 'LONG' ? 1 : -1) * (earlySlTarget - b.avgEntry) * b.currentQty, isEarlySL: true };
    }
    const oppPos = botInst.botActivePositions.get(`${b.symbol}_${b.side === 'LONG' ? 'SHORT' : 'LONG'}`);
    const hasHedgeOpened = b.modeName === 'trend' && (b.hedgeTriggered || b.isHedge || (oppPos && oppPos.isBotOpened));
    let slDuongMult = parseFloat(botInst.botSettings.posSLDuong) || 0;
    if (b.modeName === 'trend' && !hasHedgeOpened && botInst.botSettings.trendPosSLDuong !== undefined && !isNaN(parseFloat(botInst.botSettings.trendPosSLDuong))) {
        slDuongMult = parseFloat(botInst.botSettings.trendPosSLDuong);
    }
    const targetSlAmount = slDuongMult > 0 ? ((b.firstMargin || 1) * slDuongMult) : (parseFloat(botInst.botSettings.posSL) || 10.0);
    return { targetSlPrice: calculatePriceForTargetNetPnL(botInst, b, -targetSlAmount, b.livePrice || b.avgEntry), estPnl: -targetSlAmount, isEarlySL: false };
}

function calculateSlPhongHoDetails(botInst, b) {
    if (b.side === 'LONG') return { formattedStr: '--' };
    const slPrice = b.firstEntry * 2.01;
    const estPnl = -1 * (slPrice - b.avgEntry) * b.currentQty;
    return { slPrice, estPnl, formattedStr: `${formatPrice(slPrice)} (${estPnl.toFixed(2)}$)` };
}

function recalculateAllActivePositions(botInst) {
    for (const b of botInst.botActivePositions.values()) {
        const posDcaAm = botInst.botSettings.posDcaAm || 3.0;
        const posDcaDuong = getEffectivePosDcaDuong(botInst, b.leverage || 50, b);
        const dir = b.side === 'LONG' ? 1 : -1;
        const firstE = b.firstEntry || b.avgEntry;
        b.nextDcaAm = firstE * (1 - dir * (((b.dcaAmCount || 0) + 1) * posDcaAm / 100));
        b.nextDcaDuong = firstE * (1 + dir * (((b.dcaDuongCount || 0) + 1) * posDcaDuong / 100));
        b.nextDcaAmMargin = calculateDcaAmMargin(botInst, b);
        b.nextDcaDuongMargin = calculateDcaDuongMargin(botInst, b);
        b.sl = calculateSlDetails(botInst, b).targetSlPrice;
        b.tp = (((b.dcaAmCount || 0) > 0 || b.isLockedAm) ? calculateTpDcaAmDetails(botInst, b) : calculateTpDcaDuongDetails(botInst, b)).targetTpPrice;
    }
    savePositionsToFile();
}

async function getCachedPositionRisk(botInst, maxAgeMs = 4000, priority = 'NORMAL') {
    const now = Date.now();
    if (maxAgeMs > 0 && positionRiskCache.data && (now - positionRiskCache.lastUpdate < maxAgeMs)) return positionRiskCache.data;
    if (isRateLimited() && positionRiskCache.data && priority !== 'HIGH') return positionRiskCache.data;
    if (positionRiskInFlight) return positionRiskInFlight;
    positionRiskInFlight = (async () => {
        try {
            const data = await binancePrivate(botInst, '/fapi/v2/positionRisk', 'GET', {}, priority);
            if (Array.isArray(data)) {
                positionRiskCache = { data, lastUpdate: Date.now() };
                return data;
            }
        } catch (e) { if (positionRiskCache.data) return positionRiskCache.data; }
        return positionRiskCache.data || [];
    })().finally(() => { positionRiskInFlight = null; });
    return positionRiskInFlight;
}

async function getCachedAccount(botInst, maxAgeMs = 15000, priority = 'NORMAL') {
    const now = Date.now();
    if (maxAgeMs > 0 && walletCache.data && walletCache.data.availableBalance !== "0" && (now - walletLastRestUpdate < maxAgeMs)) return walletCache.data;
    if (accountInFlight) return accountInFlight;
    accountInFlight = (async () => {
        try {
            const acc = await binancePrivate(botInst, '/fapi/v2/account', 'GET', {}, priority);
            if (acc) {
                let botUnpnl = 0;
                botInst.botActivePositions.forEach(p => { if (p.isBotOpened === true) botUnpnl += (p.pnl || 0); });
                walletCache = {
                    data: {
                        totalWalletBalance: parseFloat(acc.totalWalletBalance || 0).toFixed(2),
                        totalMarginBalance: parseFloat(acc.totalMarginBalance || 0).toFixed(2),
                        availableBalance: parseFloat(acc.availableBalance || 0).toFixed(2),
                        totalUnrealizedProfit: parseFloat(acc.totalUnrealizedProfit || 0).toFixed(2)
                    },
                    baseBotUnpnl: botUnpnl, lastUpdate: Date.now()
                };
                walletLastRestUpdate = Date.now();
            }
            return walletCache.data;
        } catch (e) {
            return walletCache.data;
        }
    })().finally(() => { accountInFlight = null; });
    return accountInFlight;
}

async function getCachedTickerPrice(symbol, maxAgeMs = 1500) {
    const wsData = liveMarkPrices.get(symbol);
    if (wsData && (Date.now() - wsData.time < 10000) && wsData.price > 0) return wsData.price;
    const t24 = ticker24hMap.get(symbol);
    if (t24 && (Date.now() - t24.time < 10000) && t24.price > 0) return t24.price;
    const now = Date.now();
    if (tickerCache.data[symbol] && (now - tickerCache.data[symbol].lastUpdate < maxAgeMs)) return tickerCache.data[symbol].price;
    if (isRateLimited() && wsData) return wsData.price;
    try {
        const ticker = await binanceApi.get(`/fapi/v1/ticker/price?symbol=${symbol}`, { _apiPriority: 'HIGH' });
        const price = parseFloat(ticker.data.price);
        tickerCache.data[symbol] = { price, lastUpdate: now };
        return price;
    } catch (e) {
        if (wsData) return wsData.price;
        if (tickerCache.data[symbol]) return tickerCache.data[symbol].price;
        throw e;
    }
}

const leverageSetCache = new Set();
async function setLeverageIfNeeded(botInst, symbol, maxLeverage) {
    const key = `${botInst.id}_${symbol}_${maxLeverage}`;
    if (leverageSetCache.has(key)) return;
    try {
        await binancePrivate(botInst, '/fapi/v1/leverage', 'POST', { symbol, leverage: maxLeverage }, 'HIGH');
        leverageSetCache.add(key);
    } catch (e) {
        try {
            recordApiRequest('/fapi/v1/leverage(ccxt)', 1);
            await botInst.exchange.setLeverage(maxLeverage, getCcxtSymbol(botInst, symbol));
            leverageSetCache.add(key);
        } catch (err2) {
            if (err2.name === 'RateLimitExceeded' || err2.name === 'DDoSProtection' || err2.message?.includes('429') || err2.message?.includes('418')) handleRateLimit(429, null, null);
        }
    }
}

function savePositionsToFile() {
    try {
        const data = Array.from(bot.botActivePositions.entries()).filter(([, pos]) => pos && pos.isBotOpened === true);
        fs.writeFileSync(POSITIONS_FILE, JSON.stringify(data, null, 2), 'utf-8');
    } catch (e) { console.error("Lỗi khi ghi vị thế vào positions.json:", e.message); }
}

function loadPositionsFromFile() {
    try {
        if (!fs.existsSync(POSITIONS_FILE)) return;
        const data = JSON.parse(fs.readFileSync(POSITIONS_FILE, 'utf-8'));
        if (!Array.isArray(data)) return;
        const filtered = data.filter(([, pos]) => pos && pos.isBotOpened === true);
        filtered.forEach(([, pos]) => {
            if (pos.createdAt) pos.createdAt = Number(pos.createdAt);
            if (!Array.isArray(pos.fundingHistory)) pos.fundingHistory = [];
            if (pos.modeName === 'trend') {
                if (!pos.currentSt1mVal || pos.currentSt1mVal <= 0) pos.currentSt1mVal = parseFloat(pos.indicatorSnapshot?.st1m || 0);
                if (!pos.currentSt1mDir) pos.currentSt1mDir = pos.side === 'LONG' ? 1 : -1;
            }
        });
        bot.botActivePositions = new Map(filtered);
        bot.botActivePositions.forEach(p => {
            if (p.modeName === 'trend' && p.symbol) subscribeActivePositionKline1m(p.symbol);
            backfillFundingHistory(p);
        });
        recalculateAllActivePositions(bot);
        console.log(`📂 [LOAD POSITIONS] Đã nạp lại ${bot.botActivePositions.size} vị thế từ file positions.json`);
    } catch (e) { console.error("Lỗi khi đọc vị thế từ positions.json:", e.message); }
}

async function restorePositionsFromExchange(botInst) {
    try {
        const posRisk = await getCachedPositionRisk(botInst, 0, 'HIGH');
        if (!Array.isArray(posRisk)) return;
        const activeExchangePositions = posRisk.filter(p => Math.abs(parseFloat(p.positionAmt || 0)) > 0);
        if (activeExchangePositions.length === 0) return;
        let restoredCount = 0;
        const now = Date.now();
        for (const p of activeExchangePositions) {
            const sym = p.symbol;
            const side = p.positionSide || (parseFloat(p.positionAmt) > 0 ? 'LONG' : 'SHORT');
            const key = `${sym}_${side}`;
            if (isTargetRecentlyClosed(sym, side)) continue;
            const amt = Math.abs(parseFloat(p.positionAmt));
            const entryPrice = parseFloat(p.entryPrice || 0);
            const markPrice = parseFloat(p.markPrice || entryPrice);
            const leverage = parseFloat(p.leverage || 20) || 20;
            const margin = (amt * entryPrice) / leverage;

            if (botInst.botActivePositions.has(key)) {
                const existing = botInst.botActivePositions.get(key);
                existing.currentQty = amt;
                existing.livePrice = markPrice;
                existing.pnl = parseFloat(p.unRealizedProfit || 0);
                if (entryPrice > 0) existing.avgEntry = entryPrice;
                if (!Array.isArray(existing.fundingHistory)) existing.fundingHistory = [];
                backfillFundingHistory(existing);
                continue;
            }

            let detectedMode = 'vol';
            const oppSide = side === 'LONG' ? 'SHORT' : 'LONG';
            const hasOppActive = activeExchangePositions.some(x => x.symbol === sym && x.positionSide === oppSide);
            if (botInst.botSettings.scanNamesInput && botInst.botSettings.scanNamesInput.split(',').map(n => n.trim().toUpperCase()).some(n => sym.startsWith(n))) detectedMode = 'name';
            if (detectedMode === 'vol' && !hasOppActive) detectedMode = 'trend';

            let openTimestamp = now;
            if (!isRateLimited() && !isApiSoftThrottled(API_LOW_SOFT_LIMIT) && !isSoftWeightPaused()) {
                try {
                    const trades = await binancePrivate(botInst, '/fapi/v1/userTrades', 'GET', { symbol: sym, limit: 20 }, 'LOW');
                    const openSide = side === 'LONG' ? 'BUY' : 'SELL';
                    const openTrades = (Array.isArray(trades) ? trades : []).filter(t => t.positionSide === side && t.side === openSide);
                    if (openTrades.length > 0) openTimestamp = Number(openTrades[0].time) || now;
                } catch (errT) {}
            }

            const wsInfo = liveMarkPrices.get(sym);
            const posData = {
                symbol: sym, side, entryPrice, firstEntry: entryPrice, avgEntry: entryPrice, isBotOpened: true, botId: botInst.id,
                clientOrderId: `LUFFY_RESTORED_${side}_${sym}_${now}`.slice(0, 32), orderId: null,
                dcaAmCount: 0, dcaDuongCount: 0, dcaCount: 0, dcaType: 'DUONG', lastDcaType: 'DUONG', modeName: detectedMode,
                fundingRate: wsInfo?.fundingRate || 0, nextFundingTime: wsInfo?.nextFundingTime || 0, fundingHistory: [],
                isLockedAm: false, isHedge: hasOppActive && detectedMode === 'trend', hedgeTriggered: hasOppActive && detectedMode === 'trend',
                lockedTpPrice: undefined, indicatorSnapshot: null, volatilityInfo: '', currentSt1mVal: 0,
                currentSt1mDir: side === 'LONG' ? 1 : -1, st1mGapPct: 0, leverage, firstMargin: margin, currentMargin: margin,
                currentQty: amt, cumulativeQty: amt, cumulativeCost: amt * entryPrice, dcaHistory: [{ price: entryPrice, margin, type: 'RESTORED' }],
                pnl: parseFloat(p.unRealizedProfit || 0), profitPercent: 0, peakPrice: markPrice, peakNetPnL: 0, livePrice: markPrice,
                createdAt: openTimestamp, lastActionTime: now, lastDcaTime: now, lastCloseAttempt: 0, time: formatUtcPlus7Time(openTimestamp, false)
            };

            const dir = side === 'LONG' ? 1 : -1;
            posData.nextDcaAm = entryPrice * (1 - dir * ((botInst.botSettings.posDcaAm || 3.0) / 100));
            posData.nextDcaDuong = entryPrice * (1 + dir * (getEffectivePosDcaDuong(botInst, leverage, posData) / 100));
            posData.nextDcaAmMargin = calculateDcaAmMargin(botInst, posData);
            posData.nextDcaDuongMargin = calculateDcaDuongMargin(botInst, posData);
            posData.sl = calculateSlDetails(botInst, posData).targetSlPrice;
            posData.tp = calculateTpDcaDuongDetails(botInst, posData).targetTpPrice;

            botInst.botActivePositions.set(key, posData);
            await backfillFundingHistory(posData);
            if (detectedMode === 'trend') subscribeActivePositionKline1m(sym);
            restoredCount++;
            addBotLog(botInst, `🔄 [KHÔI PHỤC VỊ THẾ] Đã kết nối lại vị thế ${formatCoinName(sym)} ${side} [${detectedMode.toUpperCase()}] từ sàn (Margin: ${margin.toFixed(2)}$, Entry: ${formatPrice(entryPrice)})`, "open");
        }
        if (restoredCount > 0) {
            savePositionsToFile();
            recalculateAllActivePositions(botInst);
        }
    } catch (e) { console.error("Lỗi khi khôi phục vị thế từ sàn:", e.message); }
}

function saveSettingsToFile() {
    try { fs.writeFileSync(SETTINGS_FILE, JSON.stringify(bot.botSettings, null, 2), 'utf-8'); } catch (e) {}
}

function loadSettingsFromFile() {
    try {
        if (!fs.existsSync(SETTINGS_FILE)) return;
        const data = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf-8'));
        if (data) {
            bot.botSettings = parseNormalizedSettings(data, bot.botSettings);
            bot.botSettings.isRunning = false;
            updatePermanentBlacklist();
        }
    } catch (e) {}
}

function addBotLog(botInst, msg, type = 'open', throttleKey = null) {
    if (throttleKey) {
        const now = Date.now();
        if (now - (botInst.logThrottle.get(throttleKey) || 0) < 30000) return;
        botInst.logThrottle.set(throttleKey, now);
    }
    const time = new Date().toLocaleTimeString('vi-VN', { hour12: false });
    const logItem = { time, msg, type, botId: botInst.id };
    if (botInst.status.botLogs[0]?.isPinnedApiLog) botInst.status.botLogs.splice(1, 0, logItem);
    else botInst.status.botLogs.unshift(logItem);
    if (botInst.status.botLogs.length > 200) botInst.status.botLogs.pop();
    sharedState.masterLogs.unshift({ time, msg: `[${botInst.id}] ${msg}`, type });
    if (sharedState.masterLogs.length > 400) sharedState.masterLogs.pop();
    console.log(`[${time}][${botInst.id}][${type.toUpperCase()}] ${msg.replace(/<[^>]*>/g, '')}`);
}

async function binancePrivate(botInst, endpoint, method = 'GET', data = {}, priority = 'NORMAL') {
    if (isRateLimited() && priority !== 'HIGH') {
        throw new Error(`Đang bị Rate Limit (${lastRateLimitStatus}), thời gian chờ còn lại: ${Math.ceil(Math.max(1000, rateLimitBannedUntil - Date.now()) / 1000)}s`);
    }
    try {
        const timestamp = Date.now() + botInst.timestampOffset;
        const query = new URLSearchParams({ ...data, timestamp, recvWindow: 60000 }).toString();
        const signature = crypto.createHmac('sha256', SECRET_KEY).update(query).digest('hex');
        const response = await botInst.binanceApi({ method, url: `${endpoint}?${query}&signature=${signature}`, _apiPriority: priority });
        const w = parseInt(response.headers?.['x-mbx-used-weight-1m'], 10);
        if (!isNaN(w)) {
            binanceUsedWeight1m = { weight: w, time: Date.now() };
            if (w > 1950) softWeightPausedUntil = Math.max(softWeightPausedUntil, Date.now() + 5000);
        }
        return response.data;
    } catch (e) {
        if (e.response?.status === 429 || e.response?.status === 418) handleRateLimit(e.response.status, e.response?.headers, e.response?.data);
        if (e.response?.data?.code === -1021) {
            try {
                const t = await axios.get('https://fapi.binance.com/fapi/v1/time', { timeout: 5000, httpsAgent: binanceHttpsAgent });
                botInst.timestampOffset = t.data.serverTime - Date.now();
                return binancePrivate(botInst, endpoint, method, data, priority);
            } catch (errT) {}
        }
        throw e;
    }
}

function isTimeoutOrNetworkErr(err) {
    const code = err?.code || '', msg = String(err?.message || '').toLowerCase();
    return ['ECONNABORTED', 'ETIMEDOUT', 'ECONNRESET', 'EPIPE'].includes(code) || msg.includes('timeout') || msg.includes('exceeded') || msg.includes('socket hang up') || msg.includes('network');
}

function isError4105(err) {
    const errCode = err?.response?.data?.code ?? err?.code ?? '';
    const errMsg = err?.response?.data?.msg || err?.message || String(err || '');
    return Number(errCode) === -4105 || Number(errCode) === 4105 || /\b-?4105\b/.test(errMsg);
}

function checkAndAddBlacklist(symbol, durationMs = 5 * 60 * 1000) {
    const newExpiry = Date.now() + durationMs;
    if (newExpiry > (sharedState.blackList[symbol] || 0)) sharedState.blackList[symbol] = newExpiry;
}

async function placeMarketOrderReliable(botInst, symbol, orderSide, positionSide, qtyStr, clientOrderId = null, isClose = false) {
    const params = { symbol, side: orderSide, positionSide, type: 'MARKET', quantity: qtyStr };
    if (clientOrderId) params.newClientOrderId = clientOrderId;
    let lastErr = null;
    for (let retry = 0; retry < 2; retry++) {
        try {
            const directRes = await binancePrivate(botInst, '/fapi/v1/order', 'POST', params, 'HIGH');
            if (directRes && directRes.orderId) return { id: directRes.orderId, average: parseFloat(directRes.avgPrice || 0), price: parseFloat(directRes.price || 0), info: directRes };
        } catch (err) {
            lastErr = err;
            const errMsg = err?.response?.data?.msg || err?.message || String(err);
            if (isClose && (errMsg.includes('2022') || errMsg.includes('ReduceOnly') || errMsg.includes('Order would immediately trigger'))) return { alreadyClosed: true };
            if (isError4105(err)) throw err;
            if (isTimeoutOrNetworkErr(err)) {
                if (clientOrderId) {
                    try {
                        const existing = await binancePrivate(botInst, '/fapi/v1/order', 'GET', { symbol, origClientOrderId: clientOrderId }, 'HIGH');
                        if (existing?.orderId && (existing.status === 'FILLED' || existing.status === 'PARTIALLY_FILLED')) {
                            return { id: existing.orderId, average: parseFloat(existing.avgPrice || 0), price: parseFloat(existing.price || 0), info: existing };
                        }
                    } catch (e) {}
                } else if (isClose) {
                    try {
                        const posRisk = await getCachedPositionRisk(botInst, 0, 'HIGH');
                        const realP = (posRisk || []).find(p => p.symbol === symbol && p.positionSide === positionSide);
                        if (!realP || Math.abs(parseFloat(realP.positionAmt || 0)) === 0) return { alreadyClosed: true };
                    } catch (e) {}
                }
                await new Promise(r => setTimeout(r, 350));
                continue;
            }
            break;
        }
    }
    try {
        const extraParams = { positionSide };
        if (clientOrderId) extraParams.newClientOrderId = clientOrderId;
        recordApiRequest('/fapi/v1/order(ccxt)', 1);
        return await botInst.exchange.createOrder(getCcxtSymbol(botInst, symbol), 'MARKET', orderSide, parseFloat(qtyStr), undefined, extraParams);
    } catch (ccxtErr) {
        if (ccxtErr.name === 'RateLimitExceeded' || ccxtErr.name === 'DDoSProtection' || ccxtErr.message?.includes('429') || ccxtErr.message?.includes('418')) {
            handleRateLimit(ccxtErr.message?.includes('418') ? 418 : 429, null, null);
        }
        throw (lastErr || ccxtErr);
    }
}

setInterval(() => {
    const now = Date.now();
    for (const symbol in sharedState.blackList) if (now > sharedState.blackList[symbol]) delete sharedState.blackList[symbol];
    for (const [k, exp] of recentlyClosedTargets.entries()) if (now > exp) recentlyClosedTargets.delete(k);
}, 2000);

async function cleanRemainingDustPosition(botInst, symbol, side) {
    setTimeout(async () => {
        for (let attempt = 0; attempt < 4; attempt++) {
            try {
                await new Promise(r => setTimeout(r, 600 * (attempt + 1)));
                const realP = (await getCachedPositionRisk(botInst, 0, 'HIGH') || []).find(p => p.symbol === symbol && p.positionSide === side);
                if (!realP) break;
                const remainAmt = Math.abs(parseFloat(realP.positionAmt || 0));
                if (remainAmt <= 0) break;
                const info = sharedState.exchangeInfo?.[symbol];
                let cleanQty = remainAmt, cleanQtyStr = String(remainAmt);
                if (info) {
                    const inv = 1 / info.stepSize;
                    cleanQtyStr = (Math.floor((remainAmt * inv) + 1e-7) / inv).toFixed(info.quantityPrecision);
                    cleanQty = parseFloat(cleanQtyStr);
                }
                if (cleanQty <= 0) break;
                await placeMarketOrderReliable(botInst, symbol, side === 'LONG' ? 'SELL' : 'BUY', side, cleanQtyStr, null, true);
            } catch (e) {}
        }
    }, 300);
}

function scheduleCloseVerificationAndRetry(botInst, targets, reasonStr = '', attempt = 1) {
    if (!Array.isArray(targets) || targets.length === 0) return;
    targets.forEach(t => { if (t?.symbol && t?.side) markTargetRecentlyClosed(t.symbol, t.side, 35000); });
    setTimeout(async () => {
        try {
            const posRisk = await getCachedPositionRisk(botInst, 0, 'HIGH') || [];
            if (!Array.isArray(posRisk) || posRisk.length === 0) return;
            const stillOpenTargets = [];
            await Promise.all(targets.map(async (t) => {
                if (!t?.symbol || !t?.side) return;
                const realP = posRisk.find(p => p.symbol === t.symbol && p.positionSide === t.side && Math.abs(parseFloat(p.positionAmt || 0)) > 0);
                if (!realP) return;
                const remainAmt = Math.abs(parseFloat(realP.positionAmt));
                const info = sharedState.exchangeInfo?.[t.symbol];
                let closeQtyNum = remainAmt, closeQtyStr = String(remainAmt);
                if (info) {
                    const inv = 1 / info.stepSize;
                    closeQtyStr = (Math.floor((remainAmt * inv) + 1e-7) / inv).toFixed(info.quantityPrecision);
                    closeQtyNum = parseFloat(closeQtyStr);
                }
                if (closeQtyNum <= 0) return;
                stillOpenTargets.push(t);
                addBotLog(botInst, `🔄 [KIỂM TRA 5S - ĐÓNG LẠI] ${formatCoinName(t.symbol)} ${t.side} vẫn còn ${remainAmt} trên sàn (${reasonStr}). Đang gửi lệnh đóng lại (Lần ${attempt})!`, "warn");
                try {
                    await placeMarketOrderReliable(botInst, t.symbol, t.side === 'LONG' ? 'SELL' : 'BUY', t.side, closeQtyStr, null, true);
                } catch (errRetry) {
                    addBotLog(botInst, `⚠️ [LỖI ĐÓNG LẠI 5S] ${formatCoinName(t.symbol)} ${t.side}: ${errRetry?.response?.data?.msg || errRetry?.message || String(errRetry)}`, "error");
                }
            }));
            if (stillOpenTargets.length > 0 && attempt < 6) scheduleCloseVerificationAndRetry(botInst, stillOpenTargets, reasonStr, attempt + 1);
        } catch (e) {
            if (attempt < 6) scheduleCloseVerificationAndRetry(botInst, targets, reasonStr, attempt + 1);
        }
    }, 5000);
}

const closeQueue = [];
let isProcessingCloseQueue = false;

async function processCloseQueue() {
    if (isProcessingCloseQueue) return;
    isProcessingCloseQueue = true;
    while (closeQueue.length > 0) {
        if (isRateLimited()) await new Promise(r => setTimeout(r, 1500));
        try { await closeQueue.shift()(); } catch (e) { console.error("Lỗi khi xử lý hàng chờ đóng vị thế:", e.message); }
        if (closeQueue.length > 0) await new Promise(r => setTimeout(r, 250));
    }
    isProcessingCloseQueue = false;
}

function queueClosePosition(botInst, b, markP, reasonStr) {
    const key = `${b.symbol}_${b.side}`, now = Date.now();
    if (b.isClosing || (b.lastCloseAttempt && now - b.lastCloseAttempt < 8000)) return;
    b.isClosing = true;
    b.lastCloseAttempt = now;
    botInst.isProcessingDCA.add(key);
    checkAndAddBlacklist(b.symbol);
    markTargetRecentlyClosed(b.symbol, b.side, 35000);

    closeQueue.push(async () => {
        try {
            const res = await executeClosePositionAndLog(botInst, b, markP, reasonStr, false);
            if (res?.success) {
                botInst.botActivePositions.delete(key);
                unsubscribeInactivePositionKline1m(b.symbol);
                savePositionsToFile();
                checkAndAddBlacklist(b.symbol);
            } else {
                b.isClosing = false;
                b.lastCloseAttempt = Date.now() + 2000;
            }
            scheduleCloseVerificationAndRetry(botInst, [{ symbol: b.symbol, side: b.side }], reasonStr, 1);
        } catch (e) {
            b.isClosing = false;
            b.lastCloseAttempt = Date.now() + 2000;
            scheduleCloseVerificationAndRetry(botInst, [{ symbol: b.symbol, side: b.side }], reasonStr, 1);
        } finally {
            botInst.isProcessingDCA.delete(key);
        }
    });
    processCloseQueue();
}

function queueClosePairPositions(botInst, b1, markP1, reasonStr1, b2, markP2, reasonStr2) {
    const now = Date.now();
    for (const b of [b1, b2]) {
        if (!b) continue;
        if (b.isClosing || (b.lastCloseAttempt && now - b.lastCloseAttempt < 8000)) return;
        b.isClosing = true;
        b.lastCloseAttempt = now;
        botInst.isProcessingDCA.add(`${b.symbol}_${b.side}`);
        checkAndAddBlacklist(b.symbol);
        markTargetRecentlyClosed(b.symbol, b.side, 35000);
    }

    closeQueue.push(async () => {
        const closeOneLeg = async (bLeg, markPLeg, reasonLeg) => {
            if (!bLeg) return null;
            try {
                const res = await executeClosePositionAndLog(botInst, bLeg, markPLeg, reasonLeg, true);
                if (res?.success) {
                    botInst.botActivePositions.delete(`${bLeg.symbol}_${bLeg.side}`);
                    unsubscribeInactivePositionKline1m(bLeg.symbol);
                } else {
                    bLeg.isClosing = false;
                    bLeg.lastCloseAttempt = Date.now() + 2000;
                }
                return res;
            } catch (e) {
                bLeg.isClosing = false;
                bLeg.lastCloseAttempt = Date.now() + 2000;
                return null;
            } finally {
                botInst.isProcessingDCA.delete(`${bLeg.symbol}_${bLeg.side}`);
            }
        };

        const [res1, res2] = await Promise.all([closeOneLeg(b1, markP1, reasonStr1), closeOneLeg(b2, markP2, reasonStr2)]);
        savePositionsToFile();
        const sym = b1 ? b1.symbol : (b2 ? b2.symbol : '');
        checkAndAddBlacklist(sym);

        const verifyTargets = [b1, b2].filter(Boolean).map(x => ({ symbol: x.symbol, side: x.side }));
        scheduleCloseVerificationAndRetry(botInst, verifyTargets, reasonStr1 || 'CHỐT CẶP', 1);

        const longPos = b1?.side === 'LONG' ? b1 : (b2?.side === 'LONG' ? b2 : null);
        const shortPos = b1?.side === 'SHORT' ? b1 : (b2?.side === 'SHORT' ? b2 : null);
        const resLong = b1?.side === 'LONG' ? res1 : (b2?.side === 'LONG' ? res2 : null);
        const resShort = b1?.side === 'SHORT' ? res1 : (b2?.side === 'SHORT' ? res2 : null);
        const longPnl = resLong ? resLong.finalPnL : 0;
        const shortPnl = resShort ? resShort.finalPnL : 0;
        const totalPairNetPnL = longPnl + shortPnl;
        const logTag = totalPairNetPnL >= 0 ? "tp" : "sl";
        const peakStr = `[L: ${longPos?.peakPrice ? formatPrice(longPos.peakPrice) : '--'}, S: ${shortPos?.peakPrice ? formatPrice(shortPos.peakPrice) : '--'}]`;
        const lockStr = `[L: ${longPos?.lockedTpPrice ? formatPrice(longPos.lockedTpPrice) : '--'}, S: ${shortPos?.lockedTpPrice ? formatPrice(shortPos.lockedTpPrice) : '--'}]`;

        addBotLog(botInst, `🔒 [CHỐT CẶP ${logTag.toUpperCase()} | ${reasonStr1}] ${formatCoinName(sym)} | [${(b1?.modeName || b2?.modeName || 'vol').toUpperCase()}] | Long PnL: ${formatPnlYellow(longPnl)} | Short PnL: ${formatPnlYellow(shortPnl)} | Margin: ${((res1?.margin || 0) + (res2?.margin || 0)).toFixed(2)}$ | Fee: ${((res1?.fee || 0) + (res2?.fee || 0)).toFixed(2)}$ | FD: ${((res1?.fd || 0) + (res2?.fd || 0)).toFixed(2)}$ | Net PnL: ${formatPnlYellow(totalPairNetPnL)} | Đỉnh/Đáy: ${peakStr} | Giá Lock: ${lockStr} | Giá chốt: ${formatPrice(markP1)}`, logTag);
    });
    processCloseQueue();
}

async function executeClosePositionAndLog(botInst, b, markP, reasonStr, isPairClose = false) {
    let finalPnL = 0, orderClosedSuccessfully = false;
    const marginUsed = b.currentMargin || b.firstMargin || 0;
    checkAndAddBlacklist(b.symbol);
    markTargetRecentlyClosed(b.symbol, b.side, 35000);
    sharedState.lastClosedMargin[`${b.symbol}_${b.side}`] = marginUsed;

    try {
        const posRisk = await getCachedPositionRisk(botInst, 0, 'HIGH') || [];
        const realP = posRisk.find(p => p.symbol === b.symbol && p.positionSide === b.side && Math.abs(parseFloat(p.positionAmt)) > 0);
        let rawExchangeAmt = realP ? Math.abs(parseFloat(realP.positionAmt)) : ((!Array.isArray(posRisk) || posRisk.length === 0) ? (b.currentQty || 0) : 0);

        if (rawExchangeAmt > 0) {
            const info = sharedState.exchangeInfo?.[b.symbol];
            let closeQtyNum = rawExchangeAmt, closeQtyStr = String(rawExchangeAmt);
            if (info) {
                const inv = 1 / info.stepSize;
                closeQtyStr = (Math.floor((rawExchangeAmt * inv) + 1e-7) / inv).toFixed(info.quantityPrecision);
                closeQtyNum = parseFloat(closeQtyStr);
            }
            if (closeQtyNum <= 0) orderClosedSuccessfully = true;
            else {
                try {
                    await placeMarketOrderReliable(botInst, b.symbol, b.side === 'LONG' ? 'SELL' : 'BUY', b.side, closeQtyStr, null, true);
                    orderClosedSuccessfully = true;
                } catch (err) {
                    addBotLog(botInst, `⚠️ Lỗi gửi lệnh Market đóng ${formatCoinName(b.symbol)} ${b.side}: ${err?.response?.data?.msg || err?.message || String(err)}`, "warn");
                    return { success: false, finalPnL: 0, margin: marginUsed, fee: 0, fd: 0 };
                }
            }
        } else {
            orderClosedSuccessfully = true;
        }
    } catch (e) {
        addBotLog(botInst, `❌ Thất bại khi đóng vị thế sàn ${formatCoinName(b.symbol)}: ${e?.response?.data?.msg || e?.message || String(e)}`, "error");
        return { success: false, finalPnL: 0, margin: marginUsed, fee: 0, fd: 0 };
    }

    if (!orderClosedSuccessfully) return { success: false, finalPnL: 0, margin: marginUsed, fee: 0, fd: 0 };
    cleanRemainingDustPosition(botInst, b.symbol, b.side);

    const feeAndFd = calculatePositionFeeAndFunding(botInst, b, markP);
    const feeVal = feeAndFd.estimatedFee, fdVal = feeAndFd.accumulatedFunding, fdLossVal = feeAndFd.fundingLossTotal;
    const tradeKey = `${b.symbol}_${b.side}`;
    const cachedTrade = recentTradePnL.get(tradeKey);

    if (cachedTrade && (Date.now() - cachedTrade.time < 15000)) {
        finalPnL = cachedTrade.realizedPnl - cachedTrade.commission;
        recentTradePnL.delete(tradeKey);
    } else {
        try {
            await new Promise(r => setTimeout(r, 300));
            const trades = await binancePrivate(botInst, '/fapi/v1/userTrades', 'GET', { symbol: b.symbol, limit: 5 }, 'HIGH');
            const closeSide = b.side === 'LONG' ? 'SELL' : 'BUY';
            const nowServer = Date.now() + botInst.timestampOffset;
            const matchingTrades = (trades || []).filter(t => t.positionSide === b.side && (t.side === closeSide || (b.side === 'LONG' ? !t.buyer : t.buyer)) && (nowServer - t.time) < 60000);
            if (matchingTrades.length > 0) finalPnL = matchingTrades.reduce((sum, t) => sum + parseFloat(t.realizedPnl) - parseFloat(t.commission || 0), 0);
            else finalPnL = (b.side === 'LONG' ? (markP - b.avgEntry) * b.currentQty : (b.avgEntry - markP) * b.currentQty) - feeVal - fdLossVal;
        } catch (errTrade) {
            finalPnL = (b.side === 'LONG' ? (markP - b.avgEntry) * b.currentQty : (b.avgEntry - markP) * b.currentQty) - feeVal - fdLossVal;
        }
    }

    sharedState.lastClosedPnl[tradeKey] = finalPnL;
    botInst.status.botClosedCount++;
    botInst.status.botPnLClosed += finalPnL;

    let modeKey = b.modeName || 'vol';
    if (modeKey === 'fd') modeKey = 'funding';
    if (!sharedState.modeStats[modeKey]) sharedState.modeStats[modeKey] = { open: 0, closed: 0, winCount: 0, winPnl: 0, lossCount: 0, lossPnl: 0, pnl: 0 };
    const st = sharedState.modeStats[modeKey];
    st.closed = (st.closed || 0) + 1;
    if (modeKey === 'trend') {
        if (b.isHedge || b.hedgeTriggered) st.closedHedge = (st.closedHedge || 0) + 1;
        else st.closedNoHedge = (st.closedNoHedge || 0) + 1;
    }
    st.pnl = (st.pnl || 0) + finalPnL;
    if (finalPnL >= 0) {
        st.winCount = (st.winCount || 0) + 1;
        st.winPnl = (st.winPnl || 0) + finalPnL;
        botInst.status.pnlGain = (botInst.status.pnlGain || 0) + finalPnL;
    } else {
        st.lossCount = (st.lossCount || 0) + 1;
        st.lossPnl = (st.lossPnl || 0) + finalPnL;
        botInst.status.pnlLoss = (botInst.status.pnlLoss || 0) + finalPnL;
    }

    if (!isPairClose) {
        const logType = finalPnL >= 0 ? "tp" : "sl";
        const pnlFormatted = formatPnlYellow(finalPnL);
        addBotLog(botInst, `🔒 [CHỐT ĐƠN ${logType.toUpperCase()} | ${reasonStr}] ${formatCoinName(b.symbol)} ${b.side} | [${(b.modeName || 'vol').toUpperCase()}] | PnL: ${pnlFormatted} | Margin: ${marginUsed.toFixed(2)}$ | Fee: ${feeVal.toFixed(2)}$ | FD: ${fdVal >= 0 ? '+' : ''}${fdVal.toFixed(2)}$ | Net PnL: ${pnlFormatted} | Đỉnh/Đáy: ${b.peakPrice ? formatPrice(b.peakPrice) : '--'} | Giá Lock: ${b.lockedTpPrice ? formatPrice(b.lockedTpPrice) : '--'} | Entry: ${formatPrice(b.avgEntry)} | Giá chốt: ${formatPrice(markP)}`, logType);
    }

    binancePrivate(botInst, '/fapi/v1/openOrders', 'GET', { symbol: b.symbol }, 'LOW')
        .then(orders => {
            for (const o of (orders || []).filter(o => o.positionSide === b.side)) {
                binancePrivate(botInst, '/fapi/v1/order', 'DELETE', { symbol: b.symbol, orderId: o.orderId }, 'NORMAL').catch(() => {});
            }
        }).catch(() => {});

    return { success: true, finalPnL, margin: marginUsed, fee: feeVal, fd: fdVal };
}

async function panicCloseAll(botInst, reasonLog) {
    try {
        let posRisk = await getCachedPositionRisk(botInst, 0, 'HIGH') || [];
        let active = Array.isArray(posRisk) ? posRisk.filter(p => Math.abs(parseFloat(p.positionAmt)) > 0) : [];
        if (active.length === 0 && botInst.botActivePositions.size > 0) {
            active = Array.from(botInst.botActivePositions.values()).map(b => ({ symbol: b.symbol, positionSide: b.side, positionAmt: String(b.currentQty || 0), unRealizedProfit: String(b.pnl || 0), markPrice: String(b.livePrice || b.avgEntry || 0) })).filter(p => Math.abs(parseFloat(p.positionAmt)) > 0);
        }
        if (active.length === 0 && botInst.botActivePositions.size === 0) return { success: true, count: 0 };

        let count = 0;
        const verifyTargets = [];
        await Promise.all(active.map(async (p) => {
            const side = p.positionSide || (parseFloat(p.positionAmt) > 0 ? 'LONG' : 'SHORT');
            const qty = Math.abs(parseFloat(p.positionAmt));
            const key = `${p.symbol}_${side}`;
            checkAndAddBlacklist(p.symbol);
            markTargetRecentlyClosed(p.symbol, side, 35000);
            verifyTargets.push({ symbol: p.symbol, side });
            try {
                const info = sharedState.exchangeInfo?.[p.symbol];
                let cleanQty = qty, cleanQtyStr = String(qty);
                if (info) {
                    const inv = 1 / info.stepSize;
                    cleanQtyStr = (Math.floor((cleanQty * inv) + 1e-7) / inv).toFixed(info.quantityPrecision);
                    cleanQty = parseFloat(cleanQtyStr);
                }
                if (cleanQty > 0) {
                    await placeMarketOrderReliable(botInst, p.symbol, side === 'LONG' ? 'SELL' : 'BUY', side, cleanQtyStr, null, true);
                    cleanRemainingDustPosition(botInst, p.symbol, side);
                    count++;
                }
                const b = botInst.botActivePositions.get(key);
                if (b) {
                    const feeAndFd = calculatePositionFeeAndFunding(botInst, b, parseFloat(p.markPrice));
                    const finalPnL = parseFloat(p.unRealizedProfit || 0) - feeAndFd.estimatedFee - feeAndFd.fundingLossTotal;
                    sharedState.lastClosedPnl[key] = finalPnL;
                    botInst.status.botClosedCount++;
                    botInst.status.botPnLClosed += finalPnL;
                    let modeKey = b.modeName || 'vol';
                    if (modeKey === 'fd') modeKey = 'funding';
                    if (!sharedState.modeStats[modeKey]) sharedState.modeStats[modeKey] = { open: 0, closed: 0, winCount: 0, winPnl: 0, lossCount: 0, lossPnl: 0, pnl: 0 };
                    const st = sharedState.modeStats[modeKey];
                    st.closed = (st.closed || 0) + 1;
                    if (modeKey === 'trend') {
                        if (b.isHedge || b.hedgeTriggered) st.closedHedge = (st.closedHedge || 0) + 1;
                        else st.closedNoHedge = (st.closedNoHedge || 0) + 1;
                    }
                    st.pnl = (st.pnl || 0) + finalPnL;
                    if (finalPnL >= 0) { st.winCount = (st.winCount || 0) + 1; st.winPnl = (st.winPnl || 0) + finalPnL; botInst.status.pnlGain = (botInst.status.pnlGain || 0) + finalPnL; }
                    else { st.lossCount = (st.lossCount || 0) + 1; st.lossPnl = (st.lossPnl || 0) + finalPnL; botInst.status.pnlLoss = (botInst.status.pnlLoss || 0) + finalPnL; }
                    botInst.botActivePositions.delete(key);
                }
            } catch (err) {
                addBotLog(botInst, `⚠️ [LỖI ĐÓNG TOÀN BỘ ${formatCoinName(p.symbol)} ${side}] ${err?.response?.data?.msg || err?.message || String(err)}`, "error");
            }
        }));

        if (verifyTargets.length > 0) scheduleCloseVerificationAndRetry(botInst, verifyTargets, reasonLog, 1);
        botInst.botActivePositions.clear();
        activeKlineWsMap.forEach(ws => { try { ws.terminate(); } catch (e) {} });
        activeKlineWsMap.clear();
        liveKlines1m.clear();
        savePositionsToFile();
        addBotLog(botInst, `⚠️ [KÍCH HOẠT ĐÓNG TOÀN BỘ] Đã xử lý đóng ${count}/${active.length} vị thế (${reasonLog}).`, "warn");
        return { success: true, count };
    } catch (e) { return { success: false, msg: e.message }; }
}

async function priceMonitor(botInst) {
    if (!botInst.status.isReady || !botInst.botSettings.isRunning) return setTimeout(() => priceMonitor(botInst), 500);
    if (botInst.botActivePositions.size === 0) return setTimeout(() => priceMonitor(botInst), 1000);

    try {
        const now = Date.now();
        const posRisk = await getCachedPositionRisk(botInst, 3000, 'NORMAL');
        if (!Array.isArray(posRisk) || posRisk.length === 0) return setTimeout(() => priceMonitor(botInst), 500);

        for (let [key, b] of Array.from(botInst.botActivePositions.entries())) {
            if (b.isClosing || (b.lastCloseAttempt && now - b.lastCloseAttempt < 8000)) continue;
            if (b.isBotOpened !== true) { botInst.botActivePositions.delete(key); continue; }

            const realP = posRisk.find(p => `${p.symbol}_${p.positionSide}` === key && Math.abs(parseFloat(p.positionAmt)) > 0);
            const lockKey = `${b.symbol}_${b.side}`;

            if (realP) {
                b.missingCount = 0;
                const wsLive = liveMarkPrices.get(b.symbol);
                const markP = (wsLive && (now - wsLive.time < 5000)) ? wsLive.price : parseFloat(realP.markPrice);
                b.currentQty = Math.abs(parseFloat(realP.positionAmt));
                b.livePrice = markP;
                const currentAvgEntry = parseFloat(realP.entryPrice) > 0 ? parseFloat(realP.entryPrice) : (b.avgEntry || b.firstEntry);
                b.avgEntry = currentAvgEntry;
                b.pnl = parseFloat(realP.unRealizedProfit);

                updatePositionFundingState(b);

                if (b.side === 'LONG') {
                    b.peakPrice = Math.max(b.peakPrice || b.firstEntry || markP, markP);
                    b.profitPercent = ((markP - currentAvgEntry) / currentAvgEntry) * 100;
                } else {
                    b.peakPrice = Math.min(b.peakPrice || b.firstEntry || markP, markP);
                    b.profitPercent = ((currentAvgEntry - markP) / currentAvgEntry) * 100;
                }

                const netDetails = getPairNetPnLDetails(botInst, b, markP);
                b.peakNetPnL = Math.max(b.peakNetPnL !== undefined ? b.peakNetPnL : -999999, netDetails.pairNetPnL);

                if (String(b.modeName || '').toLowerCase() === 'trend' && !b.isClosing) {
                    subscribeActivePositionKline1m(b.symbol);
                    const oppSideTrend = b.side === 'LONG' ? 'SHORT' : 'LONG';
                    const oppPosTrend = botInst.botActivePositions.get(`${b.symbol}_${oppSideTrend}`);
                    const hasTrendHedgeOpened = b.hedgeTriggered || b.isHedge || (oppPosTrend && oppPosTrend.isBotOpened);

                    if (botInst.botSettings.enableTrendTimeLimit && !hasTrendHedgeOpened) {
                        const limitMinutes = parseFloat(botInst.botSettings.trendLimitMinutes);
                        const posCreatedAt = Number(b.createdAt) || 0;
                        if (limitMinutes > 0 && posCreatedAt > 0 && (now - posCreatedAt) >= limitMinutes * 60000) {
                            const slLimitMult = parseFloat(botInst.botSettings.trendLimitSl);
                            if (!isNaN(slLimitMult)) {
                                const thresholdPnl = (b.firstMargin || 1) * slLimitMult;
                                if (b.pnl >= thresholdPnl) {
                                    queueClosePosition(botInst, b, markP, `HẾT HẠN THỜI GIAN ${limitMinutes}P (PnL ${b.pnl.toFixed(2)}$ >= Ngưỡng ${thresholdPnl.toFixed(2)}$)`);
                                    continue;
                                }
                            }
                        }
                    }

                    let stVal = parseFloat(b.currentSt1mVal || b.indicatorSnapshot?.st1m || 0);
                    if (stVal <= 0 && b.indicatorSnapshot?.st1m) stVal = parseFloat(b.indicatorSnapshot.st1m);
                    if (stVal > 0) {
                        b.currentSt1mVal = stVal;
                        const gapPct = b.side === 'LONG' ? ((markP - stVal) / stVal) * 100 : ((stVal - markP) / stVal) * 100;
                        b.st1mGapPct = gapPct;
                        const isSt1mReversed = b.side === 'LONG' ? (markP <= stVal) : (markP >= stVal);
                        if (!botInst.botSettings.enableTrendHedge && isSt1mReversed) {
                            queueClosePosition(botInst, b, markP, `SUPERTREND 1M ĐẢO CHIỀU (Biên độ ST: ${gapPct.toFixed(2)}%) - CẮT LỆNH NGAY (HEDGE TẮT)`);
                            continue;
                        }
                    }

                    if (botInst.botSettings.enableTrendHedge && !b.hedgeTriggered && !b.isHedge) {
                        const effectiveDcaDuongPct = getEffectivePosDcaDuong(botInst, b.leverage || 50, b);
                        const isAdverse = b.side === 'LONG'
                            ? ((b.firstEntry - markP) / b.firstEntry) * 100 >= effectiveDcaDuongPct
                            : ((markP - b.firstEntry) / b.firstEntry) * 100 >= effectiveDcaDuongPct;
                        if (isAdverse && !botInst.botActivePositions.has(`${b.symbol}_${oppSideTrend}`)) {
                            b.hedgeTriggered = true;
                            const hedgeMargin = (b.firstMargin || 1) * (botInst.botSettings.heSoDcaDuong || 2.0);
                            addBotLog(botInst, `🛡️ [TREND HEDGE] Vị thế ${b.symbol} ${b.side} đi ngược >= ${effectiveDcaDuongPct.toFixed(1)}%. Mở vị thế đối ứng ${oppSideTrend}!`, "warn");
                            openPosition(botInst, b.symbol, { margin: hedgeMargin, isHedge: true }, oppSideTrend, null, hedgeMargin, markP, 'trend', '| HEDGE ĐỐI ỨNG');
                        }
                    }
                }

                const totalDcaCount = (b.dcaAmCount || 0) + (b.dcaDuongCount || 0);
                if (botInst.botSettings.lockDcaAmMode) {
                    if ((b.dcaDuongCount || 0) >= 1) {
                        const oppPos = botInst.botActivePositions.get(`${b.symbol}_${b.side === 'LONG' ? 'SHORT' : 'LONG'}`);
                        if (oppPos) oppPos.isLockedAm = true;
                    }
                    if (totalDcaCount > 1 && b.pnl < 0) b.isLockedAm = true;
                }

                const currentDcaMode = (b.pnl < 0 || (b.dcaAmCount || 0) > 0) ? 'AM' : 'DUONG';
                b.dcaType = currentDcaMode;

                const posDcaAm = botInst.botSettings.posDcaAm || 3.0;
                const posDcaDuong = getEffectivePosDcaDuong(botInst, b.leverage || 50, b);
                const tpDcaAmPct = botInst.botSettings.tpDcaAm || 10.0;
                const dir = b.side === 'LONG' ? 1 : -1;
                const firstE = b.firstEntry || currentAvgEntry;

                b.nextDcaAm = firstE * (1 - dir * (((b.dcaAmCount || 0) + 1) * posDcaAm / 100));
                b.nextDcaDuong = firstE * (1 + dir * (((b.dcaDuongCount || 0) + 1) * posDcaDuong / 100));
                b.nextDcaAmMargin = calculateDcaAmMargin(botInst, b);
                b.nextDcaDuongMargin = calculateDcaDuongMargin(botInst, b);
                const slDetails = calculateSlDetails(botInst, b);
                b.sl = slDetails.targetSlPrice;
                savePositionsToFile();

                if (botInst.botSettings.enableEarlySL && (b.dcaDuongCount || 0) >= 1) {
                    const earlySlTarget = b.side === 'LONG' ? (currentAvgEntry + b.firstEntry * 0.007) : (currentAvgEntry - b.firstEntry * 0.007);
                    if (b.side === 'LONG' ? (markP <= earlySlTarget) : (markP >= earlySlTarget)) {
                        const oppPos = botInst.botActivePositions.get(`${b.symbol}_${b.side === 'LONG' ? 'SHORT' : 'LONG'}`);
                        const reasonEarly = `CẮT LỖ SỚM DCA DƯƠNG CHẠM AVG ENTRY (${formatPrice(earlySlTarget)})`;
                        if (oppPos && !oppPos.isClosing) queueClosePairPositions(botInst, b, markP, reasonEarly, oppPos, oppPos.livePrice || markP, `CẮT LỖ SỚM THEO CẶP (${b.symbol})`);
                        else queueClosePosition(botInst, b, markP, reasonEarly);
                        continue;
                    }
                }

                if (currentDcaMode === 'AM') {
                    const targetTpPrice = currentAvgEntry + dir * (b.firstEntry * (tpDcaAmPct / 100));
                    if ((b.side === 'LONG' ? (markP >= targetTpPrice) : (markP <= targetTpPrice)) && netDetails.pairNetPnL >= 0) {
                        queueClosePosition(botInst, b, markP, "CHỐT TP DCA ÂM");
                        continue;
                    }
                    if (b.side === 'SHORT' && markP >= b.firstEntry * 2.01) {
                        queueClosePosition(botInst, b, markP, `CẮT LỖ SL PHÒNG HỘ 101% ENTRY (${formatPrice(b.firstEntry * 2.01)})`);
                        continue;
                    }
                }

                if (currentDcaMode === 'DUONG') {
                    const oppSide = b.side === 'LONG' ? 'SHORT' : 'LONG';
                    const oppPos = botInst.botActivePositions.get(`${b.symbol}_${oppSide}`);
                    const hasHedgeOpened = b.modeName === 'trend' && (b.hedgeTriggered || b.isHedge || (oppPos && oppPos.isBotOpened));
                    let tpDcaDuongPct = botInst.botSettings.tpDcaDuong || 10.0;
                    if (b.modeName === 'trend' && !hasHedgeOpened && botInst.botSettings.trendTpDcaDuong !== undefined && !isNaN(parseFloat(botInst.botSettings.trendTpDcaDuong))) {
                        tpDcaDuongPct = parseFloat(botInst.botSettings.trendTpDcaDuong);
                    }
                    const minPnlHeSo = getEffectiveMinPnlTpDcaDuong(botInst, b);
                    let baseMargin = b.firstMargin || 1;
                    if (b.modeName === 'trend' && hasHedgeOpened) {
                        if (b.isHedge && oppPos) baseMargin = oppPos.firstMargin || b.firstMargin || 1;
                        else if (oppPos && oppPos.isHedge) baseMargin = b.firstMargin || 1;
                        else if (oppPos && oppPos.createdAt && b.createdAt) baseMargin = (b.createdAt <= oppPos.createdAt) ? (b.firstMargin || 1) : (oppPos.firstMargin || 1);
                    }
                    const minPnlTp = baseMargin * minPnlHeSo;
                    const baseTpPrice = calculatePriceForTargetNetPnL(botInst, b, minPnlTp, markP);
                    const peak = b.peakPrice || b.firstEntry || markP;
                    const peakTpPrice = dir === 1 ? (peak * (1 - tpDcaDuongPct / 100)) : (peak * (1 + tpDcaDuongPct / 100));
                    const satisfiesPnlAndOffset = dir === 1 ? (peakTpPrice >= baseTpPrice) : (peakTpPrice <= baseTpPrice);
                    const predNetAtPeakTp = getPairNetPnLDetails(botInst, b, peakTpPrice).pairNetPnL;

                    if (b.lockedTpPrice !== undefined && (getPairNetPnLDetails(botInst, b, b.lockedTpPrice).pairNetPnL < minPnlTp || !satisfiesPnlAndOffset)) {
                        b.lockedTpPrice = undefined;
                    }
                    if (satisfiesPnlAndOffset && predNetAtPeakTp >= minPnlTp) {
                        if (b.lockedTpPrice === undefined || (b.side === 'LONG' ? peakTpPrice > b.lockedTpPrice : peakTpPrice < b.lockedTpPrice)) {
                            b.lockedTpPrice = peakTpPrice;
                        }
                    }
                    if (b.lockedTpPrice !== undefined && (b.side === 'LONG' ? (markP <= b.lockedTpPrice) : (markP >= b.lockedTpPrice))) {
                        const realOpp = posRisk.find(p => p.symbol === b.symbol && p.positionSide === oppSide && Math.abs(parseFloat(p.positionAmt)) > 0);
                        const actualExchangePairNetPnL = parseFloat(realP.unRealizedProfit || 0) + (realOpp ? parseFloat(realOpp.unRealizedProfit || 0) : 0) - netDetails.fee - netDetails.fdLoss;
                        if (actualExchangePairNetPnL >= minPnlTp && netDetails.pairNetPnL >= minPnlTp) {
                            const reasonTp = `CHỐT TP DCA DƯƠNG (Lock TP: ${formatPrice(b.lockedTpPrice)}, Net PnL: ${actualExchangePairNetPnL.toFixed(2)}$)`;
                            if (botInst.botSettings.closeOppositeDcaAm && netDetails.oppPos && !netDetails.oppPos.isClosing) {
                                queueClosePairPositions(botInst, b, markP, reasonTp, netDetails.oppPos, netDetails.oppPos.livePrice || markP, `ĐÓNG LỆNH ÂM ĐỐI ỨNG (${b.symbol})`);
                            } else {
                                queueClosePosition(botInst, b, markP, reasonTp);
                            }
                            continue;
                        } else {
                            b.lockedTpPrice = undefined;
                        }
                    }
                }

                const nearestSlVal = Math.abs(slDetails.estPnl);
                if (netDetails.pairNetPnL <= -nearestSlVal) {
                    const reasonSlPnL = `CẮT LỖ SL GẦN NHẤT (Net PnL: ${netDetails.pairNetPnL.toFixed(2)}$ <= -${nearestSlVal.toFixed(2)}$)`;
                    if (netDetails.oppPos && !netDetails.oppPos.isClosing) {
                        queueClosePairPositions(botInst, b, markP, reasonSlPnL, netDetails.oppPos, netDetails.oppPos.livePrice || markP, `CẮT LỖ SL PNL ĐỐI ỨNG (${b.symbol})`);
                    } else {
                        queueClosePosition(botInst, b, markP, reasonSlPnL);
                    }
                    continue;
                }

                const isDcaCooldown = b.lastDcaTime && (now - b.lastDcaTime < 5000);
                if (!isDcaCooldown && !b.isClosing && !botInst.isProcessingDCA.has(lockKey)) {
                    const allowDcaAm = b.modeName === 'trend' ? !!botInst.botSettings.enableTrendDcaAm : true;
                    const allowDcaDuong = b.modeName === 'trend' ? !!botInst.botSettings.enableTrendDcaDuong : true;
                    const refEntry = b.firstEntry || b.avgEntry;

                    if (allowDcaDuong && (b.side === 'LONG' ? (markP >= b.nextDcaDuong) : (markP <= b.nextDcaDuong)) && ((b.side === 'LONG' ? markP > refEntry : markP < refEntry) || b.pnl > 0)) {
                        botInst.isProcessingDCA.add(lockKey);
                        openPosition(botInst, b.symbol, { ...b, dcaType: 'DUONG', margin: calculateDcaDuongMargin(botInst, b) }, b.side);
                        continue;
                    }
                    if (allowDcaAm && !b.isLockedAm && (b.side === 'LONG' ? (markP <= b.nextDcaAm) : (markP >= b.nextDcaAm)) && ((b.side === 'LONG' ? markP < refEntry : markP > refEntry) || b.pnl < 0)) {
                        botInst.isProcessingDCA.add(lockKey);
                        openPosition(botInst, b.symbol, { ...b, dcaType: 'AM', margin: calculateDcaAmMargin(botInst, b) }, b.side);
                        continue;
                    }
                }
            } else {
                b.missingCount = (b.missingCount || 0) + 1;
                if (b.missingCount >= 10 && !botInst.isProcessingDCA.has(lockKey)) {
                    botInst.botActivePositions.delete(key);
                    unsubscribeInactivePositionKline1m(b.symbol);
                    savePositionsToFile();
                    checkAndAddBlacklist(b.symbol);
                }
            }
        }
    } catch (e) {}
    setTimeout(() => priceMonitor(botInst), 500);
}

async function openPosition(botInst, symbol, dcaData = null, forcedSide = 'LONG', sharedQty = null, sharedMargin = null, sharedPrice = null, modeName = 'vol', extraLogInfo = '', indicatorSnapshot = null, volatilityInfo = '') {
    const isDCA = dcaData !== null && !dcaData.isHedge;
    if (!isDCA && !botInst.botSettings.isRunning) return;
    const side = forcedSide, lockKey = `${symbol}_${side}`;

    if (isDCA) {
        const activePos = botInst.botActivePositions.get(lockKey);
        if (!activePos || activePos.isClosing) { botInst.isProcessingDCA.delete(lockKey); return; }
    } else if (botInst.botActivePositions.has(lockKey)) return;

    if (botInst.isProcessingDCA.has(lockKey) && !isDCA) return;
    botInst.isProcessingDCA.add(lockKey);

    try {
        delete sharedState.lastClosedPnl[`${symbol}_LONG`];
        delete sharedState.lastClosedPnl[`${symbol}_SHORT`];
        delete sharedState.lastClosedMargin[`${symbol}_LONG`];
        delete sharedState.lastClosedMargin[`${symbol}_SHORT`];

        const info = sharedState.exchangeInfo[symbol];
        if (!info) throw new Error(`Coin ${symbol} không được hỗ trợ trên sàn`);

        let qty = 0, margin = 0, currentPrice = 0;
        const actualMinNotional = Math.max(MIN_NOTIONAL_FORCE, info.minNotional || MIN_NOTIONAL_FORCE);

        if (isDCA || (dcaData && dcaData.isHedge)) {
            currentPrice = await getCachedTickerPrice(symbol, 1000);
            margin = dcaData.margin;
            qty = Math.floor(((margin * info.maxLeverage) / currentPrice) / info.stepSize) * info.stepSize;
            if (qty * currentPrice < actualMinNotional * 1.02) qty = Math.ceil(((actualMinNotional * 1.02) / currentPrice) / info.stepSize) * info.stepSize;
            qty = Number(qty.toFixed(info.quantityPrecision));
        } else {
            qty = sharedQty; margin = sharedMargin; currentPrice = sharedPrice;
        }

        let maxAllowedQty = Infinity;
        if (info.maxMarketQty > 0) maxAllowedQty = Math.min(maxAllowedQty, info.maxMarketQty);
        else if (info.maxQty > 0) maxAllowedQty = Math.min(maxAllowedQty, info.maxQty);
        if (info.notionalCap > 0) maxAllowedQty = Math.min(maxAllowedQty, (info.notionalCap * 0.95) / currentPrice);

        if (qty > maxAllowedQty) {
            const oldNotional = (qty * currentPrice).toFixed(1);
            qty = Number((Math.floor(maxAllowedQty / info.stepSize) * info.stepSize).toFixed(info.quantityPrecision));
            addBotLog(botInst, `⚠️ [GIỚI HẠN SÀN ${symbol}] Khối lượng ${oldNotional}$ vượt trần cho phép. Tự động điều chỉnh về ${(qty * currentPrice).toFixed(1)}$`, "warn");
        }

        const availBal = parseFloat(walletCache.data?.availableBalance || 0);
        if (availBal > 0 && ((qty * currentPrice) / info.maxLeverage) > availBal * 0.95) {
            let adjQty = Number((Math.floor(((availBal * 0.90 * info.maxLeverage) / currentPrice) / info.stepSize) * info.stepSize).toFixed(info.quantityPrecision));
            if (adjQty * currentPrice >= actualMinNotional * 0.98) qty = adjQty;
            else { addBotLog(botInst, `⚠️ [KHÔNG ĐỦ SỐ DƯ] Số dư khả dụng không đủ để mở/DCA ${formatCoinName(symbol)} ${side}`, "warn"); return; }
        }

        await setLeverageIfNeeded(botInst, symbol, info.maxLeverage);

        let order = null;
        const clientOrderId = `LUFFY_${side}_${symbol}_${Date.now()}`.slice(0, 32);
        const orderSide = side === 'LONG' ? 'BUY' : 'SELL';

        for (let attempts = 1; attempts <= 5; attempts++) {
            const orderQtyStr = qty.toFixed(info.quantityPrecision);
            const orderQtyNum = parseFloat(orderQtyStr);
            if (isNaN(orderQtyNum) || orderQtyNum <= 0 || orderQtyNum * currentPrice < (info.minNotional || 5.0) * 0.98) {
                throw new Error(`Khối lượng lệnh ${orderQtyStr} không đạt mức tối thiểu ${actualMinNotional}$`);
            }
            try {
                order = await placeMarketOrderReliable(botInst, symbol, orderSide, side, orderQtyStr, `${clientOrderId}_${attempts}`.slice(0, 32), false);
                break;
            } catch (orderErr) {
                if (isError4105(orderErr)) throw orderErr;
                const errMsg = orderErr?.response?.data?.msg || orderErr?.message || String(orderErr);
                const errCode = orderErr?.response?.data?.code;
                const isLimitExceeded = errCode === -2019 || errMsg.includes('2019') || errCode === -1013 || errMsg.includes('1013') ||
                    errMsg.includes('exceeded') || errMsg.includes('max position') || errMsg.includes('notional') || errMsg.includes('LOT_SIZE') || errMsg.includes('Margin is insufficient');
                if (isLimitExceeded && attempts < 5 && !isTimeoutOrNetworkErr(orderErr)) {
                    const prevNotional = (qty * currentPrice).toFixed(1);
                    qty = Number((Math.floor((qty / 2) / info.stepSize) * info.stepSize).toFixed(info.quantityPrecision));
                    if (qty * currentPrice >= (info.minNotional || 5.0) * 0.98) {
                        addBotLog(botInst, `⚠️ [QUÁ GIỚI HẠN ${symbol}] Lỗi sàn (${errMsg}). Đang chia đôi khối lượng: ${prevNotional}$ ➔ ${(qty * currentPrice).toFixed(1)}$ (Thử lần ${attempts + 1})...`, "warn");
                        continue;
                    }
                }
                throw orderErr;
            }
        }

        if (order) {
            let actualFilledPrice = parseFloat(order.average || order.price || order.info?.avgPrice || 0);
            if (!actualFilledPrice && order.info?.cumQuote && parseFloat(order.info.executedQty) > 0) {
                actualFilledPrice = parseFloat(order.info.cumQuote) / parseFloat(order.info.executedQty);
            }
            if (!actualFilledPrice || actualFilledPrice <= 0) actualFilledPrice = currentPrice;

            const actualMarginUsed = (qty * actualFilledPrice) / info.maxLeverage;
            const cumulativeQty = isDCA ? dcaData.cumulativeQty + qty : qty;
            const cumulativeCost = isDCA ? dcaData.cumulativeCost + (qty * actualFilledPrice) : (qty * actualFilledPrice);
            const newAvgEntry = cumulativeCost / cumulativeQty;
            const totalMargin = isDCA ? ((dcaData.currentMargin || dcaData.firstMargin || 0) + actualMarginUsed) : actualMarginUsed;
            const dcaHistory = isDCA ? [...dcaData.dcaHistory, { price: actualFilledPrice, margin: actualMarginUsed, type: dcaData.dcaType }] : [{ price: actualFilledPrice, margin: actualMarginUsed, type: 'ENTRY' }];
            const dcaAmCount = isDCA ? (dcaData.dcaType === 'AM' ? (dcaData.dcaAmCount || 0) + 1 : (dcaData.dcaAmCount || 0)) : 0;
            const dcaDuongCount = isDCA ? (dcaData.dcaType === 'DUONG' ? (dcaData.dcaDuongCount || 0) + 1 : (dcaData.dcaDuongCount || 0)) : 0;
            const lastDcaType = isDCA ? dcaData.dcaType : 'DUONG';

            const firstE = (dcaData && !dcaData.isHedge) ? dcaData.firstEntry : newAvgEntry;
            const dir = side === 'LONG' ? 1 : -1;
            const nowTime = Date.now();
            const initStVal = isDCA ? (dcaData.currentSt1mVal || dcaData.indicatorSnapshot?.st1m || 0) : (indicatorSnapshot?.st1m || 0);
            const initGap = initStVal > 0 ? (side === 'LONG' ? ((actualFilledPrice - initStVal) / initStVal) * 100 : ((initStVal - actualFilledPrice) / initStVal) * 100) : 0;
            const wsFundingInfo = liveMarkPrices.get(symbol);

            const posData = {
                symbol, side, entryPrice: firstE, isBotOpened: true, botId: botInst.id, clientOrderId, orderId: order.id,
                dcaAmCount, dcaDuongCount, dcaCount: dcaAmCount + dcaDuongCount, dcaType: lastDcaType, lastDcaType,
                modeName: isDCA ? dcaData.modeName : modeName,
                fundingRate: wsFundingInfo?.fundingRate || (isDCA ? dcaData.fundingRate : 0) || 0,
                nextFundingTime: wsFundingInfo?.nextFundingTime || (isDCA ? dcaData.nextFundingTime : 0) || 0,
                fundingHistory: (isDCA && Array.isArray(dcaData.fundingHistory)) ? [...dcaData.fundingHistory] : [],
                preSettleRate: isDCA ? dcaData.preSettleRate : undefined,
                preSettleMark: isDCA ? dcaData.preSettleMark : undefined,
                isLockedAm: isDCA ? !!dcaData.isLockedAm : false,
                isHedge: isDCA ? !!dcaData.isHedge : !!(dcaData && dcaData.isHedge),
                hedgeTriggered: isDCA ? !!dcaData.hedgeTriggered : !!(dcaData && dcaData.isHedge),
                lockedTpPrice: isDCA ? dcaData.lockedTpPrice : undefined,
                indicatorSnapshot: indicatorSnapshot || (isDCA ? dcaData.indicatorSnapshot : null),
                volatilityInfo: volatilityInfo || (isDCA ? dcaData.volatilityInfo : ''),
                currentSt1mVal: initStVal,
                currentSt1mDir: isDCA ? (dcaData.currentSt1mDir || (side === 'LONG' ? 1 : -1)) : (side === 'LONG' ? 1 : -1),
                st1mGapPct: initGap, leverage: info.maxLeverage, firstEntry: firstE,
                firstMargin: isDCA ? dcaData.firstMargin : totalMargin, currentMargin: totalMargin,
                currentQty: cumulativeQty, cumulativeQty, cumulativeCost, dcaHistory, pnl: 0, profitPercent: 0,
                peakPrice: isDCA ? (side === 'LONG' ? Math.max(dcaData.peakPrice || firstE, actualFilledPrice) : Math.min(dcaData.peakPrice || firstE, actualFilledPrice)) : actualFilledPrice,
                peakNetPnL: 0, avgEntry: newAvgEntry, livePrice: actualFilledPrice,
                createdAt: isDCA ? (Number(dcaData.createdAt) || nowTime) : nowTime,
                lastActionTime: nowTime, lastDcaTime: nowTime, lastCloseAttempt: 0,
                time: dcaData ? (dcaData.time || formatUtcPlus7Time(nowTime, false)) : formatUtcPlus7Time(nowTime, false)
            };

            const posDcaDuong = getEffectivePosDcaDuong(botInst, info.maxLeverage, posData);
            posData.nextDcaAm = firstE * (1 - dir * ((dcaAmCount + 1) * (botInst.botSettings.posDcaAm || 3.0) / 100));
            posData.nextDcaDuong = firstE * (1 + dir * ((dcaDuongCount + 1) * posDcaDuong / 100));
            posData.nextDcaAmMargin = calculateDcaAmMargin(botInst, posData);
            posData.nextDcaDuongMargin = calculateDcaDuongMargin(botInst, posData);
            posData.sl = calculateSlDetails(botInst, posData).targetSlPrice;
            posData.tp = calculateTpDcaDuongDetails(botInst, posData).targetTpPrice;

            botInst.botActivePositions.set(lockKey, posData);
            savePositionsToFile();
            if (posData.modeName === 'trend') subscribeActivePositionKline1m(symbol);

            if (!isDCA) {
                addBotLog(botInst, `[MỞ ${side} | CHẾ ĐỘ: ${modeName.toUpperCase()}] ${formatCoinName(symbol)} | Margin: ${totalMargin.toFixed(2)}$ | Entry: ${formatPrice(newAvgEntry)} ${posData.volatilityInfo ? `| [${posData.volatilityInfo}]` : ''} ${extraLogInfo}`, "open");
            } else {
                const hist = dcaHistory.map(h => `${formatPrice(h.price)} [${Math.abs(((h.price - firstE) / firstE) * 100).toFixed(1)}% - ${(h.margin || 0).toFixed(1)}$]`).join(' ➔ ');
                addBotLog(botInst, `[DCA ${dcaData.dcaType}] ${formatCoinName(symbol)} ${side} | Margin DCA: ${actualMarginUsed.toFixed(2)}$ | Tổng: ${totalMargin.toFixed(2)}$ | [ ${hist} ]`, "dca");
            }
        }
    } catch (e) {
        const errMsg = e?.response?.data?.msg || e?.message || String(e);
        const errCode = e?.response?.data?.code || '';
        if (isError4105(e)) {
            checkAndAddBlacklist(symbol, 24 * 60 * 60 * 1000);
            addBotLog(botInst, `🚫 [BLACKLIST 24H | LỖI -4105] ${formatCoinName(symbol)} ${side}: [${errCode}] ${errMsg} ➔ Đã đưa vào Blacklist 24 giờ!`, "error", `err_4105_${symbol}`);
        } else {
            checkAndAddBlacklist(symbol);
            addBotLog(botInst, `⚠️ [LỖI MỞ LỆNH ${symbol} ${side}] Bỏ qua coin này: [${errCode}] ${errMsg}`, "error", `err_open_${symbol}`);
        }
    } finally {
        setTimeout(() => { botInst.isProcessingDCA.delete(lockKey); openingSymbols.delete(symbol); sharedState.pendingOrders.delete(symbol); }, 2000);
    }
}

async function fetchBalanceAndCalcQty(botInst, symbol, currentPrice, useTrendMargin = false) {
    const info = sharedState.exchangeInfo[symbol];
    const accData = await getCachedAccount(botInst, 15000, 'HIGH');
    if (!accData) return null;
    const avail = parseFloat(accData.availableBalance || 0);
    const marginSetting = (useTrendMargin && botInst.botSettings.trendInvValue) ? botInst.botSettings.trendInvValue : (botInst.botSettings.invValue || "1%");
    const calculatedMargin = marginSetting.toString().includes('%') ? (avail * parseFloat(marginSetting) / 100) : parseFloat(marginSetting);
    const actualMinNotional = Math.max(MIN_NOTIONAL_FORCE, info.minNotional || MIN_NOTIONAL_FORCE);
    let finalQty = Math.floor(((calculatedMargin * info.maxLeverage) / currentPrice) / info.stepSize) * info.stepSize;
    if (finalQty * currentPrice < actualMinNotional * 1.02) finalQty = Math.ceil(((actualMinNotional * 1.02) / currentPrice) / info.stepSize) * info.stepSize;
    finalQty = Number(finalQty.toFixed(info.quantityPrecision));
    return { finalQty, finalMargin: (finalQty * currentPrice) / info.maxLeverage };
}

async function openPositionPair(botInst, symbol, modeName = 'vol', extraLogInfo = '') {
    if (!botInst.botSettings.isRunning) { openingSymbols.delete(symbol); sharedState.pendingOrders.delete(symbol); return; }
    const posRisk = await getCachedPositionRisk(botInst, 3000, 'NORMAL');
    const hasManual = (posRisk || []).some(p => p.symbol === symbol && Math.abs(parseFloat(p.positionAmt)) > 0 && !botInst.botActivePositions.has(`${symbol}_${p.positionSide}`));
    if (hasManual) {
        addBotLog(botInst, `⚠️ [BỎ QUA ${formatCoinName(symbol)}] Đang có vị thế thủ công trên sàn.`, "warn", `manual_skip_${symbol}`);
        openingSymbols.delete(symbol); sharedState.pendingOrders.delete(symbol); return;
    }
    if (botInst.botActivePositions.get(`${symbol}_LONG`) || botInst.botActivePositions.get(`${symbol}_SHORT`) || !sharedState.exchangeInfo[symbol]) { openingSymbols.delete(symbol); return; }

    delete sharedState.lastClosedPnl[`${symbol}_LONG`];
    delete sharedState.lastClosedPnl[`${symbol}_SHORT`];
    delete sharedState.lastClosedMargin[`${symbol}_LONG`];
    delete sharedState.lastClosedMargin[`${symbol}_SHORT`];

    const currentPrice = await getCachedTickerPrice(symbol, 1000).catch(() => null);
    if (!currentPrice) { openingSymbols.delete(symbol); return; }

    try {
        const p = await fetchBalanceAndCalcQty(botInst, symbol, currentPrice, false);
        if (!p) { openingSymbols.delete(symbol); sharedState.pendingOrders.delete(symbol); return; }
        await Promise.all([
            openPosition(botInst, symbol, null, 'LONG', p.finalQty, p.finalMargin, currentPrice, modeName, extraLogInfo),
            openPosition(botInst, symbol, null, 'SHORT', p.finalQty, p.finalMargin, currentPrice, modeName, extraLogInfo)
        ]);
    } catch (err) {
        const errMsg = err?.response?.data?.msg || err?.message || String(err);
        if (isError4105(err)) {
            checkAndAddBlacklist(symbol, 24 * 60 * 60 * 1000);
            addBotLog(botInst, `🚫 [BLACKLIST 24H | LỖI -4105] ${formatCoinName(symbol)}: ${errMsg}`, "error", `err_4105_${symbol}`);
        } else {
            checkAndAddBlacklist(symbol);
            addBotLog(botInst, `⚠️ [BỎ QUA CẶP ${formatCoinName(symbol)}] ${errMsg}`, "error", `err_open_pair_${symbol}`);
        }
    } finally {
        setTimeout(() => { openingSymbols.delete(symbol); sharedState.pendingOrders.delete(symbol); }, 2000);
    }
}

async function openPositionSingle(botInst, symbol, side = 'LONG', modeName = 'trend', extraLogInfo = '', indicatorSnapshot = null, volatilityInfo = '') {
    if (!botInst.botSettings.isRunning) { openingSymbols.delete(symbol); sharedState.pendingOrders.delete(symbol); return; }
    const posRisk = await getCachedPositionRisk(botInst, 3000, 'NORMAL');
    const hasManual = (posRisk || []).some(p => p.symbol === symbol && Math.abs(parseFloat(p.positionAmt)) > 0 && !botInst.botActivePositions.has(`${symbol}_${p.positionSide}`));
    if (hasManual || botInst.botActivePositions.get(`${symbol}_${side}`)) { openingSymbols.delete(symbol); sharedState.pendingOrders.delete(symbol); return; }
    if (!sharedState.exchangeInfo[symbol]) { openingSymbols.delete(symbol); return; }

    delete sharedState.lastClosedPnl[`${symbol}_${side}`];
    delete sharedState.lastClosedMargin[`${symbol}_${side}`];

    const currentPrice = await getCachedTickerPrice(symbol, 1000).catch(() => null);
    if (!currentPrice) { openingSymbols.delete(symbol); return; }

    try {
        const p = await fetchBalanceAndCalcQty(botInst, symbol, currentPrice, modeName === 'trend');
        if (!p) { openingSymbols.delete(symbol); sharedState.pendingOrders.delete(symbol); return; }
        await openPosition(botInst, symbol, null, side, p.finalQty, p.finalMargin, currentPrice, modeName, extraLogInfo, indicatorSnapshot, volatilityInfo);
    } catch (err) {
        const errMsg = err?.response?.data?.msg || err?.message || String(err);
        if (isError4105(err)) {
            checkAndAddBlacklist(symbol, 24 * 60 * 60 * 1000);
            addBotLog(botInst, `🚫 [BLACKLIST 24H | LỖI -4105] ${formatCoinName(symbol)}: ${errMsg}`, "error", `err_4105_${symbol}`);
        } else {
            checkAndAddBlacklist(symbol);
            addBotLog(botInst, `⚠️ [BỎ QUA TREND ${formatCoinName(symbol)}] Lỗi: ${errMsg}`, "error", `err_open_single_${symbol}`);
        }
    } finally {
        setTimeout(() => { openingSymbols.delete(symbol); sharedState.pendingOrders.delete(symbol); }, 2000);
    }
}

let lastAccountRefreshTrigger = 0;
function triggerAccountRefresh(botInst) {
    const now = Date.now();
    if (now - lastAccountRefreshTrigger < 8000 || isRateLimited()) return;
    lastAccountRefreshTrigger = now;
    getCachedAccount(botInst, 0, botInst.botActivePositions.size > 0 ? 'HIGH' : 'NORMAL').catch(() => {});
}

let isCheckingMargin = false;
async function checkMarginLimits(botInst) {
    if (!botInst.status.isReady || isCheckingMargin || (!botInst.botSettings.isRunning && botInst.botActivePositions.size === 0)) return;
    isCheckingMargin = true;
    try {
        const refreshInterval = botInst.botActivePositions.size > 0 ? 15000 : 60000;
        if (!isRateLimited()) await getCachedAccount(botInst, refreshInterval, botInst.botActivePositions.size > 0 ? 'HIGH' : 'NORMAL');

        if (walletCache.data && parseFloat(walletCache.data.totalMarginBalance) > 0) {
            let liveBotUnpnl = 0;
            botInst.botActivePositions.forEach(p => { if (p.isBotOpened === true) liveBotUnpnl += (p.pnl || 0); });
            const delta = liveBotUnpnl - (walletCache.baseBotUnpnl || 0);
            const totalMargin = Math.max(0.01, parseFloat(walletCache.data.totalMarginBalance) + delta);
            const avail = Math.max(0, parseFloat(walletCache.data.availableBalance) + delta);
            const availPercent = (avail / totalMargin) * 100;

            if (availPercent <= ANTI_LIQUIDATION_LIMIT && botInst.botActivePositions.size > 0) {
                if (!botInst.isAntiLiquidationTriggered) {
                    botInst.isAntiLiquidationTriggered = true;
                    botInst.antiLiquidationCooldownUntil = Date.now() + 60000;
                    await panicCloseAll(botInst, `CHỐNG THANH LÝ ${ANTI_LIQUIDATION_LIMIT}% (Khả dụng: ${availPercent.toFixed(1)}%)`);
                    botInst.isMarginProtected = false;
                }
                return;
            } else if (!botInst.antiLiquidationCooldownUntil || Date.now() >= botInst.antiLiquidationCooldownUntil) {
                botInst.isAntiLiquidationTriggered = false;
            }

            if (botInst.botSettings.isRunning) {
                if (!botInst.isMarginProtected && availPercent < MARGIN_PROTECT_LIMIT) {
                    botInst.isMarginProtected = true;
                    addBotLog(botInst, `⚠️ [NGỪNG QUÉT] Khả dụng ví giảm còn ${availPercent.toFixed(1)}% (${avail.toFixed(1)}$/${totalMargin.toFixed(1)}$) dưới ngưỡng ${MARGIN_PROTECT_LIMIT}%`, "warn", "margin_drop_alert");
                } else if (botInst.isMarginProtected && availPercent >= MARGIN_RECOVER_LIMIT) {
                    botInst.isMarginProtected = false;
                    addBotLog(botInst, `✅ [KHÔI PHỤC QUÉT] Khả dụng ví đã hồi phục lên ${availPercent.toFixed(1)}% (${avail.toFixed(1)}$/${totalMargin.toFixed(1)}$) vượt ngưỡng ${MARGIN_RECOVER_LIMIT}%. Tiếp tục quét mở lệnh!`, "open");
                }
            }
        }
    } finally {
        isCheckingMargin = false;
    }
}

function allowCors(req, res, next) {
    res.header("Access-Control-Allow-Origin", "*");
    res.header("Access-Control-Allow-Headers", "Origin, X-Requested-With, Content-Type, Accept");
    res.header("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    if (req.method === 'OPTIONS') return res.sendStatus(200);
    next();
}

const appServer = express();
appServer.use(allowCors);
appServer.use(express.json());
appServer.use(express.static(__dirname, { index: false }));
appServer.get('/', (req, res) => res.sendFile(path.join(__dirname, 'index.html')));

let lastStatusSelfHealTrigger = 0;

async function buildStatusResponse(botInst) {
    const now = Date.now();
    if (now - walletLastRestUpdate > 30000 && !isRateLimited()) {
        await getCachedAccount(botInst, 30000, 'NORMAL').catch(() => {});
    }

    if (botInst.status.isReady && (now - lastStatusSelfHealTrigger > 10000)) {
        if ((sharedState.top24hList.length === 0 || sharedState.topFundingList.length === 0) && !isUpdatingMarketTables) {
            lastStatusSelfHealTrigger = now;
            updateMarketDataTables(3).catch(() => {});
        }
        if (sharedState.topTrendList.length === 0 && !isCalculatingTrend) {
            lastStatusSelfHealTrigger = now;
            calcTrendIndicatorsForAll(3).catch(() => {});
        }
    }

    const posRisk = await getCachedPositionRisk(botInst, botInst.botActivePositions.size > 0 ? 5000 : 15000, 'NORMAL') || [];
    const formattedBlacklist = {};
    for (const [sym, expireTime] of Object.entries(sharedState.blackList)) {
        const rem = Math.floor((expireTime - now) / 1000);
        if (rem > 0) formattedBlacklist[sym] = rem;
    }

    let unrealizedPnL = 0, totalEstimatedFee = 0, totalSignedFunding = 0, totalFundingLoss = 0;
    const modeUnlPnl = { trend: 0, vol: 0, funding: 0, '24h': 0, name: 0 };
    const modeFee = { trend: 0, vol: 0, funding: 0, '24h': 0, name: 0 };
    const modeFundingLoss = { trend: 0, vol: 0, funding: 0, '24h': 0, name: 0 };
    const distinctSymbolsByMode = { vol: new Set(), '24h': new Set(), funding: new Set(), name: new Set(), trend: new Set() };

    botInst.botActivePositions.forEach(p => {
        if (p.isBotOpened !== true) return;
        updatePositionFundingState(p);
        const pnlVal = p.pnl || 0;
        unrealizedPnL += pnlVal;
        let m = p.modeName || 'vol';
        if (m === 'fd') m = 'funding';
        modeUnlPnl[m] = (modeUnlPnl[m] || 0) + pnlVal;
        const feeAndFd = calculatePositionFeeAndFunding(botInst, p, p.livePrice || p.avgEntry);
        totalEstimatedFee += feeAndFd.estimatedFee;
        totalSignedFunding += feeAndFd.accumulatedFunding;
        totalFundingLoss += feeAndFd.fundingLossTotal;
        modeFee[m] = (modeFee[m] || 0) + feeAndFd.estimatedFee;
        modeFundingLoss[m] = (modeFundingLoss[m] || 0) + feeAndFd.fundingLossTotal;
        if (distinctSymbolsByMode[m]) distinctSymbolsByMode[m].add(p.symbol);
    });

    for (let m in distinctSymbolsByMode) {
        if (!sharedState.modeStats[m]) sharedState.modeStats[m] = { open: 0, closed: 0, winCount: 0, winPnl: 0, lossCount: 0, lossPnl: 0, pnl: 0 };
        sharedState.modeStats[m].open = distinctSymbolsByMode[m].size;
    }

    const modePriorityMap = { trend: 1, vol: 2, funding: 3, fd: 3, '24h': 4, name: 5 };
    const sortedPositions = Array.from(botInst.botActivePositions.values())
        .filter(p => p.isBotOpened === true)
        .map(p => {
            const slDet = calculateSlDetails(botInst, p);
            const slPhongHoDet = calculateSlPhongHoDetails(botInst, p);
            const tpDet = ((p.dcaAmCount || 0) > 0 || p.isLockedAm) ? calculateTpDcaAmDetails(botInst, p) : calculateTpDcaDuongDetails(botInst, p);
            const nextDcaAmMargin = calculateDcaAmMargin(botInst, p);
            const nextDcaDuongMargin = calculateDcaDuongMargin(botInst, p);
            const feeAndFd = calculatePositionFeeAndFunding(botInst, p, p.livePrice || p.avgEntry);
            let st1mDisplay = '--', stGapPct = 0;
            if (String(p.modeName || '').toLowerCase() === 'trend') {
                const stVal = parseFloat(p.currentSt1mVal || p.indicatorSnapshot?.st1m || 0);
                const liveP = parseFloat(liveMarkPrices.get(p.symbol)?.price || p.livePrice || p.avgEntry || 0);
                if (stVal > 0 && liveP > 0) {
                    stGapPct = p.side === 'LONG' ? ((liveP - stVal) / stVal) * 100 : ((stVal - liveP) / stVal) * 100;
                    p.st1mGapPct = stGapPct;
                    st1mDisplay = `${formatPrice(stVal)} (${stGapPct >= 0 ? '+' : ''}${stGapPct.toFixed(2)}%)`;
                } else if (stVal > 0) st1mDisplay = `${formatPrice(stVal)} (+0.00%)`;
            }
            return {
                ...p,
                estimatedFee: feeAndFd.estimatedFee, accumulatedFunding: feeAndFd.accumulatedFunding, fundingLossTotal: feeAndFd.fundingLossTotal,
                nextFundingTime: feeAndFd.nextFundingTime,
                nextFundingTimeStr: feeAndFd.nextFundingTime > 0 ? formatUtcPlus7Time(feeAndFd.nextFundingTime, false) : '--',
                nextFundingCountdownStr: feeAndFd.nextFundingTime > 0 ? formatCountdown(feeAndFd.nextFundingTime - now) : '--',
                currentFundingRatePct: (feeAndFd.currentFundingRate * 100).toFixed(4), nextEstimatedFunding: feeAndFd.nextEstimatedFunding,
                fundingHistory: Array.isArray(p.fundingHistory) ? p.fundingHistory.slice().reverse() : [],
                nextDcaAmMargin, nextDcaDuongMargin,
                nextDcaAmFormatted: `${formatPrice(p.nextDcaAm)} (${nextDcaAmMargin.toFixed(2)}$)`,
                nextDcaDuongFormatted: `${formatPrice(p.nextDcaDuong)} (${nextDcaDuongMargin.toFixed(2)}$)`,
                openDurationStr: formatDuration(Math.max(0, now - (Number(p.createdAt) || now))),
                tpCalculatedPrice: tpDet.targetTpPrice ? formatPrice(tpDet.targetTpPrice) : '-',
                tpEstimatedPnL: tpDet.estPnl !== undefined ? `${tpDet.estPnl >= 0 ? '+' : ''}${tpDet.estPnl.toFixed(2)}$` : '-',
                dcaDuongBadgeIcon: tpDet.badge || '',
                lockedTpPriceFormatted: p.lockedTpPrice ? formatPrice(p.lockedTpPrice) : '--',
                slCalculatedPrice: slDet.targetSlPrice ? formatPrice(slDet.targetSlPrice) : '-',
                slEstimatedPnL: slDet.estPnl !== undefined ? `${slDet.estPnl.toFixed(2)}$` : '-',
                slPhongHoFormatted: slPhongHoDet.formattedStr, st1mDisplay, st1mGapPct
            };
        })
        .sort((a, b) => ((modePriorityMap[a.modeName] || 99) - (modePriorityMap[b.modeName] || 99)) || ((a.pnl || 0) - (b.pnl || 0)));

    const exchangePositions = posRisk.filter(p => Math.abs(parseFloat(p.positionAmt)) > 0).map(p => {
        const amt = Math.abs(parseFloat(p.positionAmt)), entryPrice = parseFloat(p.entryPrice || 0), leverage = parseFloat(p.leverage || 1) || 1;
        const side = p.positionSide || (parseFloat(p.positionAmt) > 0 ? 'LONG' : 'SHORT');
        const botPos = botInst.botActivePositions.get(`${p.symbol}_${side}`);
        return { ...p, margin: ((amt * entryPrice) / leverage).toFixed(2), modeLabel: botPos?.modeName ? botPos.modeName.toUpperCase() : 'SÀN' };
    }).sort((a, b) => a.symbol !== b.symbol ? a.symbol.localeCompare(b.symbol) : (a.positionSide === 'LONG' ? -1 : 1));

    const currentMinLev = botInst.botSettings.minLev !== undefined ? botInst.botSettings.minLev : 50;
    return {
        botSettings: botInst.botSettings, activePositions: sortedPositions, exchangePositions,
        status: {
            botLogs: botInst.status.botLogs, botClosedCount: botInst.status.botClosedCount, botPnLClosed: botInst.status.botPnLClosed,
            pnlGain: botInst.status.pnlGain || 0, pnlLoss: botInst.status.pnlLoss || 0, isReady: botInst.status.isReady, isPnlPaused: botInst.isPnlPaused,
            candidatesList: sharedState.candidatesList,
            top24hList: sharedState.top24hList.filter(c => c.leverage >= currentMinLev),
            topFundingList: sharedState.topFundingList.filter(c => c.leverage >= currentMinLev),
            topTrendList: sharedState.topTrendList.filter(c => c.leverage >= currentMinLev).map(t => ({ ...t, price: liveMarkPrices.get(t.symbol)?.price > 0 ? liveMarkPrices.get(t.symbol).price : t.price })),
            modeStats: sharedState.modeStats, blackList: formattedBlacklist, permanentBlacklist: sharedState.permanentBlacklist,
            exchangeInfo: sharedState.exchangeInfo, timeRun: formatUptime(botInst.startTime), isRateLimited: isRateLimited(),
            rateLimitUntil: rateLimitBannedUntil ? Math.ceil(Math.max(0, rateLimitBannedUntil - now) / 1000) : 0, apiStats: getApiStats1m()
        },
        wallet: { ...walletCache.data, unrealizedPnL: unrealizedPnL.toFixed(2), totalEstimatedFee: totalEstimatedFee.toFixed(2), totalSignedFunding: totalSignedFunding.toFixed(2), totalFundingLoss: totalFundingLoss.toFixed(2), modeUnlPnl, modeFee, modeFundingLoss },
        timeRun: formatUptime(botInst.startTime)
    };
}

appServer.post('/api/settings', (req, res) => {
    bot.botSettings = parseNormalizedSettings(req.body, bot.botSettings);
    saveSettingsToFile();
    updatePermanentBlacklist();
    recalculateAllActivePositions(bot);
    res.json({ success: true, msg: "Cập nhật cấu hình thành công & đã áp dụng ngay vào các vị thế!" });
});

appServer.get('/api/status', async (req, res) => {
    try { res.json(await buildStatusResponse(bot)); }
    catch (e) { res.status(500).json({ success: false, error: e?.message || 'Lỗi buildStatusResponse' }); }
});

appServer.post('/api/restore_positions', async (req, res) => {
    await restorePositionsFromExchange(bot);
    res.json({ success: true, count: bot.botActivePositions.size });
});

appServer.post('/api/close_all', async (req, res) => res.json(await panicCloseAll(bot, "ĐÓNG TOÀN BỘ TỪ DASHBOARD")));

appServer.post('/api/close_position', async (req, res) => {
    const { symbol, side } = req.body;
    const key = `${symbol}_${side}`;
    checkAndAddBlacklist(symbol);
    markTargetRecentlyClosed(symbol, side, 35000);
    const b = bot.botActivePositions.get(key);
    if (b) {
        try {
            b.isClosing = true;
            b.lastCloseAttempt = Date.now();
            bot.isProcessingDCA.add(key);
            const closeRes = await executeClosePositionAndLog(bot, b, liveMarkPrices.get(symbol)?.price || b.livePrice || b.avgEntry, "ĐÓNG THỦ CÔNG TỪ DASHBOARD", false);
            if (closeRes?.success) {
                bot.botActivePositions.delete(key);
                unsubscribeInactivePositionKline1m(symbol);
                savePositionsToFile();
                scheduleCloseVerificationAndRetry(bot, [{ symbol, side }], "ĐÓNG THỦ CÔNG 5S", 1);
                return res.json({ success: true });
            }
            b.isClosing = false; b.lastCloseAttempt = 0;
            scheduleCloseVerificationAndRetry(bot, [{ symbol, side }], "ĐÓNG THỦ CÔNG 5S", 1);
            return res.json({ success: false, msg: "Đang thử đóng lại sau 5s..." });
        } catch (err) {
            b.isClosing = false; b.lastCloseAttempt = 0;
            scheduleCloseVerificationAndRetry(bot, [{ symbol, side }], "ĐÓNG THỦ CÔNG 5S", 1);
            return res.json({ success: false, msg: err.message });
        } finally { bot.isProcessingDCA.delete(key); }
    } else {
        try {
            const p = (await getCachedPositionRisk(bot, 0, 'HIGH') || []).find(x => x.symbol === symbol && x.positionSide === side && Math.abs(parseFloat(x.positionAmt)) > 0);
            if (p) {
                const info = sharedState.exchangeInfo?.[symbol], amt = Math.abs(parseFloat(p.positionAmt));
                let cleanQty = amt, cleanQtyStr = String(amt);
                if (info) {
                    const inv = 1 / info.stepSize;
                    cleanQtyStr = (Math.floor((cleanQty * inv) + 1e-7) / inv).toFixed(info.quantityPrecision);
                    cleanQty = parseFloat(cleanQtyStr);
                }
                if (cleanQty > 0) {
                    await placeMarketOrderReliable(bot, symbol, side === 'LONG' ? 'SELL' : 'BUY', side, cleanQtyStr, null, true);
                    cleanRemainingDustPosition(bot, symbol, side);
                    scheduleCloseVerificationAndRetry(bot, [{ symbol, side }], "ĐÓNG THỦ CÔNG SÀN 5S", 1);
                }
            }
            res.json({ success: true });
        } catch (e) {
            scheduleCloseVerificationAndRetry(bot, [{ symbol, side }], "ĐÓNG THỦ CÔNG SÀN 5S", 1);
            res.json({ success: false, msg: e?.response?.data?.msg || e.message });
        }
    }
});

async function syncPositionsWithExchange() {
    try {
        if (bot.antiLiquidationCooldownUntil && Date.now() < bot.antiLiquidationCooldownUntil) return;
        const posRisk = await getCachedPositionRisk(bot, 10000, 'NORMAL');
        if (!Array.isArray(posRisk)) return;
        const realActivePositions = posRisk.filter(p => Math.abs(parseFloat(p.positionAmt)) > 0);
        const activeKeysOnExchange = new Set(realActivePositions.map(p => `${p.symbol}_${p.positionSide}`));

        for (const p of realActivePositions) {
            const side = p.positionSide || (parseFloat(p.positionAmt) > 0 ? 'LONG' : 'SHORT');
            if (!isTargetRecentlyClosed(p.symbol, side) && !bot.botActivePositions.has(`${p.symbol}_${side}`)) {
                await restorePositionsFromExchange(bot);
                break;
            }
        }
        for (let [key, pos] of Array.from(bot.botActivePositions.entries())) {
            if (pos.isBotOpened !== true) { bot.botActivePositions.delete(key); continue; }
            if (!activeKeysOnExchange.has(key)) {
                if (Date.now() - (Number(pos.lastActionTime) || Number(pos.createdAt) || 0) < 20000) continue;
                bot.botActivePositions.delete(key);
                unsubscribeInactivePositionKline1m(pos.symbol);
                checkAndAddBlacklist(pos.symbol);
            } else {
                const realP = realActivePositions.find(p => `${p.symbol}_${p.positionSide}` === key);
                if (realP) {
                    const realEntry = parseFloat(realP.entryPrice);
                    if (realEntry > 0) {
                        pos.avgEntry = realEntry;
                        if ((pos.dcaCount || 0) === 0) { pos.firstEntry = realEntry; pos.entryPrice = realEntry; }
                    }
                    pos.livePrice = parseFloat(realP.markPrice);
                    pos.currentQty = Math.abs(parseFloat(realP.positionAmt));
                    pos.pnl = parseFloat(realP.unRealizedProfit);
                }
            }
        }
        savePositionsToFile();
    } catch (e) { console.error("Lỗi đồng bộ vị thế:", e.message); }
}

let markPriceWs = null, markPriceReconnectTimer = null;
function startMarkPriceStream() {
    if (markPriceReconnectTimer) clearTimeout(markPriceReconnectTimer);
    try {
        if (markPriceWs) try { markPriceWs.terminate(); } catch (e) {}
        markPriceWs = new WebSocket('wss://fstream.binance.com/ws/!markPrice@arr@1s');
        markPriceWs.on('open', () => console.log('✅ [WebSocket] Đã kết nối Mark Price Stream (!markPrice@arr@1s)'));
        markPriceWs.on('message', (raw) => {
            try {
                const list = JSON.parse(raw);
                if (!Array.isArray(list)) return;
                const now = Date.now();
                lastMarkPriceWsUpdate = now;
                for (const item of list) {
                    const sym = item.s, price = parseFloat(item.p);
                    liveMarkPrices.set(sym, { price, fundingRate: parseFloat(item.r || 0), nextFundingTime: parseInt(item.T || 0, 10), time: now });
                    [bot.botActivePositions.get(`${sym}_LONG`), bot.botActivePositions.get(`${sym}_SHORT`)].forEach(p => {
                        if (p && !p.isClosing) {
                            if (p.modeName === 'trend') {
                                p.livePrice = price;
                                const stVal = parseFloat(p.currentSt1mVal || p.indicatorSnapshot?.st1m || 0);
                                if (stVal > 0) p.st1mGapPct = p.side === 'LONG' ? ((price - stVal) / stVal) * 100 : ((stVal - price) / stVal) * 100;
                            }
                            updatePositionFundingState(p);
                        }
                    });
                }
            } catch (err) {}
        });
        markPriceWs.on('error', (err) => console.error('⚠️ [WebSocket] Mark Price Stream lỗi:', err.message));
        markPriceWs.on('close', () => {
            console.log('🔄 [WebSocket] Mark Price Stream ngắt kết nối. Đang kết nối lại sau 3s...');
            markPriceReconnectTimer = setTimeout(startMarkPriceStream, 3000);
        });
    } catch (e) { markPriceReconnectTimer = setTimeout(startMarkPriceStream, 5000); }
}

let tickerWs = null, tickerReconnectTimer = null;
function startTickerStream() {
    if (tickerReconnectTimer) clearTimeout(tickerReconnectTimer);
    try {
        if (tickerWs) try { tickerWs.terminate(); } catch (e) {}
        tickerWs = new WebSocket('wss://fstream.binance.com/ws/!ticker@arr');
        tickerWs.on('open', () => console.log('✅ [WebSocket] Đã kết nối 24h Ticker Stream (!ticker@arr)'));
        tickerWs.on('message', (raw) => {
            try {
                const list = JSON.parse(raw);
                if (!Array.isArray(list)) return;
                const now = Date.now();
                lastTickerWsUpdate = now;
                for (const t of list) {
                    if (!t.s) continue;
                    ticker24hMap.set(t.s, { price: parseFloat(t.c || 0), priceChangePercent: parseFloat(t.P || 0), time: now });
                }
            } catch (err) {}
        });
        tickerWs.on('error', () => {});
        tickerWs.on('close', () => { tickerReconnectTimer = setTimeout(startTickerStream, 3000); });
    } catch (e) { tickerReconnectTimer = setTimeout(startTickerStream, 5000); }
}

let userDataWs = null, userDataReconnectTimer = null, listenKeyKeepAliveTimer = null, currentListenKey = null;
async function getListenKey(botInst) {
    try { return (await botInst.binanceApi.post('/fapi/v1/listenKey', null, { _apiPriority: 'HIGH' })).data?.listenKey; } catch (e) { return null; }
}
async function keepAliveListenKey(botInst) {
    if (currentListenKey) try { await botInst.binanceApi.put('/fapi/v1/listenKey', null, { _apiPriority: 'HIGH' }); } catch (e) {}
}

async function startUserDataStream(botInst) {
    if (userDataReconnectTimer) clearTimeout(userDataReconnectTimer);
    if (listenKeyKeepAliveTimer) clearInterval(listenKeyKeepAliveTimer);
    try {
        if (userDataWs) try { userDataWs.terminate(); } catch (e) {}
        currentListenKey = await getListenKey(botInst);
        if (!currentListenKey) { userDataReconnectTimer = setTimeout(() => startUserDataStream(botInst), 10000); return; }
        userDataWs = new WebSocket(`wss://fstream.binance.com/ws/${currentListenKey}`);
        userDataWs.on('open', () => {
            console.log('✅ [WebSocket] Đã kết nối User Data Stream (Account & Trade Realtime)');
            listenKeyKeepAliveTimer = setInterval(() => keepAliveListenKey(botInst), 30 * 60 * 1000);
        });
        userDataWs.on('message', (raw) => { try { handleUserDataEvent(botInst, JSON.parse(raw)); } catch (err) {} });
        userDataWs.on('error', (err) => console.error('⚠️ [WebSocket] User Data Stream lỗi:', err.message));
        userDataWs.on('close', () => {
            console.log('🔄 [WebSocket] User Data Stream ngắt kết nối. Đang kết nối lại sau 5s...');
            if (listenKeyKeepAliveTimer) clearInterval(listenKeyKeepAliveTimer);
            userDataReconnectTimer = setTimeout(() => startUserDataStream(botInst), 5000);
        });
    } catch (e) { userDataReconnectTimer = setTimeout(() => startUserDataStream(botInst), 10000); }
}

function handleUserDataEvent(botInst, msg) {
    if (!msg) return;
    if (msg.e === 'ACCOUNT_UPDATE' && msg.a) {
        const a = msg.a;
        if (Array.isArray(a.B)) {
            for (const bItem of a.B) if (bItem.a === 'USDT') walletCache.data.totalWalletBalance = parseFloat(bItem.wb || 0).toFixed(2);
            triggerAccountRefresh(botInst);
        }
        if (Array.isArray(a.P)) {
            for (const pItem of a.P) {
                const sym = pItem.s, posSide = pItem.ps || (parseFloat(pItem.pa) > 0 ? 'LONG' : 'SHORT'), key = `${sym}_${posSide}`;
                const amt = Math.abs(parseFloat(pItem.pa)), entry = parseFloat(pItem.ep), unPnl = parseFloat(pItem.up);
                const botPos = botInst.botActivePositions.get(key);
                if (botPos && botPos.isBotOpened === true && !botPos.isClosing) {
                    if (amt === 0) {
                        if (Date.now() - (Number(botPos.lastActionTime) || Number(botPos.createdAt) || 0) > 10000) {
                            botInst.botActivePositions.delete(key);
                            unsubscribeInactivePositionKline1m(sym);
                            savePositionsToFile();
                            checkAndAddBlacklist(sym);
                        }
                    } else {
                        botPos.currentQty = amt;
                        if (entry > 0) botPos.avgEntry = entry;
                        botPos.pnl = unPnl;
                    }
                }
                const cacheP = Array.isArray(positionRiskCache.data) ? positionRiskCache.data.find(x => x.symbol === sym && x.positionSide === posSide) : null;
                if (cacheP) { cacheP.positionAmt = pItem.pa; cacheP.entryPrice = pItem.ep; cacheP.unRealizedProfit = pItem.up; }
            }
        }
    } else if (msg.e === 'ORDER_TRADE_UPDATE' && msg.o?.X === 'FILLED' && msg.o.rp !== undefined) {
        const o = msg.o;
        recentTradePnL.set(`${o.s}_${o.ps || (o.S === 'BUY' ? 'SHORT' : 'LONG')}`, { realizedPnl: parseFloat(o.rp || 0), commission: parseFloat(o.n || 0), time: Date.now() });
    }
}

async function evaluateTrendForSymbol(symbol, priority = 'LOW') {
    try {
        const info = sharedState.exchangeInfo?.[symbol];
        if (!info) return null;
        const [k5m, k3m, k1m] = await Promise.all([
            fetchClosedKlines(symbol, '5m', 50, priority),
            fetchClosedKlines(symbol, '3m', 50, priority),
            fetchClosedKlines(symbol, '1m', 50, priority)
        ]);
        if (!k5m || !k3m || !k1m || k5m.length < 30 || k3m.length < 20 || k1m.length < 30) return null;

        const closes5m = k5m.map(k => parseFloat(k[4])), currentClose5m = closes5m[closes5m.length - 1];
        const ema10_5m = calcEMA(closes5m, TREND_INDICATOR_CONFIG.EMA_FAST);
        const ema25_5m = calcEMA(closes5m, TREND_INDICATOR_CONFIG.EMA_SLOW);
        const lastEma10_5m = ema10_5m[ema10_5m.length - 1], lastEma25_5m = ema25_5m[ema25_5m.length - 1];
        const emaConditionLong = lastEma10_5m > lastEma25_5m && currentClose5m > lastEma25_5m;
        const emaConditionShort = lastEma10_5m < lastEma25_5m && currentClose5m < lastEma25_5m;
        const expectedDirection = lastEma10_5m >= lastEma25_5m ? 'LONG' : 'SHORT';

        const closes1m = k1m.map(k => parseFloat(k[4])), highs1m = k1m.map(k => parseFloat(k[2])), lows1m = k1m.map(k => parseFloat(k[3]));
        const currentClose1m = closes1m[closes1m.length - 1];
        const open1m = parseFloat(k1m[k1m.length - 1][1]), open5m = parseFloat(k5m[k5m.length - 1][1]);
        const pct1m = open1m > 0 ? ((currentClose1m - open1m) / open1m) * 100 : 0;
        const pct5m = open5m > 0 ? ((currentClose5m - open5m) / open5m) * 100 : 0;
        const cand = (sharedState.candidatesList || []).find(c => c.symbol === symbol);
        const cand1 = cand ? parseFloat(cand.c1 ?? cand.m1 ?? cand.v1 ?? 0) : 0;
        const cand5 = cand ? parseFloat(cand.c5 ?? cand.m5 ?? cand.v5 ?? 0) : 0;
        const change1m = Math.abs(cand1) > Math.abs(pct1m) ? cand1 : pct1m;
        const change5m = Math.abs(cand5) > Math.abs(pct5m) ? cand5 : pct5m;

        let volatilityCondition = false, volatilityText = "0.00%";
        if (expectedDirection === 'LONG') {
            const maxB = Math.max(change1m, change5m);
            volatilityCondition = maxB >= TREND_INDICATOR_CONFIG.MIN_VOLATILITY_PCT;
            volatilityText = `${maxB > 0 ? '+' : ''}${maxB.toFixed(2)}%`;
        } else {
            const minB = Math.min(change1m, change5m);
            volatilityCondition = minB <= -TREND_INDICATOR_CONFIG.MIN_VOLATILITY_PCT;
            volatilityText = `${minB.toFixed(2)}%`;
        }

        const closes3m = k3m.map(k => parseFloat(k[4])), currentClose3m = closes3m[closes3m.length - 1];
        const st1m = calcSupertrend(highs1m, lows1m, closes1m, TREND_INDICATOR_CONFIG.ST_ATR_PERIOD, TREND_INDICATOR_CONFIG.ST_MULTIPLIER);
        const st3m = calcSupertrend(k3m.map(k => parseFloat(k[2])), k3m.map(k => parseFloat(k[3])), closes3m, TREND_INDICATOR_CONFIG.ST_ATR_PERIOD, TREND_INDICATOR_CONFIG.ST_MULTIPLIER);
        const lastSt1mVal = st1m.supertrend[st1m.supertrend.length - 1], lastSt1mDir = st1m.direction[st1m.direction.length - 1];
        const lastSt3mVal = st3m.supertrend[st3m.supertrend.length - 1], lastSt3mDir = st3m.direction[st3m.direction.length - 1];
        const st1mConditionLong = lastSt1mDir === 1 && currentClose1m > lastSt1mVal;
        const st1mConditionShort = lastSt1mDir === -1 && currentClose1m < lastSt1mVal;
        const st3mConditionLong = lastSt3mDir === 1 && currentClose3m > lastSt3mVal;
        const st3mConditionShort = lastSt3mDir === -1 && currentClose3m < lastSt3mVal;

        const highestHigh10 = Math.max(...highs1m.slice(-11, -1));
        const lowestLow10 = Math.min(...lows1m.slice(-11, -1));
        const breakoutConditionLong = currentClose1m > highestHigh10;
        const breakoutConditionShort = currentClose1m < lowestLow10;

        const checks = expectedDirection === 'LONG'
            ? [emaConditionLong, st1mConditionLong, st3mConditionLong, breakoutConditionLong, volatilityCondition]
            : [emaConditionShort, st1mConditionShort, st3mConditionShort, breakoutConditionShort, volatilityCondition];
        const score = checks.filter(Boolean).length;

        return {
            symbol, leverage: info.maxLeverage, price: currentClose1m, expectedDirection, score,
            isFullLong: emaConditionLong && st1mConditionLong && st3mConditionLong && breakoutConditionLong && volatilityCondition,
            isFullShort: emaConditionShort && st1mConditionShort && st3mConditionShort && breakoutConditionShort && volatilityCondition,
            volatilityText, volatilityDetail: `1m: ${change1m > 0 ? '+' : ''}${change1m.toFixed(1)}% | 5m: ${change5m > 0 ? '+' : ''}${change5m.toFixed(1)}%`,
            volatilityCondition, ema10: lastEma10_5m, ema25: lastEma25_5m, emaCondition: emaConditionLong, emaConditionShort,
            st1mVal: lastSt1mVal, st1mDir: lastSt1mDir, st1mCondition: st1mConditionLong, st1mConditionShort,
            st3mVal: lastSt3mVal, st3mCondition: st3mConditionLong, st3mConditionShort,
            highestHigh10, lowestLow10, breakoutCondition: breakoutConditionLong, breakoutConditionShort
        };
    } catch (e) { return null; }
}

let isCalculatingTrend = false;
let trendTableInitialized = false;
let trendTableHadError = false;

async function calcTrendIndicatorsForAll(maxRetries = 3) {
    if (isCalculatingTrend) return false;
    const isInitialOrEmpty = sharedState.topTrendList.length === 0;
    if (isRateLimited()) return false;
    if (!isInitialOrEmpty && (isApiSoftThrottled(API_LOW_SOFT_LIMIT) || isSoftWeightPaused())) return false;
    if (!sharedState.exchangeInfo) return false;

    isCalculatingTrend = true;
    const klinePriority = isInitialOrEmpty ? 'NORMAL' : 'LOW';
    try {
        const minLev = bot.botSettings.minLev || 50;
        const candidateSet = new Set();
        (sharedState.candidatesList || []).slice(0, 10).forEach(c => { if (c.symbol && sharedState.exchangeInfo[c.symbol]?.maxLeverage >= minLev) candidateSet.add(c.symbol); });
        (sharedState.top24hList || []).slice(0, 10).forEach(c => { if (c.symbol && sharedState.exchangeInfo[c.symbol]?.maxLeverage >= minLev) candidateSet.add(c.symbol); });
        if (bot.botSettings.scanNamesInput) {
            bot.botSettings.scanNamesInput.split(',').forEach(n => {
                let sym = n.trim().toUpperCase();
                if (sym && !sym.endsWith('USDT') && !sym.endsWith('BUSD')) sym += 'USDT';
                if (sharedState.exchangeInfo[sym]?.maxLeverage >= minLev) candidateSet.add(sym);
            });
        }
        if (candidateSet.size < 12) {
            for (const sym in sharedState.exchangeInfo) {
                if (sharedState.exchangeInfo[sym].maxLeverage >= minLev) {
                    candidateSet.add(sym);
                    if (candidateSet.size >= 15) break;
                }
            }
        }
        const candidateSymbols = Array.from(candidateSet);
        if (candidateSymbols.length === 0) return false;

        for (let attempt = 1; attempt <= maxRetries; attempt++) {
            try {
                if (!trendTableInitialized || trendTableHadError || attempt > 1) {
                    addBotLog(bot, `📊 [BẢNG TREND] Đang quét & tạo bảng dữ liệu Trend (${candidateSymbols.length} coin, Lần ${attempt}/${maxRetries})...`, "open");
                }
                const results = [];
                for (const sym of candidateSymbols) {
                    if (!isInitialOrEmpty && (isApiSoftThrottled(API_LOW_SOFT_LIMIT) || isSoftWeightPaused())) break;
                    const res = await evaluateTrendForSymbol(sym, klinePriority);
                    if (res) results.push(res);
                    await new Promise(r => setTimeout(r, 80));
                }
                if (results.length > 0) {
                    results.sort((a, b) => b.score - a.score);
                    sharedState.topTrendList = results;
                    if (!trendTableInitialized || trendTableHadError) {
                        addBotLog(bot, `✅ [BẢNG TREND] Hoàn tất tạo bảng Trend: ${results.length}/${candidateSymbols.length} coin.`, "open");
                        trendTableInitialized = true;
                        trendTableHadError = false;
                    }
                    return true;
                }
                throw new Error(`Không lấy được nến cho ${candidateSymbols.length} coin`);
            } catch (err) {
                trendTableHadError = true;
                addBotLog(bot, `⚠️ [BẢNG TREND] Lỗi tạo bảng Trend (Lần ${attempt}/${maxRetries}): ${err?.message || err}${attempt < maxRetries ? ' — Thử lại sau 2.5s...' : ''}`, "warn");
                if (attempt < maxRetries) await new Promise(r => setTimeout(r, 2500));
            }
        }
        addBotLog(bot, `❌ [BẢNG TREND] Thất bại sau ${maxRetries} lần thử (giữ dữ liệu cũ nếu có).`, "error", "trend_fail_all");
        return false;
    } catch (err) {
        trendTableHadError = true;
        addBotLog(bot, `❌ [BẢNG TREND] Lỗi ngoại lệ: ${err?.message || err}`, "error", "trend_exception");
        return false;
    } finally { isCalculatingTrend = false; }
}

let isUpdatingMarketTables = false;
let marketTablesInitialized = false;
let marketTablesHadError = false;
let lastMarketRestFetch = 0;

function rebuildMarketTablesFromMaps() {
    if (!sharedState.exchangeInfo || ticker24hMap.size === 0) return false;
    const formatted24h = [];
    const formattedFunding = [];
    for (const [sym, t] of ticker24hMap.entries()) {
        const info = sharedState.exchangeInfo[sym];
        if (!info) continue;
        const fr = liveMarkPrices.get(sym)?.fundingRate || 0;
        const p = t.price || liveMarkPrices.get(sym)?.price || 0;
        formatted24h.push({ symbol: sym, price: p, priceChangePercent: t.priceChangePercent || 0, leverage: info.maxLeverage });
        formattedFunding.push({ symbol: sym, price: p, fundingRate: fr, absFunding: Math.abs(fr), leverage: info.maxLeverage });
    }
    if (formatted24h.length === 0) return false;
    formatted24h.sort((a, b) => Math.abs(b.priceChangePercent) - Math.abs(a.priceChangePercent));
    formattedFunding.sort((a, b) => b.absFunding - a.absFunding);
    sharedState.top24hList = formatted24h;
    sharedState.topFundingList = formattedFunding;
    bot.botActivePositions.forEach(p => {
        const wsInfo = liveMarkPrices.get(p.symbol);
        if (wsInfo) {
            p.fundingRate = wsInfo.fundingRate;
            if (wsInfo.nextFundingTime > 0 && (!p.nextFundingTime || p.nextFundingTime <= 0)) p.nextFundingTime = wsInfo.nextFundingTime;
        }
    });
    return true;
}

async function updateMarketDataTables(maxRetries = 3) {
    if (isUpdatingMarketTables || !sharedState.exchangeInfo) return false;
    const now = Date.now();
    const isInitialOrEmpty = sharedState.top24hList.length === 0 || sharedState.topFundingList.length === 0;
    const wsFresh = (now - lastTickerWsUpdate < 180000) && ticker24hMap.size > 50 && liveMarkPrices.size > 50;

    if (wsFresh && !isInitialOrEmpty) {
        rebuildMarketTablesFromMaps();
        return true;
    }
    if (wsFresh && isInitialOrEmpty && rebuildMarketTablesFromMaps()) {
        if (!marketTablesInitialized || marketTablesHadError) {
            addBotLog(bot, `✅ [BẢNG 24H & FUNDING] Đã tạo bảng thành công từ WebSocket: ${sharedState.top24hList.length} coin.`, "open");
            marketTablesInitialized = true;
            marketTablesHadError = false;
        }
        return true;
    }

    if (isRateLimited()) return false;
    if (!isInitialOrEmpty && (isApiSoftThrottled(API_LOW_SOFT_LIMIT) || isSoftWeightPaused() || (now - lastMarketRestFetch < 120000))) return false;

    isUpdatingMarketTables = true;
    const reqPriority = isInitialOrEmpty ? 'NORMAL' : 'LOW';
    try {
        for (let attempt = 1; attempt <= maxRetries; attempt++) {
            try {
                if (!marketTablesInitialized || marketTablesHadError || attempt > 1) {
                    addBotLog(bot, `📊 [BẢNG 24H & FUNDING] Đang tải Ticker 24h & PremiumIndex (Lần ${attempt}/${maxRetries})...`, "open");
                }
                const [tickerRes, premiumRes] = await Promise.all([
                    binanceApi.get('/fapi/v1/ticker/24hr', { _apiPriority: reqPriority }),
                    binanceApi.get('/fapi/v1/premiumIndex', { _apiPriority: reqPriority })
                ]);
                const tickers = tickerRes?.data, premiums = premiumRes?.data;
                if (!Array.isArray(tickers) || tickers.length === 0 || !Array.isArray(premiums) || premiums.length === 0) {
                    throw new Error('Dữ liệu ticker/24hr hoặc premiumIndex rỗng');
                }
                lastMarketRestFetch = Date.now();
                const tNow = Date.now();
                premiums.forEach(p => {
                    const fr = parseFloat(p.lastFundingRate || 0), nextT = parseInt(p.nextFundingTime || 0, 10);
                    const existingWs = liveMarkPrices.get(p.symbol);
                    if (!existingWs) liveMarkPrices.set(p.symbol, { price: parseFloat(p.markPrice || 0), fundingRate: fr, nextFundingTime: nextT, time: tNow });
                    else { if (nextT > 0) existingWs.nextFundingTime = nextT; existingWs.fundingRate = fr; }
                });
                tickers.forEach(t => {
                    if (t.symbol) ticker24hMap.set(t.symbol, { price: parseFloat(t.lastPrice || 0), priceChangePercent: parseFloat(t.priceChangePercent || 0), time: tNow });
                });
                rebuildMarketTablesFromMaps();
                if (!marketTablesInitialized || marketTablesHadError) {
                    addBotLog(bot, `✅ [BẢNG 24H & FUNDING] Tạo bảng thành công: ${sharedState.top24hList.length} coin (24h) & ${sharedState.topFundingList.length} coin (Funding).`, "open");
                    marketTablesInitialized = true;
                    marketTablesHadError = false;
                }
                return true;
            } catch (err) {
                marketTablesHadError = true;
                const delayMs = 2000 * attempt;
                addBotLog(bot, `⚠️ [BẢNG 24H & FUNDING] Lỗi tải bảng (Lần ${attempt}/${maxRetries}): ${err?.response?.data?.msg || err?.message || err}${attempt < maxRetries ? ` — Thử lại sau ${delayMs / 1000}s...` : ''}`, "warn");
                if (attempt < maxRetries) await new Promise(r => setTimeout(r, delayMs));
            }
        }
        addBotLog(bot, `❌ [BẢNG 24H & FUNDING] Không thể lấy bảng sau ${maxRetries} lần thử (giữ dữ liệu cũ nếu có).`, "error", "market_fail_all");
        return false;
    } finally { isUpdatingMarketTables = false; }
}

async function fetchWithRetry(label, fn, maxRetries = 3, delayMs = 2000) {
    let lastErr = null;
    for (let attempt = 1; attempt <= maxRetries; attempt++) {
        try {
            if (attempt > 1) addBotLog(bot, `⏳ [KHỞI TẠO] Đang thử lại ${label} (Lần ${attempt}/${maxRetries})...`, "open");
            return await fn();
        } catch (err) {
            lastErr = err;
            addBotLog(bot, `⚠️ [KHỞI TẠO] Lỗi tải ${label} (Lần ${attempt}/${maxRetries}): ${err?.response?.data?.msg || err?.message || err}${attempt < maxRetries ? ` — Thử lại sau ${delayMs / 1000}s...` : ''}`, "warn");
            if (attempt < maxRetries) await new Promise(r => setTimeout(r, delayMs));
        }
    }
    throw lastErr;
}

async function init() {
    try {
        updatePinnedApiLog();
        addBotLog(bot, "🚀 [KHỞI TẠO] Đang kết nối Binance & khởi tạo bảng dữ liệu...", "open");
        await fetchWithRetry("CCXT Markets", async () => { recordApiRequest('/fapi/v1/exchangeInfo(ccxt)', 1); await bot.exchange.loadMarkets(); }, 3, 2000);

        const info = await fetchWithRetry("ExchangeInfo", async () => {
            const res = await binanceApi.get('/fapi/v1/exchangeInfo', { _apiPriority: 'HIGH' });
            if (!Array.isArray(res?.data?.symbols)) throw new Error("ExchangeInfo không hợp lệ");
            return res;
        }, 3, 2000);

        const brk = await fetchWithRetry("LeverageBracket", async () => {
            const res = await binancePrivate(bot, '/fapi/v1/leverageBracket', 'GET', {}, 'HIGH');
            if (!Array.isArray(res)) throw new Error("LeverageBracket không phải mảng");
            return res;
        }, 3, 2000);

        const temp = {};
        info.data.symbols.forEach(s => {
            if (s.status !== 'TRADING') return;
            const b = brk.find(x => x.symbol === s.symbol);
            const lotFilter = s.filters.find(f => f.filterType === 'LOT_SIZE');
            const marketLotFilter = s.filters.find(f => f.filterType === 'MARKET_LOT_SIZE');
            const notionalFilter = s.filters.find(f => f.filterType === 'MIN_NOTIONAL');
            const stepSize = lotFilter ? parseFloat(lotFilter.stepSize) : 0.001;
            const minNotional = notionalFilter ? parseFloat(notionalFilter.notional || notionalFilter.minNotional || 5.0) : 5.0;
            temp[s.symbol] = {
                quantityPrecision: s.quantityPrecision ?? 0, pricePrecision: s.pricePrecision ?? 2,
                stepSize: stepSize > 0 ? stepSize : 0.001, minNotional: minNotional > 0 ? minNotional : 5.0,
                maxLeverage: b?.brackets[0]?.initialLeverage || 20, notionalCap: b?.brackets[0]?.notionalCap || 0,
                maxQty: lotFilter ? parseFloat(lotFilter.maxQty || 0) : 0, maxMarketQty: marketLotFilter ? parseFloat(marketLotFilter.maxQty || 0) : 0
            };
        });
        sharedState.exchangeInfo = temp;
        addBotLog(bot, `✅ [BẢNG EXCHANGE INFO] Đã nạp ${Object.keys(temp).length} cặp TRADING.`, "open");

        loadSettingsFromFile();
        loadPositionsFromFile();
        await restorePositionsFromExchange(bot);
        for (let [key, pos] of Array.from(bot.botActivePositions.entries())) if (pos.isBotOpened !== true) bot.botActivePositions.delete(key);
        savePositionsToFile();
        updatePermanentBlacklist();

        startMarkPriceStream();
        startTickerStream();
        await startUserDataStream(bot);
        await syncPositionsWithExchange();
        await updateMarketDataTables(3);
        await calcTrendIndicatorsForAll(3);
        await getCachedAccount(bot, 0, 'HIGH').catch(() => {});

        await new Promise(r => setTimeout(r, 800));
        bot.status.isReady = true;
        addBotLog(bot, "✅ [SẴN SÀNG] Đã tạo xong toàn bộ bảng dữ liệu & bot sẵn sàng giao dịch!", "open");
        priceMonitor(bot);
    } catch (e) {
        addBotLog(bot, `❌ [LỖI KHỞI TẠO] ${e?.message || e}. Thử lại sau 5s...`, "error");
        setTimeout(init, 5000);
    }
}

init();

setInterval(() => {
    updatePinnedApiLog();
    if (!bot.status.isReady || bot.botActivePositions.size === 0) return;
    bot.botActivePositions.forEach(p => { if (p && p.isBotOpened === true && !p.isClosing) updatePositionFundingState(p); });
}, 1000);

setInterval(async () => { if (bot.status.isReady) await checkMarginLimits(bot); }, 3000);
setInterval(async () => { if (bot.status.isReady) await calcTrendIndicatorsForAll(3); }, 25000);
setInterval(async () => { if (bot.status.isReady) await syncPositionsWithExchange(); }, 20000);
setInterval(async () => { if (sharedState.exchangeInfo) await updateMarketDataTables(3); }, 15000);

let isFetchingCandidates = false, candidatesFailCount = 0, candidatesInitialized = false;
function fetchCandidatesTable(retryAttempt = 0) {
    if (isFetchingCandidates && retryAttempt === 0) return;
    isFetchingCandidates = true;
    const req = http.get('http://127.0.0.1:9000/api/data', { timeout: 2500 }, res => {
        let d = '';
        res.on('data', c => d += c);
        res.on('end', () => {
            isFetchingCandidates = false;
            try {
                const parsed = JSON.parse(d);
                if (!parsed || !Array.isArray(parsed.live)) throw new Error('Thiếu mảng live[] từ port 9000');
                sharedState.candidatesList = parsed.live;
                if (!candidatesInitialized || candidatesFailCount > 0) {
                    candidatesInitialized = true; candidatesFailCount = 0;
                    addBotLog(bot, `✅ [BẢNG VOL 9000] Đã lấy dữ liệu Vol thành công (${sharedState.candidatesList.length} coin).`, "open");
                }
            } catch (e) {
                candidatesFailCount++;
                addBotLog(bot, `⚠️ [BẢNG VOL 9000] Lỗi đọc bảng Vol (Lần ${candidatesFailCount}): ${e.message}${retryAttempt < 2 ? ' — Đang retry...' : ''}`, "warn", "cand_err_log");
                if (retryAttempt < 2) setTimeout(() => fetchCandidatesTable(retryAttempt + 1), 600);
            }
        });
    });
    req.on('timeout', () => req.destroy(new Error('Timeout kết nối 127.0.0.1:9000')));
    req.on('error', (err) => {
        isFetchingCandidates = false;
        candidatesFailCount++;
        addBotLog(bot, `⚠️ [BẢNG VOL 9000] Không lấy được bảng dữ liệu port 9000 (${err?.message || 'Lỗi kết nối'}) [Lần ${candidatesFailCount}]${retryAttempt < 2 ? ' — Đang retry...' : ''}`, "warn", "cand_err_log");
        if (retryAttempt < 2) setTimeout(() => fetchCandidatesTable(retryAttempt + 1), 600);
    });
}
fetchCandidatesTable(0);
setInterval(() => fetchCandidatesTable(0), 1200);

let isScanning = false;
setInterval(async () => {
    if (isScanning) return;
    isScanning = true;
    try {
        if (!bot.status.isReady || !bot.botSettings.isRunning || bot.isPnlPaused) return;
        if (isRateLimited()) {
            addBotLog(bot, `⏸️ [QUÉT LỆNH] Đang tạm ngừng mở lệnh do Rate Limit (còn ${Math.ceil((rateLimitBannedUntil - Date.now()) / 1000)}s).`, "warn", "scan_rl_block");
            return;
        }
        await checkMarginLimits(bot);
        if (!bot.botSettings.isRunning || bot.isMarginProtected) return;
        if (bot.antiLiquidationCooldownUntil && Date.now() < bot.antiLiquidationCooldownUntil) return;

        const maxPosSetting = bot.botSettings.maxPositions || 3;
        const uniqueActiveSymbols = new Set(Array.from(bot.botActivePositions.values()).map(p => p.symbol));
        const exchangeSymbolsWithPosition = new Set((positionRiskCache.data || []).filter(p => Math.abs(parseFloat(p.positionAmt)) > 0).map(p => p.symbol));
        const pairCountByMode = { vol: new Set(), '24h': new Set(), funding: new Set(), name: new Set(), trend: new Set() };
        bot.botActivePositions.forEach(p => { const m = p.modeName === 'fd' ? 'funding' : (p.modeName || 'vol'); if (pairCountByMode[m]) pairCountByMode[m].add(p.symbol); });
        openingSymbols.forEach((m, sym) => { const normM = m === 'fd' ? 'funding' : (m || 'vol'); if (pairCountByMode[normM]) pairCountByMode[normM].add(sym); });

        const normalizeSym = (raw) => {
            let s = String(raw || '').trim().toUpperCase().replace('/', '');
            if (s && !s.endsWith('USDT') && !s.endsWith('BUSD') && !sharedState.exchangeInfo?.[s]) s += 'USDT';
            return s;
        };

        const canOpenSym = (sym, cooldownMs = 5000, logBlock = false) => {
            if (!sym || !sharedState.exchangeInfo?.[sym]) return false;
            if (sharedState.blackList[sym]) return false;
            if (sharedState.permanentBlacklist[sym]) {
                if (logBlock) addBotLog(bot, `⏭️ [BỎ QUA ${sym}] Đạt điều kiện nhưng đòn bẩy ${sharedState.exchangeInfo[sym].maxLeverage}x < minLev ${bot.botSettings.minLev}x.`, "warn", `skip_lev_${sym}`);
                return false;
            }
            if (uniqueActiveSymbols.has(sym) || openingSymbols.has(sym) || sharedState.pendingOrders.has(sym)) return false;
            if (exchangeSymbolsWithPosition.has(sym) && !bot.botActivePositions.has(`${sym}_LONG`) && !bot.botActivePositions.has(`${sym}_SHORT`)) {
                if (logBlock) addBotLog(bot, `⏭️ [BỎ QUA ${sym}] Đạt điều kiện nhưng đang có vị thế thủ công trên sàn.`, "warn", `skip_manual_${sym}`);
                return false;
            }
            if (Date.now() - (symbolOpenCooldown.get(sym) || 0) < cooldownMs) return false;
            return true;
        };

        const reserveSym = (sym, mode) => {
            openingSymbols.set(sym, mode);
            sharedState.pendingOrders.add(sym);
            uniqueActiveSymbols.add(sym);
            symbolOpenCooldown.set(sym, Date.now());
        };

        if (bot.botSettings.enableScanTrend && pairCountByMode['trend'].size < maxPosSetting) {
            for (const item of sharedState.topTrendList) {
                const tradeSide = item.isFullLong ? 'LONG' : (item.isFullShort ? 'SHORT' : null);
                const sym = normalizeSym(item.symbol);
                if (!tradeSide || !canOpenSym(sym, 15000, true)) continue;
                reserveSym(sym, 'trend');
                await openPositionSingle(bot, sym, tradeSide, 'trend', `| EMA(5m): ${item.ema10.toFixed(4)}/${item.ema25.toFixed(4)} | ST(1m): ${item.st1mVal.toFixed(4)} | Biến động: ${item.volatilityText}`, { ema10: item.ema10, ema25: item.ema25, st1m: item.st1mVal, st3m: item.st3mVal }, item.volatilityText);
                return;
            }
        }

        if (bot.botSettings.enableScanName && bot.botSettings.scanNamesInput) {
            for (let rn of bot.botSettings.scanNamesInput.split(',')) {
                const sym = normalizeSym(rn);
                if (!canOpenSym(sym, 5000, true)) continue;
                reserveSym(sym, 'name');
                await openPositionPair(bot, sym, 'name', `| CHỌN THEO TÊN`);
                return;
            }
        }

        if (bot.botSettings.enableScanFunding && pairCountByMode['funding'].size < maxPosSetting) {
            const minFdSetting = (bot.botSettings.minFd !== undefined ? bot.botSettings.minFd : 1.0) / 100;
            for (const item of sharedState.topFundingList) {
                const sym = normalizeSym(item.symbol);
                if (item.absFunding < minFdSetting || !canOpenSym(sym, 5000, false)) continue;
                reserveSym(sym, 'funding');
                await openPositionPair(bot, sym, 'funding', `| FUNDING: ${(item.fundingRate * 100).toFixed(4)}%`);
                return;
            }
        }

        if (bot.botSettings.enableScan24h && pairCountByMode['24h'].size < maxPosSetting) {
            const min24hSetting = bot.botSettings.min24h !== undefined ? bot.botSettings.min24h : 0.0;
            for (const item of sharedState.top24hList) {
                const sym = normalizeSym(item.symbol);
                if (Math.abs(item.priceChangePercent) < min24hSetting || !canOpenSym(sym, 5000, false)) continue;
                reserveSym(sym, '24h');
                await openPositionPair(bot, sym, '24h', `| 24H CHANGE: ${item.priceChangePercent.toFixed(2)}%`);
                return;
            }
        }

        if (bot.botSettings.enableScanVol !== false && pairCountByMode['vol'].size < maxPosSetting) {
            const minScanVol = bot.botSettings.minVol || 7;
            for (const c of sharedState.candidatesList) {
                const sym = normalizeSym(c.symbol);
                const m1 = parseFloat(c.c1 ?? c.m1 ?? c.v1 ?? 0), m5 = parseFloat(c.c5 ?? c.m5 ?? c.v5 ?? 0);
                if (!SCAN_CONFIG.THUONG.some(tf => Math.abs(tf === 'M1' ? m1 : m5) >= minScanVol) || !canOpenSym(sym, 5000, true)) continue;
                reserveSym(sym, 'vol');
                await openPositionPair(bot, sym, 'vol', `| M1: ${m1} M5: ${m5}`);
                return;
            }
        }
    } finally { isScanning = false; }
}, 250);

appServer.listen(PORT, () => console.log(`🚀 [LUFFY BOT] Đã chạy trên port ${PORT}`));

