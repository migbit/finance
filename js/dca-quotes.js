import { loadShareQuantities, saveShareQuantities } from './dca-core.js';
import { showToast } from './toast.js';

const ETF_CONFIG = [
  {
    key: 'vwce',
    label: 'VWCE',
    symbol: 'VWCE.DE',
    currency: 'EUR',
    exchange: 'XETRA',
    exchangeFullName: 'Deutsche Börse'
  },
  {
    key: 'aggh',
    label: 'AGGH',
    symbol: 'EUNA.DE',
    altSymbols: ['AGGH.DE'],
    currency: 'EUR',
    exchange: 'XETRA',
    exchangeFullName: 'Deutsche Börse'
  }
];

// Alpha Vantage endpoint & keys (provided by user)
const AV_API_URL = 'https://www.alphavantage.co/query';
const AV_API_KEYS = [
  '48DFSR9ON8Q0E8NU',
  'VB08YNZDP88G4IVB',
  'FRHGLINBHSUFUAOP'
];

const quoteCacheKey = 'dca_etf_quotes_cache_v1';
// O plano gratuito permite 25 pedidos/dia por chave: 30 min de cache chega para cotações de ETFs.
const CACHE_TTL_MS = 30 * 60 * 1000;
// E no máximo 1 pedido por segundo: espaçar todos os pedidos, mesmo entre chaves diferentes.
const MIN_REQUEST_GAP_MS = 1200;
let lastRequestAt = 0;

async function throttledFetch(url) {
  const wait = lastRequestAt + MIN_REQUEST_GAP_MS - Date.now();
  if (wait > 0) await new Promise(resolve => setTimeout(resolve, wait));
  lastRequestAt = Date.now();
  return fetch(url, { cache: 'no-store' });
}

const quoteState = new Map();
const investedTotals = new Map();
const quantityState = new Map();
const quantityUpdatedAt = new Map();
let activeQuotesPromise = null;

const currencyFormatters = new Map();

// Load shares from Firebase
async function loadStoredQuantities(readOnly = false) {
  try {
    return await loadShareQuantities({ readOnly });
  } catch (err) {
    console.error('Error loading share quantities:', err);
    return { vwce: 0, aggh: 0 };
  }
}

// Save shares to Firebase
async function persistQuantities(updatedKey) {
  try {
    const shares = {
      vwce: quantityState.get('vwce') || 0,
      aggh: quantityState.get('aggh') || 0
    };
    await saveShareQuantities(shares, { updatedKey });

    // Dispatch event to notify dca-main.js
    window.dispatchEvent(new CustomEvent('dca:shares-updated', { detail: { ...shares, updatedAt: new Date() } }));
  } catch (err) {
    console.error('Error saving share quantities:', err);
    throw err;
  }
}

function readQuoteCache() {
  try {
    const raw = localStorage.getItem(quoteCacheKey);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed?.quotes) return null;
    return {
      timestamp: Number(parsed.timestamp) || 0,
      quotes: new Map(Object.entries(parsed.quotes))
    };
  } catch {
    return null;
  }
}

function persistQuoteCache(quotesMap) {
  try {
    const payload = {};
    quotesMap.forEach((value, key) => {
      payload[key] = value;
    });
    localStorage.setItem(
      quoteCacheKey,
      JSON.stringify({ timestamp: Date.now(), quotes: payload })
    );
  } catch {
    // ignore cache issues
  }
}

function formatCurrency(value, currency = 'EUR') {
  if (!Number.isFinite(value)) return '-';
  const key = `${currency}`;
  if (!currencyFormatters.has(key)) {
    currencyFormatters.set(
      key,
      new Intl.NumberFormat('pt-PT', {
        style: 'currency',
        currency,
        maximumFractionDigits: 2
      })
    );
  }
  return currencyFormatters.get(key).format(value);
}

function formatPct(value) {
  if (!Number.isFinite(value)) return '-';
  return `${value >= 0 ? '+' : ''}${value.toFixed(2)}%`;
}

function formatUpdatedLabel(date) {
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) return 'Atualizado a —';
  const d = date.toLocaleDateString('pt-PT', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric'
  });
  const t = date.toLocaleTimeString('pt-PT', {
    hour: '2-digit',
    minute: '2-digit'
  });
  return `Atualizado a ${d} ${t}`;
}

function updateCardUI(key, data) {
  const priceEl = document.getElementById(`etf-${key}-price`);
  const changeEl = document.getElementById(`etf-${key}-change`);
  const extraEl = document.getElementById(`etf-${key}-extra`);

  if (!priceEl || !changeEl || !extraEl) return;

  if (!data) {
    priceEl.textContent = '-';
    changeEl.textContent = '-';
    changeEl.classList.remove('pos', 'neg');
    extraEl.textContent = 'Cotação indisponível';
    return;
  }

  priceEl.textContent = formatCurrency(data.price, data.currency || 'EUR');

  if (!Number.isFinite(data.changePct)) {
    changeEl.textContent = '—';
    changeEl.classList.remove('pos', 'neg');
  } else {
    const pctText = formatPct(data.changePct);
    const changeValue = Number.isFinite(data.changeValue)
      ? `${data.changeValue >= 0 ? '+' : '-'}${formatCurrency(Math.abs(data.changeValue), data.currency || 'EUR')}`
      : null;

    changeEl.textContent = changeValue ? `${pctText} (${changeValue})` : pctText;
    changeEl.classList.remove('pos', 'neg');
    changeEl.classList.add(data.changePct >= 0 ? 'pos' : 'neg');
  }

  const parts = [];
  if (data.exchange) parts.push(data.exchange);
  if (data.currency) parts.push(`Moeda ${data.currency}`);
  extraEl.textContent = parts.length ? parts.join(' • ') : '—';
}

function updatePositionSummary(key) {
  const totalEl = document.getElementById(`etf-${key}-total`);
  const investedEl = document.getElementById(`etf-${key}-invested`);
  const resultEl = document.getElementById(`etf-${key}-result`);
  if (!totalEl || !investedEl || !resultEl) return;

  const quote = quoteState.get(key);
  const qty = quantityState.get(key) ?? 0;
  const invested = investedTotals.get(key) ?? 0;
  const currency = quote?.currency || 'EUR';

  const totalValue = (quote && Number.isFinite(quote.price) && Number.isFinite(qty))
    ? quote.price * qty
    : null;

  totalEl.textContent = Number.isFinite(totalValue) ? formatCurrency(totalValue, currency) : '-';
  investedEl.textContent = formatCurrency(invested, currency);

  if (Number.isFinite(totalValue) && hasQuantityUpdateThisMonth(key)) {
    const result = totalValue - (invested || 0);
    resultEl.textContent = formatCurrency(result, currency);
    resultEl.classList.toggle('pos', result >= 0);
    resultEl.classList.toggle('neg', result < 0);
  } else {
    resultEl.textContent = '-';
    resultEl.classList.remove('pos', 'neg');
  }
}

window.addEventListener('dca:invested-totals', (event) => {
  const detail = event?.detail || {};
  ETF_CONFIG.forEach(({ key }) => {
    const raw = detail?.[key];
    if (raw != null) {
      investedTotals.set(key, Number(raw) || 0);
    }
    updatePositionSummary(key);
  });
});

function hasQuantityUpdateThisMonth(key) {
  const updatedAt = quantityUpdatedAt.get(key);
  if (!updatedAt) return false;
  const updatedDate = updatedAt instanceof Date ? updatedAt : new Date(updatedAt);
  if (Number.isNaN(updatedDate.getTime())) return false;
  const now = new Date();
  return updatedDate.getFullYear() === now.getFullYear()
    && updatedDate.getMonth() === now.getMonth();
}

function applyQuotes(quotesMap) {
  if (!quotesMap) return;

  // Build global quotes object
  const globalQuotes = {};

  ETF_CONFIG.forEach(({ key }) => {
    const data = quotesMap.get(key);

    // No manual price, use fetched data
    if (data) {
      quoteState.set(key, data);
      globalQuotes[key] = data;
    }
    updateCardUI(key, data);
    updatePositionSummary(key);
  });

  // Expose quotes globally for dca-main.js to access
  window.dcaQuotes = globalQuotes;

  // Dispatch event to notify dca-main.js
  window.dispatchEvent(new CustomEvent('dca:quotes-updated', { detail: globalQuotes }));
}

function parseNumber(value) {
  const num = typeof value === 'string' ? Number(value.replace('%', '')) : Number(value);
  return Number.isFinite(num) ? num : null;
}

function resolveSymbols(cfg) {
  const symbols = [cfg.symbol, ...(cfg.altSymbols || [])].filter(Boolean);
  // De-duplicate while preserving order
  return [...new Set(symbols)];
}

async function fetchQuoteFromAlphaVantage(symbol, cfg) {
  let lastRateLimit = null;
  let lastError = null;

  for (const apiKey of AV_API_KEYS) {
    const url = `${AV_API_URL}?function=GLOBAL_QUOTE&symbol=${encodeURIComponent(symbol)}&apikey=${apiKey}`;
    const response = await throttledFetch(url);
    if (!response.ok) {
      lastError = new Error(`Alpha Vantage respondeu com ${response.status}`);
      continue;
    }
    const data = await response.json();
    if (data?.Note || data?.Information) {
      lastRateLimit = data?.Note || data?.Information;
      continue;
    }
    const quote = data?.['Global Quote'];
    if (!quote || Object.keys(quote).length === 0) {
      lastError = new Error(`Sem dados da Alpha Vantage para ${symbol}`);
      continue;
    }

    const price = parseNumber(quote['05. price']);
    const changeValue = parseNumber(quote['09. change']);
    const changePctRaw = quote['10. change percent'] || quote['10. change percent.'];
    const changePct =
      changePctRaw != null
        ? parseNumber(changePctRaw)
        : (price && changeValue ? (changeValue / (price - changeValue)) * 100 : null);

    if (!Number.isFinite(price) || price <= 0) {
      lastError = new Error(`Preço inválido da Alpha Vantage para ${symbol}`);
      continue;
    }

    return {
      price,
      changePct,
      changeValue,
      currency: cfg.currency,
      exchange: cfg.exchangeFullName || cfg.exchange
    };
  }

  if (lastRateLimit) {
    throw new Error(`Limite da Alpha Vantage atingido. Tenta novamente em alguns minutos. (${lastRateLimit})`);
  }
  throw lastError || new Error(`Não foi possível obter cotação da Alpha Vantage para ${symbol}`);
}

async function fetchQuoteForSymbol(cfg) {
  let lastError = null;

  const symbols = resolveSymbols(cfg);

  // Try Alpha Vantage first (for each candidate symbol)
  for (const symbol of symbols) {
    try {
      return await fetchQuoteFromAlphaVantage(symbol, cfg);
    } catch (err) {
      console.warn(`Alpha Vantage falhou para ${symbol}:`, err.message);
      lastError = err;
    }
  }

  // All options exhausted - throw error
  throw new Error(lastError?.message || `Não foi possível obter cotação para ${cfg.label}`);
}

async function fetchQuotes() {
  const map = new Map();

  for (const cfg of ETF_CONFIG) {
    const quote = await fetchQuoteForSymbol(cfg);
    map.set(cfg.key, quote);
  }

  return {
    updatedAt: new Date(),
    quotes: map
  };
}

export async function initEtfQuotes({ readOnly = false } = {}) {
  const section = document.getElementById('dca-etf-quotes');
  if (!section) return;

  const updatedEl = document.getElementById('dca-etf-updated');
  const refreshBtn = document.getElementById('dca-etf-refresh');
  const errorEl = document.getElementById('dca-etf-error');

  let isLoading = false;

  // Load shares from Firebase
  const storedShares = await loadStoredQuantities(readOnly);

  // Initialize quantity inputs
  ETF_CONFIG.forEach(({ key }) => {
    const input = document.getElementById(`etf-${key}-qty`);
    if (!input) return;
    const stored = storedShares[key];
    if (stored != null) {
      quantityState.set(key, stored);
      input.value = stored;
    } else {
      quantityState.set(key, 0);
    }
    const updatedKey = `${key}UpdatedAt`;
    if (storedShares[updatedKey]) {
      quantityUpdatedAt.set(key, storedShares[updatedKey]);
    }
    // Update the state on input change (for real-time calculations)
    input.addEventListener('input', () => {
      const raw = Number(input.value);
      const safe = Number.isFinite(raw) && raw >= 0 ? raw : 0;
      quantityState.set(key, safe);
      updatePositionSummary(key);
    });
  });

  // Add save button event listeners
  document.querySelectorAll('.btn-save-qty').forEach(button => {
    button.addEventListener('click', async () => {
      const etfKey = button.dataset.etf;
      const input = document.getElementById(`etf-${etfKey}-qty`);
      if (!input) return;

      const raw = Number(input.value);
      const safe = Number.isFinite(raw) && raw >= 0 ? raw : 0;
      quantityState.set(etfKey, safe);

      try {
        // Save to Firebase
        await persistQuantities(etfKey);
        quantityUpdatedAt.set(etfKey, new Date());
        updatePositionSummary(etfKey);

        // Visual feedback
        button.textContent = '✓ Guardado';
        button.style.background = '#10b981';
        setTimeout(() => {
          button.textContent = 'Guardar';
          button.style.background = '';
        }, 2000);
      } catch (err) {
        // Error feedback
        button.textContent = '✗ Erro';
        button.style.background = '#ef4444';
        setTimeout(() => {
          button.textContent = 'Guardar';
          button.style.background = '';
        }, 2000);
        showToast('Erro ao guardar quantidades. Tente novamente.', 'error');
      }
    });
  });

  // Ensure summaries render even before quotes load
  ETF_CONFIG.forEach(({ key }) => updatePositionSummary(key));

  function setUpdated(date) {
    if (updatedEl) {
      updatedEl.textContent = formatUpdatedLabel(date);
    }
    if (date instanceof Date && !Number.isNaN(date.getTime())) window.dcaQuoteUpdatedAt = date;
  }

  function setLoading(loading) {
    isLoading = loading;
    if (refreshBtn) {
      refreshBtn.disabled = loading;
      refreshBtn.classList.toggle('is-rotating', loading);
    }
  }

  function setError(message) {
    if (!errorEl) return;
    errorEl.textContent = message || '';
  }

  function loadQuotes(force = false) {
    if (activeQuotesPromise) return activeQuotesPromise;
    activeQuotesPromise = (async () => {
      setError('');
      setLoading(true);
      try {
      const cached = readQuoteCache();
      const now = Date.now();
      if (cached?.quotes && cached.timestamp) {
        quoteState.clear();
        cached.quotes.forEach((value, key) => {
          quoteState.set(key, value);
        });
        applyQuotes(quoteState);
        setUpdated(new Date(cached.timestamp));
      }
      const cacheFresh = cached && (now - cached.timestamp) < CACHE_TTL_MS;
      if (cacheFresh && !force) {
        return quoteState;
      }

      const { quotes, updatedAt } = await fetchQuotes();
      applyQuotes(quotes);
      setUpdated(updatedAt);
      persistQuoteCache(quotes);
      return quotes;
      } catch (err) {
        console.error('Erro ao carregar cotações:', err);
        setError(err?.message || 'Não foi possível obter as cotações. Introduza preços manuais ao registar um reforço.');
        return quoteState;
      } finally {
        setLoading(false);
        activeQuotesPromise = null;
      }
    })();
    return activeQuotesPromise;
  }

  refreshBtn?.addEventListener('click', () => loadQuotes(true));
  return loadQuotes(false);
}
